// Video game chats: one text channel per video game in
// the category the target marks with video_games: true, sharing its one
// voice channel. Planned from Drupal's requested games and the target, and
// applied only once an administrator approves each operation on the Plan tab.
//
// Hard rules:
// - Never delete anything. Never touch a channel outside this category,
//   except moving the channels named in move_to_archive into the archive
//   category, which is created first if missing.
// - A new chat channel follows the category's permissions (synced); no
//   overwrites of its own and never a voice channel per game.
// - Renames only for the channels named in rename_channels.
// - Personal overwrites are removed one person at a time, only for people
//   who hold the member role and are linked to a site account.
// - Never edit a role, never read or post messages.
import { ChannelType, OverwriteType, PermissionFlagsBits } from 'discord.js';
import { SETTINGS } from './config.js';

const lc = (s) => String(s ?? '').trim().toLowerCase();
const isCategory = (c) => c?.type === ChannelType.GuildCategory;
const kids = (guild, cat) => [...guild.channels.cache.values()].filter((c) => c.parentId === cat.id);
const childNamed = (guild, cat, name) => kids(guild, cat).find((c) => lc(c.name) === lc(name));
const objectOf = (c) => ({ type: isCategory(c) ? 'category' : 'channel', id: c.id, name: c.name });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_NAME = 90;

function cantManage(guild, channel) {
  const p = channel.permissionsFor(guild.members.me);
  return p.has(PermissionFlagsBits.ViewChannel) && p.has(PermissionFlagsBits.ManageChannels) && p.has(PermissionFlagsBits.ManageRoles) ? null
    : `Scribbles cannot see or manage "${channel.name}" (no access for the Scribbles role there), so Discord would refuse this until the owner gives @Scribbles View Channel on it.`;
}

// "Baldur's Gate 3" -> "baldurs-gate-3-chat": lowercase, letters, digits and
// hyphens only, at most 90 characters including any "-2" suffix.
export function chatName(title, n = 1) {
  const base = lc(title).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'game';
  const suffix = `-chat${n > 1 ? `-${n}` : ''}`;
  return base.slice(0, MAX_NAME - suffix.length).replace(/-+$/, '') + suffix;
}

export const chatTopic = (game) => `Chat for ${game.title}. Players and store links: ${game.url}`.slice(0, 1024);

// The channel made for this game: a text channel in the category whose topic
// carries the game's page URL.
const madeFor = (ch, game) => ch.type === ChannelType.GuildText && !!game.url && String(ch.topic ?? '').includes(game.url);

function viewBit(channel, id) {
  const ow = channel.permissionOverwrites.cache.get(id);
  if (ow?.allow.has(PermissionFlagsBits.ViewChannel)) return true;
  if (ow?.deny.has(PermissionFlagsBits.ViewChannel)) return false;
  return null;
}

// ---------------------------------------------------------------- plan

