'use strict';

const { randomUUID } = require('node:crypto');
const { records } = require('./source');
const { selectedLogConditions, assertSelectedLogs, selectedJobWhere } = require('./logFilter');
const { MigrationError, sleep } = require('./api');
const { buildNote, buildActivity, activityTypeFor, sourceMarker, activityPath, matchesSource, reconciliationProperties } = require('./payload');
const condition = (op, value) => ({ field: { field: 'id' }, op, value: { value: String(value) } });

// Match by trace or the exact source prefix; NEVER assume batch response order.
function batchOutcomes(run, entries, response) {
  const outcomes = new Map();
  for (const entry of entries) {
    const trace = entry.input.objectWriteTraceId;
    const matches = (response.results || []).filter(result => result.objectWriteTraceId === trace
      || matchesSource(run, entry.job, result, entry.activityType || 'notes'));
    const errors = (response.errors || []).filter(error => {
      const values = error.context?.objectWriteTraceId;
      return (Array.isArray(values) ? values : [values]).includes(trace);
    });
    if (matches.length === 1 && matches[0].id && !errors.length) {
      outcomes.set(String(entry.job.id), { status: 'SUCCEEDED', activityId: String(matches[0].id) });
    } else if (!matches.length && errors.length === 1) {
      const e = errors[0];
      // Only explicit validation failures establish that an individual create failed.
      const rejected = ['VALIDATION_ERROR', 'INVALID_INPUT', 'PROPERTY_VALIDATION_ERROR'].includes(e.category);
      outcomes.set(String(entry.job.id), { status: rejected ? 'FAILED' : 'UNCERTAIN', error: new MigrationError(e.category || 'BATCH_ITEM_ERROR',
        String(e.message || 'Batch item failed').slice(0, 4000), { correlationId: e.correlationId || response.correlationId }) });
    } else {
      outcomes.set(String(entry.job.id), { status: 'UNCERTAIN', error: new MigrationError('UNCONFIRMED_BATCH_ITEM',
        'No unambiguous result for this input; reconcile before retrying', { correlationId: response.correlationId }) });
    }
  }
  return outcomes;
}

class Engine {
  constructor(store, api, logger, shouldStop = () => false) {
    this.store = store; this.db = store.db; this.o = store.o; this.api = api;
    this.logger = logger; this.shouldStop = shouldStop;
    this.backlogCheckedAt = 0; this.backlog = 0;
  }

  async verify() {
    const run = await this.store.run();
    const source = await this.api.identify({ snapshot: run.ingestionScope !== 'csv' });
    await this.store.init(source, this.api.portalId); // Verify persisted identity/settings.
    return run;
  }

  async pause(runId, error) {
    await this.db.migrationRun.update({ where: { id: runId }, data: { paused: true, haltReason: `${error.code}: ${error.message}`.slice(0, 4000) } });
    this.logger.error('Migration paused', { runId, code: error.code, service: error.service, httpStatus: error.httpStatus });
  }

