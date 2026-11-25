'use strict';

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const logger = require('../src/logger');
const { config, requireApi } = require('../src/migration/config');
const { Api, sleep } = require('../src/migration/api');
const { Store } = require('../src/migration/store');
const { Engine } = require('../src/migration/engine');
const { readContactsCsv, selectCsvLogs } = require('../src/migration/csvPilot');
const { exportTypes } = require('../src/migration/logFilter');

const HELP = `CSV activity test (defaults to a dry run):
npm run test:csv-activities -- --file data/test-contacts.csv [--dry-run | --write]

--max-contacts N           Optional limit on CSV rows (default: unlimited)
--max-logs-per-contact N   Optional limit on logs per contact (default: unlimited)
--max-logs N               Optional total log limit (default: unlimited)
--email-column NAME        Override email header (default email / Email Address)
--id-column NAME           Override Ontraport ID header (default contact_id / Contact ID)
--out PATH                 New JSON report file; existing files are never overwritten

contact_id is an ONTRAPORT ID. The target HubSpot ID is resolved using
HUBSPOT_CONTACT_ID_PROPERTY. --write creates real activities and associations.
Reports contain selected IDs, match errors, caps, and payloads/outcomes.
All CSV contacts and all their logs are processed by default, with API rate limiting.
Re-running skips successful jobs. Optional limits can restrict a smaller test.`;

function parseArgs(argv) {
  const options = {};
  const flags = new Set(['write', 'dry-run', 'help']);
  const values = new Set(['file', 'max-contacts', 'max-logs-per-contact', 'max-logs', 'email-column', 'id-column', 'out']);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument ${argv[i]}`);
    const key = argv[i].slice(2);
    if (Object.hasOwn(options, key)) throw new Error(`Duplicate --${key}`);
    if (flags.has(key)) options[key] = true;
    else if (values.has(key) && argv[i + 1] && !argv[i + 1].startsWith('--')) options[key] = argv[++i];
    else throw new Error(`Unknown option or missing value: --${key}`);
  }
  if (options.help) return { help: true };
  if (!options.file) throw new Error('--file is required. Run npm run test:csv-activities -- --help');
  if (options.write && options['dry-run']) throw new Error('Choose --write or --dry-run');
  const limit = key => {
    if (options[key] === undefined) return Infinity;
    const value = Number(options[key]);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${key} must be a positive safe integer`);
    return value;
  };
  return { file: path.resolve(options.file), dryRun: !options.write, out: options.out ? path.resolve(options.out) : null,
    emailColumn: options['email-column'], idColumn: options['id-column'],
    maxContacts: limit('max-contacts'), maxLogsPerContact: limit('max-logs-per-contact'), maxLogs: limit('max-logs') };
}

