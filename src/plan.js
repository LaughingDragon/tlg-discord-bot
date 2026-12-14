// Conversion plans: 'plan' compares the live server with the target
// structure from Drupal and lists operations, changing nothing. 'apply' runs
// only the operations an administrator approved.
//
// Hard rules, enforced here as well as by the plan:
// - Delete only objects named with delete: true or in delete_channels; never
//   roles, never members, never unnamed objects. A category is deleted only
//   once it holds no channels; each delete is its own risky op that the owner
//   approves on the Plan tab. (Nothing is hidden or archived, and no category is
//   ever created.) Video game chats bring back
//   one exception, in videochats.js: channels named in move_to_archive move
//   to the archive category, which is created first if missing.
// - Never touch a category or channel that the target does not name.
// - Never edit @everyone's role, the moderators role or the dice bot's
//   role, and never change a member's roles. Channel overwrites for a role
//   are not edits of the role: a read-only channel may give its post_roles
//   (e.g. the moderators role) an overwrite to post, and grants may name
//   the moderators role, never @everyone or the dice bot's role.
// - Never read or post messages.
// - The gate changes only the View Channel bit of four role overwrites
//   (@everyone, the member role, the moderators role and Scribbles' own role) and
//   restores exactly what it recorded. It never touches public categories,
//   categories or channels with their own private access list, or objects the
//   target does not name.
// - Game tables follow their own rules in tables.js; they never delete.
// - Video game chats follow their own rules in videochats.js.
// - Retro Gaming follows its own rules in retro.js: it creates its
//   one category, a voice channel and a chat and a forum per console, and
//   starts one forum post per retro game. It never deletes, renames or moves.
import { ChannelType, OverwriteType, PermissionFlagsBits } from 'discord.js';
import { log } from './log.js';
import { fetchMembers } from './audit.js';
import { planGames, runTableOp, summary } from './tables.js';
import { CHANNELS as POST_CHANNELS } from './posts.js';
import { planVideoChats, runVideoChatOp } from './videochats.js';
import { planRetro, runRetroOp } from './retro.js';
import { planIcWebhooks, runIcOp } from './ic.js';
import { SETTINGS } from './config.js';

// Roles a grant may never name (the moderators role is allowed).
const PROTECTED_ROLES = ['@everyone', SETTINGS.roles.diceBot];
const READ_ONLY_DENY = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];
const SCRIBBLES_POSTS = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
// The only permissions the dice bot's role is ever given on a channel.
export const DICE_BOT_ROLE = SETTINGS.roles.diceBot;
export const DICE_BOT_ALLOW = ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'EmbedLinks', 'AddReactions', 'UseApplicationCommands'];

const lc = (s) => String(s ?? '').trim().toLowerCase();
// A target flag is "yes" only if it really says so (YAML may give the text "no").
const yes = (v) => v === true || ['yes', 'true', 'y', '1', 'on'].includes(lc(v));
const categories = (guild) => [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory);
const findCategory = (guild, name) => categories(guild).find((c) => lc(c.name) === lc(name));
const childrenOf = (guild, cat) => [...guild.channels.cache.values()].filter((c) => c.parentId === cat.id);
const findChild = (guild, cat, name) => cat && childrenOf(guild, cat).find((c) => lc(c.name) === lc(name));
const roleByName = (guild, name) => guild.roles.cache.find((r) => r.name === name);

function canManage(guild, channel) {
  const p = channel.permissionsFor(guild.members.me);
  return p.has(PermissionFlagsBits.ViewChannel) && p.has(PermissionFlagsBits.ManageChannels) && p.has(PermissionFlagsBits.ManageRoles);
}

function cantSee(guild, channel) {
  return canManage(guild, channel) ? null
    : `Scribbles cannot see or manage "${channel.name}" (it is hidden and has no access for the Scribbles role), so Discord will refuse this until the owner gives the Scribbles role View Channel there.`;
}

// ---------------------------------------------------------------- plan

