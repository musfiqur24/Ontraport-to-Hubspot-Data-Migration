'use strict';

const { randomUUID } = require('node:crypto');
const { MigrationError } = require('./api');
const { exportTypes } = require('./logFilter');

const terminal = new Set(['SUCCEEDED', 'FAILED', 'UNCERTAIN']);
const diagnostic = err => ({ errorCode: String(err.code || 'INTERNAL').slice(0, 200),
  errorMessage: String(err.message || 'Unknown failure').slice(0, 4000),
  httpStatus: err.httpStatus || null, correlationId: err.correlationId || null });

class Store {
  constructor(db, options) { this.db = db; this.o = options; }

  async run() {
    const run = await this.db.migrationRun.findUnique({ where: { name: this.o.name } });
    if (!run) throw new MigrationError('NO_RUN', 'Run migration init first');
    return run;
  }

  async init(source, portalId) {
    const rows = Array.isArray(source.data) ? source.data : Object.values(source.data || {});
    const upperId = rows.length ? String(rows[0].id) : '0';
    if (!/^\d+$/.test(upperId)) throw new Error('Unexpected source log schema');
    const identity = { sourceAccountId: String(source.account_id), sourceAppId: this.o.appId, portalId,
      contactProperty: this.o.property, contactField: this.o.contactField, dateField: this.o.dateField,
      activityMode: this.o.activityMode || 'notes', activityApiVersion: this.o.activityApiVersion || 'v3' };
    const existing = await this.db.migrationRun.findUnique({ where: { name: this.o.name } });
    if (existing) {
      if (Object.entries(identity).some(([key, value]) => existing[key] !== value)) throw new Error('Migration identity differs from saved run');
      return existing;
    }
    return this.db.migrationRun.create({ data: { name: this.o.name, ...identity, upperId: BigInt(upperId),
      ingestionScope: 'all', readerDone: false, sourceContactsDone: false } });
  }

