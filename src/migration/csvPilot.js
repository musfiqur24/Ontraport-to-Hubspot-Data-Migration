'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { parse } = require('csv-parse');
const { MigrationError, sleep } = require('./api');
const { buildActivity, activityTypeFor } = require('./payload');
const { logTypeCondition, assertSelectedLogs } = require('./logFilter');

const normalize = text => String(text).trim().toLowerCase().replace(/[\s_-]/g, '');
const condition = (field, op, value) => ({ field: { field }, op, value: { value: String(value) } });
const combine = filters => filters.flatMap((filter, index) => index ? ['AND', filter] : [filter]);

function normalizeContactId(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (!/^[1-9]\d*(?:\.0+)?$/.test(raw)) throw new MigrationError('INVALID_CONTACT_ID', 'Contact ID must be a positive whole number, optionally ending in .0');
  return raw.replace(/\.0+$/, '');
}

async function readContactsCsv(file, { maxContacts = Infinity, emailColumn, idColumn } = {}) {
  const input = fs.createReadStream(file);
  const parser = parse({ bom: true, trim: true, skip_empty_lines: true, info: true, max_record_size: 1024 * 1024 });
  input.on('error', error => parser.destroy(error));
  input.pipe(parser);
  let headers, emailIndex = -1, idIndex = -1;
  const rows = [];
  try {
    for await (const item of parser) {
      if (!headers) {
        headers = item.record.map(normalize);
        if (new Set(headers).size !== headers.length) throw new Error('CSV contains duplicate column names');
        emailIndex = emailColumn ? headers.indexOf(normalize(emailColumn)) : headers.findIndex(h => ['email', 'emailaddress'].includes(h));
        idIndex = idColumn ? headers.indexOf(normalize(idColumn)) : headers.findIndex(h => ['contactid', 'ontraportcontactid', 'ontraportid'].includes(h));
        if (emailColumn && emailIndex < 0) throw new Error('Configured email column was not found');
        if (idColumn && idIndex < 0) throw new Error('Configured contact ID column was not found');
        if (emailIndex < 0 && idIndex < 0) throw new Error('CSV needs an email or contact_id column');
        continue;
      }
      const email = emailIndex < 0 ? '' : item.record[emailIndex].trim();
      const contactId = idIndex < 0 ? '' : item.record[idIndex].trim();
      if (!email && !contactId) continue;
      rows.push({ csvLine: item.info.lines, email, contactId });
      if (rows.length > maxContacts) throw new Error(`CSV exceeds --max-contacts ${maxContacts}; raise the explicit test limit or reduce the file`);
    }
  } finally { input.destroy(); parser.destroy(); }
  if (!headers || !rows.length) throw new Error('CSV contains no selected contacts');
  return rows;
}

function sourceRows(body, accountId) {
  if (Number(body?.code) !== 0 || String(body.account_id) !== String(accountId)) throw new MigrationError('SOURCE_IDENTITY', 'Unexpected source account or API response');
  if (!body.data || typeof body.data !== 'object') throw new MigrationError('SOURCE_SCHEMA', 'Missing source data');
  const rows = Array.isArray(body.data) ? body.data : Object.values(body.data);
  if (rows.some(row => !row || !/^\d+$/.test(String(row.id)))) throw new MigrationError('SOURCE_SCHEMA', 'Expected numeric source record IDs');
  return rows;
}

async function readWithRetry(callback) {
  for (let attempt = 0; ; attempt++) {
    try { return await callback(); }
    catch (error) {
      if (!error.retry || attempt >= 2 || error.retryMs > 30000) throw error;
      await sleep(Math.max(error.retryMs || 0, 1000 * 2 ** attempt));
    }
  }
}

