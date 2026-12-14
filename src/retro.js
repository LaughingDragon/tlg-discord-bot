// Retro Gaming: one members-only category with a voice channel and,
// per retro console, a text chat (SLUG-chat) and a forum (SLUG-games). Then
// one forum post per published retro game. Planned from Drupal's consoles and
// games and the target entry marked retro: true; applied only once an
// administrator approves each operation on the Plan tab.
//
// Hard rules:
// - Never delete, rename or move anything; never edit or delete a forum post.
// - The category: View Channel denied for @everyone, allowed for the view
//   roles (the member role), the moderators role and
//   Scribbles' own role. No dice bot, no other permissions.
// - Every channel follows the category (synced); no overwrites of its own.
// - Idempotent: a channel of that name and type in the category, or a forum
//   post with that title in the forum, is reused (its id goes to Drupal).
// - Forum posts go through the posting path (posts.js): @everyone and
//   @here stripped, no pings, one send per 5 seconds, kill switch checked
//   before sending, every post recorded in the ledger.
// - Never edit a role, never read message content (only thread names).
//   Thread permissions on Scribbles' own role are not an operation
//   (Discord does not let a bot change its own managed role). The plan only
//   reports them (thread_perms) and the Plan tab asks the owner to tick
//   them by hand.
import { ChannelType, OverwriteType, PermissionFlagsBits, SortOrderType } from 'discord.js';
import { SETTINGS, SITE_URL } from './config.js';
import { clean, recordPost, sendPaced } from './posts.js';

const lc = (s) => String(s ?? '').trim().toLowerCase();
const isCategory = (c) => c?.type === ChannelType.GuildCategory;
const kids = (guild, cat) => [...guild.channels.cache.values()].filter((c) => c.parentId === cat.id);
const childOf = (guild, cat, name, type) => cat && kids(guild, cat).find((c) => c.type === type && lc(c.name) === lc(name));
const objectOf = (c) => ({ type: isCategory(c) ? 'category' : 'channel', id: c.id, name: c.name });
const snowflake = (v) => /^\d{17,20}$/.test(String(v ?? ''));
// Discord: at most 50 channels in one category, 500 in a server.
export const CATEGORY_LIMIT = 50;
export const SERVER_LIMIT = 500;
const SCRIBBLES_VIEW = ['ViewChannel'];
// What Scribbles' own role should carry for forum posts.
export const THREAD_PERMISSIONS = ['CreatePublicThreads', 'SendMessagesInThreads'];

export const chatName = (slug) => `${slug}-chat`;
export const forumName = (slug) => `${slug}-games`;
export const chatTopic = (c, site) => `Chat for ${c.name}. Games: ${site}/video-games/retro/${c.slug}. Rules: ${site}/video-games/rules`.slice(0, 1024);
export const forumGuidelines = (site) => `One post per game. Rules: ${site}/video-games/rules. No game files.`.slice(0, 4096);
export const postTitle = (g) => clean(`${g.title}${g.year ? ` (${g.year})` : ''}`).slice(0, 100);
export const postText = (g) => clean(`Discussion for ${g.title} on ${g.console_name}. Game page: ${g.url}`).slice(0, 2000);

function cantManage(guild, channel) {
  const p = channel.permissionsFor(guild.members.me);
  return p.has(PermissionFlagsBits.ViewChannel) && p.has(PermissionFlagsBits.ManageChannels) && p.has(PermissionFlagsBits.ManageRoles) ? null
    : `Scribbles cannot see or manage "${channel.name}" (no access for the Scribbles role there), so Discord would refuse this until the owner gives @Scribbles View Channel on it.`;
}

// What Scribbles needs at server level to make forums and start posts.
export function missingPermissions(guild) {
  const p = guild.members.me.permissions;
  return ['ManageChannels', 'ManageRoles', 'ViewChannel', 'CreatePublicThreads', 'SendMessagesInThreads', 'ReadMessageHistory']
    .filter((x) => !p.has(PermissionFlagsBits[x]));
}

