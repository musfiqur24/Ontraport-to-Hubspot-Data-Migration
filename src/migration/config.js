'use strict';

function number(env, key, fallback, min, max) {
  const value = env[key] === undefined || env[key] === '' ? fallback : Number(env[key]);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
  return value;
}

function config(env = process.env) {
  if (!env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env to your PostgreSQL database');
  const timezone = env.HUBSPOT_ACCOUNT_TIMEZONE || 'UTC';
  new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
  const activityMode = env.MIGRATION_ACTIVITY_MODE || 'auto';
  const activityApiVersion = env.HUBSPOT_ACTIVITY_API_VERSION || '2026-09';
  if (!['auto', 'notes'].includes(activityMode)) throw new Error('Invalid MIGRATION_ACTIVITY_MODE');
  if (!['v3', '2026-09'].includes(activityApiVersion)) throw new Error('Invalid HUBSPOT_ACTIVITY_API_VERSION');
  const hostedWeb = Boolean(env.K_SERVICE || env.RENDER === 'true');
  return {
    name: env.MIGRATION_NAME || 'contact-logs', activityMode, activityApiVersion,
    appId: env.ONTRAPORT_APP_ID, apiKey: env.ONTRAPORT_API_KEY,
    token: env.HUBSPOT_ACCESS_TOKEN, property: env.HUBSPOT_CONTACT_ID_PROPERTY,
    contactField: env.ACTIVITY_CONTACT_FIELD || 'contact_id', dateField: env.ACTIVITY_DATE_FIELD || 'date',
    // Ontraport returns at most 50 rows per request. A work batch may contain
    // several source pages so the pipeline can feed HubSpot's 100-input batch API.
    pageSize: number(env, 'ACTIVITY_BATCH_SIZE', 50, 1, 50),
    ingestBatchSize: number(env, 'MIGRATION_INGEST_BATCH_SIZE', 100, 1, 1000),
    writeBatchSize: number(env, 'MIGRATION_WRITE_BATCH_SIZE', 100, 1, 100),
    sourceRpm: number(env, 'ACTIVITY_ONTRAPORT_RPM', 150, 1, 180),
    targetRps: number(env, 'ACTIVITY_HUBSPOT_RPS', 4, 1, 4),
    apiTimeoutMs: number(env, 'MIGRATION_API_TIMEOUT_SECONDS', 120, 10, 600) * 1000,
    dailyBudget: number(env, 'MIGRATION_HUBSPOT_DAILY_BUDGET', 200000, 1, 10000000),
    timezone,
    maxAttempts: number(env, 'MIGRATION_MAX_ATTEMPTS', 8, 1, 100),
    queueLimit: number(env, 'MIGRATION_QUEUE_LIMIT', 100000, 100, 10000000),
    leaseMs: number(env, 'MIGRATION_LEASE_SECONDS', 300, 90, 3600) * 1000,
    idleMs: number(env, 'MIGRATION_POLL_SECONDS', 5, 1, 60) * 1000,
    healthPort: number(env, 'MIGRATION_HEALTH_PORT', 3001, 1, 65535),
    healthHost: env.MIGRATION_HEALTH_HOST || (hostedWeb ? '0.0.0.0' : '127.0.0.1'),
    listenPort: hostedWeb ? number(env, 'PORT', env.RENDER === 'true' ? 10000 : 8080, 1, 65535) : number(env, 'MIGRATION_HEALTH_PORT', 3001, 1, 65535),
    controlToken: env.MIGRATION_CONTROL_TOKEN || '',
    followMs: number(env, 'MIGRATION_FOLLOW_SECONDS', 0, 0, 86400) * 1000,
  };
}

function requireApi(o) {
  for (const [key, value] of Object.entries({ ONTRAPORT_APP_ID: o.appId, ONTRAPORT_API_KEY: o.apiKey,
    HUBSPOT_ACCESS_TOKEN: o.token, HUBSPOT_CONTACT_ID_PROPERTY: o.property })) {
    if (!value) throw new Error(`Missing ${key}`);
  }
}

module.exports = { config, requireApi };
