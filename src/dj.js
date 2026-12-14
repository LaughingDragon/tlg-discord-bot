// The Scribbles DJ. The web API decides who may do what and
// which approved tracks or stations to queue; this file only plays them.
//
// The queue, votes and skips live in Drupal. Scribbles reports who is
// in the voice channel (POST /api/scribbles/dj/listeners) and what ended, and
// asks what plays next (POST /api/scribbles/dj/next). It draws ONE Up Next
// message in the channel where /dj join was typed and edits it (never
// reposts; at most one edit every 3 seconds). Its Vote and Skip buttons are
// shared; Drupal checks whoever presses them.
//
// - Joins deafened (selfDeaf) and never subscribes to the receiver: it never
//   listens and never records.
// - One voice channel at a time (Discord allows one per server).
// - Tracks are fetched from /api/scribbles/dj/track/{id} (bearer secret);
//   Scribbles never learns where a file is stored. Stations play only from
//   the stored URL Drupal sends, never a URL a member typed.
// - Audio: ffmpeg decodes to 48 kHz PCM, the voice library encodes Opus
//   (opusscript) and sends it with DAVE encryption (@snazzah/davey).
// - Leaves after idle_minutes alone or idle; checks with Drupal every
//   minute (kill switches, allowed channel, logging) and leaves if refused.
// - Logs: track/station id, who asked (Discord id), result. Never file
//   paths, stream URLs or tokens.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import {
  AudioPlayerStatus, NoSubscriberBehavior, StreamType, VoiceConnectionDisconnectReason, VoiceConnectionStatus,
  createAudioPlayer, createAudioResource, entersState, joinVoiceChannel,
} from '@discordjs/voice';
import { log } from './log.js';
import { ListenWatch, listeningCount } from './listen.js';
import { SETTINGS } from './config.js';

const FFMPEG = createRequire(import.meta.url)('ffmpeg-static');
const WATCH_MS = 15_000;
const CHECK_EVERY = 4; // watch ticks between Drupal checks (about a minute)
const READY_MS = 20_000;
const EDIT_MS = 3_000;      // At most one Up Next edit every 3 s
const LISTEN_DEBOUNCE = 1_500;
const CONTROL_MS = 2_000;   // Report the position, collect site actions
const VOTE_BUTTONS = 10;

const s = {
  client: null,
  drupal: null,
  guildId: '',
  conn: null,
  channelId: '',
  text: null,            // channel of the last /dj command, for notices
  player: null,
  current: null,         // the playing item (has request_id)
  view: null,            // Drupal's queue view
  board: null,           // the Up Next message
  boardText: '',
  lastEdit: 0,
  editTimer: null,
  listenTimer: null,
  chain: Promise.resolve(),
  ff: null,
  abort: null,
  volume: 40,
  settings: { default_volume: 40, idle_minutes: 5 },
  aloneSince: 0,
  idleSince: 0,
  watch: null,
  ticks: 0,
};

const defuse = (t) => String(t ?? '').replace(/@(everyone|here)/gi, '@​$1');
const name = (item) => defuse(item.title + (item.artist ? ` (${item.artist})` : '')).slice(0, 120);
const ref = (item) => `${item.kind === 'track' ? 'track' : 'station'} ${item.id}`;
const clock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

export function initDj(client, drupal, guildId, memberRole = SETTINGS.roles.member) {
  s.client = client;
  s.drupal = drupal;
  s.guildId = guildId;
  // Only linked members carry the Member role; only they are reported.
  s.memberRole = memberRole;
}

function channel() {
  if (!s.conn || !s.channelId) return null;
  return s.client?.guilds.cache.get(s.guildId)?.channels.cache.get(s.channelId) ?? null;
}

/**
 * What Drupal needs to decide a /dj command: where the caller is, where
 * Scribbles is, how long the queue is.
 */
export function djContext(interaction) {
  const vc = interaction.member?.voice?.channel ?? null;
  const bot = channel();
  return {
    caller_channel_id: vc?.id ?? '',
    caller_channel_parent_id: vc?.parentId ?? '',
    caller_channel_name: vc?.name ?? '',
    bot_channel_id: bot?.id ?? '',
    bot_channel_parent_id: bot?.parentId ?? '',
    bot_channel_name: bot?.name ?? '',
    queue_length: s.view?.queue_total ?? 0,
  };
}