export async function plan(guild, target, gateRecord = null, games = [], videoGames = {}, retroPayload = {}) {
  await guild.channels.fetch();
  await guild.roles.fetch();
  const ops = [];
  const unmapped = [];
  const add = (kind, description, objects, spec, risky = false, riskNote = '', extra = {}) => {
    const blocked = !!extra.blocked || /^Scribbles cannot see/.test(riskNote);
    ops.push({ id: '', group: extra.group ?? 'structure', kind, description, objects, spec, risky: risky || blocked, blocked, risk_note: blocked && !riskNote.startsWith('blocked') ? `blocked: ${riskNote}` : (riskNote || (risky ? '' : 'Low: reversible.')) });
  };
  // Hierarchy: Scribbles may only edit the dice bot's overwrites if its
  // own role is higher than the dice bot's role. It never changes role order itself.
  const diceRole = roleByName(guild, DICE_BOT_ROLE);
  const myTop = guild.members.me.roles.highest;
  const diceBlocked = !diceRole ? `the role @${DICE_BOT_ROLE} does not exist`
    : (diceRole.comparePositionTo(myTop) > 0 ? `blocked: move @Scribbles above @${DICE_BOT_ROLE}` : null);
  const diceOps = [];
  const diceOp = (channelName, channel, categoryName, viaCreate) => {
    const objects = [{ type: 'channel', id: channel?.id, name: channelName }, { type: 'role', id: diceRole?.id, name: `@${DICE_BOT_ROLE}` }];
    if (channel && diceRole) {
      const ow = channel.permissionOverwrites.cache.get(diceRole.id);
      if (DICE_BOT_ALLOW.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) return;
    }
    const seeNote = channel ? cantSee(guild, channel) : null;
    const reason = diceBlocked ?? (seeNote ? `blocked: ${seeNote}` : null);
    diceOps.push({ id: '', group: 'dice-bot', kind: 'set-permissions',
      description: `Let the dice bot work in #${channelName} ("${categoryName}"${viaCreate ? ', once created' : ''}): overwrite for the @${DICE_BOT_ROLE} role allowing ${DICE_BOT_ALLOW.join(', ')}. No denies; the bot's role itself is not changed.`,
      objects, spec: { action: 'dice_bot', channel_id: channel?.id ?? null, channel: channelName, category: categoryName },
      risky: !!reason, blocked: !!reason, risk_note: reason ?? 'Low: only adds access for the dice bot here; reversible.' });
  };
  // Rate-limited right after a login or an audit: wait as told, once.
  await fetchMembers(guild);
  const vg = { ops: [], unmapped: [], waiting: [], video_games: [] };
  const rg = { ops: [], unmapped: [], retro: { consoles: [], games: [] } };
  for (const entry of target.categories ?? []) {
    // The Retro Gaming category has its own rules (retro.js).
    if (yes(entry.retro)) {
      Object.assign(rg, await planRetro(guild, target, entry, retroPayload ?? {}));
      continue;
    }
    // The video game chat category has its own rules (videochats.js).
    if (yes(entry.video_games)) {
      const cat = findCategory(guild, entry.name);
      if (!cat) unmapped.push(`Category "${entry.name}" (video game chats) was not found on the server.`);
      else Object.assign(vg, planVideoChats(guild, target, entry, cat, videoGames));
      continue;
    }
    // Delete named channels, then the category
    // once nothing else is in it.
    if (yes(entry.delete)) {
      const cat = findCategory(guild, entry.name);
      if (!cat) continue;
      const named = (entry.delete_channels ?? []).map(lc);
      const kids = childrenOf(guild, cat);
      const left = kids.filter((ch) => !named.includes(lc(ch.name)));
      for (const ch of kids.filter((k) => named.includes(lc(k.name)))) {
        const blocked = cantSee(guild, ch);
        add('delete', `Delete #${ch.name} from "${cat.name}" for good (owner: empty placeholder). Its messages, if any, cannot be recovered.`,
          [{ type: 'channel', id: ch.id, name: ch.name }], { action: 'delete_channel', id: ch.id, name: ch.name, category_id: cat.id }, true,
          blocked ?? (ch.lastMessageId ? 'Permanent. Discord shows a last message ID here, so it may not be empty.' : 'Permanent. Discord shows no message ever posted here.'));
      }
      for (const name of entry.delete_channels ?? []) {
        if (!kids.some((k) => lc(k.name) === lc(name))) unmapped.push(`"${entry.name}": channel #${name} (to delete) was not found in it.`);
      }
      const blocked = left.length ? `blocked: "${cat.name}" still holds ${left.map((c) => `#${c.name}`).join(', ')}, which the target does not list for deletion.` : cantSee(guild, cat);
      add('delete', `Delete the category "${cat.name}" for good (owner: empty placeholder)${kids.length ? ', after its channels above' : ''}.`,
        [{ type: 'category', id: cat.id, name: cat.name }], { action: 'delete_category', id: cat.id, name: cat.name }, true, blocked ?? 'Permanent. Deleted only if it holds no channels when this runs.');
      continue;
    }
    let cat = findCategory(guild, entry.name);
    // Renames.
    if (entry.rename_from) {
      const from = findCategory(guild, entry.rename_from);
      if (from && !cat) {
        const blocked = cantSee(guild, from);
        add('rename', `Rename the category "${from.name}" to "${entry.name}" (its channels and permissions stay as they are).`,
          [{ type: 'category', id: from.id, name: from.name }], { action: 'rename', id: from.id, from: from.name, to: entry.name }, !!blocked, blocked ?? '');
        cat = from;
      }
      else if (!from && !cat) {
        unmapped.push(`Category "${entry.rename_from}" (to become "${entry.name}") was not found.`);
        continue;
      }
    }
    if (!cat) {
      unmapped.push(`Category "${entry.name}" was not found on the server.`);
      continue;
    }
    // Dice bot channels ("all", or a map of channel: yes/no).
    const dice = entry.dice_bot;
    if (dice === 'all') {
      for (const ch of childrenOf(guild, cat)) diceOp(ch.name, ch, entry.name, false);
    }
    else if (dice && typeof dice === 'object') {
      for (const [name, flag] of Object.entries(dice)) {
        if (!yes(flag)) continue;
        const ch = findChild(guild, cat, name);
        if (ch) diceOp(ch.name, ch, entry.name, false);
        else unmapped.push(`"${entry.name}": channel #${name} (dice bot) was not found.`);
      }
    }
    for (const ch of entry.add_channels ?? []) {
      if (yes(ch.dice_bot) && !findChild(guild, cat, ch.name)) diceOp(ch.name, null, entry.name, true);
    }
    if (yes(entry.keep)) continue;
    for (const name of entry.keep_channels ?? []) {
      if (!findChild(guild, cat, name)) unmapped.push(`"${entry.name}": channel #${name} (to keep) was not found in it.`);
    }
    // New channels.
    for (const ch of entry.add_channels ?? []) {
      const existing = findChild(guild, cat, ch.name);
      if (existing) {
        // Post_roles added after the channel was created.
        if (!yes(ch.read_only)) continue;
        for (const r of ch.post_roles ?? []) {
          const role = roleByName(guild, r);
          if (!role) {
            unmapped.push(`"${entry.name}": role "${r}" (may post in #${ch.name}) does not exist.`);
            continue;
          }
          const ow = existing.permissionOverwrites.cache.get(role.id);
          if (READ_ONLY_DENY.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) continue;
          const blocked = cantSee(guild, existing);
          add('set-permissions', `Let @${r} post in the read-only #${ch.name} ("${entry.name}"): overwrite for the @${r} role allowing ${READ_ONLY_DENY.join(', ')}. Members still only read; Scribbles keeps posting; the @${r} role itself is not changed.`,
            [{ type: 'channel', id: existing.id, name: ch.name }, { type: 'role', id: role.id, name: `@${r}` }],
            { action: 'post_role', id: existing.id, channel: ch.name, role: r }, !!blocked, blocked ?? `Low: adds posting for ${r} in this channel only; reversible.`);
        }
        continue;
      }
      const blocked = cantSee(guild, cat);
      // Roles that may still post in a read-only channel.
      const postRoles = yes(ch.read_only) ? (ch.post_roles ?? []).filter((r) => {
        if (roleByName(guild, r)) return true;
        unmapped.push(`"${entry.name}": role "${r}" (may post in #${ch.name}) does not exist.`);
        return false;
      }) : [];
      const posters = ['Scribbles', ...postRoles.map((r) => `@${r}`)].join(' and ');
      add('create', `Create #${ch.name} (${ch.type ?? 'text'}) in "${entry.name}"${yes(ch.read_only) ? `: members can read and read history but not post; ${posters} can post` : ', with the same access as the category'}.`,
        [{ type: 'channel', name: ch.name }, { type: 'category', id: cat.id, name: entry.name }],
        { action: 'create_channel', category_id: cat.id, category: entry.name, name: ch.name, type: ch.type ?? 'text', read_only: yes(ch.read_only), post_roles: postRoles }, !!blocked, blocked ?? '');
    }
    // Permission grants on the category and its channels.
    for (const g of entry.grant ?? []) {
      if (PROTECTED_ROLES.includes(g.role)) {
        unmapped.push(`"${entry.name}": grants for ${g.role} are not allowed.`);
        continue;
      }
      if (!roleByName(guild, g.role)) {
        unmapped.push(`"${entry.name}": role "${g.role}" does not exist yet.`);
        continue;
      }
      const targets = [cat, ...childrenOf(guild, cat)];
      const todo = targets.filter((t) => {
        const ow = t.permissionOverwrites.cache.get(roleByName(guild, g.role).id);
        return !g.allow.every((p) => ow?.allow.has(PermissionFlagsBits[p]));
      });
      if (!todo.length) continue;
      const blocked = todo.map((t) => cantSee(guild, t)).find(Boolean);
      add('set-permissions', `Let the "${g.role}" role ${g.allow.join(' and ')} in "${cat.name}" and its ${todo.length - (todo.includes(cat) ? 1 : 0)} channel(s). @everyone stays hidden; the ${g.role} role itself is not changed.`,
        todo.map((t) => ({ type: t.type === ChannelType.GuildCategory ? 'category' : 'channel', id: t.id, name: t.name })),
        { action: 'grant', ids: todo.map((t) => t.id), role: g.role, allow: g.allow }, !!blocked, blocked ?? `Low: adds access for ${g.role} only; reversible.`);
    }
  }
  // Scribbles may post in the announcements and lfg channels. Adds only
  // the Scribbles role's overwrite; every other overwrite stays.
  const me = guild.members.me.roles.highest;
  for (const name of Object.values(POST_CHANNELS)) {
    const found = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildText && c.name === name);
    if (found.length !== 1) {
      unmapped.push(`#${name} (Scribbles posts there): found ${found.length} text channels with that name, expected one.`);
      continue;
    }
    const ch = found[0];
    const ow = ch.permissionOverwrites.cache.get(me.id);
    if (SCRIBBLES_POSTS.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) continue;
    const blocked = cantSee(guild, ch);
    add('set-permissions', `Let Scribbles post in #${name}: overwrite for the @${me.name} role allowing ${SCRIBBLES_POSTS.join(', ')}. No other overwrite is touched.`,
      [{ type: 'channel', id: ch.id, name }, { type: 'role', id: me.id, name: `@${me.name}` }],
      { action: 'scribbles_post', id: ch.id, channel: name }, !!blocked, blocked ?? 'Low: adds posting for Scribbles in this channel only; reversible.');
  }
  // Video game chats, after the structure changes.
  ops.push(...vg.ops);
  unmapped.push(...vg.unmapped);
  // Retro Gaming structure, then its forum posts.
  ops.push(...rg.ops.filter((op) => op.group === 'retro'));
  ops.push(...rg.ops.filter((op) => op.group === 'retro-post'));
  unmapped.push(...rg.unmapped);
  // Game tables.
  const tables = planGames(guild, games ?? [], diceBlocked);
  ops.push(...tables.ops);
  unmapped.push(...tables.unmapped);
  // Dice-bot operations as their own group, after the structure changes.
  ops.push(...diceOps);
  // Manage Webhooks for /ic, on game categories only (one low op).
  ops.push(...planIcWebhooks(guild, games ?? []));
  // The gate comes last, once the channels it covers exist.
  const gate = gatePlan(guild, target, gateRecord, unmapped);
  ops.push(...gate.ops);
  // Delete named game roles for good, by id. The
  // name must still match; never @everyone, a managed role, a role
  // Scribbles holds or one not below Scribbles' own top role.
  for (const r of target.delete_roles ?? []) {
    const role = guild.roles.cache.get(String(r.id));
    if (!role) {
      unmapped.push(`Role @${r.name} (${r.id}) (to delete) was not found.`);
      continue;
    }
    const me = guild.members.me;
    const blocked = role.name !== r.name ? `blocked: role ${r.id} is now called @${role.name}, not @${r.name}`
      : role.id === guild.id ? 'blocked: @everyone is never deleted'
        : role.managed ? 'blocked: the role is managed by an integration'
          : me.roles.cache.has(role.id) ? 'blocked: Scribbles holds this role'
            : role.comparePositionTo(me.roles.highest) >= 0 ? 'blocked: the role is not below @Scribbles' : null;
    add('delete', `Delete the role @${role.name} for good (${role.members.size} member(s) lose it).`,
      [{ type: 'role', id: role.id, name: role.name }], { action: 'delete_role', id: role.id, name: role.name }, true, blocked ?? 'Permanent.');
  }
  ops.forEach((op, i) => { op.id = `op-${String(i + 1).padStart(2, '0')}`; });
  return { ops, unmapped, games: tables.games, video_games: vg.video_games, retro: rg.retro, thread_perms: rg.thread_perms ?? null, waiting: vg.waiting, gate_preview: gate.preview, dice_bot: { role: DICE_BOT_ROLE, role_position: diceRole?.position ?? null, scribbles_position: myTop.position, blocked: diceBlocked } };
}

