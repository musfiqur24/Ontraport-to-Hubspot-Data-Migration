'use strict';

/**
 * scripts/export_contacts.js
 *
 * Dedicated CLI script to export Ontraport Contacts (objectId=0)
 * directly to CSV without hitting browser HTTP timeouts.
 *
 * Usage:
 *   node scripts/export_contacts.js                  # Exports Part 1 (0 to 30,000)
 *   node scripts/export_contacts.js --part 1         # Part 1 (0 to 30,000)
 *   node scripts/export_contacts.js --part 2         # Part 2 (30,000 to 60,000)
 *   node scripts/export_contacts.js --part 3         # Part 3 (60,000 to 90,000+)
 *   node scripts/export_contacts.js --all            # All contacts
 *   node scripts/export_contacts.js --all --batches 3 # All contacts in exactly 3 files
 */

require('dotenv').config();
const path = require('path');
const { fetchAllRecordsStream, fetchObjectCount } = require('../src/ontraport');
const { MultiPartCsvStreamWriter } = require('../src/csvStreamHelper');

const DEFAULT_PART_SIZE = parseInt(process.env.EXPORT_PART_SIZE, 10) || 30000;

async function main() {
  const args = process.argv.slice(2);
  let requestedPart = 1;
  let isAll = false;
  let batches = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--part' && args[i + 1]) {
      requestedPart = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--all') {
      isAll = true;
    } else if (args[i] === '--batches') {
      batches = Number(args[++i]);
      if (!Number.isInteger(batches) || batches < 1) {
        throw new Error('--batches must be a positive integer');
      }
    }
  }
  if (batches !== null && !isAll) throw new Error('--batches requires --all');

  const objectId = 0;
  console.log('\n======================================================');
  console.log('       ONTRAPORT CONTACTS CSV EXPORTER (CLI)          ');
  console.log('======================================================\n');

  console.log('Checking total contacts count in Ontraport...');
  const totalCount = await fetchObjectCount(objectId);
  console.log(`Total contacts in Ontraport: ${totalCount.toLocaleString()}\n`);

  let offsetStart = 0;
  let maxRecords = isAll ? totalCount : DEFAULT_PART_SIZE;
  let numParts = batches ?? Math.ceil(totalCount / DEFAULT_PART_SIZE);

  if (!isAll) {
    offsetStart = (requestedPart - 1) * DEFAULT_PART_SIZE;
    console.log(`Target: PART ${requestedPart} of ${numParts}`);
    console.log(`Record Range: ${offsetStart.toLocaleString()} to ${(offsetStart + maxRecords).toLocaleString()}`);
  } else {
    console.log(`Target: ALL CONTACTS (${totalCount.toLocaleString()} records)`);
  }

  console.log('Starting streaming export...\n');

  const writer = new MultiPartCsvStreamWriter(objectId, numParts, isAll ? null : requestedPart);
  const startTime = Date.now();

  let lastLoggedPercent = -1;

  const result = await fetchAllRecordsStream(objectId, {
    offsetStart,
    maxRecords,
    onBatch: (batch, totalFetchedSoFar) => {
      writer.writeBatch(batch);
      const target = Math.min(maxRecords, totalCount - offsetStart);
      const percent = Math.min(100, Math.floor((totalFetchedSoFar / target) * 100));
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
      const rate = (totalFetchedSoFar / Math.max((Date.now() - startTime) / 1000, 1)).toFixed(1);

      if (percent !== lastLoggedPercent && percent % 5 === 0) {
        lastLoggedPercent = percent;
        console.log(`[${percent}%] Fetched ${totalFetchedSoFar.toLocaleString()} / ${target.toLocaleString()} records (${elapsed}s elapsed, ~${rate} rec/s)`);
      }
    }
  });

  console.log(`\nFinalizing CSV generation across 427 columns...`);
  const splitFiles = await writer.finalize();

  const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log('\n======================================================');
  console.log('                 EXPORT COMPLETE!                     ');
  console.log('======================================================');
  console.log(`Total records written: ${result.totalFetched.toLocaleString()}`);
  console.log(`Total time taken:      ${totalTime}s`);
  console.log(`Generated files:`);
  for (const f of splitFiles) {
    console.log(`  - ${f.filename} (${f.count.toLocaleString()} rows)`);
    console.log(`    Location: ${f.filepath}`);
  }
  console.log('======================================================\n');
}

main().catch(err => {
  console.error('\n[FATAL ERROR] Export failed:', err.message);
  process.exit(1);
});
