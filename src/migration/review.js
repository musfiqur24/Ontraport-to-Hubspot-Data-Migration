'use strict';

const { timestampFor } = require('./source');
const { buildActivity } = require('./payload');

const allowed = new Set(['channel_type', 'channel_id', 'meeting_start_time', 'meeting_end_time', 'date_due']);

function validateEnrichment(fields) {
  if (!fields || Array.isArray(fields) || typeof fields !== 'object' || !Object.keys(fields).length) throw new Error('Expected a non-empty object of verified fields');
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.has(key)) throw new Error(`Cannot enrich protected/unsupported field: ${key}`);
    if (typeof value !== 'string' || !value.trim()) throw new Error(`Verified ${key} must be a non-empty string`);
    if (key === 'channel_type' && !['SMS', 'WHATS_APP', 'LINKEDIN_MESSAGE'].includes(value)) throw new Error('Unsupported channel_type');
    if (['meeting_start_time', 'meeting_end_time', 'date_due'].includes(key)) timestampFor({ id: 'review', [key]: value }, key);
  }
  return fields;
}

async function enrichJob(db, run, logId, fields, reason) {
  validateEnrichment(fields);
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('--reason is required for audit history');
  return db.$transaction(async tx => {
    const [job] = await tx.$queryRaw`SELECT * FROM "ActivityJob" WHERE "runId" = ${run.id} AND "sourceLogId" = ${BigInt(logId)} FOR UPDATE`;
    if (!job || job.status !== 'FAILED') throw new Error('Only FAILED jobs may be enriched; uncertain writes must be reconciled');
    for (const [key, value] of Object.entries(fields)) {
      if (job.payload[key] !== undefined && job.payload[key] !== value) throw new Error(`Cannot overwrite original source field ${key}; correct and refresh the source instead`);
    }
    const payload = { ...job.payload, ...fields };
    // Validate the complete destination before saving; this never calls HubSpot.
    buildActivity(run, { ...job, payload }, job.hubspotContactId || 'REVIEW_ONLY');
    await tx.activityJob.update({ where: { id: job.id }, data: { payload } });
    await tx.jobAttempt.create({ data: { jobId: job.id, attempt: job.attempts, outcome: 'VERIFIED_FIELDS_ADDED', finishedAt: new Date(),
      errorMessage: `${reason.slice(0, 3500)}; fields: ${Object.keys(fields).join(', ')}` } });
    return { sourceLogId: String(logId), enrichedFields: Object.keys(fields), status: 'FAILED', action: 'Retry this job after reviewing the verified fields' };
  });
}

module.exports = { validateEnrichment, enrichJob };
