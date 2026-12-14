// Logging to stdout/stderr (systemd sends these to the journal). Every message
// is scrubbed of the bot token and the API secret before it is written.
const secrets = new Set();

export function addSecret(value) {
  if (value && value.length >= 8) secrets.add(value);
}

function scrub(text) {
  let out = String(text);
  for (const s of secrets) out = out.split(s).join('[redacted]');
  // Belt and braces: anything that looks like a bearer or bot auth header.
  return out.replace(/(Bearer|Bot)\s+[A-Za-z0-9._-]{20,}/g, '$1 [redacted]');
}

function write(stream, level, args) {
  const msg = args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  stream.write(`${new Date().toISOString()} ${level} ${scrub(msg)}\n`);
}

export const log = {
  info: (...a) => write(process.stdout, 'INFO ', a),
  warn: (...a) => write(process.stderr, 'WARN ', a),
  error: (...a) => write(process.stderr, 'ERROR', a),
};