/**
 * Carries out a cleared /dj spec and returns the one-line public reply.
 */
export async function runDj(interaction, spec) {
  if (spec.settings) s.settings = { ...s.settings, ...spec.settings };
  const button = interaction.isButton?.() ?? false;
  if (!button && interaction.channel?.isTextBased?.()) s.text = interaction.channel;
  if (spec.view) setView(spec.view);
  const by = interaction.user.id;
  const text = (t) => defuse(String(t ?? '')).slice(0, 400);
  switch (spec.action) {
    case 'join': {
      if (s.conn && s.channelId === spec.channel_id) {
        await ensureBoard(interaction.channel);
        return "I'm already here.";
      }
      await connect(spec.channel_id);
      await ensureBoard(interaction.channel);
      if (!s.current) advance(0, 'played');
      return `${spec.moved ? 'Moved to' : 'Joined'} ${defuse(channel()?.name ?? 'the voice channel')}. Volume ${s.volume}. Request with /dj request, vote with /dj vote or the buttons.`;
    }
    case 'request': {
      if (spec.channel_id && !s.conn) {
        await connect(spec.channel_id);
        await ensureBoard(interaction.channel);
      }
      if (spec.interrupt && s.current?.request_id === spec.interrupt) stopCurrent('played');
      else if (!s.current) advance(0, 'played');
      return text(spec.text);
    }
    case 'vote':
      return text(spec.text);
    case 'skip':
    case 'stop':
      if (spec.skip_now && s.current?.request_id === spec.skip_now) {
        log.info(`DJ: ${ref(s.current)} (request ${spec.skip_now}) ${spec.action === 'stop' ? 'stopped' : 'skipped'} by ${by}.`);
        stopCurrent('skipped');
      }
      return text(spec.text);
    case 'playlist set':
    case 'playlist now':
    case 'mood':
    case 'radio':
      if (spec.interrupt && s.current?.request_id === spec.interrupt) stopCurrent('played');
      else if (s.conn && !s.current) advance(0, 'played');
      return text(spec.text);
    case 'repeat':
      // Drupal stores the mode; this reply is private.
      s.repeat = spec.repeat ?? 'off';
      scheduleBoard();
      return text(spec.text);
    case 'queue':
      return queueLine();
    case 'now': {
      if (!s.current) return 'Nothing is playing.';
      const paused = s.player?.state?.status === AudioPlayerStatus.Paused ? ' (paused)' : '';
      return `Now playing ${name(s.current)}, ${position()}${paused}. Volume ${s.volume}. Repeat: ${s.view?.repeat ?? 'off'}.`;
    }
    case 'pause':
      if (!s.current) return 'Nothing is playing.';
      s.player.pause(true);
      scheduleBoard();
      return 'Paused. Use /dj resume.';
    case 'resume':
      if (!s.current) return 'Nothing to resume.';
      s.player.unpause();
      scheduleBoard();
      return 'Playing again.';
    case 'volume': {
      const v = Math.max(1, Math.min(100, Math.round(Number(spec.volume) || 40)));
      s.volume = v;
      s.player?.state?.resource?.volume?.setVolume(v / 100);
      return `Volume ${v}.`;
    }
    case 'leave':
      log.info(`DJ: asked to leave by ${by}.`);
      leave();
      return 'Bye.';
    default:
      return 'The DJ does not know that command.';
  }
}

// --- The Up Next message -------------------------------------------------

function setView(view) {
  if (view && typeof view === 'object') {
    s.view = view;
    scheduleBoard();
  }
}

const line = (i) => defuse(`${i.title}${i.artist ? `, ${i.artist}` : ''}`).slice(0, 120);

function position() {
  const res = s.player?.state?.resource;
  const pos = res ? clock(res.playbackDuration / 1000) : '0:00';
  return s.current?.length ? `${pos} of ${clock(s.current.length)}` : pos;
}

function timeLeft() {
  const res = s.player?.state?.resource;
  if (!s.current?.length || !res) return '';
  return `${clock(Math.max(0, s.current.length - res.playbackDuration / 1000))} left`;
}

