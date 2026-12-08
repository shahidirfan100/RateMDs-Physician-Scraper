## What does RateMDs Physician Scraper do?

RateMDs Physician Scraper collects physician listings from RateMDs.com by specialty and city, or from a listing URL you supply. Each record includes the doctor name, specialty, rating, review count, profile link, contact details, clinic locations, and opening hours. Use it to build or refresh a healthcare directory without copying pages by hand.

## Why use RateMDs Physician Scraper?

- **Structured physician records** - Get names, specialties, ratings, review counts, and profile links in one dataset instead of reading pages.
- **Specialty and city scoping** - Search a specialty only, or narrow it to one city.
- **Clinic detail** - Collect every clinic location for a physician, with address, phone, website, coordinates, and weekly hours.
- **Pagination built in** - The Actor follows listing pages until it reaches your result target or page cap.
- **Clean output** - Duplicate physicians are skipped and empty fields are removed, so the dataset is ready for a spreadsheet or a database.

## What data can you extract from RateMDs?

| Field group | What you get |
|-------------|--------------|
| Identity | `name`, `full_name_specialty`, `doctor_id`, `doctor_slug`, `profile_url` |
| Specialty | `specialty`, `specialty_slug`, `specialty_id`, `specialty_api_name`, `vanity_specialty` |
| Ratings | `rating`, `review_count`, `sample_rating_comment`, `sample_rating_pk` |
| Availability | `verified`, `accepting_patients`, `accepting_virtual_appointments`, `appointments_enabled`, `appointments_available`, `appointments_type`, `appointments_custom_url` |
| Booking partners | Zocdoc and Doctor.com flags plus `zocdoc_doctor_profile_url` and `doctor_com_id` |
| Listing flags | `is_promoted_doctor`, `enhanced_ad_enabled`, `ratings_disabled`, `display_address_on_listings`, `display_call_now_button`, `accepting_patients_badge`, `virtual_visits_badge`, `online_scheduling_badge` |
| Location | `location`, `city`, `province`, `country`, `address`, `postal_code` |
| Contact | `phone`, `website` |
| Clinic | `location_name`, `location_category`, `clinic_locations`, `clinic_locations_count` |
| Hours | `clinic_hours`, `clinic_hours_count` |
| Coordinates | `location_latitude`, `location_longitude`, `location_map` |
| Run context | `page`, `page_rank`, `total_pages`, `total_results`, `list_page_url`, `scraped_at` |

## How to use RateMDs Physician Scraper

1. Open the Actor on Apify Store.
2. Enter a specialty such as `acupuncturist` or `dentist`, and optionally a city such as `Toronto`.
3. Optionally paste a RateMDs listing URL in **Start URL** instead. When a Start URL is set, the specialty and location fields are ignored.
4. Set how many physicians you want and the page cap.
5. Run the Actor and download the dataset, or connect it to your workflow.

## Input Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `startUrl` | String | No | - | RateMDs listing URL. Takes precedence over `specialty` and `location`. |
| `specialty` | String | No | `acupuncturist` | Specialty slug to search, for example `acupuncturist`, `dentist`, or `family-gp`. |
| `location` | String | No | - | City to filter the listing by, for example `Toronto`. |
| `results_wanted` | Integer | No | `20` | Stop after this many physicians. Minimum `20`. |
| `max_pages` | Integer | No | `10` | Hard cap on listing pages per run. |
| `proxyConfiguration` | Object | No | No proxy | Off by default. If a run returns no listings from your region, enable Apify Proxy or supply your own US or Canada residential proxy URLs. |

## Output Data

