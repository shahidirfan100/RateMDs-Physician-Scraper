import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { chromium } from 'patchright';

const BASE_URL = 'https://www.ratemds.com';
const DEFAULT_RESULTS_WANTED = 20;
const DEFAULT_MAX_PAGES = 10;
const MAX_SESSION_RETRIES = 3;
const NAVIGATION_TIMEOUT_MS = 90_000;
const PAYLOAD_TIMEOUT_MS = 45_000;
const HTTP_TIMEOUT_MS = 30_000;
const HTTP_CONCURRENCY = 5;
const DEFAULT_PROXY_CONFIGURATION = {
    useApifyProxy: true,
    apifyProxyGroups: ['RESIDENTIAL'],
    apifyProxyCountry: 'US',
};
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'media']);
const BLOCKED_REQUEST_PATTERN = /(doubleclick\.net|googletagmanager\.com|google-analytics\.com|googlesyndication\.com|googleadservices\.com|amazon-adsystem\.com|pubmatic\.com|rubiconproject\.com|openx\.net|adnxs\.com|casalemedia\.com|adlightning\.com|adsrvr\.org|the-ozone-project\.com|openwebmp\.com|yellowblue\.io|ay\.delivery|htplayground\.com|hotjar\.com|clarity\.ms|facebook\.net|scorecardresearch\.com|moatads\.com|agkn\.com|criteo\.com|taboola\.com|outbrain\.com|adform\.net|smartadserver\.com|bidswitch\.net|sharethrough\.com|yieldmo\.com|triplelift\.com|teads\.tv|1rx\.io|3lift\.com)/i;

const strOrNull = (value) => {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized.length > 0 ? normalized : null;
};

const sanitizeInputObject = (value) => {
    if (!value || typeof value !== 'object') return {};
    const cleaned = {};
    for (const [key, raw] of Object.entries(value)) {
        if (raw === undefined || raw === null) continue;
        if (typeof raw === 'string' && raw.trim() === '') continue;
        if (Array.isArray(raw) && raw.length === 0) continue;
        cleaned[key] = raw;
    }
    return cleaned;
};
const hasSearchCriteria = (value) => {
    if (!value || typeof value !== 'object') return false;
    const hasStartUrls = Array.isArray(value.startUrls) && value.startUrls.length > 0;
    return Boolean(
        strOrNull(value.startUrl)
        || strOrNull(value.url)
        || hasStartUrls
        || strOrNull(value.specialty)
        || strOrNull(value.location),
    );
};

const toAbs = (href) => {
    if (!href) return null;
    try {
        return new URL(href, BASE_URL).href;
    } catch {
        return null;
    }
};

const normalizeRateMdsUrl = (href) => {
    const absolute = toAbs(href);
    if (!absolute) return null;

    try {
        const url = new URL(absolute);
        // The apex host 302-redirects to www and drops the query string, so canonicalize to www.
        if (url.hostname.toLowerCase() === 'ratemds.com') url.hostname = 'www.ratemds.com';
        return url.href;
    } catch {
        return null;
    }
};

const toInt = (value) => {
    const num = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(num) ? num : null;
};

const toFloat = (value) => {
    const num = Number.parseFloat(String(value ?? ''));
    return Number.isFinite(num) ? num : null;
};

const boolOrNull = (value) => (typeof value === 'boolean' ? value : null);

const normalizeSearchToken = (value) => {
    const normalized = strOrNull(value);
    return normalized ? normalized.toLowerCase().replace(/[^a-z0-9]+/g, '') : null;
};

const doctorMatchesSpecialty = (doctor, requestedSpecialty) => {
    const expected = normalizeSearchToken(requestedSpecialty);
    if (!expected) return true;

    const actualValues = [
        doctor?.specialty,
        doctor?.specialty_slug,
        doctor?.specialty_name,
        doctor?.vanity_specialty,
    ].flatMap((value) => (Array.isArray(value) ? value : [value]))
        .map(normalizeSearchToken)
        .filter(Boolean);

    return actualValues.includes(expected);
};