// The category's role overwrites: @everyone hidden; the view roles,
// The moderators role and Scribbles may view.
function categoryOverwrites(guild, viewRoles) {
  const allow = new Map();
  for (const name of [...viewRoles, SETTINGS.roles.moderators]) {
    const r = guild.roles.cache.find((x) => x.name === name);
    if (!r) throw new Error(`Role "${name}" does not exist.`);
    if (r.id === guild.roles.everyone.id) throw new Error('Refused: @everyone may not see the Retro Gaming category.');
    allow.set(r.id, ['ViewChannel']);
  }
  allow.set(guild.members.me.roles.highest.id, SCRIBBLES_VIEW);
  return [
    { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: ['ViewChannel'] },
    ...[...allow].map(([id, perms]) => ({ id, type: OverwriteType.Role, allow: perms })),
  ];
}

const synced = (cat) => [...cat.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.toArray(), deny: o.deny.toArray() }));

// Names of the forum's posts (threads), active and archived. Thread names
// only; no message is read.
async function postNames(forum) {
  const out = new Map();
  const active = await forum.threads.fetchActive();
  for (const t of active.threads.values()) if (t.parentId === forum.id) out.set(lc(t.name), t.id);
  let before;
  for (let page = 0; page < 20; page++) {
    const res = await forum.threads.fetchArchived({ type: 'public', limit: 100, before });
    for (const t of res.threads.values()) out.set(lc(t.name), t.id);
    if (!res.hasMore || !res.threads.size) break;
    before = res.threads.last();
  }
  return out;
}

// ---------------------------------------------------------------- plan

