'use strict';

/**
 * Creates the key pair that signs updates:
 *   node scripts/update-key.js <file for the private key, outside the project>
 * It writes the private key to that file and adds the public key to server/update-signature.js.
 * It never prints the private key and never replaces an existing one.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !path.relative(root, target).startsWith('..') && !path.isAbsolute(path.relative(root, target))) {
  console.error('Give a file outside the project, so the private key can never be committed.');
  process.exit(1);
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });

const signatureFile = path.join(root, 'server', 'update-signature.js');
const der = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const source = fs.readFileSync(signatureFile, 'utf8');
fs.writeFileSync(signatureFile, source.replace(/TRUSTED_UPDATE_KEYS = \[([^\]]*)\]/, (_m, keys) => `TRUSTED_UPDATE_KEYS = [${keys.trim() ? `${keys.trim().replace(/,$/, '')}, ` : ''}'${der}']`));
console.log(`Private key: ${target}`);
console.log(`Public key added to server/update-signature.js: ${der}`);