// ---------------------------------------------------------------- gate

// The View Channel bit of a role's overwrite on a channel: true (allowed),
// false (denied) or null (no say; inherits).
function viewBit(channel, roleId) {
  const ow = channel.permissionOverwrites.cache.get(roleId);
  if (ow?.allow.has(PermissionFlagsBits.ViewChannel)) return true;
  if (ow?.deny.has(PermissionFlagsBits.ViewChannel)) return false;
  return null;
}

// A category or channel with its own private access list (for example a
// staff-only category): @everyone is already denied and the member role is not
// let in. The gate leaves these exactly as they are.
function ownPrivateList(guild, channel, memberRole) {
  return viewBit(channel, guild.roles.everyone.id) === false && viewBit(channel, memberRole.id) !== true;
}

// The four overwrites the gate sets, in the order it sets them: Scribbles
// first (so it never loses sight of a channel mid-way), @everyone last.
function gateRoles(guild, memberRole, modRole) {
  const me = guild.members.me.roles.highest;
  return [
    { key: 'scribbles', id: me.id, name: `@${me.name}`, view: true },
    { key: 'moderators', id: modRole.id, name: `@${modRole.name}`, view: true },
    { key: 'member', id: memberRole.id, name: `@${memberRole.name}`, view: true },
    { key: 'everyone', id: guild.roles.everyone.id, name: '@everyone', view: false },
  ];
}