// Returns {ops, unmapped, retro: {consoles: [{tid, channel_id?, forum_id?}],
// games: [{nid, thread_id}]}} - the ids of what already exists, for Drupal.
export async function planRetro(guild, target, entry, payload) {
  const ops = [];
  const unmapped = [];
  const found = { consoles: [], games: [] };
  let threadPerms = null;
  const site = SITE_URL;
  const where = `"${entry.name}"`;
  const add = (group, kind, description, objects, spec, { blocked = null, note = '' } = {}) => {
    ops.push({ id: '', group, kind, description, objects, spec, risky: !!blocked, blocked: !!blocked,
      risk_note: blocked ? `blocked: ${blocked}` : (note || 'Low: adds a channel; nothing existing changes.') });
  };
  if (!site.startsWith('https://')) {
    unmapped.push(`${where}: API_URL is not https, so no topics or posts can be written. Nothing is planned for it.`);
    return { ops, unmapped, retro: found };
  }
  const missing = missingPermissions(guild);
  const viewRoles = entry.view_roles ?? [SETTINGS.roles.member];
  for (const r of [...viewRoles, SETTINGS.roles.moderators]) {
    if (!guild.roles.cache.find((x) => x.name === r)) unmapped.push(`${where}: role "${r}" (may view) does not exist.`);
  }
  const cats = [...guild.channels.cache.values()].filter((c) => isCategory(c) && lc(c.name) === lc(entry.name));
  if (cats.length > 1) {
    unmapped.push(`${where}: ${cats.length} categories have this name; nothing is planned until there is one.`);
    return { ops, unmapped, retro: found };
  }
  const cat = cats[0] ?? null;
  const blockedFor = (obj) => (missing.length ? `Scribbles lacks ${missing.join(', ')} on the server.` : (obj ? cantManage(guild, obj) : null));
  const catRef = cat ? objectOf(cat) : { type: 'category', name: entry.name };

  // (a) the category.
  if (!cat) {
    add('retro', 'create', `Create the category "${entry.name}": View Channel denied for @everyone; allowed for ${[...viewRoles.map((r) => `@${r}`), `@${SETTINGS.roles.moderators}`, "Scribbles' role"].join(', ')}. No dice bot, no other permissions. Nothing is in it yet.`,
      [catRef], { action: 'rg_category', name: entry.name, view_roles: viewRoles },
      { blocked: blockedFor(null), note: 'Adds a members-only category; nothing existing changes.' });
  }
  else {
    const everyone = cat.permissionOverwrites.cache.get(guild.roles.everyone.id);
    if (!everyone?.deny.has(PermissionFlagsBits.ViewChannel)) unmapped.push(`${where}: @everyone is not denied View Channel there. No operation is planned for this.`);
  }

  // Channels to create, checked against Discord's limits first.
  const want = [];
  const voice = entry.voice_channel ?? SETTINGS.retroVoiceChannel;
  if (!childOf(guild, cat, voice, ChannelType.GuildVoice)) want.push({ kind: 'voice', name: voice });
  for (const c of payload.consoles ?? []) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(String(c.slug ?? ''))) {
      unmapped.push(`Console "${c.name}" (term ${c.tid}): slug "${c.slug}" cannot be a channel name.`);
      continue;
    }
    const chat = childOf(guild, cat, chatName(c.slug), ChannelType.GuildText);
    const forum = childOf(guild, cat, forumName(c.slug), ChannelType.GuildForum);
    if (chat || forum) found.consoles.push({ tid: c.tid, ...(chat ? { channel_id: chat.id } : {}), ...(forum ? { forum_id: forum.id } : {}) });
    if (chat && (chat.topic ?? '') !== chatTopic(c, site)) unmapped.push(`${where}: #${chat.name} has another topic than planned; it is left as it is.`);
    if (!chat) want.push({ kind: 'chat', console: c });
    if (!forum) want.push({ kind: 'forum', console: c });
  }
  // keep_channels is the record of what the category should hold.
  const expected = new Set([lc(voice), ...(payload.consoles ?? []).flatMap((c) => [chatName(c.slug), forumName(c.slug)])]);
  for (const name of entry.keep_channels ?? []) {
    if (!expected.has(lc(name))) unmapped.push(`${where}: #${name} is listed in keep_channels but is not the voice channel or a console's chat or forum.`);
  }
  for (const ch of cat ? kids(guild, cat) : []) {
    if (!expected.has(lc(ch.name))) unmapped.push(`${where}: #${ch.name} is in the category but not in the target; it is left as it is.`);
  }
  const inCat = cat ? kids(guild, cat).length : 0;
  const inServer = [...guild.channels.cache.values()].length;
  const limit = inCat + want.length > CATEGORY_LIMIT ? `"${entry.name}" would hold ${inCat + want.length} channels; Discord allows ${CATEGORY_LIMIT}.`
    : (inServer + want.length + (cat ? 0 : 1) > SERVER_LIMIT ? `the server would have ${inServer + want.length + 1} channels; Discord allows ${SERVER_LIMIT}.` : null);
  if (limit) unmapped.push(`${where}: ${limit} The channel operations are blocked.`);

  // (b) the voice channel, (c) per console: chat, then forum.
  for (const w of want) {
    const blocked = limit ?? blockedFor(cat);
    if (w.kind === 'voice') {
      add('retro', 'create', `Create the voice channel "${w.name}" in "${entry.name}", following the category's permissions (no overwrites of its own).`,
        [{ type: 'channel', name: w.name }, catRef], { action: 'rg_voice', category: entry.name, category_id: cat?.id ?? null, name: w.name }, { blocked });
      continue;
    }
    const c = w.console;
    if (w.kind === 'chat') {
      const topic = chatTopic(c, site);
      add('retro', 'create', `${c.name}: create the text channel #${chatName(c.slug)} in "${entry.name}", following the category's permissions. Topic: "${topic}".`,
        [{ type: 'channel', name: chatName(c.slug) }, catRef], { action: 'rg_chat', category: entry.name, category_id: cat?.id ?? null, tid: c.tid, console: c.name, name: chatName(c.slug), topic }, { blocked });
    }
    else {
      const guidelines = forumGuidelines(site);
      add('retro', 'create', `${c.name}: create the forum #${forumName(c.slug)} in "${entry.name}", following the category's permissions, sorted by recent activity. Guidelines: "${guidelines}".`,
        [{ type: 'channel', name: forumName(c.slug) }, catRef], { action: 'rg_forum', category: entry.name, category_id: cat?.id ?? null, tid: c.tid, console: c.name, name: forumName(c.slug), guidelines }, { blocked });
    }
  }

  // Thread permissions on Scribbles' own role, for the Plan tab's
  // notice. Required when the server-level check finds Scribbles lacking
  // them (posts are then blocked); optional while @everyone carries them.
  const own = guild.members.me.roles.botRole ?? guild.members.me.roles.highest;
  const lacking = THREAD_PERMISSIONS.filter((x) => !own.permissions.has(PermissionFlagsBits[x]));
  if (lacking.length) threadPerms = { role: own.name, lacking, required: lacking.some((x) => missing.includes(x)) };

  // One forum post per published retro game whose console has
  // a forum (Drupal sends only those without a thread id).
  const names = new Map();
  for (const g of payload.games ?? []) {
    const label = `"${g.title}" (node ${g.nid})`;
    const forum = snowflake(g.forum_id) ? guild.channels.cache.get(String(g.forum_id)) : null;
    if (!forum || forum.type !== ChannelType.GuildForum) {
      unmapped.push(`Retro game ${label}: the ${g.console_name} forum (${g.forum_id || 'no id'}) was not found on the server.`);
      continue;
    }
    if (!/^\/[^\s]*$/.test(String(g.path ?? ''))) {
      unmapped.push(`Retro game ${label}: no page path for the post.`);
      continue;
    }
    g.url = site + g.path;
    if (!names.has(forum.id)) {
      try {
        names.set(forum.id, await postNames(forum));
      } catch (e) {
        unmapped.push(`Retro game posts in #${forum.name}: the existing posts could not be listed (${e?.code === 50013 || e?.code === 50001 ? 'missing permission' : e.message}); nothing is planned there.`);
        names.set(forum.id, null);
      }
    }
    const existing = names.get(forum.id);
    if (existing === null) continue;
    const title = postTitle(g);
    if (existing.has(lc(title))) {
      found.games.push({ nid: g.nid, thread_id: existing.get(lc(title)) });
      continue;
    }
    existing.set(lc(title), null);
    const text = postText(g);
    add('retro-post', 'post', `Start the forum post "${title}" in #${forum.name}. First message: "${text}". No pings. The game page's "Open game post" link appears once it exists.`,
      [objectOf(forum)], { action: 'rg_post', retro_game: g.nid, forum_id: forum.id, title, text },
      { blocked: missing.length ? `Scribbles lacks ${missing.join(', ')} on the server.` : null, note: 'Low: one new post by Scribbles; it is never edited or deleted.' });
  }
  return { ops, unmapped, retro: found, thread_perms: threadPerms };
}

