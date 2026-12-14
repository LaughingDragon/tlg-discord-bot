// The game log, Scribbles' side ("dictation").
//
// Scribbles reads messages in guild text channels (GuildMessages and the
// privileged MessageContent intent) and drops each one in memory at once
// unless ALL of these hold:
// - the channel is a text channel directly inside a game's Discord category;
// - that game's log state is "on" (from the site's rules, refreshed every
//   60 seconds and right after each /log command);
// - the channel rule allows it: the in-character channel whenever the state is on,
//   the other session channels only while a log session is open, nothing else;
// - the author accepted the notice for that game, or is its GM, a co-GM or an
//   administrator (the site sends their Discord IDs);
// - the author is a person. Bots are dropped, except the Shadowrun dice bot
//   (kind ROLL) and Scribbles' own /ic webhook posts (kind IC).
// DMs never arrive (no DirectMessages intent), and Discord's message cache is
// off, so nothing is kept. The site checks every rule again before storing.
//
// Entries go to the site in batches (POST /api/scribbles/log/entries), with
// retry and a size cap. Edits update a stored line; deletes remove its text.
// Message text is NEVER written to Scribbles' logs: only counts.
import { ChannelType, MessageType } from 'discord.js';
// tables.js and plan.js import each other; tables.js must load first.
import './tables.js';
import { DICE_BOT_ROLE } from './plan.js';
import { icPostFor, isIcWebhook } from './ic.js';
import { log } from './log.js';

const RULES_MS = 60_000;
const RULES_STALE_MS = 5 * 60_000; // older rules than this: log nothing
const FLUSH_MS = 5_000;
const FLUSH_AT = 50;               // entries: send at once
const BATCH_MAX = 100;             // entries per request (the site's cap)
const BATCH_BYTES = 800_000;       // JSON bytes per request (site cap 1 MiB)
const QUEUE_MAX = 2_000;           // oldest entries are dropped beyond this
const CONTENT_MAX = 6_000;
const RETRY_MAX_MS = 5 * 60_000;
const LOGGED_TYPES = new Set([MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand]);

let drupal = null;
let guildId = '';
let rules = { enabled: false, games: new Map(), channels: {}, fetched: 0 };
let queue = [];
let flushing = false;
let retryMs = 0;
let nextTry = 0;
const counts = { seen: 0, passed: 0, dropped: 0, edits: 0, deletes: 0, sent: 0, stored: 0, site_dropped: 0, failed_batches: 0, overflow: 0 };
let countsLogged = '';

