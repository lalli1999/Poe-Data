// Conquerors of Wraeclast castle war tracker for PoE 2 Helper (castles.json + castles-history.json on the data branch).
// Source: Grinding Gear Games' official public API (https://pathofexile2.com/news/13210):
//   GET https://web.poecdn.com/api/endgame-castles/<league>  ->  {data:[castle...], meta:{last_update}}
// One polite request per run (descriptive User-Agent, If-None-Match / If-Modified-Since, 20 s timeout, no retries).
// A failed or odd answer never replaces the published files: the job just publishes nothing this run.
//
// Inputs (all optional, made by the workflow from the current data branch):
//   castles.prev.json          last published castles.json (for ETag / Last-Modified and the "unchanged" check)
//   castles-history.prev.json  last published castles-history.json (carried forward; unreadable => not publishing)
//   castle-series.prev.json    last published castle-series.json (per-castle time series, series.js); if it exists but
//                              cannot be read, or castle-series.skip exists (could not be downloaded), castle-series.json
//                              is not written this run (the published one stays) — the other files still are.
// Outputs: castles.json, castles-history.json, castle-series.json, archive/castles-history-*.json and
//   archive/castle-series-*.json (only on a league reset);
//   "changed=true|false" is appended to $GITHUB_OUTPUT.
// Test hooks: CASTLE_SAMPLE=<file> reads the answer from a file instead of the network; CASTLE_NOW=<ISO> fixes the clock.
'use strict';
const fs = require('fs');
const series = require('./series');

const LEAGUE = process.env.CASTLE_LEAGUE || 'Conquerors of Wraeclast';
const URL = 'https://web.poecdn.com/api/endgame-castles/' + encodeURIComponent(LEAGUE);
const UA = 'PoE2Helper-castles/1.0 (contact: github.com/lalli1999)';
const FACTIONS = ['Ezomyte', 'Maraketh', 'Karui'];
const H = 36e5, FULL_RES = 72 * H, HOURLY_UNTIL = 14 * 24 * H, SIX_H = 6 * H;
const STALE_BACK = 6 * H;            // an answer older than the last snapshot by <= 6 h is a stale cache copy: ignored
const MAX_EVENTS = 60000;            // safety cap only (about 4 MB); a league should never get near it
const SOURCE = "Grinding Gear Games' official Conquerors of Wraeclast API (pathofexile2.com/news/13210)";

const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return undefined; } };
const iso = t => new Date(t).toISOString();
const r4 = x => Math.round(x * 1e4) / 1e4;
const r3 = x => Math.round(x * 1e3) / 1e3;
const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
const tms = s => (typeof s === 'string' && s.length < 40 ? Date.parse(s) : NaN);
const truthy = v => !(v === false || v == null || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length));
const slug = s => String(s).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'league';

/* ---------- validation of GGG's answer ---------- */
function castle(c) {
  if (!isObj(c) || !Number.isInteger(c.index) || c.index < 0 || c.index > 1e5) return null;
  const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
  if (num(c.block_x) == null || num(c.block_y) == null) return null;
  const cap = typeof c.captured === 'string' && isFinite(tms(c.captured)) ? iso(tms(c.captured)) : null;
  const str = (v, n) => (typeof v === 'string' && v.trim() && v.length <= n ? v.trim() : null);
  let flags = isObj(c.flags) ? c.flags : {};
  if (JSON.stringify(flags).length > 4000) flags = {};
  return {
    index: c.index,
    block_x: c.block_x,
    block_y: c.block_y,
    captured: cap,
    faction: str(c.faction, 40),
    account: str(c.account, 100),
    relative_strength: num(c.relative_strength) == null ? null : r4(c.relative_strength),
    commanders: Number.isInteger(c.commanders) && c.commanders >= 0 ? c.commanders : null,
    adjacent_castle_indices: Array.isArray(c.adjacent_castle_indices)
      ? [...new Set(c.adjacent_castle_indices.filter(i => Number.isInteger(i) && i >= 0 && i !== c.index))].sort((a, b) => a - b) : [],
    flags,
  };
}
/** normalise(answer) -> {last_update, castles} ; throws on anything that does not look like the castle API */
function normalise(j) {
  if (!isObj(j) || !Array.isArray(j.data)) throw new Error('answer has no data array');
  if (j.data.length < 5 || j.data.length > 2000) throw new Error('implausible castle count ' + j.data.length);
  const out = [], seen = new Set();
  let bad = 0;
  for (const c of j.data) {
    const n = castle(c);
    if (!n || seen.has(n.index)) { bad++; continue; }
    seen.add(n.index); out.push(n);
  }
  if (bad > j.data.length * 0.1) throw new Error(`${bad} of ${j.data.length} castles are malformed`);
  if (out.length < 5) throw new Error('too few valid castles');
  if (!out.some(c => c.faction)) console.log('note: no castle has an owner (league start?)');
  out.sort((a, b) => a.index - b.index);
  const lu = isObj(j.meta) ? tms(j.meta.last_update) : NaN;
  return { last_update: isFinite(lu) ? iso(lu) : null, castles: out };
}