function queueLine() {
  const v = s.view;
  const now = s.current ? `Now: ${name(s.current)}.` : 'Nothing is playing.';
  const q = (v?.queue ?? []).slice(0, 5).map((i) => `${i.n}. ${line(i)} (${i.votes} ${i.votes === 1 ? 'vote' : 'votes'})`).join('; ');
  const more = (v?.queue_total ?? 0) > 5 ? `; and ${v.queue_total - 5} more` : '';
  const bg = v?.background ? ` Background: ${defuse(v.background)}.` : '';
  return `${now} Up next: ${q || 'no requests'}${more}.${bg} Repeat: ${v?.repeat ?? 'off'}.`.slice(0, 400);
}

function boardMessage() {
  const v = s.view ?? {};
  const lines = [`Scribbles DJ in ${defuse(channel()?.name ?? 'voice')}`];
  if (s.current) {
    const now = v.now && v.now.request_id === s.current.request_id ? v.now : null;
    const who = now?.source === 'request' && now.by ? `, requested by ${defuse(now.by)}` : ', background';
    const left = timeLeft();
    const paused = s.player?.state?.status === AudioPlayerStatus.Paused ? ' (paused)' : '';
    lines.push(`Now playing: ${line(s.current)}${left ? `, ${left}` : ''}${who}${paused}`);
    if (v.skip) lines.push(`${v.skip.votes} of ${v.skip.needed} skip votes`);
  } else {
    lines.push('Now playing: nothing');
  }
  lines.push('');
  const queue = Array.isArray(v.queue) ? v.queue : [];
  if (queue.length) {
    lines.push('Up next:');
    for (const i of queue.slice(0, 15)) {
      lines.push(`${i.n}. ${line(i)}, requested by ${defuse(i.by || 'someone')}, ${i.votes} ${i.votes === 1 ? 'vote' : 'votes'}`);
    }
    if ((v.queue_total ?? 0) > 15) lines.push(`and ${v.queue_total - 15} more`);
  } else {
    lines.push('Up next: no requests.');
  }
  lines.push(`Background playlist: ${v.background ? defuse(v.background) : 'none'}`);
  lines.push(`Repeat: ${v.repeat ?? 'off'}`);
  lines.push('');
  lines.push('Request: /dj request. Vote: a Vote button or /dj vote. Skip: the Skip button or /dj skip.');
  const content = lines.join('\n').slice(0, 1900);
  const rows = [];
  const votes = queue.slice(0, VOTE_BUTTONS).map((i) => new ButtonBuilder().setStyle(ButtonStyle.Secondary)
    .setCustomId(`dj1:vote:${Number(i.request_id)}`).setLabel(`Vote ${i.n}`));
  for (let i = 0; i < votes.length; i += 5) rows.push(new ActionRowBuilder().addComponents(votes.slice(i, i + 5)));
  if (s.current?.request_id) {
    rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Danger)
      .setCustomId(`dj1:skip:${Number(s.current.request_id)}`).setLabel('Skip')));
  }
  return { content, components: rows, allowedMentions: { parse: [] } };
}

// One message per join, posted once in the channel where /dj join was typed.
async function ensureBoard(ch) {
  if (s.board || !ch?.isTextBased?.()) return;
  s.boardText = '';
  try {
    const msg = boardMessage();
    s.board = await ch.send(msg);
    s.boardText = msg.content + JSON.stringify(msg.components.map((r) => r.toJSON()));
    s.lastEdit = Date.now();
  } catch (e) {
    log.warn(`DJ: Up Next message not posted: ${e?.code ?? e?.name ?? 'error'}`);
  }
}

// Edits the message, at most once every 3 s, and only when it changed.
function scheduleBoard() {
  if (!s.board || s.editTimer) return;
  const wait = Math.max(0, s.lastEdit + EDIT_MS - Date.now());
  s.editTimer = setTimeout(() => {
    s.editTimer = null;
    if (!s.board) return;
    const msg = boardMessage();
    const key = msg.content + JSON.stringify(msg.components.map((r) => r.toJSON()));
    if (key === s.boardText) return;
    s.boardText = key;
    s.lastEdit = Date.now();
    s.board.edit(msg).catch((e) => {
      // Deleted by someone: stop editing (never repost).
      log.warn(`DJ: Up Next message not edited (${e?.code ?? e?.name ?? 'error'}); no more edits this session.`);
      s.board = null;
    });
  }, wait);
}

