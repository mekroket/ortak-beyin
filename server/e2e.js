/*
 * OmniBase end-to-end encryption for the cloud backup.
 *
 * The same file runs in the desktop app (Node 22, require) and in the web vault
 * (browser, window.OmniE2E). hosting-php/e2e.js must stay a byte-for-byte copy;
 * a test checks it.
 *
 * - The passphrase never leaves the device. PBKDF2-SHA256 (600,000 iterations,
 *   random 16-byte salt) turns it into a 256-bit key.
 * - Each text field is sealed with AES-256-GCM and a fresh 12-byte IV:
 *   "obenc:v1:" + base64(iv || ciphertext || tag).
 * - The server keeps the salt and a "check" value (a known text, encrypted) so
 *   other devices can tell a wrong passphrase from a right one. It cannot
 *   decrypt anything with them.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OmniE2E = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PREFIX = 'obenc:v1:';
  var CHECK_TEXT = 'omnibase-e2e-check';
  var DEFAULT_ITERATIONS = 600000;
  var subtle = globalThis.crypto.subtle;
  var textEncoder = new TextEncoder();
  var textDecoder = new TextDecoder();

  // Fields that hold the user's own words, per snapshot section. Ids, paths,
  // slugs, project names, timestamps and AI source names stay readable so the
  // server can merge and list items.
  var SNAPSHOT_FIELDS = {
    projects: ['description', 'keywords_json'],
    notes: ['title', 'content'],
    facts: ['fact_key', 'value'],
    conversations: ['title', 'summary'],
    codeDecisions: ['title', 'rationale', 'files_json'],
    codeCheckpoints: ['summary', 'completed_json', 'next_steps_json', 'changed_files_json', 'open_blockers_json'],
  };

  // Short database columns (VARCHAR) on the server: the text is cut to this many
  // UTF-8 bytes before encryption so the sealed value still fits.
  var BYTE_LIMITS = {
    notes: { title: 300 },
    conversations: { title: 300 },
    codeDecisions: { title: 300 },
    facts: { fact_key: 150 },
  };

  function clampUtf8(text, maxBytes) {
    var str = String(text);
    if (textEncoder.encode(str).length <= maxBytes) return str;
    var chars = Array.from(str);
    while (chars.length && textEncoder.encode(chars.join('')).length > maxBytes - 3) chars.pop();
    return chars.join('') + '...';
  }

  function toB64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function fromB64(b64) {
    var s = atob(String(b64));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function e2eError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  function newSalt() {
    return toB64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  }

  /** Passphrase + salt → raw 256-bit key as base64 (safe to keep on this device). */
  async function deriveKey(passphrase, saltB64, iterations) {
    var base = await subtle.importKey('raw', textEncoder.encode(String(passphrase).normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
    var bits = await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations: iterations || DEFAULT_ITERATIONS },
      base,
      256
    );
    return toB64(new Uint8Array(bits));
  }

  var keyCache = new Map();
  async function importKey(rawKeyB64) {
    if (keyCache.has(rawKeyB64)) return keyCache.get(rawKeyB64);
    var key = await subtle.importKey('raw', fromB64(rawKeyB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    keyCache.set(rawKeyB64, key);
    return key;
  }

  function isEncrypted(value) {
    return typeof value === 'string' && value.indexOf(PREFIX) === 0;
  }

  async function encryptString(rawKeyB64, text) {
    var key = await importKey(rawKeyB64);
    var iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    var ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, textEncoder.encode(String(text))));
    var out = new Uint8Array(iv.length + ct.length);
    out.set(iv, 0);
    out.set(ct, iv.length);
    return PREFIX + toB64(out);
  }

  async function decryptString(rawKeyB64, value) {
    if (!isEncrypted(value)) return value;
    var key = await importKey(rawKeyB64);
    var raw = fromB64(value.slice(PREFIX.length));
    var plain;
    try {
      plain = await subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, key, raw.subarray(12));
    } catch (err) {
      throw e2eError('e2e-bad-key', 'Could not decrypt: wrong passphrase or damaged data');
    }
    return textDecoder.decode(plain);
  }

  var hashKeyCache = new Map();
  /** HMAC-SHA256 (hex) of a text under a sub-key of the vault key: lets the server spot changes without learning the text. */
  async function keyedHash(rawKeyB64, text) {
    var key = hashKeyCache.get(rawKeyB64);
    if (!key) {
      var raw = fromB64(rawKeyB64);
      var label = textEncoder.encode('omnibase-e2e-hash');
      var material = new Uint8Array(raw.length + label.length);
      material.set(raw, 0);
      material.set(label, raw.length);
      var sub = new Uint8Array(await subtle.digest('SHA-256', material));
      key = await subtle.importKey('raw', sub, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      hashKeyCache.set(rawKeyB64, key);
    }
    var sig = new Uint8Array(await subtle.sign('HMAC', key, textEncoder.encode(String(text))));
    return Array.from(sig, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  async function makeCheck(rawKeyB64) {
    return encryptString(rawKeyB64, CHECK_TEXT);
  }

  async function verifyCheck(rawKeyB64, check) {
    try {
      return (await decryptString(rawKeyB64, check)) === CHECK_TEXT;
    } catch (err) {
      return false;
    }
  }

  async function encryptFields(rawKeyB64, item, fields, limits) {
    var copy = Object.assign({}, item);
    await Promise.all(fields.map(async function (f) {
      if (typeof copy[f] === 'string' && copy[f] !== '' && !isEncrypted(copy[f])) {
        var plain = limits && limits[f] ? clampUtf8(copy[f], limits[f]) : copy[f];
        copy[f] = await encryptString(rawKeyB64, plain);
      }
    }));
    return copy;
  }

  /**
   * Returns a copy of a backup snapshot with every private field encrypted.
   * Note hashes become keyed hashes (64 hex characters), so the server can still
   * tell a changed note from an unchanged one.
   */
  async function encryptSnapshot(rawKeyB64, snapshot) {
    var out = Object.assign({}, snapshot, { e2e: true });
    var sections = Object.keys(SNAPSHOT_FIELDS);
    for (var s = 0; s < sections.length; s++) {
      var name = sections[s];
      if (!Array.isArray(snapshot[name])) continue;
      out[name] = await Promise.all(snapshot[name].map(async function (item) {
        var copy = await encryptFields(rawKeyB64, item, SNAPSHOT_FIELDS[name], BYTE_LIMITS[name]);
        if (name === 'notes' && typeof item.content === 'string') {
          copy.content_hash = await keyedHash(rawKeyB64, item.content);
        }
        if (name === 'conversations' && Array.isArray(item.messages)) {
          copy.messages = await Promise.all(item.messages.map(function (m) {
            return encryptFields(rawKeyB64, m, ['content']);
          }));
        }
        return copy;
      }));
    }
    return out;
  }

  /** Decrypts every encrypted string anywhere inside a JSON value; plain values pass through. */
  async function decryptDeep(rawKeyB64, value) {
    if (isEncrypted(value)) return decryptString(rawKeyB64, value);
    if (Array.isArray(value)) {
      return Promise.all(value.map(function (v) { return decryptDeep(rawKeyB64, v); }));
    }
    if (value && typeof value === 'object') {
      var out = {};
      var keys = Object.keys(value);
      var vals = await Promise.all(keys.map(function (k) { return decryptDeep(rawKeyB64, value[k]); }));
      keys.forEach(function (k, i) { out[k] = vals[i]; });
      return out;
    }
    return value;
  }

  /** Checks a passphrase against the server's encryption settings and returns the key. */
  async function unlock(passphrase, meta) {
    if (!meta || !meta.salt || !meta.check) throw e2eError('e2e-not-set-up', 'Encryption is not set up for this vault');
    var key = await deriveKey(passphrase, meta.salt, meta.iterations);
    if (!(await verifyCheck(key, meta.check))) throw e2eError('e2e-wrong-passphrase', 'Wrong encryption passphrase');
    return key;
  }

  return {
    PREFIX: PREFIX,
    DEFAULT_ITERATIONS: DEFAULT_ITERATIONS,
    SNAPSHOT_FIELDS: SNAPSHOT_FIELDS,
    newSalt: newSalt,
    deriveKey: deriveKey,
    isEncrypted: isEncrypted,
    encryptString: encryptString,
    decryptString: decryptString,
    keyedHash: keyedHash,
    clampUtf8: clampUtf8,
    makeCheck: makeCheck,
    verifyCheck: verifyCheck,
    encryptSnapshot: encryptSnapshot,
    decryptDeep: decryptDeep,
    unlock: unlock,
  };
});
