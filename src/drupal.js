// Outbound-only client for the companion web API (a Drupal site). The bot never
// listens on a port. Auth: API_SECRET as a bearer token, https only.
import { SITE_URL } from './config.js';

export class Drupal {
  constructor(secret) {
    if (!SITE_URL.startsWith('https://')) throw new Error('API_URL must be https.');
    this.secret = secret;
  }

  async call(method, path, body, timeoutMs = 30000) {
    const res = await fetch(SITE_URL + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.secret}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) {
      throw new Error(`Drupal ${method} ${path} answered HTTP ${res.status}${data?.error ? `: ${data.error}` : ''}`);
    }
    return data;
  }

  heartbeat(info) { return this.call('POST', '/api/scribbles/heartbeat', info); }
  jobs() { return this.call('GET', '/api/scribbles/jobs'); }
  result(id, body) { return this.call('POST', `/api/scribbles/jobs/${id}/result`, body); }
  linkToken(body) { return this.call('POST', '/api/scribbles/link-token', body); }
  // A command, button or autocomplete; Drupal answers with a response spec.
  interact(body, timeoutMs) { return this.call('POST', '/api/scribbles/interact', body, timeoutMs); }
  // The webhook message posted for a cleared /ic (never the webhook URL or token).
  icPosted(body) { return this.call('POST', '/api/scribbles/ic-posted', body); }
  // The game log rules (cached 60 s) and batches of entries.
  logRules() { return this.call('GET', '/api/scribbles/log/rules', null, 10000); }
  logEntries(body) { return this.call('POST', '/api/scribbles/log/entries', body, 20000); }
  // May the DJ keep playing here; the audio of one approved track.
  djCheck(body) { return this.call('POST', '/api/scribbles/dj/check', body, 10000); }
  // What plays next (after one ended), and who is in the voice channel.
  djNext(body) { return this.call('POST', '/api/scribbles/dj/next', body, 10000); }
  djListeners(body) { return this.call('POST', '/api/scribbles/dj/listeners', body, 10000); }
  // The playing position, and actions pressed on the site's player.
  // The Who's here board (built by the site) and its message id.
  onlineBoard() { return this.call('GET', '/api/scribbles/online/board', null, 10000); }
  onlineBoardPosted(body) { return this.call('POST', '/api/scribbles/online/board-posted', body, 10000); }
  // Chat rules (no lines), one line of a category, the one welcome.
  chatRules() { return this.call('GET', '/api/scribbles/chat/rules', null, 10000); }
  chatLine(body) { return this.call('POST', '/api/scribbles/chat/line', body, 5000); }
  chatWelcome(body) { return this.call('POST', '/api/scribbles/chat/welcome', body, 10000); }
  djControl(body) { return this.call('POST', '/api/scribbles/dj/control', body, 5000); }
  // The 20 s limit is for Drupal to answer (headers) only. The body
  // is read as fast as the music plays, so a whole-request timeout cut every
  // track longer than what fits in 20 s of download. `signal` (skip, stop)
  // still cancels the download at any time.
  async trackStream(id, signal) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new DOMException('Drupal did not answer in time.', 'TimeoutError')), 20000);
    const cancel = () => ctl.abort(signal.reason);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await fetch(`${SITE_URL}/api/scribbles/dj/track/${Number(id)}`, {
        headers: { Authorization: `Bearer ${this.secret}` },
        redirect: 'error',
        signal: ctl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  // The audio of one track while its length check job runs.
  probeStream(id) {
    return fetch(`${SITE_URL}/api/scribbles/dj/probe/${Number(id)}`, {
      headers: { Authorization: `Bearer ${this.secret}` },
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
    });
  }
  async enabled() { return !!(await this.call('GET', '/api/scribbles/enabled'))?.enabled; }
}