  async acquireRunLease(runId, role, owner) {
    if (!['reader', 'map'].includes(role)) throw new Error('Invalid lease role');
    const ownerField = `${role}Owner`, expiryField = `${role}LeaseUntil`;
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw`SELECT *, clock_timestamp() AS "now" FROM "MigrationRun" WHERE "id" = ${runId} FOR UPDATE`;
      if (row[ownerField] !== owner && row[expiryField] && row[expiryField] > row.now) return false;
      await tx.migrationRun.update({ where: { id: runId }, data: { [ownerField]: owner,
        [expiryField]: new Date(row.now.getTime() + this.o.leaseMs), heartbeatAt: row.now } });
      return true;
    });
  }

  async releaseRunLease(runId, role, owner) {
    await this.db.migrationRun.updateMany({ where: { id: runId, [`${role}Owner`]: owner },
      data: { [`${role}Owner`]: null, [`${role}LeaseUntil`]: null } });
  }

  async claim(runId, owner, limit, sourceLogIds = null, sourceContactId = null) {
    return this.db.$transaction(async tx => {
      const rows = await tx.$queryRaw`
        WITH selected AS (
          SELECT "id" FROM "ActivityJob"
          WHERE "runId" = ${runId} AND "status" IN ('QUEUED', 'RETRY_WAIT')
            AND "payload"->>'type' = ANY(${exportTypes}::text[])
            AND (${sourceLogIds}::bigint[] IS NULL OR "sourceLogId" = ANY(${sourceLogIds}::bigint[]))
            AND (${sourceContactId}::text IS NULL OR "sourceContactId" = ${sourceContactId}::text)
            AND "nextAttemptAt" <= clock_timestamp()
          ORDER BY "nextAttemptAt", "id" FOR UPDATE SKIP LOCKED LIMIT ${limit}
        )
        UPDATE "ActivityJob" j SET "status" = 'PROCESSING', "leaseOwner" = ${owner},
          "leaseUntil" = clock_timestamp() + (${this.o.leaseMs} * interval '1 millisecond'),
          "attempts" = "attempts" + 1, "writeStartedAt" = NULL, "updatedAt" = clock_timestamp()
        FROM selected s WHERE j."id" = s."id" RETURNING j.*`;
      if (rows.length) await tx.jobAttempt.createMany({ data: rows.map(row => ({ jobId: row.id,
        attempt: row.attempts, outcome: 'CLAIMED', traceId: `${row.id}-${row.attempts}` })) });
      return rows;
    });
  }

  async claimContact(runId, owner) {
    return this.db.$transaction(async tx => {
      const rows = await tx.$queryRaw`WITH selected AS (
        SELECT "id" FROM "ContactMigration"
        WHERE "runId" = ${runId} AND "status" IN ('QUEUED', 'RETRY_WAIT')
          AND "nextAttemptAt" <= clock_timestamp()
        ORDER BY "nextAttemptAt", "id" FOR UPDATE SKIP LOCKED LIMIT 1
      ) UPDATE "ContactMigration" c SET "status" = 'PROCESSING', "leaseOwner" = ${owner},
        "leaseUntil" = clock_timestamp() + (${this.o.leaseMs} * interval '1 millisecond'),
        "attempts" = "attempts" + 1, "updatedAt" = clock_timestamp()
      FROM selected s WHERE c."id" = s."id" RETURNING c.*`;
      return rows[0] || null;
    });
  }

  async heartbeatContact(id, owner) {
    const changed = await this.db.contactMigration.updateMany({ where: { id, leaseOwner: owner, status: 'PROCESSING' },
      data: { leaseUntil: new Date(Date.now() + this.o.leaseMs) } });
    if (changed.count !== 1) throw new MigrationError('LEASE_LOST', 'Contact worker lease changed');
  }

  async enqueueContactPage(run, contact, owner, rows, done) {
    let cursor = contact.lastLogId;
    const data = rows.map(payload => {
      const id = BigInt(payload.id);
      if (id <= cursor || id > run.upperId) throw new Error('Source returned contact logs outside the ordered snapshot');
      if (String(payload[this.o.contactField] ?? '').trim() !== contact.sourceContactId) {
        throw new Error('Source returned a log for a different contact');
      }
      cursor = id;
      return { runId: run.id, sourceLogId: id, sourceContactId: contact.sourceContactId, payload };
    });
    return this.db.$transaction(async tx => {
      const locked = await tx.contactMigration.findUnique({ where: { id: contact.id } });
      if (!locked || locked.leaseOwner !== owner || locked.status !== 'PROCESSING'
        || !locked.leaseUntil || locked.leaseUntil <= new Date() || locked.lastLogId !== contact.lastLogId) {
        throw new MigrationError('LEASE_LOST', 'Contact cursor or lease changed');
      }
      const inserted = data.length ? await tx.activityJob.createMany({ data, skipDuplicates: true }) : { count: 0 };
      await tx.contactMigration.update({ where: { id: contact.id }, data: { lastLogId: cursor, logsDone: done,
        leaseUntil: new Date(Date.now() + this.o.leaseMs) } });
      return inserted.count;
    });
  }

  async finishContact(contact, owner, status, error = null) {
    const changed = await this.db.contactMigration.updateMany({ where: { id: contact.id, leaseOwner: owner, status: 'PROCESSING' }, data: {
      status, errorCode: error ? String(error.code || 'INTERNAL').slice(0, 200) : null,
      errorMessage: error ? String(error.message || error).slice(0, 4000) : null,
      nextAttemptAt: status === 'RETRY_WAIT' ? new Date(Date.now() + Math.max(error?.retryMs || 0, 5000)) : new Date(),
      completedAt: ['COMPLETED', 'FAILED'].includes(status) ? new Date() : null,
      leaseOwner: null, leaseUntil: null,
    } });
    if (changed.count !== 1) throw new MigrationError('LEASE_LOST', 'Contact ownership lost while saving outcome');
  }

  async writeIntent(jobs, owner) {
    await this.db.$transaction(async tx => {
      const changed = await tx.$executeRaw`UPDATE "ActivityJob" SET "status" = 'WRITING', "writeStartedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
        WHERE "id" = ANY(${jobs.map(j => j.id)}::bigint[]) AND "leaseOwner" = ${owner}
          AND "status" = 'PROCESSING' AND "leaseUntil" > clock_timestamp()`;
      if (changed !== jobs.length) throw new MigrationError('LEASE_LOST', 'Write lease lost before HTTP request');
      for (const job of jobs) await tx.jobAttempt.updateMany({ where: { jobId: job.id, attempt: job.attempts, outcome: 'CLAIMED', finishedAt: null },
        data: { outcome: 'WRITING', traceId: job.traceId } });
    });
  }

  async finish(job, owner, status, error = null, activityId = null, extra = {}) {
    const details = error ? diagnostic(error) : { errorCode: null, errorMessage: null, httpStatus: null, correlationId: null };
    await this.db.$transaction(async tx => {
      const changed = await tx.activityJob.updateMany({ where: { id: job.id, leaseOwner: owner, status: { in: ['PROCESSING', 'WRITING'] } }, data: {
        status, ...details, ...extra, hubspotActivityId: activityId, completedAt: terminal.has(status) ? new Date() : null,
        leaseOwner: null, leaseUntil: null,
        // A successful job is never processed again. Retain its identifiers and
        // audit history, but discard the potentially large source response.
        ...(status === 'SUCCEEDED' ? { payload: {} } : {}),
      } });
      if (changed.count !== 1) throw new MigrationError('LEASE_LOST', 'Job ownership lost while saving outcome');
      await tx.jobAttempt.updateMany({ where: { jobId: job.id, attempt: job.attempts, finishedAt: null },
        data: { outcome: status, ...details, finishedAt: new Date() } });
      if (status === 'SUCCEEDED') await tx.migrationRun.update({ where: { id: job.runId }, data: { lastSuccessAt: new Date() } });
    });
  }

  async cleanupSucceededPayloads(batchSize = 2000) {
    return this.db.$executeRaw`
      WITH batch AS (
        SELECT "id"
        FROM "ActivityJob"
        WHERE "status" = 'SUCCEEDED'
          AND "payload" IS DISTINCT FROM '{}'::jsonb
        ORDER BY "id"
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "ActivityJob" AS job
      SET "payload" = '{}'::jsonb, "updatedAt" = clock_timestamp()
      FROM batch
      WHERE job."id" = batch."id"`;
  }

  async recover(runId, sourceLogIds = null) {
    return this.db.$transaction(async tx => {
      const expired = await tx.$queryRaw`SELECT * FROM "ActivityJob" WHERE "runId" = ${runId}
        AND "status" IN ('PROCESSING', 'WRITING') AND "leaseUntil" < clock_timestamp()
        AND (${sourceLogIds}::bigint[] IS NULL OR "sourceLogId" = ANY(${sourceLogIds}::bigint[]))
        FOR UPDATE SKIP LOCKED LIMIT 500`;
      for (const job of expired) {
        const status = job.status === 'WRITING' ? 'UNCERTAIN' : 'QUEUED';
        const errorCode = status === 'UNCERTAIN' ? 'WORKER_LOST_DURING_WRITE' : 'WORKER_LOST_BEFORE_WRITE';
        await tx.activityJob.update({ where: { id: job.id }, data: { status, errorCode,
          errorMessage: 'Worker lease expired; previous attempt retained', leaseOwner: null, leaseUntil: null, nextAttemptAt: new Date() } });
        await tx.jobAttempt.updateMany({ where: { jobId: job.id, attempt: job.attempts, finishedAt: null },
          data: { outcome: status, errorCode, finishedAt: new Date() } });
      }
      return expired.length;
    });
  }

  async recoverContacts(runId) {
    return this.db.$executeRaw`UPDATE "ContactMigration" SET "status" = 'RETRY_WAIT',
      "nextAttemptAt" = clock_timestamp(), "leaseOwner" = NULL, "leaseUntil" = NULL,
      "errorCode" = 'CONTACT_WORKER_LOST', "errorMessage" = 'Contact worker lease expired; resuming from saved cursors',
      "updatedAt" = clock_timestamp()
      WHERE "runId" = ${runId} AND "status" = 'PROCESSING' AND "leaseUntil" < clock_timestamp()`;
  }

  async heartbeat(runId, owner) {
    await this.db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "ActivityJob" SET "leaseUntil" = clock_timestamp() + (${this.o.leaseMs} * interval '1 millisecond')
        WHERE "runId" = ${runId} AND "leaseOwner" = ${owner} AND "status" IN ('PROCESSING', 'WRITING') AND "leaseUntil" > clock_timestamp()`;
      await tx.migrationWorker.update({ where: { id: owner }, data: { heartbeatAt: new Date() } });
    });
  }

  async requeue(runId, { logId, errorCode, reason, absent = false }) {
    if (!reason) throw new Error('A --reason is required for audit history');
    if (!logId && !errorCode) throw new Error('Select --log-id or --error-code');
    if (absent && !logId) throw new Error('Resolve uncertain writes one log at a time');
    let total = 0;
    // Commit in bounded pages; never load millions of failed payloads into RAM.
    for (;;) {
      const changed = await this.db.$transaction(async tx => {
        const rows = await tx.$queryRaw`SELECT "id", "attempts" FROM "ActivityJob"
          WHERE "runId" = ${runId} AND "status"::text = ${absent ? 'UNCERTAIN' : 'FAILED'}
          AND (${logId ? BigInt(logId) : null}::bigint IS NULL OR "sourceLogId" = ${logId ? BigInt(logId) : null}::bigint)
          AND (${errorCode || null}::text IS NULL OR "errorCode" = ${errorCode || null}::text)
          FOR UPDATE SKIP LOCKED LIMIT 500`;
        if (!rows.length) return 0;
        await tx.activityJob.updateMany({ where: { id: { in: rows.map(row => row.id) } }, data: { status: 'QUEUED', nextAttemptAt: new Date(),
          completedAt: null, writeStartedAt: null, attempts: 0 } });
        await tx.jobAttempt.createMany({ data: rows.map(row => ({ jobId: row.id, attempt: row.attempts, outcome: absent ? 'OPERATOR_CONFIRMED_ABSENT' : 'OPERATOR_REQUEUED',
          errorMessage: reason.slice(0, 4000), finishedAt: new Date() })) });
        return rows.length;
      });
      total += changed;
      if (changed < 500 || logId) return total;
    }
  }

  async worker(runId, role) {
    const id = randomUUID();
    await this.db.migrationWorker.create({ data: { id, runId, role } });
    return id;
  }
}

module.exports = { Store, diagnostic };
