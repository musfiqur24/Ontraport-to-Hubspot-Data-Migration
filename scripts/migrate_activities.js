'use strict';

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { PrismaClient } = require('@prisma/client');
const logger = require('../src/logger');
const { config, requireApi } = require('../src/migration/config');
const { Api } = require('../src/migration/api');
const { Store } = require('../src/migration/store');
const { Engine } = require('../src/migration/engine');

const HELP = `Usage: npm run migration -- <command> [options]

init                       Bind accounts and save the source snapshot (no activities created)
sync-contacts [--once]      Build/resume durable contact mapping
start [--once]             Fetch logs and create HubSpot activities continuously
reader [--once]            Fetch only; use with a separate worker process
worker [--once]            Create activities from queued jobs
dry-run                    Validate one queued batch without changing jobs or HubSpot
status                     Print progress, API budgets and worker heartbeats
job --log-id ID            Inspect a source log, its error and attempt history
errors [--status STATUS] [--after ID] [--limit N]
export-errors [--status STATUS] [--out reports/errors.jsonl]
retry --log-id ID --reason TEXT
retry --error-code CODE --reason TEXT
reconcile --log-id ID       Check uncertain write against the saved activity type
refresh-log --log-id ID --reason TEXT  Refresh a FAILED job's source payload
enrich-log --log-id ID --file PATH --reason TEXT  Add verified channel/timing fields to a FAILED job
resolve-absent --log-id ID --confirmed-absent --reason TEXT
pause                      Stop new fetches/claims/writes after in-flight requests
resume                     Resume after correcting the cause of a pause
extend                     Include newer source logs, preserving prior successes
adopt-checkpoint --file PATH Import a legacy file cursor into an empty run

start/worker create real activities. init/sync-contacts/reader only read CRM APIs.
All commands use MIGRATION_NAME in .env. Never run the legacy importer concurrently.`;

