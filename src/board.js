// The live "Who's here" board in one channel (set on the site). The
// site builds the embed; Scribbles edits the same message only when the
// content changed, at most once a minute, and posts a new one if it was
// deleted. Mentions nobody.
import { EmbedBuilder } from 'discord.js';
import { log } from './log.js';

const EVERY_MS = 60_000;
let lastHash = '';
let busy = false;

export function startBoard(client, drupal, guildId) {
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await drupal.onlineBoard();
      if (!r?.channel_id || !r.embed) return;
      const guild = client.guilds.cache.get(guildId);
      const ch = guild?.channels?.cache?.get(String(r.channel_id));
      if (!ch?.isTextBased?.()) return;
      const msg = r.message_id ? await ch.messages.fetch(String(r.message_id)).catch(() => null) : null;
      if (msg && r.hash === lastHash) return; // nothing changed
      const e = new EmbedBuilder().setTitle(String(r.embed.title ?? "Who's here").slice(0, 256));
      const fields = (Array.isArray(r.embed.fields) ? r.embed.fields : []).slice(0, 8)
        .filter((f) => String(f?.name ?? '').trim() && String(f?.value ?? '').trim())
        .map((f) => ({ name: String(f.name).slice(0, 256), value: String(f.value).replace(/@(everyone|here)/gi, '@​$1').slice(0, 1024) }));
      if (fields.length) e.addFields(fields);
      const payload = { embeds: [e], allowedMentions: { parse: [] } };
      if (msg) {
        await msg.edit(payload);
      } else {
        const m = await ch.send(payload);
        await drupal.onlineBoardPosted({ message_id: m.id });
        log.info(`Who's here board posted in ${ch.id}.`);
      }
      lastHash = r.hash;
    } catch (e) {
      log.warn(`Who's here board not updated (${e?.code ?? e?.name ?? 'error'}).`);
    } finally {
      busy = false;
    }
  };
  setTimeout(tick, 20_000);
  setInterval(tick, EVERY_MS);
}
