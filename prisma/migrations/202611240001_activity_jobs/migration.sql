-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('QUEUED', 'PROCESSING', 'WRITING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'UNCERTAIN');

-- CreateTable
CREATE TABLE "MigrationRun" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sourceAccountId" TEXT NOT NULL,
    "sourceAppId" TEXT NOT NULL,
    "portalId" TEXT NOT NULL,
    "contactProperty" TEXT NOT NULL,
    "contactField" TEXT NOT NULL,
    "dateField" TEXT NOT NULL,
    "upperId" BIGINT NOT NULL,
    "lastFetchedId" BIGINT NOT NULL DEFAULT 0,
    "readerDone" BOOLEAN NOT NULL DEFAULT false,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "haltReason" TEXT,
    "activeMapGeneration" TEXT,
    "syncMapGeneration" TEXT,
    "mapAfter" TEXT,
    "readerOwner" TEXT,
    "readerLeaseUntil" TIMESTAMPTZ(3),
    "mapOwner" TEXT,
    "mapLeaseUntil" TIMESTAMPTZ(3),
    "heartbeatAt" TIMESTAMPTZ(3),
    "lastSuccessAt" TIMESTAMPTZ(3),
    "legacyImported" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MigrationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActivityJob" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "sourceLogId" BIGINT NOT NULL,
    "sourceContactId" TEXT,
    "hubspotContactId" TEXT,
    "hubspotActivityId" TEXT,
    "payload" JSONB NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseOwner" TEXT,
    "leaseUntil" TIMESTAMPTZ(3),
    "writeStartedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "httpStatus" INTEGER,
    "correlationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ActivityJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JobAttempt" (
    "id" BIGSERIAL NOT NULL,
    "jobId" BIGINT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "traceId" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "httpStatus" INTEGER,
    "correlationId" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "JobAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContactLink" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "generation" TEXT NOT NULL,
    "sourceContactId" TEXT NOT NULL,
    "hubspotContactId" TEXT NOT NULL,

    CONSTRAINT "ContactLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiBudget" (
    "key" TEXT NOT NULL,
    "nextAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "blockedUntil" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "day" TEXT NOT NULL DEFAULT '',
    "calls" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ApiBudget_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "MigrationWorker" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "heartbeatAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMPTZ(3),

    CONSTRAINT "MigrationWorker_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MigrationRun_name_key" ON "MigrationRun"("name");

-- CreateIndex
CREATE UNIQUE INDEX "MigrationRun_sourceAccountId_portalId_key" ON "MigrationRun"("sourceAccountId", "portalId");

-- CreateIndex
CREATE INDEX "ActivityJob_runId_status_nextAttemptAt_id_idx" ON "ActivityJob"("runId", "status", "nextAttemptAt", "id");

-- CreateIndex
CREATE INDEX "ActivityJob_runId_leaseOwner_idx" ON "ActivityJob"("runId", "leaseOwner");

-- CreateIndex
CREATE INDEX "ActivityJob_runId_status_leaseUntil_idx" ON "ActivityJob"("runId", "status", "leaseUntil");

-- CreateIndex
CREATE INDEX "ActivityJob_runId_errorCode_id_idx" ON "ActivityJob"("runId", "errorCode", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ActivityJob_runId_sourceLogId_key" ON "ActivityJob"("runId", "sourceLogId");

-- CreateIndex
CREATE INDEX "JobAttempt_jobId_id_idx" ON "JobAttempt"("jobId", "id");

-- CreateIndex
CREATE INDEX "ContactLink_runId_generation_sourceContactId_idx" ON "ContactLink"("runId", "generation", "sourceContactId");

-- CreateIndex
CREATE UNIQUE INDEX "ContactLink_runId_generation_hubspotContactId_key" ON "ContactLink"("runId", "generation", "hubspotContactId");

-- CreateIndex
CREATE INDEX "MigrationWorker_runId_heartbeatAt_idx" ON "MigrationWorker"("runId", "heartbeatAt");

-- AddForeignKey
ALTER TABLE "ActivityJob" ADD CONSTRAINT "ActivityJob_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MigrationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobAttempt" ADD CONSTRAINT "JobAttempt_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ActivityJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactLink" ADD CONSTRAINT "ContactLink_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MigrationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationWorker" ADD CONSTRAINT "MigrationWorker_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MigrationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

