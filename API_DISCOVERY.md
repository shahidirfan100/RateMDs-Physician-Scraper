# RateMDs API Discovery Report

_Last verified: 2026-12-08_

## Target

Physician listing pages on `https://www.ratemds.com/best-doctors/`, filtered by specialty
and city.

## Selected API (primary)

Physician listing page, fetched with a plain HTTP/1.1 client.

- Endpoint: `https://www.ratemds.com/best-doctors/?specialty=<slug>&city=<city>&page=<n>`
- Method: `GET`
- Auth: none
- Client: Node `fetch` (undici), browser-like headers, no browser, no cookies
- Proxy: none by default; optional Apify Proxy or custom proxy URLs
- Pagination: `page` query parameter
- Extraction path: `window.DATA.doctor_list_props.doctorPage.results`
- Decision: **selected**

Verified 2026-12-08 on Apify build 1.0.6, both with no proxy and with Apify Proxy:
HTTP `200`, payload present, 10 doctors per page, `total_pages` 1000, `count` 25204.

### Enrichment source

- Endpoint: `https://www.ratemds.com/api/specialty/`
- Response: JSON with 65 specialty records (`id`, `slug`, `name`)
- Verified 2026-12-08: `200`, 65 records, no challenge
- Usage: joins `specialty_id` and `specialty_api_name`

## Request contract

- `specialty` and `location` build the listing URL when no `startUrl` is supplied.
  `location` maps to the site's `city` parameter; a `location` parameter is ignored.
- A supplied `startUrl` is authoritative. `specialty` and `location` then contribute
  nothing, including the schema default.
- Listing URLs use the canonical `www.ratemds.com` host. The apex host issues a `302`
  that drops the query string and serves the unfiltered listing.
- Headers that are sent: `user-agent` (desktop Chrome), `accept` (HTML), `accept-language`.
  No cookies, tokens, client hints, or referer are sent.
- Status is not a success signal by itself. The actor requires the `doctor_list_props`
  marker and a `doctorPage.results` array before parsing a `200`.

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
  "rating": { "average": 4.9936224489795915, "count": 392 },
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

- `page` is 1-based. `doctorPage.current_page`, `total_pages`, and `count` describe the
  search. `page=1000` still returns 10 doctors, so the site does not short-circuit deep
  pages.
- Every page goes through the same HTTP client with a bounded concurrency of 5.
- The run stops at `results_wanted`, at `max_pages`, or when a page returns no doctors.
  `max_pages` is a hard cap and is not raised to reach `results_wanted`.
- When the first page fails, the actor retries it with a fresh proxy session id and then
  fails the run. A later page that fails marks the run failed after the earlier pages are
  pushed.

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

Run `F0LZZ3dehOush14eL` (2026-12-08, no proxy) emitted 20 unique records with 53 fields
each: name, specialty, rating, review count, profile URL, city, province, address, clinic
locations, and clinic hours were filled.

## Rejected candidates (and why)

| Candidate | Client / profile | Observed response | Decision |
|---|---|---|---|
| Listing page | Browser (Patchright Chrome, headful and headless, real GPU) | `202` PoW solved, then `200` from a lightweight page variant with no `doctor_list_props` | Rejected: no payload |
| Listing page | Browser with Apify proxy (datacenter, US residential) | `202` challenge loop, sometimes `200` with no payload, eventually `429` | Rejected: flaky and no payload |
| Listing page | `got-scraping` with default header generator | `202` on every listing URL, from Apify egress, Apify datacenter proxy, and a local IP | Rejected: challenged |
| Listing page | Plain `fetch` from a local IP in Pakistan | `406` on uncached URLs in the morning, `200` with payload later the same day | Selected (works from several networks) |
| Listing page | Plain `fetch`, Apify egress, no proxy | `200` with `doctor_list_props`, 10 doctors | **Selected** |
| Listing page | Plain `fetch` + Apify datacenter proxy | `200` with `doctor_list_props`, 10 doctors | Selected (proxy option) |
| AMP listing (`/amp/best-doctors/...`) | Plain HTTP | `202` PoW challenge, no body | Rejected |
| `/api/doctors/search/` | Plain HTTP | `403 {"detail":"Authentication credentials were not provided."}` | Rejected: needs auth |
| `/api/location-search/` | Plain HTTP | `200` JSON, 6366 locations for "Toronto" | Not needed by the actor |
| `/api/geoip/` | Plain HTTP | `200` JSON | Not needed |
| Location filter | `?location=Toronto` | Ignored, returns global results | Rejected |
| Location filter | `?city=Toronto` | `200`, `count` 932, Toronto results | **Selected** |

