-- A CSV-only pilot must never accidentally fetch the entire source account.
ALTER TABLE "MigrationRun" ADD COLUMN "ingestionScope" TEXT NOT NULL DEFAULT 'all';
