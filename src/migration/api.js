'use strict';

const axios = require('axios');
const { selectedLogConditions } = require('./logFilter');

class MigrationError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function dayKey(date, timezone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Find the next local calendar day boundary, including DST/offset changes.
function nextDay(now, timezone) {
  const today = dayKey(now, timezone);
  let low = now.getTime();
  let high = low + 27 * 3600000;
  while (high - low > 1000) {
    const mid = Math.floor((low + high) / 2);
    if (dayKey(new Date(mid), timezone) === today) low = mid;
    else high = mid;
  }
  return new Date(high + 1000);
}

function retryDelay(headers = {}, attempt = 1) {
  const raw = headers['retry-after'];
  const parsed = raw === undefined ? 0 : Number.isFinite(Number(raw))
    ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Math.max(1000, parsed || 0, Number(headers['x-rate-limit-reset']) * 1000 || 0,
    Math.min(300000, 1000 * 2 ** Math.min(attempt, 12)) + Math.floor(Math.random() * 500));
}

function errorFromResponse(err, service, write) {
  const status = err.response?.status;
  const body = err.response?.data || {};
  const extra = { httpStatus: status, correlationId: body.correlationId || null,
    retryMs: retryDelay(err.response?.headers), service };
  // Preserve selected API diagnostics in the DB, never Axios configs or tokens.
  const message = typeof body.message === 'string' ? body.message.slice(0, 4000) : `${service} HTTP ${status || 'network error'}`;
  if (status === 401 || status === 403) return new MigrationError('AUTH', message, { ...extra, pause: true });
  if (status === 429) return new MigrationError('RATE_LIMIT', message, { ...extra, retry: true, daily: body.policyName === 'DAILY' });
  if ([423, 477].includes(status)) return new MigrationError('TEMPORARY', message, { ...extra, retry: true });
  if (write && (!status || status >= 500 || status === 408 || status === 207)) {
    return new MigrationError('UNCERTAIN_WRITE', message, { ...extra, uncertain: true });
  }
  if (!status || status >= 500 || status === 408) return new MigrationError('TEMPORARY', message, { ...extra, retry: true });
  return new MigrationError(body.category || 'API_REJECTED', message, extra);
}

class Api {
  constructor(db, o, logger, { transport, shouldStop = () => false } = {}) {
    this.db = db; this.o = o; this.logger = logger; this.shouldStop = shouldStop;
    this.transport = transport || axios.create({ timeout: o.apiTimeoutMs });
    this.sourceAccountId = null; this.portalId = null;
  }

  key(service) {
    const identity = service === 'ontraport' ? this.sourceAccountId : this.portalId;
    if (!identity) throw new MigrationError('NOT_BOUND', 'API account identity is not bound');
    return `${service}:${identity}`;
  }

  async permit(service) {
    const key = this.key(service);
    const interval = service === 'ontraport' ? Math.ceil(60000 / this.o.sourceRpm) : Math.ceil(1000 / this.o.targetRps);
    for (;;) {
      if (this.shouldStop()) throw new MigrationError('STOPPED', 'Graceful shutdown requested', { retry: true, retryMs: 1000 });
      const wait = await this.db.$transaction(async tx => {
        await tx.$executeRaw`INSERT INTO "ApiBudget" ("key") VALUES (${key}) ON CONFLICT ("key") DO NOTHING`;
        const [bucket] = await tx.$queryRaw`SELECT *, clock_timestamp() AS "now" FROM "ApiBudget" WHERE "key" = ${key} FOR UPDATE`;
        const now = bucket.now;
        const day = dayKey(now, this.o.timezone);
        const calls = bucket.day === day ? bucket.calls : 0;
        if (service === 'hubspot' && calls >= this.o.dailyBudget) {
          return nextDay(now, this.o.timezone).getTime() - now.getTime();
        }
        const delay = Math.max(bucket.nextAt.getTime(), bucket.blockedUntil.getTime()) - now.getTime();
        if (delay > 0) return delay;
        await tx.apiBudget.update({ where: { key }, data: { nextAt: new Date(now.getTime() + interval), day, calls: calls + 1 } });
        return 0;
      });
      if (wait === 0) return;
      if (wait > 30000) throw new MigrationError('RATE_LIMIT', `${service} budget paused`, { retry: true, retryMs: wait });
      await sleep(Math.min(wait, 1000));
    }
  }

  async block(service, delay) {
    const key = this.key(service);
    await this.db.$executeRaw`UPDATE "ApiBudget" SET "blockedUntil" = GREATEST("blockedUntil", clock_timestamp() + (${Math.ceil(delay)} * interval '1 millisecond')) WHERE "key" = ${key}`;
  }

  async request(service, config, { write = false, beforeSend } = {}) {
    await this.permit(service);
    if (beforeSend) await beforeSend(); // Durable write intent AFTER waiting for quota.
    const headers = service === 'ontraport'
      ? { 'Api-Key': this.o.apiKey, 'Api-Appid': this.o.appId }
      : { Authorization: `Bearer ${this.o.token}` };
    try {
      const response = await this.transport.request({ ...config, baseURL: service === 'ontraport'
        ? 'https://api.ontraport.com/1' : 'https://api.hubapi.com', headers });
      if (service === 'ontraport' && (response.data?.code === null || response.data?.code === '' || Number(response.data?.code) !== 0)) {
        if (response.data?.code === undefined || response.data?.code === null || response.data?.code === '') {
          // An empty/HTML/proxy response is not evidence of an account problem.
          // Share a cooldown across workers; retry the read from its durable cursor.
          throw new MigrationError('TEMPORARY', 'Ontraport response missing API code', {
            retry: true, retryMs: 30000, service, httpStatus: response.status,
          });
        }
        throw new MigrationError('SOURCE_API_ERROR', `Ontraport error code ${response.data?.code}`, {
          pause: true, service, httpStatus: response.status,
        });
      }
      const remainingHeader = response.headers?.['x-hubspot-ratelimit-daily-remaining'];
      const remaining = remainingHeader === undefined ? NaN : Number(remainingHeader);
      if (service === 'hubspot' && Number.isFinite(remaining) && remaining <= 10) {
        await this.block(service, nextDay(new Date(), this.o.timezone) - new Date());
      }
      return response.data;
    } catch (err) {
      // Failures after a successful HTTP response (including persisting a budget)
      // must not turn a committed create into a retryable job.
      const failure = err instanceof MigrationError ? err : errorFromResponse(err, service, write);
      if (failure.code === 'RATE_LIMIT' || failure.code === 'TEMPORARY') {
        if (failure.daily) failure.retryMs = nextDay(new Date(), this.o.timezone) - new Date();
        await this.block(service, failure.retryMs);
        this.logger.warn('API cooldown scheduled', { service, code: failure.code,
          httpStatus: failure.httpStatus, retryMs: failure.retryMs });
      }
      throw failure;
    }
  }

  source(config) { return this.request('ontraport', config); }
  target(config, options) { return this.request('hubspot', config, options); }

  async identifyRequest(service, config) {
    for (let attempt = 1; ; attempt++) {
      try {
        // Existing runs have identities: startup calls must share worker budgets.
        if (service === 'ontraport' ? this.sourceAccountId : this.portalId) {
          return await this.request(service, config);
        }
        return (await this.transport.request(config)).data;
      } catch (err) {
        const failure = err instanceof MigrationError ? err : errorFromResponse(err, service, false);
        if (!failure.retry || attempt >= 6) throw failure;
        const delay = Math.max(failure.retryMs || 0, retryDelay({}, attempt));
        this.logger.warn('Startup API request deferred', { service, code: failure.code, attempt, retryMs: delay });
        const until = Date.now() + delay;
        while (Date.now() < until) {
          if (this.shouldStop()) throw new MigrationError('STOPPED', 'Graceful shutdown requested', { retry: true });
          await sleep(Math.min(1000, until - Date.now()));
        }
      }
    }
  }

  async identify({ snapshot = true } = {}) {
    let source, target;
    try {
      source = await this.identifyRequest('ontraport', { method: 'GET', url: 'https://api.ontraport.com/1/objects', params: snapshot
        ? { objectID: 4, range: 1, sort: 'id', sortDir: 'desc', condition: JSON.stringify(selectedLogConditions()) } : { objectID: 0, range: 1, listFields: 'id' },
        headers: { 'Api-Key': this.o.apiKey, 'Api-Appid': this.o.appId } });
    } catch (err) { throw err instanceof MigrationError ? err : errorFromResponse(err, 'ontraport', false); }
    if (Number(source?.code) !== 0 || !source.account_id) throw new MigrationError('SOURCE_IDENTITY', 'Cannot identify Ontraport account');
    try {
      target = await this.identifyRequest('hubspot', { method: 'GET', url: 'https://api.hubapi.com/account-info/v3/details',
        headers: { Authorization: `Bearer ${this.o.token}` } });
    } catch (err) { throw err instanceof MigrationError ? err : errorFromResponse(err, 'hubspot', false); }
    if (!target?.portalId) throw new MigrationError('TARGET_IDENTITY', 'Cannot identify HubSpot portal');
    this.sourceAccountId = String(source.account_id); this.portalId = String(target.portalId);
    return source;
  }
}

module.exports = { Api, MigrationError, dayKey, nextDay, retryDelay, errorFromResponse, sleep };