function gatePreview(guild, memberRole) {
  const humans = [...guild.members.cache.values()].filter((m) => !m.user.bot);
  const people = humans.map((m) => ({ id: m.id, name: m.user.username, has_role: !!memberRole && m.roles.cache.has(memberRole.id) }));
  return {
    member_role: memberRole?.name ?? null,
    with_role: people.filter((p) => p.has_role).length,
    without_role: people.filter((p) => !p.has_role).length,
    bots: guild.members.cache.size - humans.length,
    people,
  };
}

function gatePlan(guild, target, record, unmapped) {
  const g = target.gate;
  if (!g || typeof g !== 'object') return { ops: [], preview: null };
  const memberRole = roleByName(guild, g.member_role ?? SETTINGS.roles.member);
  const modRole = roleByName(guild, SETTINGS.roles.moderators);
  const preview = gatePreview(guild, memberRole);
  const ops = [];
  if (!memberRole) unmapped.push(`Gate: the member role "${g.member_role}" does not exist.`);
  if (!modRole) unmapped.push(`Gate: the role "${SETTINGS.roles.moderators}" does not exist.`);
  if (!memberRole || !modRole) return { ops, preview };
  const roles = gateRoles(guild, memberRole, modRole);
  const publicCats = (g.public_categories ?? []).map(lc);

  if (g.enabled === true) {
    // Public channels named under a public category but living elsewhere
    // would be hidden by the gate: say so (the gate does not move channels).
    for (const entry of (target.categories ?? []).filter((e) => publicCats.includes(lc(e.name)))) {
      const cat = findCategory(guild, entry.name);
      for (const name of [...(entry.keep_channels ?? []), ...(entry.add_channels ?? []).map((c) => c.name)]) {
        if (cat && findChild(guild, cat, name)) continue;
        const elsewhere = [...guild.channels.cache.values()].find((c) => c.type !== ChannelType.GuildCategory && lc(c.name) === lc(name));
        if (elsewhere) unmapped.push(`Gate: #${elsewhere.name} is listed under the public category "${entry.name}" but lives in "${elsewhere.parent?.name ?? 'no category'}", so the gate hides it from people without @${memberRole.name}. Move it on Discord, or list it where it is, before switching the gate on.`);
      }
    }
    for (const entry of target.categories ?? []) {
      if (yes(entry.delete) || publicCats.includes(lc(entry.name))) continue;
      const cat = findCategory(guild, entry.name) ?? (entry.rename_from ? findCategory(guild, entry.rename_from) : null);
      if (!cat || ownPrivateList(guild, cat, memberRole)) continue;
      const todo = [cat, ...childrenOf(guild, cat)].filter((t) => !ownPrivateList(guild, t, memberRole))
        .filter((t) => roles.some((r) => viewBit(t, r.id) !== r.view));
      if (!todo.length) continue;
      const blocked = todo.map((t) => cantSee(guild, t)).find(Boolean);
      const kids = todo.filter((t) => t.id !== cat.id).length;
      ops.push({ id: '', group: 'gate', kind: 'gate-on',
        description: `Gate "${cat.name}"${todo.includes(cat) ? ' and' : ':'} ${kids} channel(s) in it: View Channel denied for @everyone, allowed for @${memberRole.name}, @${modRole.name} and Scribbles' own role (so it can still manage and later restore them). Set on the category and on every channel, since channels with their own overwrites do not follow the category. Every other overwrite and permission stays as it is.`,
        objects: todo.map((t) => ({ type: t.type === ChannelType.GuildCategory ? 'category' : 'channel', id: t.id, name: t.name })),
        spec: { action: 'gate', on: true, category: cat.name, ids: todo.map((t) => t.id), roles: roles.map(({ key, id, name, view }) => ({ key, id, name, view })) },
        risky: true, blocked: !!blocked,
        risk_note: blocked ? `blocked: ${blocked}` : `Hides these channels from everyone without @${memberRole.name} (${preview.without_role} of ${preview.with_role + preview.without_role} people now). Each object's overwrites are recorded first; switching the gate off plans the restore.` });
    }
    return { ops, preview };
  }

  // Gate off: put back what was recorded before the gate was applied.
  const objects = Object.values(record?.objects ?? {});
  if (!objects.length) {
    unmapped.push('Gate: off, and no gated objects are recorded, so there is nothing to restore.');
    return { ops, preview };
  }
  const groups = new Map();
  for (const rec of objects) {
    const ch = guild.channels.cache.get(rec.id);
    if (!ch) {
      unmapped.push(`Gate: "${rec.name}" (recorded before the gate) no longer exists; nothing to restore there.`);
      continue;
    }
    const want = Object.fromEntries((rec.roles ?? []).map((r) => {
      const ow = (rec.overwrites ?? []).find((o) => o.id === r.id);
      return [r.id, { ...r, existed: !!ow, view: ow?.allow.includes('ViewChannel') ? true : (ow?.deny.includes('ViewChannel') ? false : null) }];
    }));
    const differs = Object.values(want).some((w) => viewBit(ch, w.id) !== w.view || (!w.existed && ch.permissionOverwrites.cache.has(w.id)));
    if (!differs) continue;
    const cat = ch.type === ChannelType.GuildCategory ? ch : ch.parent;
    const key = cat?.id ?? 'none';
    if (!groups.has(key)) groups.set(key, { name: cat?.name ?? 'no category', items: [] });
    groups.get(key).items.push({ ch, want: Object.values(want) });
  }
  for (const { name, items } of groups.values()) {
    const blocked = items.map(({ ch }) => cantSee(guild, ch)).find(Boolean);
    ops.push({ id: '', group: 'gate', kind: 'gate-off',
      description: `Lift the gate on "${name}": put back the recorded View Channel settings of @everyone, @${memberRole.name}, @${modRole.name} and Scribbles on ${items.length} object(s), removing those overwrites where none existed before. Every other overwrite stays as it is.`,
      objects: items.map(({ ch }) => ({ type: ch.type === ChannelType.GuildCategory ? 'category' : 'channel', id: ch.id, name: ch.name })),
      spec: { action: 'gate', on: false, category: name, ids: items.map(({ ch }) => ch.id), restore: Object.fromEntries(items.map(({ ch, want }) => [ch.id, want])) },
      risky: false, blocked: !!blocked,
      risk_note: blocked ? `blocked: ${blocked}` : 'Low: puts back the access recorded before the gate.' });
  }
  return { ops, preview };
}

