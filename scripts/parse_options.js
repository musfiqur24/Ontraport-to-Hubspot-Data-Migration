'use strict';

const fs = require('fs');
const line = fs.readFileSync('g:/HubXpert/NODE (BACKEND)/ontraport_integration/scripts/raw_line_381.txt', 'utf8');

const parsed = JSON.parse(line);
const text = parsed.content;

// Match fields and options in text
// e.g. "field": "f3171", ..., "options": "[...]"
const fieldRegex = /"field"\s*:\s*"([^"]+)"[\s\S]*?"type"\s*:\s*"([^"]+)"[\s\S]*?"options"\s*:\s*("(?:\\.|[^"\\])*"|null|\[[\s\S]*?\])/g;

const optionsMap = {};

// Let's use a simpler approach: find all occurrences of "field": "..." and extract until the next "field": or "manual_description"
const parts = text.split(/"id"\s*:\s*\d+/);
console.log('Total field blocks by id split:', parts.length);

for (const p of parts) {
  const fieldMatch = /"field"\s*:\s*"([^"]+)"/.exec(p);
  const typeMatch = /"type"\s*:\s*"([^"]+)"/.exec(p);
  const aliasMatch = /"alias"\s*:\s*"([^"]+)"/.exec(p);
  const optionsMatch = /"options"\s*:\s*("(?:\\.|[^"\\])*"|\[[\s\S]*?\]|null)/.exec(p);

  if (fieldMatch && typeMatch) {
    const fieldKey = fieldMatch[1];
    const type = typeMatch[1];
    const alias = aliasMatch ? aliasMatch[1] : fieldKey;
    const rawOptions = optionsMatch ? optionsMatch[1] : null;

    if (rawOptions && rawOptions !== 'null') {
      try {
        let unquoted = rawOptions;
        if (unquoted.startsWith('"') && unquoted.endsWith('"')) {
          unquoted = JSON.parse(unquoted);
        }
        let parsedOpts = unquoted;
        if (typeof unquoted === 'string') {
          parsedOpts = JSON.parse(unquoted);
        }

        const valueToLabel = {};
        if (Array.isArray(parsedOpts)) {
          for (const opt of parsedOpts) {
            if (opt && opt.value !== undefined && opt.label !== undefined) {
              valueToLabel[String(opt.value)] = opt.label;
            }
          }
        } else if (parsedOpts && typeof parsedOpts === 'object') {
          for (const [k, v] of Object.entries(parsedOpts)) {
            valueToLabel[String(k)] = (typeof v === 'object' && v.label) ? v.label : String(v);
          }
        }

        if (Object.keys(valueToLabel).length > 0) {
          optionsMap[fieldKey] = {
            alias,
            type,
            options: valueToLabel
          };
        }
      } catch (e) {
        // failed parse
      }
    }
  }
}

console.log('Total fields with options extracted:', Object.keys(optionsMap).length);
console.log('Sample dropdown/checkbox options:');
const sampleKeys = Object.keys(optionsMap).slice(0, 10);
for (const k of sampleKeys) {
  console.log(k, optionsMap[k].alias, '->', optionsMap[k].options);
}

fs.writeFileSync('g:/HubXpert/NODE (BACKEND)/ontraport_integration/config/field_options_0.json', JSON.stringify(optionsMap, null, 2), 'utf8');
console.log('Saved to config/field_options_0.json');