/* ---------- summaries (no account names) ---------- */
const flagKind = k => (/attack|siege|contest|battle|assault/i.test(k) ? 'attack' : /blood/i.test(k) ? 'blood' : 'other');
function summary(castles) {
  const counts = {}, strength = {}, commanders = {}, holders = {}, flags = {};
  for (const f of FACTIONS) { counts[f] = 0; strength[f] = 0; commanders[f] = 0; holders[f] = new Set(); }
  let contested = 0, attack = 0, blood = 0;
  for (const c of castles) {
    const f = c.faction || 'none';
    if (!(f in counts)) { counts[f] = 0; strength[f] = 0; commanders[f] = 0; holders[f] = new Set(); }
    counts[f]++;
    strength[f] += c.relative_strength || 0;
    commanders[f] += c.commanders || 0;
    if (c.account) holders[f].add(c.account);
    const on = Object.keys(c.flags).filter(k => truthy(c.flags[k]));
    if (on.length) contested++;
    if (on.some(k => flagKind(k) === 'attack')) attack++;
    if (on.some(k => flagKind(k) === 'blood')) blood++;
    for (const k of on) flags[k] = (flags[k] || 0) + 1;
  }
  for (const f of Object.keys(strength)) { strength[f] = r3(strength[f]); holders[f] = holders[f].size; }
  return { counts, strength, commanders, holders, contested, attack, blood, flags };
}

/* ---------- history ---------- */
function cleanHistory(h) {
  if (!isObj(h) || !Array.isArray(h.snapshots) || !Array.isArray(h.events)) return null;
  const snapshots = h.snapshots.filter(s => isObj(s) && isFinite(tms(s.t)) && isObj(s.counts))
    .sort((a, b) => tms(a.t) - tms(b.t));
  const events = h.events.filter(e => isObj(e) && isFinite(tms(e.t)) && Number.isInteger(e.i) && 'to' in e);
  return { v: 1, league: String(h.league || ''), source: SOURCE, updated: String(h.updated || ''),
    first: String(h.first || (snapshots[0] && snapshots[0].t) || ''), events_trimmed: h.events_trimmed | 0, snapshots, events };
}
/** every snapshot for 72 h, then one per UTC hour, then one per 6 h beyond 14 days (the newest of each bucket) */
function thin(snaps) {
  if (!snaps.length) return snaps;
  const last = tms(snaps[snaps.length - 1].t), seen = new Set(), keep = [];
  for (let k = snaps.length - 1; k >= 0; k--) {
    const t = tms(snaps[k].t), age = last - t;
    if (age > FULL_RES) {
      const b = age <= HOURLY_UNTIL ? 'h' + Math.floor(t / H) : 's' + Math.floor(t / SIX_H);
      if (seen.has(b)) continue;
      seen.add(b);
    }
    keep.push(snaps[k]);
  }
  return keep.reverse();
}
/**
 * update(prevHistory, cur, prevCastles) -> {hist, added, archived}
 * Events: a castle whose (captured time, faction) is new is a capture. `from` is the faction it had before
 * (from the previous castles.json, else the last event for that castle, else null = unknown / first sighting).
 * The very first run seeds one event per owned castle from its current capture time (from = null).
 */