async function resolveSourceContact(api, accountId, row) {
  const contactId = normalizeContactId(row.contactId);
  if (row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) throw new MigrationError('INVALID_EMAIL', 'Invalid CSV email value');
  const find = async (field, value) => sourceRows(await readWithRetry(() => api.source({ method: 'GET', url: '/objects', params: {
    objectID: 0, range: 2, listFields: 'id,email', condition: JSON.stringify([condition(field, '=', value)]),
  } })), accountId);
  let matches = contactId ? await find('id', contactId) : [];
  let matchedBy = matches.length ? 'contact_id' : 'email';
  if (!matches.length && row.email) matches = await find('email', row.email);
  if (matches.length !== 1) throw new MigrationError(matches.length ? 'DUPLICATE_SOURCE_CONTACT' : 'SOURCE_CONTACT_NOT_FOUND', `Expected one Ontraport contact; found ${matches.length}`);
  const contact = matches[0];
  if (matchedBy === 'contact_id' && String(contact.id) !== contactId) throw new MigrationError('SOURCE_LOOKUP_MISMATCH', 'Source returned a different contact ID');
  if (row.email && String(contact.email || '').trim().toLowerCase() !== row.email.toLowerCase()) {
    throw new MigrationError('SOURCE_ID_EMAIL_MISMATCH', 'The supplied ID resolves to a different email; no logs were queued');
  }
  return { contact, matchedBy };
}

async function resolveTargetContact(api, run, sourceId) {
  const result = await readWithRetry(() => api.target({ method: 'POST', url: '/crm/v3/objects/contacts/search', data: {
    filterGroups: [{ filters: [{ propertyName: run.contactProperty, operator: 'EQ', value: String(sourceId) }] }],
    properties: [run.contactProperty], limit: 2,
  } }));
  if (Number(result.total) !== 1 || result.results?.length !== 1 || !result.results[0].id) {
    throw new MigrationError(result.total > 1 ? 'DUPLICATE_TARGET_CONTACT' : 'TARGET_CONTACT_NOT_FOUND', `Expected one HubSpot contact matching the Ontraport ID; found ${result.total ?? 'unknown'}`);
  }
  if (normalizeContactId(result.results[0].properties?.[run.contactProperty]) !== String(sourceId)) {
    throw new MigrationError('TARGET_CONTACT_ID_MISMATCH', 'HubSpot returned a different Contact ID property value');
  }
  return String(result.results[0].id);
}

async function* contactLogPages(api, run, sourceId, { pageSize = 50, maxLogs = Infinity } = {}) {
  const base = [condition(run.contactField, '=', sourceId), condition('object_type_id', '=', 0), logTypeCondition()];
  const fetch = async (filters, extra = {}) => sourceRows(await readWithRetry(() => api.source({ method: 'GET', url: '/objects', params: {
    objectID: 4, range: pageSize, condition: JSON.stringify(combine(filters)), ...extra,
  } })), run.sourceAccountId);
  const verify = rows => {
    assertSelectedLogs(rows);
    if (rows.some(row => String(row[run.contactField]) !== String(sourceId) || String(row.object_type_id) !== '0')) {
      throw new MigrationError('LOG_CONTACT_MISMATCH', 'Source returned logs outside the selected contact; no association is allowed');
    }
  };
  const newest = await fetch(base, { range: 1, sort: 'id', sortDir: 'desc' });
  verify(newest);
  if (!newest.length) return;
  const upper = BigInt(newest[0].id);
  let last = 0n, total = 0;
  while (total < maxLogs) {
    const rows = await fetch([...base, condition('id', '>', last), condition('id', '<=', upper)],
      { range: Math.min(pageSize, maxLogs - total), sort: 'id', sortDir: 'asc' });
    verify(rows);
    if (!rows.length) return;
    if (rows.length > Math.min(pageSize, maxLogs - total)) throw new MigrationError('SOURCE_SCHEMA', 'Source ignored the requested range');
    for (const row of rows) {
      const id = BigInt(row.id);
      if (id <= last || id > upper) throw new MigrationError('LOG_ORDER_MISMATCH', 'Source did not respect ordered ID bounds');
      last = id;
    }
    total += rows.length;
    yield { rows, upperId: String(upper), atLimit: total >= maxLogs && last < upper };
    if (last >= upper) return;
  }
}

