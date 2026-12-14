// /link: lets a member link their Discord account to their site account.
//
// Scribbles makes a random single-use token, sends Drupal only its SHA-256
// hash (with the member's Discord ID and name), and answers the member with a
// link that only they can see (ephemeral reply; never public, never a DM).
// Drupal expires the token after 10 minutes. The token is never logged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { SETTINGS, SITE_URL, dataFile } from './config.js';
import { log } from './log.js';

export const LINK_COMMAND = new SlashCommandBuilder()
  .setName('link')
  .setDescription(`Link your Discord account to your ${SETTINGS.communityName} site account`.slice(0, 100));

// 3 per 10 minutes per Discord user (Drupal enforces the same limit).
const WINDOW = 10 * 60 * 1000;
const LIMIT = 3;
const recent = new Map();

function allowed(userId) {
  const now = Date.now();
  const times = (recent.get(userId) ?? []).filter((t) => now - t < WINDOW);
  if (times.length >= LIMIT) {
    recent.set(userId, times);
    return false;
  }
  times.push(now);
  recent.set(userId, times);
  return true;
}

export async function registerLinkCommand(guild) {
  const existing = await guild.commands.fetch();
  const current = existing.find((c) => c.name === 'link');
  if (current) {
    await current.edit(LINK_COMMAND.toJSON());
  } else {
    await guild.commands.create(LINK_COMMAND.toJSON());
  }
  log.info(`/link registered in ${guild.name}.`);
}

export async function handleLink(interaction, drupal) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const user = interaction.user;
  if (!allowed(user.id)) {
    await interaction.editReply("You've asked for /link 3 times in the last 10 minutes. Please wait a few minutes and try again.");
    log.info(`/link refused for ${user.username}: rate limit.`);
    return;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const name = interaction.member?.displayName ?? user.globalName ?? user.username;
  try {
    await drupal.linkToken({ token_hash: crypto.createHash('sha256').update(token).digest('hex'), discord_id: user.id, discord_name: name });
  } catch (e) {
    const limited = /HTTP 429/.test(e.message);
    await interaction.editReply(limited
      ? "You've asked for /link 3 times in the last 10 minutes. Please wait a few minutes and try again."
      : "Sorry, I couldn't reach the site just now. Please try /link again in a minute.");
    log.warn(`/link for ${user.username} failed: ${e.message}`);
    return;
  }
  await interaction.editReply([
    'Here is your personal link (only you can see this message):',
    `${SITE_URL}/discord/link/${token}`,
    '',
    'Open it while logged in to the site and press Confirm. It works once and expires in 10 minutes.',
  ].join('\n'));
  log.info(`/link token issued for ${user.username}.`);
}

// The 'linked' job: record it (no roles change yet).
const RECORD = dataFile('links.jsonl');

export async function recordLinked(payload) {
  fs.mkdirSync(path.dirname(RECORD), { recursive: true, mode: 0o700 });
  fs.appendFileSync(RECORD, JSON.stringify({ at: new Date().toISOString(), discord_id: String(payload.discord_id ?? ''), username: String(payload.username ?? '') }) + '\n', { mode: 0o600 });
  log.info(`Recorded link: site user ${payload.username}.`);
  return { recorded: true };
}
