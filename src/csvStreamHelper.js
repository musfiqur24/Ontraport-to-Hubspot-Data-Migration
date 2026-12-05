/**
 * csvStreamHelper.js  –  Memory-Efficient Streaming CSV Writer with Section-Wise Grouping & Option Label Mapping
 *
 * Header structure:
 *   Row 1: Section Name (e.g. "Contact Information", "Contact Information", "Lead Details", ...)
 *   Row 2: Field Label / Alias (e.g. "First Name", "Last Name", "Lead Stage", ...)
 *   Row 3+: Contact records with values aligned under their respective columns,
 *           with dropdowns, multi-selects, and checkboxes converted to human-readable labels.
 */

'use strict';

const fs       = require('fs');
const path     = require('path');
const readline = require('readline');
const logger   = require('./logger');
const { formatDateValue } = require('./dateFormat');
const { fetchAllRecordsStream } = require('./ontraport');

const EXPORTS_DIR = path.join(__dirname, '..', 'exports');
if (!fs.existsSync(EXPORTS_DIR)) {
  fs.mkdirSync(EXPORTS_DIR, { recursive: true });
}

// ── Object type name lookup ───────────────────────────────────────────────────
const OBJECT_TYPES_PATH = path.join(__dirname, '..', 'config', 'object_types.json');
let objectTypeNames = {};
function loadObjectTypes() {
  try {
    if (fs.existsSync(OBJECT_TYPES_PATH)) {
      objectTypeNames = JSON.parse(fs.readFileSync(OBJECT_TYPES_PATH, 'utf8'));
    }
  } catch (err) {
    logger.warn(`Could not load config/object_types.json: ${err.message}`);
  }
}
loadObjectTypes();

// ── Tag name lookup (for contact_cat) ──────────────────────────────────────────
const TAG_MAP_PATH = path.join(__dirname, '..', 'config', 'tag_map.json');
let tagMap = {};
function loadTagMap() {
  try {
    if (fs.existsSync(TAG_MAP_PATH)) {
      tagMap = JSON.parse(fs.readFileSync(TAG_MAP_PATH, 'utf8'));
    }
  } catch (err) {
    logger.warn(`Could not load config/tag_map.json: ${err.message}`);
  }
}
loadTagMap();

function getObjectName(objectId) {
  return objectTypeNames[String(objectId)] || `obj${objectId}`;
}

// ── Per-object field metadata & maps loaders ──────────────────────────────────
const FIELD_META_DIR    = path.join(__dirname, '..', 'config', 'field_meta');
const FIELD_MAPS_DIR    = path.join(__dirname, '..', 'config', 'field_maps');
const FALLBACK_MAP_PATH = path.join(__dirname, '..', 'config', 'field_map.json');

/** Load rich section-aware metadata: [ { field, alias, type, section, options }, ... ] */
function loadFieldMetadata(objectId) {
  // The editable per-object map is the source of truth for export columns,
  // labels and option values. Use API metadata only when no rich map exists.
  const configuredMap = loadFieldMap(objectId);
  const configuredFields = Object.entries(configuredMap).flatMap(([field, value]) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? [{ field, ...value }]
      : []);
  if (configuredFields.length) return configuredFields;

  const metaPath = path.join(FIELD_META_DIR, `${objectId}.json`);
  if (fs.existsSync(metaPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (Array.isArray(list) && list.length > 0) {
        logger.info(`Loaded section-aware field metadata for objectId=${objectId} (${list.length} fields).`);
        return list;
      }
    } catch (err) {
      logger.warn(`Could not parse ${metaPath}: ${err.message}`);
    }
  }

  // Fallback: check if config/field_maps/<objectId>.json has section objects
  const mapPath = path.join(FIELD_MAPS_DIR, `${objectId}.json`);
  if (fs.existsSync(mapPath)) {
    try {
      const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      if (typeof map === 'object' && !Array.isArray(map)) {
        const list = [];
        for (const [field, val] of Object.entries(map)) {
          if (typeof val === 'object' && val !== null && val.section) {
            list.push({
              field,
              alias: val.alias || field,
              section: val.section || 'General Information',
              type: val.type || '',
              options: val.options || null,
            });
          }
        }
        if (list.length > 0) {
          logger.info(`Extracted section metadata from config/field_maps/${objectId}.json (${list.length} fields).`);
          return list;
        }
      }
    } catch (_) {}
  }

  return null;
}

