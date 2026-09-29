# RateMDs API Discovery Report

_Last verified: 2026-09-29_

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

Decision: fetch each listing page with a real Patchright (Chrome) browser through a
US Apify Residential proxy session. The browser executes both challenges and the rendered
page retains the `window.DATA.doctor_list_props` script. Steady state is verified end to end.

## Actor audit

The actor's output contract is unchanged: physician identity, specialty, rating, review
count, profile, appointment flags, primary clinic details, clinic locations, clinic hours,
pagination metadata, and extraction timestamp.

The public input contract is unchanged:

- `startUrl`
- `specialty`
- `location`
- `results_wanted`
- `max_pages`
- `proxyConfiguration`

One request-semantics fix was required: RateMDs filters listing pages with the `city`
query parameter. The previously constructed `location` parameter is ignored by the site,
so `location` input is now mapped to `city` when building the listing URL. Explicit
`startUrl` values are still used exactly as supplied.

## Selected source

### Physician listing page

- Endpoint: `https://www.ratemds.com/best-doctors/?specialty=<slug>&city=<city>&page=<n>`
- Method: `GET`
- Auth: none; requires clearing the PoW challenge and the JS Client Challenge
- Client: Patchright Chrome, `headless: true`
- Proxy: Apify Residential, country `US`, sticky session per browser session
- Pagination: `page` query parameter
- Extraction path: `window.DATA.doctor_list_props.doctorPage.results`
- Fields: physician identity, specialty, ratings, appointment/provider metadata, clinic
  locations, clinic hours, and pagination totals
- Decision: **selected**

### Confirmed enrichment source

- Endpoint: `https://www.ratemds.com/api/specialty/`
- Method: `GET`
- Response: JSON with ~65 specialty records (`id`, `slug`, `name`)
- Usage: joins `specialty_id` and `specialty_api_name`; fetched through the same browser
  context so it shares the proxy session
- Decision: selected for enrichment only

## Evidence matrix

| Candidate | Client / profile | Observed response | Required fields | Pagination | Decision |
|---|---|---|---|---|---|
| Listing page | impit `chrome` | `202` PoW → replay `302`/`406`; `200` Client Challenge for most IPs | 0 | Not reached | Rejected (JS Client Challenge) |
| Listing page | impit `firefox` | Same challenge sequence | 0 | Not reached | Rejected |
| Listing page | impit `ios18` (mobile) | Same challenge sequence | 0 | Not reached | Rejected |
| Listing page | impit `okhttp`, `okhttp4` (Android app) | Immediate `302`; no app endpoint | 0 | Not reached | Rejected |
| Listing page | got-scraping | PoW re-issued; no listing payload | 0 | Not reached | Rejected |
| Listing page | Patchright Chrome, local IP | `202` PoW → `406` on dynamic listing URLs | 0 | Not reached | Rejected (regional `406`) |
| Listing page | Patchright Chrome + Apify US residential | `202` PoW → `200` with `doctor_list_props` | 60 | `page` works (p1/p2 distinct) | **Selected** |
| Listing page | impit + Apify US residential | Occasional `200`; usually `200` Client Challenge or `406` | intermittent | Not reached | Rejected (unreliable) |
| Listing page | Generic `/best-doctors/` (no filter) | `200` but mixed specialties | wrong data | `page` `406` | Rejected |
| Location filter | `?location=Toronto` | Ignored; returns global results | wrong scope | — | Rejected |
| Location filter | `?city=Toronto` | `200`, count `933`, cities `Toronto`/`Oakville` | correct scope | `page` works | **Selected** |
| Specialty metadata | Browser context GET `/api/specialty/` | `200` JSON, ~65 records | `id`, `slug`, `name` | None | Selected for enrichment |

## Request and recovery evidence

- Listing URLs must use the canonical `www.ratemds.com` host. The apex `ratemds.com`
  host issues a `302` that drops the query string and serves the generic, unfiltered
  listing. `startUrl`/`url` values are canonicalized to `www` before navigation.
- The listing request is a read-only `GET` with the user's specialty/city/page preserved.
- The proof-of-work cookie is a `nonce|issued_at|counter|sha256|hmac` value; the page's own
  JS computes it, and the browser path does not need a custom solver.
- The browser must be used because the Client Challenge (`/_fs-ch-...`) is JavaScript-only.
  It is served as HTTP `200`, so status alone is not a success signal: the actor requires
  the `doctor_list_props` payload and a `doctorPage.results` array before parsing.
- The browser is used once per proxy session to clear both challenges. After that,
  remaining listing pages are fetched over HTTP through the same browser context
  (`context.request`), which reuses the clearance cookies and the same residential IP.
  These page requests run with bounded concurrency, so a multi-page run completes in
  seconds instead of re-rendering every page.
- Residential proxy sessions must be sticky. Apify residential rotates egress IPs per
  request when no session is pinned; the challenge/clearance is bound to the session IP,
  so a pinned `session-<id>` is used for the challenge and its replay.
- When a session does not yield a listing (Client Challenge or transient block), the actor
  retires the session, opens a fresh browser session with a new sticky residential session,
  and retries a bounded number of times.
- A `specialty` query parameter must be reflected in every extracted doctor; a mixed or
  ignored-specialty page is rejected. A `200` without the payload is a failure, not an
  empty search.
- No cookies, authorization values, proxy credentials, or response bodies are stored in
  this report.

## Output correctness guard

The generic `/best-doctors/` page returns doctors from many specialties and must never be
published for a filtered search. The actor verifies the `doctor_list_props` marker, the
`doctorPage.results` array, and specialty agreement before pushing data. When a `city`
filter is requested, records reflect the site's city-scoped listing.

## Decision and remaining blocker

The actor is browser-based because the target's required listing payload sits behind a
JavaScript Client Challenge that HTTP clients cannot pass. A US residential egress is
required because dynamic listing URLs return `406` from unsupported regions. The actor
defaults to Apify Residential proxy (`country: US`) and pins one sticky session per
browser session, rotating on failure. No undiscovered mobile/app JSON endpoint was found;
the listing payload remains the only contract-compatible source.
