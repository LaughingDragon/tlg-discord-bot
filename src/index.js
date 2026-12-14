// Scribbles: a Discord bot that carries out jobs for a companion web API.
//
// Drupal is the source of truth: every 30 seconds the bot sends Drupal a
// heartbeat and asks for pending jobs, runs them, and posts each result back.
// It never opens a port. It sends no reactions, and DMs only for the Task
// Board (dm.js: one message per 'dm' job, written by Drupal). Apart from replies to
// slash commands (/link; member commands, answered by Drupal), it posts only in the announcements, lfg
// and staff channels, and edits or deletes only its own posts (posts.js);
// Retro games add one approved forum post per retro game, never edited (retro.js).
// Intents: Guilds, GuildMembers, and for the game log GuildMessages
// and the privileged MessageContent; GuildVoiceStates for the DJ (which joins voice deafened and never receives audio). Discord's message cache is off: messages
// are looked at once by gamelog.js and dropped unless a game logs them.
import { createRequire } from 'node:module';
import { Client, Events, GatewayIntentBits, Options, Partials } from 'discord.js';
import fs from 'node:fs';
import { DATA_DIR, dataFile, missingConfiguration, readEnv, writeEnvValue } from './config.js';
import { Drupal } from './drupal.js';
import { addSecret, log } from './log.js';
import { audit } from './audit.js';
import { handleLink, recordLinked, registerLinkCommand } from './link.js';
import { handleInteraction, isOurs, registerCommands } from './commands.js';
import { setDiceBot } from './dicebot.js';
import { ROLE_SPECS, ensureRoles, reconcile, roleCounts, syncGameRole, syncMember } from './roles.js';
import { apply, plan } from './plan.js';
import { editPost, post, retract } from './posts.js';
import { sendDm } from './dm.js';
import { initDj, onVoiceState, shutdownDj } from './dj.js';
import { onChatMessage, startChat, welcomeMember } from './chat.js';
import { noteActivity, snapshot as presenceSnapshot } from './presence.js';
import { startBoard } from './board.js';
import { PlainError, probeTrack } from './probe.js';
import { onMessageCreate, onMessageDelete, onMessageDeleteBulk, onMessageUpdate, startGameLog } from './gamelog.js';

const VERSION = createRequire(import.meta.url)('../package.json').version;
const POLL_MS = 30_000;
// Exit code that tells systemd not to restart (wrong number of servers, bad token).
const STOP = 78;

const env = readEnv();
const missing = missingConfiguration();
if (missing.length) {
  log.error(`Missing configuration: ${missing.join(', ')}. Copy .env.example to .env and config.example.json to config.json, fill them in, and start again. Stopping.`);
  process.exit(STOP);
}
for (const key of ['DISCORD_BOT_TOKEN', 'API_SECRET']) addSecret(env[key]);
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const drupal = new Drupal(env.API_SECRET);

// Ask for the Presence intent only when the Developer Portal has it on
// (application flags GATEWAY_PRESENCE or GATEWAY_PRESENCE_LIMITED). If
// Discord still refuses it at login, a marker file is left and Scribbles
// restarts once in "fallback" (voice plus recent activity): no crash loop.
const NO_PRESENCE_FILE = dataFile('no-presence');
let presenceMode = 'fallback';
if (!fs.existsSync(NO_PRESENCE_FILE)) {
  try {
    const r = await fetch('https://discord.com/api/v10/applications/@me', { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, signal: AbortSignal.timeout(10_000) });
    const app = r.ok ? await r.json() : {};
    if ((Number(app.flags) & ((1 << 12) | (1 << 13))) !== 0) presenceMode = 'presence';
  } catch {
    // Discord unreachable: the login below fails or works on its own.
  }
}
log.info(`Who's online mode: ${presenceMode === 'presence' ? 'presence (Discord status)' : 'fallback (voice plus recent activity)'}.`);
let hiddenIds = new Set();

