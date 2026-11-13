import assert from 'node:assert/strict';
import test from 'node:test';

import {
    buildDoctorRecord,
    buildListingUrls,
    collectClinicHours,
    doctorMatchesSpecialty,
    extractDoctorListProps,
    parsePagePayload,
    pruneValue,
} from '../src/transform.js';

const doctor = {
    id: 12345,
    slug: 'jane-doe',
    full_name: 'Dr. Jane Doe',
    full_name_specialty: 'Dr. Jane Doe, Acupuncturist',
    specialty: 'acupuncturist',
    specialty_name: 'Acupuncturist',
    rating: { average: 4.7, count: 31 },
    url: '/doctor/jane-doe-12345/',
    verified: true,
    accepting_patients: false,
    location: {
        id: 777,
        slug: 'downtown-clinic',
        name: 'Downtown Clinic',
        address: '123 Main St',
        suite_on_display: 'Suite 4',
        postal_code: 'M5V 2T6',
        phone_number: '555-0100',
        city: { name: 'Toronto', province_slug: 'on', country_slug: 'ca' },
    },
    doctor_location_hours: [
        { location_id: 777, day_number: 2, day_of_week: 'Tuesday', opening_hour: '09:00', closing_hour: '17:00' },
        { location_id: 777, day_number: 1, day_of_week: 'Monday', opening_hour: '09:00', closing_hour: '17:00' },
        { location_id: 777, day_number: 1, day_of_week: 'Monday', opening_hour: '09:00', closing_hour: '17:00' },
    ],
};

test('extracts and parses the embedded listing payload', () => {
    const props = { doctorPage: { current_page: 2, total_pages: 6, count: 60, results: [doctor] } };
    const script = `window.DATA.doctor_list_props = JSON.parse(${JSON.stringify(JSON.stringify(props))});`;
    const parsed = parsePagePayload(extractDoctorListProps(script));

    assert.equal(parsed.currentPage, 2);
    assert.equal(parsed.totalPages, 6);
    assert.equal(parsed.totalResults, 60);
    assert.equal(parsed.doctors.length, 1);
});

test('rejects a page without the listing payload', () => {
    assert.equal(extractDoctorListProps('<html><title>Client Challenge</title></html>'), null);
    assert.equal(parsePagePayload(null), null);
    assert.equal(parsePagePayload({ doctorPage: {} }), null);
});

test('matches the requested specialty against payload spellings', () => {
    assert.equal(doctorMatchesSpecialty(doctor, 'acupuncturist'), true);
    assert.equal(doctorMatchesSpecialty(doctor, 'Acupuncturist'), true);
    assert.equal(doctorMatchesSpecialty({ specialty: 'family-physician' }, 'Family Physician'), true);
    assert.equal(doctorMatchesSpecialty(doctor, 'cardiologist'), false);
    assert.equal(doctorMatchesSpecialty(doctor, ''), true);
});

test('a startUrl wins over specialty and location', () => {
    const url = 'https://www.ratemds.com/best-doctors/?specialty=dentist&city=Ottawa&page=3';
    assert.deepEqual(buildListingUrls({ startUrl: url, specialty: 'cardiologist', location: 'Toronto' }), [url]);
});

test('builds a city-scoped listing from specialty and location', () => {
    const [url] = buildListingUrls({ specialty: 'acupuncturist', location: 'Toronto' });
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/best-doctors/');
    assert.equal(parsed.searchParams.get('specialty'), 'acupuncturist');
    assert.equal(parsed.searchParams.get('city'), 'Toronto');
});

test('canonicalizes the apex host and rejects a malformed startUrl', () => {
    assert.deepEqual(buildListingUrls({ startUrl: 'https://ratemds.com/best-doctors/?specialty=dentist' }), [
        'https://www.ratemds.com/best-doctors/?specialty=dentist',
    ]);
    assert.deepEqual(buildListingUrls({ startUrl: 'not a url' }), ['https://www.ratemds.com/not%20a%20url']);
});

test('maps a doctor into the dataset record', () => {
    const record = buildDoctorRecord({
        doctor,
        listPageUrl: 'https://www.ratemds.com/best-doctors/?specialty=acupuncturist&page=1',
        page: 1,
        pageRank: 1,
        totalPages: 6,
        totalResults: 60,
        specialtyMap: new Map([['acupuncturist', { id: 42, name: 'Acupuncturist' }]]),
    });

    assert.equal(record.name, 'Dr. Jane Doe');
    assert.equal(record.doctor_id, 12345);
    assert.equal(record.specialty, 'Acupuncturist');
    assert.equal(record.specialty_id, 42);
    assert.equal(record.rating, 4.7);
    assert.equal(record.review_count, 31);
    assert.equal(record.profile_url, 'https://www.ratemds.com/doctor/jane-doe-12345/');
    assert.equal(record.location, 'Toronto, ON');
    assert.equal(record.address, '123 Main St, Suite 4, Toronto ON M5V 2T6');
    assert.equal(record.phone, '555-0100');
    assert.equal(record.clinic_locations_count, 1);
    assert.equal(record.clinic_hours_count, 2);
    assert.equal(record.page, 1);
    assert.equal(record.total_pages, 6);
});

test('deduplicates clinic hours and sorts them by location and day', () => {
    const hours = collectClinicHours(doctor);
    assert.equal(hours.length, 2);
    assert.deepEqual(
        hours.map((hour) => hour.day_of_week),
        ['Monday', 'Tuesday'],
    );
});

test('prunes empty values and duplicates', () => {
    assert.deepEqual(pruneValue({ a: '', b: null, c: ' x ', d: [], e: {}, f: ['y', 'y', ''] }), { c: 'x', f: ['y'] });
});