const normalizeStartUrls = (input) => {
    const urls = [];
    const add = (value) => {
        if (!value) return;
        if (typeof value === 'string') {
            const abs = normalizeRateMdsUrl(value);
            if (abs) urls.push(abs);
            return;
        }
        if (typeof value === 'object' && typeof value.url === 'string') {
            const abs = normalizeRateMdsUrl(value.url);
            if (abs) urls.push(abs);
        }
    };

    if (Array.isArray(input.startUrls)) input.startUrls.forEach(add);
    add(input.startUrl);
    add(input.url);

    if (!urls.length) {
        const fallback = new URL('/best-doctors/', BASE_URL);
        if (strOrNull(input.specialty)) fallback.searchParams.set('specialty', String(input.specialty).trim());
        // RateMDs filters listing pages with `city`, not `location`.
        if (strOrNull(input.location)) fallback.searchParams.set('city', String(input.location).trim());
        urls.push(fallback.href);
    }

    return [...new Set(urls)];
};

const extractDoctorListProps = (text) => {
    const match = text.match(/window\.DATA\.doctor_list_props\s*=\s*JSON\.parse\("([\s\S]*?)"\);/);
    if (!match) return null;

    try {
        const encodedJson = match[1];
        const decodedJson = JSON.parse(`"${encodedJson}"`);
        return JSON.parse(decodedJson);
    } catch {
        return null;
    }
};

const parsePagePayload = (doctorListProps) => {
    const doctorPage = doctorListProps?.doctorPage;
    if (!doctorPage || !Array.isArray(doctorPage.results)) return null;

    return {
        currentPage: toInt(doctorPage.current_page),
        totalPages: toInt(doctorPage.total_pages),
        totalResults: toInt(doctorPage.count),
        doctors: doctorPage.results,
    };
};

const normalizeAddress = (location) => {
    if (!location) return null;
    const suite = strOrNull(location.suite_on_display) || strOrNull(location.suite);
    const city = strOrNull(location.city?.name);
    const province = strOrNull(location.city?.province_slug)?.toUpperCase() || strOrNull(location.city?.province_name);
    const postalCode = strOrNull(location.postal_code);
    const locality = [city, province, postalCode].filter(Boolean).join(' ');
    return [strOrNull(location.address), suite, strOrNull(locality)].filter(Boolean).join(', ') || null;
};

const pickPrimaryLocation = (doctor) => (
    doctor?.location
    || doctor?.default_location
    || doctor?.doctor_locations_on_display?.[0]?.location
    || doctor?.doctor_locations?.[0]?.location
    || null
);

const normalizeClinicLocation = (location) => {
    if (!location) return null;
    const city = strOrNull(location.city?.name);
    const province = strOrNull(location.city?.province_name) || strOrNull(location.city?.province_slug)?.toUpperCase();
    const country = strOrNull(location.city?.country_name) || strOrNull(location.city?.country_slug)?.toUpperCase();

    return {
        location_id: toInt(location.id),
        location_slug: strOrNull(location.slug),
        location_name: strOrNull(location.name),
        location_category: strOrNull(location.category),
        address: normalizeAddress(location),
        city,
        province,
        country,
        postal_code: strOrNull(location.postal_code),
        phone: strOrNull(location.doc_location_phone_number || location.phone_number),
        website: strOrNull(location.website),
        latitude: toFloat(location.latitude),
        longitude: toFloat(location.longitude),
        map_url: strOrNull(location.map),
        location_url: toAbs(location.url),
    };
};

