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