// Sets one role's View Channel bit on a channel (true, false or null), and
// removes the overwrite if it did not exist before and is now empty.
async function setView(channel, roleId, view, reason, removeIfEmpty = false) {
  if (viewBit(channel, roleId) !== view) {
    await channel.permissionOverwrites.edit(roleId, { ViewChannel: view }, { reason, type: OverwriteType.Role });
  }
  const ow = channel.permissionOverwrites.cache.get(roleId);
  if (removeIfEmpty && ow && ow.allow.bitfield === 0n && ow.deny.bitfield === 0n) {
    await ow.delete(reason);
  }
}

async function runGate(guild, op) {
  const s = op.spec;
  const touched = [];
  for (const id of s.ids ?? []) {
    const ch = guild.channels.cache.get(id);
    if (!ch) continue;
    const reason = `Scribbles ${op.id} (gate ${s.on ? 'on' : 'off'})`;
    if (s.on) {
      const roles = s.roles ?? [];
      if (roles.length !== 4 || roles.at(-1).id !== guild.roles.everyone.id) throw new Error('Refused: the gate operation does not name its four roles.');
      if (!roles.some((r) => viewBit(ch, r.id) !== r.view)) continue;
      for (const r of roles) await setView(ch, r.id, r.view, reason);
    }
    else {
      // Scribbles' own role last, so it keeps sight of the channel until done.
      const want = [...(s.restore?.[id] ?? [])].sort((a, b) => (a.key === 'scribbles') - (b.key === 'scribbles'));
      if (!want.some((w) => viewBit(ch, w.id) !== w.view || (!w.existed && ch.permissionOverwrites.cache.has(w.id)))) continue;
      for (const w of want) await setView(ch, w.id, w.view, reason, !w.existed);
    }
    touched.push(id);
    await sleep(1000);
  }
  return { note: touched.length ? `gate ${s.on ? 'set' : 'lifted'} on ${touched.length}` : `already ${s.on ? 'gated' : 'restored'}`, touched };
}

