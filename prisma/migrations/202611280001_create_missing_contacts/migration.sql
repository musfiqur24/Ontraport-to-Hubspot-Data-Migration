-- Contacts previously classified as missing are now eligible for the worker's
-- search-or-create flow. Existing completed and failed activity jobs remain
-- untouched and continue to provide duplicate protection.
UPDATE "ContactMigration"
SET "status" = 'QUEUED',
    "nextAttemptAt" = TIMESTAMPTZ '1970-01-01 00:00:00+00',
    "errorCode" = NULL,
    "errorMessage" = NULL,
    "completedAt" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'NO_HUBSPOT_CONTACT';