const client = new Client({
  // GuildVoiceStates (not privileged) for the DJ: who is in which voice channel.
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates,
    ...(presenceMode === 'presence' ? [GatewayIntentBits.GuildPresences] : [])],
  // Edits and deletes of messages Scribbles never kept still arrive (as partials).
  partials: [Partials.Message],
  makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
});
const started = Date.now();
let guildId = env.DISCORD_GUILD_ID || '';
let busy = false;
// The default volume shown in the /dj volume text, as last
// registered (kept on disk so a restart does not re-register for nothing).
const VOLUME_FILE = dataFile('dj-default-volume');
let commandsVolume = (() => {
  try {
    const v = parseInt(fs.readFileSync(VOLUME_FILE, 'utf8'), 10);
    return v >= 1 && v <= 100 ? v : 40;
  } catch { return 40; }
})();
let drupalDown = false;

const handlers = {
  audit: async () => audit(client, guildId, VERSION),
  linked: async (payload) => recordLinked(payload),
  'sync-member': async (payload) => syncMember(guild(), payload),
  // The one welcome line when a member links Discord (the site decides).
  'chat-welcome': async (payload) => welcomeMember(guild(), payload.discord_id),
  'sync-game-role': async (payload) => syncGameRole(guild(), payload),
  reconcile: async (payload) => reconcile(guild(), payload),
  plan: async (payload) => plan(guild(), payload.target ?? {}, payload.gate_record ?? null, payload.games ?? [], payload.video_games ?? {}, payload.retro ?? {}),
  post: async (payload) => post(guild(), payload, { isEnabled: () => drupal.enabled() }),
  'edit-post': async (payload) => editPost(guild(), payload, { isEnabled: () => drupal.enabled() }),
  retract: async (payload) => retract(guild(), payload, { isEnabled: () => drupal.enabled() }),
  // Dice bot on or off in one channel of a game's own category.
  'set-dice-bot': async (payload) => setDiceBot(guild(), payload, { isEnabled: () => drupal.enabled() }),
  // One Task Board message to one member.
  dm: async (payload) => sendDm(client, payload, { isEnabled: () => drupal.enabled() }),
  // Length and tags of one music track (no Discord action).
  'music-probe': async (payload) => probeTrack(drupal, payload),
  apply: async (payload) => apply(guild(), payload, {
    isEnabled: () => drupal.enabled(),
    takeAudit: () => audit(client, guildId, VERSION),
  }),
};

function guild() {
  const g = client.guilds.cache.get(guildId);
  if (!g) throw new Error('Scribbles is not in the server any more.');
  return g;
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const guild = client.guilds.cache.get(guildId);
    const hb = await drupal.heartbeat({
      username: client.user.username,
      guild_id: guildId,
      guild_name: guild?.name ?? '',
      uptime: Math.round((Date.now() - started) / 1000),
      version: VERSION,
      role_counts: guild ? roleCounts(guild) : {},
      // Who is on Discord (status and voice room only), and how.
      presence_mode: presenceMode,
      presence: guild ? presenceSnapshot(guild, presenceMode, hiddenIds) : [],
      // How many people (not bots) are in any voice channel, so a
      // restart can wait until nobody is in voice. A count only, no names.
      voice_members: guild ? guild.voiceStates.cache.filter((v) => v.channelId && !v.member?.user?.bot).size : 0,
    });
    // The site says whom to leave out of the snapshot (/who hide, and
    // members who unticked "Show me in Who's online").
    if (Array.isArray(hb?.hidden)) hiddenIds = new Set(hb.hidden.map(String));
    // The site's DJ default volume changed: re-register so /dj volume
    // shows it.
    const vol = hb?.dj_default_volume;
    if (guild && Number.isInteger(vol) && vol >= 1 && vol <= 100 && vol !== commandsVolume) {
      try {
        await registerCommands(guild, vol);
        commandsVolume = vol;
        fs.writeFileSync(VOLUME_FILE, `${vol}\n`, { mode: 0o600 });
        log.info(`/dj volume text now shows default ${vol}.`);
      } catch (e) {
        log.warn(`Could not update the /dj volume text: ${e.message}`);
      }
    }
    const { jobs = [] } = await drupal.jobs();
    if (drupalDown) {
      log.info('Drupal is reachable again.');
      drupalDown = false;
    }
    for (const job of jobs) {
      await runJob(job);
    }
  } catch (e) {
    if (!drupalDown) log.warn(`Talking to Drupal failed: ${e.message}`);
    drupalDown = true;
  } finally {
    busy = false;
  }
}

