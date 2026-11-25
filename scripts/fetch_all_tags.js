'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');

async function run() {
  const client = axios.create({
    baseURL: 'https://api.ontraport.com/1',
    headers: {
      'Api-Key': process.env.ONTRAPORT_API_KEY,
      'Api-Appid': process.env.ONTRAPORT_APP_ID,
    },
    timeout: 30000,
  });

  console.log('Fetching all tags from Ontraport...');
  let start = 0;
  const range = 50;
  const tagMap = {};

  while (true) {
    const res = await client.get('/objects', {
      params: { objectID: 14, start, range }
    });
    const items = res.data?.data ?? [];
    if (!Array.isArray(items) || items.length === 0) break;

    for (const item of items) {
      if (item && item.tag_id && item.tag_name) {
        tagMap[String(item.tag_id)] = item.tag_name;
      }
    }

    if (items.length < range) break;
    start += range;
  }

  const outPath = path.join(__dirname, '..', 'config', 'tag_map.json');
  fs.writeFileSync(outPath, JSON.stringify(tagMap, null, 2), 'utf8');
  console.log(`Saved ${Object.keys(tagMap).length} tags to ${outPath}`);
}

run().catch(console.error);