function args(argv) {
  const [command = 'help', ...rest] = argv;
  const options = {};
  const flags = new Set(['once', 'confirmed-absent']);
  const values = new Set(['log-id', 'error-code', 'reason', 'status', 'after', 'limit', 'out', 'file']);
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) throw new Error(`Unexpected argument ${rest[i]}`);
    const name = rest[i].slice(2);
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate --${name}`);
    if (flags.has(name)) options[name] = true;
    else if (values.has(name) && rest[i + 1] && !rest[i + 1].startsWith('--')) options[name] = rest[++i];
    else throw new Error(`Invalid option --${name}`);
  }
  if (options['log-id'] && !/^\d+$/.test(options['log-id'])) throw new Error('Invalid --log-id');
  return { command, options };
}

const json = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item, 2);
const print = value => process.stdout.write(`${json(value)}\n`);

async function summary(db, run) {
  const counts = await db.activityJob.groupBy({ by: ['status'], where: { runId: run.id }, _count: { _all: true } });
  const errors = await db.activityJob.groupBy({ by: ['errorCode'], where: { runId: run.id, status: { in: ['FAILED', 'UNCERTAIN'] } },
    _count: { _all: true }, orderBy: { _count: { errorCode: 'desc' } }, take: 20 });
  const workers = await db.migrationWorker.findMany({ where: { runId: run.id }, orderBy: { heartbeatAt: 'desc' }, take: 20 });
  const budgets = await db.apiBudget.findMany({ where: { key: { in: [`ontraport:${run.sourceAccountId}`, `hubspot:${run.portalId}`] } } });
  const unfinished = counts.filter(row => ['QUEUED', 'PROCESSING', 'WRITING', 'RETRY_WAIT'].includes(row.status)).reduce((sum, row) => sum + row._count._all, 0);
  return { run, counts: Object.fromEntries(counts.map(row => [row.status, row._count._all])), topErrors: errors, workers, budgets,
    snapshotDrained: run.readerDone && unfinished === 0,
    fullySuccessful: run.readerDone && counts.every(row => row.status === 'SUCCEEDED') };
}

async function exportErrors(db, runId, options) {
  const out = path.resolve(options.out || `reports/errors-${Date.now()}.jsonl`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const stream = fs.createWriteStream(out, { flags: 'wx', mode: 0o600 });
  let failure;
  stream.on('error', err => { failure = err; });
  let after = 0n, count = 0;
  try {
    for (;;) {
      const rows = await db.activityJob.findMany({ where: { runId, status: options.status || { in: ['FAILED', 'UNCERTAIN'] }, id: { gt: after } },
        orderBy: { id: 'asc' }, take: 500, select: errorSelection });
      if (!rows.length) break;
      for (const row of rows) {
        if (failure) throw failure;
        if (!stream.write(JSON.stringify(row, (_, value) => typeof value === 'bigint' ? String(value) : value) + '\n')) await once(stream, 'drain');
        count++;
      }
      after = rows.at(-1).id;
    }
    stream.end(); await once(stream, 'finish');
    if (failure) throw failure;
  } finally { stream.destroy(); }
  print({ out, count });
}

const errorSelection = { id: true, sourceLogId: true, sourceContactId: true, hubspotContactId: true,
  activityType: true, status: true, attempts: true, errorCode: true, errorMessage: true, httpStatus: true, correlationId: true, updatedAt: true };

async function main(argv = process.argv.slice(2)) {
  const { command, options } = args(argv);
  if (command === 'help' || command === '--help') { process.stdout.write(HELP + '\n'); return; }
  const allowed = new Set(['init', 'sync-contacts', 'start', 'reader', 'worker', 'dry-run', 'status', 'job', 'errors', 'export-errors',
    'retry', 'reconcile', 'refresh-log', 'enrich-log', 'resolve-absent', 'pause', 'resume', 'extend', 'adopt-checkpoint']);
  if (!allowed.has(command)) throw new Error(`Unknown command ${command}. Run npm run migration -- help`);
  const o = config();
  const db = new PrismaClient({ errorFormat: 'minimal' });
  const store = new Store(db, o);
  let stopping = false;
  const stop = () => { stopping = true; logger.warn('Graceful migration shutdown requested'); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  const api = new Api(db, o, logger, { shouldStop: () => stopping });
  const engine = new Engine(store, api, logger, () => stopping);
  let health;
  let workerId;
  try {
    await db.$connect();
    if (command === 'init') {
      requireApi(o);
      const source = await api.identify();
      print(await store.init(source, api.portalId)); return;
    }
    let run = await store.run();
    if (['sync-contacts', 'start', 'reader', 'worker', 'dry-run', 'reconcile', 'refresh-log', 'extend'].includes(command)) {
      requireApi(o); run = await engine.verify();
    }
    if (command === 'status') { print(await summary(db, run)); return; }
    if (command === 'pause' || command === 'resume') {
      print(await db.migrationRun.update({ where: { id: run.id }, data: { paused: command === 'pause',
        haltReason: command === 'pause' ? 'Operator paused migration' : null } })); return;
    }
    if (command === 'job') {
      if (!options['log-id']) throw new Error('--log-id is required');
      print(await db.activityJob.findUnique({ where: { runId_sourceLogId: { runId: run.id, sourceLogId: BigInt(options['log-id']) } },
        include: { history: { orderBy: { id: 'desc' }, take: 100 } } })); return;
    }
    if (['errors', 'export-errors'].includes(command)) {
      if (options.status && !['FAILED', 'UNCERTAIN', 'RETRY_WAIT'].includes(options.status)) throw new Error('Invalid --status');
      if (command === 'export-errors') { await exportErrors(db, run.id, options); return; }
      const limit = Number(options.limit || 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('--limit must be 1..1000');
      if (options.after && !/^\d+$/.test(options.after)) throw new Error('Invalid --after job ID');
      print(await db.activityJob.findMany({ where: { runId: run.id, status: options.status || { in: ['FAILED', 'UNCERTAIN'] },
        id: { gt: BigInt(options.after || 0) } }, orderBy: { id: 'asc' }, take: limit, select: errorSelection })); return;
    }
    if (command === 'retry' || command === 'resolve-absent') {
      if (command === 'resolve-absent' && !options['confirmed-absent']) throw new Error('--confirmed-absent is required after verifying HubSpot');
      print({ requeued: await store.requeue(run.id, { logId: options['log-id'], errorCode: options['error-code'],
        reason: options.reason, absent: command === 'resolve-absent' }) }); return;
    }
    if (command === 'reconcile') {
      if (!options['log-id']) throw new Error('--log-id is required');
      print(await engine.reconcile(run.id, options['log-id'])); return;
    }
    if (command === 'enrich-log') {
      if (!options['log-id'] || !options.file || !options.reason) throw new Error('--log-id, --file and --reason are required');
      const fields = JSON.parse(fs.readFileSync(options.file, 'utf8'));
      print(await require('../src/migration/review').enrichJob(db, run, options['log-id'], fields, options.reason)); return;
    }
    if (command === 'refresh-log') {
      if (!options['log-id'] || !options.reason) throw new Error('--log-id and --reason are required');
      const logId = BigInt(options['log-id']);
      const body = await api.source({ method: 'GET', url: '/objects', params: { objectID: 4, range: 1,
        condition: JSON.stringify([{ field: { field: 'id' }, op: '=', value: { value: String(logId) } }]) } });
      const rows = require('../src/migration/source').records(body);
      if (String(body.account_id) !== run.sourceAccountId || rows.length !== 1 || BigInt(rows[0].id) !== logId) throw new Error('Source log not found or identity mismatch');
      await db.$transaction(async tx => {
        const [job] = await tx.$queryRaw`SELECT * FROM "ActivityJob" WHERE "runId" = ${run.id} AND "sourceLogId" = ${logId} FOR UPDATE`;
        if (!job || job.status !== 'FAILED') throw new Error('Only a FAILED job payload may be refreshed');
        await tx.activityJob.update({ where: { id: job.id }, data: { payload: rows[0],
          sourceContactId: String(rows[0][run.contactField] ?? '').trim() || null } });
        await tx.jobAttempt.create({ data: { jobId: job.id, attempt: job.attempts, outcome: 'PAYLOAD_REFRESHED',
          errorMessage: options.reason.slice(0, 4000), finishedAt: new Date() } });
      });
      print({ refreshed: options['log-id'], status: 'FAILED', action: 'Inspect the payload and retry this job when ready' }); return;
    }
    if (command === 'extend') {
      if (!run.readerDone) throw new Error('Wait until the current source snapshot has been fetched');
      const newest = await api.source({ method: 'GET', url: '/objects', params: { objectID: 4, range: 1, sort: 'id', sortDir: 'desc',
        condition: JSON.stringify(require('../src/migration/logFilter').selectedLogConditions()) } });
      const rows = require('../src/migration/source').records(newest);
      const upper = rows.length ? BigInt(rows[0].id) : run.upperId;
      print(await db.migrationRun.update({ where: { id: run.id }, data: { upperId: upper > run.upperId ? upper : run.upperId, readerDone: false, ingestionScope: 'all' } })); return;
    }
    if (command === 'adopt-checkpoint') {
      if (!options.file) throw new Error('--file is required');
      const old = JSON.parse(fs.readFileSync(options.file, 'utf8'));
      if (old.pending) throw new Error('Resolve the legacy pending write before adoption');
      if (run.activityMode !== 'notes') throw new Error('Legacy checkpoint adoption requires MIGRATION_ACTIVITY_MODE=notes to preserve the original activity type');
      if (old.identity?.appId !== run.sourceAppId || String(old.identity?.portalId) !== run.portalId
        || old.identity?.property !== run.contactProperty || old.identity?.contactField !== run.contactField || old.identity?.dateField !== run.dateField) {
        throw new Error('Legacy checkpoint identity does not match this run');
      }
      if (!/^\d+$/.test(String(old.lastId)) || !/^\d+$/.test(String(old.upperId)) || BigInt(old.lastId) > BigInt(old.upperId)) throw new Error('Invalid checkpoint IDs');
      await db.$transaction(async tx => {
        const [locked] = await tx.$queryRaw`SELECT * FROM "MigrationRun" WHERE "id" = ${run.id} FOR UPDATE`;
        if (locked.lastFetchedId !== 0n || locked.readerOwner || await tx.activityJob.count({ where: { runId: run.id } })) throw new Error('Adoption requires an empty, stopped reader');
        await tx.migrationRun.update({ where: { id: run.id }, data: { lastFetchedId: BigInt(old.lastId), upperId: BigInt(old.upperId), legacyImported: old.imported || 0 } });
      });
      print({ adopted: true, lastId: old.lastId }); return;
    }
    const role = command === 'start' ? 'combined' : command;
    if (command === 'dry-run') { await engine.process(run.id, 'dry-run', { dryRun: true }); return; }
    const owner = await store.worker(run.id, role);
    workerId = owner;
    if (command === 'sync-contacts') {
      try { await engine.syncContacts(run.id, owner, { once: Boolean(options.once) }); }
      finally { await db.migrationWorker.update({ where: { id: owner }, data: { stoppedAt: new Date() } }); }
      return;
    }
    // Cloud Run requires its assigned PORT on all interfaces; local runs stay private.
    if (command === 'start') {
      health = http.createServer(async (request, response) => {
        if (request.url !== '/health') { response.writeHead(404); response.end(); return; }
        try {
          const [worker, current] = await Promise.all([db.migrationWorker.findUnique({ where: { id: owner } }), store.run()]);
          const live = worker && !worker.stoppedAt && Date.now() - worker.heartbeatAt.getTime() < 90000;
          response.writeHead(live ? 200 : 503, { 'Content-Type': 'application/json' });
          response.end(json({ live, paused: current.paused, readerDone: current.readerDone, lastFetchedId: current.lastFetchedId,
            lastSuccessAt: current.lastSuccessAt, heartbeatAt: worker?.heartbeatAt }));
        } catch { response.writeHead(503); response.end('{"live":false}'); }
      });
      await new Promise((resolve, reject) => { health.once('error', reject); health.listen(o.listenPort, o.healthHost, resolve); });
    }
    await engine.loop(role, owner, { once: Boolean(options.once) });
  } finally {
    if (workerId) await db.migrationWorker.updateMany({ where: { id: workerId, stoppedAt: null },
      data: { stoppedAt: new Date() } }).catch(() => {});
    if (health) await new Promise(resolve => health.close(resolve));
    await db.$disconnect();
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}

if (require.main === module) main().catch(err => {
  // Prisma/Axios errors can contain connection details; do not dump their objects.
  const safeMessage = err.name?.startsWith('Prisma') ? 'Database operation failed. Check DATABASE_URL, server availability and applied migrations.' : err.message;
  logger.error('Migration command failed', { code: err.code || 'COMMAND_FAILED', message: safeMessage, httpStatus: err.httpStatus });
  process.exitCode = 1;
});

module.exports = { main, args, summary };