  async syncContacts(runId, owner, { once = false } = {}) {
    if (!await this.store.acquireRunLease(runId, 'map', owner)) throw new MigrationError('BUSY', 'Another contact sync owns the lease');
    try {
      let run = await this.store.run();
      if (!run.syncMapGeneration) run = await this.db.migrationRun.update({ where: { id: run.id },
        data: { syncMapGeneration: randomUUID(), mapAfter: null } });
      do {
        if (this.shouldStop()) return;
        run = await this.store.run();
        if (run.paused) return;
        const page = await this.api.target({ method: 'GET', url: '/crm/v3/objects/contacts', params: {
          limit: 100, properties: run.contactProperty, ...(run.mapAfter ? { after: run.mapAfter } : {}), archived: false,
        } });
        if (!Array.isArray(page.results)) throw new MigrationError('TARGET_SCHEMA', 'Unexpected contacts response', { pause: true });
        const next = page.paging?.next?.after;
        if (next !== undefined && String(next) === run.mapAfter) throw new MigrationError('TARGET_SCHEMA', 'Contact cursor did not advance', { pause: true });
        const links = page.results.flatMap(contact => {
          const value = String(contact.properties?.[run.contactProperty] ?? '').trim();
          if (!value) return [];
          if (!contact.id) throw new Error('Contact response missing ID');
          return [{ runId, generation: run.syncMapGeneration, sourceContactId: value, hubspotContactId: String(contact.id) }];
        });
        await this.db.$transaction(async tx => {
          const [locked] = await tx.$queryRaw`SELECT *, clock_timestamp() AS "now" FROM "MigrationRun" WHERE "id" = ${runId} FOR UPDATE`;
          if (locked.mapOwner !== owner || locked.mapLeaseUntil <= locked.now || locked.mapAfter !== run.mapAfter) {
            throw new MigrationError('LEASE_LOST', 'Contact sync lease/cursor changed');
          }
          if (links.length) await tx.contactLink.createMany({ data: links, skipDuplicates: true });
          await tx.migrationWorker.update({ where: { id: owner }, data: { heartbeatAt: locked.now } });
          await tx.migrationRun.update({ where: { id: runId }, data: next === undefined ? {
            activeMapGeneration: run.syncMapGeneration, syncMapGeneration: null, mapAfter: null,
          } : { mapAfter: String(next), mapLeaseUntil: new Date(locked.now.getTime() + this.o.leaseMs) } });
        });
        this.logger.info('Contact mapping page saved', { runId, mapped: links.length, next: next ?? 'complete' });
        if (next === undefined) return;
      } while (!once);
    } finally { await this.store.releaseRunLease(runId, 'map', owner); }
  }

  async ingest(runId, owner) {
    let run = await this.store.run();
    if (run.ingestionScope === 'csv') return false;
    if (run.readerDone || run.paused) return false;
    if (!await this.store.acquireRunLease(runId, 'reader', owner)) return false;
    try {
      run = await this.store.run();
      if (Date.now() - this.backlogCheckedAt > 60000 || this.backlog >= this.o.queueLimit) {
        this.backlog = await this.db.activityJob.count({ where: { runId, status: { in: ['QUEUED', 'RETRY_WAIT', 'PROCESSING', 'WRITING'] }, ...selectedJobWhere() } });
        this.backlogCheckedAt = Date.now();
      }
      if (this.backlog >= this.o.queueLimit) return false;
      // Build one bounded work unit from multiple Ontraport pages. Pages remain
      // sequential because each page advances an ID cursor; API calls themselves
      // are paced by the shared database-backed rate limiter.
      const rows = [];
      let cursor = run.lastFetchedId;
      while (rows.length < this.o.ingestBatchSize) {
        const range = Math.min(this.o.pageSize, this.o.ingestBatchSize - rows.length);
        const response = await this.api.source({ method: 'GET', url: '/objects', params: {
          objectID: 4, range, sort: 'id', sortDir: 'asc',
          condition: JSON.stringify([condition('>', cursor), 'AND', condition('<=', run.upperId), 'AND', ...selectedLogConditions()]),
        } });
        if (String(response.account_id) !== run.sourceAccountId) throw new MigrationError('SOURCE_IDENTITY', 'Source account changed', { pause: true });
        const page = records(response);
        assertSelectedLogs(page);
        if (!page.length) break;
        rows.push(...page);
        cursor = BigInt(page.at(-1).id);
        if (page.length < range) break;
      }
      const added = await this.store.enqueue(run, owner, rows);
      this.backlog += added;
      this.logger.info('Source batch queued', { runId, fetched: rows.length, added, lastFetchedId: String(rows.at(-1)?.id || run.lastFetchedId), readerDone: !rows.length });
      return rows.length > 0;
    } finally { await this.store.releaseRunLease(runId, 'reader', owner); }
  }

