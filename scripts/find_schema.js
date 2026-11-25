'use strict';

const fs = require('fs');
const readline = require('readline');

const transcriptPath = 'C:/Users/musfi/.gemini/antigravity/brain/0ca59af7-6f21-41a6-b82b-2af62f6b8012/.system_generated/logs/transcript_full.jsonl';
const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

let lineNum = 0;
rl.on('line', (line) => {
  lineNum++;
  if (line.includes('Contact Information') && line.includes('options')) {
    console.log('Match at line:', lineNum, 'Length:', line.length);
  }
});