// ---------------------------------------------------------------- apply

const why = (op, what) => `Scribbles ${op.id} (Retro Gaming: ${what})`;

function theCategory(guild, s) {
  if (s.category_id) {
    const c = guild.channels.cache.get(String(s.category_id));
    if (isCategory(c)) return c;
  }
  const named = [...guild.channels.cache.values()].filter((c) => isCategory(c) && lc(c.name) === lc(s.category));
  if (named.length !== 1) throw new Error(named.length ? `Refused: ${named.length} categories are named "${s.category}".` : `The category "${s.category}" does not exist (yet). Approve and run its create operation first.`);
  return named[0];
}

function checkRoom(guild, cat) {
  if (kids(guild, cat).length >= CATEGORY_LIMIT) throw new Error(`Refused: "${cat.name}" already holds ${CATEGORY_LIMIT} channels.`);
  if (guild.channels.cache.size >= SERVER_LIMIT) throw new Error(`Refused: the server already has ${SERVER_LIMIT} channels.`);
}

export async function runRetroOp(guild, op, { isEnabled }) {
  const s = op.spec;
  switch (s.action) {
    case 'rg_category': {
      const existing = [...guild.channels.cache.values()].filter((c) => isCategory(c) && lc(c.name) === lc(s.name));
      if (existing.length) return { note: 'already exists', touched: [] };
      const cat = await guild.channels.create({ name: s.name, type: ChannelType.GuildCategory, reason: why(op, 'category'), permissionOverwrites: categoryOverwrites(guild, s.view_roles ?? [SETTINGS.roles.member]) });
      return { note: 'category created', touched: [cat.id] };
    }
    case 'rg_voice': {
      const cat = theCategory(guild, s);
      if (childOf(guild, cat, s.name, ChannelType.GuildVoice)) return { note: 'already exists', touched: [] };
      checkRoom(guild, cat);
      const ch = await guild.channels.create({ name: s.name, type: ChannelType.GuildVoice, parent: cat.id, reason: why(op, 'voice'), permissionOverwrites: synced(cat) });
      return { note: 'created', touched: [ch.id] };
    }
    case 'rg_chat': {
      const cat = theCategory(guild, s);
      const have = childOf(guild, cat, s.name, ChannelType.GuildText);
      if (have) return { note: 'already exists', touched: [], retro_console: { tid: s.tid, channel_id: have.id } };
      checkRoom(guild, cat);
      const ch = await guild.channels.create({ name: s.name, type: ChannelType.GuildText, parent: cat.id, topic: s.topic, reason: why(op, s.console), permissionOverwrites: synced(cat) });
      return { note: 'created', touched: [ch.id], retro_console: { tid: s.tid, channel_id: ch.id } };
    }
    case 'rg_forum': {
      const cat = theCategory(guild, s);
      const have = childOf(guild, cat, s.name, ChannelType.GuildForum);
      if (have) return { note: 'already exists', touched: [], retro_console: { tid: s.tid, forum_id: have.id } };
      checkRoom(guild, cat);
      const ch = await guild.channels.create({ name: s.name, type: ChannelType.GuildForum, parent: cat.id, topic: s.guidelines, defaultSortOrder: SortOrderType.LatestActivity,
        reason: why(op, s.console), permissionOverwrites: synced(cat) });
      return { note: 'created', touched: [ch.id], retro_console: { tid: s.tid, forum_id: ch.id } };
    }
    case 'rg_post': {
      const forum = guild.channels.cache.get(String(s.forum_id));
      if (!forum || forum.type !== ChannelType.GuildForum) throw new Error('The forum no longer exists.');
      const title = clean(s.title).slice(0, 100);
      const text = clean(s.text).slice(0, 2000);
      if (!title || !text) throw new Error('Refused: the post title or message is empty.');
      const existing = (await postNames(forum)).get(lc(title));
      if (existing) return { note: 'a post with this title exists; adopted, nothing posted', touched: [], retro_game: { nid: s.retro_game, thread_id: existing } };
      const thread = await sendPaced(isEnabled, () => forum.threads.create({ name: title, message: { content: text, allowedMentions: { parse: [] } }, reason: why(op, 'game post') }));
      recordPost({ message_id: thread.id, channel_id: forum.id, key: 'retro-forum', thread_id: thread.id, nid: s.retro_game, at: new Date().toISOString() });
      return { note: 'post started', touched: [forum.id], retro_game: { nid: s.retro_game, thread_id: thread.id } };
    }
    case 'rg_role_threads':
      // No longer generated; refused if an old plan still holds it.
      throw new Error("Refused: Scribbles does not change its own role. Tick the thread permissions on @Scribbles in Server Settings > Roles.");
    default:
      throw new Error(`Unknown action "${s.action}".`);
  }
}
