# Poe Data

Hourly Path of Exile 2 price snapshot for **PoE 2 Helper** (a personal desktop app).

- A GitHub Actions job (`.github/workflows/prices.yml`, script `fetch.js`) fetches poe.ninja's public PoE 2 economy
  overviews once an hour, politely (descriptive User-Agent, ETags, sequential requests, timeouts) — so the desktop app
  never calls poe.ninja directly, as poe.ninja's API docs ask of desktop apps.
- The result is published to the `data` branch as `prices.json` (one commit, replaced every hour).
- `history.json` on the same branch is a compact rolling price history built from the same answers (`history.js`, no
  extra requests): one closing price + volume per item per UTC day for 120 days, and hourly prices for the last 48 hours
  for currency and the 150 most traded exchange items. Each run carries the previous file forward; a new item is seeded
  from poe.ninja's 7-day sparkline. Values are in Exalted Orbs; `div` holds the Divine Orb price for each day.
- Prices come from [poe.ninja](https://poe.ninja). poe.ninja is not affiliated with or endorsed by Grinding Gear Games.

## Conquerors of Wraeclast castle war

A second job (`.github/workflows/castles.yml`, script `castles.js`) records the state of the league's castle war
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
- On a league reset (the war clock jumps back more than 6 hours, or most castle indices change) the old history is
  kept in `archive/castles-history-<league>-<first day>.json` and a new one starts.
- Both jobs write the same `data` branch: `publish.sh` starts from the current branch and only replaces the job's own
  files, and both workflows share the concurrency group `data-branch`, so neither wipes the other's files.
