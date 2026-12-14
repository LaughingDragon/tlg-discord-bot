// Who is on Discord, for the site's Who's online. Presence only:
// never message text, never what anyone said.
//
// Mode "presence" (the GuildPresences intent): every non-bot member whose
// status is online, idle or dnd. Mode "fallback" (no intent): people in a
// voice channel, and people who sent a message in the last 15 minutes (a
// time per Discord ID in memory, nothing else, nothing stored).

const ACTIVE_MS = 15 * 60_000;
const active = new Map();

/** Events.MessageCreate in fallback mode: remember only who and when. */
export function noteActivity(message) {
  if (!message?.guild || message.author?.bot) return;
  active.set(message.author.id, Date.now());
}

/**
 * The snapshot sent with the heartbeat: [{discord_id, name, status, voice}].
 * @param {Set<string>} hidden Discord IDs the site says to leave out.
 */
export function snapshot(guild, mode, hidden = new Set(), now = Date.now()) {
  for (const [id, t] of active) if (now - t > ACTIVE_MS) active.delete(id);
  const out = [];
  for (const [id, m] of guild?.members?.cache ?? []) {
    if (m.user?.bot || hidden.has(id)) continue;
    let status = null;
    if (mode === 'presence') {
      const st = m.presence?.status;
      if (st === 'online' || st === 'idle' || st === 'dnd') status = st;
    } else if (m.voice?.channelId || active.has(id)) {
      status = 'online';
    }
    if (!status) continue;
    out.push({ discord_id: id, name: String(m.displayName ?? m.user?.username ?? '?').slice(0, 64), status, voice: m.voice?.channel?.name ?? null });
  }
  return out.slice(0, 1000);
}