// Returns {ops, unmapped, waiting, video_games}. video_games lists the
// requested games whose channel already exists, so Drupal can store it.
export function planVideoChats(guild, target, entry, cat, payload) {
  const ops = [];
  const unmapped = [];
  const waiting = [];
  const found = [];
  const where = `"${entry.name}"`;
  const add = (kind, description, objects, spec, { risky = false, blocked = null, note = '' } = {}) => {
    ops.push({ id: '', group: 'video-game', kind, description, objects, spec,
      risky: risky || !!blocked, blocked: !!blocked,
      risk_note: blocked ? `blocked: ${blocked}` : (note || 'Low: reversible.') });
  };
  const renames = Object.entries(entry.rename_channels ?? {});
  const renamedTo = new Map(renames.map(([from, to]) => [lc(to), from]));
  // A channel by its target name, or by its old name while the rename is pending.
  const byTargetName = (name) => childNamed(guild, cat, name) ?? (renamedTo.has(lc(name)) ? childNamed(guild, cat, renamedTo.get(lc(name))) : undefined);

  // Members only (item 1, 7): checked, never changed here (the gate owns these bits).
  const memberRole = guild.roles.cache.find((r) => r.name === (target.gate?.member_role ?? SETTINGS.roles.member));
  if (entry.hidden_from_everyone && viewBit(cat, guild.roles.everyone.id) !== false) {
    unmapped.push(`${where}: should be hidden from @everyone, but @everyone is not denied View Channel there. No operation is planned for this.`);
  }
  for (const r of entry.view_roles ?? []) {
    const role = guild.roles.cache.find((x) => x.name === r);
    if (!role) unmapped.push(`${where}: role "${r}" (may view) does not exist.`);
    else if (viewBit(cat, role.id) !== true) unmapped.push(`${where}: @${r} should see it, but has no View Channel allow there. No operation is planned for this.`);
  }
  for (const name of entry.keep_channels ?? []) {
    if (!byTargetName(name)) unmapped.push(`${where}: channel #${name} (to keep) was not found in it.`);
  }

  // Renames, each its own operation.
  for (const [from, to] of renames) {
    const ch = childNamed(guild, cat, from);
    if (childNamed(guild, cat, to)) {
      if (ch) unmapped.push(`${where}: #${from} cannot become #${to}: a channel with that name already exists.`);
      continue;
    }
    if (!ch) {
      unmapped.push(`${where}: #${from} (to rename to #${to}) was not found in it.`);
      continue;
    }
    add('rename', `Rename #${from} to #${to} in "${cat.name}". The channel id stays, so links and pins keep working; permissions and messages are unchanged.`,
      [objectOf(ch)], { action: 'vg_rename', id: ch.id, category_id: cat.id, from: ch.name, to }, { blocked: cantManage(guild, ch), note: 'Low: name only; reversible.' });
  }

  // Topics, each its own operation.
  for (const [name, topic] of Object.entries(entry.topics ?? {})) {
    const ch = byTargetName(name);
    if (!ch) {
      unmapped.push(`${where}: #${name} (topic) was not found in it.`);
      continue;
    }
    if (ch.type !== ChannelType.GuildText) {
      unmapped.push(`${where}: #${name} is not a text channel, so it has no topic.`);
      continue;
    }
    if ((ch.topic ?? '') === topic) continue;
    add('set-topic', `Set the topic of #${name}${lc(ch.name) !== lc(name) ? ` (now #${ch.name})` : ''} to "${topic}"${ch.topic ? ` (was "${ch.topic}")` : ''}.`,
      [objectOf(ch)], { action: 'vg_topic', id: ch.id, category_id: cat.id, channel: name, topic }, { blocked: cantManage(guild, ch), note: 'Low: topic text only; reversible.' });
  }

  // One new channel per requested game.
  const taken = new Set(kids(guild, cat).map((c) => lc(c.name)));
  for (const name of renamedTo.keys()) taken.add(name);
  for (const game of payload.video_games ?? []) {
    if (game.status !== 'requested') continue;
    const label = `"${game.title}" (node ${game.nid})`;
    const mine = kids(guild, cat).find((c) => madeFor(c, game));
    if (mine) {
      found.push({ nid: game.nid, channel_id: mine.id });
      continue;
    }
    if (!game.url?.startsWith('https://')) {
      unmapped.push(`Video game ${label}: no https page URL to put in the topic.`);
      continue;
    }
    let n = 1;
    while (taken.has(chatName(game.title, n)) && n < 50) n++;
    const name = chatName(game.title, n);
    taken.add(name);
    const topic = chatTopic(game);
    add('create', `${game.title}: create the text channel #${name} in "${cat.name}", following the category's permissions (no overwrites of its own). Topic: "${topic}". The game's chat link appears once it exists.`,
      [{ type: 'channel', name }, objectOf(cat)], { action: 'vg_channel', video_game: game.nid, title: game.title, url: game.url, name, topic, category_id: cat.id },
      { blocked: cantManage(guild, cat), note: 'Low: adds a channel; nothing existing changes.' });
  }

  // Move the duplicate chat into the archive category.
  const archiveSpec = target.archive;
  const toArchive = (entry.move_to_archive ?? []).map((name) => [name, childNamed(guild, cat, name)]);
  for (const [name, ch] of toArchive) if (!ch) unmapped.push(`${where}: #${name} (to move to the archive) was not found in it.`);
  const moving = toArchive.filter(([, ch]) => ch).map(([, ch]) => ch);
  if (moving.length && archiveSpec?.name) {
    const archive = [...guild.channels.cache.values()].filter((c) => isCategory(c) && lc(c.name) === lc(archiveSpec.name));
    const viewRoles = (archiveSpec.view_roles ?? []).map((r) => [r, guild.roles.cache.find((x) => x.name === r)]);
    for (const [r, role] of viewRoles) if (!role) unmapped.push(`Archive: role "${r}" (may view) does not exist.`);
    if (archive.length > 1) {
      unmapped.push(`Archive: ${archive.length} categories are named "${archiveSpec.name}"; nothing is moved until there is one.`);
    }
    else {
      if (!archive.length) {
        const roles = viewRoles.filter(([, role]) => role).map(([r]) => `@${r}`);
        add('create', `Create the category "${archiveSpec.name}": View Channel denied for @everyone${memberRole ? ` and @${memberRole.name}` : ''}; allowed for ${[...roles, "Scribbles' role"].join(', ')}. Nothing else is in it yet.`,
          [{ type: 'category', name: archiveSpec.name }], { action: 'vg_archive_category', name: archiveSpec.name, view_roles: archiveSpec.view_roles ?? [], member_role: memberRole?.name ?? null },
          { risky: true, note: 'Adds a hidden category for archived channels. Approve it together with the move below.' });
      }
      for (const ch of moving) {
        const people = [...ch.permissionOverwrites.cache.values()].filter((o) => o.type === OverwriteType.Member).length;
        add('archive', `Move #${ch.name} from "${cat.name}" to "${archiveSpec.name}" and sync its permissions to that category${people ? `, which removes its ${people} personal overwrite(s)` : ''}. Members no longer see it; ${SETTINGS.roles.moderators} and Scribbles do. Nothing is deleted; its messages stay.`,
          [objectOf(ch), ...(archive.length ? [objectOf(archive[0])] : [{ type: 'category', name: archiveSpec.name }])],
          { action: 'vg_archive', id: ch.id, name: ch.name, category_id: cat.id, archive: archiveSpec.name, archive_id: archive[0]?.id ?? null },
          { risky: true, blocked: cantManage(guild, ch) ?? (archive[0] ? cantManage(guild, archive[0]) : null), note: `Hides #${ch.name} from members. Reversible by moving it back.` });
      }
    }
  }
  else if (moving.length) {
    unmapped.push(`${where}: move_to_archive needs a top-level "archive: {name, view_roles}" in the target.`);
  }

  // Personal overwrites, one person at a time.
  const linked = new Set((payload.linked_discord_ids ?? []).map(String));
  const archivedIds = new Set(moving.map((c) => c.id));
  for (const username of entry.remove_personal_overwrites ?? []) {
    const member = guild.members.cache.find((m) => lc(m.user.username) === lc(username));
    if (!member) {
      unmapped.push(`${where}: ${username} (personal overwrites to remove) is not on the server.`);
      continue;
    }
    const objects = [cat, ...kids(guild, cat)].filter((c) => !archivedIds.has(c.id) && c.permissionOverwrites.cache.get(member.id)?.type === OverwriteType.Member);
    if (!objects.length) continue;
    const hasRole = !!memberRole && member.roles.cache.has(memberRole.id);
    if (!hasRole || !linked.has(member.id)) {
      waiting.push({ name: member.user.username, has_role: hasRole, linked: linked.has(member.id) });
      continue;
    }
    const n = objects.filter((c) => c.id !== cat.id).length;
    add('remove-overwrite', `Remove ${member.user.username}'s personal overwrite on "${cat.name}"${n ? ` and on its ${n} channel(s)` : ''}. They hold @${memberRole.name}, which gives them the same access.`,
      objects.map(objectOf), { action: 'vg_cleanup', category_id: cat.id, ids: objects.map((c) => c.id), member_id: member.id, username: member.user.username, member_role: memberRole.name },
      { risky: true, blocked: objects.map((c) => cantManage(guild, c)).find(Boolean), note: `Removes this person's own access; they keep access through @${memberRole.name}. Approve each one yourself.` });
  }
  return { ops, unmapped, waiting, video_games: found };
}

// ---------------------------------------------------------------- apply

const why = (op, what) => `Scribbles ${op.id} (video game chats: ${what})`;

function inCategory(guild, s) {
  const cat = guild.channels.cache.get(String(s.category_id));
  if (!isCategory(cat)) throw new Error('The video game chat category no longer exists.');
  return cat;
}

function childById(guild, cat, id, what) {
  const ch = guild.channels.cache.get(String(id));
  if (!ch || ch.parentId !== cat.id) throw new Error(`Refused: ${what} is no longer in "${cat.name}".`);
  return ch;
}

export async function runVideoChatOp(guild, op) {
  const s = op.spec;
  switch (s.action) {
    case 'vg_rename': {
      const cat = inCategory(guild, s);
      const ch = childById(guild, cat, s.id, `#${s.from}`);
      if (ch.name === s.to) return { note: 'already renamed', touched: [] };
      if (childNamed(guild, cat, s.to)) throw new Error(`Refused: #${s.to} already exists in "${cat.name}".`);
      await ch.setName(s.to, why(op, 'rename'));
      return { note: 'renamed', touched: [ch.id] };
    }
    case 'vg_topic': {
      const cat = inCategory(guild, s);
      const ch = childById(guild, cat, s.id, `#${s.channel}`);
      if ((ch.topic ?? '') === s.topic) return { note: 'topic already set', touched: [] };
      await ch.setTopic(s.topic, why(op, 'topic'));
      return { note: 'topic set', touched: [ch.id] };
    }
    case 'vg_channel': {
      const cat = inCategory(guild, s);
      const game = { title: s.title, url: s.url };
      const mine = kids(guild, cat).find((c) => madeFor(c, game));
      if (mine) return { note: 'already exists', touched: [], video_game: { nid: s.video_game, channel_id: mine.id } };
      if (childNamed(guild, cat, s.name)) throw new Error(`Refused: #${s.name} now exists in "${cat.name}" for something else. Generate a new plan.`);
      // Same overwrites as the category, so the channel follows it (synced).
      const ch = await guild.channels.create({ name: s.name, type: ChannelType.GuildText, parent: cat.id, topic: s.topic, reason: why(op, s.title),
        permissionOverwrites: [...cat.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.toArray(), deny: o.deny.toArray() })) });
      return { note: 'created', touched: [ch.id], video_game: { nid: s.video_game, channel_id: ch.id } };
    }
    case 'vg_archive_category': {
      const existing = [...guild.channels.cache.values()].filter((c) => isCategory(c) && lc(c.name) === lc(s.name));
      if (existing.length) return { note: 'already exists', touched: [] };
      const deny = [guild.roles.everyone.id];
      if (s.member_role) {
        const m = guild.roles.cache.find((r) => r.name === s.member_role);
        if (m) deny.push(m.id);
      }
      const allow = [guild.members.me.roles.highest.id];
      for (const name of s.view_roles ?? []) {
        const r = guild.roles.cache.find((x) => x.name === name);
        if (!r) throw new Error(`Role "${name}" does not exist.`);
        if (r.id === guild.roles.everyone.id || r.name === s.member_role) throw new Error(`Refused: @${name} may not see the archive.`);
        allow.push(r.id);
      }
      const cat = await guild.channels.create({ name: s.name, type: ChannelType.GuildCategory, reason: why(op, 'archive category'),
        permissionOverwrites: [...deny.map((id) => ({ id, type: OverwriteType.Role, deny: ['ViewChannel'] })),
          ...[...new Set(allow)].map((id) => ({ id, type: OverwriteType.Role, allow: ['ViewChannel'] }))] });
      return { note: 'category created', touched: [cat.id] };
    }
    case 'vg_archive': {
      const archive = s.archive_id ? guild.channels.cache.get(String(s.archive_id))
        : [...guild.channels.cache.values()].find((c) => isCategory(c) && lc(c.name) === lc(s.archive));
      if (!isCategory(archive)) throw new Error(`The category "${s.archive}" does not exist (yet). Approve and run its create operation first.`);
      const ch = guild.channels.cache.get(String(s.id));
      if (!ch) throw new Error(`#${s.name} no longer exists.`);
      if (ch.parentId === archive.id) {
        if (ch.permissionsLocked) return { note: 'already archived', touched: [] };
        await ch.lockPermissions();
        return { note: 'permissions synced', touched: [ch.id] };
      }
      if (ch.parentId !== String(s.category_id)) throw new Error(`Refused: #${s.name} is no longer in the video game chat category.`);
      if (ch.type === ChannelType.GuildCategory) throw new Error(`Refused: "${s.name}" is a category.`);
      await ch.setParent(archive.id, { lockPermissions: true, reason: why(op, 'archive') });
      return { note: `moved to "${archive.name}"`, touched: [ch.id] };
    }
    case 'vg_cleanup': {
      const cat = inCategory(guild, s);
      const role = guild.roles.cache.find((r) => r.name === s.member_role);
      const member = await guild.members.fetch({ user: String(s.member_id), force: true }).catch(() => null);
      if (!role || !member || !member.roles.cache.has(role.id)) throw new Error(`Refused: ${s.username} does not hold @${s.member_role} now, so their own access stays.`);
      const touched = [];
      // Channels first, the category last.
      for (const id of [...(s.ids ?? []).filter((i) => i !== cat.id), cat.id]) {
        const ch = guild.channels.cache.get(id);
        if (!ch || (ch.id !== cat.id && ch.parentId !== cat.id)) continue;
        const ow = ch.permissionOverwrites.cache.get(String(s.member_id));
        if (!ow || ow.type !== OverwriteType.Member) continue;
        await ow.delete(why(op, `cleanup for ${s.username}`));
        touched.push(id);
        await sleep(1000);
      }
      return { note: touched.length ? `personal overwrite removed on ${touched.length}` : 'already removed', touched };
    }
    default:
      throw new Error(`Unknown action "${s.action}".`);
  }
}
