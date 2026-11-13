# RateMDs API Discovery Report

_Last verified: 2026-11-13_

## Target

Physician listing pages on `https://www.ratemds.com/best-doctors/`, filtered by specialty
and city.

## Current conclusion

RateMDs renders physician listings server-side into an embedded JSON payload:

```text
window.DATA.doctor_list_props.doctorPage.results
```

That payload is the actor's only source for the required physician fields. Reaching it
requires passing two independent protections:

1. A SHA-256 proof-of-work challenge served by Varnish (`window.POW_CHALLENGE_DATA`),
   solved by the page's own JavaScript and replayed through the `pow_bypass` cookie.
2. A JavaScript "Client Challenge" page (`/_fs-ch-...`, title `Client Challenge`) that
   is returned as HTTP `200` for uncached, dynamic listing URLs. Plain HTTP clients
   (impit, got-scraping) cannot execute it and are blocked.

Access also depends on the client egress region. From a non-supported region the dynamic
listing/home URLs return `406` after the proof-of-work solve, while cached pages (for
example the generic `/best-doctors/` page and doctor profile pages) still return `200`.

Decision: fetch each listing page with a real Patchright (Chrome) browser. The browser
executes both challenges and the rendered page retains the
`window.DATA.doctor_list_props` script.

No proxy is needed by default. The Apify container's own egress passes the challenge and
receives the payload, so the default proxy configuration is off. A residential proxy stays
available as an opt-in for callers whose runs come back without listings.

## Selected API (primary)

### Physician listing page

- Endpoint: `https://www.ratemds.com/best-doctors/?specialty=<slug>&city=<city>&page=<n>`
- Method: `GET`
- Auth: none; requires clearing the PoW challenge and the JS Client Challenge
- Client: Patchright Chrome 1.63.0, `headless: true`
- Proxy: none by default; Apify Residential US when the caller enables it or supplies proxy URLs
- Pagination: `page` query parameter
- Extraction path: `window.DATA.doctor_list_props.doctorPage.results`
- Decision: **selected**

### Confirmed enrichment source

- Endpoint: `https://www.ratemds.com/api/specialty/`
- Method: `GET`
- Response: JSON with 65 specialty records (`id`, `slug`, `name`)
- Verified 2026-11-13: `200`, 65 records, no challenge
- Usage: joins `specialty_id` and `specialty_api_name`; fetched through the same browser
  context so it shares the session and egress IP
- Decision: selected for enrichment only

## Request contract

- `specialty` and `location` build the listing URL when no `startUrl` is supplied;
  `location` maps to the site's `city` parameter, because a `location` parameter is ignored.
- A supplied `startUrl` is authoritative. It is used as supplied, and `specialty` and
  `location` contribute nothing to the request, including the schema default.
- Listing URLs must use the canonical `www.ratemds.com` host. The apex `ratemds.com`
  host issues a `302` that drops the query string and serves the generic, unfiltered
  listing, so `startUrl` values are canonicalized to `www`.
- No custom request headers, cookies, or tokens are stored or replayed. The browser
  generates them, and the page's own JavaScript solves the proof-of-work challenge.
- Status is not a success signal: the Client Challenge is served as HTTP `200`. The actor
  requires the `doctor_list_props` marker and a `doctorPage.results` array before parsing.
- From a non-supported region the same URL returns `202` with `POW_CHALLENGE_DATA` and no
  listing (verified 2026-11-13). That is a regional block, not an empty search.

## Response shape

`window.DATA.doctor_list_props` decodes to `{ doctorPage: { current_page, total_pages,
count, results: [...] } }`. One redacted doctor:

```json
{
  "id": 2165038,
  "slug": "zahra-mazanderani-vancouver-bc-ca",
  "full_name": "Dr. Zahra Mazanderani (Dr.TCM)",
  "specialty": "acupuncturist",
  "specialty_name": "Acupuncturist",
  "rating": { "average": 4.993589743589744, "count": 390 },
  "url": "/doctor-ratings/zahra-mazanderani-vancouver-bc-ca/",
  "verified": true,
  "accepting_patients": true,
  "appointments_type": "NO_CHOICE",
  "location": {
    "id": 2177142,
    "name": "Loyal Medical Clinic",
    "address": "1055 West Georgia",
    "suite_on_display": "Suite 112",
    "postal_code": "v6e3p1",
    "doc_location_phone_number": "(604) 428-8313",
    "website": "https://www.loyalmedicalclinic.com/",
    "latitude": 49.285419,
    "longitude": -123.121943,
    "city": { "name": "Vancouver", "province_name": "British Columbia", "country_name": "Canada" }
  },
  "doctor_location_hours": [
    { "location_id": 2177142, "day_number": 1, "day_of_week": "Monday", "opening_hour": "10:00:00", "closing_hour": "17:00:00", "timezone": "America/Vancouver" }
  ]
}
```

