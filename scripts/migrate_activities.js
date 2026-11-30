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
sync-source-contacts [--once] Queue Ontraport contacts for contact-based processing
start [--once]             Process one contact at a time continuously
contact-worker [--once]    Run one contact worker (safe to run concurrently)
dry-run                    Validate one queued batch without changing jobs or HubSpot
status                     Print progress, API budgets and worker heartbeats
job --log-id ID            Inspect a source log, its error and attempt history
errors [--status STATUS] [--after ID] [--limit N]
export-errors [--status STATUS] [--out reports/errors.jsonl]
retry --log-id ID --reason TEXT
retry-contact --contact-id ID --reason TEXT
retry --error-code CODE --reason TEXT
reconcile --log-id ID       Check uncertain write against the saved activity type
mark-associated-contacts    Backfill the contact flag for all successful jobs
refresh-log --log-id ID --reason TEXT  Refresh a FAILED job's source payload
enrich-log --log-id ID --file PATH --reason TEXT  Add verified channel/timing fields to a FAILED job
resolve-absent --log-id ID --confirmed-absent --reason TEXT
cleanup-succeeded-payloads [--batch-size N]
                           Remove stored source payloads from successful jobs
pause                      Stop new fetches/claims/writes after in-flight requests
resume                     Resume after correcting the cause of a pause

start/contact-worker create real activities. init/sync-contacts/sync-source-contacts only read CRM APIs.
All commands use MIGRATION_NAME in .env.`;

function args(argv) {
  const [command = 'help', ...rest] = argv;
  const options = {};
  const flags = new Set(['once', 'confirmed-absent']);
  const values = new Set(['log-id', 'contact-id', 'error-code', 'reason', 'status', 'after', 'limit', 'out', 'file', 'batch-size']);
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) throw new Error(`Unexpected argument ${rest[i]}`);
    const name = rest[i].slice(2);
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate --${name}`);
    if (flags.has(name)) options[name] = true;
    else if (values.has(name) && rest[i + 1] && !rest[i + 1].startsWith('--')) options[name] = rest[++i];
    else throw new Error(`Invalid option --${name}`);
  }
  if (options['log-id'] && !/^\d+$/.test(options['log-id'])) throw new Error('Invalid --log-id');
  if (options['contact-id'] && !/^\d+$/.test(options['contact-id'])) throw new Error('Invalid --contact-id');
  return { command, options };
}

const json = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item, 2);
const print = value => process.stdout.write(`${json(value)}\n`);

