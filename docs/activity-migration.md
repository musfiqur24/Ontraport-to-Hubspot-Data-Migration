# Contact log migration: PostgreSQL, Prisma and server operation

The importer copies Ontraport object `4` into HubSpot activities. With `MIGRATION_ACTIVITY_MODE=auto`, the internal source type controls routing into Emails, Calls, Tasks, Meetings or Notes. SMS and conversation logs route to Notes without needing a channel. Missing meeting times are held for review as FAILED jobs. Contacts are associated during creation using the configured Ontraport Contact ID property. This logs history; it does not send messages. See [verified source mapping](contact-log-mapping.md).

Prisma ORM 6.19.3 is pinned for this CommonJS application's Node 18.18+ compatibility. Use a maintained Node LTS on the server. PostgreSQL is the durable job store. Winston rotates console/file progress logs. `package-lock.json` pins the installation.

## 1. Set up your local database using pgAdmin

1. Start your PostgreSQL service. Open pgAdmin and connect to the local PostgreSQL server.
2. Right-click **Databases → Create → Database**.
3. Enter **ontraport_migration**, select your PostgreSQL user as owner, and save. A dedicated application login is preferable on your production server.
4. Add these settings to the project's `.env` (keep your existing Ontraport credentials):

```dotenv
DATABASE_URL="postgresql://postgres:YOUR_PASSWORD@localhost:5432/ontraport_migration?schema=public&connection_limit=10"
HUBSPOT_ACCESS_TOKEN=YOUR_PRIVATE_APP_TOKEN
HUBSPOT_CONTACT_ID_PROPERTY=contact_id
MIGRATION_NAME=contact-logs
MIGRATION_ACTIVITY_MODE=auto
HUBSPOT_ACTIVITY_API_VERSION=2026-09
HUBSPOT_ACCOUNT_TIMEZONE=Asia/Dhaka
MIGRATION_HUBSPOT_DAILY_BUDGET=200000
```

Use your PostgreSQL login, password and port. `HUBSPOT_CONTACT_ID_PROPERTY` is the internal property name, not its label. Use the HubSpot account's configured timezone, which may differ from the server's timezone. URL-encode reserved password characters, for example `@` becomes `%40`, `#` becomes `%23`, and `%` becomes `%25`. Do not paste credentials into chat or commit `.env`.

In pgAdmin, the server **Properties → Connection** tab shows the host, port and username. pgAdmin is a database management interface; the Node app connects to PostgreSQL directly using `DATABASE_URL`. No pgAdmin API or pgAdmin master password is used.

## 2. Install and apply the Prisma migration

Run in the project directory:

```bash
npm ci
npm run db:generate
npm run db:validate
npm run db:migrate
npm run db:status
```

`db:migrate` uses `prisma migrate deploy` and applies the checked-in SQL migration. It does not reset existing data. Do not use `migrate reset` or `db push --force-reset` on the migration database. Back up an existing production database before schema deployment.

Refresh **Databases → ontraport_migration → Schemas → public → Tables** in pgAdmin. You should see `MigrationRun`, `ActivityJob`, `JobAttempt`, `ContactLink`, `ApiBudget`, `MigrationWorker` and `_prisma_migrations`.

## 3. Initialize, map contacts and run a pilot

```bash
npm run migration -- init
npm run migration -- sync-contacts
npm run migration -- reader --once
npm run migration -- dry-run
npm run migration -- worker --once
npm run migration -- status
```

`init` calls both APIs, verifies account identity and fixes an upper Ontraport log ID. Repeating it preserves progress. There can be only one migration run for a source-account/target-portal pair in the database. Never use multiple databases to import the same logs concurrently.

The second Prisma migration adds the persisted activity mode, API version and per-job object type. Existing database runs retain `notes`/`v3`; set `MIGRATION_ACTIVITY_MODE=notes` and `HUBSPOT_ACTIVITY_API_VERSION=v3` when continuing those runs. Newly initialized runs default to `auto`/`2026-09`. The saved run identity prevents changing payload semantics during a migration. Never create a new overlapping run to convert already-imported notes into emails.

`sync-contacts` pages through HubSpot contacts and saves the Contact ID mappings. Each pass uses a new generation; workers continue using the last completed generation while a refresh runs. Cursor updates and mapping inserts are committed together. Re-running an interrupted sync resumes it. Duplicate source contact IDs remain visible and fail affected jobs rather than choosing arbitrarily. Missing properties/mappings must be corrected before retrying affected jobs.

