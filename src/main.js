import { Actor, log } from 'apify';
import { chromium } from 'patchright';

import {
    BASE_URL,
    buildDoctorRecord,
    buildListingUrls,
    doctorMatchesSpecialty,
    extractDoctorListProps,
    parsePagePayload,
    pruneValue,
    strOrNull,
    toInt,
} from './transform.js';

const DEFAULT_RESULTS_WANTED = 20;
const DEFAULT_MAX_PAGES = 10;
const MAX_SESSION_RETRIES = 3;
const NAVIGATION_TIMEOUT_MS = 90_000;
const PAYLOAD_TIMEOUT_MS = 45_000;
const HTTP_TIMEOUT_MS = 30_000;
const HTTP_CONCURRENCY = 5;
const HTTP_RETRY_ATTEMPTS = 3;
// shortcut: a long Retry-After is capped at 8s, raise the cap if the target starts sending minute-scale waits.
const MAX_BACKOFF_MS = 8_000;
const PUSH_BATCH_SIZE = 25;
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'media']);
const BLOCKED_REQUEST_PATTERN =
    /(doubleclick\.net|googletagmanager\.com|google-analytics\.com|googlesyndication\.com|googleadservices\.com|amazon-adsystem\.com|pubmatic\.com|rubiconproject\.com|openx\.net|adnxs\.com|casalemedia\.com|adlightning\.com|adsrvr\.org|the-ozone-project\.com|openwebmp\.com|yellowblue\.io|ay\.delivery|htplayground\.com|hotjar\.com|clarity\.ms|facebook\.net|scorecardresearch\.com|moatads\.com|agkn\.com|criteo\.com|taboola\.com|outbrain\.com|adform\.net|smartadserver\.com|bidswitch\.net|sharethrough\.com|yieldmo\.com|triplelift\.com|teads\.tv|1rx\.io|3lift\.com)/i;

const delay = (ms) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

const getBackoffMs = (attempt, retryAfter) => {
    const retryAfterSeconds = Number.parseInt(String(retryAfter ?? ''), 10);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        return Math.min(MAX_BACKOFF_MS, retryAfterSeconds * 1000);
    }
    return Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
};

const toProxyOption = (proxyUrl) => {
    const parsed = new URL(proxyUrl);
    return {
        server: `${parsed.protocol}//${parsed.host}`,
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
    };
};

const createProxyConfiguration = async (input) => {
    const provided =
        input.proxyConfiguration && typeof input.proxyConfiguration === 'object' ? input.proxyConfiguration : {};
    const hasCustomProxyUrls = Array.isArray(provided.proxyUrls) && provided.proxyUrls.length > 0;

    if (hasCustomProxyUrls) {
        return {
            configuration: await Actor.createProxyConfiguration({ proxyUrls: provided.proxyUrls }),
            source: 'custom',
        };
    }

    if (Actor.isAtHome() && provided.useApifyProxy === true) {
        const configuration = await Actor.createProxyConfiguration({
            useApifyProxy: true,
            apifyProxyGroups: provided.apifyProxyGroups,
            apifyProxyCountry: provided.apifyProxyCountry,
        });
        return { configuration, source: 'apify-proxy' };
    }

    return { configuration: undefined, source: 'none' };
};

