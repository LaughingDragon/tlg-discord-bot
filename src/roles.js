// Member and Game Master roles.
//
// Scribbles creates the two roles if they are missing (no permissions; Member
// teal, Game Master gold and hoisted) directly below its own role, and only
// ever adds or removes these two roles on members. It never touches any other
// role, and never kicks, bans, renames or messages anyone.
import { log } from './log.js';
import { unsafeGameRole } from './tables.js';
import { SETTINGS } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const ROLE_SPECS = {
  member: { name: SETTINGS.roles.member, color: 0x1abc9c, hoist: false },
  game_master: { name: SETTINGS.roles.gameMaster, color: 0xf1c40f, hoist: true },
};

const byName = (guild, name) => guild.roles.cache.find((r) => r.name === name);

export async function ensureRoles(guild) {
  await guild.roles.fetch();
  const created = [];
  for (const spec of Object.values(ROLE_SPECS)) {
    if (byName(guild, spec.name)) continue;
    await guild.roles.create({
      name: spec.name,
      colors: { primaryColor: spec.color },
      hoist: spec.hoist,
      permissions: [],
      mentionable: false,
      reason: 'Scribbles: site role',
    });
    created.push(spec.name);
  }
  // New roles are created at the bottom, directly below Scribbles' own role.
  // They are not reordered: a server may store several roles at the same raw
  // position, so any reorder would renumber other roles (the moderators' too),
  // which Scribbles must not touch.
  if (created.length) log.info(`Created roles: ${created.join(', ')}.`);
  return created;
}

export function roleCounts(guild) {
  const count = (spec) => byName(guild, spec.name)?.members.size ?? 0;
  return { member: count(ROLE_SPECS.member), game_master: count(ROLE_SPECS.game_master) };
}

// Makes one member's two roles match {member, game_master}. Returns what changed.
async function applyFlags(guild, member, flags) {
  const changes = [];
  for (const [key, spec] of Object.entries(ROLE_SPECS)) {
    const role = byName(guild, spec.name);
    if (!role) throw new Error(`The ${spec.name} role is missing.`);
    const has = member.roles.cache.has(role.id);
    if (flags[key] && !has) {
      await member.roles.add(role, 'Scribbles: matches the site');
      changes.push(`+${spec.name}`);
    }
    else if (!flags[key] && has) {
      await member.roles.remove(role, 'Scribbles: matches the site');
      changes.push(`-${spec.name}`);
    }
  }
  return changes;
}

async function fetchMember(guild, id) {
  try {
    return await guild.members.fetch({ user: id, force: true });
  } catch (e) {
    if (e?.code === 10007 || e?.code === 10013) return null; // Unknown member / user.
    throw e;
  }
}

// Job 'sync-member' {discord_id, member, game_master, username}.
export async function syncMember(guild, payload) {
  await ensureRoles(guild);
  const member = await fetchMember(guild, String(payload.discord_id));
  if (!member) {
    log.info(`sync-member for ${payload.username}: not in the server; nothing to do.`);
    return { in_server: false, changes: [] };
  }
  const changes = await applyFlags(guild, member, { member: !!payload.member, game_master: !!payload.game_master });
  log.info(`sync-member for ${payload.username}: ${changes.join(', ') || 'already matching'}.`);
  return { in_server: true, changes };
}

// A game role Scribbles may hand out, or throws.
function gameRoleOrThrow(guild, roleId, title) {
  const role = guild.roles.cache.get(String(roleId));
  const problem = unsafeGameRole(guild, role);
  if (problem) throw new Error(`Refused: the role for "${title}" (${roleId}) cannot be a game role: ${problem}.`);
  return role;
}

// Job 'sync-game-role' {game, title, discord_id, username, role_id, on}.
// Adds or removes that one game role on that one linked member.
export async function syncGameRole(guild, payload) {
  await guild.roles.fetch();
  const role = gameRoleOrThrow(guild, payload.role_id, payload.title);
  const member = await fetchMember(guild, String(payload.discord_id));
  if (!member) {
    log.info(`sync-game-role ${role.name} for ${payload.username}: not in the server; nothing to do.`);
    return { in_server: false, changes: [] };
  }
  const hasRole = member.roles.cache.has(role.id);
  const changes = [];
  if (payload.on && !hasRole) {
    await member.roles.add(role, 'Scribbles: seated at this game on the site');
    changes.push(`+${role.name}`);
  }
  else if (!payload.on && hasRole) {
    await member.roles.remove(role, 'Scribbles: no longer at this game on the site');
    changes.push(`-${role.name}`);
  }
  if (changes.length) await sleep(1000);
  log.info(`sync-game-role for ${payload.username}: ${changes.join(', ') || 'already matching'}.`);
  return { in_server: true, changes };
}

// Job 'reconcile' {accounts: [{discord_id, username, member, game_master,
// game_roles: [role ids]}], games: [{nid, title, role_id, category_id}]}.
// Linked accounts only; Discord members who are not linked are ignored.
export async function reconcile(guild, payload) {
  await ensureRoles(guild);
  await guild.channels.fetch();
  const drift = [];
  const gameDrift = [];
  let checked = 0;
  let fixed = 0;
  // The game roles this reconcile may touch.
  const gameRoles = [];
  for (const game of payload.games ?? []) {
    let role = null;
    try {
      role = gameRoleOrThrow(guild, game.role_id, game.title);
    }
    catch (e) {
      gameDrift.push({ nid: game.nid, title: game.title, note: guild.roles.cache.has(String(game.role_id)) ? e.message : `the role ${game.role_id} no longer exists` });
    }
    if (game.category_id && !guild.channels.cache.has(String(game.category_id))) {
      gameDrift.push({ nid: game.nid, title: game.title, note: `the category ${game.category_id} no longer exists` });
    }
    if (role) gameRoles.push({ ...game, role });
  }
  for (const account of payload.accounts ?? []) {
    checked++;
    const member = await fetchMember(guild, String(account.discord_id));
    if (!member) {
      drift.push({ username: account.username, note: 'not in the Discord server' });
      continue;
    }
    const changes = await applyFlags(guild, member, { member: !!account.member, game_master: !!account.game_master });
    const should = (account.game_roles ?? []).map(String);
    for (const game of gameRoles) {
      const hasRole = member.roles.cache.has(game.role.id);
      const want = should.includes(game.role.id);
      if (hasRole === want) continue;
      if (want) await member.roles.add(game.role, 'Scribbles: matches the site (reconcile)');
      else await member.roles.remove(game.role, 'Scribbles: matches the site (reconcile)');
      changes.push(`${want ? '+' : '-'}${game.role.name}`);
      gameDrift.push({ nid: game.nid, title: game.title, note: `${account.username}: ${want ? 'given' : 'removed'} @${game.role.name}` });
      await sleep(1000);
    }
    if (changes.length) {
      fixed++;
      drift.push({ username: account.username, note: `fixed ${changes.join(', ')}` });
    }
  }
  log.info(`Reconcile: ${checked} linked accounts checked, ${fixed} fixed, ${gameRoles.length} game role(s).`);
  return { checked, fixed, drift, games_checked: (payload.games ?? []).length, game_drift: gameDrift };
}
