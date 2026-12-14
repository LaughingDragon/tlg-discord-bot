// /ic in-character posts and the one plan operation they need.
//
// The site checks everything first (game category, seated character owned by
// the member, rate limit) and answers with the name, avatar and text. Scribbles
// posts through its own webhook "Scribbles IC" in that channel, with
// allowed_mentions none, then tells the site the message ID. Webhook URLs and
// tokens are never stored or logged: the webhook is looked up in Discord each
// time and kept only in memory.
//
// Permission: Scribbles needs Manage Webhooks, which only the owner can give
// it (see the plan line below).
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { log } from './log.js';

export const WEBHOOK_NAME = 'Scribbles IC';
const hooks = new Map(); // channel id -> Webhook (memory only)
// Message id -> /ic post id, so the game log can name the poster.
// Memory only, the newest 500.
const posted = new Map();

export const isIcWebhook = (webhookId) => [...hooks.values()].some((h) => h.id === webhookId);
export const icPostFor = (messageId) => posted.get(messageId) ?? null;
const defuse = (s) => String(s ?? '').replace(/@(everyone|here)/gi, '@​$1');

async function webhookFor(channel) {
  const cached = hooks.get(channel.id);
  if (cached) return cached;
  const me = channel.client.user.id;
  const found = (await channel.fetchWebhooks()).find((w) => w.name === WEBHOOK_NAME && w.owner?.id === me && w.token);
  const hook = found ?? await channel.createWebhook({ name: WEBHOOK_NAME, reason: 'Scribbles /ic posts' });
  hooks.set(channel.id, hook);
  return hook;
}

/**
 * Posts a cleared /ic and reports it to the site. Returns the private reply.
 */
export async function postIc(interaction, spec, drupal) {
  const channel = interaction.channel;
  let messageId = '';
  let reply = 'Posted';
  try {
    if (!channel || channel.type !== ChannelType.GuildText) throw Object.assign(new Error('not a text channel'), { code: 'NOT_TEXT' });
    const hook = await webhookFor(channel);
    const avatar = typeof spec.avatar_url === 'string' && /^https:\/\/\S+$/.test(spec.avatar_url) ? spec.avatar_url : undefined;
    const msg = await hook.send({
      content: defuse(spec.content).slice(0, 2000),
      username: defuse(spec.name).slice(0, 80) || 'Character',
      avatarURL: avatar,
      allowedMentions: { parse: [] },
    });
    messageId = msg.id;
    posted.set(msg.id, spec.post_id);
    if (posted.size > 500) posted.delete(posted.keys().next().value);
  } catch (e) {
    hooks.delete(channel?.id);
    reply = e?.code === 50013
      ? "Scribbles can't post here yet: it needs the Manage Webhooks permission on this table (an administrator approves it on the Plan tab)."
      : 'Sorry, the post did not go through. Please try again in a minute.';
    log.warn(`/ic failed in channel ${channel?.id ?? '?'}: ${e?.code ?? e?.name ?? 'error'}`);
  }
  try {
    await drupal.icPosted({ post_id: spec.post_id, message_id: messageId, ok: messageId !== '' });
  } catch (e) {
    log.warn(`Could not report /ic post ${spec.post_id} to the site: ${e.message}`);
  }
  return reply;
}

// --- The plan line. ----------------------------------------------------
// Tried first: allow Manage Permissions and then Manage Webhooks for
// Scribbles' role on game categories. Discord refuses that ("Missing
// Permissions", apply job 1010): a bot without Administrator cannot grant
// itself Manage Permissions in a channel, and it cannot add permissions to
// its own managed role either. So the only way is the owner ticking Manage
// Webhooks on @Scribbles (Server Settings, Roles). The plan shows that as a
// blocked line until it is done; Scribbles never tries to grant it.

/**
 * A blocked plan line while @Scribbles lacks Manage Webhooks and some game
 * has a Discord table; nothing once the owner has granted it.
 */
export function planIcWebhooks(guild, games) {
  const me = guild.members.me;
  if (me.permissions.has(PermissionFlagsBits.ManageWebhooks)) return [];
  const titles = (games ?? []).filter((g) => g.category_id && guild.channels.cache.get(String(g.category_id))?.type === ChannelType.GuildCategory).map((g) => g.title);
  if (!titles.length) return [];
  const role = me.roles.botRole ?? me.roles.highest;
  return [{
    id: '', group: 'ic', kind: 'set-permissions',
    description: `Let Scribbles post /ic messages at game tables (${titles.join(', ')}): the @${role.name} role needs Manage Webhooks. Owner step in Discord: Server Settings, Roles, @${role.name}, turn on Manage Webhooks. Scribbles cannot grant this to itself.`,
    objects: [{ type: 'role', id: role.id, name: `@${role.name}` }],
    spec: { action: 'ic_webhooks' },
    risky: true, blocked: true,
    risk_note: 'blocked: owner step (Scribbles cannot raise its own permissions). Low risk once done: webhooks are used only for /ic posts.',
  }];
}

export async function runIcOp() {
  throw new Error('blocked: the owner turns on Manage Webhooks for @Scribbles in Server Settings, Roles.');
}