const serialize = data => JSON.stringify(data, (_, value) => typeof value === 'bigint' ? String(value) : value === Infinity ? 'unlimited' : value, 2);

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) { console.log(HELP); return; }
  const rows = await readContactsCsv(options.file, options);
  const o = config(); requireApi(o);
  const out = options.out || path.resolve(`reports/csv-test-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const report = { startedAt: new Date().toISOString(), dryRun: options.dryRun, csvFile: options.file,
    includedLogTypes: exportTypes,
    runName: o.name, limits: { maxContacts: options.maxContacts, maxLogsPerContact: options.maxLogsPerContact, maxLogs: options.maxLogs },
    selectedRows: rows.length, contacts: [], previews: [], activities: [], interrupted: false };
  fs.writeFileSync(out, serialize(report), { flag: 'wx', mode: 0o600 });
  const saveReport = () => {
    const tmp = `${out}.tmp`;
    fs.writeFileSync(tmp, serialize(report), { mode: 0o600 });
    fs.renameSync(tmp, out);
  };
  const db = new PrismaClient({ errorFormat: 'minimal' });
  const store = new Store(db, o);
  let stopping = false, heartbeatError, workerId, timer, heartbeatRunning = false;
  const stop = () => { stopping = true; logger.warn('CSV test stopping after current request'); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  const shouldStop = () => stopping || Boolean(heartbeatError);
  const api = new Api(db, o, logger, { shouldStop });
  const engine = new Engine(store, api, logger, shouldStop);
  let selection;
  try {
    await db.$connect();
    // Identity checks deliberately avoid an expensive global log sort.
    const source = await api.identify({ snapshot: false });
    let run = await db.migrationRun.findUnique({ where: { name: o.name } });
    const existingPair = await db.migrationRun.findUnique({ where: { sourceAccountId_portalId: { sourceAccountId: api.sourceAccountId, portalId: api.portalId } } });
    if (!run && existingPair) throw new Error(`Use MIGRATION_NAME=${existingPair.name} to share the existing duplicate-prevention ledger`);
    if (run) run = await store.init(source, api.portalId); // Validate saved identity without changing its cursor.
    else if (!options.dryRun) run = await store.init(source, api.portalId, { ingestionScope: 'csv' });
    else run = { sourceAccountId: api.sourceAccountId, portalId: api.portalId, contactProperty: o.property,
      contactField: o.contactField, dateField: o.dateField, activityMode: o.activityMode, activityApiVersion: o.activityApiVersion };
    report.runId = run.id || null;
    if (!options.dryRun && run.paused) throw new Error('Migration is paused; inspect its reason and resume before a write test');
    if (!options.dryRun) {
      workerId = await store.worker(run.id, 'csv-pilot');
      timer = setInterval(async () => {
        if (heartbeatRunning) return;
        heartbeatRunning = true;
        try { await store.heartbeat(run.id, workerId); }
        catch (error) { heartbeatError = error; }
        finally { heartbeatRunning = false; }
      }, 20000);
    }
    logger.info('CSV contact activity test started', { dryRun: options.dryRun, rows: rows.length,
      logTypes: exportTypes.join(','),
      maxLogs: Number.isFinite(options.maxLogs) ? options.maxLogs : 'unlimited', report: out });
    selection = await selectCsvLogs({ rows, run, api, db, dryRun: options.dryRun, logger, shouldStop,
      limits: { maxLogs: options.maxLogs, maxLogsPerContact: options.maxLogsPerContact, pageSize: o.pageSize },
      onProgress: ({ results, previews }) => { report.contacts = results; report.previews = previews; saveReport(); } });
    report.unprocessedRows = selection.unprocessedRows;
    report.selectedLogs = selection.selectedIds.length;
    if (!options.dryRun && selection.selectedIds.length) {
      await store.recover(run.id, selection.selectedIds);
      while (!shouldStop()) {
        const processed = await engine.process(run.id, workerId, { sourceLogIds: selection.selectedIds });
        if (!processed) break;
        saveReport();
      }
      report.activities = await db.activityJob.findMany({ where: { runId: run.id, sourceLogId: { in: selection.selectedIds } },
        orderBy: { sourceLogId: 'asc' }, select: { sourceLogId: true, sourceContactId: true, hubspotContactId: true, activityType: true,
          status: true, hubspotActivityId: true, errorCode: true, errorMessage: true, attempts: true, nextAttemptAt: true } });
    }
    if (heartbeatError) throw heartbeatError;
    report.interrupted = stopping;
    report.completedAt = new Date().toISOString();
    report.counts = {};
    for (const activity of report.activities) report.counts[activity.status] = (report.counts[activity.status] || 0) + 1;
    report.contactErrors = report.contacts.filter(contact => contact.status === 'ERROR').length;
    report.payloadErrors = report.previews.filter(preview => preview.errorCode).length;
    saveReport();
    logger.info('CSV activity test finished', { dryRun: options.dryRun, selectedLogs: report.selectedLogs, contactErrors: report.contactErrors,
      payloadErrors: report.payloadErrors, counts: report.counts, unprocessedRows: report.unprocessedRows, report: out });
    console.log(serialize({ dryRun: options.dryRun, selectedLogs: report.selectedLogs, contactErrors: report.contactErrors,
      payloadErrors: report.payloadErrors, counts: report.counts, report: out }));
    if (report.contactErrors || report.payloadErrors || stopping || Object.keys(report.counts).some(status => status !== 'SUCCEEDED')) process.exitCode = 2;
  } catch (error) {
    report.error = { code: error.code || 'CSV_TEST_FAILED', message: error.name?.startsWith('Prisma') ? 'Database operation failed; check connection and migrations' : error.message };
    report.interrupted = stopping; saveReport();
    throw error;
  } finally {
    if (timer) clearInterval(timer);
    while (heartbeatRunning) await sleep(10);
    if (workerId) await db.migrationWorker.updateMany({ where: { id: workerId }, data: { stoppedAt: new Date() } }).catch(() => {});
    await db.$disconnect();
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}

if (require.main === module) main().catch(error => {
  logger.error('CSV activity test failed', { code: error.code || 'CSV_TEST_FAILED',
    message: error.name?.startsWith('Prisma') ? 'Database operation failed; check DATABASE_URL and applied migrations' : error.message });
  process.exitCode = 1;
});

module.exports = { main, parseArgs };
