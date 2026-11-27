# Continuous activity sync on Google Cloud Run

The Docker image runs `node scripts/migrate_activities.js start`, the database-backed activity importer. It creates activities with contact associations using `HUBSPOT_CONTACT_ID_PROPERTY`. It does not start the CSV export web server. Only the existing configured source log types in `config/contact_log_types.json` are imported.

Use a private Cloud Run service with instance-based billing (`--no-cpu-throttling`) and minimum one instance. This keeps the background loop running without HTTP traffic. Instances can restart; PostgreSQL stores cursors, jobs, leases and write outcomes. The health listener binds `0.0.0.0:$PORT` on Cloud Run.

## Database and secrets

Use a reachable persistent PostgreSQL database, preferably Cloud SQL PostgreSQL in the same region. A local `localhost` database in your `.env` will not be reachable from Cloud Run. Enable backups and size storage for the source payloads and attempt history.

For the commands below, create a Cloud SQL instance/database/user and a runtime service account first. Grant the runtime account `roles/cloudsql.client` and Secret Manager accessor access to these four secrets:

| Secret | Value |
| --- | --- |
| `migration-database-url` | `postgresql://USER:URL_ENCODED_PASSWORD@localhost/DATABASE?host=/cloudsql/PROJECT:REGION:INSTANCE&connection_limit=5` |
| `ontraport-app-id` | Ontraport App ID |
| `ontraport-api-key` | Ontraport API key |
| `hubspot-access-token` | HubSpot private app access token |

Create secret versions using the Google Cloud console. Never upload `.env` into the image. Docker and Cloud Build ignore files exclude credentials, local exports and local migration data. The database, rather than local files, must contain any existing progress you want to continue.

## Build the container

Run in Cloud Shell or a shell with `gcloud` configured. Replace every placeholder below. These are Bash commands.

```bash
PROJECT=your-project-id
REGION=asia-south1
INSTANCE=your-postgres-instance
RUNTIME_ACCOUNT=activity-sync@${PROJECT}.iam.gserviceaccount.com
IMAGE=${REGION}-docker.pkg.dev/${PROJECT}/integrations/activity-sync:v1

gcloud config set project "$PROJECT"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com sqladmin.googleapis.com secretmanager.googleapis.com
gcloud artifacts repositories create integrations --repository-format=docker --location="$REGION"
gcloud builds submit --tag "$IMAGE" .
```

Skip repository creation if it already exists. The build identity needs permission to push to the repository; the deployer needs permission to deploy Cloud Run and act as the runtime account.

## Initialize and pilot with a Cloud Run Job

Use the same image, secrets and database for setup and the service. Choose the actual internal HubSpot property containing the Ontraport contact ID. Keep the saved activity mode/API version when continuing an existing run (`notes`/`v3` for older runs).

```bash
gcloud run jobs create activity-sync-admin \
  --image="$IMAGE" --region="$REGION" \
  --service-account="$RUNTIME_ACCOUNT" \
  --set-cloudsql-instances="${PROJECT}:${REGION}:${INSTANCE}" \
  --set-secrets="DATABASE_URL=migration-database-url:latest,ONTRAPORT_APP_ID=ontraport-app-id:latest,ONTRAPORT_API_KEY=ontraport-api-key:latest,HUBSPOT_ACCESS_TOKEN=hubspot-access-token:latest" \
  --set-env-vars="MIGRATION_NAME=contact-logs,MIGRATION_ACTIVITY_MODE=auto,HUBSPOT_ACTIVITY_API_VERSION=2026-09,HUBSPOT_CONTACT_ID_PROPERTY=contact_id,HUBSPOT_ACCOUNT_TIMEZONE=Asia/Dhaka,MIGRATION_INGEST_BATCH_SIZE=100,MIGRATION_WRITE_BATCH_SIZE=100" \
  --command=node --args=scripts/migrate_activities.js,init \
  --tasks=1 --parallelism=1 --max-retries=0 --task-timeout=86400s

```

Apply the schema before initializing the run. Use the following update/execute pattern for schema deployment and subsequent commands:

```bash
gcloud run jobs update activity-sync-admin --region="$REGION" \
  --command=/app/node_modules/.bin/prisma --args=migrate,deploy
gcloud run jobs execute activity-sync-admin --region="$REGION" --wait

gcloud run jobs update activity-sync-admin --region="$REGION" \
  --command=node --args=scripts/migrate_activities.js,init
gcloud run jobs execute activity-sync-admin --region="$REGION" --wait
```

Repeat the update/execute pattern with `--command=node` and these argument lists, in order:

1. `--args=scripts/migrate_activities.js,sync-contacts`
2. `--args=scripts/migrate_activities.js,reader,--once`
3. `--args=scripts/migrate_activities.js,dry-run`
4. `--args=scripts/migrate_activities.js,worker,--once`
5. `--args=scripts/migrate_activities.js,status`

The worker pilot creates real activities. Inspect their contents, timestamps and contact associations in HubSpot before starting continuous processing. Initial contact mapping can take time; resume the same command if it is interrupted. Job logs for dry-run/status may contain contact data; restrict access.

## Start the continuous service

```bash
gcloud run deploy activity-sync \
  --image="$IMAGE" --region="$REGION" \
  --service-account="$RUNTIME_ACCOUNT" \
  --add-cloudsql-instances="${PROJECT}:${REGION}:${INSTANCE}" \
  --set-secrets="DATABASE_URL=migration-database-url:latest,ONTRAPORT_APP_ID=ontraport-app-id:latest,ONTRAPORT_API_KEY=ontraport-api-key:latest,HUBSPOT_ACCESS_TOKEN=hubspot-access-token:latest" \
  --set-env-vars="MIGRATION_NAME=contact-logs,MIGRATION_ACTIVITY_MODE=auto,HUBSPOT_ACTIVITY_API_VERSION=2026-09,HUBSPOT_CONTACT_ID_PROPERTY=contact_id,HUBSPOT_ACCOUNT_TIMEZONE=Asia/Dhaka,MIGRATION_INGEST_BATCH_SIZE=100,MIGRATION_WRITE_BATCH_SIZE=100,MIGRATION_FOLLOW_SECONDS=60" \
  --port=8080 --cpu=1 --memory=1Gi \
  --min=1 --max=1 --no-cpu-throttling 
  --no-allow-unauthenticated
```

Keep the service private: background processing needs no public HTTP trigger. The default TCP startup probe checks the health listener. `/health` also checks database access and the worker heartbeat. API identity checks happen before the listener opens, so a startup API/database outage can cause Cloud Run startup to fail; inspect logs and redeploy after correcting connectivity.

`MIGRATION_FOLLOW_SECONDS=60` checks for a higher source log ID after the current snapshot has been fetched. It extends that snapshot under the reader lease, preserving the existing cursor and successes. It does not update previously imported activities or discover backfilled lower IDs. Set it to `0` for a fixed migration snapshot. New HubSpot contacts require a fresh `sync-contacts` pass; this service does not automatically refresh contact mappings. Refresh mappings using the admin job, correct missing/duplicate IDs, then selectively retry affected FAILED jobs as described in the [migration runbook](activity-migration.md).

Cloud Run sends SIGTERM before terminating an instance and allows approximately 10 seconds for shutdown. The existing signal handler stops new work; longer in-flight requests may be cut off. The database lease recovery marks interrupted writes UNCERTAIN for reconciliation rather than blindly creating duplicates. Monitor failed/uncertain jobs, queue growth, last success and API budgets. A paused run can remain healthy while intentionally doing no work. Minimum/maximum instance settings do not replace database leases during revision overlap.

Use the admin job for `status`, `errors`, `pause`, `resume`, `sync-contacts` and recovery commands. Do not run a second importer against another database for these same accounts. Logs go to stdout/stderr for Cloud Logging; local rotated files are ephemeral. Cloud Run instance-based billing and Cloud SQL incur ongoing charges.

References: [background CPU and billing](https://docs.cloud.google.com/run/docs/configuring/billing-settings), [minimum instances](https://docs.cloud.google.com/run/docs/configuring/min-instances), [container contract and shutdown](https://docs.cloud.google.com/run/docs/container-contract).