async function closeBoard() {
  clearTimeout(s.editTimer);
  s.editTimer = null;
  const board = s.board;
  s.board = null;
  s.boardText = '';
  if (board) {
    await board.edit({ content: 'Scribbles DJ: left the voice channel. Use /dj join to start again. The queue waits on the site at /music/queue.', components: [], allowedMentions: { parse: [] } })
      .catch(() => { /* gone */ });
  }
}

// --- Listeners ---------------------------------------------------------------

const linked = (m) => m.roles?.cache?.some((r) => r.name === s.memberRole);

/** Discord IDs of the linked members (Member role, not bots) in the DJ's channel. */
function listenerIds() {
  const ch = channel();
  return ch?.members ? [...ch.members.filter((m) => !m.user.bot && linked(m)).keys()] : [];
}

/** How many other people (not bots, not linked) are there: a count only. */
function othersCount() {
  const ch = channel();
  return ch?.members ? ch.members.filter((m) => !m.user.bot && !linked(m)).size : 0;
}

async function postListeners() {
  if (!s.drupal) return;
  try {
    const res = await s.drupal.djListeners({ channel_id: s.conn ? s.channelId : '', channel_name: s.conn ? (channel()?.name ?? '') : '', listeners: s.conn ? listenerIds() : [], others: s.conn ? othersCount() : 0, idle: !s.current });
    if (res?.view) setView(res.view);
    if (res?.start && s.conn && !s.current) advance(0, 'played');
  } catch {
    /* site unreachable: try again on the next tick */
  }
}

/** Someone joined or left a voice channel (Events.VoiceStateUpdate). */
export function onVoiceState(oldState, newState) {
  if (!s.conn || !s.channelId) return;
  if (oldState?.channelId !== s.channelId && newState?.channelId !== s.channelId) return;
  if ((newState?.member ?? oldState?.member)?.user?.bot) return;
  clearTimeout(s.listenTimer);
  s.listenTimer = setTimeout(() => { postListeners(); }, LISTEN_DEBOUNCE);
  // Someone left, came back, or (un)deafened.
  checkListening();
}

// --- Nobody listening ------------------------------------------------------

function listeningNow() {
  const ch = channel();
  return ch?.members ? listeningCount(ch.members) : 0;
}

function checkListening() {
  if (!s.conn) return;
  if (!s.listen) {
    s.listen = new ListenWatch(() => {
      if (!s.conn) return;
      // One log line; nothing is posted in any text channel.
      log.info('DJ left: nobody listening');
      s.repeat = 'off';
      leave();
    });
    s.listen.count = listeningNow;
  }
  s.listen.update(listeningNow());
}

const valid = (i) => i && Number.isInteger(i.id) && typeof i.title === 'string'
  && (i.kind === 'track' || (i.kind === 'station' && typeof i.url === 'string' && /^https?:\/\/\S+$/.test(i.url) && i.url.length <= 500));

// --- Site actions -------------------------------------------------------

/**
 * Every 2 s while in voice: tell Drupal where the playing track is, and carry
 * out what members pressed on the site's player. Drupal decided each action
 * with the same rules as /dj; this only plays.
 */
async function control() {
  if (!s.conn || !s.drupal || s.controlBusy) return;
  s.controlBusy = true;
  try {
    const res = s.player?.state?.resource;
    const res2 = await s.drupal.djControl({
      channel_id: s.channelId,
      channel_name: channel()?.name ?? '',
      request_id: s.current?.request_id ?? 0,
      position: res ? res.playbackDuration / 1000 : 0,
      paused: s.player?.state?.status === AudioPlayerStatus.Paused,
      volume: s.volume,
      rev: s.rev ?? '',
    });
    if (res2?.rev) s.rev = res2.rev;
    if (res2?.view) setView(res2.view);
    for (const c of Array.isArray(res2?.commands) ? res2.commands.slice(0, 20) : []) runControl(c);
  } catch {
    /* site unreachable: try again in 2 s */
  } finally {
    s.controlBusy = false;
  }
}