async function runJob(job) {
  log.info(`Job ${job.id} (${job.type}) started.`);
  let body;
  try {
    const handler = handlers[job.type];
    if (!handler) throw new Error(`Scribbles does not know the job type "${job.type}".`);
    body = { status: 'done', result: await handler(job.payload ?? {}) };
    log.info(`Job ${job.id} (${job.type}) done.`);
  } catch (e) {
    const reason = plain(e);
    body = { status: 'failed', reason };
    log.warn(`Job ${job.id} (${job.type}) failed: ${reason}`);
  }
  try {
    await drupal.result(job.id, body);
  } catch (e) {
    log.warn(`Could not report job ${job.id} to Drupal: ${e.message}`);
  }
}

// A plain-language reason for a failed job.
function plain(e) {
  if (e instanceof PlainError) return e.message;
  if (e?.code === 50013) return 'Discord refused: Scribbles is missing a permission for this.';
  if (e?.code === 50001) return 'Discord refused: Scribbles cannot see something it needs (missing access).';
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return 'Discord did not answer in time.';
  return `Unexpected error: ${e?.message ?? e}`;
}

client.once(Events.ClientReady, async (c) => {
  log.info(`Logged in to Discord as ${c.user.username} (Scribbles ${VERSION}).`);
  const guilds = [...c.guilds.cache.values()];
  if (guilds.length !== 1) {
    log.error(`Scribbles is in ${guilds.length} servers (${guilds.map((g) => g.name).join(', ') || 'none'}); it must be in exactly one. Stopping.`);
    await c.destroy();
    process.exit(STOP);
  }
  if (guildId !== guilds[0].id) {
    writeEnvValue('DISCORD_GUILD_ID', guilds[0].id);
    log.info(`Server found: ${guilds[0].name}. DISCORD_GUILD_ID written to the .env file.`);
    guildId = guilds[0].id;
  }
  try {
    await guilds[0].members.fetch();
    await ensureRoles(guilds[0]);
  } catch (e) {
    log.error(`Could not set up the Member and Game Master roles: ${e.message}`);
  }
  try {
    await registerLinkCommand(guilds[0]);
  } catch (e) {
    log.error(e?.code === 50001
      ? 'Could not register /link: Missing Access. Re-invite Scribbles with the applications.commands scope.'
      : `Could not register /link: ${e.message}`);
  }
  try {
    await registerCommands(guilds[0], commandsVolume);
  } catch (e) {
    log.error(`Could not register the member commands: ${e.message}`);
  }
  await tick();
  setInterval(tick, POLL_MS);
  startGameLog(client, drupal, guildId);
  initDj(client, drupal, guildId, ROLE_SPECS.member.name);
  startChat(client, drupal);
  // Fill the member list once (with presences in presence mode), and
  // start the Who's here board.
  try { await c.guilds.cache.get(guildId)?.members.fetch({ withPresences: presenceMode === 'presence' }); } catch (e) { log.warn(`Member list not fetched (${e?.code ?? e?.name ?? 'error'}).`); }
  startBoard(client, drupal, guildId);
});
// Who sent a message in the last 15 minutes (time only).
client.on(Events.MessageCreate, (m) => { if (presenceMode !== 'presence') noteActivity(m); });

