/**
 * ontraport.js  –  Ontraport REST API client (High-Speed, Streaming & Range-bounded)
 */

'use strict';

const axios = require('axios');
const logger = require('./logger');

const BASE_URL = 'https://api.ontraport.com/1';

// ── Config from .env ──────────────────────────────────────────────────────────
const PAGE_SIZE        = Math.min(parseInt(process.env.EXPORT_PAGE_SIZE,    10) || 50, 50);
const CONCURRENCY      = Math.max(parseInt(process.env.EXPORT_CONCURRENCY,  10) || 5,  1);
const MAX_ATTEMPTS     = parseInt(process.env.RETRY_MAX_ATTEMPTS,  10) || 5;
const RETRY_BASE_DELAY = parseInt(process.env.RETRY_BASE_DELAY_MS, 10) || 1000;

// Rate limit: ≤ 180 req/min
const BATCH_DELAY_MS = Math.ceil((CONCURRENCY / 176) * 60_000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildClient() {
  const apiKey = process.env.ONTRAPORT_API_KEY;
  const appId  = process.env.ONTRAPORT_APP_ID;
  if (!apiKey || !appId) {
    throw new Error('Missing ONTRAPORT_API_KEY or ONTRAPORT_APP_ID in .env');
  }
  return axios.create({
    baseURL: BASE_URL,
    headers: {
      'Api-Key':      apiKey,
      'Api-Appid':    appId,
      'Content-Type': 'application/json',
    },
    timeout: 30_000,
  });
}

/**
 * Single GET with exponential-backoff retry on 429 / 5xx.
 */
async function getWithRetry(client, url, params = {}) {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      const res = await client.get(url, { params });
      return res.data;
    } catch (err) {
      const status      = err?.response?.status;
      const isRetryable = status === 429 || (status >= 500 && status < 600);
      if (!isRetryable || attempt >= MAX_ATTEMPTS) {
        const msg = err?.response?.data?.message || err.message;
        throw new Error(`Ontraport API error (HTTP ${status ?? 'N/A'}): ${msg}`);
      }
      const backoff = RETRY_BASE_DELAY * Math.pow(2, attempt - 1);
      logger.warn(`Ontraport HTTP ${status} on attempt ${attempt}/${MAX_ATTEMPTS}. Waiting ${backoff}ms before retry...`);
      await sleep(backoff);
    }
  }
}

/**
 * Normalizes Ontraport response records.
 */
function extractRecords(raw) {
  if (!raw) return [];
  const list = [];

  function processRecord(item) {
    if (!item || typeof item !== 'object') return;

    const hasNumericSubkeys = Object.keys(item).some(k => /^\d+$/.test(k));

    if (hasNumericSubkeys) {
      const base = {};
      const sub = [];
      for (const [k, v] of Object.entries(item)) {
        if (/^\d+$/.test(k) && typeof v === 'object' && v !== null) {
          sub.push(v);
        } else {
          base[k] = v;
        }
      }
      if (Object.keys(base).length > 0) list.push(cleanRecordFields(base));
      for (const s of sub) processRecord(s);
    } else {
      list.push(cleanRecordFields(item));
    }
  }

  if (Array.isArray(raw)) {
    for (const item of raw) processRecord(item);
  } else if (typeof raw === 'object') {
    processRecord(raw);
  }

  return list;
}