  async process(runId, owner, { dryRun = false, sourceLogIds = null } = {}) {
    const run = await this.store.run();
    if (run.paused) return 0;
    if (!run.activeMapGeneration) throw new MigrationError('MAP_NOT_READY', 'Run sync-contacts before starting workers');
    const jobs = dryRun ? await this.db.activityJob.findMany({ where: { runId, status: { in: ['QUEUED', 'RETRY_WAIT'] }, ...selectedJobWhere(),
      ...(sourceLogIds ? { sourceLogId: { in: sourceLogIds } } : {}) },
      orderBy: { id: 'asc' }, take: this.o.writeBatchSize }) : await this.store.claim(runId, owner, this.o.writeBatchSize, sourceLogIds);
    if (!jobs.length) return 0;
    const sourceIds = [...new Set(jobs.map(j => j.sourceContactId).filter(Boolean))];
    const links = sourceIds.length ? await this.db.$queryRaw`SELECT "sourceContactId", count(*)::int AS "count",
      min("hubspotContactId") AS "hubspotContactId" FROM "ContactLink"
      WHERE "runId" = ${runId} AND "generation" = ${run.activeMapGeneration}
        AND "sourceContactId" = ANY(${sourceIds}::text[]) GROUP BY "sourceContactId"` : [];
    const byContact = new Map();
    for (const link of links) {
      byContact.set(link.sourceContactId, link);
    }
    const entries = [];
    for (const job of jobs) {
      const intendedType = activityTypeFor(run, job.payload);
      try {
        const mapping = byContact.get(job.sourceContactId);
        const count = mapping?.count || 0;
        if (!job.sourceContactId) throw new MigrationError('MISSING_SOURCE_CONTACT', 'Source log has no contact ID');
        if (count !== 1) throw new MigrationError(count ? 'DUPLICATE_CONTACT' : 'CONTACT_NOT_FOUND', `Expected one mapped contact; found ${count}`);
        const { input, activityType } = buildActivity(run, job, mapping.hubspotContactId);
        job.traceId = input.objectWriteTraceId;
        entries.push({ job, input, activityType, contactId: mapping.hubspotContactId });
      } catch (err) {
        if (!(err instanceof MigrationError)) err = new MigrationError('INVALID_LOG', err.message);
        if (!dryRun) await this.store.finish(job, owner, 'FAILED', err, null, { activityType: intendedType });
        this.logger.warn('Log validation failed', { sourceLogId: String(job.sourceLogId), code: err.code });
      }
    }
    if (dryRun) { this.logger.info('Dry run validated queued batch', { examined: jobs.length, valid: entries.length, invalid: jobs.length - entries.length }); return jobs.length; }
    if (!entries.length) return jobs.length;
    // Persist resolved contacts before issuing the request, for crash reconciliation.
    await this.db.$transaction(entries.map(({ job, contactId, activityType }) => this.db.activityJob.updateMany({
      where: { id: job.id, leaseOwner: owner, status: 'PROCESSING' }, data: { hubspotContactId: contactId, activityType } })));
    for (const type of new Set(entries.map(entry => entry.activityType))) {
      await this.writeBatch(run, owner, entries.filter(entry => entry.activityType === type));
    }
    return jobs.length;
  }

