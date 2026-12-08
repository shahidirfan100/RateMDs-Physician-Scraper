import { Actor, log } from 'apify';
import { ProxyAgent } from 'undici';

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
const REQUEST_TIMEOUT_MS = 30_000;
const HTTP_CONCURRENCY = 5;
const HTTP_RETRY_ATTEMPTS = 3;
// shortcut: a long Retry-After is capped at 8s, raise the cap if the target starts sending minute-scale waits.
const MAX_BACKOFF_MS = 8_000;
const PUSH_BATCH_SIZE = 25;
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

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

let sessionCounter = 0;

// A plain HTTP/1.1 client with a browser-like header set; the target answers this
// directly with the listing HTML, while a real browser or an inconsistent client
// header set gets the proof-of-work challenge instead.
const createHttpClient = async (proxyConfiguration) => {
    // A fresh session id gives a different proxy IP, which is what a block needs to clear.
    sessionCounter += 1;
    const sessionId = `ratemds_${Date.now()}_${sessionCounter}`;
    const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl(sessionId) : undefined;
    const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;

    const client = async (url) => {
        const response = await fetch(url, {
            headers: {
                'user-agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
                accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'accept-language': 'en-US,en;q=0.9',
            },
            ...(dispatcher ? { dispatcher } : {}),
            redirect: 'follow',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        return { statusCode: response.status, body: await response.text(), headers: response.headers };
    };

    return client;
};

// The target answers a plain HTTP client with either the listing HTML or a bot wall
// (202 proof-of-work challenge, 403/406 block, 429 rate limit). Only the last two are worth retrying.
const fetchListingPage = async (client, listUrl) => {
    for (let attempt = 1; attempt <= HTTP_RETRY_ATTEMPTS; attempt += 1) {
        try {
            const response = await client(listUrl);
            const status = response.statusCode;

            if (status === 200) {
                const payload = parsePagePayload(extractDoctorListProps(response.body));
                if (payload) return payload;
                log.warning(`HTTP 200 without a doctor payload for ${listUrl} (${response.body.length} bytes).`);
                return null;
            }

            if (status === 202 || status === 403 || status === 406) {
                log.warning(
                    `RateMDs returned HTTP ${status} for ${listUrl}; the request was challenged or blocked, ` +
                        'which this client cannot solve. Enable Apify Proxy or a residential proxy country that the site accepts.',
                );
                return null;
            }

            if (!RETRYABLE_HTTP_STATUS.has(status) || attempt === HTTP_RETRY_ATTEMPTS) {
                log.warning(`HTTP ${status} for ${listUrl} after ${attempt} attempt(s).`);
                return null;
            }
            await delay(getBackoffMs(attempt, response.headers.get('retry-after')));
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

const pageFetcher = (client) => (url) => fetchListingPage(client, url);

const fetchSpecialtyMap = async (client) => {
    const specialtyMap = new Map();
    try {
        const response = await client(`${BASE_URL}/api/specialty/`);
        if (response.statusCode !== 200) {
            log.warning(`Could not load /api/specialty/ metadata: HTTP ${response.statusCode}`);
            return specialtyMap;
        }
        const payload = JSON.parse(response.body);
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
        extractionSource: 'window.DATA.doctor_list_props (HTTP listing payload)',
        auxiliaryApiEndpoints: ['/api/specialty/'],
        proxySource,
    });

    let client = await createHttpClient(proxyConfiguration);
    const specialtyMap = await fetchSpecialtyMap(client);

    let pushedCount = 0;
    let duplicateCount = 0;
    let sawValidListingResponse = false;
    let listingFailure = null;
    const pushedKeys = new Set();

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

        let firstPayload = null;
        let lastError = null;
        for (let attempt = 0; attempt <= MAX_SESSION_RETRIES; attempt += 1) {
            try {
                firstPayload = await fetchListingPage(client, urlForPage(firstPage));
            } catch (error) {
                lastError = error;
            }
            if (firstPayload) break;
            if (attempt >= MAX_SESSION_RETRIES) break;
            log.warning(
                `No usable payload for ${urlForPage(firstPage)} (attempt ${attempt + 1}/${MAX_SESSION_RETRIES + 1}); rotating proxy session.${lastError ? ` Last error: ${lastError.message}` : ''}`,
            );
            await delay(getBackoffMs(attempt + 1));
            client = await createHttpClient(proxyConfiguration);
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
        log.info(`Fetching ${urls.length} listing pages (concurrency ${HTTP_CONCURRENCY}).`);
        const fetched = await mapWithConcurrency(urls, HTTP_CONCURRENCY, pageFetcher(client));

        for (let i = 0; i < remainingPages.length; i += 1) {
            if (pushedCount >= resultsWanted) break;
            const pageNumber = remainingPages[i];
            const listUrl = urls[i];
            const payload = fetched[i];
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
    // Actor.exit() would report success, so a run without any usable listing must fail.
    await Actor.fail(`RateMDs run failed: ${error.message}`);
} finally {
    await Actor.exit();
}
