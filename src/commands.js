// Member commands. Drupal answers; Scribbles only forwards and renders.
//
// Each command, button press or autocomplete is POSTed to
// /api/scribbles/interact (same bearer secret, https only) and Drupal returns
// a small response spec. Scribbles renders ONLY that whitelist (text, one card,
// link buttons, signed buttons), always with allowed_mentions none and
// @everyone/@here defused. No new port. /log adds one public notice
// (spec.notice, posted by /log start only).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataFile } from './config.js';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, MessageFlags, SlashCommandBuilder,
} from 'discord.js';
import { log } from './log.js';
import { rollPf, rollSpec, rollSr } from './roll.js';
import { diceContext } from './dicebot.js';
import { postIc } from './ic.js';
import { refreshRules } from './gamelog.js';
import { djContext, runDj } from './dj.js';

const BUSY_MS = 8000;          // longer than this: "Scribbles is busy"
const AUTOCOMPLETE_MS = 1500;  // Discord allows 3 s; no answer means no choices
const BUSY = 'Scribbles is busy, try again';
const HASH_FILE = dataFile('commands.sha256');

const ac = (o, name, description, required = false) => o.setName(name).setDescription(description).setRequired(required).setAutocomplete(true);

// The /dj volume text shows the site's real default volume.
export const buildCommands = (defaultVolume = 40) => [
  new SlashCommandBuilder().setName('games').setDescription('Games looking for players, with seats left')
    .addStringOption((o) => ac(o, 'ruleset', 'Only games of this ruleset'))
    .addBooleanOption((o) => o.setName('public').setDescription('Show the answer to the channel (default: only you)')),
  new SlashCommandBuilder().setName('game').setDescription('One game: ruleset, GM, seats, schedule, next session')
    .addStringOption((o) => ac(o, 'name', 'The game', true)),
  new SlashCommandBuilder().setName('mygames').setDescription('Games you are seated in or run'),
  new SlashCommandBuilder().setName('next').setDescription('Your next session'),
  new SlashCommandBuilder().setName('character').setDescription('One of your characters (or one the site lets you see)')
    .addStringOption((o) => ac(o, 'name', 'The character')),
  new SlashCommandBuilder().setName('help').setDescription('A help guide from the site')
    .addStringOption((o) => ac(o, 'topic', 'The guide')),
  new SlashCommandBuilder().setName('table').setDescription('The Foundry game table')
    .addSubcommand((s) => s.setName('status').setDescription('Is the game table up, and how many players are in it')),
  new SlashCommandBuilder().setName('scribbles').setDescription('About Scribbles')
    .addSubcommand((s) => s.setName('status').setDescription('Bot status (administrators only)')),
  // Member actions.
  new SlashCommandBuilder().setName('apply').setDescription('Apply to a game (the same application as on the site)')
    .addSubcommand((s) => s.setName('new').setDescription('Apply to a game with one of your characters')
      .addStringOption((o) => ac(o, 'game', 'A game looking for players', true))
      .addStringOption((o) => ac(o, 'character', 'Your character for that game', true))
      .addStringOption((o) => o.setName('note').setDescription('A short note to the GM').setMaxLength(300)))
    .addSubcommand((s) => s.setName('withdraw').setDescription('Withdraw a pending application')
      .addStringOption((o) => ac(o, 'application', 'Your pending application', true)))
    .addSubcommand((s) => s.setName('status').setDescription('Your applications and their status')),
  new SlashCommandBuilder().setName('roll').setDescription('Roll dice (public unless secret)')
    .addSubcommand((s) => s.setName('pf').setDescription('Pathfinder 2E: a formula like 1d20+12, optional DC')
      .addStringOption((o) => o.setName('formula').setDescription('For example 1d20+12 or 2d6+1d8-2').setRequired(true).setMaxLength(200))
      .addIntegerOption((o) => o.setName('dc').setDescription('Difficulty class, for the degree of success').setMinValue(-50).setMaxValue(200))
      .addStringOption((o) => o.setName('label').setDescription('What the roll is for').setMaxLength(100))
      .addBooleanOption((o) => o.setName('secret').setDescription('Only you see the result')))
    .addSubcommand((s) => s.setName('sr').setDescription('Shadowrun 6E dice pool (quick roller)')
      .addIntegerOption((o) => o.setName('pool').setDescription('Dice pool, 1 to 40').setRequired(true).setMinValue(1).setMaxValue(40))
      .addIntegerOption((o) => o.setName('edge').setDescription('Push the Limit: add Edge dice, 6s explode (0 to 7)').setMinValue(0).setMaxValue(7))
      .addIntegerOption((o) => o.setName('threshold').setDescription('Hits needed for success').setMinValue(1).setMaxValue(99))
      .addStringOption((o) => o.setName('label').setDescription('What the roll is for').setMaxLength(100))
      .addBooleanOption((o) => o.setName('secret').setDescription('Only you see the result'))),
  new SlashCommandBuilder().setName('dicebot').setDescription('The dice bot at your game table (GMs)')
    .addSubcommand((s) => s.setName('add').setDescription('Let the dice bot work in this channel'))
    .addSubcommand((s) => s.setName('remove').setDescription('Take the dice bot out of this channel'))
    .addSubcommand((s) => s.setName('list').setDescription("This table's channels and which have the dice bot")),
  new SlashCommandBuilder().setName('ic').setDescription('Post in character at your game table')
    .addStringOption((o) => ac(o, 'character', 'Your character seated in this game', true))
    .addStringOption((o) => o.setName('text').setDescription('What your character says or does').setRequired(true).setMaxLength(2000)),
  // The game log at this table.
  new SlashCommandBuilder().setName('log').setDescription("The game log at this table (Scribbles takes notes)")
    .addSubcommand((s) => s.setName('start').setDescription('Open a log session (GM): the session channels are logged too'))
    .addSubcommand((s) => s.setName('pause').setDescription('Pause logging (GM)'))
    .addSubcommand((s) => s.setName('resume').setDescription('Resume logging (GM)'))
    .addSubcommand((s) => s.setName('stop').setDescription('Close the log session (GM)'))
    .addSubcommand((s) => s.setName('status').setDescription('Is this table logged, and have you accepted the notice')),
  // Who is here (private replies). hide and show work for everyone,
  // also without a linked site account.
  new SlashCommandBuilder().setName('who').setDescription("Who's here: on the site, in voice and on Discord")
    .addSubcommand((s) => s.setName('list').setDescription("Who is on the site, in voice and on Discord now"))
    .addSubcommand((s) => s.setName('hide').setDescription("Leave me out of Who's online"))
    .addSubcommand((s) => s.setName('show').setDescription("Show me in Who's online again")),
  // The DJ (music in a voice channel; replies are public).
  new SlashCommandBuilder().setName('dj').setDescription('Music in your voice channel (Scribbles DJ)')
    .addSubcommand((s) => s.setName('join').setDescription('Scribbles joins your voice channel'))
    // A ranked queue. Requests and votes from people in the voice channel.
    .addSubcommand((s) => s.setName('request').setDescription('Request a track (your own playlist tracks are listed first)')
      .addStringOption((o) => ac(o, 'item', 'An approved track', true)))
    .addSubcommand((s) => s.setName('vote').setDescription('Vote for a request in the queue (vote again to take it back)')
      .addStringOption((o) => ac(o, 'number', 'The number in the Up Next list', true)))
    .addSubcommand((s) => s.setName('skip').setDescription('Skip: the requester, GMs and admins at once; others vote'))
    .addSubcommand((s) => s.setName('play').setDescription('A track becomes a request; a playlist or radio station (GMs and admins) plays next')
      .addStringOption((o) => ac(o, 'item', 'Track, playlist or radio station', true)))
    .addSubcommand((s) => s.setName('queue').setDescription('What is coming up'))
    .addSubcommand((s) => s.setName('now').setDescription('What is playing'))
    // Members' playlists (private replies, except play). The rules are
    // in Drupal, shared with the site editor at /music/playlists.
    .addSubcommandGroup((g) => g.setName('playlist').setDescription('Your playlists; set and now choose the background (GMs and admins)')
      .addSubcommand((s) => s.setName('list').setDescription('Your playlists and the shared ones'))
      .addSubcommand((s) => s.setName('show').setDescription('The tracks in a playlist')
        .addStringOption((o) => ac(o, 'name', 'Your playlist or a shared one', true)))
      .addSubcommand((s) => s.setName('create').setDescription('Make a playlist (it starts private)')
        .addStringOption((o) => o.setName('name').setDescription('Up to 40 characters').setRequired(true).setMaxLength(40)))
      .addSubcommand((s) => s.setName('rename').setDescription('Rename one of your playlists')
        .addStringOption((o) => ac(o, 'name', 'Your playlist', true))
        .addStringOption((o) => o.setName('new_name').setDescription('Up to 40 characters').setRequired(true).setMaxLength(40)))
      .addSubcommand((s) => s.setName('add').setDescription('Add a track to one of your playlists')
        .addStringOption((o) => ac(o, 'name', 'Your playlist', true))
        .addStringOption((o) => ac(o, 'track', 'A track (search title, artist or tag)', true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Take a track out of one of your playlists')
        .addStringOption((o) => ac(o, 'name', 'Your playlist', true))
        .addStringOption((o) => ac(o, 'track', 'A track in that playlist', true)))
      .addSubcommand((s) => s.setName('delete').setDescription('Delete one of your playlists (asks first; tracks stay)')
        .addStringOption((o) => ac(o, 'name', 'Your playlist', true)))
      .addSubcommand((s) => s.setName('share').setDescription('Share a playlist with members, or make it private')
        .addStringOption((o) => ac(o, 'name', 'Your playlist', true))
        .addStringOption((o) => o.setName('on').setDescription('Shared or private').setRequired(true)
          .addChoices({ name: 'On: shared with members', value: 'on' }, { name: 'Off: private', value: 'off' })))
      .addSubcommand((s) => s.setName('copy').setDescription('Copy a shared playlist into a private one of your own')
        .addStringOption((o) => ac(o, 'playlist', 'A shared playlist', true)))
      .addSubcommand((s) => s.setName('play').setDescription('Request the next tracks of a playlist (up to your request limit)')
        .addStringOption((o) => ac(o, 'name', 'Your playlist or a shared one (empty: My default)', false))
        .addBooleanOption((o) => o.setName('shuffle').setDescription('Shuffled order')))
      .addSubcommand((s) => s.setName('set').setDescription('Set the background playlist (GMs and admins)')
        .addStringOption((o) => ac(o, 'playlist', 'A shared playlist or one of your own', true)))
      .addSubcommand((s) => s.setName('now').setDescription('Play from this playlist next, and make it the background (GMs and admins)')
        .addStringOption((o) => ac(o, 'playlist', 'A shared playlist or one of your own', true))))
    .addSubcommand((s) => s.setName('mood').setDescription('Background: every approved track with this tag (GMs and admins)')
      .addStringOption((o) => o.setName('tag').setDescription('The mood').setRequired(true)
        .addChoices({ name: 'Combat', value: 'combat' }, { name: 'Ambient', value: 'ambient' }, { name: 'Lofi', value: 'lofi' }, { name: 'Cyberpunk', value: 'cyberpunk' })))
    .addSubcommand((s) => s.setName('pause').setDescription('Pause'))
    .addSubcommand((s) => s.setName('resume').setDescription('Resume'))
    .addSubcommand((s) => s.setName('volume').setDescription(`Volume 1 to 100 (default ${defaultVolume})`)
      .addIntegerOption((o) => o.setName('level').setDescription('1 to 100').setRequired(true).setMinValue(1).setMaxValue(100)))
    // Repeat (the same people as /dj skip; private reply).
    .addSubcommand((s) => s.setName('repeat').setDescription('Repeat: off, all (the queue loops) or one (this track again)')
      .addStringOption((o) => o.setName('mode').setDescription('Repeat mode').setRequired(true)
        .addChoices({ name: 'Off', value: 'off' }, { name: 'All: the queue loops', value: 'all' }, { name: 'One: this track again', value: 'one' })))
    .addSubcommand((s) => s.setName('stop').setDescription('Stop and clear the queue (GMs and admins)'))
    .addSubcommand((s) => s.setName('leave').setDescription('Scribbles leaves the voice channel')),
].map((c) => c.setContexts(0).toJSON());

export const COMMANDS = buildCommands();

/**
 * Creates or edits the guild commands, only when their definitions changed
 * (Discord allows 200 creates a day). /link is registered by link.js.
 */
export async function registerCommands(guild, defaultVolume = 40) {
  const COMMANDS = buildCommands(defaultVolume);
  const hash = crypto.createHash('sha256').update(JSON.stringify(COMMANDS)).digest('hex');
  const existing = await guild.commands.fetch();
  const missing = COMMANDS.filter((c) => !existing.some((e) => e.name === c.name));
  let previous = '';
  try { previous = fs.readFileSync(HASH_FILE, 'utf8').trim(); } catch { /* first run */ }
  if (previous === hash && !missing.length) {
    log.info(`Commands unchanged (${COMMANDS.length}); nothing registered.`);
    return;
  }
  let created = 0;
  let edited = 0;
  for (const def of COMMANDS) {
    const current = existing.find((e) => e.name === def.name);
    if (current) {
      await current.edit(def);
      edited++;
    } else {
      await guild.commands.create(def);
      created++;
    }
  }
  fs.mkdirSync(path.dirname(HASH_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(HASH_FILE, hash + '\n', { mode: 0o600 });
  log.info(`Commands registered in ${guild.name}: ${created} created, ${edited} updated.`);
}

export const isOurs = (interaction) => (interaction.isChatInputCommand() && interaction.commandName !== 'link')
  || (interaction.isAutocomplete() && interaction.commandName !== 'link')
  || (interaction.isButton() && (interaction.customId.startsWith('b1:') || interaction.customId.startsWith('dj1:')));

function request(interaction, kind) {
  const body = {
    kind,
    user_id: interaction.user.id,
    channel_id: interaction.channelId,
    // Where the command ran (Drupal maps a game category to its game).
    channel_parent_id: interaction.channel?.parentId ?? null,
    channel_type: interaction.channel?.type === ChannelType.GuildText ? 'text' : interaction.channel?.type === ChannelType.GuildVoice ? 'voice' : 'other',
    locale: interaction.locale,
  };
  if (kind === 'button') {
    body.custom_id = interaction.customId;
    // The DJ's shared buttons need the presser's voice channel.
    if (interaction.customId.startsWith('dj1:')) body.dj = djContext(interaction);
    return body;
  }
  let data = interaction.options.data;
  // A subcommand group (for example /dj playlist set) holds the subcommand.
  const group = data.find((o) => o.type === 2);
  const sub = group ? (group.options ?? []).find((o) => o.type === 1) : data.find((o) => o.type === 1);
  body.command = [interaction.commandName, group?.name, sub?.name].filter(Boolean).join(' ');
  if (sub) data = sub.options ?? [];
  body.options = Object.fromEntries(data.filter((o) => ['string', 'number', 'boolean'].includes(typeof o.value)).map((o) => [o.name, o.value]));
  if (kind === 'command' && interaction.commandName === 'dicebot') body.dice = diceContext(interaction);
  if (interaction.commandName === 'dj') body.dj = djContext(interaction);
  if (kind === 'autocomplete') body.focused = interaction.options.getFocused(true).name;
  return body;
}

export async function handleInteraction(interaction, drupal) {
  if (interaction.isAutocomplete()) {
    let choices = [];
    try {
      const res = await drupal.interact(request(interaction, 'autocomplete'), AUTOCOMPLETE_MS);
      choices = (Array.isArray(res?.choices) ? res.choices : []).slice(0, 25)
        .filter((c) => typeof c?.name === 'string' && typeof c?.value === 'string')
        .map((c) => ({ name: defuse(c.name).slice(0, 100) || '?', value: c.value.slice(0, 100) }));
    } catch { /* slow or down: no choices */ }
    await interaction.respond(choices).catch(() => {});
    return;
  }

  const button = interaction.isButton();
  const label = button ? 'button' : `/${request(interaction, 'command').command}`;
  // Defer first (Discord wants an answer within 3 s). Private unless the
  // member asked for public.
  // /roll is public unless secret.
  // /dj replies are public.
  // /dj playlist management replies are private (play, set, now stay public).
  const djPrivate = !button && interaction.commandName === 'dj' && interaction.options.getSubcommandGroup(false) === 'playlist'
    && !['play', 'set', 'now'].includes(interaction.options.getSubcommand(false))
    || (!button && interaction.commandName === 'dj' && interaction.options.getSubcommand(false) === 'repeat');
  const wantPublic = !button && ((interaction.commandName === 'dj' && !djPrivate) || (interaction.commandName === 'roll'
    ? interaction.options.getBoolean('secret') !== true
    : interaction.options.getBoolean('public') === true));
  if (button) await interaction.deferUpdate();
  else await interaction.deferReply(wantPublic ? {} : { flags: MessageFlags.Ephemeral });

  let spec;
  try {
    spec = await drupal.interact(request(interaction, button ? 'button' : 'command'), BUSY_MS);
  } catch (e) {
    const slow = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    log.warn(`${label} by ${interaction.user.id}: ${slow ? 'busy (no answer within 8 s)' : 'error'}`);
    await privately(interaction, { content: slow ? BUSY : 'Sorry, I could not reach the site just now. Try again in a minute.' }, button, wantPublic);
    return;
  }
  if (!button && spec?.type === 'roll') {
    // The site cleared it; roll here with crypto.randomInt.
    const o = interaction.options;
    const r = o.getSubcommand() === 'pf'
      ? rollPf(o.getString('formula'), o.getInteger('dc'))
      : rollSr(o.getInteger('pool'), o.getInteger('edge') ?? 0, o.getInteger('threshold'));
    if (r.error) {
      await privately(interaction, { content: r.error }, false, wantPublic);
      return;
    }
    const card = render(rollSpec(r, o.getString('label') ?? '', !wantPublic));
    await interaction.editReply(card);
    return;
  }
  if (spec?.type === 'dj') {
    // The site cleared it; play here. One short public line (a
    // button press: a private line; the Up Next message changes).
    let line;
    try {
      line = await runDj(interaction, spec);
    } catch (e) {
      log.warn(`/dj ${spec.action} by ${interaction.user.id}: ${e?.dj ? 'voice connect failed' : (e?.name ?? 'error')}`);
      line = e?.dj ?? 'Sorry, the DJ hit a problem. Try again in a minute.';
    }
    if (button) await interaction.followUp({ content: String(line).slice(0, 400), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
    else await interaction.editReply({ content: String(line).slice(0, 400), allowedMentions: { parse: [] } });
    return;
  }
  if (!button && spec?.type === 'ic') {
    // Post through the IC webhook; the member gets a private "Posted".
    await interaction.editReply({ content: await postIc(interaction, spec, drupal), allowedMentions: { parse: [] } });
    return;
  }
  // /log changes what is logged; fetch the rules again at once.
  if (spec?.refresh_log_rules) refreshRules().catch(() => {});
  const message = render(spec);
  if (button) {
    // A verified click updates its own message; anything else is a private note.
    if (spec?.update) await interaction.editReply(message);
    else await interaction.followUp({ ...message, flags: MessageFlags.Ephemeral });
    return;
  }
  if (spec?.ephemeral !== false && wantPublic) {
    await privately(interaction, message, false, true);
  } else {
    await interaction.editReply(message);
  }
  if (typeof spec?.notice === 'string' && spec.notice.trim()) {
    // The one public notice (/log start), after the private reply.
    await interaction.followUp({ content: defuse(spec.notice).slice(0, 300), allowedMentions: { parse: [] } })
      .catch((e) => log.warn(`/log notice not posted: ${e?.code ?? e?.name ?? 'error'}`));
  }
}

// A private reply, whatever the deferral was.
async function privately(interaction, message, button, deferredPublic) {
  const msg = { allowedMentions: { parse: [] }, ...message };
  if (button) return interaction.followUp({ ...msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  if (deferredPublic) {
    await interaction.deleteReply().catch(() => {});
    return interaction.followUp({ ...msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  return interaction.editReply(msg).catch(() => {});
}

// --- Rendering: the whitelist and nothing else. ------------------------------

const defuse = (s) => String(s ?? '').replace(/@(everyone|here)/gi, '@​$1');
const https = (u) => typeof u === 'string' && /^https:\/\/[^\s]+$/.test(u) && u.length <= 512;

export function render(spec) {
  const out = { content: '', embeds: [], components: [], allowedMentions: { parse: [] } };
  if (!spec || spec.type !== 'message') {
    out.content = 'Sorry, the site sent an answer Scribbles cannot show.';
    return out;
  }
  if (typeof spec.text === 'string') out.content = defuse(spec.text).slice(0, 2000);
  const c = spec.card;
  if (c && typeof c === 'object') {
    const embed = new EmbedBuilder().setTitle(defuse(c.title).slice(0, 256) || '…');
    if (Number.isInteger(c.color) && c.color >= 0 && c.color <= 0xffffff) embed.setColor(c.color);
    const fields = (Array.isArray(c.fields) ? c.fields : []).slice(0, 8)
      .filter((f) => f && String(f.name ?? '').trim() && String(f.value ?? '').trim())
      .map((f) => ({ name: defuse(f.name).slice(0, 256), value: defuse(f.value).slice(0, 1024), inline: f.inline === true }));
    if (fields.length) embed.addFields(fields);
    if (https(c.thumbnail)) embed.setThumbnail(c.thumbnail);
    out.embeds.push(embed);
  }
  const links = (Array.isArray(spec.links) ? spec.links : []).filter((l) => https(l?.url) && String(l?.label ?? '').trim()).slice(0, 10)
    .map((l) => new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(l.url).setLabel(defuse(l.label).slice(0, 80)));
  const buttons = (Array.isArray(spec.buttons) ? spec.buttons : [])
    .filter((b) => typeof b?.custom_id === 'string' && /^b1:[\x21-\x7e]{1,97}$/.test(b.custom_id) && String(b?.label ?? '').trim()).slice(0, 5)
    .map((b) => new ButtonBuilder().setStyle(ButtonStyle.Secondary).setCustomId(b.custom_id).setLabel(defuse(b.label).slice(0, 80)));
  for (let i = 0; i < links.length; i += 5) out.components.push(new ActionRowBuilder().addComponents(links.slice(i, i + 5)));
  if (buttons.length) out.components.push(new ActionRowBuilder().addComponents(buttons));
  if (!out.content && !out.embeds.length) out.content = '…';
  return out;
}
