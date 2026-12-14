// The Shadowrun dice bot on one text channel of a game's own Discord
// category. Job 'set-dice-bot' (no plan approval: low risk, game categories
// only). Never edits the dice bot's role or its permissions, never removes
// the bot, never writes a deny: "on" sets an allow-only overwrite for the
// role, "off" removes that overwrite. Records the channel's previous
// overwrites first. Idempotent; one change a second; the kill switch applies.
import { ChannelType, PermissionFlagsBits } from 'discord.js';
// tables.js and plan.js import each other; tables.js must load first.
import './tables.js';
import { DICE_BOT_ALLOW, DICE_BOT_ROLE } from './plan.js';
import { log } from './log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function diceRole(guild) {
  return guild.roles.cache.find((r) => r.name === DICE_BOT_ROLE) ?? null;
}

// null when Scribbles may manage the role's overwrites, else the refusal.
export function diceBlocked(guild) {
  const role = diceRole(guild);
  if (!role) return `the role @${DICE_BOT_ROLE} does not exist`;
  return role.comparePositionTo(guild.members.me.roles.highest) >= 0 ? `blocked: move @Scribbles above @${DICE_BOT_ROLE}` : null;
}

const isOn = (channel, role) => !!role && DICE_BOT_ALLOW.every((p) => channel.permissionOverwrites.cache.get(role.id)?.allow.has(PermissionFlagsBits[p]));

// The text channels of a category and whether the dice bot is on in each.
export function diceChannels(guild, categoryId) {
  const role = diceRole(guild);
  return [...guild.channels.cache.values()]
    .filter((c) => c.parentId === categoryId && c.type === ChannelType.GuildText)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((c) => ({ id: c.id, name: c.name, on: isOn(c, role) }));
}

// Context sent with /dicebot commands so Drupal can answer without Discord.
export function diceContext(interaction) {
  const parent = interaction.channel?.parentId ?? null;
  const reason = diceBlocked(interaction.guild);
  return { ok: !reason, reason, channels: parent ? diceChannels(interaction.guild, parent) : [] };
}

export async function setDiceBot(guild, payload, { isEnabled }) {
  if (!(await isEnabled())) throw new Error('Scribbles is switched off on the site; nothing changed.');
  const ch = guild.channels.cache.get(String(payload.channel_id ?? ''));
  if (!ch || ch.type !== ChannelType.GuildText) throw new Error('Refused: that is not a text channel Scribbles can see.');
  if (!payload.category_id || ch.parentId !== String(payload.category_id)) throw new Error("Refused: the channel is not inside that game's category.");
  const blocked = diceBlocked(guild);
  if (blocked) throw new Error(blocked);
  const role = diceRole(guild);
  const before = ch.permissionOverwrites.cache.map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() }));
  let note;
  if (payload.on) {
    if (isOn(ch, role)) {
      note = 'already on';
    } else {
      await ch.permissionOverwrites.edit(role, Object.fromEntries(DICE_BOT_ALLOW.map((p) => [p, true])), { reason: `Scribbles /dicebot add by ${payload.by ?? '?'}` });
      note = 'dice bot on';
      await sleep(1000);
    }
  } else {
    const ow = ch.permissionOverwrites.cache.get(role.id);
    if (!ow) {
      note = 'already off';
    } else {
      await ow.delete(`Scribbles /dicebot remove by ${payload.by ?? '?'}`);
      note = 'dice bot off';
      await sleep(1000);
    }
  }
  log.info(`Dice bot ${payload.on ? 'on' : 'off'} in #${ch.name}: ${note}.`);
  return { note, before, channels: diceChannels(guild, ch.parentId) };
}