function loadFieldOptions(objectId) {
  const optPath = path.join(__dirname, '..', 'config', `field_options_${objectId}.json`);
  if (fs.existsSync(optPath)) {
    try {
      return JSON.parse(fs.readFileSync(optPath, 'utf8'));
    } catch (_) {}
  }
  return {};
}

function getFieldLabel(map, key) {
  if (!map || !map[key]) return key;
  const val = map[key];
  if (typeof val === 'object' && val !== null) {
    return val.alias || key;
  }
  return String(val);
}

/** Load flat field map: { [field]: alias } */
function loadFieldMap(objectId) {
  const perObjectPath = path.join(FIELD_MAPS_DIR, `${objectId}.json`);

  for (const [label, mapPath] of [
    [`per-object (${objectId})`, perObjectPath],
    ['fallback (field_map.json)', FALLBACK_MAP_PATH],
  ]) {
    try {
      if (fs.existsSync(mapPath)) {
        const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        logger.info(`Loaded ${label} field map with ${Object.keys(map).length} mappings.`);
        return map;
      }
    } catch (err) {
      logger.warn(`Could not parse ${mapPath}: ${err.message}`);
    }
  }

  logger.warn(`No field map found for objectId=${objectId}. Column names will use raw field keys.`);
  return {};
}

