# Poe Data

Hourly Path of Exile 2 price snapshot for **PoE 2 Helper** (a personal desktop app).

- A GitHub Actions job (`.github/workflows/prices.yml`, script `fetch.js`) fetches poe.ninja's public PoE 2 economy
  overviews once an hour, politely (descriptive User-Agent, ETags, sequential requests, timeouts) — so the desktop app
  never calls poe.ninja directly, as poe.ninja's API docs ask of desktop apps.
- The result is published to the `data` branch as `prices.json` (one commit, replaced every hour; no growing history).
- Prices come from [poe.ninja](https://poe.ninja). poe.ninja is not affiliated with or endorsed by Grinding Gear Games.
