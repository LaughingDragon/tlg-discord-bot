// Scribbles posts messages, in three channels only (announcements, lfg, staff). (Retro games add one
// forum post per retro game, started from an approved plan operation in
// retro.js through sendPaced() and the same ledger.)
//
// Jobs: 'post' {post_id, channel_key, text?, title?, mention?, embed?},
// 'edit-post' {post_id, channel_key, message_id, embed} and 'retract'
// {post_id, channel_key, message_id}. Channel keys: announcements
// and lfg (names from the config file); no other channel. Nothing pings:
// allowed mentions are empty, except the member role when the admin ticked it.
// @everyone and @here are stripped from all text. Scribbles never reads
// messages: it edits or deletes only ids in its own ledger of sent posts.
// One post, edit or delete per 5 seconds, and at most one edit of the same
// message per 10 seconds.
import fs from 'node:fs';
import path from 'node:path';
import { ChannelType } from 'discord.js';
import { SETTINGS, SITE_URL, dataFile } from './config.js';

// Staff channel: only for the staff log's one failure line.
export const CHANNELS = { announcements: SETTINGS.channels.announcements, lfg: SETTINGS.channels.lfg, staff: SETTINGS.channels.staff };
export const MAX_TEXT = 2000;
const GAP_MS = 5000;
// At most one edit of the same message per 10 seconds.
const EDIT_GAP_MS = 10000;
const lastEdit = new Map();
const LEDGER = dataFile('posts.jsonl');

let lastSend = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pace() {
  const wait = lastSend + GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
}

// Removes @everyone and @here (also with spaces or zero-width characters
// after the @), and any other mass-mention spelling Discord accepts.
export function clean(text) {
  return String(text ?? '').replace(/@[\s​-‍⁠﻿]*(everyone|here)\b/giu, '').replace(/[ \t]{2,}/g, ' ').trim();
}

// The one text channel for a key, by exact name; refuses anything else.
export function postChannel(guild, key) {
  const name = CHANNELS[key];
  if (!name) throw new Error(`Refused: "${key}" is not a channel Scribbles posts in (only ${Object.keys(CHANNELS).join(', ')}).`);
  const found = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildText && c.name === name);
  if (found.length !== 1) throw new Error(`Refused: found ${found.length} text channels named #${name}; expected exactly one.`);
  return found[0];
}

// An embed from the site's fields, cleaned and cut to Discord's limits.
export function buildEmbed(e) {
  const embed = {
    title: clean(e.title).slice(0, 256),
    description: clean(e.description).slice(0, 4096),
    fields: (e.fields ?? []).slice(0, 10).map((f) => ({ name: clean(f.name).slice(0, 256) || '-', value: clean(f.value).slice(0, 1024) || '-', inline: !!f.inline })),
  };
  if (typeof e.path === 'string' && /^\/[^\s]*$/.test(e.path)) embed.url = SITE_URL + e.path;
  if (Number.isInteger(e.color)) embed.color = e.color;
  return embed;
}

// The message Discord gets for a 'post' job.
export function buildMessage(guild, payload) {
  const none = { parse: [] };
  if (payload.embed) {
    return { embeds: [buildEmbed(payload.embed)], allowedMentions: none };
  }
  const text = clean(payload.text);
  const title = clean(payload.title);
  if (!text) throw new Error('Refused: the message is empty.');
  if (text.length > MAX_TEXT) throw new Error(`Refused: the message is ${text.length} characters (at most ${MAX_TEXT}).`);
  let content = (title ? `**${title}**\n` : '') + text;
  let allowedMentions = none;
  if (payload.mention === 'member') {
    const member = guild.roles.cache.find((r) => r.name === SETTINGS.roles.member);
    if (!member) throw new Error('Refused: the Member role does not exist.');
    content = `<@&${member.id}> ${content}`;
    allowedMentions = { parse: [], roles: [member.id] };
  }
  else if (payload.mention && payload.mention !== 'none') {
    throw new Error(`Refused: mention "${payload.mention}" (only none or member).`);
  }
  if (content.length > MAX_TEXT) throw new Error(`Refused: with the title and ping the message is ${content.length} characters (at most ${MAX_TEXT}).`);
  return { content, allowedMentions };
}

// The ledger: one JSON line per sent post, and one per retract.
export function ledger(file = LEDGER) {
  const posts = new Map();
  if (!fs.existsSync(file)) return posts;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r.retracted) posts.delete(r.message_id);
      else posts.set(r.message_id, r);
    } catch { /* skip a broken line */ }
  }
  return posts;
}

function record(row, file = LEDGER) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
}

// Only a message this bot sent, in the channel the key names.
export function ownPost(channel, messageId, posts = ledger()) {
  const own = posts.get(String(messageId ?? ''));
  if (!own || own.channel_id !== channel.id) {
    throw new Error(`Refused: message ${messageId} is not a post Scribbles made in #${channel.name}. Scribbles edits and deletes only its own posts.`);
  }
  return own;
}

async function stillOn(isEnabled) {
  if (!(await isEnabled())) throw new Error('Stopped: job hand-out was switched off before sending.');
}

// Other senders (retro game forum posts) use the same pacing, kill
// switch check and ledger as the posts here.
export async function sendPaced(isEnabled, send) {
  await pace();
  await stillOn(isEnabled);
  const out = await send();
  lastSend = Date.now();
  return out;
}

export function recordPost(row) {
  record(row);
}

export async function post(guild, payload, { isEnabled }) {
  const channel = postChannel(guild, payload.channel_key);
  const message = buildMessage(guild, payload);
  await pace();
  await stillOn(isEnabled);
  const sent = await channel.send(message);
  lastSend = Date.now();
  record({ message_id: sent.id, channel_id: channel.id, key: payload.channel_key, post_id: payload.post_id ?? null, at: new Date().toISOString() });
  return { message_id: sent.id, channel_id: channel.id, channel: `#${channel.name}`, url: sent.url };
}

export async function editPost(guild, payload, { isEnabled }) {
  const channel = postChannel(guild, payload.channel_key);
  ownPost(channel, payload.message_id);
  if (!payload.embed) throw new Error('Refused: an edit needs the new embed.');
  const id = String(payload.message_id);
  const wait = (lastEdit.get(id) ?? 0) + EDIT_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  await pace();
  await stillOn(isEnabled);
  await channel.messages.edit(id, { embeds: [buildEmbed(payload.embed)], allowedMentions: { parse: [] } });
  lastSend = Date.now();
  lastEdit.set(id, lastSend);
  return { message_id: String(payload.message_id), channel: `#${channel.name}`, url: `https://discord.com/channels/${guild.id}/${channel.id}/${payload.message_id}` };
}

export async function retract(guild, payload, { isEnabled }) {
  const channel = postChannel(guild, payload.channel_key);
  ownPost(channel, payload.message_id);
  await pace();
  await stillOn(isEnabled);
  let note = 'deleted';
  try {
    await channel.messages.delete(String(payload.message_id));
  } catch (e) {
    if (e?.code !== 10008) throw e;
    note = 'already gone';
  }
  lastSend = Date.now();
  record({ message_id: String(payload.message_id), channel_id: channel.id, retracted: true, at: new Date().toISOString() });
  return { message_id: String(payload.message_id), channel: `#${channel.name}`, note };
}