export function startGameLog(client, api, guild) {
  drupal = api;
  guildId = guild;
  refreshRules();
  setInterval(refreshRules, RULES_MS);
  setInterval(flush, FLUSH_MS);
  // Counters only, at most every 10 minutes and only when they changed.
  setInterval(() => {
    const line = JSON.stringify(counts);
    if (line !== countsLogged) {
      countsLogged = line;
      log.info(`Game log counters: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
    }
  }, 10 * 60_000);
}

export function gameLogCounts() {
  return { ...counts, games: rules.games.size, enabled: rules.enabled, queued: queue.length };
}

export async function refreshRules() {
  if (!drupal) return;
  try {
    const r = await drupal.logRules();
    const games = new Map();
    for (const g of Array.isArray(r?.games) ? r.games : []) {
      if (typeof g?.category_id === 'string' && /^\d{15,25}$/.test(g.category_id)) {
        games.set(g.category_id, { nid: g.nid, state: g.state, session_open: !!g.session_open, users: new Set((g.users ?? []).map(String)) });
      }
    }
    rules = { enabled: r?.enabled === true, games, channels: r?.channels && typeof r.channels === 'object' ? r.channels : {}, fetched: Date.now() };
  } catch (e) {
    log.warn(`Game log rules could not be fetched: ${e.message}`);
  }
}

// The game and channel rule for a channel, or null. Edits and deletes may
// pass while paused (they only change lines already stored).
function placeOf(channel, { forCreate }) {
  if (!rules.enabled || Date.now() - rules.fetched > RULES_STALE_MS) return null;
  if (!channel || channel.guildId !== guildId || channel.type !== ChannelType.GuildText || !channel.parentId) return null;
  const game = rules.games.get(channel.parentId);
  if (!game) return null;
  const name = String(channel.name ?? '').toLowerCase();
  const rule = rules.channels[name];
  if (!rule) return null;
  if (forCreate && (game.state !== 'on' || (rule === 'session' && !game.session_open))) return null;
  if (!forCreate && game.state === 'off') return null;
  return { game, name };
}

// Who wrote it, as {source, user_id, invoker_id}, or null to drop it.
function authorOf(message, game) {
  if (message.webhookId) {
    return isIcWebhook(message.webhookId) ? { source: 'ic', user_id: '' } : null;
  }
  const author = message.author;
  if (!author) return null;
  if (author.bot) {
    if (!message.member?.roles?.cache?.some((r) => r.name === DICE_BOT_ROLE)) return null;
    const invoker = message.interactionMetadata?.user?.id ?? message.interaction?.user?.id ?? '';
    if (invoker && !game.users.has(invoker)) return null;
    return { source: 'dice', user_id: author.id, invoker_id: invoker };
  }
  return game.users.has(author.id) ? { source: 'text', user_id: author.id } : null;
}

// Plain text of a message: its content, plus embed text for the dice bot.
function textOf(message, source) {
  const parts = [message.content ?? ''];
  if (source === 'dice') {
    for (const e of message.embeds ?? []) {
      parts.push(e.title ?? '', e.description ?? '');
      for (const f of e.fields ?? []) parts.push(`${f.name}: ${f.value}`);
      if (e.footer?.text) parts.push(e.footer.text);
    }
  }
  return parts.map((p) => String(p).trim()).filter(Boolean).join('\n').slice(0, CONTENT_MAX);
}

export function onMessageCreate(message) {
  counts.seen++;
  const entry = entryFor(message);
  if (!entry) {
    counts.dropped++;
    return;
  }
  counts.passed++;
  enqueue(entry);
}

function entryFor(message) {
  if (message.system || !LOGGED_TYPES.has(message.type)) return null;
  const place = placeOf(message.channel, { forCreate: true });
  if (!place) return null;
  const who = authorOf(message, place.game);
  if (!who) return null;
  const content = textOf(message, who.source);
  if (!content) return null;
  return {
    op: 'create',
    message_id: message.id,
    channel_id: message.channelId,
    category_id: message.channel.parentId,
    channel_name: place.name,
    created: Math.floor(message.createdTimestamp / 1000),
    content,
    ...who,
  };
}

export function onMessageUpdate(_old, message) {
  if (message.partial && message.content == null) return;
  const place = placeOf(message.channel, { forCreate: false });
  if (!place) return;
  const who = message.author ? authorOf(message, place.game) : null;
  if (!who) return;
  // Link previews also send an update; only text changes matter.
  if (_old && !_old.partial && _old.content === message.content && who.source !== 'dice') return;
  const content = textOf(message, who.source);
  if (!content) return;
  counts.edits++;
  enqueue({ op: 'edit', message_id: message.id, content });
}

export function onMessageDelete(message) {
  // Only the ID goes to the site; it removes the text if the line exists.
  const channel = message.channel;
  if (!rules.enabled || channel?.guildId !== guildId || !rules.games.has(channel.parentId ?? '')) return;
  counts.deletes++;
  enqueue({ op: 'delete', message_id: message.id });
}

export function onMessageDeleteBulk(messages) {
  for (const m of messages.values()) onMessageDelete(m);
}

function enqueue(entry) {
  queue.push(entry);
  if (queue.length > QUEUE_MAX) {
    counts.overflow += queue.length - QUEUE_MAX;
    queue = queue.slice(-QUEUE_MAX);
  }
  if (queue.length >= FLUSH_AT) flush();
}

export async function flush() {
  if (flushing || !queue.length || !drupal || Date.now() < nextTry) return;
  flushing = true;
  try {
    while (queue.length) {
      let bytes = 0;
      let n = 0;
      while (n < queue.length && n < BATCH_MAX) {
        const size = JSON.stringify(queue[n]).length;
        if (n && bytes + size > BATCH_BYTES) break;
        bytes += size;
        n++;
      }
      // /ic posts: the site knows them by the post ID Scribbles was given.
      const batch = queue.slice(0, n).map((e) => (e.source === 'ic' ? { ...e, ic_post_id: icPostFor(e.message_id) ?? 0 } : e));
      const res = await drupal.logEntries({ entries: batch });
      queue = queue.slice(n);
      counts.sent += n;
      counts.stored += res?.counts?.stored ?? 0;
      counts.site_dropped += res?.counts?.dropped ?? 0;
      if (res?.enabled === false) {
        // Kill switch: stop at once and forget what is waiting.
        rules = { ...rules, enabled: false };
        queue = [];
      }
    }
    retryMs = 0;
    nextTry = 0;
  } catch (e) {
    counts.failed_batches++;
    retryMs = Math.min(retryMs ? retryMs * 2 : FLUSH_MS, RETRY_MAX_MS);
    nextTry = Date.now() + retryMs;
    log.warn(`Game log batch not sent (${queue.length} waiting; retry in ${Math.round(retryMs / 1000)} s): ${e.message}`);
  } finally {
    flushing = false;
  }
}