const collectClinicLocations = (doctor) => {
    const sources = [
        doctor?.location,
        doctor?.default_location,
        ...(Array.isArray(doctor?.doctor_locations_on_display) ? doctor.doctor_locations_on_display.map((x) => x?.location) : []),
        ...(Array.isArray(doctor?.doctor_locations) ? doctor.doctor_locations.map((x) => x?.location) : []),
    ];

    const deduped = [];
    const seen = new Set();
    for (const location of sources) {
        const normalized = normalizeClinicLocation(location);
        if (!normalized) continue;
        const dedupeKey = `${normalized.location_id ?? ''}|${normalized.location_slug ?? ''}|${normalized.address ?? ''}|${normalized.phone ?? ''}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        deduped.push(normalized);
    }

    return deduped;
};

const collectClinicHours = (doctor) => {
    if (!Array.isArray(doctor?.doctor_location_hours)) return [];

    const deduped = [];
    const seen = new Set();
    for (const hour of doctor.doctor_location_hours) {
        const normalized = {
            location_id: toInt(hour?.location?.id ?? hour?.location_id),
            day_number: toInt(hour?.day_number),
            day_of_week: strOrNull(hour?.day_of_week),
            opening_hour: strOrNull(hour?.opening_hour),
            closing_hour: strOrNull(hour?.closing_hour),
            formatted_hours: strOrNull(hour?.formatted_hours),
            timezone: strOrNull(hour?.timezone),
            timezone_abbreviation: strOrNull(hour?.timezone_abbreviation),
        };

        const dedupeKey = `${normalized.location_id ?? ''}|${normalized.day_number ?? ''}|${normalized.opening_hour ?? ''}|${normalized.closing_hour ?? ''}|${normalized.timezone ?? ''}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        deduped.push(normalized);
    }

    deduped.sort((a, b) => {
        const locA = a.location_id ?? Number.MAX_SAFE_INTEGER;
        const locB = b.location_id ?? Number.MAX_SAFE_INTEGER;
        if (locA !== locB) return locA - locB;
        return (a.day_number ?? Number.MAX_SAFE_INTEGER) - (b.day_number ?? Number.MAX_SAFE_INTEGER);
    });

    return deduped;
};

const pruneValue = (value) => {
    if (value === null || value === undefined) return undefined;

    if (typeof value === 'string') {
        const cleaned = value.trim();
        return cleaned.length > 0 ? cleaned : undefined;
    }

    if (Array.isArray(value)) {
        const cleanedArray = value
            .map(pruneValue)
            .filter((item) => item !== undefined);
        if (cleanedArray.length === 0) return undefined;

        const deduped = [];
        const seen = new Set();
        for (const item of cleanedArray) {
            const key = typeof item === 'object' ? JSON.stringify(item) : String(item);
            if (seen.has(key)) continue;
            seen.add(key);
            deduped.push(item);
        }
        return deduped.length > 0 ? deduped : undefined;
    }

    if (typeof value === 'object') {
        const cleanedObject = {};
        for (const [key, nestedValue] of Object.entries(value)) {
            const cleanedValue = pruneValue(nestedValue);
            if (cleanedValue !== undefined) cleanedObject[key] = cleanedValue;
        }
        return Object.keys(cleanedObject).length > 0 ? cleanedObject : undefined;
    }

    return value;
};

