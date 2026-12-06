// LApets — daily LA City (LA Animal Services) pull.
// Node 22, no dependencies. Run: node backend/pull-laas.mjs [--out backend/laas.json]
//   or, for one shelter only: node backend/pull-laas.mjs --shelter "West Valley"
//   (label, or Adopt-a-Pet id 71905-71910). A single-shelter run merges
//   into the existing laas.json, replacing only that shelter's animals
//   and keeping the other five shelters' records untouched.
//
// Why single-shelter runs exist: a long-running Node process degrades
// after ~800-900 sequential Adopt-a-Pet fetches (Dec 5, 2026: the first
// full run stalled, then timed out, on detail fetches while curl and a
// fresh Node process fetched the same URLs in ~1s). One shelter is
// ~150-270 fetches, well under that threshold. The daily GitHub workflow
// still runs the full pull — after the first build, daily runs fetch
// detail pages only for genuinely new animals (tens per day), so they
// stay far under the threshold too. Use --shelter to (re)build the
// initial file, or to re-pull one shelter after a bad run.
//
// What it does:
//  1. Fetches the PUBLIC Adopt-a-Pet shelter pages for the six City of Los
//     Angeles Animal Services shelters (IDs 71905-71910), paginated, 9
//     shelter pets per page (each page also shows ~3 "nearby" pets from
//     other organisations), with a browser user-agent. No API key, no
//     login, no credential of any kind, and the shelters are never asked
//     for anything: we read the same public listings anyone can open.
//     Same pattern as backend/pull-apple-valley.mjs.
//  2. For each pet it keeps the record already in laas.json.
//  3. For a genuinely new pet it fetches that pet's public Adopt-a-Pet
//     detail page once and takes only what the shelter publishes there:
//     species, breed, exact age, sex, color, size, Pet ID, and the main
//     photo (og:image). The intake date is set to null — NEVER guessed
//     (the "Posted … ago" date on the page is a listing date, not an
//     intake date) — so a new animal shows "Intake date not listed" in
//     the app, and its firstSeen date is recorded separately.
//     A pet is kept ONLY if the detail page's organisation (awoName)
//     matches the shelter being pulled — the ~3 "nearby" pets on each
//     list page belong to other shelters/rescues and are skipped.
//  4. Pets no longer listed are dropped from the file (the app itself
//     keeps a saved dropped animal in Saved, flagged gone — that is the
//     app's job, not this file's).
//  5. Writes backend/laas.json atomically (temp file + rename).
//     A failed pull NEVER overwrites the last good file: any fetch failure,
//     an empty first page, or a suspiciously small total (< 500 animals
//     across the six shelters) exits non-zero and leaves the old file
//     untouched.
//
// Feed IDs are "LA" + the Adopt-a-Pet numeric id (e.g. LA50218051). The
// prefix is required: LAAS Pet IDs are A-numbers in the same format as
// LA County DACC A-numbers, and pull.mjs rejects duplicate feed IDs.
// The raw LAAS Pet ID is stored in `sn`.
//
// The daily GitHub workflow runs this BEFORE backend/pull.mjs, which merges
// laas.json into animals.json. Source of truth for the merge is this
// file's asOf date and note, carried into the feed as laasAsOf / laasNote.

import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const _argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < _argv.length; i++) {
  const a = _argv[i];
  if (!a.startsWith("--")) continue;
  const eq = a.indexOf("=");
  if (eq !== -1) args[a.slice(2, eq)] = a.slice(eq + 1);
  else if (i + 1 < _argv.length && !_argv[i + 1].startsWith("--")) args[a.slice(2)] = _argv[++i];
  else args[a.slice(2)] = true;
}
const OUT = path.resolve(ROOT, args.out || "backend/laas.json");
const MAX_PAGES = Number(args["max-pages"] || 40); // per shelter; 9 shelter pets per page
const PAGE_SLEEP_MS = 1000;
const DETAIL_SLEEP_MS = 1000;
const MIN_ANIMALS = 500; // refuse to overwrite the last good file with a truncated parse (six shelters, ~1,200 expected)
const MIN_ANIMALS_SINGLE = 50; // per-shelter floor for --shelter runs (one shelter, ~150-270 expected)
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...m) => console.log(new Date().toISOString(), ...m);
const TODAY = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
const TODAY_ISO = `${TODAY.getFullYear()}-${String(TODAY.getMonth() + 1).padStart(2, "0")}-${String(TODAY.getDate()).padStart(2, "0")}`;
const LA_MIDNIGHT = new Date(`${TODAY_ISO}T12:00:00`);