| Field | Type | Description |
|-------|------|-------------|
| `name` | String | Physician name as listed |
| `full_name_specialty` | String | Name including credentials, as listed |
| `specialty` | String | Specialty display name |
| `specialty_slug` | String | Specialty slug used by RateMDs |
| `specialty_id` | Integer | RateMDs specialty ID |
| `specialty_api_name` | String | Canonical specialty name |
| `vanity_specialty` | String | Custom specialty label when the profile has one |
| `doctor_id` | Integer | RateMDs doctor ID |
| `doctor_slug` | String | RateMDs doctor slug |
| `rating` | Number | Average rating |
| `review_count` | Integer | Number of reviews |
| `sample_rating_comment` | String | One sample review comment |
| `sample_rating_pk` | Integer | ID of the sample review |
| `profile_url` | String | Doctor profile URL |
| `verified` | Boolean | Verified profile badge |
| `accepting_patients` | Boolean | Accepting new patients |
| `accepting_virtual_appointments` | Boolean | Offers virtual visits |
| `appointments_enabled` | Boolean | Online booking enabled |
| `appointments_available` | Boolean | Appointment slots shown |
| `appointments_type` | String | Booking mode reported by RateMDs |
| `appointments_custom_url` | String | Custom booking URL |
| `accepting_virtual_appointments_zocdoc` | Boolean | Virtual visits through Zocdoc |
| `appointments_enabled_zocdoc` | Boolean | Booking enabled through Zocdoc |
| `appointments_enabled_doctor_com` | Boolean | Booking enabled through Doctor.com |
| `zocdoc_doctor_profile_url` | String | Zocdoc profile URL |
| `doctor_com_id` | String | Doctor.com provider ID |
| `is_doctor_com_provider_enhanced` | Boolean | Enhanced Doctor.com provider flag |
| `is_promoted_doctor` | Boolean | Promoted listing flag |
| `enhanced_ad_enabled` | Boolean | Enhanced ad flag |
| `ratings_disabled` | Boolean | Ratings hidden on the listing |
| `display_address_on_listings` | Boolean | Address shown on listings |
| `display_call_now_button` | Boolean | Call button shown on listings |
| `accepting_patients_badge` | Boolean | Accepting patients badge |
| `virtual_visits_badge` | Boolean | Virtual visits badge |
| `online_scheduling_badge` | Boolean | Online scheduling badge |
| `location` | String | City and province or state |
| `city` | String | City |
| `province` | String | Province or state |
| `country` | String | Country |
| `address` | String | Primary clinic address |
| `postal_code` | String | Postal or ZIP code |
| `phone` | String | Primary clinic phone |
| `website` | String | Primary clinic website |
| `location_name` | String | Primary clinic name |
| `location_category` | String | Clinic category |
| `location_latitude` | Number | Primary clinic latitude |
| `location_longitude` | Number | Primary clinic longitude |
| `location_map` | String | Map image URL |
| `clinic_locations` | Array | Every clinic location, with address, phone, website, and coordinates |
| `clinic_locations_count` | Integer | Number of clinic locations |
| `clinic_hours` | Array | Weekly hours per clinic, with day, opening and closing time, and timezone |
| `clinic_hours_count` | Integer | Number of hour entries |
| `page` | Integer | Listing page number |
| `page_rank` | Integer | Position on the listing page |
| `total_pages` | Integer | Pages available for the search |
| `total_results` | Integer | Physicians available for the search |
| `list_page_url` | String | Listing page that produced the record |
| `ga_provider_data` | Object | Additional provider metadata supplied by the listing page |
| `scraped_at` | String | ISO timestamp of collection |

## Usage Examples

### Collect Acupuncturists Nationwide

Uses the default specialty and collects the first 20 physicians:

```json
{
  "specialty": "acupuncturist",
  "results_wanted": 20
}
```

### Collect Physicians in One City

Adds a city filter to a specialty search:

```json
{
  "specialty": "dentist",
  "location": "Toronto",
  "results_wanted": 100,
  "max_pages": 10
}
```

### Start From a Listing URL

Processes that exact listing, including its filters, and ignores `specialty` and `location`:

```json
{
  "startUrl": "https://www.ratemds.com/best-doctors/?specialty=cardiologist&city=Ottawa",
  "results_wanted": 50,
  "max_pages": 5
}
```

## Sample Output

One record from a run with `{"specialty": "acupuncturist"}`. Arrays are shortened to one entry here.

