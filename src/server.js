/**
 * server.js  –  Ontraport → CSV Export Service (with One-by-One Part Export)
 */

'use strict';

require('dotenv').config();

const express = require('express');
const fs      = require('fs');
const path    = require('path');
const logger  = require('./logger');

const { fetchAllRecordsStream, fetchObjectTypes, fetchFieldMeta, fetchObjectCount } = require('./ontraport');
const { MultiPartCsvStreamWriter, EXPORTS_DIR, getObjectName } = require('./csvStreamHelper');

const OBJECT_TYPES_PATH = path.join(__dirname, '..', 'config', 'object_types.json');

/** Reload object_types.json into csvStreamHelper's in-memory cache */
function reloadObjectTypeNames() {
  try {
    const { reloadObjectTypes } = require('./csvStreamHelper');
    if (typeof reloadObjectTypes === 'function') reloadObjectTypes();
  } catch (_) {}
}

const app  = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;

// Default size for each chunk (30,000 records = ~1/3 of 90k)
const DEFAULT_PART_SIZE = parseInt(process.env.EXPORT_PART_SIZE, 10) || 30000;

app.use(express.json());

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} (${duration}ms)`);
  });
  next();
});

const activeExports = new Set();

// ── Routes ────────────────────────────────────────────────────────────────────

/**
 * GET /
 */
app.get('/', (_req, res) => {
  res.json({
    status:  'ok',
    service: 'Ontraport CSV Exporter',
    version: '2.1.0',
    description: 'Memory-safe streaming exporter supporting full-set split OR one-by-one part export',
    endpoints: {
      listObjects:   'GET /api/objects',
      objectTypes:   'GET /api/object-types  → fetches all object types from API + saves config/object_types.json',
      recordCount:   'GET /api/count/:objectId  → returns total record count for any object (e.g. 12 for Notes, 0 for Contacts)',
      buildFieldMap: 'GET /api/build-field-map/:objectId  → fetches all field definitions + saves config/field_maps/<id>.json',
      exportAllSplit:'GET /api/export/:objectId?split=3 (processes all and generates 3 files)',
      exportOneByOne:'GET /api/export/:objectId?part=1 (fetches ONLY records 1-30,000 for Part 1)',
      downloadFile:  'GET /api/files/:filename',
    },
  });
});

/**
 * GET /api/files/:filename
 */
app.get('/api/files/:filename', (req, res) => {
  const safeFilename = path.basename(req.params.filename);
  const filepath = path.join(EXPORTS_DIR, safeFilename);

  if (!fs.existsSync(filepath)) {
    logger.warn(`File download requested but not found: ${safeFilename}`);
    return res.status(404).json({ error: `File ${safeFilename} not found in exports.` });
  }

  logger.info(`Serving file download: ${safeFilename}`);
  res.download(filepath, safeFilename);
});

/**
 * GET /api/objects
 */
app.get('/api/objects', async (_req, res) => {
  try {
    const objects = await fetchObjectTypes();
    res.json({
      count: objects.length,
      objects,
    });
  } catch (err) {
    logger.error(`Error in /api/objects: ${err.message}`);
    res.status(502).json({ error: err.message });
  }
});

// ── Object Types ──────────────────────────────────────────────────────────────

/**
 * GET /api/object-types
 *
 * Fetches all Ontraport object types for this account from the API.
 * Also saves/updates config/object_types.json so filenames stay in sync.
 *
 * Response:
 *   { count, savedTo, objectTypes: [ { id, name, description, singular, plural } ] }
 */
app.get('/api/object-types', async (_req, res) => {
  try {
    logger.info('Fetching all object types from Ontraport API...');
    const objectTypes = await fetchObjectTypes();

    // Build a simple id→name map and persist it to config/object_types.json
    const idToName = {};
    for (const ot of objectTypes) {
      if (ot.id !== null && ot.id !== undefined) {
        // Sanitize name for use in filenames (replace spaces/slashes with _)
        idToName[String(ot.id)] = (ot.name || `obj${ot.id}`).replace(/[\s\/\\]+/g, '_');
      }
    }

    try {
      fs.writeFileSync(OBJECT_TYPES_PATH, JSON.stringify(idToName, null, 2), 'utf8');
      logger.info(`Saved ${Object.keys(idToName).length} object types to config/object_types.json`);
    } catch (writeErr) {
      logger.warn(`Could not save object_types.json: ${writeErr.message}`);
    }

    return res.json({
      status:      'success',
      count:       objectTypes.length,
      savedTo:     'config/object_types.json',
      objectTypes: objectTypes.map(ot => ({
        id:          ot.id,
        name:        ot.name,
        filenameSafe: idToName[String(ot.id)],
        singular:    ot.singular    || '',
        plural:      ot.plural      || '',
        description: ot.description || '',
      })),
    });
  } catch (err) {
    logger.error(`Error in /api/object-types: ${err.message}`);
    res.status(502).json({ error: err.message });
  }
});

// ── Object Record Count ───────────────────────────────────────────────────────

/**
 * GET /api/count/:objectId
 *
 * Calls Ontraport /objects/getInfo?objectID=<id> to get the exact total
 * count of records for any object type without fetching the records.
 *
 * Examples:
 *   GET http://localhost:4000/api/count/12  → Check how many Notes exist
 *   GET http://localhost:4000/api/count/0   → Check how many Contacts exist
 */
app.get('/api/count/:objectId', async (req, res) => {
  const rawId = req.params.objectId ?? '0';
  const objectId = parseInt(rawId, 10);

  if (isNaN(objectId) || objectId < 0) {
    return res.status(400).json({ error: `Invalid objectId "${rawId}". Must be a non-negative integer.` });
  }

  const objectName = getObjectName(objectId);

  try {
    logger.info(`Fetching record count for ${objectName} (objectId=${objectId})...`);
    const count = await fetchObjectCount(objectId);

    return res.json({
      status:         'success',
      objectId,
      objectName,
      totalCount:     count,
      formattedCount: count.toLocaleString(),
    });
  } catch (err) {
    logger.error(`Error in /api/count/${objectId}: ${err.message}`);
    res.status(502).json({ error: err.message });
  }
});

/**
 * GET /api/build-field-map/:objectId
 *
 * Calls Ontraport's field metadata API and builds section-aware field definitions:
 *   - config/field_meta/<objectId>.json  → ordered array with { field, alias, type, section }
 *   - config/field_maps/<objectId>.json  → flat dictionary { [field]: alias }
 *
 * Usage:
 *   GET http://localhost:4000/api/build-field-map/0   ← contacts
 *   GET http://localhost:4000/api/build-field-map/150 ← companies
 */
app.get('/api/build-field-map/:objectId', async (req, res) => {
  const objectId = parseInt(req.params.objectId, 10);
  if (isNaN(objectId) || objectId < 0) {
    return res.status(400).json({ error: `Invalid objectId "${req.params.objectId}"` });
  }

  const FIELD_MAPS_DIR = path.join(__dirname, '..', 'config', 'field_maps');
  const FIELD_META_DIR = path.join(__dirname, '..', 'config', 'field_meta');
  const mapPath        = path.join(FIELD_MAPS_DIR, `${objectId}.json`);
  const metaPath       = path.join(FIELD_META_DIR, `${objectId}.json`);

  try {
    logger.info(`Building section-aware field definitions for objectId=${objectId}...`);

    const fields = await fetchFieldMeta(objectId);

    if (fields.length === 0) {
      return res.status(404).json({
        error: `No field definitions returned for objectId=${objectId}.`,
        hint:  'Check that your API key has permission to read field metadata.',
      });
    }

    if (!fs.existsSync(FIELD_META_DIR)) fs.mkdirSync(FIELD_META_DIR, { recursive: true });
    if (!fs.existsSync(FIELD_MAPS_DIR)) fs.mkdirSync(FIELD_MAPS_DIR, { recursive: true });

    // 1. Save rich section-grouped metadata
    fs.writeFileSync(metaPath, JSON.stringify(fields, null, 2), 'utf8');

    // 2. Build and save flat field map
    let existingMap = {};
    try {
      if (fs.existsSync(mapPath)) {
        existingMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      }
    } catch (_) {}

    const newMap = { ...existingMap };
    for (const f of fields) {
      newMap[f.field] = {
        alias:   f.alias || f.field,
        section: f.section || 'General Information',
        type:    f.type || '',
        ...(f.options ? { options: f.options } : {}),
      };
    }
    fs.writeFileSync(mapPath, JSON.stringify(newMap, null, 2), 'utf8');

    // Summarize sections
    const sectionsSummary = {};
    for (const f of fields) {
      const sec = f.section || 'General Information';
      sectionsSummary[sec] = (sectionsSummary[sec] || 0) + 1;
    }

    logger.info(`Saved ${fields.length} fields across ${Object.keys(sectionsSummary).length} sections for objectId=${objectId}`);

    return res.json({
      status:        'success',
      objectId,
      savedMetaTo:   `config/field_meta/${objectId}.json`,
      savedMapTo:    `config/field_maps/${objectId}.json`,
      totalFields:   fields.length,
      sectionsCount: Object.keys(sectionsSummary).length,
      sections:      sectionsSummary,
      preview:       fields.slice(0, 10).map(f => ({
        field:   f.field,
        alias:   f.alias,
        section: f.section,
        type:    f.type
      })),
    });
  } catch (err) {
    logger.error(`Error in /api/build-field-map/${objectId}: ${err.message}`);
    res.status(502).json({ error: err.message });
  }
});

/**
 * GET /api/export/:objectId
 *
 * Query params:
 *   ?part=1         Export ONE BY ONE: Only fetches records for that specific part!
 *                   part=1: records 0 to 30,000
 *                   part=2: records 30,000 to 60,000
 *                   part=3: records 60,000 to 90,000+
 *   ?partSize=30000 Size of each part (default 30,000)
 *   ?split=3        Traditional full export split into N files
 */
app.get(['/api/export', '/api/export/:objectId'], async (req, res) => {
  const rawId    = req.params.objectId ?? '0';
  const objectId = parseInt(rawId, 10);

  if (isNaN(objectId) || objectId < 0) {
    return res.status(400).json({
      error: `Invalid objectId "${rawId}". Must be a non-negative integer.`,
    });
  }

  // Ensure field metadata is available (auto-fetch if missing)
  const metaPath = path.join(__dirname, '..', 'config', 'field_meta', `${objectId}.json`);
  if (!fs.existsSync(metaPath)) {
    try {
      logger.info(`Field metadata not found for objectId=${objectId}. Auto-fetching from API...`);
      const fields = await fetchFieldMeta(objectId);
      if (fields && fields.length > 0) {
        const FIELD_META_DIR = path.join(__dirname, '..', 'config', 'field_meta');
        const FIELD_MAPS_DIR = path.join(__dirname, '..', 'config', 'field_maps');
        if (!fs.existsSync(FIELD_META_DIR)) fs.mkdirSync(FIELD_META_DIR, { recursive: true });
        if (!fs.existsSync(FIELD_MAPS_DIR)) fs.mkdirSync(FIELD_MAPS_DIR, { recursive: true });
        fs.writeFileSync(metaPath, JSON.stringify(fields, null, 2), 'utf8');
        const richMap = {};
        for (const f of fields) {
          richMap[f.field] = {
            alias:   f.alias || f.field,
            section: f.section || 'General Information',
            type:    f.type || '',
            ...(f.options ? { options: f.options } : {}),
          };
        }
        fs.writeFileSync(path.join(FIELD_MAPS_DIR, `${objectId}.json`), JSON.stringify(richMap, null, 2), 'utf8');
        logger.info(`Auto-saved field metadata for objectId=${objectId} (${fields.length} fields)`);
      }
    } catch (e) {
      logger.warn(`Could not auto-fetch field metadata: ${e.message}`);
    }
  }

  const requestedPart = req.query.part ? parseInt(req.query.part, 10) : null;
  const partSize = req.query.partSize ? parseInt(req.query.partSize, 10) : DEFAULT_PART_SIZE;
  const defaultSplit = (objectId === 0 ? 3 : 1);
  const splitParam = req.query.split ? parseInt(req.query.split, 10) : defaultSplit;
  const numParts = !isNaN(splitParam) && splitParam > 0 ? splitParam : defaultSplit;

  if (requestedPart !== null && (isNaN(requestedPart) || requestedPart < 1)) {
    return res.status(400).json({ error: 'Query parameter "part" must be a positive integer (e.g. ?part=1).' });
  }

  const exportKey = `${objectId}_${requestedPart ? 'part' + requestedPart : 'all'}`;

  if (activeExports.has(exportKey)) {
    logger.warn(`Rejected duplicate export request for ${exportKey}`);
    return res.status(409).json({
      error: `An export for ${exportKey} is already in progress. Please wait.`,
    });
  }

  activeExports.add(exportKey);
  const startTime = Date.now();

  try {
    // ─────────────────────────────────────────────────────────────────────────
    // MODE 1: ONE-BY-ONE PART EXPORT (?part=1, ?part=2, etc.)
    // Fetches ONLY the records belonging to this part. Zero memory risk!
    // ─────────────────────────────────────────────────────────────────────────
    if (requestedPart !== null) {
      const offsetStart = (requestedPart - 1) * partSize;
      const maxRecords  = partSize;

      const objectName = getObjectName(objectId);
      logger.info(`Exporting ONE BY ONE › ${objectName} (objectId=${objectId}), Part ${requestedPart} (range: ${offsetStart.toLocaleString()} – ${(offsetStart + maxRecords).toLocaleString()})`);

      const writer = new MultiPartCsvStreamWriter(objectId, numParts, requestedPart);

      await fetchAllRecordsStream(objectId, {
        offsetStart,
        maxRecords,
        onBatch: (batch) => {
          writer.writeBatch(batch);
        }
      });

      const splitFiles = await writer.finalize();

      if (splitFiles.length === 0) {
        return res.status(404).json({
          error: `No records found in the requested range for Part ${requestedPart} (startOffset=${offsetStart}).`,
        });
      }

      const generated = splitFiles[0];
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

      return res.json({
        status: 'success',
        objectId,
        part: requestedPart,
        totalParts: numParts,
        recordsInPart: generated.count,
        offsetStart,
        durationSeconds: durationSec,
        message: `Part ${requestedPart} exported successfully!`,
        file: {
          filename: generated.filename,
          downloadUrl: `/api/files/${generated.filename}`
        }
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // MODE 2: FULL SET EXPORT WITH DISK-STREAMED AUTO-SPLIT
    // ─────────────────────────────────────────────────────────────────────────
    logger.info(`Starting streaming export for all records of ${getObjectName(objectId)} (objectId=${objectId}, split=${numParts})`);

    const writer = new MultiPartCsvStreamWriter(objectId, numParts);

    await fetchAllRecordsStream(objectId, {
      onBatch: (batch) => {
        writer.writeBatch(batch);
      }
    });

    const splitFiles = await writer.finalize();

    if (splitFiles.length === 0) {
      return res.status(404).json({ error: `No records found for objectId=${objectId}.` });
    }

    const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

    return res.json({
      status: 'success',
      objectId,
      totalRecords: writer.totalRecordsWritten,
      splitParts: splitFiles.length,
      durationSeconds: durationSec,
      message: `Export completed! Data streamed and split into ${splitFiles.length} files in /exports without memory spikes.`,
      files: splitFiles.map(f => ({
        part: f.part,
        records: f.count,
        filename: f.filename,
        downloadUrl: `/api/files/${f.filename}`,
      })),
    });
  } catch (err) {
    logger.error(`Export failed for ${exportKey}: ${err.message}`, { stack: err.stack });
    if (!res.headersSent) {
      res.status(502).json({ error: err.message });
    }
  } finally {
    activeExports.delete(exportKey);
  }
});

// ── 404 Catch-all ─────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    error: `Route not found: ${req.method} ${req.originalUrl}`,
    hint:  'Try GET /api/objects or GET /api/export/:objectId?part=1',
  });
});

// ── Global Error Handler ──────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error(`Unhandled internal error: ${err.message}`, { stack: err.stack });
  res.status(500).json({ error: 'Internal server error', detail: err.message });
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  logger.info('Server listening', { port: PORT, url: `http://localhost:${PORT}` });
});

module.exports = app;
