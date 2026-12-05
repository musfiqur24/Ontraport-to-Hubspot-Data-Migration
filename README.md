# Ontraport CSV Exporter

## Fresh server deployment

On the new server, create `.env` from `.env.example` and configure the intended
Ontraport account, the new HubSpot portal's access token, contact property names,
`POSTGRES_PASSWORD`, and `MIGRATION_CONTROL_TOKEN`. Use an alphanumeric PostgreSQL
password as described in `.env.example`. Create the two HubSpot checkbox
properties described below before starting migration workers.

Use the dedicated Compose project `ontraport-production` for this deployment.
On its first deployment it creates a new PostgreSQL volume, separate from any
test project's volume. Migration progress lives in PostgreSQL, not in the source
checkout. Do not copy a previous database volume or restore its backup.

Run these commands from the project directory on the new server:

```bash
docker compose -p ontraport-production build
docker compose -p ontraport-production up -d db
docker compose -p ontraport-production run --rm app npx prisma migrate deploy
docker compose -p ontraport-production run --rm app node scripts/migrate_activities.js init
docker compose -p ontraport-production run --rm app node scripts/migrate_activities.js sync-contacts
docker compose -p ontraport-production run --rm app node scripts/migrate_activities.js sync-source-contacts
docker compose -p ontraport-production run --rm app node scripts/migrate_activities.js dry-run
docker compose -p ontraport-production run --rm app node scripts/migrate_activities.js status
```

Check that `init` reports the intended source account and HubSpot portal. After
reviewing the dry run, start processing:

```bash
docker compose -p ontraport-production up -d app
docker compose -p ontraport-production logs --tail=100 -f app
```

For four additional contact workers, run
`docker compose -p ontraport-production up -d contact-worker`.
The `contact-worker` service defaults to four replicas, giving five workers in
total with `app`. To start all five together after initialization, run
`docker compose -p ontraport-production up -d app contact-worker`.
They share PostgreSQL contact leases and API budgets; the configured API limits
apply across the workers rather than separately to each worker.
Continue using the same project name on every deployment to retain production
progress. Reusing an existing `ontraport-production` project resumes its database;
it does not reset it. The checked-in `prisma/migrations` files define the schema
and must be retained for a fresh database.

Exports, local logs, runtime data, and generated reports are excluded from the
Docker build and Git. Set up `.env` separately on each server.

## Import contact logs into HubSpot

The API migration is contact-centric: one worker owns one Ontraport contact,
searches HubSpot by the custom `contact_id`, and creates a missing HubSpot
contact from the Ontraport contact's standard fields before doing any activity
work. It then fetches that contact's selected logs in ID order, creates and
associates the HubSpot activities, and resumes from durable contact/log cursors
after a restart. Only types `0` (Email), `1` (Task), `3` (Call Logged), `21` (Order
Form), `22` (SMS), and `23` (SMS) are fetched. Types 21, 22, and 23 become
HubSpot notes.

Create HubSpot contact checkbox properties named `associated_with_activity`
and `activity_migration_completed`. The latter is set only after every selected
log for the contact succeeds.

The Prisma/PostgreSQL migration service supports millions of logs with durable contact and activity jobs, contact associations, shared rate budgets, failed-record history, selective retries and uncertain-write reconciliation. Winston records batch progress.

Configure `.env` from `.env.example`, then:

```bash
npm ci
npm run db:generate
npm run db:migrate
npm run migration -- init
npm run migration -- sync-contacts
npm run migration -- sync-source-contacts
npm run migration -- dry-run
npm run migration -- contact-worker --once
# Verify the pilot activities in HubSpot, then run continuously:
npm run migration -- start
```

Inspect progress using `npm run migration -- status`, errors using `npm run migration -- errors`, and one record using `npm run migration -- job --log-id 123456`. Run `npm run migration -- help` for recovery commands. The `import:activities` alias now uses this database service. Existing CSV export endpoints continue to work.

