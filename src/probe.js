// Reads a music track's length and tags for Drupal (job "music-probe").
//
// The web server may not run programs (proc_open and friends are disabled,
// HD series), so Drupal asks here instead. The audio comes from
// /api/scribbles/dj/probe/{id} (bearer secret, only while this job runs);
// Scribbles never learns where the file is stored. Parsing is pure
// JavaScript (music-metadata): no program is started either.
import { parseWebStream } from 'music-metadata';

// A failure Drupal shows as it is (no "Unexpected error:" prefix).
export class PlainError extends Error {}

export async function probeTrack(drupal, payload) {
  const id = Number(payload?.track_id);
  if (!Number.isInteger(id) || id <= 0) throw new PlainError('The job has no track id.');
  const res = await drupal.probeStream(id);
  if (!res.ok) throw new PlainError(`Drupal did not hand over the file (HTTP ${res.status}).`);
  const size = Number(res.headers.get('content-length')) || undefined;
  const mimeType = res.headers.get('content-type') || undefined;
  let meta;
  try {
    meta = await parseWebStream(res.body, { mimeType, size }, { duration: true, skipCovers: true });
  } catch {
    throw new PlainError('The file could not be read as audio.');
  } finally {
    res.body?.cancel().catch(() => {});
  }
  const seconds = Math.round(Number(meta?.format?.duration));
  if (!Number.isFinite(seconds) || seconds < 1) throw new PlainError('The file has no audio length Scribbles could read.');
  const tag = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
  return {
    length: seconds,
    title: tag(meta.common?.title),
    artist: tag(meta.common?.artist),
    album: tag(meta.common?.album),
  };
}
