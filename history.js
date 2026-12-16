// Rolling price history for PoE 2 Helper (history.json on the data branch).
// Built only from what this job already downloads (poe.ninja's public economy overviews): no extra requests.
//   - one point per item per UTC day (the last hourly run of that day = the day's close), kept for MAX_DAYS days
//   - one point per hour for the last MAX_HOURS hours, for currency + the most traded exchange items
//   - a new item (or a fresh file) is seeded from poe.ninja's 7-day sparkline, which is in Divine terms:
//       price_ex(day i) = v_now * r_item(i) / r_exalted(i), with r(i) = (1 + s_i/100) / (1 + s_last/100)
// Shape (v:1):
//   {v, league, start, when, days:["YYYY-MM-DD"...], div:[ex per divine], chaos:[ex per chaos],
//    items:{id:[[price ex|null...],[volume|null...]]}, hours:[epoch hour], hdiv:[...], hitems:{id:[price ex|null...]}}
// Arrays in items/div/chaos are aligned with days; hdiv/hitems with hours. Values are rounded to 4 significant digits.
'use strict';
const MAX_DAYS = 120, MAX_HOURS = 48, HOURLY_TOP = 150;
// first day of each league (UTC); used for "days since league start" in the app
const STARTS = { 'Conquerors of Wraeclast': '2026-12-11', 'HC Conquerors of Wraeclast': '2026-12-11' };
const DAY = 864e5;
const dayStr = t => new Date(t).toISOString().slice(0, 10);
const r4 = x => (typeof x === 'number' && isFinite(x) && x >= 0) ? +x.toPrecision(4) : null;
const r3 = x => (typeof x === 'number' && isFinite(x) && x >= 0) ? +x.toPrecision(3) : null;
const isStash = c => /^Unique|^PrecursorTablets$/.test(String(c || ''));
const nulls = n => new Array(n).fill(null);

/* a previous file is only carried forward if it has the expected shape; bad entries are dropped, not trusted */
function clean(h) {
  if (!h || typeof h !== 'object' || h.v !== 1 || !Array.isArray(h.days)) return null;
  const n = h.days.length;
  if (n > 400 || !h.days.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) return null;
  const arr = (a, len) => Array.isArray(a) && a.length === len ? a.map(x => (typeof x === 'number' && isFinite(x) && x >= 0 ? x : null)) : nulls(len);
  const out = { v: 1, league: String(h.league || ''), start: String(h.start || ''), when: String(h.when || ''), days: h.days.slice(),
    div: arr(h.div, n), chaos: arr(h.chaos, n), items: {}, hours: [], hdiv: [], hitems: {} };
  if (h.items && typeof h.items === 'object') for (const [k, v] of Object.entries(h.items)) {
    if (Array.isArray(v) && Array.isArray(v[0]) && v[0].length === n) out.items[k] = [arr(v[0], n), arr(v[1], n)];
  }
  if (Array.isArray(h.hours) && h.hours.every(x => Number.isInteger(x)) && h.hours.length <= 400) {
    const m = h.hours.length;
    out.hours = h.hours.slice(); out.hdiv = arr(h.hdiv, m);
    if (h.hitems && typeof h.hitems === 'object') for (const [k, v] of Object.entries(h.hitems)) if (Array.isArray(v) && v.length === m) out.hitems[k] = arr(v, m);
  }
  return out;
}

/* make the day axis end at `today` (adding empty days for missed runs) and reach back to `first` if earlier */
function alignDays(h, today, first) {
  const add = (d, front) => {
    if (front) { h.days.unshift(d); h.div.unshift(null); h.chaos.unshift(null); for (const v of Object.values(h.items)) { v[0].unshift(null); v[1].unshift(null); } }
    else { h.days.push(d); h.div.push(null); h.chaos.push(null); for (const v of Object.values(h.items)) { v[0].push(null); v[1].push(null); } }
  };
  if (!h.days.length) add(today, false);
  // forward to today (a gap means the job did not run that day)
  for (let t = Date.parse(h.days[h.days.length - 1]) + DAY; t <= Date.parse(today); t += DAY) add(dayStr(t), false);
  // backward to the first seeded day (fresh file or new data from the sparkline)
  if (first) for (let t = Date.parse(h.days[0]) - DAY; t >= Date.parse(first); t -= DAY) add(dayStr(t), true);
  // the file never goes back in time: if "today" is before the last stored day (clock skew), use the last day
}
function trimDays(h) {
  const cut = h.days.length - MAX_DAYS;
  if (cut > 0) {
    h.days.splice(0, cut); h.div.splice(0, cut); h.chaos.splice(0, cut);
    for (const v of Object.values(h.items)) { v[0].splice(0, cut); v[1].splice(0, cut); }
  }
  // items that have had no price for the whole window are dropped
  for (const [k, v] of Object.entries(h.items)) if (!v[0].some(x => x != null)) delete h.items[k];
}
const ratio = (sp, i) => {
  const s = sp[i], last = sp[sp.length - 1];
  return typeof s === 'number' && typeof last === 'number' && 1 + last / 100 > 0 && 1 + s / 100 > 0 ? (1 + s / 100) / (1 + last / 100) : null;
};

/**
 * update(prev, db, now) -> new history object
 * prev: last history.json (or null for a fresh start), db: the prices.json object just built, now: ms timestamp
 */