// ---------------------------------------------------------------- apply

function snapshotOf(channel) {
  if (!channel) return null;
  return {
    id: channel.id,
    name: channel.name,
    position: channel.rawPosition ?? channel.position,
    parent_id: channel.parentId ?? null,
    overwrites: [...channel.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.toArray(), deny: o.deny.toArray() })),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs one approved operation. Idempotent: if the work is already done it
// says so and changes nothing. Returns a plain note.
async function runOne(guild, op, ctx = {}) {
  const s = op.spec;
  switch (s.action) {
    case 'rename': {
      const ch = guild.channels.cache.get(s.id);
      if (!ch) throw new Error(`"${s.from}" no longer exists.`);
      if (ch.name === s.to) return { note: 'already renamed', touched: [] };
      await ch.setName(s.to, `Scribbles ${op.id}`);
      return { note: 'renamed', touched: [ch.id] };
    }
    case 'create_channel': {
      const cat = guild.channels.cache.get(s.category_id);
      if (!cat) throw new Error(`Category "${s.category}" no longer exists.`);
      if (findChild(guild, cat, s.name)) return { note: 'already exists', touched: [] };
      const opts = { name: s.name, type: s.type === 'voice' ? ChannelType.GuildVoice : ChannelType.GuildText, parent: cat.id, reason: `Scribbles ${op.id}` };
      if (s.read_only) {
        // The category's access, plus: nobody posts except Scribbles.
        const base = [...cat.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.toArray(), deny: o.deny.toArray() }));
        const everyone = base.find((o) => o.id === guild.roles.everyone.id) ?? { id: guild.roles.everyone.id, type: OverwriteType.Role, allow: [], deny: [] };
        everyone.deny = [...new Set([...everyone.deny, ...READ_ONLY_DENY])];
        everyone.allow = everyone.allow.filter((p) => !READ_ONLY_DENY.includes(p));
        // Post_roles get an allow for exactly what @everyone is denied.
        const posters = (s.post_roles ?? []).map((name) => {
          if (['@everyone', SETTINGS.roles.member, DICE_BOT_ROLE].includes(name)) throw new Error(`Refused: ${name} may not post in a read-only channel.`);
          const role = roleByName(guild, name);
          if (!role) throw new Error(`Role "${name}" does not exist.`);
          return role;
        });
        const others = base.filter((o) => o.id !== everyone.id && o.id !== guild.members.me.roles.highest.id && !posters.some((r) => r.id === o.id));
        opts.permissionOverwrites = [everyone, ...others,
          ...posters.map((r) => {
            const prev = base.find((o) => o.id === r.id);
            return { id: r.id, type: OverwriteType.Role, allow: [...new Set([...(prev?.allow ?? []), ...READ_ONLY_DENY])], deny: (prev?.deny ?? []).filter((p) => !READ_ONLY_DENY.includes(p)) };
          }),
          { id: guild.members.me.roles.highest.id, type: OverwriteType.Role, allow: SCRIBBLES_POSTS }];
      }
      const ch = await guild.channels.create(opts);
      return { note: 'created', touched: [ch.id] };
    }
    case 'grant': {
      if (PROTECTED_ROLES.includes(s.role)) throw new Error(`Refused: ${s.role} is protected.`);
      const role = roleByName(guild, s.role);
      if (!role) throw new Error(`Role "${s.role}" does not exist.`);
      const touched = [];
      for (const id of s.ids) {
        const ch = guild.channels.cache.get(id);
        if (!ch) continue;
        const ow = ch.permissionOverwrites.cache.get(role.id);
        if (s.allow.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) continue;
        await ch.permissionOverwrites.edit(role, Object.fromEntries(s.allow.map((p) => [p, true])), { reason: `Scribbles ${op.id}` });
        touched.push(id);
        await sleep(1000);
      }
      return { note: touched.length ? `granted on ${touched.length}` : 'already granted', touched };
    }
    case 'post_role': {
      if (['@everyone', SETTINGS.roles.member, DICE_BOT_ROLE].includes(s.role)) throw new Error(`Refused: ${s.role} may not post in a read-only channel.`);
      const role = roleByName(guild, s.role);
      if (!role) throw new Error(`Role "${s.role}" does not exist.`);
      const ch = guild.channels.cache.get(s.id);
      if (!ch) throw new Error(`#${s.channel} no longer exists.`);
      const ow = ch.permissionOverwrites.cache.get(role.id);
      if (READ_ONLY_DENY.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) return { note: 'already allowed', touched: [] };
      await ch.permissionOverwrites.edit(role, Object.fromEntries(READ_ONLY_DENY.map((p) => [p, true])), { reason: `Scribbles ${op.id} (post_roles)` });
      return { note: 'posting allowed', touched: [ch.id] };
    }
    case 'scribbles_post': {
      if (!Object.values(POST_CHANNELS).includes(s.channel)) throw new Error(`Refused: Scribbles does not post in #${s.channel}.`);
      const ch = guild.channels.cache.get(s.id);
      if (!ch) throw new Error(`#${s.channel} no longer exists.`);
      const me = guild.members.me.roles.highest;
      const ow = ch.permissionOverwrites.cache.get(me.id);
      if (SCRIBBLES_POSTS.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) return { note: 'already allowed', touched: [] };
      await ch.permissionOverwrites.edit(me, Object.fromEntries(SCRIBBLES_POSTS.map((p) => [p, true])), { reason: `Scribbles ${op.id} (posting)` });
      return { note: 'posting allowed', touched: [ch.id] };
    }
    case 'delete_channel': {
      const ch = guild.channels.cache.get(s.id);
      if (!ch) return { note: 'already gone', touched: [] };
      if (ch.type === ChannelType.GuildCategory) throw new Error(`Refused: "${s.name}" is a category.`);
      await ch.delete(`Scribbles ${op.id} (owner: empty placeholder)`);
      return { note: 'deleted', touched: [s.id] };
    }
    case 'delete_role': {
      // Only the id and name the plan showed.
      const role = guild.roles.cache.get(s.id) ?? await guild.roles.fetch(s.id).catch(() => null);
      if (!role) return { note: 'already gone', touched: [] };
      if (role.name !== s.name) throw new Error(`Refused: role ${s.id} is now called @${role.name}.`);
      if (role.managed || role.id === guild.id || guild.members.me.roles.cache.has(role.id)) throw new Error(`Refused: @${role.name} is not a game role Scribbles may delete.`);
      await role.delete(`Scribbles ${op.id} (approved deletion)`);
      return { note: 'deleted', touched: [s.id] };
    }
    case 'delete_category': {
      const cat = guild.channels.cache.get(s.id);
      if (!cat) return { note: 'already gone', touched: [] };
      if (cat.type !== ChannelType.GuildCategory) throw new Error(`Refused: "${s.name}" is not a category.`);
      const kids = childrenOf(guild, cat);
      if (kids.length) throw new Error(`Refused: "${s.name}" still holds ${kids.map((c) => `#${c.name}`).join(', ')}.`);
      await cat.delete(`Scribbles ${op.id} (owner: empty placeholder)`);
      return { note: 'deleted', touched: [s.id] };
    }
    case 'dice_bot': {
      const role = roleByName(guild, DICE_BOT_ROLE);
      if (!role) throw new Error(`Role @${DICE_BOT_ROLE} does not exist.`);
      if (role.comparePositionTo(guild.members.me.roles.highest) > 0) throw new Error(`blocked: move @Scribbles above @${DICE_BOT_ROLE}.`);
      const cat = findCategory(guild, s.category);
      const ch = (s.channel_id && guild.channels.cache.get(s.channel_id)) || findChild(guild, cat, s.channel);
      if (!ch) throw new Error(`#${s.channel} does not exist (yet).`);
      const ow = ch.permissionOverwrites.cache.get(role.id);
      if (DICE_BOT_ALLOW.every((p) => ow?.allow.has(PermissionFlagsBits[p]))) return { note: 'already allowed', touched: [] };
      // Allow only; never a deny, never anything else for this role.
      await ch.permissionOverwrites.edit(role, Object.fromEntries(DICE_BOT_ALLOW.map((p) => [p, true])), { reason: `Scribbles ${op.id} (dice bot)` });
      return { note: 'dice bot allowed', touched: [ch.id] };
    }
    case 'gate':
      return runGate(guild, op);
    case 'vg_rename':
    case 'vg_topic':
    case 'vg_channel':
    case 'vg_archive_category':
    case 'vg_archive':
    case 'vg_cleanup':
      return runVideoChatOp(guild, op);
    case 'rg_category':
    case 'rg_voice':
    case 'rg_chat':
    case 'rg_forum':
    case 'rg_post':
    case 'rg_role_threads':
      return runRetroOp(guild, op, ctx);
    case 'game_role':
    case 'game_category':
    case 'game_channel':
    case 'game_dice':
    case 'game_adopt':
    case 'game_cleanup':
    case 'game_scribbles':
      return runTableOp(guild, op);
    case 'ic_webhooks':
      return runIcOp(guild, op);
    default:
      throw new Error(`Unknown action "${s.action}".`);
  }
}