function runControl(c) {
  switch (c?.action) {
    case 'pause':
      if (s.current) { s.player.pause(true); scheduleBoard(); }
      break;
    case 'resume':
      if (s.current) { s.player.unpause(); scheduleBoard(); }
      break;
    case 'volume': {
      const v = Math.max(1, Math.min(100, Math.round(Number(c.volume) || 40)));
      s.volume = v;
      s.player?.state?.resource?.volume?.setVolume(v / 100);
      break;
    }
    case 'skip':
      if (Number.isInteger(c.request_id) && s.current?.request_id === c.request_id) {
        log.info(`DJ: ${ref(s.current)} (request ${c.request_id}) ${c.result === 'played' ? 'ended for a request' : 'skipped'} from the site.`);
        stopCurrent(c.result === 'played' ? 'played' : 'skipped');
      }
      break;
    case 'start':
      if (s.conn && !s.current) advance(0, 'played');
      break;
    case 'leave':
      log.info('DJ: asked to leave from the site.');
      leave();
      break;
    case 'board':
      scheduleBoard();
      break;
    default:
      break;
  }
}

// --- Connection ---------------------------------------------------------------

async function connect(channelId) {
  const guild = s.client.guilds.cache.get(s.guildId);
  if (!guild) throw new Error('not in the server');
  const conn = joinVoiceChannel({
    channelId, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: true, selfMute: false,
  });
  if (s.conn === conn) {
    // Moving: the same connection rejoins elsewhere.
    s.channelId = channelId;
    await entersState(conn, VoiceConnectionStatus.Ready, READY_MS);
    return;
  }
  s.conn = conn;
  s.channelId = channelId;
  s.volume = s.settings.default_volume;
  try {
    await entersState(conn, VoiceConnectionStatus.Ready, READY_MS);
  } catch {
    conn.destroy();
    throw Object.assign(new Error('voice connect timed out'), { dj: 'I could not connect to that voice channel. Scribbles may be missing the Connect or Speak permission there.' });
  }
  if (!s.player) {
    s.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    s.player.on(AudioPlayerStatus.Idle, () => { finished(); });
    // Player status changes, so a stop can be explained from the log.
    s.player.on('stateChange', (o, n) => { if (o.status !== n.status) log.info(`DJ: player ${o.status} -> ${n.status}.`); });
    s.player.on('error', (e) => {
      if (s.current) s.current.failed = true;
      log.warn(`DJ: ${s.current ? ref(s.current) : 'audio'} failed (${e?.name ?? 'error'}).`);
    });
  }
  conn.subscribe(s.player);
  log.info(`DJ: joined voice channel ${channelId} (deafened).`);
  conn.on('stateChange', (o, n) => { if (o.status !== n.status) log.info(`DJ: voice ${o.status} -> ${n.status}.`); });
  conn.on(VoiceConnectionStatus.Disconnected, async (_old, now) => {
    try {
      if (now.reason === VoiceConnectionDisconnectReason.WebSocketClose && now.closeCode === 4014) {
        // Kicked or moved: if it does not come back by itself, stay out.
        await entersState(conn, VoiceConnectionStatus.Connecting, 5_000);
      } else if (conn.rejoinAttempts < 5) {
        log.warn(`DJ: voice connection dropped; reconnecting (try ${conn.rejoinAttempts + 1}).`);
        await new Promise((r) => setTimeout(r, (conn.rejoinAttempts + 1) * 5_000));
        if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.rejoin();
      } else {
        conn.destroy();
      }
    } catch {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
    }
  });
  conn.on(VoiceConnectionStatus.Ready, () => {
    const id = conn.joinConfig.channelId;
    if (id && id !== s.channelId) s.channelId = id; // moved by someone
  });
  conn.on(VoiceConnectionStatus.Destroyed, () => {
    if (s.conn !== conn) return;
    s.conn = null;
    s.channelId = '';
    if (s.current) stopCurrent('left');
    clearInterval(s.watch);
    s.watch = null;
    clearInterval(s.control);
    s.control = null;
    clearTimeout(s.listenTimer);
    s.listen?.cancel();
    s.cache = null;
    log.info('DJ: left the voice channel.');
    closeBoard();
    postListeners();
  });
  s.aloneSince = 0;
  s.idleSince = Date.now();
  s.ticks = 0;
  clearInterval(s.watch);
  s.watch = setInterval(() => { watch().catch(() => {}); }, WATCH_MS);
  clearInterval(s.control);
  s.control = setInterval(() => { control().catch(() => {}); }, CONTROL_MS);
  postListeners();
}