function escapeCsvHeaderCell(val) {
  if (val === null || val === undefined) return '""';
  const str = String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '""';
  if (typeof val === 'object') {
    val = JSON.stringify(val);
  }
  const str = String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Transforms raw Ontraport internal values (e.g. 550, 1, 0, * / *1432* / *)
 * into their human-readable labels for dropdowns, multi-selects, checkboxes, tags, and statuses.
 */
function formatCellValue(fieldKey, rawVal, fieldInfo) {
  if (fieldInfo?.type === 'company_name') {
    const id = String(rawVal ?? '').trim();
    if (!id || /^(0|null|undefined)$/i.test(id)) return 'null';
    if (!/^\d+$/.test(id)) return rawVal;
    const name = fieldInfo.options && Object.hasOwn(fieldInfo.options, id)
      ? String(fieldInfo.options[id] ?? '').trim() : '';
    return name || 'null';
  }
  if (rawVal === null || rawVal === undefined || rawVal === '') return '';

  const type = fieldInfo ? fieldInfo.type : '';
  const options = (fieldInfo && fieldInfo.options) ? fieldInfo.options : null;
  const strVal = String(rawVal).trim();
  const normalized = strVal.toLowerCase();

  // Parent options describe the related model, rather than value labels.
  if (type === 'parent') return rawVal;

  if (['fulldate', 'date', 'timestamp', 'datetime'].includes(type)) {
    return formatDateValue(rawVal, type);
  }

  // 1. Contact Tags (contact_cat)
  if (fieldKey === 'contact_cat') {
    let parts = [];
    if (strVal.includes('*/*')) {
      parts = strVal.split('*/*').map(p => p.trim()).filter(Boolean);
    } else if (strVal.includes(',')) {
      parts = strVal.split(',').map(p => p.trim()).filter(Boolean);
    } else if (strVal.includes(';')) {
      parts = strVal.split(';').map(p => p.trim()).filter(Boolean);
    } else {
      parts = [strVal];
    }
    const tagNames = parts.map(p => (tagMap[p] !== undefined ? tagMap[p] : p));
    return tagNames.join('; ');
  }

  // 2. Dropdown / Single Select
  if (options && options[strVal] !== undefined) {
    return options[strVal];
  }

  // Unselected dropdowns in Ontraport store "0"
  if (type === 'drop' && strVal === '0' && (!options || options['0'] === undefined)) {
    return '';
  }
  if (type === 'drop') {
    return options && Object.values(options).includes(strVal)
      ? strVal : `Unknown option (${strVal})`;
  }

  // 3. Multi-select (type: 'list')
  if (type === 'list' && options) {
    let values = rawVal;
    // API records may contain an array or a JSON-encoded array as well as
    // Ontraport's */* delimited representation.
    if (!Array.isArray(values) && strVal.startsWith('[')) {
      try { values = JSON.parse(strVal); } catch (_) {}
    }
    const parts = (Array.isArray(values) ? values : strVal.split(/\*\/\*|;|,/))
      .map(value => String(value).trim()).filter(Boolean)
      .filter(value => value !== '0' || Object.hasOwn(options, '0'));
    const labels = parts.map(p => Object.hasOwn(options, p) ? options[p]
      : Object.values(options).includes(p) ? p : `Unknown option (${p})`);
    return labels.join('; ');
  }

  // 4. Ontraport subscription status fields (also reported as checkboxes).
  if (fieldKey === 'bulk_mail') {
    // https://api.ontraport.com/doc/#the-contact-object
    const statusMap = { '0': 'Transactional Only', '1': 'Opted-in', '2': 'Double opt-in', '-2': 'Hard bounce', '-5': 'Under review' };
    return statusMap[strVal] || `Unknown status (${strVal})`;
  }
  if (fieldKey === 'bulk_sms') {
    const smsMap = { '0': 'One to one only', '1': 'Pending confirmation', '2': 'Opted-in', '-1': 'Hard bounced', '-3': 'Unsubscribed', '-5': 'Pending review' };
    return smsMap[strVal] || `Unknown status (${strVal})`;
  }

  // 5. Single Checkbox / Boolean
  if (type === 'check' || type === 'boolean' || type === 'bool') {
    if (strVal === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
      return 'Yes';
    }
    if (strVal === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
      return 'No';
    }
    return strVal;
  }

  return rawVal;
}

class MultiPartCsvStreamWriter {
  /**
   * @param {string|number} objectId
   * @param {number} numParts
   * @param {number|null} singlePartIndex - If set (1..numParts), only generate that single file
   */
  constructor(objectId, numParts = 3, singlePartIndex = null) {
    this.objectId        = objectId;
    this.numParts        = numParts;
    this.singlePartIndex = singlePartIndex;
    this.timestamp       = new Date().toISOString().replace(/:/g, '-').replace(/\..+/, '');
    this.objectName      = getObjectName(objectId);  // e.g. "Contact"

    this.allDiscoveredFields = [];
    this.fieldIndexMap       = new Map();
    this.totalRecordsWritten = 0;

    this.tempJsonlPath = path.join(EXPORTS_DIR, `temp_${this.objectName}_${this.timestamp}.jsonl`);
    this.tempStream    = fs.createWriteStream(this.tempJsonlPath, { flags: 'w', encoding: 'utf8' });
  }

  /** Build a filename like export_Contact_2026-11-20T10-06-15_part1_of_3.csv */
  _filename(partNum) {
    if (this.numParts > 1) {
      return `export_${this.objectName}_${this.timestamp}_part${partNum}_of_${this.numParts}.csv`;
    }
    return `export_${this.objectName}_${this.timestamp}.csv`;
  }

  writeBatch(batchRecords) {
    if (!batchRecords || batchRecords.length === 0) return;

    for (let i = 0; i < batchRecords.length; i++) {
      const rec = batchRecords[i];
      for (const k of Object.keys(rec)) {
        // Skip numeric sub-object keys (e.g. "1", "2.id")
        if (!/^\d+(\.|$)/.test(k) && !this.fieldIndexMap.has(k)) {
          this.fieldIndexMap.set(k, this.allDiscoveredFields.length);
          this.allDiscoveredFields.push(k);
        }
      }
      this.tempStream.write(JSON.stringify(rec) + '\n');
      this.totalRecordsWritten++;
    }
  }

  async finalize() {
    await new Promise((resolve) => this.tempStream.end(resolve));

    if (this.totalRecordsWritten === 0) {
      if (fs.existsSync(this.tempJsonlPath)) fs.unlinkSync(this.tempJsonlPath);
      return [];
    }

    // Refresh configurations
    loadObjectTypes();
    const fieldMetaList = loadFieldMetadata(this.objectId);
    const flatFieldMap  = loadFieldMap(this.objectId);
    const fullOptions   = loadFieldOptions(this.objectId);

    const finalFields   = [];
    const finalSections = [];
    const finalAliases  = [];
    const fieldSet      = new Set(this.allDiscoveredFields);

    if (fieldMetaList && fieldMetaList.length > 0) {
      // 1. Check if 'id' is in metadata; if not and discovered, place it first under 'System Information'
      const hasIdInMeta = fieldMetaList.some(f => f.field === 'id');
      if (!hasIdInMeta && fieldSet.has('id')) {
        finalFields.push('id');
        finalSections.push('System Information');
        finalAliases.push(getFieldLabel(flatFieldMap, 'id') || 'ID');
        fieldSet.delete('id');
      }

      // 2. Add all fields from fieldMetaList in their native section-grouped order
      const seen = new Set(finalFields);
      for (const item of fieldMetaList) {
        if (!seen.has(item.field)) {
          seen.add(item.field);
          finalFields.push(item.field);
          finalSections.push(item.section || 'General Information');
          finalAliases.push(item.alias || getFieldLabel(flatFieldMap, item.field) || item.field);
          fieldSet.delete(item.field);
        }
      }

      // Note: Extra discovered fields not listed in fieldMetaList are intentionally
      // omitted so the export contains ONLY the fields configured in field_maps / field_meta.
    } else {
      // Fallback: standard priority keys + flat dictionary
      const priorityKeys = [
        'id', 'first_name', 'firstname', 'last_name', 'lastname', 'email', 'office_phone', 'cell_phone',
        'company', 'address', 'address2', 'city', 'state', 'zip', 'country',
        'owner', 'status', 'contact_id', 'subject', 'type',
        'date_added', 'date_modified', 'date_assigned', 'date_due', 'date_complete'
      ];

      for (const pk of priorityKeys) {
        if (fieldSet.has(pk)) {
          finalFields.push(pk);
          finalSections.push('Contact Information');
          finalAliases.push(getFieldLabel(flatFieldMap, pk) || pk);
          fieldSet.delete(pk);
        }
      }
      for (const rem of fieldSet) {
        finalFields.push(rem);
        finalSections.push('General Information');
        finalAliases.push(getFieldLabel(flatFieldMap, rem) || rem);
      }
    }

    // Build lookup map for type and options for every output column
    const fieldInfoMap = new Map();
    for (const f of finalFields) {
      let info = null;
      if (fieldMetaList) {
        info = fieldMetaList.find(m => m.field === f);
      }
      if (!info && flatFieldMap && typeof flatFieldMap[f] === 'object' && flatFieldMap[f] !== null) {
        info = flatFieldMap[f];
      }
      const full = fullOptions[f];
      const type = (info && info.type) || (full && full.type) || '';
      const options = (info && info.options) || (full && full.options) || null;
      fieldInfoMap.set(f, { type, options });
    }

    // Resolve the two contact company columns in place without adding columns.
    const companyFields = String(this.objectId) === '0'
      ? ['company', 'f2397'].filter(field => {
        const info = fieldInfoMap.get(field);
        return info?.type === 'parent' && String(info.options?.model) === '150';
      }) : [];
    if (companyFields.length) {
      const companyNames = Object.create(null);
      await fetchAllRecordsStream(150, {
        onBatch: records => {
          for (const record of records) {
            if (record.id != null && record.name != null) {
              companyNames[String(record.id)] = record.name;
            }
          }
        },
      });
      for (const field of companyFields) {
        fieldInfoMap.set(field, { type: 'company_name', options: companyNames });
      }
    }

    // Save discovered field names as a reference file
    try {
      const refPath = path.join(EXPORTS_DIR, `discovered_fields_${this.objectName}.json`);
      fs.writeFileSync(refPath, JSON.stringify(finalFields, null, 2), 'utf8');
      logger.info(`Discovered field list saved: ${refPath}`);
    } catch (e) {}

    // Prepare 2-row section-grouped headers
    const sectionLine = finalSections.map(s => escapeCsvHeaderCell(s)).join(',') + '\r\n';
    const aliasLine   = finalAliases.map(a => escapeCsvHeaderCell(a)).join(',') + '\r\n';
    const twoRowHeaders = sectionLine + aliasLine;

    // Distinct sections summary for logging
    const uniqueSections = [...new Set(finalSections)];
    logger.info(`Finalizing ${this.objectName} CSV export: ${this.totalRecordsWritten.toLocaleString()} records × ${finalFields.length} columns grouped across ${uniqueSections.length} sections.`);

    const readStream = fs.createReadStream(this.tempJsonlPath, { encoding: 'utf8' });
    const rl         = readline.createInterface({ input: readStream, crlfDelay: Infinity });

    // ── Mode A: Single isolated part ─────────────────────────────────────────
    if (this.singlePartIndex !== null) {
      const filename = this._filename(this.singlePartIndex);
      const filepath = path.join(EXPORTS_DIR, filename);
      const outStream = fs.createWriteStream(filepath, { encoding: 'utf8' });

      // Prepend UTF-8 BOM + 2-row header (Row 1: Section, Row 2: Field)
      outStream.write('\uFEFF' + twoRowHeaders);

      let count = 0;
      for await (const line of rl) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        outStream.write(finalFields.map(f => {
          const val = formatCellValue(f, rec[f], fieldInfoMap.get(f));
          return escapeCsvCell(val);
        }).join(',') + '\r\n');
        count++;
      }
      await new Promise(res => outStream.end(res));

      try { if (fs.existsSync(this.tempJsonlPath)) fs.unlinkSync(this.tempJsonlPath); } catch (e) {}

      logger.info(`💾 Generated section-segmented part file: ${filename} (${count.toLocaleString()} records)`);
      return [{ part: this.singlePartIndex, totalParts: this.numParts, filename, filepath, count }];
    }

    // ── Mode B: Split all records into numParts ───────────────────────────────
    const recordsPerPart = Math.ceil(this.totalRecordsWritten / this.numParts);
    const resultFiles    = [];

    let currentPart      = 1;
    let currentPartCount = 0;
    let currentFileStream = null;
    let currentFilename  = '';
    let currentFilepath  = '';

    const startNewPart = (partNum) => {
      if (currentFileStream) currentFileStream.end();
      currentFilename   = this._filename(partNum);
      currentFilepath   = path.join(EXPORTS_DIR, currentFilename);
      currentFileStream = fs.createWriteStream(currentFilepath, { encoding: 'utf8' });

      // Prepend UTF-8 BOM + 2-row header (Row 1: Section, Row 2: Field)
      currentFileStream.write('\uFEFF' + twoRowHeaders);
      currentPartCount = 0;

      resultFiles.push({ part: partNum, totalParts: this.numParts, filename: currentFilename, filepath: currentFilepath, count: 0 });
    };

    startNewPart(currentPart);

    for await (const line of rl) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);

      if (this.numParts > 1 && currentPartCount >= recordsPerPart && currentPart < this.numParts) {
        currentPart++;
        startNewPart(currentPart);
      }

      currentFileStream.write(finalFields.map(f => {
        const val = formatCellValue(f, rec[f], fieldInfoMap.get(f));
        return escapeCsvCell(val);
      }).join(',') + '\r\n');
      currentPartCount++;
      resultFiles[resultFiles.length - 1].count = currentPartCount;
    }

    if (currentFileStream) {
      await new Promise(resolve => currentFileStream.end(resolve));
    }

    try { if (fs.existsSync(this.tempJsonlPath)) fs.unlinkSync(this.tempJsonlPath); } catch (e) {}

    for (const f of resultFiles) {
      logger.info(`💾 Generated CSV: ${f.filename} (${f.count.toLocaleString()} records)`);
    }

    return resultFiles;
  }
}

module.exports = {
  MultiPartCsvStreamWriter,
  EXPORTS_DIR,
  getObjectName,
  loadFieldMetadata,
  loadFieldMap,
  formatCellValue,
};
