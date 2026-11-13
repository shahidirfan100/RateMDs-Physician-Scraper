export const BASE_URL = 'https://www.ratemds.com';

export const strOrNull = (value) => {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized.length > 0 ? normalized : null;
};

export const toInt = (value) => {
    const num = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(num) ? num : null;
};

export const toFloat = (value) => {
    const num = Number.parseFloat(String(value ?? ''));
    return Number.isFinite(num) ? num : null;
};

const boolOrNull = (value) => (typeof value === 'boolean' ? value : null);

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
        // The apex host 302-redirects to www and drops the query string.
        if (url.hostname.toLowerCase() === 'ratemds.com') url.hostname = 'www.ratemds.com';
        return url.href;
    } catch {
        return null;
    }
};

// A supplied startUrl is authoritative; specialty and location only build one when no URL is given.
export const buildListingUrls = (input) => {
    const explicit = strOrNull(input?.startUrl);
    if (explicit) {
        const absolute = normalizeRateMdsUrl(explicit);
        return absolute ? [absolute] : [];
    }

    const url = new URL('/best-doctors/', BASE_URL);
    if (strOrNull(input?.specialty)) url.searchParams.set('specialty', String(input.specialty).trim());
    // The site filters listings with `city`; a `location` parameter is ignored.
    if (strOrNull(input?.location)) url.searchParams.set('city', String(input.location).trim());
    return [url.href];
};

const normalizeSearchToken = (value) => {
    const normalized = strOrNull(value);
    return normalized ? normalized.toLowerCase().replace(/[^a-z0-9]+/g, '') : null;
};

export const doctorMatchesSpecialty = (doctor, requestedSpecialty) => {
    const expected = normalizeSearchToken(requestedSpecialty);
    if (!expected) return true;

    const actualValues = [doctor?.specialty, doctor?.specialty_slug, doctor?.specialty_name, doctor?.vanity_specialty]
        .flatMap((value) => (Array.isArray(value) ? value : [value]))
        .map(normalizeSearchToken)
        .filter(Boolean);

    return actualValues.includes(expected);
};

export const extractDoctorListProps = (text) => {
    const match = text.match(/window\.DATA\.doctor_list_props\s*=\s*JSON\.parse\("([\s\S]*?)"\);/);
    if (!match) return null;

    try {
        const decodedJson = JSON.parse(`"${match[1]}"`);
        return JSON.parse(decodedJson);
    } catch {
        return null;
    }
};

export const parsePagePayload = (doctorListProps) => {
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

const pickPrimaryLocation = (doctor) =>
    doctor?.location ||
    doctor?.default_location ||
    doctor?.doctor_locations_on_display?.[0]?.location ||
    doctor?.doctor_locations?.[0]?.location ||
    null;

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

export const collectClinicLocations = (doctor) => {
    const sources = [
        doctor?.location,
        doctor?.default_location,
        ...(Array.isArray(doctor?.doctor_locations_on_display)
            ? doctor.doctor_locations_on_display.map((x) => x?.location)
            : []),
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

export const collectClinicHours = (doctor) => {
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

export const pruneValue = (value) => {
    if (value === null || value === undefined) return undefined;

    if (typeof value === 'string') {
        const cleaned = value.trim();
        return cleaned.length > 0 ? cleaned : undefined;
    }

    if (Array.isArray(value)) {
        const cleanedArray = value.map(pruneValue).filter((item) => item !== undefined);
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

export const buildDoctorRecord = ({ doctor, listPageUrl, page, pageRank, totalPages, totalResults, specialtyMap }) => {
    const location = pickPrimaryLocation(doctor);
    const clinicLocations = collectClinicLocations(doctor);
    const clinicHours = collectClinicHours(doctor);
    const city = strOrNull(location?.city?.name) || strOrNull(doctor?.city_name);
    const province =
        strOrNull(location?.city?.province_name) || strOrNull(location?.city?.province_slug)?.toUpperCase();
    const country = strOrNull(location?.city?.country_name) || strOrNull(location?.city?.country_slug)?.toUpperCase();
    const specialtySlug = strOrNull(doctor?.specialty);
    const specialtyMeta = specialtySlug ? specialtyMap?.get(specialtySlug.toLowerCase()) : null;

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
