'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');

async function run() {
  const apiKey = process.env.ONTRAPORT_API_KEY;
  const appId  = process.env.ONTRAPORT_APP_ID;

  const client = axios.create({
    baseURL: 'https://api.ontraport.com/1',
    headers: {
      'Api-Key': apiKey,
      'Api-Appid': appId,
      'Content-Type': 'application/json',
    },
    timeout: 30000,
  });

  console.log('Fetching live /objects/fieldeditor?objectID=0...');
  const res = await client.get('/objects/fieldeditor', { params: { objectID: 0 } });
  const data = res.data?.data ?? {};

  const fullFieldOptions = {};
  let totalFields = 0;

  for (const [, section] of Object.entries(data)) {
    if (!section || !Array.isArray(section.fields)) continue;
    for (const row of section.fields) {
      const rowArr = Array.isArray(row) ? row : [row];
      for (const f of rowArr) {
        if (!f || !f.field) continue;
        totalFields++;

        let optionsMap = null;
        if (f.options) {
          let opts = f.options;
          if (typeof opts === 'string') {
            try { opts = JSON.parse(opts); } catch (e) {}
          }
          if (typeof opts === 'string') {
            try { opts = JSON.parse(opts); } catch (e) {}
          }

          if (Array.isArray(opts)) {
            optionsMap = {};
            for (const item of opts) {
              if (item && item.value !== undefined) {
                optionsMap[String(item.value)] = item.label !== undefined ? item.label : String(item.value);
              }
            }
          } else if (opts && typeof opts === 'object') {
            optionsMap = {};
            for (const [k, v] of Object.entries(opts)) {
              optionsMap[String(k)] = (typeof v === 'object' && v && v.label !== undefined) ? v.label : String(v);
            }
          }
        }

        fullFieldOptions[f.field] = {
          alias: f.alias || f.field,
          type: f.type || '',
          section: section.name || '',
          options: optionsMap
        };
      }
    }
  }

  console.log(`Processed ${totalFields} fields from live API.`);
  const fieldsWithOptions = Object.values(fullFieldOptions).filter(f => f.options && Object.keys(f.options).length > 0);
  console.log(`Fields with mapped options: ${fieldsWithOptions.length}`);

  const outPath = path.join(__dirname, '..', 'config', 'field_options_0.json');
  fs.writeFileSync(outPath, JSON.stringify(fullFieldOptions, null, 2), 'utf8');
  console.log(`Saved full field options to ${outPath}`);
}

run().catch(console.error);
