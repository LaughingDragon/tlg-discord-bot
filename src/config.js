// Configuration. Secrets and addresses come from environment variables or a
// .env file (KEY=value lines, never committed); the names of the Discord
// server's roles and channels come from a JSON config file (never committed;
// see config.example.json). The secret values are never logged: see log.js,
// which also blanks them out of any message as a safety net.
import fs from 'node:fs';
import path from 'node:path';

export const ENV_FILE = path.resolve(process.env.BOT_ENV_FILE || '.env');

function parseEnvFile() {
  const values = {};
  if (!fs.existsSync(ENV_FILE)) return values;
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const i = line.indexOf('=');
    if (i > 0) values[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return values;
}

// The environment wins over the .env file.
export function readEnv() {
  const values = parseEnvFile();
  for (const key of ENV_KEYS) {
    if (process.env[key]) values[key] = process.env[key];
  }
  return values;
}

export const ENV_KEYS = ['DISCORD_BOT_TOKEN', 'DISCORD_APP_ID', 'DISCORD_GUILD_ID', 'API_SECRET', 'API_URL', 'BOT_CONFIG', 'DATA_DIR'];
export const REQUIRED_ENV = ['DISCORD_BOT_TOKEN', 'API_SECRET', 'API_URL'];

const env = readEnv();
export const CONFIG_FILE = path.resolve(env.BOT_CONFIG || 'config.json');
// Where the bot keeps its own small state files (post ledger, link records,
// command hashes). Created at start.
export const DATA_DIR = path.resolve(env.DATA_DIR || 'data');
export const dataFile = (name) => path.join(DATA_DIR, name);
// The companion web API's base address (https only).
export const SITE_URL = String(env.API_URL ?? '').replace(/\/+$/, '');

// Sets one key in the .env file, keeping every other line, mode 600.
export function writeEnvValue(key, value) {
  const lines = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').split('\n') : [''];
  let found = false;
  const out = lines.map((line) => {
    if (line.startsWith(key + '=')) { found = true; return `${key}=${value}`; }
    return line;
  });
  if (!found) out.splice(out.length - (out.at(-1) === '' ? 1 : 0), 0, `${key}=${value}`);
  const tmp = path.join(path.dirname(ENV_FILE), `.env.${process.pid}`);
  fs.writeFileSync(tmp, out.join('\n'), { mode: 0o600 });
  fs.renameSync(tmp, ENV_FILE);
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return null;
  }
}

const raw = readConfig();
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// The server's names, from the config file. Empty strings when missing;
// missingConfiguration() reports them before the bot connects.
export const SETTINGS = {
  communityName: str(raw?.community_name),
  roles: {
    member: str(raw?.roles?.member),
    gameMaster: str(raw?.roles?.game_master),
    moderators: str(raw?.roles?.moderators),
    diceBot: str(raw?.roles?.dice_bot),
    bot: str(raw?.roles?.bot),
  },
  channels: {
    announcements: str(raw?.channels?.announcements),
    lfg: str(raw?.channels?.lfg),
    staff: str(raw?.channels?.staff),
    welcome: str(raw?.channels?.welcome),
  },
  gameTable: {
    channels: Array.isArray(raw?.game_table?.channels)
      ? raw.game_table.channels.filter((c) => str(c?.name)).map((c) => ({ name: str(c.name), type: c.type === 'voice' ? 'voice' : 'text' }))
      : [],
    icChannel: str(raw?.game_table?.ic_channel),
    diceChannel: str(raw?.game_table?.dice_channel),
    diceRulesets: Array.isArray(raw?.game_table?.dice_rulesets) ? raw.game_table.dice_rulesets.map(String) : [],
  },
  retroVoiceChannel: str(raw?.retro_voice_channel),
};

// The names of everything that must be set before the bot may start.
export function missingConfiguration() {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (env.API_URL && !/^https:\/\//.test(env.API_URL)) missing.push('API_URL (must start with https://)');
  if (!raw) return [...missing, `the config file ${path.basename(CONFIG_FILE)} (copy config.example.json)`];
  const need = {
    community_name: SETTINGS.communityName,
    'roles.member': SETTINGS.roles.member,
    'roles.game_master': SETTINGS.roles.gameMaster,
    'roles.moderators': SETTINGS.roles.moderators,
    'roles.dice_bot': SETTINGS.roles.diceBot,
    'roles.bot': SETTINGS.roles.bot,
    'channels.announcements': SETTINGS.channels.announcements,
    'channels.lfg': SETTINGS.channels.lfg,
    'channels.staff': SETTINGS.channels.staff,
    'channels.welcome': SETTINGS.channels.welcome,
    'game_table.ic_channel': SETTINGS.gameTable.icChannel,
    'game_table.dice_channel': SETTINGS.gameTable.diceChannel,
    retro_voice_channel: SETTINGS.retroVoiceChannel,
  };
  for (const [k, v] of Object.entries(need)) if (!v) missing.push(k);
  if (!SETTINGS.gameTable.channels.length) missing.push('game_table.channels');
  return missing;
}