export function leave() {
  if (s.conn && s.conn.state.status !== VoiceConnectionStatus.Destroyed) s.conn.destroy();
}

async function notice(text) {
  if (!s.text) return;
  await s.text.send({ content: defuse(text).slice(0, 300), allowedMentions: { parse: [] } })
    .catch((e) => log.warn(`DJ notice not posted: ${e?.code ?? e?.name ?? 'error'}`));
}

// Alone, idle, kill switches, logging: checked every 15 s (Drupal every minute).
async function watch() {
  if (!s.conn) return;
  const now = Date.now();
  const limit = s.settings.idle_minutes * 60_000;
  // The "nobody listening" rule (60 s, deafened people do not
  // count) replaces the old "alone for idle_minutes" rule and its notice.
  checkListening();
  const ch = channel();
  const playing = s.player?.state?.status === AudioPlayerStatus.Playing || s.player?.state?.status === AudioPlayerStatus.Buffering;
  s.idleSince = playing ? 0 : (s.idleSince || now);
  if (s.idleSince && now - s.idleSince >= limit) {
    await notice(`Leaving: nothing has played for ${s.settings.idle_minutes} minutes.`);
    return leave();
  }
  // Who is listening (votes count only for them), and the time left.
  await postListeners();
  if (s.ticks % 2 === 0) scheduleBoard();
  if (++s.ticks % CHECK_EVERY !== 0) return;
  let res;
  try {
    res = await s.drupal.djCheck({ channel_id: s.channelId, parent_id: ch?.parentId ?? '' });
  } catch {
    return; // site unreachable: keep going, check again next minute
  }
  if (res?.settings) s.settings = { ...s.settings, ...res.settings };
  if (res && res.ok === false) {
    log.info(`DJ: site said stop (${res.reason ? 'reason given' : 'no reason'}).`);
    await notice(res.reason || 'The site switched the DJ off. Leaving.');
    leave();
  }
}

// --- Playback -------------------------------------------------------------------

// Ends the current item: result 'skipped' (skip, stop), 'played' (radio
// changed), 'left' (the DJ left).
function stopCurrent(result = 'skipped') {
  if (s.current) s.current.end = result;
  try { s.abort?.abort(); } catch { /* already done */ }
  try { s.ff?.kill('SIGKILL'); } catch { /* already gone */ }
  s.abort = null;
  s.ff = null;
  if (s.player && s.player.state.status !== AudioPlayerStatus.Idle) s.player.stop(true);
  else if (s.current) finished();
}

// The current item ended (finished, skipped, failed): report it to Drupal,
// which says what plays next.
function finished() {
  const item = s.current;
  if (!item) return;
  s.current = null;
  // Never leave a decoder or download behind (they used to hang).
  try { item.abort?.abort(); } catch { /* done */ }
  try { if (item.ff && item.ff.exitCode === null && item.ff.signalCode === null) item.ff.kill('SIGKILL'); } catch { /* gone */ }
  const ms = item.resource?.playbackDuration ?? 0;
  const bad = !item.end && (item.failed || (item.exitCode != null && item.exitCode !== 0 && ms < 2_000));
  const result = item.end ?? (bad ? 'failed' : 'played');
  log.info(`DJ: ${ref(item)} (request ${item.request_id}): ${result === 'failed' ? 'could not play' : result} (${Math.round(ms / 1000)} s of audio${item.length ? ` of ${item.length} s` : ''}).`);
  if (bad) notice(`Skipped ${name(item)}: it could not be played.`);
  s.ff = null;
  s.abort = null;
  s.idleSince = s.idleSince || Date.now();
  advance(item.request_id, result);
}

// Asks Drupal what plays next (one call at a time, in order).
function advance(finishedId, result) {
  s.chain = s.chain.then(async () => {
    if (result !== 'left' && (!s.conn || s.current)) {
      if (finishedId && s.drupal) await s.drupal.djNext({ finished: finishedId, result }).then((r) => r?.view && setView(r.view)).catch(() => {});
      return;
    }
    let res;
    try {
      res = await s.drupal.djNext({ finished: finishedId || 0, result });
    } catch (e) {
      log.warn(`DJ: could not ask the site what plays next (${e?.name ?? 'error'}).`);
      return;
    }
    if (res?.view) setView(res.view);
    if (!res?.item || !s.conn || s.current) {
      scheduleBoard();
      return;
    }
    await play(res.item);
  }).catch((e) => log.warn(`DJ: next item failed (${e?.name ?? 'error'}).`));
}

