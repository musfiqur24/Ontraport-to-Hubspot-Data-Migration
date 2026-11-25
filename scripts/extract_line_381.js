'use strict';

const fs = require('fs');
const readline = require('readline');

const transcriptPath = 'C:/Users/musfi/.gemini/antigravity/brain/0ca59af7-6f21-41a6-b82b-2af62f6b8012/.system_generated/logs/transcript_full.jsonl';
const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

let lineNum = 0;
rl.on('line', (line) => {
  lineNum++;
  if (lineNum === 381) {
    fs.writeFileSync('g:/HubXpert/NODE (BACKEND)/ontraport_integration/scripts/raw_line_381.txt', line, 'utf8');
    console.log('Saved line 381. Length:', line.length);
  }
});