Temporary Ontraport responses missing the API `code` field now defer the read
with a shared 30-second cooldown instead of permanently pausing migration.
HTTP rate limits and temporary server/network failures also use shared cooldowns.
Existing workers' startup identity checks share the saved account's API budget
and retry temporary failures up to six attempts before exiting for Docker to
restart them. Authentication, account identity, schema, and explicit Ontraport
API errors still require investigation. An existing saved pause must be cleared
with `node scripts/migrate_activities.js resume` after resolving its cause.

Run API recovery regression checks with `node --test scripts/migration_api.test.js`.

### Worker memory recycling

Docker workers are gracefully recycled every five hours by default. The worker
receives `SIGTERM`, releases its durable migration leases, and Docker Compose's
`restart: unless-stopped` policy starts a fresh process. Configure the interval
and shutdown allowance in `.env` (values are seconds):

```dotenv
PROCESS_RECYCLE_SECONDS=18000
PROCESS_RECYCLE_GRACE_SECONDS=120
```

This returns Node.js process memory to Linux; it does not clear Linux's healthy
filesystem cache. On an EC2 instance that is already invoking the OOM killer,
temporarily stop the workers or resize the instance before redeploying.

When the continuous `start` command is running, a live dashboard is available on
the configured health port (default `3001`). Set `MIGRATION_CONTROL_TOKEN` to
enable its authenticated Pause/Resume buttons. Docker Compose publishes this
port only on server localhost; access it safely with an SSH tunnel instead of
opening it in the instance firewall. Pausing and container stop/start operations
resume from PostgreSQL cursors and durable queued jobs.

A clean, production-ready Express.js service that connects to the **Ontraport REST API**, paginates through every record in any object type, and delivers a downloadable CSV file — both as a browser download and as a timestamped backup on disk.

---

## Folder Structure

```
ontraport_integration/
├── exports/                   # Auto-created; holds timestamped backup CSVs
│   └── .gitkeep
├── src/
│   ├── server.js              # Express app + route handlers
│   ├── ontraport.js           # API client (pagination, rate-limit, retry)
│   └── csvStreamHelper.js     # Memory-safe streaming CSV generation
├── .env                       # Your credentials (never commit this)
├── .env.example               # Template to copy
├── package.json
└── README.md
```

---

## Quick Start

```bash
# 1. Clone / navigate to the project
cd ontraport_integration

# 2. Install dependencies
npm install

# 3. Create your .env file
cp .env.example .env
#    → Open .env and fill in ONTRAPORT_API_KEY and ONTRAPORT_APP_ID

# 4. Start the server
npm start          # production
npm run dev        # auto-reload with nodemon
```

The server starts at **http://localhost:3000** (override with `PORT=` in `.env`).

---

## Endpoints

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/` | Health check |
| `GET` | `/api/objects` | List all Ontraport object types with their IDs |
| `GET` | `/api/export/:objectId` | Export all records for the given object as CSV |
| `GET` | `/api/export` | Same as above, defaults to `objectId=0` (Contacts) |

For the mapped contact export, call `GET /api/export/0?part=1`, then parts 2
and 3 (default 30,000 contacts per part). These requests can run asynchronously
in the same server process; one shared scheduler keeps their combined Ontraport
traffic below `EXPORT_ONTRAPORT_RPM`.

### Common Object IDs

| ID | Object |
|----|--------|
| `0` | Contacts |
| `14` | Deals |
| `69` | Companies (typical – confirm with `/api/objects`) |

> Use `GET /api/objects` to discover the exact ID for any custom object in your account.

### Export Query Params

| Param | Default | Description |
|-------|---------|-------------|
| `filename` | `ontraport_obj{id}` | Override the download filename (no `.csv` extension needed) |

**Example:**
```
GET /api/export/0?filename=contacts_nov_2026
→ downloads  contacts_nov_2026_2026-11-18.csv
```

---

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ONTRAPORT_API_KEY` | ✅ | — | Your Ontraport API key |
| `ONTRAPORT_APP_ID` | ✅ | — | Your Ontraport App ID |
| `PORT` | ❌ | `3000` | HTTP server port |
| `EXPORT_DELAY_MS` | ❌ | `350` | Delay (ms) between paginated requests |
| `EXPORT_PAGE_SIZE` | ❌ | `50` | Records per page (Ontraport max = 50) |
| `RETRY_MAX_ATTEMPTS` | ❌ | `5` | Max retries on 429 / 5xx errors |
| `RETRY_BASE_DELAY_MS` | ❌ | `1000` | Base delay (ms) for exponential backoff |

