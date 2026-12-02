#!/usr/bin/env node

const { launchBrowser, queryNit, normalizeNit, validateNit } = require('./lib/dicabi');

let taxId = process.argv[2];

if (!taxId) {
  process.stderr.write('Usage: node scraper.js <tax-id>\n');
  process.stderr.write('Example: node scraper.js 3737204-1\n');
  process.exit(1);
}

if (!taxId.includes('-')) {
  taxId = normalizeNit(taxId);
  process.stderr.write(`NIT normalized to: ${taxId}\n`);
}

if (!validateNit(taxId)) {
  process.stderr.write(`Error: Invalid NIT "${taxId}" (check digit does not match).\n`);
  process.exit(1);
}

async function main() {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const output = await queryNit(page, taxId);
    process.stdout.write(JSON.stringify(output) + '\n');
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