  async writeBatch(run, owner, entries) {
    const runId = run.id;
    const jobs = entries.map(entry => entry.job);
    const startedAt = Date.now();
    let response;
    let sent = false;
    try {
      response = await this.api.target({ method: 'POST', url: activityPath(run, entries[0].activityType, 'batch/create'),
        data: { inputs: entries.map(e => e.input) } }, { write: true, beforeSend: async () => {
        const current = await this.store.run();
        if (current.paused || this.shouldStop()) throw new MigrationError('STOPPED', 'Paused before write', { retry: true });
        await this.store.writeIntent(entries.map(e => e.job), owner);
        sent = true;
      } });
    } catch (err) {
      if (err.code === 'LEASE_LOST') throw err;
      if (err.pause) await this.pause(runId, err);
      for (const { job } of entries) {
        const uncertain = err.uncertain || (sent && !err.retry && !err.httpStatus);
        const retry = !uncertain && (err.retry || err.pause || !sent);
        // Throttles and operator pauses do not consume transient retry allowance.
        const budgetWait = ['RATE_LIMIT', 'AUTH', 'STOPPED'].includes(err.code);
        const status = uncertain ? 'UNCERTAIN' : retry && (budgetWait || job.attempts < this.o.maxAttempts) ? 'RETRY_WAIT' : 'FAILED';
        const delay = Math.max(err.retryMs || 0, Math.min(3600000, 1000 * 2 ** Math.min(job.attempts, 12)) + Math.floor(Math.random() * 1000));
        await this.store.finish(job, owner, status, err, null, { nextAttemptAt: new Date(Date.now() + delay),
          ...(budgetWait ? { attempts: Math.max(0, job.attempts - 1) } : {}) });
      }
      this.logger.warn('Batch deferred or failed', { runId, records: entries.length, code: err.code, httpStatus: err.httpStatus });
      return jobs.length;
    }
    const outcomes = batchOutcomes(run, entries, response || {});
    for (const { job } of entries) {
      const outcome = outcomes.get(String(job.id));
      await this.store.finish(job, owner, outcome.status, outcome.error, outcome.activityId || null);
    }
    const counts = {};
    for (const result of outcomes.values()) counts[result.status] = (counts[result.status] || 0) + 1;
    this.logger.info('HubSpot batch persisted', { runId, activityType: entries[0].activityType, ...counts, elapsedMs: Date.now() - startedAt });
    return jobs.length;
  }

  async reconcile(runId, sourceLogId) {
    const run = await this.store.run();
    const job = await this.db.activityJob.findUnique({ where: { runId_sourceLogId: { runId, sourceLogId: BigInt(sourceLogId) } } });
    if (!job || job.status !== 'UNCERTAIN' || !job.hubspotContactId) throw new Error('Expected an UNCERTAIN job with a saved target contact');
    const type = job.activityType || 'notes';
    const properties = reconciliationProperties(type);
    let after;
    const found = new Set();
    do {
      const page = await this.api.target({ method: 'GET', url: `/crm/v4/objects/contacts/${encodeURIComponent(job.hubspotContactId)}/associations/${type}`,
        params: { limit: 100, ...(after ? { after } : {}) } });
      if (!Array.isArray(page.results)) throw new Error('Invalid association response');
      const ids = page.results.map(row => ({ id: String(row.toObjectId) }));
      if (ids.length) {
        const notes = await this.api.target({ method: 'POST', url: activityPath(run, type, 'batch/read'), data: { inputs: ids, properties } });
        if (!Array.isArray(notes.results) || notes.results.length !== ids.length || notes.errors?.length) {
          throw new Error('Incomplete notes read; reconciliation remains uncertain');
        }
        for (const note of notes.results) if (matchesSource(run, job, note, type)) found.add(String(note.id));
      }
      const next = page.paging?.next?.after;
      if (next !== undefined && String(next) === after) throw new Error('Association cursor did not advance');
      after = next === undefined ? null : String(next);
    } while (after && !this.shouldStop());
    if (this.shouldStop()) throw new Error('Reconciliation interrupted; job remains uncertain');
    if (found.size !== 1) return { sourceLogId: String(sourceLogId), matches: [...found], resolved: false,
      action: found.size ? 'Review duplicate activities' : 'Still uncertain. Verify absence before resolve-absent.' };
    const activityId = [...found][0];
    await this.db.$transaction(async tx => {
      const changed = await tx.activityJob.updateMany({ where: { id: job.id, status: 'UNCERTAIN' }, data: { status: 'SUCCEEDED',
        hubspotActivityId: activityId, completedAt: new Date(), errorCode: null, errorMessage: null, httpStatus: null, correlationId: null } });
      if (changed.count !== 1) throw new Error('Job status changed during reconciliation');
      await tx.jobAttempt.create({ data: { jobId: job.id, attempt: job.attempts, outcome: 'RECONCILED', finishedAt: new Date(),
        errorMessage: `Confirmed activity ${activityId} on saved contact` } });
    });
    return { sourceLogId: String(sourceLogId), activityId, resolved: true };
  }