function update(prev, db, now) {
  now = now || Date.now();
  const today = dayStr(now);
  let h = clean(prev);
  if (h && h.league !== db.league) h = null; // a new league starts a new history
  if (h && h.days.length && h.days[h.days.length - 1] > today) h = null; // clock went backwards: start over rather than corrupt
  if (!h) h = { v: 1, league: db.league, start: '', when: '', days: [], div: [], chaos: [], items: {}, hours: [], hdiv: [], hitems: {} };
  h.league = db.league; h.start = STARTS[db.league] || h.start || ''; h.when = new Date(now).toISOString();

  const items = db.items.filter(i => i && typeof i.v === 'number' && isFinite(i.v) && i.v >= 0 && i.id != null);
  const exI = items.find(i => i.id === 'exalted' && !isStash(i.c));
  const chI = items.find(i => i.id === 'chaos' && !isStash(i.c));
  // seed range: the earliest day any sparkline has data for (never before the league start)
  let firstSeed = null;
  for (const i of items) if (Array.isArray(i.sp)) {
    const j = i.sp.findIndex(x => typeof x === 'number');
    if (j >= 0) { const d = dayStr(now - (i.sp.length - 1 - j) * DAY); if (!firstSeed || d < firstSeed) firstSeed = d; }
  }
  if (firstSeed && h.start && firstSeed < h.start) firstSeed = h.start;
  // only reach back if the stored history does not cover those days yet (fresh file, or the very first runs)
  if (firstSeed && h.days.length && firstSeed >= h.days[0]) firstSeed = null;
  alignDays(h, today, firstSeed);
  const n = h.days.length, ti = n - 1, idxOf = new Map(h.days.map((d, i) => [d, i]));

  // Divine and Chaos in Exalted: today's close and seeded past days.
  // reK: day index -> Exalted's Divine price on that day relative to now (from Exalted's sparkline)
  const reK = new Map(), spDay = (sp, i) => idxOf.get(dayStr(now - (sp.length - 1 - i) * DAY));
  h.div[ti] = r4(db.divine); h.chaos[ti] = r4(db.chaos);
  if (exI && Array.isArray(exI.sp)) for (let i = 0; i < exI.sp.length - 1; i++) {
    const k = spDay(exI.sp, i), re = ratio(exI.sp, i);
    if (k == null || re == null) continue;
    reK.set(k, re);
    if (h.div[k] == null) h.div[k] = r4(db.divine / re);
    if (chI && Array.isArray(chI.sp) && h.chaos[k] == null && db.chaos) { const rc = ratio(chI.sp, i); if (rc != null) h.chaos[k] = r4(db.chaos * rc / re); }
  }
  for (const it of items) {
    const id = String(it.id), cur = !isStash(it.c);
    let e = h.items[id];
    if (!e) e = h.items[id] = [nulls(n), nulls(n)];
    e[0][ti] = r4(it.v); e[1][ti] = r3(it.vol);
    if (!Array.isArray(it.sp) || it.sp.length < 2) continue;
    for (let i = 0; i < it.sp.length - 1; i++) {
      const k = spDay(it.sp, i);
      if (k == null || e[0][k] != null || typeof it.sp[i] !== 'number') continue;
      let v = null;
      if (cur && id === 'divine') v = h.div[k];
      else if (cur && id === 'exalted') v = 1;
      else { const ri = ratio(it.sp, i), re = reK.get(k); if (ri != null && re != null) v = it.v * ri / re; }
      e[0][k] = r4(v);
    }
  }
  trimDays(h);

  // hourly points: currency + the most traded exchange items
  const hour = Math.floor(now / 36e5);
  if (h.hours.length && h.hours[h.hours.length - 1] > hour) { h.hours = []; h.hdiv = []; h.hitems = {}; }
  const pick = items.filter(i => !isStash(i.c) && (i.c === 'Currency' || typeof i.vol === 'number'))
    .sort((a, b) => (b.c === 'Currency') - (a.c === 'Currency') || (b.vol || 0) - (a.vol || 0));
  const sel = new Set(pick.filter(i => i.c === 'Currency').map(i => String(i.id)));
  let extra = 0;
  for (const i of pick) { if (extra >= HOURLY_TOP) break; if (i.c !== 'Currency' && !sel.has(String(i.id))) { sel.add(String(i.id)); extra++; } }
  if (!h.hours.length || h.hours[h.hours.length - 1] !== hour) {
    h.hours.push(hour); h.hdiv.push(null); for (const v of Object.values(h.hitems)) v.push(null);
  }
  const m = h.hours.length, hi = m - 1;
  for (const k of Object.keys(h.hitems)) if (!sel.has(k)) delete h.hitems[k];
  const byId = new Map(items.map(i => [String(i.id), i]));
  for (const k of sel) { if (!h.hitems[k]) h.hitems[k] = nulls(m); h.hitems[k][hi] = r4(byId.get(k).v); }
  h.hdiv[hi] = r4(db.divine);
  // keep only the last MAX_HOURS hours
  const keep = h.hours.findIndex(x => x > hour - MAX_HOURS);
  if (keep > 0) { h.hours.splice(0, keep); h.hdiv.splice(0, keep); for (const v of Object.values(h.hitems)) v.splice(0, keep); }
  return h;
}

module.exports = { update, clean, MAX_DAYS, MAX_HOURS, STARTS };
