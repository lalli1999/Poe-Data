# Poe Data

Hourly Path of Exile 2 price snapshot for **PoE 2 Helper** (a personal desktop app).

- A GitHub Actions job (`.github/workflows/collector.yml`, script `fetch.js`) fetches poe.ninja's public PoE 2 economy
  overviews once an hour, politely (descriptive User-Agent, ETags, sequential requests, timeouts) — so the desktop app
  never calls poe.ninja directly, as poe.ninja's API docs ask of desktop apps.
- The result is published to the `data` branch as `prices.json` (one commit, replaced every hour).
- `history.json` on the same branch is a compact rolling price history built from the same answers (`history.js`, no
  extra requests): one closing price + volume per item per UTC day for 120 days, and hourly prices for the last 48 hours
  for currency and the 150 most traded exchange items. Each run carries the previous file forward; a new item is seeded
  from poe.ninja's 7-day sparkline. Values are in Exalted Orbs; `div` holds the Divine Orb price for each day.
- Prices come from [poe.ninja](https://poe.ninja). poe.ninja is not affiliated with or endorsed by Grinding Gear Games.

## Conquerors of Wraeclast castle war

The same collector (script `castles.js`) records the state of the league's castle war
every 15 minutes from **Grinding Gear Games' official, public Conquerors of Wraeclast API**
(`https://web.poecdn.com/api/endgame-castles/Conquerors%20of%20Wraeclast`, announced at
[pathofexile2.com/news/13210](https://pathofexile2.com/news/13210)). It makes one request per run with a descriptive
User-Agent, `If-None-Match` / `If-Modified-Since` and a 20 s timeout, never retries, and publishes nothing when the
answer is unchanged, stale, malformed or missing (the last good files stay in place). The castle data belongs to GGG.

- `castles.json` — the current state, as GGG publishes it (including the owning account, which GGG makes public):
  `{v:1, league, source, url, fetched, last_update, summary, http:{etag, last_modified}, castles:[...]}`
  - `castles[]`: `{index, block_x, block_y, captured (ISO or null), faction ("Ezomyte"|"Maraketh"|"Karui"|null),
    account ("Name#1234"|null), relative_strength (0..1), commanders, adjacent_castle_indices [index...], flags {...}}`,
    sorted by `index`; `flags` is kept verbatim (e.g. blood moon / under attack).
  - `summary`: `{counts, strength, commanders, holders, contested, attack, blood, flags}` — per faction: castles held,
    sum of `relative_strength`, commanders stationed, distinct accounts holding castles; then the number of castles
    with any flag set, with an attack-like flag (`attack|siege|contest|battle|assault` in the key), with a blood-moon
    flag, and a count per flag key. Castles with no owner are counted under `"none"`.
- `castles-history.json` — the war over the league, **without account names**:
  `{v:1, league, source, updated, first, events_trimmed, snapshots:[...], events:[...]}`
  - `snapshots[]`: `{t, counts, strength, commanders, holders, contested, attack, blood, flags?}` (as in `summary`;
    `t` = GGG's `last_update`, one snapshot per distinct `last_update`). Every snapshot is kept for 72 hours, then one
    per hour, and one per 6 hours beyond 14 days.
  - `events[]`: captures, `{t (capture time), i (castle index), from (previous faction, or null if unknown),
    to (faction), x, y (block)}`, oldest first, kept for the whole league. A capture is seen when a castle's
    `captured` time or faction changes between runs, so several captures of one castle within 15 minutes show as the
    last one only. The first run seeds one event per owned castle from its current capture (`from: null`).
- `castle-series.json` — **per-castle time series** for the whole league, columnar and compact, **without account
  names** (`series.js`):
  ```
  {v:1, league, source, updated, first,
   factions: ["Ezomyte","Maraketh","Karui"],   // faction code = position in this list (new names are appended)
   flagKeys: ["UnderAttack", ...],             // flag bit b = flagKeys[b] (keys appended as first seen, never reordered)
   castles: [index...],                        // sorted
   xy: {index: [block_x, block_y]},
   t:  [epoch seconds...],                     // GGG's last_update per column, oldest first
   s:  {index: [relative_strength * 1000 (int) | null, ...]},   // same length as t
   c:  {index: [commanders | null, ...]},
   f:  {index: [faction code | null (unowned or unknown), ...]},
   fl: {index: [flag bitmask (0 = none) | null, ...]}}
  ```
  Value of castle `i` at time `t[j]` is `s[i][j]`, `c[i][j]`, ...; `null` = not known for that column. One column per
  distinct `last_update` (same dedupe as the history). Retention, from the newest column: every column for 7 days,
  then the newest per UTC hour up to 30 days, then the newest per 6 hours; above 2.5 MB the oldest part is coarsened
  further (12 h, then daily) and only as a last resort the oldest columns dropped (about 1.4 MB after 30 days and
  1.7 MB after 90 days of 15-minute data for 99 castles; ~300 KB gzipped). Seeded on 2026-12-17 from the existing
  history: faction-only columns (s, c, fl = null) at each history snapshot time, rebuilt backwards from the capture
  events, plus one full column from the previous castles.json; strength, commanders and flags exist from then on.
  If the previous file cannot be loaded, the job leaves the published one in place (castles.json and the history
  still update). On a league reset the old file goes to `archive/castle-series-<league>-<first day>.json`.
- On a league reset (the war clock jumps back more than 6 hours, or most castle indices change) the old history is
  kept in `archive/castles-history-<league>-<first day>.json` (and `archive/castle-series-...`) and new ones start.
- Both jobs write the same `data` branch: `publish.sh` starts from the current branch and only replaces the job's own
  files, and its push uses `--force-with-lease` (rebuilt and retried if the branch moved), so neither wipes the other's
  files.

## Drop sources (`drops.json`, on `main`)

Where each priced item drops in PoE 2 1.0, researched by hand from patch notes, poe2db and 1.0 guides (not from
poe.ninja, whose categories are groupings: Omen of Light is listed under "Ritual" but drops from Abyss). It is a
static file, edited when the research is corrected; nothing scrapes it. Format, v1:

```
{"v":1,"asOf":"YYYY-MM-DD","items":{"<name, lowercase letters and digits only>":[source, confidence, type, details, link]}}
```

confidence is `v` (two sources agree, one from 1.0), `r` (one source or only pre-1.0 sources) or `u` (inference);
type is mechanic, boss, world, league, craft or vendor. Drop rates are never official. PoE 2 Helper reads this file
at most every 12 hours and checks every field before using it.

## How collection runs (`collector.yml`, `collector.sh`)

GitHub's `schedule` trigger is best effort and was skipping most runs (a 15-minute cron that never fired in five hours,
an hourly one that fired twice in a day), so the timing is done by the job itself:

- One collector job loops for about 5 h 40 min (`bash collector.sh loop`): a castle round every 15 minutes and a price
  round every 60 minutes. Each round runs in a fresh temporary folder with a time limit (3 / 8 min), keeps all of the
  scripts' politeness (User-Agent, ETags, sequential requests, timeouts, no retries after a 429), and a failed round
  (network error, bad answer, publish conflict) is logged as a warning and the loop carries on.
- When the loop has run to its end, the job starts the next collector run itself (`workflow_dispatch` through the REST
  API with the workflow's own `GITHUB_TOKEN`), so collection is continuous. The new run waits for the old one to
  finish (concurrency group `collector`, never cancelled). If the new run's first price round would come less than
  45 minutes after the last published prices, it waits until then.
- A schedule every 2 hours is only a backstop: its run starts a collector if no other collector run is running or
  queued (checked through the REST API), and otherwise exits within seconds.
- `castles.yml` and `prices.yml` are manual-only utilities that run one round (`bash collector.sh castles|prices`).
- Test: dispatch `collector.yml` with `test: true` (3-minute loop, castles every minute, one price round); it then
  hands over to a normal run. Locally, `LOOP_MINUTES`, `CASTLE_EVERY`, `PRICE_EVERY` (minutes, decimals allowed) and
  `COLLECTOR_CASTLES_CMD` / `COLLECTOR_PRICES_CMD` (mock commands) shorten the loop.

**Load and usage policy.** This is a public repository and the work is light: one request of about 22 KB to GGG's
public castle API every 15 minutes (with `If-None-Match`, usually a few KB or a 304) and one hourly pass over
poe.ninja's overviews (about 25 sequential requests with ETags) — the same rate as the original cron schedules, just
run reliably. The runner mostly sleeps between rounds; one job runs at a time. The data is published for a desktop app
so that the app itself never calls these services. If GitHub ever disables the backstop schedule (GitHub turns off
scheduled workflows in public repositories after 60 days without activity), dispatch `collector.yml` once by hand to
restart the chain.
