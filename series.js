// Per-castle time series for the Conquerors of Wraeclast war (castle-series.json on the data branch), used by
// castles.js. Columnar and compact; NO account names. Format (see README "castle-series.json"):
//   {v:1, league, source, updated, first, factions:[...], flagKeys:[...], castles:[index...], xy:{index:[x,y]},
//    t:[epoch seconds...], s:{index:[permille|null...]}, c:{index:[commanders|null...]},
//    f:{index:[faction code|null...]}, fl:{index:[flag bitmask|null...]}}
// One column per distinct GGG last_update (same dedupe as castles-history.json). Retention (from the newest column):
// every column for 7 days, then the newest per UTC hour up to 30 days, then the newest per 6 h; if the file would
// pass MAX_BYTES, the oldest part is coarsened further (12 h, 24 h) and as a last resort the oldest columns dropped.
'use strict';

const H = 36e5, D = 24 * H;
const FULL_RES = 7 * D, HOURLY_UNTIL = 30 * D;
const MAX_BYTES = 2.5e6;
const STALE_BACK = 6 * H;
const BASE_FACTIONS = ['Ezomyte', 'Maraketh', 'Karui'];
const MAX_FLAG_BITS = 30;

const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
const tms = s => (typeof s === 'string' && s.length < 40 ? Date.parse(s) : NaN);
const iso = t => new Date(t).toISOString();
const truthy = v => !(v === false || v == null || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length));

function empty(league, source, t) {
  return { v: 1, league, source, updated: '', first: t ? iso(t * 1000) : '', factions: [...BASE_FACTIONS], flagKeys: [],
    castles: [], xy: {}, t: [], s: {}, c: {}, f: {}, fl: {} };
}

/** clean(prev) -> series or null (null = unreadable / not a series file) */
function clean(p) {
  if (!isObj(p) || !Array.isArray(p.t) || !Array.isArray(p.castles) || !isObj(p.s) || !isObj(p.c) || !isObj(p.f) || !isObj(p.fl)) return null;
  const n = p.t.length;
  if (!p.t.every(x => Number.isInteger(x))) return null;
  const out = { v: 1, league: String(p.league || ''), source: String(p.source || ''), updated: String(p.updated || ''),
    first: String(p.first || ''), factions: Array.isArray(p.factions) ? p.factions.map(String) : [...BASE_FACTIONS],
    flagKeys: Array.isArray(p.flagKeys) ? p.flagKeys.map(String) : [], castles: [], xy: isObj(p.xy) ? p.xy : {},
    t: p.t.slice(), s: {}, c: {}, f: {}, fl: {} };
  const fix = a => (Array.isArray(a) && a.length === n ? a.map(v => (Number.isInteger(v) ? v : null)) : new Array(n).fill(null));
  for (const i of p.castles) {
    if (!Number.isInteger(i)) continue;
    out.castles.push(i);
    for (const k of ['s', 'c', 'f', 'fl']) out[k][i] = fix(p[k][i]);
  }
  // keep columns sorted (they always are; cheap insurance)
  const order = out.t.map((x, j) => j).sort((a, b) => out.t[a] - out.t[b]);
  if (order.some((j, k) => j !== k)) pick(out, order);
  return out;
}

/** keep only the given column positions (in that order) */
function pick(sr, cols) {
  sr.t = cols.map(j => sr.t[j]);
  for (const i of sr.castles) for (const k of ['s', 'c', 'f', 'fl']) { const a = sr[k][i]; sr[k][i] = cols.map(j => a[j]); }
}

