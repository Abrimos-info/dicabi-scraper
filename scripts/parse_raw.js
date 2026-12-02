#!/usr/bin/env node
/**
 * Turn raw report text into the scraper's output format.
 * Reads NDJSON lines {id, text} or {id, message} or {id, error} on stdin
 * (as written by scripts/scrapling_probe.py) and writes the same NDJSON
 * as scraper.js / batch.js. Error lines pass through unchanged.
 */
const readline = require('readline');
const { buildOutput } = require('../lib/dicabi');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  let out;
  if (r.error) out = r;
  else if (r.message) out = { id: r.id, idType: 'NIT', properties: [], message: r.message };
  else out = buildOutput(r.id, r.text);
  if (r.scrapedAt && !r.error) out.scrapedAt = r.scrapedAt;
  process.stdout.write(JSON.stringify(out) + '\n');
});
