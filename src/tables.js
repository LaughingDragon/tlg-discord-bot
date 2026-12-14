// Game tables: one role, one private category and six channels per
// campaign or one-shot, planned from Drupal's requested games and applied only
// once an administrator approves them on the Plan tab.
//
// Hard rules:
// - Never delete anything. Never rename or move an existing object.
// - The game role is named after the game, has no permissions and is not
//   hoisted. Scribbles only ever adds or removes a game role that passes
//   safeGameRole(); it never touches any other role.
// - ADOPT (Drupal sent a category id): only the role and the role's overwrite
//   on that category (and its channels that follow the category). Existing
//   per-person overwrites stay, except the ones an administrator approves
//   removing one person at a time, and only for people who already hold the
//   game role.
// - Objects are found again by name, so re-running reuses what exists.
import { ChannelType, OverwriteType, PermissionFlagsBits } from 'discord.js';
import { DICE_BOT_ALLOW, DICE_BOT_ROLE } from './plan.js';
import { SETTINGS } from './config.js';

export const TABLE_CHANNELS = SETTINGS.gameTable.channels;
export const ROLE_ALLOW = ['ViewChannel', 'Connect', 'SendMessages', 'ReadMessageHistory', 'Speak'];
const EVERYONE_DENY = ['ViewChannel', 'Connect'];
const SCRIBBLES_ALLOW = ['ViewChannel', 'SendMessages'];
// Scribbles takes part at every table (game log): its own explicit
// overwrite on each game category and the channels that follow it.
export const PARTICIPANT_ALLOW = ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'EmbedLinks'];
const scribblesRole = (guild) => guild.members.me.roles.botRole ?? guild.members.me.roles.highest;
const DICE_CHANNEL = SETTINGS.gameTable.diceChannel;
const DICE_RULESETS = SETTINGS.gameTable.diceRulesets;
// Roles that can never be a game role, whatever an administrator types.
const NEVER_GAME_ROLES = [SETTINGS.roles.member, SETTINGS.roles.gameMaster, SETTINGS.roles.moderators, SETTINGS.roles.bot, DICE_BOT_ROLE];

const lc = (s) => String(s ?? '').trim().toLowerCase();
const has = (ow, perms) => perms.every((p) => ow?.allow.has(PermissionFlagsBits[p]));
const denies = (ow, perms) => perms.every((p) => ow?.deny.has(PermissionFlagsBits[p]));
const isCategory = (c) => c?.type === ChannelType.GuildCategory;
const kids = (guild, cat) => [...guild.channels.cache.values()].filter((c) => c.parentId === cat.id)
  .sort((a, b) => (a.rawPosition ?? a.position) - (b.rawPosition ?? b.position));
