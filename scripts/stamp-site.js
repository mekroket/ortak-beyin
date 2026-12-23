'use strict';

// Adds ?v=<hash of the file> to every local .js and .css link in the website's HTML pages. The host lets browsers
// keep those files for a week, so without it a visitor gets a new page with last week's script.
// Run `node scripts/stamp-site.js` after changing a .js or .css file in hosting-php (a test fails if you forget).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SITE = path.join(__dirname, '..', 'hosting-php');

/** The pages whose links are out of date, as [file name, corrected text]. */
function outdatedPages(site = SITE) {
  const version = (name) => {
    const text = fs.readFileSync(path.join(site, name), 'utf8').replace(/\r\n/g, '\n');
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);
  };
  return fs.readdirSync(site).filter((f) => f.endsWith('.html')).flatMap((page) => {
    const before = fs.readFileSync(path.join(site, page), 'utf8');
    const after = before.replace(/((?:src|href)="\/)([\w-]+\.(?:js|css))(?:\?v=\w+)?"/g, (_, start, name) => `${start}${name}?v=${version(name)}"`);
    return after === before ? [] : [[page, after]];
  });
}

if (require.main === module) {
  for (const [page, text] of outdatedPages()) {
    fs.writeFileSync(path.join(SITE, page), text);
    console.log(`updated ${page}`);
  }
}

module.exports = { outdatedPages };
