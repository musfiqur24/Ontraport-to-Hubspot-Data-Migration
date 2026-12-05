'use strict';

const { randomUUID } = require('node:crypto');
const { records } = require('./source');
const { selectedLogConditions, assertSelectedLogs, selectedJobWhere } = require('./logFilter');
const { MigrationError, sleep } = require('./api');
const { buildNote, buildActivity, activityTypeFor, sourceMarker, activityPath, matchesSource, reconciliationProperties } = require('./payload');
const condition = (op, value) => ({ field: { field: 'id' }, op, value: { value: String(value) } });
const contactCreateFields = ['id', 'fn', 'firstname', 'lastname', 'email', 'f1834', 'sms_number', 'title',
  'address', 'address2', 'city', 'state', 'zip', 'country', 'website', 'timezone'];

function hubspotContactProperties(run, row) {
  const value = key => String(row[key] ?? '').trim();
  const properties = { [run.contactProperty]: String(row.id) };
  let firstname = value('firstname');
  let lastname = value('lastname');

  // Older Ontraport contacts may only have the combined `fn` (Name) field.
  // HubSpot displays a contact name from firstname/lastname, so split `fn`
  // only when both dedicated name fields are empty.
  if (!firstname && !lastname) {
    const nameParts = value('fn').split(/\s+/).filter(Boolean);
    firstname = nameParts.shift() || '';
    lastname = nameParts.join(' ');
  }
  const mapped = {
    firstname, lastname, email: value('email'),
    phone: value('f1834') || value('sms_number'), jobtitle: value('title'),
    address: [value('address'), value('address2')].filter(Boolean).join(', '),
    city: value('city'), state: value('state'), zip: value('zip'), country: value('country'), website: value('website'),
    timezone: value('timezone'),
  };
  for (const [key, fieldValue] of Object.entries(mapped)) if (fieldValue) properties[key] = fieldValue;
  return properties;
}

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
  }

  async verify() {
    const run = await this.store.run();
    this.api.sourceAccountId = run.sourceAccountId;
    this.api.portalId = run.portalId;
    const source = await this.api.identify();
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

  async syncSourceContacts(runId, owner, { once = false } = {}) {
    if (!await this.store.acquireRunLease(runId, 'reader', owner)) return false;
    let added = 0;
    try {
      do {
        const run = await this.store.run();
        if (run.paused || run.sourceContactsDone || this.shouldStop()) return added > 0;
        if (!run.activeMapGeneration) throw new MigrationError('MAP_NOT_READY', 'Run sync-contacts before syncing source contacts');
        const cursor = run.sourceContactsAfter || '0';
        const response = await this.api.source({ method: 'GET', url: '/objects', params: {
          objectID: 0, range: 50, sort: 'id', sortDir: 'asc', listFields: 'id',
          condition: JSON.stringify([condition('>', cursor)]),
        } });
        if (String(response.account_id) !== run.sourceAccountId) throw new MigrationError('SOURCE_IDENTITY', 'Source account changed', { pause: true });
        const page = records(response);
        const sourceIds = page.map(row => String(row.id));
        const links = sourceIds.length ? await this.db.$queryRaw`SELECT "sourceContactId", count(*)::int AS "count",
          min("hubspotContactId") AS "hubspotContactId" FROM "ContactLink"
          WHERE "runId" = ${runId} AND "generation" = ${run.activeMapGeneration}
            AND "sourceContactId" = ANY(${sourceIds}::text[]) GROUP BY "sourceContactId"` : [];
        const mapped = new Map(links.map(link => [link.sourceContactId, link]));
        const queue = sourceIds.map(sourceContactId => {
          const link = mapped.get(sourceContactId);
          return { runId, sourceContactId, hubspotContactId: link?.count === 1 ? link.hubspotContactId : null,
            status: link?.count > 1 ? 'FAILED' : 'QUEUED',
            errorCode: link?.count > 1 ? 'DUPLICATE_CONTACT' : null,
            errorMessage: link?.count > 1 ? `Expected one mapped HubSpot contact; found ${link.count}` : null };
        });
        const next = page.at(-1)?.id ? String(page.at(-1).id) : cursor;
        await this.db.$transaction(async tx => {
          const [locked] = await tx.$queryRaw`SELECT *, clock_timestamp() AS "now" FROM "MigrationRun" WHERE "id" = ${runId} FOR UPDATE`;
          if (locked.readerOwner !== owner || locked.readerLeaseUntil <= locked.now || (locked.sourceContactsAfter || '0') !== cursor) {
            throw new MigrationError('LEASE_LOST', 'Source contact cursor or lease changed');
          }
          if (queue.length) added += (await tx.contactMigration.createMany({ data: queue, skipDuplicates: true })).count;
          await tx.migrationRun.update({ where: { id: runId }, data: { sourceContactsAfter: next,
            sourceContactsDone: page.length === 0, readerLeaseUntil: new Date(locked.now.getTime() + this.o.leaseMs) } });
        });
        this.logger.info('Source contacts queued', { runId, fetched: page.length, added, next, done: page.length === 0 });
        if (!page.length || once) return added > 0;
      } while (!this.shouldStop());
      return added > 0;
    } finally { await this.store.releaseRunLease(runId, 'reader', owner); }
  }

  async searchHubSpotContact(run, sourceContactId) {
    const result = await this.api.target({ method: 'POST', url: '/crm/v3/objects/contacts/search', data: {
      filterGroups: [{ filters: [{ propertyName: run.contactProperty, operator: 'EQ', value: sourceContactId }] }],
      properties: [run.contactProperty], limit: 100,
    } });
    if (!Array.isArray(result.results)) throw new MigrationError('TARGET_SCHEMA', 'Unexpected HubSpot contact search response', { pause: true });
    if (result.results.length > 1) throw new MigrationError('DUPLICATE_CONTACT',
      `Found ${result.results.length} HubSpot contacts with ${run.contactProperty}=${sourceContactId}`);
    return result.results[0] ? String(result.results[0].id) : null;
  }

  async resolveOrCreateContact(run, contact, owner) {
    if (contact.hubspotContactId) return contact;
    let hubspotContactId = await this.searchHubSpotContact(run, contact.sourceContactId);
    if (!hubspotContactId) {
      const source = await this.api.source({ method: 'GET', url: '/objects', params: {
        objectID: 0, range: 1, listFields: contactCreateFields.join(','),
        condition: JSON.stringify([condition('=', contact.sourceContactId)]),
      } });
      if (String(source.account_id) !== run.sourceAccountId) throw new MigrationError('SOURCE_IDENTITY', 'Source account changed', { pause: true });
      const rows = records(source);
      if (rows.length !== 1 || String(rows[0].id) !== contact.sourceContactId) {
        throw new MigrationError('SOURCE_CONTACT_NOT_FOUND', `Ontraport contact ${contact.sourceContactId} was not found`);
      }
      try {
        const properties = hubspotContactProperties(run, rows[0]);
        if (!properties.firstname && !properties.lastname) {
          throw new MigrationError('SOURCE_CONTACT_NAME_MISSING',
            `Ontraport contact ${contact.sourceContactId} has no fn, firstname, or lastname`);
        }
        const created = await this.api.target({ method: 'POST', url: '/crm/v3/objects/contacts',
          data: { properties } }, { write: true });
        if (!created?.id) throw new MigrationError('TARGET_SCHEMA', 'HubSpot contact create returned no ID', { pause: true });
        hubspotContactId = String(created.id);
        this.logger.info('Missing HubSpot contact created', { sourceContactId: contact.sourceContactId, hubspotContactId });
      } catch (err) {
        // A timed-out create may have committed. Search by the durable custom
        // contact ID before allowing the contact job to retry.
        const found = await this.searchHubSpotContact(run, contact.sourceContactId).catch(() => null);
        if (!found) throw err;
        hubspotContactId = found;
      }
    }
    await this.db.$transaction(async tx => {
      const changed = await tx.contactMigration.updateMany({ where: { id: contact.id, leaseOwner: owner, status: 'PROCESSING' },
        data: { hubspotContactId, errorCode: null, errorMessage: null } });
      if (changed.count !== 1) throw new MigrationError('LEASE_LOST', 'Contact ownership changed while saving HubSpot contact');
      await tx.contactLink.createMany({ data: [{ runId: run.id, generation: run.activeMapGeneration,
        sourceContactId: contact.sourceContactId, hubspotContactId }], skipDuplicates: true });
    });
    return this.db.contactMigration.findUnique({ where: { id: contact.id } });
  }

  async process(runId, owner, { dryRun = false, sourceLogIds = null, sourceContactId = null, deferContactFlags = false } = {}) {
    const run = await this.store.run();
    if (run.paused) return 0;
    if (!run.activeMapGeneration) throw new MigrationError('MAP_NOT_READY', 'Run sync-contacts before starting workers');
    const jobs = dryRun ? await this.db.activityJob.findMany({ where: { runId, status: { in: ['QUEUED', 'RETRY_WAIT'] }, ...selectedJobWhere(),
      ...(sourceLogIds ? { sourceLogId: { in: sourceLogIds } } : {}), ...(sourceContactId ? { sourceContactId } : {}) },
      orderBy: { id: 'asc' }, take: this.o.writeBatchSize })
      : await this.store.claim(runId, owner, this.o.writeBatchSize, sourceLogIds, sourceContactId);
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
      await this.writeBatch(run, owner, entries.filter(entry => entry.activityType === type), { markAssociation: !deferContactFlags });
    }
    return jobs.length;
  }

  async processContact(runId, owner) {
    const contact = await this.store.claimContact(runId, owner);
    if (!contact) return false;
    try {
      const run = await this.store.run();
      let current = await this.resolveOrCreateContact(run, contact, owner);
      while (!current.logsDone && !this.shouldStop()) {
        const run = await this.store.run();
        const response = await this.api.source({ method: 'GET', url: '/objects', params: {
          objectID: 4, range: this.o.pageSize, sort: 'id', sortDir: 'asc',
          condition: JSON.stringify([
            { field: { field: run.contactField }, op: '=', value: { value: current.sourceContactId } }, 'AND',
            condition('>', current.lastLogId), 'AND', condition('<=', run.upperId), 'AND', ...selectedLogConditions(),
          ]),
        } });
        if (String(response.account_id) !== run.sourceAccountId) throw new MigrationError('SOURCE_IDENTITY', 'Source account changed', { pause: true });
        const rows = records(response);
        assertSelectedLogs(rows);
        const done = rows.length === 0;
        const added = await this.store.enqueueContactPage(run, current, owner, rows, done);
        current = await this.db.contactMigration.findUnique({ where: { id: current.id } });
        this.logger.info('Contact log page queued', { sourceContactId: current.sourceContactId, fetched: rows.length, added,
          lastLogId: String(current.lastLogId), done });
      }
      while (!this.shouldStop()) {
        const count = await this.process(runId, owner, { sourceContactId: current.sourceContactId, deferContactFlags: true });
        if (!count) break;
        await this.store.heartbeatContact(current.id, owner);
      }
      if (this.shouldStop()) throw new MigrationError('STOPPED', 'Stopped while processing contact', { retry: true });
      const counts = await this.db.activityJob.groupBy({ by: ['status'], where: {
        runId, sourceContactId: current.sourceContactId,
        // Successful jobs retain their status/IDs but discard source payloads.
        // Count them without requiring the removed payload.type field.
        OR: [{ status: 'SUCCEEDED' }, selectedJobWhere()],
      },
        _count: { _all: true } });
      const state = Object.fromEntries(counts.map(row => [row.status, row._count._all]));
      const waiting = (state.QUEUED || 0) + (state.RETRY_WAIT || 0) + (state.PROCESSING || 0) + (state.WRITING || 0);
      if (waiting) {
        await this.store.finishContact(current, owner, 'RETRY_WAIT', new MigrationError('LOGS_PENDING', `${waiting} log jobs are waiting`, { retry: true }));
        return true;
      }
      if ((state.FAILED || 0) + (state.UNCERTAIN || 0)) {
        await this.store.finishContact(current, owner, 'FAILED', new MigrationError('LOGS_FAILED',
          `${state.FAILED || 0} failed and ${state.UNCERTAIN || 0} uncertain log jobs`));
        return true;
      }
      await this.markContactProperties([current.hubspotContactId], {
        ...(state.SUCCEEDED ? { [this.o.associatedProperty]: 'true' } : {}),
        [this.o.completedProperty]: 'true',
      });
      await this.store.finishContact(current, owner, 'COMPLETED');
      this.logger.info('Contact activity migration completed', { sourceContactId: current.sourceContactId,
        hubspotContactId: current.hubspotContactId, activities: state.SUCCEEDED || 0 });
      return true;
    } catch (err) {
      if (err.code === 'LEASE_LOST') throw err;
      const status = err.retry || err.code === 'STOPPED' ? 'RETRY_WAIT' : 'FAILED';
      await this.store.finishContact(contact, owner, status, err);
      if (err.pause) await this.pause(runId, err);
      return true;
    }
  }

  async markContactProperties(contactIds, properties) {
    const ids = [...new Set(contactIds.filter(Boolean).map(String))];
    if (!ids.length) return 0;
    const response = await this.api.target({
      method: 'POST',
      url: '/crm/v3/objects/contacts/batch/update',
      data: { inputs: ids.map(id => ({ id, properties })) },
    }, { write: true });
    const updated = new Set((response.results || []).map(result => String(result.id)));
    const missing = ids.filter(id => !updated.has(id));
    if (response.errors?.length || missing.length) {
      throw new MigrationError('CONTACT_FLAG_UPDATE_FAILED',
        `HubSpot did not confirm ${missing.length || response.errors.length} contact flag update(s)`,
        { correlationId: response.correlationId });
    }
    this.logger.info('HubSpot contacts marked', { properties: Object.keys(properties), contacts: ids.length });
    return ids.length;
  }

  async markContactProperty(contactIds, property) { return this.markContactProperties(contactIds, { [property]: 'true' }); }

  async markAssociatedContacts(contactIds) { return this.markContactProperty(contactIds, this.o.associatedProperty); }

  async writeBatch(run, owner, entries, { markAssociation = true } = {}) {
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
    const associatedContactIds = entries
      .filter(({ job }) => outcomes.get(String(job.id))?.status === 'SUCCEEDED')
      .map(entry => entry.contactId);
    if (markAssociation) {
      try {
        await this.markAssociatedContacts(associatedContactIds);
      } catch (err) {
        // Activity outcomes are saved first so a contact-property failure can
        // never cause the successfully created activities to be duplicated.
        await this.pause(runId, err);
        throw err;
      }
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
        hubspotActivityId: activityId, payload: {}, completedAt: new Date(), errorCode: null, errorMessage: null,
        httpStatus: null, correlationId: null } });
      if (changed.count !== 1) throw new Error('Job status changed during reconciliation');
      await tx.jobAttempt.create({ data: { jobId: job.id, attempt: job.attempts, outcome: 'RECONCILED', finishedAt: new Date(),
        errorMessage: `Confirmed activity ${activityId} on saved contact` } });
    });
    try {
      await this.markAssociatedContacts([job.hubspotContactId]);
    } catch (err) {
      await this.pause(runId, err);
      throw err;
    }
    await this.db.contactMigration.updateMany({ where: { runId, sourceContactId: job.sourceContactId,
      status: { in: ['FAILED', 'RETRY_WAIT'] } }, data: { status: 'QUEUED', nextAttemptAt: new Date(),
      errorCode: null, errorMessage: null, completedAt: null } });
    return { sourceLogId: String(sourceLogId), activityId, resolved: true };
  }

  async loop(role, owner, { once = false } = {}) {
    let run = await this.store.run();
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
          await Promise.all([this.store.recover(run.id), this.store.recoverContacts(run.id)]);
          let worked = false;
          if (!run.sourceContactsDone) worked = await this.syncSourceContacts(run.id, owner, { once: true });
          worked = await this.processContact(run.id, owner) || worked;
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

}

module.exports = { Engine, buildNote, sourceMarker, batchOutcomes, hubspotContactProperties };
