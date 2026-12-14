// /roll pf and /roll sr. Dice come from crypto.randomInt only.
// The site clears the member and the rate limit; the rolling happens here.
import crypto from 'node:crypto';

// --- Shadowrun 6E pool rules ----------------------------------------------
// Adjust these against the core rulebook if needed.
export const SR_HIT_MIN = 5;          // a die showing this or more is a hit (5 or 6)
export const SR_GLITCH_FACE = 1;      // the face that counts toward a glitch
// Glitch: MORE than this fraction of the dice rolled show SR_GLITCH_FACE.
// Critical glitch: a glitch with zero hits.
export const SR_GLITCH_FRACTION = 0.5;
export const SR_EXPLODE_FACE = 6;     // with Edge (Push the Limit), this face explodes
export const SR_POOL_MAX = 40;
export const SR_EDGE_MAX = 7;
const SR_EXPLODE_CAP = 200;           // safety stop for exploding dice

// --- Pathfinder 2E formula limits. ---------------------------------------
export const PF_MAX_TERMS = 20;
export const PF_MAX_DICE = 100;
export const PF_SIDES_MIN = 2;
export const PF_SIDES_MAX = 1000;

const die = (sides) => crypto.randomInt(1, sides + 1);

/**
 * Parses "1d20+12", "2d6+1d8-2". Returns {terms} or {error}.
 * A term is {sign, count, sides} (dice) or {sign, value} (modifier).
 */
export function parseFormula(text) {
  const f = String(text ?? '').replace(/\s+/g, '').toLowerCase();
  if (!f || f.length > 200) return { error: 'Give a formula such as 1d20+12 or 2d6+1d8-2.' };
  const re = /([+-]?)(?:(\d*)d(\d+)|(\d+))/gy;
  const terms = [];
  let m;
  let pos = 0;
  while (pos < f.length) {
    re.lastIndex = pos;
    m = re.exec(f);
    if (!m || (m[1] === '' && terms.length > 0)) return { error: `I could not read "${text}". Use terms like 1d20+12 or 2d6+1d8-2.` };
    const sign = m[1] === '-' ? -1 : 1;
    if (m[3] !== undefined) {
      const count = m[2] === '' ? 1 : Number(m[2]);
      const sides = Number(m[3]);
      if (count < 1) return { error: 'Each dice term needs at least one die.' };
      if (sides < PF_SIDES_MIN || sides > PF_SIDES_MAX) return { error: `Dice must have ${PF_SIDES_MIN} to ${PF_SIDES_MAX} sides.` };
      terms.push({ sign, count, sides });
    } else {
      const value = Number(m[4]);
      if (value > 100000) return { error: 'That modifier is too large.' };
      terms.push({ sign, value });
    }
    pos = re.lastIndex;
  }
  if (terms.length > PF_MAX_TERMS) return { error: `At most ${PF_MAX_TERMS} terms.` };
  const dice = terms.reduce((n, t) => n + (t.count ?? 0), 0);
  if (dice < 1) return { error: 'The formula needs at least one die.' };
  if (dice > PF_MAX_DICE) return { error: `At most ${PF_MAX_DICE} dice in total.` };
  return { terms };
}

const DEGREES = ['critical failure', 'failure', 'success', 'critical success'];

/**
 * PF2E degree of success. Returns {index, base, natural} where natural is
 * +1 (natural 20), -1 (natural 1) or 0.
 */
export function pfDegree(total, dc, natural) {
  let base = total >= dc + 10 ? 3 : total >= dc ? 2 : total <= dc - 10 ? 0 : 1;
  const shift = natural === 20 ? 1 : natural === 1 ? -1 : 0;
  return { index: Math.min(3, Math.max(0, base + shift)), base, shift };
}