function ensureCastle(sr, i) {
  if (sr.s[i]) return;
  sr.castles.push(i); sr.castles.sort((a, b) => a - b);
  for (const k of ['s', 'c', 'f', 'fl']) sr[k][i] = new Array(sr.t.length).fill(null);
}
function factionCode(sr, name) {
  if (!name) return null;
  let k = sr.factions.indexOf(name);
  if (k < 0) { sr.factions.push(name); k = sr.factions.length - 1; }
  return k;
}
function flagMask(sr, flags) {
  let m = 0;
  for (const key of Object.keys(isObj(flags) ? flags : {}).sort()) {
    if (!truthy(flags[key])) continue;
    let b = sr.flagKeys.indexOf(key);
    if (b < 0) {
      if (sr.flagKeys.length >= MAX_FLAG_BITS) { console.log('::warning::castle-series: too many flag keys, ignoring ' + key); continue; }
      sr.flagKeys.push(key); b = sr.flagKeys.length - 1;
    }
    m |= 1 << b;
  }
  return m;
}

/**
 * setColumn(sr, tSec, castles, partial): inserts or replaces the column at tSec.
 * castles: [{index, block_x, block_y, faction, relative_strength, commanders, flags}] (flags/strength may be undefined
 * for a reconstructed column: then s, c, fl stay null).
 */
function setColumn(sr, tSec, castles, reconstructed) {
  let j = sr.t.indexOf(tSec);
  if (j < 0) {
    j = sr.t.findIndex(x => x > tSec); if (j < 0) j = sr.t.length;
    sr.t.splice(j, 0, tSec);
    for (const i of sr.castles) for (const k of ['s', 'c', 'f', 'fl']) sr[k][i].splice(j, 0, null);
  } else {
    for (const i of sr.castles) for (const k of ['s', 'c', 'f', 'fl']) sr[k][i][j] = null;
  }
  for (const c of castles) {
    ensureCastle(sr, c.index);
    if (!reconstructed) sr.xy[c.index] = [c.block_x, c.block_y];
    sr.f[c.index][j] = factionCode(sr, c.faction);
    if (reconstructed) continue;
    sr.s[c.index][j] = typeof c.relative_strength === 'number' ? Math.round(c.relative_strength * 1000) : null;
    sr.c[c.index][j] = Number.isInteger(c.commanders) ? c.commanders : null;
    sr.fl[c.index][j] = flagMask(sr, c.flags);
  }
}

/** bucket thinning: keep every column within FULL_RES of the newest, then newest per hour, then per `far` ms */
function thin(sr, far = 6 * H, farFrom = HOURLY_UNTIL) {
  const n = sr.t.length;
  if (!n) return;
  const last = sr.t[n - 1] * 1000, seen = new Set(), keep = [];
  for (let j = n - 1; j >= 0; j--) {
    const t = sr.t[j] * 1000, age = last - t;
    if (age > FULL_RES) {
      const b = age <= Math.max(farFrom, FULL_RES) ? 'h' + Math.floor(t / H) : 'x' + Math.floor(t / far);
      if (seen.has(b)) continue;
      seen.add(b);
    }
    keep.push(j);
  }
  if (keep.length !== n) pick(sr, keep.reverse());
}
function prune(sr) {
  // castles that have no value at all any more (e.g. gone after a map change but before the reset check) are dropped
  sr.castles = sr.castles.filter(i => {
    const any = ['s', 'c', 'f', 'fl'].some(k => sr[k][i].some(v => v != null));
    if (!any) { for (const k of ['s', 'c', 'f', 'fl']) delete sr[k][i]; delete sr.xy[i]; }
    return any;
  });
}
/** returns the JSON text, coarsening the oldest data until it fits MAX_BYTES */
function serialise(sr, maxBytes = MAX_BYTES) {
  const json = () => { if (sr.t.length) sr.first = iso(sr.t[0] * 1000); return JSON.stringify(sr); };
  thin(sr); prune(sr);
  let text = json();
  for (const far of [12 * H, 24 * H]) {
    if (text.length <= maxBytes) return text;
    thin(sr, far); text = json();
    console.log(`::warning::castle-series.json over ${maxBytes} bytes: data older than 30 days coarsened to ${far / H} h`);
  }
  for (const from of [14 * D, FULL_RES]) {
    if (text.length <= maxBytes) return text;
    thin(sr, 24 * H, from); text = json();
    console.log(`::warning::castle-series.json still too big: daily beyond ${from / D} days`);
  }
  while (text.length > maxBytes && sr.t.length > 2) {
    const drop = Math.max(1, Math.ceil(sr.t.length * 0.05));
    pick(sr, sr.t.map((x, j) => j).slice(drop)); text = json();
    console.log(`::warning::castle-series.json still too big: dropped the ${drop} oldest columns`);
  }
  return text;
}