const openSession = async ({ proxyConfiguration }) => {
    const sessionId = `ratemds_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl(sessionId) : undefined;
    const browser = await chromium.launch({
        headless: true,
        ...(proxyUrl ? { proxy: toProxyOption(proxyUrl) } : {}),
    });
    const context = await browser.newContext();

    await context.route('**/*', (route) => {
        const resourceType = route.request().resourceType();
        if (BLOCKED_RESOURCE_TYPES.has(resourceType)) return route.abort();
        if (BLOCKED_REQUEST_PATTERN.test(route.request().url())) return route.abort();
        return route.continue();
    });

    const page = await context.newPage();
    return { browser, context, page, sessionId };
};

const waitForPayloadScript = async (page, timeoutMs) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        try {
            const found = await page.evaluate(() =>
                [...document.querySelectorAll('script')].some((script) =>
                    script.textContent.includes('window.DATA.doctor_list_props'),
                ),
            );
            if (found) return true;
        } catch {
            // Navigation or challenge reload in progress; retry.
        }
        await delay(1000);
    }
    return false;
};

const extractPayloadFromPage = async (page) => {
    const scriptText = await page.evaluate(() => {
        const script = [...document.querySelectorAll('script')].find((element) =>
            element.textContent.includes('window.DATA.doctor_list_props'),
        );
        return script ? script.textContent : null;
    });
    if (!scriptText) return null;

    return parsePagePayload(extractDoctorListProps(scriptText));
};

const fetchListingPage = async (page, listUrl) => {
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    const ready = await waitForPayloadScript(page, PAYLOAD_TIMEOUT_MS);
    if (!ready) return null;

    return extractPayloadFromPage(page);
};

const fetchListingPageViaHttp = async (context, listUrl) => {
    for (let attempt = 1; attempt <= HTTP_RETRY_ATTEMPTS; attempt += 1) {
        try {
            const response = await context.request.get(listUrl, { timeout: HTTP_TIMEOUT_MS });
            const status = response.status();

            if (status === 200) {
                const html = await response.text();
                const payload = parsePagePayload(extractDoctorListProps(html));
                if (!payload) log.warning(`HTTP 200 without a doctor payload for ${listUrl}.`);
                return payload;
            }

            if (!RETRYABLE_HTTP_STATUS.has(status)) {
                log.warning(`HTTP ${status} for ${listUrl}.`);
                return null;
            }

            if (attempt === HTTP_RETRY_ATTEMPTS) {
                log.warning(`HTTP ${status} for ${listUrl} after ${attempt} attempts.`);
                return null;
            }
            await delay(getBackoffMs(attempt, response.headers()['retry-after']));
        } catch (error) {
            if (attempt === HTTP_RETRY_ATTEMPTS) {
                log.warning(`HTTP request failed for ${listUrl}: ${error.message}`);
                return null;
            }
            await delay(getBackoffMs(attempt));
        }
    }

    return null;
};

const mapWithConcurrency = async (items, limit, mapper) => {
    const results = new Array(items.length);
    let cursor = 0;
    const workerCount = Math.min(limit, items.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < items.length) {
            const index = cursor;
            cursor += 1;
            results[index] = await mapper(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
};

const fetchSpecialtyMap = async (session) => {
    const specialtyMap = new Map();
    try {
        const response = await session.context.request.get(`${BASE_URL}/api/specialty/`, {
            timeout: NAVIGATION_TIMEOUT_MS,
        });
        if (!response.ok()) {
            log.warning(`Could not load /api/specialty/ metadata: HTTP ${response.status()}`);
            return specialtyMap;
        }
        const payload = await response.json();
        for (const item of payload?.results ?? []) {
            const slug = strOrNull(item?.slug);
            if (!slug) continue;
            specialtyMap.set(slug.toLowerCase(), { id: toInt(item?.id), name: strOrNull(item?.name) });
        }
        log.info(`Loaded specialty metadata for ${specialtyMap.size} specialties.`);
    } catch (error) {
        log.warning(`Could not load /api/specialty/ metadata: ${error.message}`);
    }

    return specialtyMap;
};

await Actor.init();

let session = null;
const pendingRecords = [];

const flushPending = async () => {
    if (!pendingRecords.length) return;
    await Actor.pushData(pendingRecords.splice(0, pendingRecords.length));
};

try {
    const input = (await Actor.getInput()) ?? {};
    const startUrls = buildListingUrls(input);
    if (!startUrls.length) {
        throw new Error('Provide a valid RateMDs startUrl, or a specialty/location to build the listing URL.');
    }

    const resultsWanted = Math.max(1, toInt(input.results_wanted) ?? DEFAULT_RESULTS_WANTED);
    const maxPages = Math.max(1, toInt(input.max_pages) ?? DEFAULT_MAX_PAGES);

    const { configuration: proxyConfiguration, source: proxySource } = await createProxyConfiguration(input);

    log.info('Starting RateMDs listing extractor.', {
        startUrls,
        resultsWanted,
        maxPages,
        extractionSource: 'window.DATA.doctor_list_props (rendered listing payload)',
        auxiliaryApiEndpoints: ['/api/specialty/'],
        proxySource,
        browserNeeded: true,
    });

    session = await openSession({ proxyConfiguration });
    const specialtyMap = await fetchSpecialtyMap(session);

    let pushedCount = 0;
    let duplicateCount = 0;
    let sawValidListingResponse = false;
    let listingFailure = null;
    let sessionCleared = false;
    const pushedKeys = new Set();

    const closeSession = async () => {
        if (!session) return;
        const current = session;
        session = null;
        await current.browser.close().catch(() => {});
    };

    const rotateSession = async () => {
        await closeSession();
        session = await openSession({ proxyConfiguration });
        sessionCleared = false;
    };

    const ensureSession = async () => {
        if (!session) {
            session = await openSession({ proxyConfiguration });
            sessionCleared = false;
        }
        return session;
    };

    const browserGetPayload = async (listUrl) => {
        const current = await ensureSession();
        const payload = await fetchListingPage(current.page, listUrl).catch(() => null);
        if (payload) sessionCleared = true;
        return payload;
    };

    const httpGetPayload = async (listUrl) => {
        if (!sessionCleared) return null;
        return fetchListingPageViaHttp(session.context, listUrl);
    };

    const processPayload = async (payload, listUrl, requestedSpecialty) => {
        const mismatched = requestedSpecialty
            ? payload.doctors.filter((doctor) => !doctorMatchesSpecialty(doctor, requestedSpecialty)).length
            : 0;
        if (mismatched > 0) {
            log.warning(
                `Rejected listing payload for ${listUrl}; ` +
                    `requested specialty=${requestedSpecialty}, mismatched records=${mismatched}/${payload.doctors.length}`,
            );
            return 'mismatch';
        }

        sawValidListingResponse = true;
        if (payload.doctors.length === 0) {
            log.warning(`Listing ${listUrl} returned 0 physicians.`);
            return 'empty';
        }

        const pageNumber = payload.currentPage ?? 1;
        const totalPages = payload.totalPages ?? pageNumber;
        for (let i = 0; i < payload.doctors.length; i += 1) {
            if (pushedCount >= resultsWanted) return 'done';
            const doctor = payload.doctors[i];
            const fallbackKey = `${listUrl}#${i}`;
            const dedupeKey = strOrNull(doctor?.id) || strOrNull(doctor?.slug) || strOrNull(doctor?.url) || fallbackKey;
            if (pushedKeys.has(dedupeKey)) {
                duplicateCount += 1;
                continue;
            }

            const cleanedRecord = pruneValue(
                buildDoctorRecord({
                    doctor,
                    listPageUrl: listUrl,
                    page: pageNumber,
                    pageRank: i + 1,
                    totalPages,
                    totalResults: payload.totalResults,
                    specialtyMap,
                }),
            );
            if (!cleanedRecord || typeof cleanedRecord !== 'object') continue;

            pendingRecords.push(cleanedRecord);
            pushedKeys.add(dedupeKey);
            pushedCount += 1;
            if (pendingRecords.length >= PUSH_BATCH_SIZE) await flushPending();
        }

        return 'pushed';
    };

    for (const startUrl of startUrls) {
        if (pushedCount >= resultsWanted) break;
        const currentUrl = new URL(startUrl);
        const requestedSpecialty = currentUrl.searchParams.get('specialty');
        const firstPage = toInt(currentUrl.searchParams.get('page')) ?? 1;
        const urlForPage = (pageNumber) => {
            const url = new URL(currentUrl.href);
            url.searchParams.set('page', String(pageNumber));
            return url.href;
        };

        // The first page establishes browser clearance; remaining pages reuse it over HTTP.
        let firstPayload = null;
        let lastError = null;
        for (let attempt = 0; attempt <= MAX_SESSION_RETRIES; attempt += 1) {
            await ensureSession();
            try {
                firstPayload = await httpGetPayload(urlForPage(firstPage));
                if (!firstPayload) firstPayload = await browserGetPayload(urlForPage(firstPage));
            } catch (error) {
                lastError = error;
            }
            if (firstPayload) break;
            if (attempt >= MAX_SESSION_RETRIES) break;
            log.warning(
                `No usable payload for ${urlForPage(firstPage)} (attempt ${attempt + 1}/${MAX_SESSION_RETRIES + 1}); rotating proxy session.${lastError ? ` Last error: ${lastError.message}` : ''}`,
            );
            await delay(getBackoffMs(attempt + 1));
            await rotateSession();
        }

        if (!firstPayload) {
            listingFailure = lastError ?? new Error(`No usable physician listing payload for ${urlForPage(firstPage)}`);
            log.error(`RateMDs did not return a usable physician listing for ${urlForPage(firstPage)}.`);
            break;
        }

        const firstResult = await processPayload(firstPayload, urlForPage(firstPage), requestedSpecialty);
        log.info(
            `Processed page ${firstPage} (${firstPayload.doctors.length} doctors). Pushed ${pushedCount}/${resultsWanted}.`,
        );
        if (firstResult === 'mismatch') {
            listingFailure = new Error(`Listing specialty mismatch for ${urlForPage(firstPage)}`);
            break;
        }
        if (firstResult === 'empty' || firstResult === 'done') break;

        const totalPages = firstPayload.totalPages ?? firstPage;
        const doctorsPerPage = Math.max(1, firstPayload.doctors.length || 10);
        const lastPage = Math.min(maxPages, totalPages, firstPage + Math.ceil(resultsWanted / doctorsPerPage));
        const remainingPages = [];
        for (let pageNumber = firstPage + 1; pageNumber <= lastPage; pageNumber += 1) remainingPages.push(pageNumber);
        if (!remainingPages.length) continue;

        const urls = remainingPages.map((pageNumber) => urlForPage(pageNumber));
        log.info(`Fetching ${urls.length} listing pages via HTTP (concurrency ${HTTP_CONCURRENCY}).`);
        const fetched = await mapWithConcurrency(urls, HTTP_CONCURRENCY, (url) => httpGetPayload(url));

        for (let i = 0; i < remainingPages.length; i += 1) {
            if (pushedCount >= resultsWanted) break;
            const pageNumber = remainingPages[i];
            const listUrl = urls[i];
            let payload = fetched[i];
            if (!payload) {
                log.warning(`HTTP fetch failed for ${listUrl}; falling back to the browser.`);
                payload = await browserGetPayload(listUrl);
            }
            if (!payload) {
                listingFailure = new Error(`No usable physician listing payload for ${listUrl}`);
                log.error(`RateMDs did not return a usable physician listing for ${listUrl}.`);
                break;
            }

            const result = await processPayload(payload, listUrl, requestedSpecialty);
            log.info(
                `Processed page ${pageNumber} (${payload.doctors.length} doctors). Pushed ${pushedCount}/${resultsWanted}.`,
            );
            if (result === 'mismatch') {
                listingFailure = new Error(`Listing specialty mismatch for ${listUrl}`);
                break;
            }
            if (result === 'empty' || result === 'done') break;
        }
    }

    await flushPending();

    if (pushedCount === 0 && !sawValidListingResponse && listingFailure) {
        throw listingFailure;
    }

    log.info(`Finished. Pushed ${pushedCount} unique records. Skipped ${duplicateCount} duplicate records.`);
} catch (error) {
    await flushPending().catch(() => {});
    if (session) {
        await session.browser.close().catch(() => {});
        session = null;
    }
    // Actor.exit() would report success, so a run without any usable listing must fail.
    await Actor.fail(`RateMDs run failed: ${error.message}`);
} finally {
    if (session) await session.browser.close().catch(() => {});
    await Actor.exit();
}