const buildDoctorRecord = ({ doctor, listPageUrl, page, pageRank, totalPages, totalResults, specialtyMap }) => {
    const location = pickPrimaryLocation(doctor);
    const clinicLocations = collectClinicLocations(doctor);
    const clinicHours = collectClinicHours(doctor);
    const city = strOrNull(location?.city?.name) || strOrNull(doctor?.city_name);
    const province = strOrNull(location?.city?.province_name) || strOrNull(location?.city?.province_slug)?.toUpperCase();
    const country = strOrNull(location?.city?.country_name) || strOrNull(location?.city?.country_slug)?.toUpperCase();
    const specialtySlug = strOrNull(doctor?.specialty);
    const specialtyMeta = specialtySlug ? specialtyMap.get(specialtySlug.toLowerCase()) : null;

    return {
        name: strOrNull(doctor?.full_name || doctor?.name),
        full_name_specialty: strOrNull(doctor?.full_name_specialty),
        specialty: strOrNull(doctor?.specialty_name || doctor?.specialty),
        specialty_slug: specialtySlug,
        specialty_id: toInt(specialtyMeta?.id),
        specialty_api_name: strOrNull(specialtyMeta?.name),
        vanity_specialty: strOrNull(doctor?.vanity_specialty),
        doctor_id: toInt(doctor?.id),
        doctor_slug: strOrNull(doctor?.slug),
        rating: toFloat(doctor?.rating?.average),
        review_count: toInt(doctor?.rating?.count),
        sample_rating_comment: strOrNull(doctor?.sample_rating_comment),
        sample_rating_pk: toInt(doctor?.sample_rating_pk),
        profile_url: toAbs(doctor?.url),
        verified: boolOrNull(doctor?.verified),
        enhanced_ad_enabled: boolOrNull(doctor?.enhanced_ad_enabled),
        accepting_patients: boolOrNull(doctor?.accepting_patients),
        accepting_virtual_appointments: boolOrNull(doctor?.accepting_virtual_appointments),
        accepting_virtual_appointments_zocdoc: boolOrNull(doctor?.accepting_virtual_appointments_zocdoc),
        appointments_type: strOrNull(doctor?.appointments_type),
        appointments_enabled: boolOrNull(doctor?.appointments_enabled),
        appointments_available: boolOrNull(doctor?.appointments_available),
        appointments_custom_url: strOrNull(doctor?.appointments_custom_url),
        appointments_enabled_zocdoc: boolOrNull(doctor?.appointments_enabled_zocdoc),
        appointments_enabled_doctor_com: boolOrNull(doctor?.appointments_enabled_doctor_com),
        zocdoc_doctor_profile_url: strOrNull(doctor?.zocdoc_doctor_profile_url),
        doctor_com_id: strOrNull(doctor?.doctor_com_id),
        is_doctor_com_provider_enhanced: boolOrNull(doctor?.is_doctor_com_provider_enhanced),
        ratings_disabled: boolOrNull(doctor?.ratings_disabled),
        is_promoted_doctor: boolOrNull(doctor?.is_promoted_doctor),
        display_address_on_listings: boolOrNull(doctor?.display_address_on_listings),
        display_call_now_button: boolOrNull(doctor?.display_call_now_button),
        accepting_patients_badge: boolOrNull(doctor?.accepting_patients_badge),
        virtual_visits_badge: boolOrNull(doctor?.virtual_visits_badge),
        online_scheduling_badge: boolOrNull(doctor?.online_scheduling_badge),
        location: [city, province].filter(Boolean).join(', ') || null,
        city,
        province,
        country,
        address: normalizeAddress(location),
        postal_code: strOrNull(location?.postal_code),
        phone: strOrNull(location?.doc_location_phone_number || location?.phone_number),
        website: strOrNull(location?.website),
        location_name: strOrNull(location?.name),
        location_category: strOrNull(location?.category),
        location_latitude: toFloat(location?.latitude),
        location_longitude: toFloat(location?.longitude),
        location_map: strOrNull(location?.map),
        page,
        page_rank: pageRank,
        total_pages: totalPages,
        total_results: totalResults,
        list_page_url: listPageUrl,
        clinic_locations_count: clinicLocations.length,
        clinic_locations: clinicLocations,
        clinic_hours_count: clinicHours.length,
        clinic_hours: clinicHours,
        ga_provider_data: doctor?.ga_provider_data ?? null,
        scraped_at: new Date().toISOString(),
    };
};

const delay = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});

const toProxyOption = (proxyUrl) => {
    const parsed = new URL(proxyUrl);
    return {
        server: `${parsed.protocol}//${parsed.host}`,
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
    };
};

const loadInput = async () => {
    const runtimeInput = sanitizeInputObject((await Actor.getInput()) ?? {});
    if (Actor.isAtHome() || hasSearchCriteria(runtimeInput)) return runtimeInput;

    try {
        const rawInputFile = (await readFile('INPUT.json', 'utf8')).replace(/^\uFEFF/, '');
        const localFallback = sanitizeInputObject(JSON.parse(rawInputFile));
        return { ...localFallback, ...runtimeInput };
    } catch {
        return runtimeInput;
    }
};

