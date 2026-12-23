'use strict';

/**
 * Updates are signed with an Ed25519 key that is not on the website. Someone who takes over
 * the site can replace the files and the manifest, but cannot sign them, so installed copies refuse them.
 *
 * The private key lives in the GitHub secret OMNIBASE_UPDATE_SIGNING_KEY and in the owner's backup
 * (see scripts/update-key.js). To change keys, ship a version that lists both, then drop the old one.
 */
const crypto = require('node:crypto');

/** Base64 of the public keys (SPKI DER) that installed copies trust */
const TRUSTED_UPDATE_KEYS = ['MCowBQYDK2VwAyEAnZQRNJpvVvZG3BEuxiWqsL2dKfBzRy1i+mIkELqAEQk='];

/** Exactly what is signed: everything the updater acts on, in a fixed order */
function signedText(manifest) {
  const { mac = {}, windows = {} } = manifest.platforms || {};
  const fields = [
    'omnibase-update-v1',
    manifest.version,
    manifest.builtAt,
    mac.filename,
    mac.sha256,
    windows.appZipFilename,
    windows.appZipSha256,
    windows.filename,
    windows.sha256,
  ];
  if (fields.some((f) => typeof f !== 'string' || !f || /[\r\n]/.test(f))) throw new Error('Manifest is incomplete, it cannot be signed');
  return Buffer.from(fields.join('\n'), 'utf8');
}

function signManifest(manifest, privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The update signing key must be Ed25519');
  return crypto.sign(null, signedText(manifest), key).toString('base64');
}

/** True only when one of the trusted keys signed this manifest */
function verifyManifest(manifest, trustedKeys = TRUSTED_UPDATE_KEYS) {
  try {
    const text = signedText(manifest);
    const signature = Buffer.from(String(manifest.signature || ''), 'base64');
    if (signature.length !== 64) return false;
    return trustedKeys.some((der) => crypto.verify(null, text, crypto.createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' }), signature));
  } catch {
    return false;
  }
}

module.exports = { TRUSTED_UPDATE_KEYS, signManifest, verifyManifest };
