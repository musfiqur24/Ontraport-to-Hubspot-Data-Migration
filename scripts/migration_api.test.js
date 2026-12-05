'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(responses) {
  let clock = 0;
  const calls = [], permits = [], blocks = [], warnings = [];
  class Clock extends Date { static now() { return clock; } }
  const mod = { exports: {} };
  const code = fs.readFileSync(path.join(__dirname, '../src/migration/api.js'), 'utf8');
  vm.runInNewContext(code, {
    module: mod, Date: Clock, Intl, URL,
    setTimeout(fn, ms) { clock += ms; fn(); },
    require(name) {
      if (name === 'axios') return {};
      if (name === './logFilter') return { selectedLogConditions: () => [] };
      throw new Error(`Unexpected module: ${name}`);
    },
  });
  const api = new mod.exports.Api({}, { apiKey: 'test', appId: 'test', token: 'test' }, {
    warn: (...args) => warnings.push(args),
  }, { transport: { async request(config) {
    calls.push(config);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    assert.ok(next, 'Unexpected extra API request');
    return next;
  } } });
  api.permit = async service => permits.push(service);
  api.block = async (service, ms) => blocks.push({ service, ms });
  return { api, calls, permits, blocks, warnings };
}

test('missing source codes defer reads and share a cooldown without pausing', async () => {
  for (const data of [{}, null, '<html>Unavailable</html>', { code: null }, { code: '' }]) {
    const f = fixture([{ status: 200, data }]);
    await assert.rejects(f.api.source({ url: '/objects' }), err =>
      err.code === 'TEMPORARY' && err.retry === true && !err.pause && err.retryMs === 30000);
    assert.deepEqual(f.blocks, [{ service: 'ontraport', ms: 30000 }]);
    assert.equal(f.warnings.length, 1);
  }
});

test('valid source responses pass and explicit source errors still pause', async () => {
  const good = fixture([{ status: 200, data: { code: '0', data: [] } }]);
  assert.equal((await good.api.source({})).code, '0');
  const bad = fixture([{ status: 200, data: { code: 7 } }]);
  await assert.rejects(bad.api.source({}), err => err.code === 'SOURCE_API_ERROR' && err.pause === true);
});

test('HTTP rate limits defer and authentication errors still pause', async () => {
  for (const status of [429, 401, 403]) {
    const error = Object.assign(new Error('HTTP error'), { response: { status, headers: { 'retry-after': '30' } } });
    const f = fixture([error]);
    await assert.rejects(f.api.source({}), err => status === 429
      ? err.code === 'RATE_LIMIT' && err.retry === true && !err.pause
      : err.code === 'AUTH' && err.pause === true);
    assert.equal(f.blocks.length, status === 429 ? 1 : 0);
  }
});

test('startup retries a rate-limited identity read through shared budgets', async () => {
  const error = Object.assign(new Error('Too many requests'), { response: { status: 429 } });
  const f = fixture([error, { status: 200, data: { code: 0, account_id: 'source', data: [] } },
    { status: 200, data: { portalId: 'target' } }]);
  f.api.sourceAccountId = 'source';
  f.api.portalId = 'target';
  await f.api.identify();
  assert.deepEqual(f.permits, ['ontraport', 'ontraport', 'hubspot']);
  assert.equal(f.blocks.length, 1);
  assert.equal(f.calls.length, 3);
});

test('startup never retries an authentication rejection', async () => {
  const error = Object.assign(new Error('Unauthorized'), { response: { status: 401 } });
  const f = fixture([error]);
  await assert.rejects(f.api.identify(), err => err.code === 'AUTH' && err.pause === true);
  assert.equal(f.calls.length, 1);
});

test('persistent startup failures stop after six attempts', async () => {
  const errors = Array.from({ length: 6 }, () => Object.assign(new Error('Unavailable'), {
    response: { status: 503 },
  }));
  const f = fixture(errors);
  await assert.rejects(f.api.identify(), err => err.code === 'TEMPORARY' && !err.pause);
  assert.equal(f.calls.length, 6);
});

test('uncertain HubSpot writes are never automatically replayed', async () => {
  const error = Object.assign(new Error('Gateway error'), { response: { status: 502 } });
  const f = fixture([error]);
  await assert.rejects(f.api.target({ method: 'POST' }, { write: true }), err =>
    err.code === 'UNCERTAIN_WRITE' && err.uncertain === true && !err.retry);
  assert.equal(f.calls.length, 1);
  assert.equal(f.blocks.length, 0);
});