async function saveSelectedPage(db, run, sourceId, targetId, rows) {
  // Share the existing unique (runId, sourceLogId) ledger with the full importer.
  // Updating a selected contact mapping never changes the full-reader cursor.
  await db.$transaction(async tx => {
    const [current] = await tx.$queryRaw`SELECT * FROM "MigrationRun" WHERE "id" = ${run.id} FOR UPDATE`;
    if (current.paused) throw new MigrationError('PAUSED', 'Migration is paused; resume it before writing');
    if (current.syncMapGeneration) throw new MigrationError('MAP_SYNC_ACTIVE', 'Finish contact mapping sync before a CSV write test');
    const generation = current.activeMapGeneration || randomUUID();
    const existing = await tx.activityJob.findMany({ where: { runId: run.id, sourceLogId: { in: rows.map(row => BigInt(row.id)) } }, select: { sourceContactId: true } });
    if (existing.some(job => job.sourceContactId !== String(sourceId))) throw new MigrationError('JOB_CONTACT_MISMATCH', 'Saved job belongs to a different source contact');
    await tx.contactLink.deleteMany({ where: { runId: run.id, generation,
      OR: [{ sourceContactId: String(sourceId) }, { hubspotContactId: targetId }] } });
    await tx.contactLink.create({ data: { runId: run.id, generation, sourceContactId: String(sourceId), hubspotContactId: targetId } });
    if (!current.activeMapGeneration) await tx.migrationRun.update({ where: { id: run.id }, data: { activeMapGeneration: generation } });
    await tx.activityJob.createMany({ data: rows.map(payload => ({ runId: run.id, sourceLogId: BigInt(payload.id),
      sourceContactId: String(sourceId), activityType: activityTypeFor(run, payload), payload })), skipDuplicates: true });
  });
}

async function selectCsvLogs({ rows, run, api, db, dryRun, limits, logger, shouldStop = () => false, onProgress = () => {} }) {
  const selectedIds = new Set(), seenContacts = new Set();
  const results = [], previews = [];
  for (const row of rows) {
    if (shouldStop() || selectedIds.size >= limits.maxLogs) break;
    const result = { ...row, status: 'PENDING', fetchedLogs: 0, capped: false };
    results.push(result);
    try {
      const resolved = await resolveSourceContact(api, run.sourceAccountId, row);
      const sourceId = String(resolved.contact.id);
      Object.assign(result, { sourceContactId: sourceId, matchedBy: resolved.matchedBy });
      if (seenContacts.has(sourceId)) { result.status = 'DUPLICATE_CSV_CONTACT'; onProgress({ results, previews }); continue; }
      const targetId = await resolveTargetContact(api, run, sourceId);
      result.hubspotContactId = targetId;
      const maxLogs = Math.min(limits.maxLogsPerContact, limits.maxLogs - selectedIds.size);
      for await (const page of contactLogPages(api, run, sourceId, { pageSize: limits.pageSize, maxLogs })) {
        if (shouldStop()) break;
        if (!dryRun) await saveSelectedPage(db, run, sourceId, targetId, page.rows);
        for (const payload of page.rows) {
          selectedIds.add(String(payload.id));
          if (dryRun) {
            try {
              const mapped = buildActivity(run, { id: BigInt(payload.id), sourceLogId: BigInt(payload.id), payload }, targetId);
              previews.push({ sourceLogId: String(payload.id), sourceContactId: sourceId, ...mapped });
            } catch (error) { previews.push({ sourceLogId: String(payload.id), sourceContactId: sourceId,
              activityType: activityTypeFor(run, payload), errorCode: error.code || 'INVALID_LOG', errorMessage: error.message }); }
          }
        }
        result.fetchedLogs += page.rows.length;
        result.capped = page.atLimit;
        onProgress({ results, previews });
      }
      result.status = shouldStop() ? 'INTERRUPTED' : 'SELECTED';
      seenContacts.add(sourceId);
    } catch (error) {
      result.status = 'ERROR'; result.errorCode = error.code || 'LOOKUP_FAILED';
      result.errorMessage = error.name?.startsWith('Prisma') ? 'Database operation failed' : error.message;
      logger.warn('CSV contact could not be fully selected', { csvLine: row.csvLine, code: result.errorCode });
      if (error.pause || ['SOURCE_IDENTITY', 'LOG_CONTACT_MISMATCH', 'JOB_CONTACT_MISMATCH'].includes(error.code)) {
        onProgress({ results, previews }); throw error;
      }
    }
    logger.info('CSV contact inspected', { csvLine: row.csvLine, status: result.status, fetchedLogs: result.fetchedLogs, capped: result.capped });
    onProgress({ results, previews });
  }
  return { results, previews, selectedIds: [...selectedIds].map(BigInt), unprocessedRows: rows.length - results.length };
}

module.exports = { normalizeContactId, readContactsCsv, resolveSourceContact, resolveTargetContact, contactLogPages, saveSelectedPage, selectCsvLogs };
