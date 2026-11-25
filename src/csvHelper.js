/**
 * csvHelper.js  –  JSON → CSV conversion & local file persistence with Winston Logger
 */

const { Parser } = require('json2csv');
const fs         = require('fs');
const path       = require('path');
const logger     = require('./logger');

const EXPORTS_DIR = path.join(__dirname, '..', 'exports');

/**
 * Determine a complete, consistent field list across all records.
 *
 * @param {object[]} records
 * @returns {string[]}
 */
function getOrderedFields(records) {
  const keySet = new Set();
  for (const r of records) {
    for (const k of Object.keys(r)) {
      if (!/^\d+(\.|$)/.test(k)) {
        keySet.add(k);
      }
    }
  }

  const priorityKeys = [
    'id', 'first_name', 'last_name', 'email', 'office_phone', 'cell_phone',
    'company', 'address', 'city', 'state', 'zip', 'country',
    'owner', 'status', 'contact_id', 'subject', 'type',
    'date_added', 'date_modified', 'date_assigned', 'date_due', 'date_complete'
  ];

  const orderedFields = [];
  for (const pk of priorityKeys) {
    if (keySet.has(pk)) {
      orderedFields.push(pk);
      keySet.delete(pk);
    }
  }
  orderedFields.push(...Array.from(keySet));
  return orderedFields;
}

/**
 * Convert an array of flat objects to a clean CSV string.
 *
 * @param {object[]} records
 * @param {string[]} [fields]
 * @returns {string}
 */
function recordsToCsv(records, fields = null) {
  if (!records || records.length === 0) {
    return '';
  }

  const parserFields = fields || getOrderedFields(records);

  const parser = new Parser({
    fields:       parserFields,
    defaultValue: '',
    quote:        '"',
    escapedQuote: '""',
    delimiter:    ',',
    eol:          '\r\n',
  });

  return parser.parse(records);
}

/**
 * Save CSV content to the /exports directory.
 */
function saveCsvToFile(csvContent, objectId, suffix = '') {
  if (!fs.existsSync(EXPORTS_DIR)) {
    fs.mkdirSync(EXPORTS_DIR, { recursive: true });
  }

  const timestamp = new Date()
    .toISOString()
    .replace(/:/g, '-')
    .replace(/\..+/, '');

  const filename = `export_obj${objectId}_${timestamp}${suffix}.csv`;
  const filepath = path.join(EXPORTS_DIR, filename);

  fs.writeFileSync(filepath, '\uFEFF' + csvContent, 'utf8');
  logger.info(`Saved CSV backup file: ${filepath}`);

  return filepath;
}

/**
 * Split an array of records into `numParts` chunks and save each as a CSV file.
 */
function splitAndSaveCsv(records, objectId, numParts = 3) {
  if (!records || records.length === 0) {
    return [];
  }

  const fields = getOrderedFields(records);
  const totalRecords = records.length;
  const chunkSize = Math.ceil(totalRecords / numParts);
  const savedFiles = [];

  const timestamp = new Date()
    .toISOString()
    .replace(/:/g, '-')
    .replace(/\..+/, '');

  if (!fs.existsSync(EXPORTS_DIR)) {
    fs.mkdirSync(EXPORTS_DIR, { recursive: true });
  }

  for (let i = 0; i < numParts; i++) {
    const startIdx = i * chunkSize;
    const endIdx = Math.min(startIdx + chunkSize, totalRecords);
    const chunk = records.slice(startIdx, endIdx);

    if (chunk.length === 0) continue;

    const partNum = i + 1;
    const csvContent = recordsToCsv(chunk, fields);
    const filename = `export_obj${objectId}_${timestamp}_part${partNum}_of_${numParts}.csv`;
    const filepath = path.join(EXPORTS_DIR, filename);

    fs.writeFileSync(filepath, '\uFEFF' + csvContent, 'utf8');
    logger.info(`Saved part ${partNum}/${numParts} (${chunk.length.toLocaleString()} records) → ${filepath}`);

    savedFiles.push({
      part: partNum,
      totalParts: numParts,
      count: chunk.length,
      filename,
      filepath,
    });
  }

  return savedFiles;
}

module.exports = {
  recordsToCsv,
  saveCsvToFile,
  splitAndSaveCsv,
  getOrderedFields,
  EXPORTS_DIR
};
