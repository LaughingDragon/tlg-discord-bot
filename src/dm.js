// Task Board messages. Job 'dm' {discord_id, uid, text, items}: one
// direct message to one member, text written by Drupal (a task title and a
// link). Drupal decides who may get one (linked, opted in, not a test
// account, at most 3 an hour). When Discord refuses (the member closed DMs
// from server members, code 50007) the job is done with {refused: true}
// and Drupal shows that member's tasks as "badge only"; it is never
// retried. Nothing pings and nothing is logged beyond the job line.
import { MAX_TEXT } from './posts.js';

const GAP_MS = 2000;
let lastSend = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function sendDm(client, payload, { isEnabled }) {
  if (!(await isEnabled())) throw new Error('Scribbles is switched off on the site.');
  const id = String(payload.discord_id ?? '');
  if (!/^\d{15,25}$/.test(id)) throw new Error('The job has no valid Discord id.');
  const text = String(payload.text ?? '').replace(/@(everyone|here)/g, '@​$1').slice(0, MAX_TEXT);
  if (!text) throw new Error('The job has no text.');
  const wait = lastSend + GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastSend = Date.now();
  try {
    const user = await client.users.fetch(id);
    await user.send({ content: text, allowedMentions: { parse: [] } });
    return { sent: true };
  } catch (e) {
    if (e?.code === 50007 || e?.code === 10013) return { refused: true };
    throw e;
  }
}