// The six LA Animal Services shelters. `org` is the exact organisation
// name Adopt-a-Pet publishes on each pet's detail page (awoName) — the
// org filter is matched against this string verbatim. Note "South L.A."
// and "West L.A." carry periods; the feed shelter label (`sh`) is the
// short form without them.
const SHELTERS = [
  { id: 71905, label: "North Central", org: "North Central Animal Care Center - Los Angeles Animal Services", url: "https://www.adoptapet.com/shelter/71905-north-central-animal-care-center-los-angeles-animal-services-los-angeles-california" },
  { id: 71906, label: "South LA", org: "South L.A. Animal Care Center - Los Angeles Animal Services", url: "https://www.adoptapet.com/shelter/71906-south-la-animal-care-center-los-angeles-animal-services-los-angeles-california" },
  { id: 71907, label: "West LA", org: "West L.A. Animal Care Center - Los Angeles Animal Services", url: "https://www.adoptapet.com/shelter/71907-west-la-animal-care-center-los-angeles-animal-services-los-angeles-california" },
  { id: 71908, label: "East Valley", org: "East Valley Animal Care Center - Los Angeles Animal Services", url: "https://www.adoptapet.com/shelter/71908-east-valley-animal-care-center-los-angeles-animal-services-van-nuys-california" },
  { id: 71909, label: "West Valley", org: "West Valley Animal Care Center - Los Angeles Animal Services", url: "https://www.adoptapet.com/shelter/71909-west-valley-animal-care-center-los-angeles-animal-services-chatsworth-california" },
  { id: 71910, label: "Harbor", org: "Harbor Animal Care Center - Los Angeles Animal Services", url: "https://www.adoptapet.com/shelter/71910-harbor-animal-care-center-los-angeles-animal-services-san-pedro-california" },
];

// --shelter filter: pull one shelter only and merge into the existing
// laas.json (other shelters' animals are carried over untouched). See
// the header note for why single-shelter runs exist.
const SHELTER_ARG = (args.shelter || "").toString().trim();
let ACTIVE_SHELTERS = SHELTERS;
if (SHELTER_ARG) {
  const norm = SHELTER_ARG.toLowerCase();
  ACTIVE_SHELTERS = SHELTERS.filter((s) => s.label.toLowerCase() === norm || String(s.id) === norm);
  if (ACTIVE_SHELTERS.length === 0) throw new Error(`--shelter "${SHELTER_ARG}" does not match a LAAS shelter (North Central, South LA, West LA, East Valley, West Valley, Harbor, or id 71905-71910)`);
}
const SINGLE_SHELTER = ACTIVE_SHELTERS.length === 1;

function daysBetween(iso) {
  if (!iso) return null;
  const d = new Date(iso + "T12:00:00");
  if (isNaN(d.getTime())) return null;
  return Math.max(0, Math.round((LA_MIDNIGHT - d) / 86400000));
}
function stripTags(s) {
  return s.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
}
async function fetchText(url, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      // 30s timeout: a hung connection must fail fast instead of
      // blocking on undici's ~5min default (one hung detail fetch
      // stalled the Dec 5 first run for 5 minutes).
      // Connection: close — undici's keep-alive pool goes stale after
      // hundreds of fetches and then hangs every request (Dec 5: the
      // LAAS run stalled for 15 min per pet while curl on the same
      // URLs returned in ~1s). A fresh connection per request is
      // slower but reliable; the daily run is not latency-sensitive.
      const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9", Connection: "close" }, signal: AbortSignal.timeout(30000) });
      if (r.ok) return await r.text();
      log(`fetch ${url} attempt ${i}: HTTP ${r.status}`);
    } catch (e) {
      log(`fetch ${url} attempt ${i} threw: ${e.message}`);
    }
    await sleep(2000 * i);
  }
  throw new Error(`could not fetch ${url} after ${attempts} attempts`);
}