// Job 'apply' {ops: [approved operations, in order]}. Paced at one operation
// per second; checks the kill switch before each; stops at the first failure.
export async function apply(guild, payload, { isEnabled, takeAudit }) {
  // A failed audit must not lose the record of what ran (the after
  // audit was rate-limited and the whole apply result was dropped).
  const snap = async (when) => {
    try {
      return { audit: await takeAudit() };
    } catch (e) {
      log.warn(`Apply: the ${when} audit failed: ${e.message}`);
      return { audit: null, error: `The ${when} audit failed: ${e.message}` };
    }
  };
  const { audit: before, error: beforeError } = await snap('before');
  const results = [];
  const videoGames = [];
  const retro = { consoles: [], games: [] };
  let stopped = null;
  for (const op of payload.ops ?? []) {
    if (!(await isEnabled())) {
      stopped = `Scribbles was switched off before ${op.id}; nothing after it ran.`;
      break;
    }
    await guild.channels.fetch();
    const ids = [op.spec?.id, op.spec?.category_id, ...(op.spec?.ids ?? [])].filter(Boolean);
    const beforeState = ids.map((id) => snapshotOf(guild.channels.cache.get(id))).filter(Boolean);
    try {
      if (op.blocked) throw new Error(`Refused: this operation is blocked (${op.risk_note}).`);
      const { note, touched, video_game: videoGame, retro_console: retroConsole, retro_game: retroGame } = await runOne(guild, op, { isEnabled });
      results.push({ id: op.id, status: 'done', note, before_state: beforeState, touched });
      if (videoGame) videoGames.push(videoGame);
      if (retroConsole) retro.consoles.push(retroConsole);
      if (retroGame) retro.games.push(retroGame);
      log.info(`Apply ${op.id} (${op.kind}): ${note}.`);
    } catch (e) {
      results.push({ id: op.id, status: 'failed', note: e?.code === 50013 || e?.code === 50001 ? `Discord refused (${e.code === 50013 ? 'missing permission' : 'missing access'}).` : e.message, before_state: beforeState });
      stopped = `${op.id} failed; the operations after it did not run.`;
      log.warn(`Apply ${op.id} failed: ${e.message}`);
      break;
    }
    await sleep(1000);
  }
  // What each game table touched by this apply looks like now.
  await guild.channels.fetch();
  await guild.roles.fetch();
  const games = (payload.games ?? []).map((g) => summary(guild, g));
  const { audit: after, error: afterError } = await snap('after');
  return { ops: results, stopped, games, video_games: videoGames, retro, before, after, audit_errors: [beforeError, afterError].filter(Boolean) };
}
