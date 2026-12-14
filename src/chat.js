// Scribbles chats, rule-based (no AI, no outside service).
//
// - Answers ONLY a message that @mentions Scribbles or replies to one of its
//   messages, in channels the site switched on. Never speaks first, except
//   the one welcome line per member (asked from the site).
// - Ignores bots and DMs. Mentions nobody (allowedMentions empty).
// - Matching happens here: the message text never leaves Scribbles and is
//   never logged or stored. The site only gets a category name and counts it.
// - Cool-downs live in memory: one reply per person per N seconds, at most M
//   replies a minute per channel. Over a limit: silent.
import { PermissionFlagsBits } from 'discord.js';
import { log } from './log.js';
import { SETTINGS } from './config.js';

const RULES_MS = 60_000;
const MAX = 400;

let client = null;
let drupal = null;
let rules = { enabled: false, all: false, excluded: new Set(), channels: new Set(), categories: [], fallback: false, user_cooldown: 20, channel_per_minute: 6, welcome_channel_id: '', welcome_channel_name: SETTINGS.channels.welcome };
const lastReply = new Map();   // user id -> time of the last reply to them
const channelHits = new Map(); // channel id -> times of replies in the last minute

export function startChat(c, api) {
  client = c;
  drupal = api;
  refreshChatRules();
  setInterval(refreshChatRules, RULES_MS);
}

export async function refreshChatRules() {
  if (!drupal) return;
  try {
    const r = await drupal.chatRules();
    rules = normalize(r);
  } catch {
    // Site unreachable: keep the last rules (a switched-off chat stays off).
  }
}

export function normalize(r) {
  const cats = (Array.isArray(r?.categories) ? r.categories : [])
    .filter((c) => typeof c?.name === 'string' && Array.isArray(c.keywords))
    .map((c) => ({ name: c.name, keywords: new Set(c.keywords.map((k) => String(k).toLowerCase())) }));
  return {
    enabled: r?.enabled === true,
    // Every channel Scribbles may read and post in, minus exclusions.
    all: r?.all_channels === true,
    excluded: new Set((Array.isArray(r?.excluded) ? r.excluded : []).map(String)),
    channels: new Set((Array.isArray(r?.channels) ? r.channels : []).map(String)),
    categories: cats,
    fallback: r?.fallback === true,
    user_cooldown: Math.max(1, Number(r?.user_cooldown) || 20),
    channel_per_minute: Math.max(1, Number(r?.channel_per_minute) || 6),
    welcome_channel_id: typeof r?.welcome_channel_id === 'string' ? r.welcome_channel_id : '',
    welcome_channel_name: typeof r?.welcome_channel_name === 'string' && r.welcome_channel_name ? r.welcome_channel_name : SETTINGS.channels.welcome,
  };
}

export const chatOn = () => rules.enabled;