function update(prev, cur, prevCastles, nowMs) {
  let h = cleanHistory(prev), archived = null;
  const t = cur.last_update || iso(nowMs);
  const lastSnap = h && h.snapshots.length ? h.snapshots[h.snapshots.length - 1] : null;
  if (h && h.league && h.league !== LEAGUE) { archived = h; h = null; }
  if (h && lastSnap && tms(t) < tms(lastSnap.t)) {
    if (tms(lastSnap.t) - tms(t) <= STALE_BACK) return { hist: null, stale: true };
    archived = h; h = null; // the war clock went back by more than 6 h: a reset
  }
  if (h && prevCastles && prevCastles.length) {
    // most castle indices replaced at once: a new map (league reset)
    const before = new Set(prevCastles.map(c => c.index));
    const same = cur.castles.filter(c => before.has(c.index)).length;
    if (same < Math.min(before.size, cur.castles.length) * 0.5) { archived = h; h = null; }
  }
  if (!h) prevCastles = null; // fresh history: seed from the current captures
  if (!h) h = { v: 1, league: LEAGUE, source: SOURCE, updated: '', first: t, events_trimmed: 0, snapshots: [], events: [] };
  h.league = LEAGUE; h.updated = iso(nowMs);

  // events
  const key = new Set(h.events.map(e => e.i + '|' + e.t));
  const lastTo = new Map();
  for (const e of [...h.events].sort((a, b) => tms(a.t) - tms(b.t))) lastTo.set(e.i, e.to);
  const prevBy = new Map((prevCastles || []).map(c => [c.index, c]));
  let added = 0;
  for (const c of cur.castles) {
    if (!c.captured || !c.faction) continue;
    const p = prevBy.get(c.index);
    if (p && p.captured === c.captured && p.faction === c.faction) continue;
    if (key.has(c.index + '|' + c.captured)) continue;
    const from = p ? p.faction : (lastTo.has(c.index) ? lastTo.get(c.index) : null);
    h.events.push({ t: c.captured, i: c.index, from: from == null ? null : from, to: c.faction, x: c.block_x, y: c.block_y });
    key.add(c.index + '|' + c.captured); added++;
  }
  h.events.sort((a, b) => tms(a.t) - tms(b.t) || a.i - b.i);
  if (h.events.length > MAX_EVENTS) { const cut = h.events.length - MAX_EVENTS; h.events.splice(0, cut); h.events_trimmed += cut; }

  // snapshot (deduped by last_update)
  const s = summary(cur.castles);
  const snap = { t, counts: s.counts, strength: s.strength, commanders: s.commanders, holders: s.holders,
    contested: s.contested, attack: s.attack, blood: s.blood };
  if (Object.keys(s.flags).length) snap.flags = s.flags;
  const at = h.snapshots.findIndex(x => x.t === t);
  if (at >= 0) h.snapshots[at] = snap; else h.snapshots.push(snap);
  h.snapshots.sort((a, b) => tms(a.t) - tms(b.t));
  h.snapshots = thin(h.snapshots);
  if (!h.first || tms(h.first) > tms(h.snapshots[0].t)) h.first = h.snapshots[0].t;
  return { hist: h, added, archived };
}

/* ---------- network ---------- */
async function download(prev) {
  if (process.env.CASTLE_SAMPLE) return { status: 200, json: JSON.parse(fs.readFileSync(process.env.CASTLE_SAMPLE, 'utf8')), etag: '', lm: '' };
  const hd = { 'User-Agent': UA, Accept: 'application/json' };
  const http = prev && isObj(prev.http) ? prev.http : {};
  if (http.etag) hd['If-None-Match'] = http.etag;
  if (http.last_modified) hd['If-Modified-Since'] = http.last_modified;
  const r = await fetch(URL, { headers: hd, signal: AbortSignal.timeout(20000) });
  if (r.status === 304) return { status: 304 };
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const text = await r.text();
  if (text.length > 5e6) throw new Error('answer too large');
  let json;
  try { json = JSON.parse(text); } catch { throw new Error('answer is not JSON'); }
  return { status: 200, json, etag: r.headers.get('etag') || '', lm: r.headers.get('last-modified') || '' };
}

function setOutput(changed) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  console.log('changed=' + changed);
}