/**
 * faction of each castle at time tMs, rebuilt backwards from the current state through the capture events
 * (castles-history.json): each event after tMs is undone (faction := event.from; null if unknown).
 * Only sound for tMs >= the history's `first` (earlier events are one-per-castle seeds).
 */
function reconstruct(curCastles, events, tMs) {
  const fac = new Map(curCastles.map(c => [c.index, c.faction || null]));
  const later = events.filter(e => tms(e.t) > tMs).sort((a, b) => tms(b.t) - tms(a.t));
  for (const e of later) if (fac.has(e.i)) fac.set(e.i, e.from == null ? null : e.from);
  return curCastles.map(c => ({ index: c.index, faction: fac.get(c.index) }));
}

/**
 * update(prev, cur, opts) -> {series, archived, seeded}
 *   prev: previous castle-series.json (parsed) or null; cur: {last_update, castles} (normalised answer)
 *   opts: {league, source, nowMs, reset (history saw a league reset), hist (castles-history after this run),
 *          prevCastles (castles of the previous castles.json), prevLastUpdate}
 */
function update(prev, cur, o) {
  let sr = prev ? clean(prev) : null, archived = null;
  const tMs = tms(cur.last_update || '') || o.nowMs, tSec = Math.floor(tMs / 1000);
  if (sr && sr.league && sr.league !== o.league) { archived = sr; sr = null; }
  if (sr && sr.t.length && tSec < sr.t[sr.t.length - 1]) {
    if (sr.t[sr.t.length - 1] * 1000 - tMs <= STALE_BACK) return { series: null, stale: true };
    archived = sr; sr = null;
  }
  if (sr && o.reset) { archived = sr; sr = null; }
  if (sr && sr.castles.length) {
    const before = new Set(sr.castles);
    const same = cur.castles.filter(c => before.has(c.index)).length;
    if (same < Math.min(before.size, cur.castles.length) * 0.5) { archived = sr; sr = null; }
  }
  let seeded = 0;
  if (!sr) {
    sr = empty(o.league, o.source, tSec);
    // seed: faction-only columns at the history's snapshot times (rebuilt from capture events), plus the previous
    // castles.json as one full column. Strength / commanders / flags only exist from now on.
    if (!o.reset && o.hist && Array.isArray(o.hist.snapshots)) {
      const first = tms(o.hist.first || '');
      for (const s of o.hist.snapshots) {
        const st = tms(s.t);
        if (!isFinite(st) || st >= tMs || (isFinite(first) && st < first)) continue;
        setColumn(sr, Math.floor(st / 1000), reconstruct(cur.castles, o.hist.events || [], st), true); seeded++;
      }
    }
    if (!o.reset && o.prevCastles && o.prevCastles.length) {
      const pt = tms(o.prevLastUpdate || '');
      if (isFinite(pt) && pt < tMs) { setColumn(sr, Math.floor(pt / 1000), o.prevCastles, false); seeded++; }
    }
    for (const c of cur.castles) sr.xy[c.index] = [c.block_x, c.block_y];
  }
  sr.league = o.league; sr.source = o.source; sr.updated = iso(o.nowMs);
  setColumn(sr, tSec, cur.castles, false);
  sr.first = iso(sr.t[0] * 1000);
  return { series: sr, archived, seeded };
}

module.exports = { update, serialise, clean, thin, setColumn, reconstruct, empty, MAX_BYTES };