`reader --once` queues one source batch, default 50 logs, and makes no HubSpot writes. `dry-run` validates a queued batch without changing jobs or creating activities. `worker --once` processes one claimed batch and creates real activities, grouped by destination type. Verify their timestamps, contents and associations in HubSpot before the continuous run.

If you previously used the file-based importer, stop it, resolve any pending write, initialize the database run in `notes`/`v3` mode, and adopt its checkpoint **before the first reader run**:

```bash
npm run migration -- adopt-checkpoint --file data/activity-import.json
```

Adoption validates the saved identity and imports the old cursor; it cannot reconstruct per-record history for earlier activities. The obsolete file-based importer has been removed. The `import:activities` npm alias points to the database CLI.

## 4. Run continuously

```bash
npm run migration -- start
```

`start` fetches and processes batches continuously, with no per-invocation record limit. The queue is bounded by `MIGRATION_QUEUE_LIMIT`, default 100,000 outstanding jobs. Only one reader lease and one mapping-sync lease can be active for a run. Workers claim jobs using PostgreSQL `FOR UPDATE SKIP LOCKED`. The source cursor and source jobs commit atomically. Contact mappings are queried in bounded groups; all seven million payloads are never loaded into memory.

For independent fetching and importing, run these as separate supervised processes instead:

```bash
npm run migration -- reader
npm run migration -- worker
```

Multiple workers may share the same database. Start with one and tune after observing throughput. Every bound API call reserves an account-scoped PostgreSQL rate token, including reconciliation calls. Startup identity probes are two additional read-only calls per process. Keep restart frequency low and leave API capacity for other apps. Shared limits only coordinate processes using this same database; they cannot control unrelated integrations.

Writes use separate HubSpot batch-create requests for each of the six activity objects, default 50 inputs, maximum 100. Each job's object type is saved before writing. Each input has a unique write trace and source marker. Results are correlated by trace/marker, never by array position. Partial or missing results are retained individually. A write trace is **not** an idempotency key.

Copy `deploy/activity-migration.service` to your Linux systemd configuration after adjusting the user, directory and Node executable. Create the `logs` and `reports` directories with ownership for the service user first. Enable/start the service after installing dependencies and applying the Prisma migration. `Restart=on-failure` handles crashes; PostgreSQL retains progress across restarts. `SIGTERM`/Ctrl+C finish the current request and save outcomes before exit.

The combined `start` command serves a localhost-only health endpoint at `http://127.0.0.1:3001/health`. It returns liveness, pause state, source cursor and last success time without contact data. Monitor it plus `lastSuccessAt`, queue growth, failed/uncertain counts, stale worker heartbeats, disk usage and database availability. A healthy but paused worker intentionally makes no progress. Configure your server monitoring to notify the operations team; no external notification channel is configured by this project.

## 5. Find where processing stopped and why

```bash
npm run migration -- status
npm run migration -- errors
npm run migration -- errors --status RETRY_WAIT --limit 100
npm run migration -- job --log-id 123456
npm run migration -- export-errors --out reports/migration-errors.jsonl
```

`status` reports the upper snapshot ID, last fetched source ID, reader completion, status counts, top error categories, account API budgets and worker heartbeats. Its counts can take time on millions of rows; do not poll the aggregate report every second. Progress logs are emitted per batch. `snapshotDrained` means no runnable/in-flight jobs remain; `fullySuccessful` also requires no failed/uncertain jobs. Source IDs are not a record count: they can have gaps.

`job` includes the stored payload and latest 100 attempt-history entries. Handle that output as contact data. `errors` supports `--after <databaseJobId>` for keyset pagination. Exports stream JSONL in pages of 500 and contain IDs and sanitized API diagnostics, not payloads. Error messages can still contain provider-returned personal data: restrict access to logs, reports and the database.

In pgAdmin's Query Tool you can also inspect:

```sql
SELECT "sourceLogId", "sourceContactId", "status", "attempts",
       "errorCode", "errorMessage", "httpStatus", "correlationId", "updatedAt"
FROM "ActivityJob"
WHERE "status" IN ('FAILED', 'UNCERTAIN', 'RETRY_WAIT')
ORDER BY "id" LIMIT 100;
```

