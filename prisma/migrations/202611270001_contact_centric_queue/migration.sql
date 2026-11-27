ALTER TABLE "MigrationRun"
  ADD COLUMN "sourceContactsAfter" TEXT,
  ADD COLUMN "sourceContactsDone" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "ContactMigration" (
  "id" BIGSERIAL NOT NULL,
  "runId" TEXT NOT NULL,
  "sourceContactId" TEXT NOT NULL,
  "hubspotContactId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "lastLogId" BIGINT NOT NULL DEFAULT 0,
  "logsDone" BOOLEAN NOT NULL DEFAULT false,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "leaseOwner" TEXT,
  "leaseUntil" TIMESTAMPTZ(3),
  "errorCode" TEXT,
  "errorMessage" TEXT,
  "completedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ContactMigration_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ContactMigration_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MigrationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ContactMigration_runId_sourceContactId_key" ON "ContactMigration"("runId", "sourceContactId");
CREATE INDEX "ContactMigration_runId_status_nextAttemptAt_id_idx" ON "ContactMigration"("runId", "status", "nextAttemptAt", "id");
CREATE INDEX "ContactMigration_runId_leaseOwner_idx" ON "ContactMigration"("runId", "leaseOwner");
CREATE INDEX "ActivityJob_runId_sourceContactId_status_nextAttemptAt_id_idx"
  ON "ActivityJob"("runId", "sourceContactId", "status", "nextAttemptAt", "id");
