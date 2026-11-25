-- Preserve existing runs/jobs as notes. New runs explicitly choose their mode.
ALTER TABLE "MigrationRun"
  ADD COLUMN "activityMode" TEXT NOT NULL DEFAULT 'notes',
  ADD COLUMN "activityApiVersion" TEXT NOT NULL DEFAULT 'v3';

ALTER TABLE "ActivityJob"
  ADD COLUMN "activityType" TEXT NOT NULL DEFAULT 'notes';