## 6. Fix and continue

| Condition | Behavior | Recovery |
| --- | --- | --- |
| HTTP 429 or account daily quota | Shared budget pauses; jobs wait without consuming retry allowance | Automatic continuation after the delay/reset |
| Temporary read/network failure | Backoff and retry; source cursor is unchanged | Automatic continuation |
| Explicit transient write rejection, e.g. 423 | Safe delayed retry, bounded attempt allowance | Automatic continuation; exhausted jobs enter FAILED |
| Missing/duplicate contact | Affected job enters FAILED; other jobs continue | Fix HubSpot Contact ID values, refresh mappings, selectively retry |
| Invalid date/body | FAILED with record-level error | Correct source/transform; use `refresh-log` to replace a FAILED job's stored source snapshot before retrying |
| HTTP 401/403 | Persisted run pause | Fix credentials/scopes, then resume |
| Timeout/5xx during creation, missing batch result | UNCERTAIN; never blindly replayed | Reconcile against the saved target contact |
| Worker crashes before write intent | Expired job lease returns to QUEUED | Automatic recovery by a worker |
| Worker crashes after write intent | Expired lease becomes UNCERTAIN | Reconcile, because the create may already have committed |
| Database/server outage | Process exits or request outcome remains durable/uncertain | Supervisor restarts; restore DB connectivity; leases recover |

Examples:

```bash
npm run migration -- sync-contacts
npm run migration -- retry --error-code CONTACT_NOT_FOUND --reason "Contact IDs corrected and mapping refreshed"
npm run migration -- refresh-log --log-id 123456 --reason "Source date corrected"
npm run migration -- retry --log-id 123456 --reason "Source snapshot refreshed and validated"
npm run migration -- pause
npm run migration -- resume
```

Operator retries preserve prior history and reset the bounded retry allowance for the selected FAILED jobs. Successful jobs are never requeued by these commands. Retry commands do not automatically resume a paused run.

For an uncertain create:

```bash
npm run migration -- reconcile --log-id 123456
```

The command enumerates the saved contact's associated activities using the job's persisted object type and reads the corresponding body's source marker. All six activity types are supported. Exactly one matching activity marks the job SUCCEEDED and saves its HubSpot activity ID. No match remains uncertain; a temporary read failure or indexing delay must not be interpreted as proof of absence. Multiple matches require operator review. After independently establishing that no activity was created, explicitly authorize that one record to retry:

```bash
npm run migration -- resolve-absent --log-id 123456 --confirmed-absent --reason "Verified no matching activity exists on the target contact"
```

Never manually change UNCERTAIN jobs to QUEUED without checking HubSpot. This system provides durable recovery and duplicate avoidance, not server-enforced exactly-once delivery.

## 7. Include newer logs and maintain storage

After the reader finishes its snapshot:

```bash
npm run migration -- extend
```

This advances only the upper source ID and retains the existing cursor, jobs and successes. It does not automatically schedule future extensions. Logs added after the original snapshot are excluded until you extend it.

Use persistent PostgreSQL storage, automated backups and restore tests. Seven million JSON payloads plus indexes and attempt histories require measured disk sizing: pilot representative payloads and inspect `pg_total_relation_size` before committing the full volume. Failed/uncertain payloads must be retained until resolved. Archive historical successes and old mapping generations under an explicit retention policy; no automatic deletion is enabled. Keep PostgreSQL autovacuum enabled and monitor table/index growth and connection usage.

API references: [Ontraport](https://api.ontraport.com/doc/), [HubSpot notes](https://developers.hubspot.com/docs/api-reference/legacy/crm/activities/notes/guide), [batch error handling](https://developers.hubspot.com/docs/api-reference/error-handling), [API usage budgets](https://developers.hubspot.com/docs/developer-tooling/platform/usage-guidelines), [Prisma production migrations](https://www.prisma.io/docs/orm/v6/prisma-client/deployment/deploy-database-changes-with-prisma-migrate).

## Verification

Use `npm run db:validate` to validate the Prisma schema and the CSV importer's `--dry-run` mode to verify actual contact matches and payloads. Temporary development test suites, downloaded tooling and isolated test databases have been removed. Dates use PostgreSQL `timestamptz` so lease and quota behavior does not depend on the database server's local timezone.