```json
{
  "name": "Dr. Zahra Mazanderani (Dr.TCM)",
  "full_name_specialty": "Dr. Zahra Mazanderani (Dr.TCM)",
  "specialty": "Acupuncturist",
  "specialty_slug": "acupuncturist",
  "specialty_id": 45,
  "specialty_api_name": "Acupuncturist",
  "doctor_id": 2165038,
  "doctor_slug": "zahra-mazanderani-vancouver-bc-ca",
  "rating": 4.9936224489795915,
  "review_count": 392,
  "profile_url": "https://www.ratemds.com/doctor-ratings/zahra-mazanderani-vancouver-bc-ca/",
  "verified": true,
  "accepting_patients": true,
  "appointments_enabled": false,
  "is_promoted_doctor": false,
  "location": "Vancouver, British Columbia",
  "city": "Vancouver",
  "province": "British Columbia",
  "country": "Canada",
  "address": "1055 West Georgia, Suite 112, Vancouver BC v6e3p1",
  "postal_code": "v6e3p1",
  "phone": "(604) 428-8313",
  "website": "https://www.loyalmedicalclinic.com/",
  "location_name": "Loyal Medical Clinic",
  "location_latitude": 49.285419,
  "location_longitude": -123.121943,
  "page": 1,
  "page_rank": 1,
  "total_pages": 1000,
  "total_results": 25204,
  "clinic_locations_count": 2,
  "clinic_locations": [
    {
      "location_id": 2177142,
      "location_slug": "ca-bc-vancouver-loyal-medical-clinic",
      "location_name": "Loyal Medical Clinic",
      "address": "1055 West Georgia, Suite 112, Vancouver BC v6e3p1",
      "city": "Vancouver",
      "province": "British Columbia",
      "country": "Canada",
      "phone": "(604) 428-8313",
      "website": "https://www.loyalmedicalclinic.com/",
      "latitude": 49.285419,
      "longitude": -123.121943,
      "location_url": "https://www.ratemds.com/clinic/ca-bc-vancouver-loyal-medical-clinic/"
    }
  ],
  "clinic_hours_count": 5,
  "clinic_hours": [
    {
      "location_id": 2177142,
      "day_number": 1,
      "day_of_week": "Monday",
      "formatted_hours": "10:00 AM - 05:00 PM",
      "timezone": "America/Vancouver",
      "timezone_abbreviation": "PST"
    }
  ],
  "scraped_at": "2026-12-08T09:09:04.591Z"
}
```

## Tips for Best Results

- Use the specialty slug the site uses, such as `acupuncturist`, `dentist`, or `family-gp`.
- Add `location` to keep a run focused on one city. RateMDs may still include nearby cities in its own city scope.
- Start with `results_wanted` at 20 and raise it after checking the dataset preview.
- `max_pages` is a hard cap. If a search has many pages, raise it to reach a larger result target.
- Some fields are empty for some physicians. Website, coordinates, and clinic hours depend on what the clinic publishes.

## Integrations

- **Google Sheets** - Load physician records into a shared sheet.
- **Airtable** - Build a searchable provider database.
- **Webhooks** - Trigger a downstream process after each run.
- **Make or Zapier** - Connect the dataset to no-code workflows.
- **API** - Read datasets programmatically from your own systems.

### Export Formats

Datasets can be downloaded as JSON, CSV, Excel, XML, or HTML.

## Frequently Asked Questions

### How many physicians can I collect per run?

The run stops at `results_wanted` or when `max_pages` is reached, whichever comes first. RateMDs reports thousands of results for broad specialties, so the page cap is usually the limiting factor.

### Does the Actor handle pagination automatically?

Yes. It follows listing pages until it reaches your result target or page cap.

### Can I collect several specialties or cities in one run?

No. One run handles one search. Start separate runs or tasks for each specialty and city pair.

### Can I use a RateMDs URL instead of a specialty?

Yes. Put the listing URL in `startUrl`. The Actor uses that URL as supplied and ignores `specialty` and `location`.

### Why are some fields missing for certain physicians?

Some physicians do not publish a website, coordinates, or clinic hours. Empty fields are removed from the record instead of being written as `null`.

### Is full review text included?

No. Each record includes `review_count` and one `sample_rating_comment`. Full review histories are not collected.

### Does the Actor visit every doctor profile page?

No. Records come from listing pages, which is why runs finish quickly. Some profile-only details are not part of the dataset.

### Do I need a proxy?

No. RateMDs returned listings without a proxy in testing. If a run returns no listings from your region, enable Apify Proxy or add US or Canada residential proxy URLs in `proxyConfiguration`.

### Can I run this Actor on a schedule?

Yes. Schedule it in Apify Console to refresh a directory daily or weekly.

## Related Actors

- [RateMDs Physician Review Scraper](https://apify.com/shahidirfan/ratemds-physician-review-scraper)
- [HealthGrades Scraper](https://apify.com/shahidirfan/healthgrades-scraper)
- [Oladoc Doctors Scraper](https://apify.com/shahidirfan/oladoc-scraper)

## Support

For issues or feature requests, use the Actor issue tracker or Apify Console support channels.

### Resources

- [Apify Documentation](https://docs.apify.com/)
- [Apify API Reference](https://docs.apify.com/api/v2)
- [Apify Schedules](https://docs.apify.com/platform/schedules)

## Legal Notice

This Actor collects publicly available physician listing data from RateMDs. You are responsible for complying with RateMDs terms, local privacy laws, and any rules that apply to healthcare provider data in your jurisdiction.