const channelType = (t) => (t === 'voice' ? ChannelType.GuildVoice : ChannelType.GuildText);
const findChannel = (guild, cat, spec) => cat && kids(guild, cat)
  .find((c) => c.type === channelType(spec.type) && lc(c.name) === lc(spec.name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Why a role may not be used as a game role, or null if it may.
export function unsafeGameRole(guild, role) {
  if (!role) return 'the role does not exist';
  if (role.id === guild.roles.everyone.id) return 'it is @everyone';
  if (role.managed) return 'it belongs to a bot or integration';
  if (NEVER_GAME_ROLES.includes(role.name)) return `@${role.name} is never a game role`;
  if (role.permissions.bitfield !== 0n) return `@${role.name} has server permissions; a game role has none`;
  if (role.comparePositionTo(guild.members.me.roles.highest) >= 0) return `@${role.name} is not below Scribbles' role`;
  return null;
}

// The game's role: by the id Drupal stored, else by its exact name.
function gameRole(guild, game) {
  if (game.role_id) return guild.roles.cache.get(String(game.role_id)) ?? null;
  const named = guild.roles.cache.filter((r) => r.name === game.title);
  return named.size === 1 ? named.first() : null;
}

// The game's category: by id (stored, or set by an administrator to adopt),
// else by its exact name (only if exactly one has it).
function gameCategory(guild, game) {
  if (game.category_id) {
    const c = guild.channels.cache.get(String(game.category_id));
    return isCategory(c) ? c : null;
  }
  const named = [...guild.channels.cache.values()].filter((c) => isCategory(c) && c.name === game.title);
  return named.length === 1 ? named[0] : null;
}

function cantManage(guild, channel) {
  const p = channel.permissionsFor(guild.members.me);
  return p.has(PermissionFlagsBits.ViewChannel) && p.has(PermissionFlagsBits.ManageChannels) && p.has(PermissionFlagsBits.ManageRoles) ? null
    : `Scribbles cannot see or manage "${channel.name}" (no access for the Scribbles role there), so Discord would refuse this until the owner gives @Scribbles View Channel on it.`;
}

// Channels that follow the category: same overwrites (what Discord calls synced).
function followers(guild, cat) {
  return kids(guild, cat).filter((c) => c.permissionsLocked);
}

const objectOf = (c) => ({ type: isCategory(c) ? 'category' : 'channel', id: c.id, name: c.name });

// ---------------------------------------------------------------- plan

// Returns {ops, unmapped, games}; games is what each table looks like now.
export function planGames(guild, games, diceBlocked) {
  const ops = [];
  const unmapped = [];
  const summaries = [];
  const add = (game, kind, description, objects, spec, { risky = false, blocked = null, note = '' } = {}) => {
    ops.push({ id: '', group: 'game-table', kind, description: `${game.title}: ${description}`, objects,
      spec: { ...spec, game: game.nid, title: game.title },
      risky: risky || !!blocked, blocked: !!blocked,
      risk_note: blocked ? (blocked.startsWith('blocked') ? blocked : `blocked: ${blocked}`) : (note || 'Low: adds something new; nothing existing changes.') });
  };
  const titles = new Map();
  for (const game of games) {
    const where = `"${game.title}" (node ${game.nid})`;
    if (titles.has(game.title)) {
      unmapped.push(`${where}: another requested game (node ${titles.get(game.title)}) has the same title, so their roles and categories would be the same objects. Rename one of them.`);
      continue;
    }
    titles.set(game.title, game.nid);
    if (!game.title || game.title.length > 100) {
      unmapped.push(`${where}: the title must be 1 to 100 characters to name a role and a category.`);
      continue;
    }
    const adopt = !!game.category_id && !game.channels?.[SETTINGS.gameTable.icChannel];
    let role = gameRole(guild, game);
    if (game.role_id && !role) {
      unmapped.push(`${where}: the role id ${game.role_id} stored on the game does not exist on the server. Clear it on the game to have Scribbles create the role.`);
      continue;
    }
    if (!game.role_id && guild.roles.cache.filter((r) => r.name === game.title).size > 1) {
      unmapped.push(`${where}: several roles are named "${game.title}". Set the right role id on the game by hand.`);
      continue;
    }
    const roleProblem = role ? unsafeGameRole(guild, role) : null;
    if (roleProblem) {
      unmapped.push(`${where}: the role @${role.name} cannot be the game role: ${roleProblem}.`);
      continue;
    }
    if (!role) {
      add(game, 'create', `create the role @${game.title} (no permissions, not hoisted, not mentionable; Discord puts it at the bottom of the role list, below Scribbles, like Member).`,
        [{ type: 'role', name: `@${game.title}` }], { action: 'game_role', name: game.title });
    }
    const roleName = `@${game.title}`;
    const cat = gameCategory(guild, game);

    if (adopt) {
      if (!cat) {
        unmapped.push(`${where}: the category id ${game.category_id} set on the game is not a category on the server.`);
        continue;
      }
      const missing = [cat, ...followers(guild, cat)].filter((c) => !role || !has(c.permissionOverwrites.cache.get(role.id), ROLE_ALLOW));
      if (missing.length) {
        const n = missing.filter((c) => c.id !== cat.id).length;
        add(game, 'set-permissions', `ADOPT "${cat.name}": overwrite for ${roleName} allowing ${ROLE_ALLOW.join(', ')} on the category${n ? ` and its ${n} channel(s) that follow the category's permissions (so they stay in step)` : ''}. No renames, no moves; @everyone and every per-person overwrite stay as they are.`,
          missing.map(objectOf), { action: 'game_adopt', category_id: cat.id, ids: missing.map((c) => c.id), role_id: role?.id ?? null },
          { blocked: missing.map((c) => cantManage(guild, c)).find(Boolean), note: 'Low: adds access for the game role only; reversible.' });
      }
      for (const ch of kids(guild, cat).filter((c) => !c.permissionsLocked)) {
        unmapped.push(`${where}: #${ch.name} has its own permissions (it does not follow the category), so the ADOPT plan leaves it as it is and ${roleName} does not get access there.`);
      }
      // Risky cleanup: one person at a time, only people who hold the role.
      if (role) {
        const people = [...cat.permissionOverwrites.cache.values()].filter((o) => o.type === OverwriteType.Member);
        for (const ow of people) {
          const member = guild.members.cache.get(ow.id);
          if (!member || !member.roles.cache.has(role.id)) continue;
          const where2 = [cat, ...followers(guild, cat)].filter((c) => c.permissionOverwrites.cache.has(ow.id));
          add(game, 'remove-overwrite', `remove ${member.user.username}'s personal overwrite on "${cat.name}"${where2.length > 1 ? ` and on the ${where2.length - 1} channel(s) that follow it` : ''}. They hold ${roleName}, which gives them the same access.`,
            where2.map(objectOf), { action: 'game_cleanup', category_id: cat.id, ids: where2.map((c) => c.id), member_id: ow.id, username: member.user.username, role_id: role.id },
            { risky: true, blocked: where2.map((c) => cantManage(guild, c)).find(Boolean), note: `Removes this person's own access; they keep access only through ${roleName}. Approve each one yourself.` });
        }
      }
      participant(guild, game, cat, add);
      summaries.push(summary(guild, game, role, cat, true));
      continue;
    }

    // A new table.
    if (game.category_id && !cat) {
      unmapped.push(`${where}: the category id ${game.category_id} stored on the game no longer exists. Clear it on the game to have Scribbles create the table again.`);
      continue;
    }
    if (!cat) {
      add(game, 'create', `create the private category "${game.title}": @everyone denied ${EVERYONE_DENY.join(', ')}; ${roleName} allowed ${ROLE_ALLOW.join(', ')}; Scribbles' role allowed ${SCRIBBLES_ALLOW.join(', ')}.`,
        [{ type: 'category', name: game.title }], { action: 'game_category', name: game.title, role_id: role?.id ?? null });
    }
    else {
      const ev = cat.permissionOverwrites.cache.get(guild.roles.everyone.id);
      const me = cat.permissionOverwrites.cache.get(guild.members.me.roles.highest.id);
      const ro = role && cat.permissionOverwrites.cache.get(role.id);
      if (!denies(ev, EVERYONE_DENY) || !has(me, SCRIBBLES_ALLOW) || !has(ro, ROLE_ALLOW)) {
        add(game, 'set-permissions', `reuse the existing category "${cat.name}" and add the missing table permissions (only adds; nothing is removed).`,
          [objectOf(cat)], { action: 'game_category', name: game.title, category_id: cat.id, role_id: role?.id ?? null },
          { blocked: cantManage(guild, cat), note: 'Low: adds the table permissions on the existing category.' });
      }
    }
    for (const spec of TABLE_CHANNELS) {
      const ch = findChannel(guild, cat, spec);
      if (ch) continue;
      add(game, 'create', `create ${spec.type === 'voice' ? `the voice channel "${spec.name}"` : `#${spec.name}`} in "${game.title}", with the category's permissions.`,
        [{ type: 'channel', name: spec.name }, { type: 'category', id: cat?.id, name: game.title }],
        { action: 'game_channel', name: spec.name, type: spec.type, category_id: cat?.id ?? null },
        { blocked: cat ? cantManage(guild, cat) : null });
    }
    if (DICE_RULESETS.includes(game.ruleset)) {
      const dice = guild.roles.cache.find((r) => r.name === DICE_BOT_ROLE);
      const ch = findChannel(guild, cat, { name: DICE_CHANNEL, type: 'text' });
      if (!(ch && dice && has(ch.permissionOverwrites.cache.get(dice.id), DICE_BOT_ALLOW))) {
        add(game, 'set-permissions', `let the dice bot work in #${DICE_CHANNEL}${ch ? '' : ' (once created)'}: overwrite for the @${DICE_BOT_ROLE} role allowing ${DICE_BOT_ALLOW.join(', ')}. No denies; the bot's role itself is not changed.`,
          [{ type: 'channel', id: ch?.id, name: DICE_CHANNEL }, { type: 'role', id: dice?.id, name: `@${DICE_BOT_ROLE}` }],
          { action: 'game_dice', category_id: cat?.id ?? null, channel: DICE_CHANNEL },
          { blocked: diceBlocked ?? (ch ? cantManage(guild, ch) : null), note: 'Low: only adds access for the dice bot here; reversible.' });
      }
    }
    participant(guild, game, cat, add);
    summaries.push(summary(guild, game, role, cat, false));
  }
  return { ops, unmapped, games: summaries };
}

// One low-risk operation per game category where @Scribbles lacks its
// explicit participant overwrite (a new table gets it once its channels exist).
function participant(guild, game, cat, add) {
  const me = scribblesRole(guild);
  const missing = cat ? [cat, ...followers(guild, cat)].filter((c) => !has(c.permissionOverwrites.cache.get(me.id), PARTICIPANT_ALLOW)) : [];
  if (cat && !missing.length) return;
  const n = missing.filter((c) => c.id !== cat?.id).length;
  add(game, 'set-permissions', `Scribbles takes part at this table (game log): overwrite for @${me.name} allowing ${PARTICIPANT_ALLOW.join(', ')} on ${cat ? `"${cat.name}"` : 'the new category'}${n ? ` and its ${n} channel(s) that follow it` : cat ? '' : ' and its channels'}. No Administrator; nothing else changes.`,
    cat ? missing.map(objectOf) : [{ type: 'category', name: game.title }, { type: 'role', id: me.id, name: `@${me.name}` }],
    { action: 'game_scribbles', category_id: cat?.id ?? null },
    { blocked: cat ? missing.map((c) => cantManage(guild, c)).find(Boolean) : null, note: 'Low: adds access for Scribbles only (it reads and posts nothing unless the game log is on); reversible.' });
}

// What a table looks like on the server now; complete when nothing is missing.
export function summary(guild, game, role = gameRole(guild, game), cat = gameCategory(guild, game), adopt = !!game.category_id && !game.channels?.[SETTINGS.gameTable.icChannel]) {
  const out = { nid: game.nid, adopt, complete: false, role_id: role?.id ?? null, category_id: cat?.id ?? null, channels: {} };
  if (!role || unsafeGameRole(guild, role) || !cat) return out;
  if (adopt) {
    const first = kids(guild, cat).find((c) => c.type === ChannelType.GuildText);
    if (first) out.channels.first = first.id;
    out.complete = has(cat.permissionOverwrites.cache.get(role.id), ROLE_ALLOW);
    return out;
  }
  for (const spec of TABLE_CHANNELS) {
    const ch = findChannel(guild, cat, spec);
    if (ch) out.channels[spec.name] = ch.id;
  }
  out.complete = Object.keys(out.channels).length === TABLE_CHANNELS.length && has(cat.permissionOverwrites.cache.get(role.id), ROLE_ALLOW);
  return out;
}

// ---------------------------------------------------------------- apply

function roleFor(guild, s) {
  const role = s.role_id ? guild.roles.cache.get(String(s.role_id)) : guild.roles.cache.find((r) => r.name === s.title);
  const problem = unsafeGameRole(guild, role);
  if (problem) throw new Error(`The game role @${s.title} cannot be used: ${problem}. Approve and run the role operation first.`);
  return role;
}

function categoryFor(guild, s) {
  const cat = s.category_id ? guild.channels.cache.get(String(s.category_id))
    : [...guild.channels.cache.values()].find((c) => isCategory(c) && c.name === s.title);
  if (!isCategory(cat)) throw new Error(`The category "${s.title}" does not exist (yet). Approve and run the category operation first.`);
  return cat;
}

const reason = (op, what = '') => `Scribbles ${op.id} (game table${what ? `: ${what}` : ''})`;

// One approved game-table operation. Idempotent. Returns {note, touched}.
export async function runTableOp(guild, op) {
  const s = op.spec;
  await guild.roles.fetch();
  switch (s.action) {
    case 'game_role': {
      const named = guild.roles.cache.filter((r) => r.name === s.name);
      if (named.size) {
        const problem = unsafeGameRole(guild, named.first());
        if (named.size > 1 || problem) throw new Error(`Refused: a role named @${s.name} exists but cannot be the game role (${problem ?? 'more than one'}).`);
        return { note: 'already exists', touched: [] };
      }
      if (NEVER_GAME_ROLES.includes(s.name) || s.name === '@everyone') throw new Error(`Refused: @${s.name} is never a game role.`);
      // Created at the bottom, like Member: no reorder, since this server
      // stores several roles at the same raw position (see roles.js).
      const role = await guild.roles.create({ name: s.name, hoist: false, mentionable: false, permissions: [], reason: reason(op, 'role') });
      return { note: 'role created', touched: [role.id] };
    }
    case 'game_category': {
      const role = roleFor(guild, s);
      const me = guild.members.me.roles.highest;
      const wanted = [
        { id: guild.roles.everyone.id, deny: EVERYONE_DENY },
        { id: role.id, allow: ROLE_ALLOW },
        { id: me.id, allow: SCRIBBLES_ALLOW },
      ];
      let cat = s.category_id ? guild.channels.cache.get(String(s.category_id))
        : [...guild.channels.cache.values()].find((c) => isCategory(c) && c.name === s.name);
      if (!cat) {
        cat = await guild.channels.create({ name: s.name, type: ChannelType.GuildCategory, reason: reason(op, 'category'),
          permissionOverwrites: wanted.map((w) => ({ id: w.id, type: OverwriteType.Role, allow: w.allow ?? [], deny: w.deny ?? [] })) });
        return { note: 'category created', touched: [cat.id] };
      }
      if (!isCategory(cat)) throw new Error(`Refused: "${s.name}" is not a category.`);
      // Reused: only add what is missing, Scribbles first.
      let changed = false;
      for (const w of [wanted[2], wanted[1], wanted[0]]) {
        const ow = cat.permissionOverwrites.cache.get(w.id);
        if (w.allow ? has(ow, w.allow) : denies(ow, w.deny)) continue;
        await cat.permissionOverwrites.edit(w.id, Object.fromEntries((w.allow ?? w.deny).map((p) => [p, !!w.allow])), { reason: reason(op, 'category permissions'), type: OverwriteType.Role });
        changed = true;
        await sleep(1000);
      }
      return { note: changed ? 'existing category reused; permissions added' : 'already set', touched: changed ? [cat.id] : [] };
    }
    case 'game_channel': {
      const cat = categoryFor(guild, s);
      if (findChannel(guild, cat, s)) return { note: 'already exists', touched: [] };
      // Same overwrites as the category, so the channel follows it.
      const ch = await guild.channels.create({ name: s.name, type: channelType(s.type), parent: cat.id, reason: reason(op, 'channel'),
        permissionOverwrites: [...cat.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.toArray(), deny: o.deny.toArray() })) });
      return { note: 'created', touched: [ch.id] };
    }
    case 'game_dice': {
      const dice = guild.roles.cache.find((r) => r.name === DICE_BOT_ROLE);
      if (!dice) throw new Error(`Role @${DICE_BOT_ROLE} does not exist.`);
      if (dice.comparePositionTo(guild.members.me.roles.highest) > 0) throw new Error(`blocked: move @Scribbles above @${DICE_BOT_ROLE}.`);
      const ch = findChannel(guild, categoryFor(guild, s), { name: s.channel, type: 'text' });
      if (!ch) throw new Error(`#${s.channel} does not exist (yet).`);
      if (has(ch.permissionOverwrites.cache.get(dice.id), DICE_BOT_ALLOW)) return { note: 'already allowed', touched: [] };
      await ch.permissionOverwrites.edit(dice, Object.fromEntries(DICE_BOT_ALLOW.map((p) => [p, true])), { reason: reason(op, 'dice bot') });
      return { note: 'dice bot allowed', touched: [ch.id] };
    }
    case 'game_adopt': {
      const role = roleFor(guild, s);
      const cat = categoryFor(guild, s);
      // The category first, then the channels that followed it when planned.
      const touched = [];
      for (const id of [cat.id, ...(s.ids ?? []).filter((i) => i !== cat.id)]) {
        const ch = guild.channels.cache.get(id);
        if (!ch || (ch.id !== cat.id && ch.parentId !== cat.id)) continue;
        if (has(ch.permissionOverwrites.cache.get(role.id), ROLE_ALLOW)) continue;
        await ch.permissionOverwrites.edit(role, Object.fromEntries(ROLE_ALLOW.map((p) => [p, true])), { reason: reason(op, 'adopt') });
        touched.push(id);
        await sleep(1000);
      }
      return { note: touched.length ? `role allowed on ${touched.length}` : 'already allowed', touched };
    }
    case 'game_scribbles': {
      const cat = categoryFor(guild, s);
      const me = scribblesRole(guild);
      // The category first, then every channel that follows it now.
      const touched = [];
      for (const ch of [cat, ...followers(guild, cat)]) {
        if (has(ch.permissionOverwrites.cache.get(me.id), PARTICIPANT_ALLOW)) continue;
        await ch.permissionOverwrites.edit(me, Object.fromEntries(PARTICIPANT_ALLOW.map((p) => [p, true])), { reason: reason(op, 'Scribbles participant') });
        touched.push(ch.id);
        await sleep(1000);
      }
      return { note: touched.length ? `Scribbles allowed on ${touched.length}` : 'already allowed', touched };
    }
    case 'game_cleanup': {
      const role = roleFor(guild, s);
      const cat = categoryFor(guild, s);
      const member = await guild.members.fetch({ user: String(s.member_id), force: true }).catch(() => null);
      // Only ever for someone who holds the game role right now.
      if (!member || !member.roles.cache.has(role.id)) throw new Error(`Refused: ${s.username} does not hold @${role.name} now, so their own access stays.`);
      const touched = [];
      for (const id of [...(s.ids ?? []).filter((i) => i !== cat.id), cat.id]) {
        const ch = guild.channels.cache.get(id);
        if (!ch || (ch.id !== cat.id && ch.parentId !== cat.id)) continue;
        const ow = ch.permissionOverwrites.cache.get(String(s.member_id));
        if (!ow || ow.type !== OverwriteType.Member) continue;
        await ow.delete(reason(op, `cleanup for ${s.username}`));
        touched.push(id);
        await sleep(1000);
      }
      return { note: touched.length ? `personal overwrite removed on ${touched.length}` : 'already removed', touched };
    }
    default:
      throw new Error(`Unknown action "${s.action}".`);
  }
}
