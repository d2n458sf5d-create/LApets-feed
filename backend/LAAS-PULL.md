# LA City (LA Animal Services) daily pull — how it works

The six City of Los Angeles Animal Services shelters have no live feed
and the shelters never send us anything. Instead, LApets reads the
shelters' **public Adopt-a-Pet listings** every day. No API key, no
login, no credential, and nobody at the shelters has to do anything.
Same pattern as `backend/pull-apple-valley.mjs` (see
`APPLE-VALLEY-PULL.md`); the two pullers share the card parser, the
detail-page parser, and the age helpers — keep them in sync.

## Source

The six shelters (Adopt-a-Pet IDs 71905–71910):

| Shelter | Adopt-a-Pet ID | Feed label (`sh`) | Org name on Adopt-a-Pet (`awoName`) |
|---|---|---|---|
| North Central | 71905 | North Central | North Central Animal Care Center - Los Angeles Animal Services |
| South LA | 71906 | South LA | South L.A. Animal Care Center - Los Angeles Animal Services |
| West LA | 71907 | West LA | West L.A. Animal Care Center - Los Angeles Animal Services |
| East Valley | 71908 | East Valley | East Valley Animal Care Center - Los Angeles Animal Services |
| West Valley | 71909 | West Valley | West Valley Animal Care Center - Los Angeles Animal Services |
| Harbor | 71910 | Harbor | Harbor Animal Care Center - Los Angeles Animal Services |

Note "South L.A." and "West L.A." carry periods in the org name; the
feed label is the short form without them.

- Fetched with a normal browser user-agent, paginated (`?page=1…`, 9
  shelter pets per page — each page also shows ~3 "nearby" pets from
  other organisations — ~137 pages across the six shelters, ~1,200 pets
  as of Dec 5, 2026).
- Each pet's detail page (`https://www.adoptapet.com/pet/<id>-…`) is
  fetched once, only for pets we have never seen before. It gives:
  species, breed, exact age, sex, color, size, weight, Pet ID, and the
  main photo (`og:image`, a `pet-uploads.adoptapet.com` URL).
- Every animal in the app links back to its official Adopt-a-Pet listing
  (`u` field).

## What is never guessed

- **Intake date:** Adopt-a-Pet does not publish intake dates. Every LAAS
  animal gets `"in": null` and shows "Intake date not listed" in the
  app. The "Posted … ago" date on an Adopt-a-Pet page is a *listing*
  date, not an intake date, and is never used as one. `firstSeen` (the
  date we first saw the animal) is recorded separately on new animals.
- **Age / size / weight / breed / sex:** only what the shelter publishes
  on the detail page. A new animal's age is its exact age where the
  shelter publishes one ("2 years old, Young") and its age group only
  where it does not ("Adult", "Puppy", "Kitten", "Senior") — no months
  or years are invented.
- **Species:** dogs/cats carry a `species` JSON field on the detail
  page. Other animals (rabbits, guinea pigs, birds, reptiles, hamsters)
  do not — for those, the "My basic info" block starts with "Species X"
  instead of "Breed X", and that value is used as the species (and as
  the breed, matching the card). They map to type `other` in the feed.
- **Organisation:** a shelter page also surfaces ~3 "nearby" pets from
  other shelters/rescues per page. A pet is kept only if its detail
  page says it is listed by that shelter's org name (see table above).
- **Feed IDs:** LAAS Pet IDs are A-numbers in the same format as LA
  County DACC A-numbers, so feed IDs are prefixed `"LA" + Adopt-a-Pet
  id` (e.g. `LA50218051`) to avoid collisions. The raw LAAS Pet ID is
  stored in `sn`. DACC animals keep their bare A-number IDs.

## How to run it

```sh
cd <LApets-feed repo>
node backend/pull-laas.mjs              # writes backend/laas.json (all six shelters)
node backend/pull-laas.mjs --shelter "West Valley"   # one shelter only, merges into laas.json
node backend/pull.mjs --out=animals.json  # merges it into the live feed
```

First run takes ~35 minutes if done as one process (~137 list pages at
1s apart + one detail fetch per new pet at ~1s apart, plus retries for
empty renders). Daily runs after that fetch detail pages only for new
animals (tens per day, ~1 minute).

**Run it one shelter at a time for the first build** (or after a bad
run): a long-running Node process degrades after ~800-900 sequential
Adopt-a-Pet fetches (Dec 5, 2026: the first full run stalled, then
timed out, on detail fetches while curl and a fresh Node process
fetched the same URLs in ~1s). One shelter is ~150-270 fetches, well
under that threshold. Each `--shelter` run merges into the existing
`laas.json`, replacing only that shelter's animals and keeping the
other five shelters' records untouched, so progress is saved after
every shelter. The daily GitHub workflow runs the six shelters as six
separate steps for the same reason; a full single-process run is fine
for daily incremental updates (few new fetches).

## Fail-safe

- The script writes to a temp file and renames it into place. Any fetch
  failure, an empty first page, or fewer than 500 animals parsed across
  the six shelters exits non-zero and **leaves the last good `laas.json`
  untouched**.
- The daily GitHub workflow (`daily-pull.yml`) runs this before the feed
  pull with `|| echo …` — if it fails, the feed pull still runs with
  the last good LAAS file, and the previous `animals.json` stays live.
- A pet whose detail page fails to fetch is skipped for that run only and
  picked up the next day; nothing about it is invented.
- Adopt-a-Pet sometimes serves a bare app shell with no pet data (the
  render payload never arrives). The puller retries those pages twice
  with backoff (5s, then 15s); if a page still renders nothing, the pet
  is skipped this run rather than recorded with a wrong type and no
  photo — a missing animal is better than a broken record.
- Every fetch has a 30s timeout and uses a fresh connection
  (`Connection: close`): without the timeout a hung connection blocks
  on undici's ~5min default, and without the fresh connection the
  keep-alive pool goes stale after hundreds of fetches and then hangs
  every request (Dec 5: the first full run stalled for 15 min per pet
  while curl on the same URLs returned in ~1s).

## Files

- `backend/pull-laas.mjs` — the puller (Node 22, no dependencies).
- `backend/laas.json` — the output: `{ asOf, note, animals[] }`.
  Animal records use the exact feed format (`i, n, t, b, s, al, ag, sg,
  sl, c, sh, st, sk, in, d, wl, k, p, u, sn, bk`, plus `firstSeen`).
- `backend/pull.mjs` — merges this file into `animals.json` and recomputes
  waiting days from the stored intake dates. It never sets an intake date.