async function play(item) {
  if (!valid(item) || !Number.isInteger(item.request_id)) {
    log.warn('DJ: the site sent an item Scribbles cannot play.');
    return;
  }
  try {
    item.resource = await resource(item);
  } catch (e) {
    log.info(`DJ: ${ref(item)} (request ${item.request_id}): could not play (${e?.code ?? 'fetch failed'}).`);
    await notice(`Skipped ${name(item)}: it could not be played.`);
    advance(item.request_id, 'failed');
    return;
  }
  item.resource.volume?.setVolume(s.volume / 100);
  s.current = item;
  s.idleSince = 0;
  s.player.play(item.resource);
  log.info(`DJ: ${ref(item)} (request ${item.request_id}) playing.`);
  scheduleBoard();
}

async function resource(item) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  let body = null;
  const abort = new AbortController();
  if (item.kind === 'track') {
    if (s.cache?.id === item.id) {
      // The same track again (repeat one, or a short loop): play the
      // bytes already here, no new download.
      body = s.cache.body;
    } else {
      const res = await s.drupal.trackStream(item.id, abort.signal);
      if (!res.ok) throw Object.assign(new Error('track not served'), { code: `HTTP ${res.status}` });
      // Read the WHOLE file before playing. Reading at playback
      // pace held the web request open; when the player paused (or buffers
      // filled) Apache's 60 s write timeout cut the download mid-track.
      body = await readAll(res, item, abort.signal);
      s.cache = { id: item.id, body };
    }
    args.push('-i', 'pipe:0');
  } else {
    // Stored station URL only; ffmpeg may use no other protocol.
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
      '-rw_timeout', '15000000', '-protocol_whitelist', 'http,https,tcp,tls,crypto', '-i', item.url);
  }
  args.push('-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');
  const ff = spawn(FFMPEG, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const started = Date.now();
  let stderr = '';
  if (item.kind === 'track') {
    // Tracks read from pipe:0, so ffmpeg's messages hold no address: keep a
    // little for the log. Station messages can hold the stream URL: dropped.
    ff.stderr.on('data', (d) => { if (stderr.length < 300) stderr += d; });
  } else {
    ff.stderr.resume();
  }
  ff.on('error', () => { item.failed = true; });
  ff.on('exit', (code, signal) => {
    item.exitCode = code;
    if (code !== 0 && signal !== 'SIGKILL') {
      log.info(`DJ: ${ref(item)} decoder ended (exit ${code ?? signal}) after ${Math.round((Date.now() - started) / 1000)} s${stderr ? `: ${stderr.replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''}.`);
    }
  });
  ff.stdin.on('error', () => { /* ffmpeg closed early */ });
  if (body) {
    ff.stdin.end(body);
  } else {
    ff.stdin.end();
  }
  s.ff = ff;
  s.abort = abort;
  item.ff = ff;
  item.abort = abort;
  return createAudioResource(ff.stdout, { inputType: StreamType.Raw, inlineVolume: true, metadata: { id: item.id } });
}

const MAX_TRACK_BYTES = 200 * 1024 * 1024;
async function readAll(res, item, signal) {
  const chunks = [];
  let bytes = 0;
  const started = Date.now();
  try {
    for await (const c of res.body) {
      bytes += c.length;
      if (bytes > MAX_TRACK_BYTES) throw Object.assign(new Error('track too large'), { name: 'SizeError' });
      if (Date.now() - started > 120_000) throw Object.assign(new Error('download too slow'), { name: 'TimeoutError' });
      chunks.push(c);
    }
  } catch (e) {
    if (!signal.aborted) log.info(`DJ: ${ref(item)} download stopped (${e?.name ?? 'error'}) after ${Math.round(bytes / 1024)} KB.`);
    throw e;
  }
  return Buffer.concat(chunks);
}

export function shutdownDj() {
  leave();
}