/** Lowercase whole words, mentions and channel links removed. */
export function words(text) {
  const plain = String(text ?? '').replace(/<(@[!&]?|#)\d+>/g, ' ').toLowerCase();
  return plain.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The first category whose keyword is one of the words, else fallback (or null). */
export function categoryFor(text, r = rules) {
  const w = new Set(words(text));
  for (const c of r.categories) {
    for (const k of c.keywords) if (w.has(k)) return c.name;
  }
  return r.fallback ? 'fallback' : null;
}

/**
 * In "all channels" mode, any text channel (voice-channel chat and
 * threads included) where Discord lets Scribbles see and post, unless the
 * site left it out; otherwise only the listed channels.
 */
export function channelAllowed(message, r = rules) {
  const id = String(message.channelId ?? '');
  if (!r.all) return r.channels.has(id);
  if (r.excluded.has(id) || (message.channel?.parentId && r.excluded.has(String(message.channel.parentId)))) return false;
  const me = message.guild?.members?.me ?? client?.user;
  const perms = me && message.channel?.permissionsFor?.(me);
  if (!perms) return false;
  const send = message.channel?.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  return perms.has(PermissionFlagsBits.ViewChannel) && perms.has(send) && perms.has(PermissionFlagsBits.ReadMessageHistory);
}

/** Which permissions are missing in this channel (names only). */
function missing(message) {
  const me = message.guild?.members?.me ?? client?.user;
  const perms = me && message.channel?.permissionsFor?.(me);
  if (!perms) return ['permissions unknown'];
  const need = { ViewChannel: PermissionFlagsBits.ViewChannel, ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory, [message.channel?.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages']: message.channel?.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages };
  return Object.entries(need).filter(([, f]) => !perms.has(f)).map(([n]) => n);
}

/** Is this message for Scribbles: a direct @mention, or a reply to it? */
async function addressed(message) {
  const me = client?.user?.id;
  if (!me) return false;
  if (message.mentions?.users?.has(me)) return true;
  // Typing @Scribbles often picks Scribbles' own (managed) role.
  const botRole = message.guild?.members?.me?.roles?.botRole?.id;
  if (botRole && message.mentions?.roles?.has(botRole)) return true;
  if (message.mentions?.roles?.some?.((r) => r.tags?.botId === me)) return true;
  if (!message.reference?.messageId) return false;
  if (message.mentions?.repliedUser?.id) return message.mentions.repliedUser.id === me;
  try {
    const ref = await message.fetchReference();
    return ref?.author?.id === me;
  } catch {
    return false;
  }
}

/** Cool-downs; true when a reply is allowed now (and records it). */
export function allow(userId, channelId, now = Date.now(), r = rules) {
  if (now - (lastReply.get(userId) ?? 0) < r.user_cooldown * 1000) return false;
  const hits = (channelHits.get(channelId) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= r.channel_per_minute) {
    channelHits.set(channelId, hits);
    return false;
  }
  hits.push(now);
  channelHits.set(channelId, hits);
  lastReply.set(userId, now);
  return true;
}

export function resetCooldowns() {
  lastReply.clear();
  channelHits.clear();
}

const defuse = (s) => String(s ?? '').replace(/@(everyone|here)/gi, '@​$1');

/** Fills {name}, keeps it safe and short. */
export function fill(line, name) {
  return defuse(String(line).split('{name}').join(name || 'friend')).slice(0, MAX);
}

/** Events.MessageCreate. */
export async function onChatMessage(message) {
  if (!rules.enabled || !message?.guild || message.author?.bot || message.system) return;
  if (!(await addressed(message))) return;
  // From here the message is for Scribbles: a silent skip gets one log line
  // with the reason and the channel id. Never the message text.
  const skip = (why) => log.info(`Chat: not answered in ${message.channelId} (${why}).`);
  if (!channelAllowed(message)) return skip(rules.all ? `no permission to post here, or left out (${missing(message).join(', ') || 'excluded'})` : 'channel not switched on');
  const category = categoryFor(message.content);
  if (!category) return skip('no category matched and fallback has no lines');
  if (!allow(message.author.id, message.channelId)) return skip('cool-down');
  let res;
  try {
    res = await drupal.chatLine({ category });
  } catch (e) {
    return skip(`site unreachable: ${e?.name ?? 'error'}`);
  }
  if (typeof res?.text !== 'string' || !res.text.trim()) return skip(`site gave no line for ${category}`);
  log.info(`Chat: answered in ${message.channelId} (${category}).`);
  const name = message.member?.displayName ?? message.author.globalName ?? message.author.username;
  await message.reply({ content: fill(res.text, name), allowedMentions: { parse: [], repliedUser: false } })
    .catch((e) => log.warn(`Chat: reply not posted (${e?.code ?? e?.name ?? 'error'}).`));
}

/**
 * The one welcome line for a linked member (job 'chat-welcome', or they
 * joined the server already linked). The site decides; returns what happened.
 */
export async function welcomeMember(guild, discordId) {
  if (!guild || !/^\d{15,25}$/.test(String(discordId))) return { posted: false, reason: 'no member' };
  const res = await drupal.chatWelcome({ discord_id: String(discordId) });
  if (typeof res?.text !== 'string' || !res.text.trim()) return { posted: false, reason: 'not due (chat off, not linked, already welcomed, or no welcome lines)' };
  const channel = (res.channel_id && guild.channels.cache.get(res.channel_id))
    || guild.channels.cache.find((c) => c.name === (res.channel_name || SETTINGS.channels.welcome) && c.isTextBased?.());
  if (!channel) return { posted: false, reason: 'welcome channel not found' };
  const member = await guild.members.fetch(String(discordId)).catch(() => null);
  const name = member?.displayName ?? 'friend';
  await channel.send({ content: fill(res.text, name), allowedMentions: { parse: [] } });
  return { posted: true };
}