export function rollPf(formula, dc) {
  const parsed = parseFormula(formula);
  if (parsed.error) return { error: parsed.error };
  let total = 0;
  const parts = [];
  let d20 = null;
  const d20Terms = parsed.terms.filter((t) => t.sides === 20);
  for (const t of parsed.terms) {
    const s = t.sign < 0 ? '−' : '+';
    if (t.sides) {
      const rolls = Array.from({ length: t.count }, () => die(t.sides));
      const sum = rolls.reduce((a, b) => a + b, 0);
      total += t.sign * sum;
      parts.push(`${s} ${t.count}d${t.sides} [${rolls.join(', ')}]`);
      if (t.sides === 20 && t.count === 1) d20 = rolls[0];
    } else {
      total += t.sign * t.value;
      parts.push(`${s} ${t.value}`);
    }
  }
  const dice = parts.join(' ').replace(/^\+ /, '');
  const out = { kind: 'pf', formula: String(formula).replace(/\s+/g, ''), dice, total };
  if (dc !== null && dc !== undefined) {
    if (d20Terms.length !== 1 || d20Terms[0].count !== 1 || d20 === null) {
      out.note = 'No degree of success: that needs exactly one d20 in the formula.';
    } else {
      const d = pfDegree(total, dc, d20);
      out.dc = dc;
      out.degree = DEGREES[d.index];
      if (d.shift && d.index !== d.base) {
        out.note = `Natural ${d20}: ${DEGREES[d.base]} moves ${d.shift > 0 ? 'up' : 'down'} one degree to ${DEGREES[d.index]}.`;
      } else if (d.shift) {
        out.note = `Natural ${d20}: already ${d.shift > 0 ? 'the best' : 'the worst'} degree.`;
      }
    }
  }
  return out;
}

export function rollSr(pool, edge = 0, threshold = null) {
  if (!Number.isInteger(pool) || pool < 1 || pool > SR_POOL_MAX) return { error: `Pool must be 1 to ${SR_POOL_MAX}.` };
  if (!Number.isInteger(edge) || edge < 0 || edge > SR_EDGE_MAX) return { error: `Edge must be 0 to ${SR_EDGE_MAX}.` };
  if (threshold !== null && (!Number.isInteger(threshold) || threshold < 1 || threshold > 99)) return { error: 'Threshold must be 1 to 99.' };
  const first = Array.from({ length: pool + edge }, () => die(6));
  const extra = [];
  if (edge > 0) {
    let pending = first.filter((v) => v === SR_EXPLODE_FACE).length;
    while (pending > 0 && extra.length < SR_EXPLODE_CAP) {
      const v = die(6);
      extra.push(v);
      pending += (v === SR_EXPLODE_FACE ? 1 : 0) - 1;
    }
  }
  const all = [...first, ...extra];
  const hits = all.filter((v) => v >= SR_HIT_MIN).length;
  const ones = all.filter((v) => v === SR_GLITCH_FACE).length;
  const glitch = ones > all.length * SR_GLITCH_FRACTION;
  const critical = glitch && hits === 0;
  return { kind: 'sr', pool, edge, threshold, first, extra, hits, ones, glitch, critical, success: threshold === null ? null : hits >= threshold };
}

/**
 * The reply card as a response spec (rendered by commands.js).
 */
export function rollSpec(r, label, ephemeral) {
  const fields = [];
  let title;
  let result;
  if (r.kind === 'pf') {
    title = label || 'Pathfinder roll';
    fields.push({ name: 'Rolled', value: r.formula + (r.dc !== undefined ? ` vs DC ${r.dc}` : '') });
    fields.push({ name: 'Dice', value: r.dice.slice(0, 1024) });
    result = `**Total ${r.total}${r.degree ? `: ${r.degree[0].toUpperCase()}${r.degree.slice(1)}` : ''}**`;
    if (r.note) fields.push({ name: 'Note', value: r.note });
  } else {
    title = label || 'Shadowrun roll';
    fields.push({ name: 'Rolled', value: `${r.pool} dice${r.edge ? ` + ${r.edge} Edge (Push the Limit, 6s explode)` : ''}${r.threshold !== null ? `, threshold ${r.threshold}` : ''}` });
    const show = (arr) => arr.map((v) => (v >= SR_HIT_MIN ? `**${v}**` : String(v))).join(' ');
    fields.push({ name: 'Dice', value: (show(r.first) + (r.extra.length ? ` | exploded: ${show(r.extra)}` : '')).slice(0, 1024) });
    const verdict = r.critical ? ': CRITICAL GLITCH' : r.glitch ? ': glitch' : '';
    const pass = r.success === null ? '' : r.success ? ' (success)' : ' (failure)';
    result = `**${r.hits} hit${r.hits === 1 ? '' : 's'}${pass}${verdict}**`;
    if (r.edge) fields.push({ name: 'Note', value: 'Scribbles does not track or spend Edge.' });
  }
  fields.push({ name: 'Result', value: result });
  return { type: 'message', ephemeral, card: { title, color: r.kind === 'pf' ? 0x1f7a69 : 0xc4223f, fields } };
}