const dashboard = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Activity migration progress</title><style>body{font:15px system-ui;margin:2rem;max-width:900px;color:#182230}h1{margin-bottom:.25rem}.muted{color:#667085}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}.card{border:1px solid #d0d5dd;border-radius:10px;padding:14px}.value{font-size:1.6rem;font-weight:700}button,input{font:inherit;padding:8px 12px;margin-right:8px}button{cursor:pointer}pre{background:#f2f4f7;padding:14px;border-radius:8px;overflow:auto}.paused{color:#b42318}.running{color:#067647}</style></head>
<body><h1>Activity migration</h1><div class="muted">Refreshes every 5 seconds</div><div id="state">Loading…</div><div class="grid" id="cards"></div>
<p><input id="token" type="password" placeholder="Control token"><button onclick="control('pause')">Pause</button><button onclick="control('resume')">Resume</button></p><div id="message"></div><pre id="details"></pre>
<script>const fmt=n=>Number(n||0).toLocaleString();async function load(){try{const r=await fetch('/progress');const d=await r.json();state.innerHTML='<h2 class="'+(d.paused?'paused':'running')+'">'+(d.paused?'Paused':'Running')+'</h2>';const c=d.counts||{},cc=d.contactCounts||{};cards.innerHTML=[['Contacts queued',fmt(cc.QUEUED)],['Contacts processing',fmt(cc.PROCESSING)],['Contacts completed',fmt(cc.COMPLETED)],['Contacts failed',fmt(cc.FAILED)],['Activities succeeded',fmt(c.SUCCEEDED)],['Activities failed',fmt(c.FAILED)],['Activities uncertain',fmt(c.UNCERTAIN)]].map(x=>'<div class="card"><div class="muted">'+x[0]+'</div><div class="value">'+x[1]+'</div></div>').join('');details.textContent=JSON.stringify(d,null,2)}catch(e){message.textContent=e.message}}async function control(action){const token=document.getElementById('token').value;const r=await fetch('/control/'+action,{method:'POST',headers:{Authorization:'Bearer '+token}});const d=await r.json();message.textContent=d.message||d.error||'';load()}load();setInterval(load,5000)</script></body></html>`;

async function summary(db, run) {
  const counts = await db.activityJob.groupBy({ by: ['status'], where: { runId: run.id }, _count: { _all: true } });
  const contactCounts = await db.contactMigration.groupBy({ by: ['status'], where: { runId: run.id }, _count: { _all: true } });
  const errors = await db.activityJob.groupBy({ by: ['errorCode'], where: { runId: run.id, status: { in: ['FAILED', 'UNCERTAIN'] } },
    _count: { _all: true }, orderBy: { _count: { errorCode: 'desc' } }, take: 20 });
  const workers = await db.migrationWorker.findMany({ where: { runId: run.id }, orderBy: { heartbeatAt: 'desc' }, take: 20 });
  const budgets = await db.apiBudget.findMany({ where: { key: { in: [`ontraport:${run.sourceAccountId}`, `hubspot:${run.portalId}`] } } });
  const unfinishedContacts = contactCounts.filter(row => ['QUEUED', 'PROCESSING', 'RETRY_WAIT'].includes(row.status))
    .reduce((sum, row) => sum + row._count._all, 0);
  return { run, counts: Object.fromEntries(counts.map(row => [row.status, row._count._all])),
    contactCounts: Object.fromEntries(contactCounts.map(row => [row.status, row._count._all])), topErrors: errors, workers, budgets,
    contactSnapshotDrained: run.sourceContactsDone && unfinishedContacts === 0,
    fullySuccessful: run.sourceContactsDone && unfinishedContacts === 0
      && contactCounts.every(row => row.status === 'COMPLETED') };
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
  const allowed = new Set(['init', 'sync-contacts', 'sync-source-contacts', 'start', 'contact-worker', 'dry-run', 'status', 'job', 'errors', 'export-errors',
    'retry', 'retry-contact', 'reconcile', 'mark-associated-contacts', 'refresh-log', 'enrich-log', 'resolve-absent',
    'cleanup-succeeded-payloads', 'pause', 'resume']);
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
    if (['sync-contacts', 'sync-source-contacts', 'start', 'contact-worker', 'dry-run', 'reconcile', 'mark-associated-contacts', 'refresh-log'].includes(command)) {
      requireApi(o); run = await engine.verify();
    }
    if (command === 'status') { print(await summary(db, run)); return; }
    if (command === 'cleanup-succeeded-payloads') {
      const batchSize = Number(options['batch-size'] || 2000);
      if (!Number.isInteger(batchSize) || batchSize < 100 || batchSize > 10000) {
        throw new Error('--batch-size must be an integer from 100 to 10000');
      }
      let cleaned = 0;
      for (;;) {
        if (stopping) {
          print({ cleaned, stopped: true, message: 'Cleanup stopped safely between batches; rerun the command to resume' });
          return;
        }
        const count = await store.cleanupSucceededPayloads(batchSize);
        cleaned += count;
        if (count === 0) break;
        if (cleaned % (batchSize * 10) === 0 || count < batchSize) print({ cleaned });
      }
      print({ cleaned, payload: {}, next: 'Run VACUUM (FULL, ANALYZE) on ActivityJob while workers are stopped' });
      return;
    }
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
      const requeued = await store.requeue(run.id, { logId: options['log-id'], errorCode: options['error-code'],
        reason: options.reason, absent: command === 'resolve-absent' });
      const contactsRequeued = await db.$executeRaw`UPDATE "ContactMigration" c
        SET "status" = 'QUEUED', "nextAttemptAt" = TIMESTAMPTZ '1970-01-01 00:00:00+00', "errorCode" = NULL,
          "errorMessage" = NULL, "completedAt" = NULL, "updatedAt" = clock_timestamp()
        WHERE c."runId" = ${run.id} AND c."status" IN ('FAILED', 'RETRY_WAIT')
          AND EXISTS (SELECT 1 FROM "ActivityJob" j WHERE j."runId" = c."runId"
            AND j."sourceContactId" = c."sourceContactId" AND j."status" = 'QUEUED')`;
      print({ requeued, contactsRequeued }); return;
    }
    if (command === 'retry-contact') {
      if (!options['contact-id'] || !options.reason) throw new Error('--contact-id and --reason are required');
      const changed = await db.contactMigration.updateMany({ where: { runId: run.id,
        sourceContactId: options['contact-id'], status: { in: ['FAILED', 'RETRY_WAIT'] } }, data: {
        // Operator-selected retries take priority over the existing backlog.
        status: 'QUEUED', nextAttemptAt: new Date(0), errorCode: null,
        errorMessage: `Operator retry: ${options.reason}`.slice(0, 4000), completedAt: null,
      } });
      print({ requeued: changed.count, sourceContactId: options['contact-id'] }); return;
    }
    if (command === 'reconcile') {
      if (!options['log-id']) throw new Error('--log-id is required');
      print(await engine.reconcile(run.id, options['log-id'])); return;
    }
    if (command === 'mark-associated-contacts') {
      let after = 0n;
      let marked = 0;
      for (;;) {
        const rows = await db.$queryRaw`SELECT min("id") AS "id", "hubspotContactId"
          FROM "ActivityJob" WHERE "runId" = ${run.id} AND "status" = 'SUCCEEDED'
            AND "hubspotContactId" IS NOT NULL
          GROUP BY "hubspotContactId" HAVING min("id") > ${after}
          ORDER BY min("id") LIMIT 100`;
        if (!rows.length) break;
        marked += await engine.markAssociatedContacts(rows.map(row => row.hubspotContactId));
        after = rows.at(-1).id;
      }
      print({ marked, property: o.associatedProperty }); return;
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
    const role = command === 'start' ? 'combined' : command;
    if (command === 'dry-run') { await engine.process(run.id, 'dry-run', { dryRun: true }); return; }
    const owner = await store.worker(run.id, role);
    workerId = owner;
    if (command === 'sync-contacts') {
      try { await engine.syncContacts(run.id, owner, { once: Boolean(options.once) }); }
      finally { await db.migrationWorker.update({ where: { id: owner }, data: { stoppedAt: new Date() } }); }
      return;
    }
    if (command === 'sync-source-contacts') {
      try { await engine.syncSourceContacts(run.id, owner, { once: Boolean(options.once) }); }
      finally { await db.migrationWorker.update({ where: { id: owner }, data: { stoppedAt: new Date() } }); }
      return;
    }
    if (command === 'start') {
      health = http.createServer(async (request, response) => {
        try {
          const url = new URL(request.url, 'http://localhost');
          const [worker, current] = await Promise.all([db.migrationWorker.findUnique({ where: { id: owner } }), store.run()]);
          const live = worker && !worker.stoppedAt && Date.now() - worker.heartbeatAt.getTime() < 90000;
          if (request.method === 'GET' && url.pathname === '/') {
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(dashboard); return;
          }
          if (request.method === 'GET' && url.pathname === '/health') {
            response.writeHead(live ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            response.end(json({ live, paused: current.paused, sourceContactsDone: current.sourceContactsDone,
              lastSuccessAt: current.lastSuccessAt, heartbeatAt: worker?.heartbeatAt })); return;
          }
          if (request.method === 'GET' && url.pathname === '/progress') {
            const [counts, contactCounts] = await Promise.all([
              db.activityJob.groupBy({ by: ['status'], where: { runId: current.id }, _count: { _all: true } }),
              db.contactMigration.groupBy({ by: ['status'], where: { runId: current.id }, _count: { _all: true } }),
            ]);
            const countMap = Object.fromEntries(counts.map(row => [row.status, row._count._all]));
            const contactCountMap = Object.fromEntries(contactCounts.map(row => [row.status, row._count._all]));
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            response.end(json({ live, paused: current.paused, haltReason: current.haltReason, ingestionScope: current.ingestionScope,
              upperLogId: current.upperId, counts: countMap, contactCounts: contactCountMap, sourceContactsDone: current.sourceContactsDone,
              lastSuccessAt: current.lastSuccessAt, heartbeatAt: worker?.heartbeatAt })); return;
          }
          const action = request.method === 'POST' && url.pathname.match(/^\/control\/(pause|resume)$/)?.[1];
          if (action) {
            if (!o.controlToken) { response.writeHead(503, { 'Content-Type': 'application/json' }); response.end(json({ error: 'Control is disabled; set MIGRATION_CONTROL_TOKEN' })); return; }
            if (request.headers.authorization !== `Bearer ${o.controlToken}`) { response.writeHead(401, { 'Content-Type': 'application/json' }); response.end(json({ error: 'Invalid control token' })); return; }
            await db.migrationRun.update({ where: { id: current.id }, data: { paused: action === 'pause', haltReason: action === 'pause' ? 'Operator paused migration from dashboard' : null } });
            response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(json({ message: `Migration ${action === 'pause' ? 'paused' : 'resumed'}` })); return;
          }
          response.writeHead(404, { 'Content-Type': 'application/json' }); response.end(json({ error: 'Not found' }));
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