## Pagination

- `page` is a 1-based query parameter. `doctorPage.current_page`, `total_pages`, and
  `count` describe the current search.
- The first page of a run is loaded in the browser, which also clears both challenges.
  Later pages are fetched over HTTP through the same browser context, which reuses the
  clearance cookies and the same egress IP. They run with bounded concurrency (5).
- The run stops at `results_wanted`, at `max_pages`, or when the site returns no more
  physicians. `max_pages` is a hard cap and is not raised to reach `results_wanted`.
- On an empty page (`results` array present, zero items) the run logs one warning and
  stops instead of throwing.

## Field mapping -> dataset fields

| Payload path | Dataset fields |
|---|---|
| `full_name`, `full_name_specialty`, `id`, `slug`, `url` | `name`, `full_name_specialty`, `doctor_id`, `doctor_slug`, `profile_url` |
| `specialty`, `specialty_name`, `vanity_specialty` | `specialty_slug`, `specialty`, `vanity_specialty` |
| `/api/specialty/` lookup by slug | `specialty_id`, `specialty_api_name` |
| `rating.average`, `rating.count` | `rating`, `review_count` |
| `sample_rating_comment`, `sample_rating_pk` | same names |
| `verified`, `accepting_patients`, `accepting_*`, `appointments_*` | boolean and enum flags, one per field |
| `appointments_custom_url`, `zocdoc_doctor_profile_url`, `doctor_com_id` | same names |
| `location`, `default_location`, `doctor_locations*` | primary `address`/`phone`/`website`/`location_*` fields plus `clinic_locations` |
| `location.city.*` | `city`, `province`, `country` |
| `doctor_location_hours[]` | `clinic_hours` (deduplicated, sorted by location and day) |
| `doctorPage.current_page`, `total_pages`, `count` | `page`, `total_pages`, `total_results` |
| request URL and position | `list_page_url`, `page_rank`, `scraped_at` |

Every dataset field maps to a payload path. The run on 2026-11-13 emitted 20 of 20 records
with name, specialty, rating, review count, profile URL, city, address, and phone filled.
`website` appeared on 18 of 20 records, coordinates on 18 of 20, `accepting_patients` on
17 of 20, `clinic_hours` on 7 of 20, and `zocdoc_doctor_profile_url` on 1 of 20.

## Evidence matrix

| Candidate | Client / profile | Observed response | Required fields | Pagination | Decision |
|---|---|---|---|---|---|
| Listing page | impit `chrome` | `202` PoW then replay `302`/`406`; `200` Client Challenge for most IPs | 0 | Not reached | Rejected (JS Client Challenge) |
| Listing page | impit `firefox` | Same challenge sequence | 0 | Not reached | Rejected |
| Listing page | impit `ios18` (mobile) | Same challenge sequence | 0 | Not reached | Rejected |
| Listing page | impit `okhttp`, `okhttp4` (Android app) | Immediate `302`; no app endpoint | 0 | Not reached | Rejected |
| Listing page | got-scraping | PoW re-issued; no listing payload | 0 | Not reached | Rejected |
| Listing page | Patchright Chrome, local IP (Pakistan) | `202` PoW then `406` on dynamic listing URLs | 0 | Not reached | Rejected (regional `406`) |
| Listing page | Patchright Chrome, Apify container, no proxy | `202` PoW then `200` with `doctor_list_props`; 0.0 B proxy transfer | 20 in 2 pages | `page` works (p1/p2 distinct) | **Selected (default)** |
| Listing page | Patchright Chrome + Apify US residential | `202` PoW then `200` with `doctor_list_props` | 60 | `page` works (p1/p2 distinct) | Fallback when runs return no listings |
| Listing page | impit + Apify US residential | Occasional `200`; usually `200` Client Challenge or `406` | intermittent | Not reached | Rejected (unreliable) |
| Listing page | Generic `/best-doctors/` (no filter) | `200` but mixed specialties | wrong data | `page` `406` | Rejected |
| Location filter | `?location=Toronto` | Ignored; returns global results | wrong scope | n/a | Rejected |
| Location filter | `?city=Toronto` | `200`, count `933`, cities `Toronto`/`Oakville` | correct scope | `page` works | **Selected** |
| Specialty metadata | Browser context GET `/api/specialty/` | `200` JSON, 65 records | `id`, `slug`, `name` | None | Selected for enrichment |

