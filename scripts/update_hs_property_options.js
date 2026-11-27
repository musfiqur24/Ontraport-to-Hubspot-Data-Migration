'use strict';

/**
 * update_hs_property_options.js
 *
 * Updates HubSpot Contact property dropdown option values using
 * real option labels from Ontraport's field definitions.
 *
 * - For custom enumeration props: updates existing options to real Ontraport labels.
 * - For string/text props mapped to Ontraport drop/list: converts to enumeration + sets options.
 * - Skips: automations, contact_tags, owner, partner_program (relational/subscription types).
 */

require('dotenv').config();
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;
const BASE_URL = 'https://api.hubapi.com/crm/v3/properties/contacts';

// Properties to skip (relational / subscription types — no real option labels)
const SKIP_PROPS = new Set(['automations', 'contact_tags', 'owner', 'partner_program']);

// Delay between PATCH requests (ms) to respect HubSpot rate limits
const DELAY_MS = 250;

// ----- Helpers ---------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Convert an Ontraport label to a HubSpot-safe option value slug.
 * Must be: lowercase, alphanumeric + underscore only, no leading/trailing underscores.
 */
function slugify(label) {
  return String(label)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 128); // HS max value length safety
}

/**
 * Build a HubSpot options array from an Ontraport options map { valueId: label }.
 * Deduplicates slugified values.
 */
function buildOptions(ontraOptions) {
  const seen = new Set();
  const result = [];
  let order = 0;
  for (const [, label] of Object.entries(ontraOptions)) {
    if (!label || typeof label !== 'string' || !label.trim()) continue;
    const slug = slugify(label.trim());
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    result.push({
      label: label.trim(),
      value: slug,
      displayOrder: order++,
      hidden: false,
    });
  }
  return result;
}

// ----- Main ------------------------------------------------------------------

