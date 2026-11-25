# Test selected contacts' activity migration from a CSV

This script resolves contacts from your CSV, retrieves only their Ontraport contact logs, maps each log to the configured HubSpot activity type, and associates it with the HubSpot contact whose Contact ID property equals the log's Ontraport `contact_id`.

Source requests are filtered to Email (`0`), Task (`1`), Call Logged (`3`), SMS (`22`, `23`) and Conversation (`33–38`, `40`, `41`). SMS and Conversation logs become Notes. Opens, clicks, opt-outs, bounces and other event types are not fetched. Configure this whitelist in `config/contact_log_types.json` under `exportTypes`. Limits, when supplied, count only eligible logs.

It uses the same Prisma job ledger, shared API budgets, Winston logger, batch writer and recovery logic as the continuous migration. No separate set of activity IDs is created for testing: rerunning a CSV or later importing the full account will not recreate already-successful jobs.

## CSV input

Copy `config/csv_test_contacts.example.csv` to `data/test-contacts.csv` and replace the example values:

```csv
email,contact_id
person@example.com,
,12345
another@example.com,67890
```

`contact_id` is the **Ontraport contact ID**, not the HubSpot record ID. An email, a source contact ID, or both may be supplied. IDs are read as text to preserve precision. Whole-number spreadsheet values such as `53116.0` are normalized to `53116`; fractional values and scientific notation are rejected. `Email Address`, `Contact ID`, and `Ontraport Contact ID` headers are accepted case-insensitively. Quoted values, commas, multiline extra fields and UTF-8 BOM files are supported. Use `--email-column` and `--id-column` to override header names.

Resolution rules:

1. Try the source contact ID when supplied.
2. If no source ID match exists, fall back to the CSV email when supplied.
3. When both values are supplied and the ID exists, its email must match the CSV email. A mismatch stops that row, rather than choosing a different contact.
4. Missing or duplicate matches are reported per CSV line. Duplicate rows resolving to the same source contact are processed once.
5. Search HubSpot using the resolved source ID and `HUBSPOT_CONTACT_ID_PROPERTY`. Exactly one matching HubSpot contact is required. HubSpot contact creation and email-based target matching are not performed.
6. Fetch logs with both `contact_id = resolved ID` and `object_type_id = 0`. Returned IDs, contact scope and ordered pagination are validated before queuing or associating anything.

## Setup

Configure the existing Ontraport credentials plus `DATABASE_URL`, `HUBSPOT_ACCESS_TOKEN` and `HUBSPOT_CONTACT_ID_PROPERTY` in `.env`. See the [pgAdmin setup](activity-migration.md). Keep `MIGRATION_NAME` consistent with the existing migration for these source/target accounts; the database refuses overlapping independent runs.

Apply dependencies and the schema migration:

```bash
npm ci
npm run db:generate
npm run db:migrate
```

The third migration adds `MigrationRun.ingestionScope`. A new write test creates a `csv`-scoped run, so an ordinary reader cannot accidentally fetch all seven million logs. When an existing full-account run exists, the CSV test reuses it without changing its cursor or upper source ID. A full contact-map sync is not needed: only the CSV-selected contacts are searched and mapped.

## Dry run

```bash
npm run test:csv-activities -- --file data/test-contacts.csv --dry-run
```

This resolves both CRM contacts and retrieves source logs, then writes real prepared payloads to a local JSON report. It creates no HubSpot activities, queues no jobs, and creates no migration run. PostgreSQL is still required for shared API budget bookkeeping. Existing migration identity is checked when present.

By default there are **no contact-count or log-count limits**: every non-empty CSV row and every log in each resolved contact's snapshot is selected. API request rate limiting and page sizes remain in effect. Reports show `unlimited` for omitted limits. Re-running uses the same durable job ledger and skips already-successful activities.

Optional limits are available when you explicitly want a smaller test:

```bash
npm run test:csv-activities -- --file data/test-contacts.csv --dry-run --max-contacts 25 --max-logs-per-contact 50 --max-logs 500
```

There is no fixed 10,000-log ceiling. Explicit limits must be positive safe integers. When used, caps and unprocessed rows are recorded in the report.

## Create the activities

After inspecting the matched source/target IDs and payloads in the dry-run report:

```bash
npm run test:csv-activities -- --file data/test-contacts.csv --write
```

Use the same explicit limits as the preview if you changed them. `--write` creates real HubSpot activities and associations. The script processes only the selected source log IDs, even if unrelated jobs are already queued. It skips successful jobs, holds uncertain writes for reconciliation, and leaves future retry waits queued. Source lookup errors do not cause a different contact to be associated.

Pause/stop other import workers during a pilot when you want exclusive control over which queued records are written. The CSV command's own claims are scoped; an independently running full worker still has permission to process its own queue.

## Reports, errors and continuation

Each run prints the path to a new `reports/csv-test-<timestamp>.json` file. Override it with `--out reports/my-test.json`; existing reports cannot be overwritten. Reports contain contact lookup results by CSV line, source/target IDs, limits/caps, unprocessed row count, and either prepared dry-run payloads or saved job outcomes/HubSpot activity IDs. They contain contact data; keep them private. Winston logs batch progress without printing CSV emails or message bodies.

Exit code `0` means the inspected/processed selection has no reported errors; `2` means a partial result, review error, deferred job or interruption; `1` means a command/system failure. A configured cap may intentionally leave more source history outside the test. Inspect `capped` and `unprocessedRows` before assuming every source log was included.

Inspect saved write jobs with the existing commands:

```bash
npm run migration -- status
npm run migration -- job --log-id 123456
npm run migration -- errors
npm run migration -- reconcile --log-id 123456
```

Missing conversation channels and meeting times are handled by the [activity mapping review workflow](contact-log-mapping.md). After correcting a FAILED job, use selective `retry`, then rerun the CSV write test or run a worker. Repeated CSV selection preserves the saved payload/enrichment and previous successes. Do not clear an UNCERTAIN job simply to rerun the test.

If a server restart interrupts the command, rerun the same CSV and settings. Source lookups and the bounded selection are repeated, but the database deduplicates source log IDs. Expired pre-write leases are recovered safely; expired writes become UNCERTAIN. CLI input errors are not automatically retried. The report and database keep different responsibilities: the report explains CSV row selection, while the database records every queued activity's durable outcome.

## Move from the pilot to the full migration

Keep the same database and migration name. Build a complete contact mapping, then explicitly extend the run to the full source snapshot:

```bash
npm run migration -- sync-contacts
npm run migration -- extend
npm run migration -- start
```

`extend` changes the ingestion scope to `all` and fixes the global upper log ID. The reader starts from its existing cursor and skips previously queued/succeeded pilot IDs through the same unique ledger. Source-wide sorted query latency must still be validated before the full migration; the CSV test avoids global log sorting and sorts only within a selected contact.