  async loop(role, owner, { once = false } = {}) {
    let run = await this.store.run();
    let nextFollowAt = 0;
    let heartbeatFailure;
    let heartbeating = false;
    const timer = setInterval(async () => {
      if (heartbeating) return;
      heartbeating = true;
      try { await this.store.heartbeat(run.id, owner); }
      catch (err) { heartbeatFailure = err; }
      finally { heartbeating = false; }
    }, 20000);
    try {
      do {
        if (heartbeatFailure) throw heartbeatFailure;
        run = await this.store.run();
        if (run.paused) {
          if (once) return;
          await sleep(this.o.idleMs); continue;
        }
        try {
          if (role !== 'worker' && this.o.followMs && run.readerDone && Date.now() >= nextFollowAt) {
            nextFollowAt = Date.now() + this.o.followMs;
            await this.follow(run.id, owner);
          }
          if (role !== 'reader') await this.store.recover(run.id);
          let worked = false;
          if (role !== 'worker') {
            try { worked = await this.ingest(run.id, owner); }
            catch (err) {
              // A source outage/budget wait must not stop processing queued jobs.
              if (role === 'reader' || !err.retry) throw err;
              this.logger.warn('Source reader deferred; queued jobs may continue', { runId: run.id, code: err.code });
            }
          }
          if (role !== 'reader') worked = (await this.process(run.id, owner)) > 0 || worked;
          if (!worked && !once) await sleep(this.o.idleMs);
        } catch (err) {
          if (err.pause || ['SOURCE_API_ERROR', 'SOURCE_IDENTITY', 'TARGET_SCHEMA'].includes(err.code)) await this.pause(run.id, err);
          else if (!err.retry && !['LEASE_LOST'].includes(err.code)) throw err;
          this.logger.warn('Migration service waiting', { runId: run.id, role, code: err.code, httpStatus: err.httpStatus });
          if (!once) await sleep(Math.min(err.retryMs || this.o.idleMs, 30000));
        }
      } while (!once && !this.shouldStop());
    } finally {
      clearInterval(timer);
      // Wait for an in-flight heartbeat before disconnecting Prisma.
      while (heartbeating) await sleep(10);
      await this.db.migrationWorker.update({ where: { id: owner }, data: { stoppedAt: new Date() } });
    }
  }

  async follow(runId, owner) {
    if (!await this.store.acquireRunLease(runId, 'reader', owner)) return;
    try {
      const run = await this.store.run();
      if (run.paused || !run.readerDone) return;
      if (run.ingestionScope === 'csv') throw new Error('Continuous following requires an API migration run');
      const response = await this.api.source({ method: 'GET', url: '/objects', params: {
        objectID: 4, range: 1, sort: 'id', sortDir: 'desc',
        condition: JSON.stringify(selectedLogConditions()),
      } });
      if (String(response.account_id) !== run.sourceAccountId) throw new MigrationError('SOURCE_IDENTITY', 'Source account changed', { pause: true });
      const rows = records(response);
      assertSelectedLogs(rows);
      if (!rows.length) return;
      if (!/^\d+$/.test(String(rows[0].id))) throw new Error('Source log has invalid ID');
      const upperId = BigInt(rows[0].id);
      if (upperId <= run.upperId) return;
      await this.db.$transaction(async tx => {
        const [locked] = await tx.$queryRaw`SELECT *, clock_timestamp() AS "now" FROM "MigrationRun" WHERE "id" = ${runId} FOR UPDATE`;
        if (locked.readerOwner !== owner || locked.readerLeaseUntil <= locked.now) throw new MigrationError('LEASE_LOST', 'Reader lease changed');
        if (!locked.paused && locked.readerDone && upperId > locked.upperId) {
          await tx.migrationRun.update({ where: { id: runId }, data: { upperId, readerDone: false } });
          this.logger.info('Source snapshot extended', { runId, upperId: String(upperId) });
        }
      });
    } finally { await this.store.releaseRunLease(runId, 'reader', owner); }
  }
}

module.exports = { Engine, buildNote, sourceMarker, batchOutcomes };