async function main() {
  if (!TOKEN) {
    console.error('ERROR: HUBSPOT_ACCESS_TOKEN is not set in .env');
    process.exit(1);
  }

  // Load config files
  const fieldMap = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'config', 'field_maps', '0.json'), 'utf8')
  );
  const fullOpts = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'config', 'field_options_0.json'), 'utf8')
  );

  // Build Ontraport lookup by lowercase alias
  const ontraByAlias = new Map();
  for (const [key, val] of Object.entries(fullOpts)) {
    if (val && val.alias) {
      const lower = val.alias.trim().toLowerCase();
      if (!ontraByAlias.has(lower)) {
        ontraByAlias.set(lower, { key, ...val });
      }
    }
  }
  // Also include field_maps/0.json (may have additional aliases)
  for (const [key, val] of Object.entries(fieldMap)) {
    if (val && val.alias) {
      const lower = val.alias.trim().toLowerCase();
      if (!ontraByAlias.has(lower)) {
        ontraByAlias.set(lower, { key, ...val });
      }
    }
  }

  // Fetch all HubSpot contact properties
  console.log('Fetching HubSpot contact properties...');
  const hsRes = await axios.get(BASE_URL, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    params: { limit: 1000 },
  });
  const hsProps = hsRes.data.results || [];
  console.log(`  Total HubSpot properties: ${hsProps.length}`);

  // Filter to custom properties only
  const customProps = hsProps.filter(p => !p.hubspotDefined);
  console.log(`  Custom HubSpot properties: ${customProps.length}`);

  const enumProps = customProps.filter(p => p.type === 'enumeration');
  const otherProps = customProps.filter(p => p.type !== 'enumeration');

  console.log(`  Custom enumeration props: ${enumProps.length}`);
  console.log(`  Other custom props:       ${otherProps.length}`);

  // Track stats
  const stats = {
    updated: [],
    skipped: [],
    noMatch: [],
    noOptions: [],
    failed: [],
    converted: [],
  };

  // ---- PASS 1: Update existing enumeration properties -----------------------
  console.log('\n=== PASS 1: Updating custom enumeration properties ===\n');

  for (const prop of enumProps) {
    const propName = prop.name;
    const propLabel = (prop.label || '').trim().toLowerCase();

    if (SKIP_PROPS.has(propName)) {
      console.log(`  SKIP  [${propName}] — in skip list`);
      stats.skipped.push(propName);
      continue;
    }

    const match = ontraByAlias.get(propLabel);
    if (!match) {
      console.log(`  NO MATCH  [${propName}] "${prop.label}" — no Ontraport alias match`);
      stats.noMatch.push(propName);
      continue;
    }

    // Skip subscription / parent types
    if (['subscription', 'parent'].includes(match.type)) {
      console.log(`  SKIP  [${propName}] — Ontraport type "${match.type}" (relational)`);
      stats.skipped.push(propName);
      continue;
    }

    if (!match.options || Object.keys(match.options).length === 0) {
      console.log(`  NO OPTIONS  [${propName}] — Ontraport field has no options`);
      stats.noOptions.push(propName);
      continue;
    }

    const newOptions = buildOptions(match.options);
    if (newOptions.length === 0) {
      console.log(`  NO OPTIONS  [${propName}] — all options were blank/invalid`);
      stats.noOptions.push(propName);
      continue;
    }

    console.log(`  UPDATE [${propName}] "${prop.label}" → ${newOptions.length} options: ${newOptions.map(o => o.label).join(' | ')}`);

    try {
      await axios.patch(
        `${BASE_URL}/${propName}`,
        { options: newOptions },
        { headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }
      );
      console.log(`    ✓ Updated successfully`);
      stats.updated.push(propName);
    } catch (err) {
      const errMsg = err.response?.data?.message || err.message;
      console.error(`    ✗ FAILED: ${errMsg}`);
      stats.failed.push({ propName, error: errMsg });
    }

    await sleep(DELAY_MS);
  }

  // ---- PASS 2: Convert string/text props that should be enumeration ---------
  console.log('\n=== PASS 2: Converting string/text props to enumeration ===\n');

  for (const prop of otherProps) {
    const propName = prop.name;
    const propLabel = (prop.label || '').trim().toLowerCase();

    if (SKIP_PROPS.has(propName)) {
      stats.skipped.push(propName);
      continue;
    }

    const match = ontraByAlias.get(propLabel);
    if (!match) continue; // No Ontraport match — skip silently

    // Only convert if Ontraport type is drop or list
    if (!['drop', 'list'].includes(match.type)) continue;

    if (!match.options || Object.keys(match.options).length === 0) {
      console.log(`  NO OPTIONS  [${propName}] "${prop.label}" (${match.type}) — skipping conversion`);
      stats.noOptions.push(propName);
      continue;
    }

    const newOptions = buildOptions(match.options);
    if (newOptions.length === 0) {
      console.log(`  NO OPTIONS  [${propName}] — all options were blank/invalid`);
      stats.noOptions.push(propName);
      continue;
    }

    // list → checkbox (multi-select), drop → select
    const fieldType = match.type === 'list' ? 'checkbox' : 'select';

    console.log(`  CONVERT [${propName}] "${prop.label}" ${prop.type}→enumeration (fieldType=${fieldType}) → ${newOptions.length} options`);

    try {
      await axios.patch(
        `${BASE_URL}/${propName}`,
        {
          type: 'enumeration',
          fieldType,
          options: newOptions,
        },
        { headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }
      );
      console.log(`    ✓ Converted & updated successfully`);
      stats.converted.push(propName);
    } catch (err) {
      const errMsg = err.response?.data?.message || err.message;
      console.error(`    ✗ FAILED: ${errMsg}`);
      stats.failed.push({ propName, error: errMsg });
    }

    await sleep(DELAY_MS);
  }

  // ---- Final Report ---------------------------------------------------------
  console.log('\n╔══════════════════════════════════════════════╗');
  console.log('║            FINAL REPORT                      ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log(`  ✓ Updated  (enum options):     ${stats.updated.length}`);
  if (stats.updated.length) console.log(`    ${stats.updated.join(', ')}`);
  console.log(`  ✓ Converted (string→enum):     ${stats.converted.length}`);
  if (stats.converted.length) console.log(`    ${stats.converted.join(', ')}`);
  console.log(`  ⊘ Skipped  (relational/list):  ${stats.skipped.length}`);
  if (stats.skipped.length) console.log(`    ${stats.skipped.join(', ')}`);
  console.log(`  ? No match in Ontraport:       ${stats.noMatch.length}`);
  if (stats.noMatch.length) console.log(`    ${stats.noMatch.join(', ')}`);
  console.log(`  ? No options available:        ${stats.noOptions.length}`);
  if (stats.noOptions.length) console.log(`    ${stats.noOptions.join(', ')}`);
  console.log(`  ✗ Failed:                      ${stats.failed.length}`);
  if (stats.failed.length) {
    for (const f of stats.failed) {
      console.log(`    [${f.propName}]: ${f.error}`);
    }
  }
  console.log('');
}

main().catch(e => {
  console.error('Fatal error:', e.response?.status, e.response?.data || e.message);
  process.exit(1);
});