async function main() {
  const now = process.env.CASTLE_NOW ? Date.parse(process.env.CASTLE_NOW) : Date.now();
  const prevC = read('castles.prev.json');
  const prevCastles = prevC && Array.isArray(prevC.castles) && prevC.league === LEAGUE
    ? prevC.castles.map(castle).filter(Boolean) : null;
  let prevH = null;
  if (fs.existsSync('castles-history.prev.json') && fs.statSync('castles-history.prev.json').size > 0) {
    prevH = read('castles-history.prev.json');
    if (!cleanHistory(prevH)) throw new Error('the previous castles-history.json could not be read; not publishing so the history is not lost');
  }
  // the network/answer part never fails the job (GGG down for a while is normal): it just publishes nothing
  let got, cur;
  try {
    got = await download(prevC);
    if (got.status === 304) { console.log('304 Not Modified'); return setOutput(false); }
    cur = normalise(got.json);
  } catch (e) {
    console.log(`::warning::castle API not used this run: ${e.message}`);
    return setOutput(false);
  }
  const same = prevC && prevC.league === LEAGUE && prevC.last_update === cur.last_update && cur.last_update &&
    JSON.stringify(prevCastles) === JSON.stringify(cur.castles);
  if (same) { console.log('unchanged since', cur.last_update); return setOutput(false); }

  const res = update(prevH, cur, prevCastles, now);
  if (res.stale) { console.log('stale answer (last_update', cur.last_update, 'is older than the last snapshot): ignored'); return setOutput(false); }
  const s = summary(cur.castles);
  const out = { v: 1, league: LEAGUE, source: SOURCE, url: URL, fetched: iso(now), last_update: cur.last_update,
    summary: { counts: s.counts, strength: s.strength, commanders: s.commanders, holders: s.holders,
      contested: s.contested, attack: s.attack, blood: s.blood, flags: s.flags },
    http: { etag: got.etag || '', last_modified: got.lm || '' }, castles: cur.castles };
  if (res.archived && res.archived.snapshots.length) {
    const a = res.archived, name = `archive/castles-history-${slug(a.league || LEAGUE)}-${String(a.first || a.snapshots[0].t).slice(0, 10)}.json`;
    fs.mkdirSync('archive', { recursive: true });
    fs.writeFileSync(name, JSON.stringify(a));
    console.log('league reset / new map: previous history archived to', name);
  }
  // per-castle time series: never blocks the other files
  let ss = null, sInfo = '';
  try {
    let prevS = null, skip = fs.existsSync('castle-series.skip');
    if (!skip && fs.existsSync('castle-series.prev.json') && fs.statSync('castle-series.prev.json').size > 0) {
      prevS = read('castle-series.prev.json');
      if (!series.clean(prevS)) { skip = true; console.log('::warning::the previous castle-series.json could not be read: not writing it this run'); }
    }
    if (skip) sInfo = ', series skipped';
    else {
      const r = series.update(prevS, cur, { league: LEAGUE, source: SOURCE, nowMs: now, reset: !!res.archived,
        hist: res.hist, prevCastles, prevLastUpdate: prevC && prevC.last_update });
      if (r.stale) sInfo = ', series stale (kept)';
      else {
        if (r.archived && r.archived.t.length) {
          const a = r.archived, name = `archive/castle-series-${slug(a.league || LEAGUE)}-${String(a.first || iso(a.t[0] * 1000)).slice(0, 10)}.json`;
          fs.mkdirSync('archive', { recursive: true });
          fs.writeFileSync(name, JSON.stringify(a));
          console.log('league reset / new map: previous castle series archived to', name);
        }
        ss = series.serialise(r.series);
        sInfo = `, series ${r.series.t.length} columns${r.seeded ? ` (${r.seeded} seeded)` : ''} ${Math.round(ss.length / 1024)} KB`;
      }
    }
  } catch (e) {
    ss = null; sInfo = ', series failed';
    console.log('::warning::castle-series.json not updated this run: ' + e.message);
  }
  const hs = JSON.stringify(res.hist);
  if (hs.length > 8e6) throw new Error('castles-history.json grew too big (' + hs.length + ' bytes)');
  if (hs.length > 1.5e6) console.log('::warning::castles-history.json is ' + Math.round(hs.length / 1024) + ' KB');
  fs.writeFileSync('castles.json', JSON.stringify(out));
  fs.writeFileSync('castles-history.json', hs);
  if (ss) fs.writeFileSync('castle-series.json', ss);
  console.log(`castles ${cur.castles.length}, last_update ${cur.last_update}, counts ${JSON.stringify(s.counts)}, ` +
    `new events ${res.added}, snapshots ${res.hist.snapshots.length}, events ${res.hist.events.length}, history ${Math.round(hs.length / 1024)} KB${sInfo}`);
  setOutput(true);
}

if (require.main === module) main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
module.exports = { normalise, summary, update, thin, cleanHistory, castle, LEAGUE, URL };
