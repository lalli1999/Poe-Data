// Fetches poe.ninja's public PoE 2 economy overviews once per run and writes prices.json for PoE 2 Helper.
// Runs hourly in GitHub Actions: one polite client (descriptive User-Agent, ETag/If-None-Match, sequential, timeouts),
// so the desktop app never calls poe.ninja itself — as poe.ninja's API docs ask of desktop apps.
const fs = require('fs');
const NINJA = 'https://poe.ninja/poe2/api/economy';
const UA = 'PoE2Helper-prices/1.0 (hourly GitHub Actions job for a personal desktop app; contact: github.com/lalli1999)';
const EXT = ['Currency','Fragments','Abyss','UncutGems','LineageSupportGems','Essences','SoulCores','Idols','Runes','Ritual','Expedition','Delirium','Breach','Verisium','Forgemarks'];
const STT = ['UniqueWeapons','UniqueArmours','UniqueAccessories','UniqueFlasks','UniqueCharms','UniqueJewels','UniqueSanctumRelics','UniqueTablets','PrecursorTablets'];
const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const raw = read('raw.json') || {};
const wait = ms => new Promise(r => setTimeout(r, ms));
let changed = 0, failed = 0;
async function ninja(url) {
  const h = { 'User-Agent': UA, Accept: 'application/json' };
  const old = raw[url];
  if (old && old.etag) h['If-None-Match'] = old.etag;
  const r = await fetch(url, { headers: h, signal: AbortSignal.timeout(20000) });
  if (r.status === 304 && old) return old.json;
  if (r.status === 429) throw Object.assign(new Error('rate limited'), { stop: true });
  if (!r.ok) throw new Error(url + ' -> ' + r.status);
  const j = await r.json();
  raw[url] = { etag: r.headers.get('etag') || '', json: j };
  changed++;
  return j;
}
function norm(league, ex, st) {
  let divEx = 0, chaosPerDiv = 0; const items = [];
  for (const [type, j] of ex) {
    if (!j || !Array.isArray(j.lines)) continue;
    const R = (j.core && j.core.rates) || {};
    if (R.exalted) divEx = R.exalted; if (R.chaos) chaosPerDiv = R.chaos;
    const meta = new Map((j.items || []).map(i => [i.id, i])); const k = R.exalted || divEx || 1;
    for (const l of j.lines) {
      const m = meta.get(l.id); if (!m || typeof l.primaryValue !== 'number') continue;
      const sp = l.sparkline && Array.isArray(l.sparkline.data) ? l.sparkline.data.slice(-7) : null;
      items.push({ id: String(l.id), n: String(m.name), c: type, v: +(l.primaryValue * k).toPrecision(4),
        ch: l.sparkline && typeof l.sparkline.totalChange === 'number' ? +l.sparkline.totalChange.toFixed(1) : null,
        vol: typeof l.volumePrimaryValue === 'number' ? +l.volumePrimaryValue.toPrecision(3) : null, sp,
        img: /^https:\/\//.test(m.image || '') ? m.image : undefined });
    }
  }
  if (!divEx) throw new Error('no exchange rates in the answers');
  const chaosEx = chaosPerDiv ? divEx / chaosPerDiv : null;
  for (const [type, j] of st) {
    const L = j && (j.lines || j.items); if (!Array.isArray(L)) continue;
    for (const l of L) {
      const n = l.name || l.n; if (!n) continue; let v = null;
      if (typeof l.primaryValue === 'number') v = l.primaryValue * divEx;
      else if (typeof l.exaltedValue === 'number') v = l.exaltedValue;
      else if (typeof l.divineValue === 'number') v = l.divineValue * divEx;
      else if (typeof l.chaosValue === 'number' && chaosEx) v = l.chaosValue * chaosEx;
      if (v == null || !isFinite(v)) continue;
      const spo = l.sparkline || l.sparkLine || l.lowConfidenceSparkline;
      items.push({ id: String(l.id || l.detailsId || n), n: String(n), c: type, base: l.baseType ? String(l.baseType) : undefined,
        v: +v.toPrecision(4), ch: spo && typeof spo.totalChange === 'number' ? +spo.totalChange.toFixed(1) : null,
        vol: typeof l.listingCount === 'number' ? l.listingCount : (typeof l.count === 'number' ? l.count : null),
        sp: spo && Array.isArray(spo.data) ? spo.data.slice(-7) : null,
        img: /^https:\/\//.test(l.icon || l.image || '') ? (l.icon || l.image) : undefined,
        links: l.links || undefined, variant: l.variant ? String(l.variant) : undefined });
    }
  }
  return { when: new Date().toISOString(), league, divine: divEx, chaos: chaosEx, source: 'poe.ninja', items };
}
(async () => {
  const lg = await ninja(NINJA + '/leagues');
  const list = Array.isArray(lg) ? lg : (lg && (lg.leagues || lg.economyLeagues)) || [];
  const pick = list.find(x => x && !/hardcore|\bhc\b|ssf|standard|early access/i.test(x.name || x.displayName || '')) || list[0];
  const league = (pick && (pick.name || pick.id)) || 'Conquerors of Wraeclast';
  const q = encodeURIComponent(league), ex = [], st = [];
  for (const t of EXT) { try { ex.push([t, await ninja(`${NINJA}/exchange/current/overview?league=${q}&type=${t}`)]); } catch (e) { failed++; console.log('skip', t, e.message); if (e.stop) break; } await wait(500); }
  for (const t of STT) { try { st.push([t, await ninja(`${NINJA}/stash/current/item/overview?league=${q}&type=${t}`)]); } catch (e) { failed++; console.log('skip', t, e.message); if (e.stop) break; } await wait(500); }
  const db = norm(league, ex, st);
  const counts = {}; for (const i of db.items) counts[i.c] = (counts[i.c] || 0) + 1;
  console.log('league', league, 'items', db.items.length, 'changed answers', changed, 'failed', failed, JSON.stringify(counts));
  if (db.items.length < 50) throw new Error('too few items, keeping the old file');
  fs.writeFileSync('prices.json', JSON.stringify(db));
  fs.writeFileSync('raw.json', JSON.stringify(raw));
  // rolling history: carried forward from the last published history.json (no extra poe.ninja requests)
  let prev = null;
  if (fs.existsSync('history.prev.json') && fs.statSync('history.prev.json').size > 0) {
    prev = read('history.prev.json');
    if (!prev) throw new Error('the previous history.json could not be read; not publishing so the history is not lost');
  }
  const hist = require('./history.js').update(prev, db, Date.now());
  const hs = JSON.stringify(hist);
  if (hs.length > 8e6) throw new Error('history.json grew too big (' + hs.length + ' bytes)');
  fs.writeFileSync('history.json', hs);
  console.log('history', hist.days.length, 'days', hist.days[0], '..', hist.days[hist.days.length - 1], Object.keys(hist.items).length, 'items', hist.hours.length, 'hours', Object.keys(hist.hitems).length, 'hourly items', Math.round(hs.length / 1024), 'KB');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