Re-verified 2026-11-13: the local-IP probe still returns `202` with `POW_CHALLENGE_DATA`
and no listing payload, and `/api/specialty/` still returns 65 records. The Apify container
without a proxy produced 20 records from 2 pages at 11:04 UTC; the residential run produced
20 records from 2 pages at 10:51 UTC.

### Why impit conversion does not apply

The rebuild procedure normally ends with an impit conversion and a browser-profile matrix.
This target rejects every HTTP-only client at the challenge layer, so the browser is not a
fallback, it is the only working source. The matrix above is the record of that test.
Re-test impit only if the challenge layer disappears; today it has not.

## Output correctness guard

The generic `/best-doctors/` page returns doctors from many specialties and must never be
published for a filtered search. The actor verifies the `doctor_list_props` marker, the
`doctorPage.results` array, and specialty agreement before pushing data. When a specialty
is requested, every record on the page must match it; otherwise the page is rejected.

## Failure log

| Date | Symptom | Cause | Fix | Check that now catches it |
|---|---|---|---|---|
| 2026-11-13 | Build 1.0.1 run failed: `Executable doesn't exist at /pw-browsers/chromium_headless_shell-1248` | `patchright: ^1.63.0` resolved to 1.64.3, which needs browser build 1248, but the `apify/actor-node-playwright-chrome:22-1.63.0` image ships the 1.63 browsers | Pinned `patchright` to exact `1.63.0` | Cloud build then run, run `k7RRscphREkwlYWJr` SUCCEEDED |
| 2026-11-13 | A run with no usable listing logged an error but exited `0`, so it reported SUCCEEDED with an empty dataset | `Actor.exit()` in `finally` set exit code 0 after the failure was thrown | Failure path now closes the browser and calls `Actor.fail()` | Local run exits `1`; cloud build failure reported FAILED |
| 2026-11-13 | `max_pages` was ignored when `results_wanted` implied more pages | Code raised the cap to `ceil(results_wanted / 10)` | Cap is respected as documented | Unit test on page math plus cloud run with `max_pages: 2` used pages 1 and 2 of 1000 |
| 2026-11-13 | Runtime read the root `INPUT.json` fixture when local input was empty | A local-only fallback in `loadInput()` | Removed; input comes from `Actor.getInput()` only, local test input lives in `storage/key_value_stores/default/INPUT.json` | Code review; `INPUT.json` deleted from the repo |

Verification runs on build 1.0.3, all with a non-empty dataset:

| Run | Input | Result |
|---|---|---|
| `dtmYTcrhwPnvuUKMk` | `{}` on build 1.0.4, schema default proxy off | SUCCEEDED, 20 records, 18 s, 0.0 B proxy transfer |
| `4dvSJNeyO2fCNJ7gg` | `{}` plus `useApifyProxy: false` | SUCCEEDED, 20 records, 22 s, $0.005, 0.0 B proxy transfer |
| `9SKIOqaDVVFkAzCbo` | `{}` (schema default specialty) | SUCCEEDED, 20 records, 21 s, build 1.0.3 |
| `k7RRscphREkwlYWJr` | `{}` (schema default specialty) | SUCCEEDED, 20 records, pages 1-2, 34 s, $0.032 |
| `fJuDeipJ1dpLyVlYl` | `specialty=acupuncturist`, `location=Toronto` | SUCCEEDED, 20 records, cities Toronto/Warkworth/Oakville |
| `V73GJ8JJFbNX2ejrt` | `startUrl=.../?specialty=dentist&city=Ottawa` | SUCCEEDED, 10 records, specialty dentist, cities Ottawa/Nepean; the specialty default was not applied |