const createProxyConfiguration = async (input) => {
    const provided = input.proxyConfiguration && typeof input.proxyConfiguration === 'object'
        ? input.proxyConfiguration
        : {};
    const hasCustomProxyUrls = Array.isArray(provided.proxyUrls) && provided.proxyUrls.length > 0;

    if (hasCustomProxyUrls) {
        return { configuration: await Actor.createProxyConfiguration({ proxyUrls: provided.proxyUrls }), source: 'custom' };
    }

    if (Actor.isAtHome() && provided.useApifyProxy !== false) {
        const configuration = await Actor.createProxyConfiguration({
            useApifyProxy: true,
            apifyProxyGroups: provided.apifyProxyGroups ?? DEFAULT_PROXY_CONFIGURATION.apifyProxyGroups,
            apifyProxyCountry: provided.apifyProxyCountry ?? DEFAULT_PROXY_CONFIGURATION.apifyProxyCountry,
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
            const found = await page.evaluate(
                () => [...document.querySelectorAll('script')]
                    .some((script) => script.textContent.includes('window.DATA.doctor_list_props')),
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
        const script = [...document.querySelectorAll('script')]
            .find((element) => element.textContent.includes('window.DATA.doctor_list_props'));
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
    try {
        const response = await context.request.get(listUrl, { timeout: HTTP_TIMEOUT_MS });
        if (response.status() !== 200) return null;
        const html = await response.text();
        return parsePagePayload(extractDoctorListProps(html));
    } catch {
        return null;
    }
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
        const response = await session.context.request.get(`${BASE_URL}/api/specialty/`, { timeout: NAVIGATION_TIMEOUT_MS });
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

try {
    const input = await loadInput();
    if (!hasSearchCriteria(input)) {
        throw new Error('Provide a startUrl or a specialty/location to search RateMDs.');
    }

    const resultsWanted = Math.max(1, toInt(input.results_wanted) ?? DEFAULT_RESULTS_WANTED);
    const configuredMaxPages = Math.max(1, toInt(input.max_pages) ?? DEFAULT_MAX_PAGES);
    const minimumPagesForTarget = Math.max(1, Math.ceil(resultsWanted / 10));
    const maxPages = Math.max(configuredMaxPages, minimumPagesForTarget);
    const startUrls = normalizeStartUrls(input);

    const { configuration: proxyConfiguration, source: proxySource } = await createProxyConfiguration(input);

    log.info('Starting RateMDs listing extractor via patchright.', {
        startUrls,
        resultsWanted,
        configuredMaxPages,
        minimumPagesForTarget,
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
                `Rejected listing payload for ${listUrl}; `
                + `requested specialty=${requestedSpecialty}, mismatched records=${mismatched}/${payload.doctors.length}`,
            );
            return 'mismatch';
        }

        sawValidListingResponse = true;
        if (payload.doctors.length === 0) return 'empty';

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

            const rawRecord = buildDoctorRecord({
                doctor,
                listPageUrl: listUrl,
                page: pageNumber,
                pageRank: i + 1,
                totalPages,
                totalResults: payload.totalResults,
                specialtyMap,
            });

            const cleanedRecord = pruneValue(rawRecord);
            if (!cleanedRecord || typeof cleanedRecord !== 'object') continue;

            await Actor.pushData(cleanedRecord);
            pushedKeys.add(dedupeKey);
            pushedCount += 1;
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

        // The first page establishes the browser clearance; remaining pages use fast HTTP.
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
            await rotateSession();
        }

        if (!firstPayload) {
            listingFailure = lastError ?? new Error(`No usable physician listing payload for ${urlForPage(firstPage)}`);
            log.error(`RateMDs did not return a usable physician listing for ${urlForPage(firstPage)}.`);
            break;
        }

        const firstResult = await processPayload(firstPayload, urlForPage(firstPage), requestedSpecialty);
        log.info(`Processed page ${firstPage} (${firstPayload.doctors.length} doctors). Pushed ${pushedCount}/${resultsWanted}.`);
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
            log.info(`Processed page ${pageNumber} (${payload.doctors.length} doctors). Pushed ${pushedCount}/${resultsWanted}.`);
            if (result === 'mismatch') {
                listingFailure = new Error(`Listing specialty mismatch for ${listUrl}`);
                break;
            }
            if (result === 'empty' || result === 'done') break;
        }
    }

    if (pushedCount === 0 && !sawValidListingResponse && listingFailure) {
        log.error(`RateMDs did not return a usable physician listing response: ${listingFailure.message}`);
        throw listingFailure;
    }

    log.info(`Finished. Pushed ${pushedCount} unique records. Skipped ${duplicateCount} duplicate records.`);
} finally {
    if (session) await session.browser.close().catch(() => {});
    await Actor.exit();
}