// One shelter-list page -> [{ apId, url, name, breed, sex, ageShort }]
// Current Adopt-a-Pet markup (verified Dec 5, 2026): cards render as a
// text sequence [badge] | NAME | BREED | Sex, Age | City, CA. The old
// regexes (name">, breed">, <p class="truncate">) no longer match —
// keep this parser in sync with backend/pull-apple-valley.mjs, which
// uses the identical function. Sex/age may be absent (a pet with no
// published age renders an empty age span); name/breed are required.
function parseShelterPage(html) {
  const out = [];
  const blocks = html.split("pet-card--component");
  for (const b of blocks.slice(1)) {
    const href = (b.match(/data-testid="pet-card-link"[^>]*href="(https:\/\/www\.adoptapet\.com\/pet\/(\d+)-[^"]+)"/) || [])[1];
    const apId = (b.match(/data-testid="pet-card-link"[^>]*href="https:\/\/www\.adoptapet\.com\/pet\/(\d+)-/) || [])[1];
    if (!href || !apId) continue;
    const name = (b.match(/font-secondary! line-clamp-1[^>]*>([^<]+)</) || [])[1];
    const breed = (b.match(/class="font-bold truncate[^>]*>([^<]+)</) || [])[1];
    const sexAge = b.match(/<p class="truncate">\s*(Male|Female)\s*(?:<span[^>]*>(?:,\s*([^<]*))?<\/span>)?<\/p>/);
    out.push({
      apId,
      url: href.replace(/\\$/, ""),
      name: name ? stripTags(name) : null,
      breed: breed ? stripTags(breed) : null,
      sex: sexAge ? sexAge[1] : null,
      ageShort: sexAge && sexAge[2] ? sexAge[2].trim() : null,
    });
  }
  return out;
}

// "1 - 9 of 172 pets available" — HTML comments sit between the tokens.
function parsePageTotal(html) {
  const m = html.replace(/<!-- -->/g, "").match(/(\d+)\s*-\s*(\d+)\s*of\s*(\d+)\s*pets available/);
  return m ? { from: Number(m[1]), to: Number(m[2]), total: Number(m[3]) } : null;
}

// One pet detail page -> { species, photo, color, size, weightLbs, petId }
// Only what the shelter publishes on that page. No story-text parsing:
// the "~2 yrs old / 49 pounds" notes in the story are free text and are
// NOT used for age or weight.
// Species: dogs/cats carry a `species` JSON field; other animals (rabbits,
// guinea pigs, birds, reptiles) do not — for those, the "My basic info"
// block starts with "Species X" instead of "Breed X", and that value is
// used as the species (and as the breed, matching the card).
function parseDetailPage(html) {
  const speciesJson = (html.match(/\\"species\\":\\"(dog|cat|other)\\"/) || [])[1] || null;
  const photo = (html.match(/<meta property="og:image" content="([^"]+)"/) || [])[1] || null;
  const text = stripTags(html);
  const info = (text.match(/My basic info (.*?) My story/) || [])[1] || "";
  const field = (label) => {
    // "Breed X Age Y Sex Z Color C Size S Weight W Pet ID N" (cats have
    // "Hair Length" instead of Size/Weight; some fields are "Not listed").
    // Non-dog/cat animals start with "Species X" instead of "Breed X".
    // "My details" / "My health" can follow Pet ID on some pages, so they
    // are terminators too — otherwise Pet ID swallows the rest of the block.
    const labels = ["Breed", "Species", "Age", "Sex", "Color", "Size", "Weight", "Hair Length", "Pet ID", "My details", "My health"];
    const re = new RegExp(label + "\\s+(.*?)(?=\\s+(?:" + labels.join("|") + ")\\s+|$)");
    const m = info.match(re);
    return m ? m[1].trim() : null;
  };
  const speciesField = field("Species");
  const species = speciesJson || (speciesField ? speciesField.toLowerCase() : null);
  const sizeRaw = field("Size");
  const weightRaw = field("Weight");
  const weightLbs = weightRaw && /^\d+/.test(weightRaw) ? Number(weightRaw.match(/^(\d+)/)[1]) : null;
  const petId = field("Pet ID");
  // The organisation actually listing the pet. A shelter page also
  // surfaces ~3 "nearby" pets from other shelters/rescues per page —
  // only the shelter being pulled belongs in this file.
  const org = (html.match(/\\"awoName\\":\\"([^"\\]+)/) || [])[1] || null;
  return {
    org,
    species,
    photo: photo && photo.includes("pet-uploads.adoptapet.com") ? photo.split("&")[0] : photo || null,
    breed: field("Breed") || speciesField || null,
    ageWord: field("Age"),
    sex: field("Sex"),
    color: field("Color") && field("Color") !== "Not listed" ? field("Color") : null,
    sizeRaw,
    weightLbs,
    petId: petId && /^A\d+$/.test(petId) ? petId : null,
  };
}

// Fetch + parse one detail page. Adopt-a-Pet sometimes serves a bare app
// shell with no pet data (the render payload never arrives) — that is a
// transient failure, not a pet with no data, so retry a couple of times
// with backoff before giving up. Returns the parsed detail, or null if
// the page never rendered (the caller skips the pet this run).
async function fetchDetailPage(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const d = parseDetailPage(await fetchText(url));
    if (d.species || d.org) return d;
    log(`detail ${url} attempt ${attempt}: empty server render, retrying…`);
    await sleep(attempt === 1 ? 5000 : 15000);
  }
  return null;
}

// Age helpers. LAAS publishes exact ages on the detail page
// ("2 years old, Young"); cards carry a short age ("2 yrs") or a group
// word ("Young", "Adult"). The feed stores an age label (al) and group
// (ag); when the shelter publishes both an exact age and a group word,
// the group word is used for ag (what the shelter says) and the exact
// age for al.
function parseAgeMonths(s) {
  const t = (s || "").toLowerCase();
  const y = t.match(/(\d+)\s*(?:years?|yrs?|y)\b/);
  const m = t.match(/(\d+)\s*(?:months?|mos?|mo)\b/);
  if (!y && !m) return null;
  return (y ? Number(y[1]) * 12 : 0) + (m ? Number(m[1]) : 0);
}
function ageGroupFromMonths(months) {
  if (months == null) return "unknown";
  if (months < 6) return "baby";
  if (months < 24) return "young";
  if (months < 84) return "adult";
  return "senior";
}
function ageGroupFromWord(w) {
  const t = (w || "").toLowerCase();
  if (t === "baby" || t === "kitten" || t === "puppy") return "baby";
  if (t === "young") return "young";
  if (t === "adult") return "adult";
  if (t === "senior") return "senior";
  return null;
}
function ageLabelFromMonths(months) {
  if (months == null) return "Age not listed";
  if (months < 12) return months + " mo old";
  const y = Math.floor(months / 12), m = months % 12;
  return m ? `${y} yr ${m} mo old` : `${y} yr old`;
}
function parseDetailAge(ageWord) {
  const raw = (ageWord || "").trim();
  if (!raw) return { ag: "unknown", al: "Age not listed" };
  const parts = raw.split(",").map((x) => x.trim());
  const months = parseAgeMonths(parts[0]);
  const wordGroup = parts.length > 1 ? ageGroupFromWord(parts[parts.length - 1]) : null;
  const singleGroup = ageGroupFromWord(parts[0]);
  if (months != null) return { al: ageLabelFromMonths(months), ag: wordGroup || ageGroupFromMonths(months) };
  if (singleGroup) return { ag: singleGroup, al: parts[0].charAt(0).toUpperCase() + parts[0].slice(1) };
  return { ag: "unknown", al: raw };
}
function sizeToRecord(sizeRaw, weightLbs) {
  const s = (sizeRaw || "").toLowerCase();
  let sg = "unknown";
  if (/^small/.test(s)) sg = "small";
  else if (/^med/.test(s)) sg = "medium";
  else if (/large|x-large/.test(s)) sg = "big";
  const word = sg === "unknown" ? null : sg.charAt(0).toUpperCase() + sg.slice(1);
  return { sg, sl: word ? word + (weightLbs != null ? ` · ${weightLbs} lbs` : "") : null };
}

async function main() {
  const started = Date.now();
  const oldDoc = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { animals: [] };
  const oldById = new Map((oldDoc.animals || []).map((a) => [a.i, a]));

  const freshById = new Map(); // feed id -> record (dedupes a pet listed at two shelters)
  const detailCache = new Map(); // apId -> parsed detail (fetched once per run)
  let kept = 0, added = 0, detailFail = 0, skippedOther = 0;
  const perShelter = {};

  // Single-shelter run: carry the other five shelters' animals over
  // untouched from the existing file (they are not re-pulled). The
  // target shelter is rebuilt below from its own list + detail pages.
  if (SINGLE_SHELTER) {
    const label = ACTIVE_SHELTERS[0].label;
    for (const a of oldDoc.animals || []) if (a.sh !== label) freshById.set(a.i, a);
    log(`single-shelter run: ${label} only; carrying over ${freshById.size} animals from the other shelters`);
  }

  for (const shelter of ACTIVE_SHELTERS) {
    // 1. Shelter list pages: 9 shelter pets per page. The page-1 range
    //    text ("1 - 9 of N pets available") gives the true total.
    const seen = new Map(); // apId -> card (this shelter only)
    let page = 1, pagesNeeded = MAX_PAGES, total = null;
    while (page <= pagesNeeded) {
      const html = await fetchText(`${shelter.url}?page=${page}`);
      const cards = parseShelterPage(html);
      if (page === 1) {
        if (cards.length === 0) throw new Error(`${shelter.label} page 1 returned no pet cards — refusing to overwrite the last good file`);
        const t = parsePageTotal(html);
        total = t ? t.total : null;
        if (total) pagesNeeded = Math.min(MAX_PAGES, Math.max(1, Math.ceil(total / 9)));
        log(`${shelter.label}: ${total != null ? total : "?"} pets listed, ~${pagesNeeded} pages`);
      }
      let newOnPage = 0;
      for (const c of cards) if (!seen.has(c.apId)) { seen.set(c.apId, c); newOnPage++; }
      log(`${shelter.label} page ${page}: ${cards.length} cards (${newOnPage} new), ${seen.size} unique so far`);
      if (newOnPage === 0) break; // exhausted (nearby pets repeat across pages)
      page++;
      if (page <= pagesNeeded) await sleep(PAGE_SLEEP_MS);
    }
    const cards = [...seen.values()];
    log(`list done: ${cards.length} ${shelter.label} cards (incl. nearby pets, filtered at detail stage)`);

    // 2. Keep old records as-is; fetch detail pages only for new pets.
    let keptS = 0, addedS = 0;
    for (const c of cards) {
      const id = "LA" + c.apId;
      const old = oldById.get(id);
      if (old) {
        if (!freshById.has(id)) { freshById.set(id, old); kept++; keptS++; }
        continue;
      }
      if (freshById.has(id)) continue; // already added under another shelter this run
      let d = detailCache.get(c.apId);
      if (d === undefined) {
        try {
          d = await fetchDetailPage(c.url);
        } catch (e) {
          detailFail++;
          log(`detail ${id} failed: ${e.message} — skipping this pet this run (it will be picked up next run, never invented)`);
          detailCache.set(c.apId, null);
          await sleep(DETAIL_SLEEP_MS);
          continue;
        }
        detailCache.set(c.apId, d);
        await sleep(DETAIL_SLEEP_MS);
      }
      // fetchDetailPage returns null only after retrying empty renders,
      // so a null here means the page never rendered pet data this run.
      if (!d) { detailFail++; continue; }
      if (d.org && d.org !== shelter.org) {
        skippedOther++;
        log(`skip ${id} (${c.name || "?"}) — listed by ${d.org}, not ${shelter.org}`);
        continue;
      }
      const { ag, al } = parseDetailAge(d.ageWord || c.ageShort);
      const { sg, sl } = sizeToRecord(d.sizeRaw, d.weightLbs);
      const t = d.species === "cat" ? "cat" : d.species === "dog" ? "dog" : "other";
      freshById.set(id, {
        i: id,
        n: c.name || d.breed || id,
        t,
        b: d.breed || c.breed || null,
        s: d.sex || c.sex || null,
        al, ag, sg, sl,
        c: d.color,
        sh: shelter.label,
        st: null, sk: "other",
        in: null, d: null, wl: "Intake date not listed",
        k: null,
        p: d.photo || null,
        u: c.url,
        sn: d.petId || null,
        bk: 0,
        firstSeen: TODAY_ISO,
      });
      added++; addedS++;
    }
    perShelter[shelter.label] = { listed: total, kept: keptS, added: addedS };
  }

  const fresh = [...freshById.values()];

  // 3. Validate before touching the last good file.
  if (SINGLE_SHELTER) {
    const n = fresh.filter((a) => a.sh === ACTIVE_SHELTERS[0].label).length;
    if (n < MIN_ANIMALS_SINGLE) throw new Error(`only ${n} ${ACTIVE_SHELTERS[0].label} animals parsed (minimum ${MIN_ANIMALS_SINGLE}) — refusing to overwrite the last good file`);
  } else if (fresh.length < MIN_ANIMALS) {
    throw new Error(`only ${fresh.length} animals parsed (minimum ${MIN_ANIMALS}) — refusing to overwrite the last good file`);
  }
  const ids = new Set();
  for (const a of fresh) {
    if (!a.i || !a.n || !a.t || !a.sh || !a.u) throw new Error(`invalid record: ${JSON.stringify(a).slice(0, 200)}`);
    if (ids.has(a.i)) throw new Error(`duplicate id ${a.i}`);
    ids.add(a.i);
    // New records must never carry an intake date (kept records have
    // none either — LAAS intake dates are never published on
    // Adopt-a-Pet). Construction guarantees this; check it.
    if (a.firstSeen === TODAY_ISO && a.in) throw new Error(`new record ${a.i} has an intake date — intake dates are never set for new animals`);
  }
  // In single-shelter mode, only the target shelter's animals can drop
  // (other shelters' animals were carried over, not re-pulled).
  const dropped = SINGLE_SHELTER
    ? [...oldById.keys()].filter((id) => oldById.get(id).sh === ACTIVE_SHELTERS[0].label && !ids.has(id))
    : [...oldById.keys()].filter((id) => !ids.has(id));

  // Sort longest-waiting first (intake ascending), no-intake last, then id —
  // the same order pull.mjs uses when it merges this file into the feed.
  fresh.sort((x, y) => {
    const xi = x.in ? Date.parse(x.in) : NaN, yi = y.in ? Date.parse(y.in) : NaN;
    if (!isNaN(xi) && !isNaN(yi) && xi !== yi) return xi - yi;
    if (!isNaN(xi) && isNaN(yi)) return -1;
    if (isNaN(xi) && !isNaN(yi)) return 1;
    return x.i < y.i ? -1 : 1;
  });
  // Recompute waiting labels from stored intake dates (same math as pull.mjs).
  for (const a of fresh) {
    const d = daysBetween(a.in);
    a.d = d;
    a.wl = d != null ? `${d} days waiting` : "Intake date not listed";
  }

  const doc = {
    asOf: TODAY_ISO,
    note: "Public Adopt-a-Pet listings for the six City of Los Angeles Animal Services shelters (North Central 71905, South LA 71906, West LA 71907, East Valley 71908, West Valley 71909, Harbor 71910), refreshed daily. No shelter feed and no API key: the shelters never send us anything. Each animal links back to its official Adopt-a-Pet listing. Intake dates are not published on Adopt-a-Pet, so animals show no intake date rather than a guessed one.",
    animals: fresh,
  };
  writeFileSync(OUT + ".new", JSON.stringify(doc, null, 1));
  renameSync(OUT + ".new", OUT);
  const perShelterStr = Object.entries(perShelter).map(([k, v]) => `${k} ${v.listed ?? "?"} listed/${v.kept} kept/${v.added} new`).join("; ");
  log(`LAAS WRITTEN ${OUT}: ${fresh.length} animals (${kept} kept, ${added} new, ${dropped.length} dropped${skippedOther ? `, ${skippedOther} skipped (other org)` : ""}${detailFail ? `, ${detailFail} detail fetch(es) failed and skipped` : ""}). Per shelter: ${perShelterStr}. ${((Date.now() - started) / 1000).toFixed(0)}s.`);
}

main().catch((e) => { console.error("LAAS PULL FAILED:", e.message); process.exit(1); });