---

## How It Works

```
Browser / curl
     │
     ▼
 Express Route
     │
     ▼
fetchAllRecords(objectId)
     │  loop until empty page
     ├─ GET /1/objects?objectID=X&range=50&start=0   ─┐
     ├─ sleep(DELAY_MS)                                │ repeat
     ├─ GET /1/objects?objectID=X&range=50&start=50  ─┘
     │  …
     ▼
recordsToCsv(records)
     │
     ├─ saveCsvToFile() → /exports/export_obj0_2026-11-18T…csv
     │
     └─ res.send(csvContent)  → browser download
```

### Pagination
- Ontraport's `/1/objects` endpoint returns at most **50 records per request**.
- The client increments `start` by `PAGE_SIZE` on every iteration.
- The loop exits when the response `data` is empty **or** when a batch is smaller than `PAGE_SIZE` (last page detection).

### Rate Limiting
- A configurable `EXPORT_DELAY_MS` (default **350 ms**) is inserted between every paginated request.
- At 350 ms/request, the theoretical max is ~171 requests/minute — safely under Ontraport's rolling limit of **180 req/min**.

### Retry with Exponential Back-off
- **HTTP 429** (Too Many Requests) and **5xx** errors trigger automatic retries.
- Delay doubles on each attempt: `1 s → 2 s → 4 s → 8 s → 16 s` (configurable via `RETRY_BASE_DELAY_MS`).
- After `RETRY_MAX_ATTEMPTS` failures the error is surfaced as an HTTP 502.

### Duplicate Export Guard
- A `Set` tracks in-flight exports. A second request for the same `objectId` while one is running returns **HTTP 409 Conflict**.

---

## CSV Output Details

Date fields (`fulldate` / `date`) export as `YYYY/MM/DD` rather than Unix
timestamps. Date-and-time fields (`timestamp` / `datetime`) include the time
and UTC offset, for example `2023/09/08 1:00:00 AM +06:00` with
`EXPORT_TIMEZONE=Asia/Dhaka`. The default display timezone is UTC. Date-only
fields retain their UTC calendar date regardless of this setting. Empty and
unset dates remain blank; already formatted dates are preserved. Generate a
new export to apply this formatting to previously exported data.

- **Header row** is derived from the union of all keys across all records — no field is silently dropped.
- **Nested objects** are flattened with dot-notation keys: `address.city`, `custom_fields.budget`.
- **Arrays** are JSON-stringified into a single cell.
- **UTF-8 BOM** is prepended so Excel on Windows opens the file without encoding issues.
- **Backup file** is saved to `/exports/export_obj{id}_{timestamp}.csv` before the response is sent.

---

## Example Terminal Output

```
════════════════════════════════════════════════════════════
  🚀  Ontraport CSV Exporter running on http://localhost:3000
════════════════════════════════════════════════════════════

▶  Export started for objectId=0

────────────────────────────────────────────────────────────
  Starting export › objectId=0
  Page size: 50 | Delay: 350ms | Max retries: 5
────────────────────────────────────────────────────────────
  Page    1 | Fetched  50 records | Total so far: 50
  Page    2 | Fetched  50 records | Total so far: 100
  Page    3 | Fetched  50 records | Total so far: 150
  Page    4 | Fetched  23 records | Total so far: 173
  ✓ Last page detected (batch < PAGE_SIZE). Export complete.

  ✅ Export done. Total records fetched: 173

  💾 Backup saved → G:\HubXpert\NODE (BACKEND)\ontraport_integration\exports\export_obj0_2026-11-18T06-30-00.csv

✅  Export complete | objectId=0 | 173 records | 2.8s elapsed
```
