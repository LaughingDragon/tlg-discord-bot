// Is anybody listening to the DJ? Pure logic, no Discord calls, so it
// can be tested with simulated voice states.
//
// Listening = a human (not a bot) in the voice channel who is neither
// server-deafened nor self-deafened. When nobody listens, wait (60 s); if
// still nobody, call onLeave(). Someone coming back cancels the wait.

export const NOBODY_MS = 60_000;

/** Members (a discord.js Collection or any iterable of members) listening. */
export function listeningCount(members) {
  let n = 0;
  for (const m of members?.values ? members.values() : members ?? []) {
    if (m?.user?.bot) continue;
    const v = m?.voice;
    if (v?.serverDeaf || v?.selfDeaf || v?.deaf) continue;
    n++;
  }
  return n;
}

export class ListenWatch {
  /**
   * @param {() => void} onLeave Called once when the wait ends with nobody listening.
   * @param {number} ms The wait.
   * @param {{setTimeout: Function, clearTimeout: Function}} timers Injectable for tests.
   */
  constructor(onLeave, ms = NOBODY_MS, timers = globalThis) {
    this.onLeave = onLeave;
    this.ms = ms;
    this.timers = timers;
    this.timer = null;
    this.count = () => 0;
  }

  /** Tell it how many are listening now (on every voice change and tick). */
  update(listening) {
    if (listening > 0) {
      this.cancel();
      return;
    }
    if (this.timer) return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      // Check again at the end of the wait: someone may have come back
      // without an event reaching us.
      if (this.count() > 0) return;
      this.onLeave();
    }, this.ms);
  }

  get waiting() {
    return this.timer !== null;
  }

  cancel() {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }
}