### Client matrix, tested 2026-12-08

One change per row, same URL `?specialty=acupuncturist&page=1`.

| # | Client | Network | Result |
|---|---|---|---|
| 1 | `fetch`, browser-like headers | Apify egress, no proxy | `200`, payload, 10 doctors |
| 2 | `fetch`, browser-like headers | Apify datacenter proxy | `200`, payload, 10 doctors |
| 3 | `got-scraping`, generated headers | Apify datacenter proxy | `202` challenge |
| 4 | Browser (Patchright, channel Chrome) | Apify datacenter proxy | navigation timeout, then `202`/`429` |
| 5 | Browser, headful, real GPU | local IP | `202` solved, reload `406` |
| 6 | `fetch`, browser-like headers | local IP, morning | `406` on uncached URLs |
| 7 | `fetch`, browser-like headers | local IP, later the same day | `200`, payload, 10 doctors |

The winning row is 1. Row 2 confirms the proxy path, and row 7 confirms the same client
works from a local IP. Rows 3 and 4 fail on the request fingerprint, not on the network.
The challenge is a SHA-256 proof-of-work served by Varnish (`window.POW_CHALLENGE_DATA`)
and it is only issued to clients the site does not accept; the actor never solves it, and
fails with an explicit message when it appears.

## Output correctness guard

The generic `/best-doctors/` page returns doctors from many specialties and must never be
published for a filtered search. The actor verifies the `doctor_list_props` marker, the
`doctorPage.results` array, and specialty agreement before pushing data. When a specialty
is requested, every record on the page must match it; otherwise the page is rejected.

## Failure log

| Date | Symptom | Cause | Fix | Check that now catches it |
|---|---|---|---|---|
| 2026-11-13 | Build 1.0.1 run failed: `Executable doesn't exist at /pw-browsers/chromium_headless_shell-1248` | `patchright: ^1.63.0` resolved to 1.64.3, which needs browser build 1248, while the image ships 1.63 browsers | Pinned `patchright` to exact `1.63.0` | Cloud build then run `k7RRscphREkwlYWJr` SUCCEEDED |
| 2026-11-13 | A run with no usable listing logged an error but exited `0` | `Actor.exit()` in `finally` set exit code 0 after the failure was thrown | Failure path now calls `Actor.fail()` | Local run exits `1`; cloud failures report FAILED |
| 2026-11-13 | `max_pages` was ignored when `results_wanted` implied more pages | Code raised the cap | Cap is respected | Unit test on page math; cloud run with `max_pages: 2` |
| 2026-11-13 | Runtime read a root `INPUT.json` fixture | Local-only fallback in `loadInput()` | Removed; input comes from `Actor.getInput()` | Code review |
| 2026-12-08 | Every run failed with `No usable payload ... (attempt 1/4)` at 45 s per page; three attempts, then FAILED | The site now serves a lightweight page variant without `window.DATA.doctor_list_props` to browsers, and challenges the browser with a PoW gate. The actor waited for a payload that no longer appears in the browser DOM | Dropped the browser and `patchright`; the listing is fetched over plain HTTP, which still receives the payload variant | Run `F0LZZ3dehOush14eL` SUCCEEDED with 20 records; local run against a blocked IP fails in under 10 s with the HTTP status in the message |
| 2026-12-08 | `got-scraping` returned `202` for every listing URL while `fetch` returned `200` on the same proxy | Request fingerprint: generated client hints plus HTTP/2 are challenged; a plain HTTP/1.1 request with UA/Accept/Accept-Language is served the payload | Replaced `got-scraping` with undici `fetch` and a fixed header set | Same-run comparison in the client matrix above |

Verification runs on build 1.0.6, 2026-12-08:

| Run | Input | Result |
|---|---|---|
| `18tK1rgaUvU0yOulU` | build 1.0.5, `got-scraping`, no proxy | FAILED, `202` challenge on every attempt |
| `QCUmQx2vIO93P2CQR` | build 1.0.5, `got-scraping`, Apify Proxy | FAILED, `202` challenge on every attempt |
| `ASIM7Y15Gx7UZVnls` | build 1.0.6, `fetch`, Apify Proxy US | SUCCEEDED, 20 records, 13 s |
| `F0LZZ3dehOush14eL` | build 1.0.6, `fetch`, no proxy | SUCCEEDED, 20 records, 0.3 s |
| `vw49YBcmwBbf0JXTv` | build 1.0.6, health-test input `{"specialty":"acupuncturist"}`, no proxy | SUCCEEDED, 20 unique records from pages 1-2, 4.8 s |