function cleanRecordFields(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) {
      result[key] = '';
    } else if (typeof value === 'object') {
      result[key] = JSON.stringify(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Fetch ONE page and return an array of clean records.
 */
async function fetchPage(client, objectId, start) {
  try {
    const body = await getWithRetry(client, '/objects', {
      objectID: objectId,
      range:    PAGE_SIZE,
      start,
    });
    return extractRecords(body?.data);
  } catch (err) {
    logger.error(`Page start=${start} for objectId=${objectId} failed: ${err.message}`);
    return [];
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Fetch records for objectId with optional pagination boundary [offsetStart, maxRecords].
 * Allows one-by-one part export without querying outside the target window.
 *
 * @param {number|string} objectId
 * @param {object} options
 * @param {number} [options.offsetStart=0] Starting offset
 * @param {number} [options.maxRecords=Infinity] Maximum records to fetch in this session
 * @param {Function} [options.onBatch] callback(batchRecords, totalFetchedSoFar)
 * @param {Function} [options.onProgress] callback(totalFetchedSoFar)
 * @returns {Promise<{totalFetched: number, hitEnd: boolean}>}
 */
async function fetchAllRecordsStream(objectId, {
  offsetStart = 0,
  maxRecords = Infinity,
  onBatch,
  onProgress
} = {}) {
  const client    = buildClient();
  const startTime = Date.now();
  let   start      = offsetStart;
  let   batchNum   = 0;
  let   done       = false;
  let   totalFetched = 0;

  logger.info(`Starting export for objectId=${objectId} [startOffset=${start}, maxRecords=${maxRecords === Infinity ? 'ALL' : maxRecords}]`);

  while (!done && totalFetched < maxRecords) {
    batchNum++;

    const currentBatchLimit = Math.min(CONCURRENCY, Math.ceil((maxRecords - totalFetched) / PAGE_SIZE));
    const offsets = Array.from({ length: currentBatchLimit }, (_, i) => start + i * PAGE_SIZE);

    const pages = await Promise.all(
      offsets.map((offset) => fetchPage(client, objectId, offset))
    );

    const batchRecords = [];

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];

      if (page.length === 0) {
        done = true;
        break;
      }

      // Check if adding this batch crosses maxRecords limit
      const remainingAllowed = maxRecords - (totalFetched + batchRecords.length);
      if (page.length > remainingAllowed) {
        batchRecords.push(...page.slice(0, remainingAllowed));
        done = true;
        break;
      } else {
        batchRecords.push(...page);
      }

      if (page.length < PAGE_SIZE) {
        done = true;
        break;
      }
    }

    if (batchRecords.length > 0) {
      totalFetched += batchRecords.length;
      if (onBatch) onBatch(batchRecords, totalFetched);
    }

    start += currentBatchLimit * PAGE_SIZE;

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
    const rate    = totalFetched / Math.max((Date.now() - startTime) / 1000, 1);

    logger.info(`Batch ${batchNum} | Records in this part: ${totalFetched.toLocaleString()} | ${elapsed}s elapsed (~${rate.toFixed(0)} rec/s)`);

    if (onProgress) onProgress(totalFetched);

    if (!done && totalFetched < maxRecords) await sleep(BATCH_DELAY_MS);
  }

  const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
  logger.info(`Export finished for objectId=${objectId}! Total in this run: ${totalFetched.toLocaleString()} records in ${totalSec}s`);

  return { totalFetched, hitEnd: done };
}

/**
 * Retrieve all Ontraport object types sorted by ID.
 * Tries /objects/meta (default) then /objects/meta?format=byName as fallback.
 * Returns array of { id, name, description }.
 */
async function fetchObjectTypes() {
  const client = buildClient();

  // Try default format first
  let body;
  try {
    body = await getWithRetry(client, '/objects/meta');
  } catch (err) {
    logger.warn(`/objects/meta failed (${err.message}), retrying with format=byName...`);
    body = await getWithRetry(client, '/objects/meta', { format: 'byName' });
  }

  const data = body?.data ?? {};

  // Response can be keyed by numeric ID or by name depending on format
  const results = [];
  for (const [key, obj] of Object.entries(data)) {
    if (!obj || typeof obj !== 'object') continue;
    const id   = obj.id   ?? (isNaN(Number(key)) ? null : Number(key));
    const name = obj.name ?? (isNaN(Number(key)) ? key : '(unknown)');
    results.push({
      id:          id,
      name:        name,
      description: obj.description ?? '',
      singular:    obj.singular    ?? '',
      plural:      obj.plural      ?? '',
    });
  }

  results.sort((a, b) => (a.id ?? 9999) - (b.id ?? 9999));
  logger.info(`Fetched ${results.length} object types from Ontraport API.`);
  return results;
}

/**
 * Fetch ALL field definitions for a given objectId.
 * Calls GET /objects/fieldeditor?objectID=<id>
 *
 * Response structure:
 *   { code: 0, data: { "1": { name: "Section Name", fields: [[{field,alias,type,...}]] } } }
 *
 * Returns array of { field, alias, type, section }
 */
async function fetchFieldMeta(objectId) {
  const client = buildClient();

  logger.info(`Fetching field definitions from /objects/fieldeditor?objectID=${objectId}...`);

  const body = await getWithRetry(client, '/objects/fieldeditor', { objectID: objectId });

  const data = body?.data ?? {};
  const fields = [];

  // data is keyed by section number: { "1": { name, fields: [[...],[...]] }, "2": {...} }
  for (const [, section] of Object.entries(data)) {
    if (!section || typeof section !== 'object') continue;
    const sectionName = section.name ?? '';

    // fields is an array of rows, each row is an array of field objects
    const sectionFields = section.fields;
    if (!Array.isArray(sectionFields)) continue;

    for (const row of sectionFields) {
      const rowArr = Array.isArray(row) ? row : [row];
      for (const f of rowArr) {
        if (!f || !f.field) continue;
        fields.push({
          field:   f.field,
          alias:   (f.alias && String(f.alias).trim()) ? String(f.alias).trim() : f.field,
          type:    f.type  ?? '',
          section: sectionName,
        });
      }
    }
  }

  logger.info(`Extracted ${fields.length} field definitions for objectId=${objectId}.`);
  return fields;
}

/**
 * Retrieve total count of records for an object type.
 * Calls GET /objects/getInfo?objectID=<id>
 * Returns total count (integer).
 */
async function fetchObjectCount(objectId) {
  const client = buildClient();
  logger.info(`Fetching record count from /objects/getInfo?objectID=${objectId}...`);
  const body = await getWithRetry(client, '/objects/getInfo', { objectID: objectId });
  const rawCount = body?.data?.count ?? 0;
  return parseInt(rawCount, 10) || 0;
}

module.exports = {
  fetchAllRecordsStream,
  fetchObjectTypes,
  fetchFieldMeta,
  fetchObjectCount,
};