// The game log. Each handler drops what no game logs, in memory.
// Who is in the DJ's voice channel (votes count only for them).
client.on(Events.VoiceStateUpdate, (o, n) => { try { onVoiceState(o, n); } catch (e) { log.warn(`DJ: voice update skipped (${e?.name ?? 'error'}).`); } });
client.on(Events.MessageCreate, (m) => { try { onMessageCreate(m); } catch (e) { log.warn(`Game log: message skipped (${e?.name ?? 'error'}).`); } });
client.on(Events.MessageUpdate, (o, m) => { try { onMessageUpdate(o, m); } catch (e) { log.warn(`Game log: edit skipped (${e?.name ?? 'error'}).`); } });
client.on(Events.MessageDelete, (m) => { try { onMessageDelete(m); } catch (e) { log.warn(`Game log: delete skipped (${e?.name ?? 'error'}).`); } });
// Chat (only @mentions of Scribbles and replies to it; text never kept).
client.on(Events.MessageCreate, (m) => { onChatMessage(m).catch((e) => log.warn(`Chat: message skipped (${e?.name ?? 'error'}).`)); });
// A member who joins the server already linked gets the one welcome.
client.on(Events.GuildMemberAdd, (member) => {
  if (member.guild.id !== guildId || member.user.bot) return;
  welcomeMember(member.guild, member.id).catch((e) => log.warn(`Chat: welcome skipped (${e?.name ?? 'error'}).`));
});
client.on(Events.MessageBulkDelete, (ms) => { try { onMessageDeleteBulk(ms); } catch (e) { log.warn(`Game log: bulk delete skipped (${e?.name ?? 'error'}).`); } });

// Slash commands. Replies are ephemeral (only the member sees them).
client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.guildId !== guildId) return;
  if (isOurs(interaction)) {
    try {
      await handleInteraction(interaction, drupal);
    } catch (e) {
      log.warn(`Interaction failed: ${e.message}`);
      try {
        if (interaction.isAutocomplete()) return;
        const msg = { content: 'Sorry, something went wrong. Please try again in a minute.', flags: 64, allowedMentions: { parse: [] } };
        if (interaction.deferred || interaction.replied) await interaction.followUp(msg);
        else await interaction.reply(msg);
      } catch { /* interaction expired */ }
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.commandName === 'link') await handleLink(interaction, drupal);
  } catch (e) {
    log.warn(`/${interaction.commandName} failed: ${e.message}`);
    try {
      const reply = { content: 'Sorry, something went wrong. Please try again in a minute.', flags: 64 };
      if (interaction.deferred || interaction.replied) await interaction.editReply(reply.content);
      else await interaction.reply(reply);
    } catch { /* interaction expired */ }
  }
});

// discord.js queues requests around rate limits and reconnects by itself;
// these only report what happens.
client.rest.on('rateLimited', (info) => log.warn(`Rate limited by Discord on ${info.route}; waiting ${info.timeToReset} ms.`));
client.on(Events.ShardDisconnect, (_e, id) => log.warn(`Disconnected from Discord (shard ${id}); reconnecting.`));
client.on(Events.ShardResume, (id) => log.info(`Reconnected to Discord (shard ${id}).`));
client.on(Events.Error, (e) => log.error(`Discord client error: ${e.message}`));
process.on('unhandledRejection', (e) => log.error(`Unhandled: ${e?.message ?? e}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log.info(`Stopping (${sig}).`);
    try { shutdownDj(); } catch { /* not connected */ }
    await client.destroy();
    process.exit(0);
  });
}

client.login(env.DISCORD_BOT_TOKEN).catch((e) => {
  if (/disallowed intents/i.test(e.message) && presenceMode === 'presence') {
    // The Presence intent is not allowed after all. Note it and come
    // back in fallback mode (systemd restarts on this exit code).
    try { fs.writeFileSync(NO_PRESENCE_FILE, `Presence intent refused ${new Date().toISOString()}\n`, { mode: 0o600 }); } catch { /* keep going */ }
    log.warn('Discord refused the Presence intent: restarting in fallback mode (voice plus recent activity).');
    process.exit(1);
  }
  const msg = /disallowed intents/i.test(e.message)
    ? 'Discord refused a privileged intent (DisallowedIntents): turn on "Server Members Intent" and "Message Content Intent" for the bot in the Discord Developer Portal (Bot tab).'
    : /token/i.test(e.message) ? 'Discord rejected the bot token.' : `Login failed: ${e.message}`;
  log.error(`${msg} Stopping.`);
  process.exit(STOP);
});
