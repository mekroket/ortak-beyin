'use strict';

/**
 * OmniBase Hugging Face Hub & Safetensors Integration
 * Zero external npm dependencies.
 *
 * Features:
 *  - Pure Node.js Safetensors binary encoder & decoder (standard HF .safetensors spec)
 *  - Bidirectional tensor & dataset sync with Hugging Face Hub:
 *      - PULL: search Hub repos, inspect splits & .safetensors files, fetch dataset rows
 *              (datasets-server API), download raw JSONL/JSON/CSV or .safetensors files,
 *              decode tensors into structured OmniBase datasets and/or semantic embedding vectors
 *      - PUSH: create/update HF dataset or model repos, upload .safetensors / .jsonl / .csv / .json
 *              + auto-generated README.md Dataset/Tensor Card via HF Hub Commit API
 *              (supports both regular base64 commits and Git-LFS batch uploads for large tensors)
 *  - Local-only credential storage in data/huggingface.json (raw token never returned in GET APIs)
 *  - Persistent sync history logged in SQLite (hf_sync_history)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { slugify } = require('./markdown');

const DEFAULT_HUB_URL = 'https://huggingface.co';
const DEFAULT_DATASETS_SERVER_URL = 'https://datasets-server.huggingface.co';
const REQUEST_TIMEOUT_MS = 45000;
const MAX_SAFETENSORS_HEADER_BYTES = 100 * 1024 * 1024;
const MAX_PULL_ROWS = 1000;
const HF_ROWS_PAGE_SIZE = 100;

const DTYPE_BYTE_SIZES = Object.freeze({
  BOOL: 1,
  U8: 1,
  I8: 1,
  F8_E5M2: 1,
  F8_E4M3: 1,
  I16: 2,
  U16: 2,
  F16: 2,
  BF16: 2,
  I32: 4,
  U32: 4,
  F32: 4,
  I64: 8,
  U64: 8,
  F64: 8,
});

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------
function maskToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 5)}...${clean.slice(-4)}`;
}

function normalizeHttpUrl(rawUrl, fallback) {
  const val = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!val) return fallback;
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error('Geçersiz Hugging Face adresi (URL). https:// veya http:// ile başlamalıdır.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL yalnızca http:// veya https:// olabilir.');
  }
  return val;
}

function normalizeRepoType(raw) {
  const clean = String(raw || 'dataset').trim().toLowerCase();
  if (clean === 'model' || clean === 'models') return 'model';
  return 'dataset';
}

function normalizeRepoId(rawRepoId, fallbackNamespace = '') {
  const cleaned = String(rawRepoId || '')
    .trim()
    .replace(/^https?:\/\/huggingface\.co\/(?:datasets\/|models\/)?/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    throw new Error('Hugging Face depo kimliği (repoId) gereklidir (örn: kullanici/veri-seti)');
  }
  let full = cleaned;
  if (!full.includes('/')) {
    const ns = String(fallbackNamespace || '').trim();
    if (!ns) {
      throw new Error('Depo kimliği "kullanici/depo-adi" biçiminde olmalıdır veya varsayılan kullanıcı adı ayarlanmalıdır');
    }
    full = `${ns}/${full}`;
  }
  const parts = full.split('/');
  if (parts.length !== 2 || !/^[a-zA-Z0-9._-]+$/.test(parts[0]) || !/^[a-zA-Z0-9._-]+$/.test(parts[1])) {
    throw new Error('Geçersiz depo kimliği. Yalnızca harf, rakam, ".", "_" ve "-" kullanılabilir.');
  }
  return `${parts[0]}/${parts[1]}`;
}

function normalizeRepoFilePath(rawPath, fallback = 'data/omnibase.safetensors') {
  const clean = String(rawPath || fallback)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const parts = clean.split('/').filter((p) => p && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) {
    throw new Error('Geçersiz dosya yolu');
  }
  return parts.join('/');
}

function encodeRepoPathSegments(filePath) {
  return String(filePath || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function decodeFloat16(u16) {
  const sign = (u16 & 0x8000) ? -1 : 1;
  const exp = (u16 >> 10) & 0x1f;
  const frac = u16 & 0x03ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
  if (exp === 31) return frac ? NaN : sign * Infinity;
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function decodeBFloat16(u16) {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(u16, 2);
  return buf.readFloatLE(0);
}

// -----------------------------------------------------------------------------
// Native Zero-Dependency Safetensors Codec
// -----------------------------------------------------------------------------

/**
 * Encodes a map of tensors into a standard Hugging Face .safetensors Buffer.
 * @param {Record<string, { dtype: string, shape: number[], data: Buffer | ArrayBufferView }>} tensors
 * @param {Record<string, string>} [metadata]
 * @returns {Buffer}
 */
function encodeSafetensors(tensors, metadata = {}) {
  const header = {};
  const metaEntries = Object.entries(metadata || {})
    .filter(([k, v]) => k && v !== undefined && v !== null)
    .map(([k, v]) => [String(k), String(v)]);
  if (metaEntries.length > 0) {
    header.__metadata__ = Object.fromEntries(metaEntries);
  }

  const dataChunks = [];
  let offset = 0;

  for (const [name, spec] of Object.entries(tensors || {})) {
    if (!spec || typeof spec !== 'object') continue;
    const dtype = String(spec.dtype || 'F32').toUpperCase();
    const elemSize = DTYPE_BYTE_SIZES[dtype];
    if (!elemSize) throw new Error(`Desteklenmeyen tensör veri tipi: ${dtype}`);

    const shape = Array.isArray(spec.shape) ? spec.shape.map((d) => Math.max(0, Math.floor(Number(d) || 0))) : [];
    let rawBuf;
    if (Buffer.isBuffer(spec.data)) {
      rawBuf = spec.data;
    } else if (ArrayBuffer.isView(spec.data)) {
      rawBuf = Buffer.from(spec.data.buffer, spec.data.byteOffset, spec.data.byteLength);
    } else {
      throw new Error(`Geçersiz tensör veri tamponu: ${name}`);
    }

    const expectedElems = shape.reduce((acc, d) => acc * d, 1);
    const expectedBytes = expectedElems * elemSize;
    if (rawBuf.length !== expectedBytes) {
      throw new Error(`Tensör boyutu uyuşmuyor (${name}): beklenen ${expectedBytes} bayt, gelen ${rawBuf.length} bayt`);
    }

    const start = offset;
    const end = offset + rawBuf.length;
    header[name] = {
      dtype,
      shape,
      data_offsets: [start, end],
    };
    dataChunks.push(rawBuf);
    offset = end;
  }

  let headerStr = JSON.stringify(header);
  let headerBuf = Buffer.from(headerStr, 'utf8');
  // Pad header with trailing spaces to 8-byte alignment (matches HF safetensors spec)
  const pad = (8 - (headerBuf.length % 8)) % 8;
  if (pad > 0) {
    headerStr += ' '.repeat(pad);
    headerBuf = Buffer.from(headerStr, 'utf8');
  }

  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);

  return Buffer.concat([lenBuf, headerBuf, ...dataChunks]);
}

function readTensorNumericValues(buf, dtype, maxCount) {
  const elemSize = DTYPE_BYTE_SIZES[dtype] || 0;
  if (!elemSize) return [];
  const total = Math.floor(buf.length / elemSize);
  const count = maxCount !== undefined ? Math.min(total, maxCount) : total;
  const out = new Array(count);

  for (let i = 0; i < count; i++) {
    const off = i * elemSize;
    if (dtype === 'F32') out[i] = buf.readFloatLE(off);
    else if (dtype === 'F64') out[i] = buf.readDoubleLE(off);
    else if (dtype === 'I32') out[i] = buf.readInt32LE(off);
    else if (dtype === 'U32') out[i] = buf.readUInt32LE(off);
    else if (dtype === 'I16') out[i] = buf.readInt16LE(off);
    else if (dtype === 'U16') out[i] = buf.readUInt16LE(off);
    else if (dtype === 'I8') out[i] = buf.readInt8(off);
    else if (dtype === 'U8' || dtype === 'BOOL') out[i] = buf.readUInt8(off);
    else if (dtype === 'I64') out[i] = Number(buf.readBigInt64LE(off));
    else if (dtype === 'U64') out[i] = Number(buf.readBigUInt64LE(off));
    else if (dtype === 'F16') out[i] = decodeFloat16(buf.readUInt16LE(off));
    else if (dtype === 'BF16') out[i] = decodeBFloat16(buf.readUInt16LE(off));
    else out[i] = 0;
  }
  return out;
}

function computeNumericStats(buf, dtype) {
  const elemSize = DTYPE_BYTE_SIZES[dtype] || 0;
  if (!elemSize || buf.length === 0) return { min: null, max: null, mean: null, l2Norm: null };
  const total = Math.floor(buf.length / elemSize);
  // Sample up to 65536 elements for fast stats on very large model tensors
  const sampleLimit = Math.min(total, 65536);
  const vals = readTensorNumericValues(buf, dtype, sampleLimit);
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let sq = 0;
  let valid = 0;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    sq += v * v;
    valid += 1;
  }
  if (valid === 0) return { min: null, max: null, mean: null, l2Norm: null };
  return {
    min: Number(min.toFixed(6)),
    max: Number(max.toFixed(6)),
    mean: Number((sum / valid).toFixed(6)),
    l2Norm: Number(Math.sqrt(sq).toFixed(6)),
  };
}

/**
 * Decodes a Hugging Face .safetensors Buffer into metadata and tensor descriptors/slices.
 * @param {Buffer} buffer
 * @param {{ previewValues?: number }} [options]
 */
function decodeSafetensors(buffer, { previewValues = 8 } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 10) {
    throw new Error('Geçersiz .safetensors dosyası (dosya çok kısa)');
  }
  const headerLenBig = buf.readBigUInt64LE(0);
  if (headerLenBig <= 0n || headerLenBig > BigInt(MAX_SAFETENSORS_HEADER_BYTES)) {
    throw new Error('Geçersiz .safetensors başlık uzunluğu');
  }
  const headerLen = Number(headerLenBig);
  const dataStart = 8 + headerLen;
  if (dataStart > buf.length) {
    throw new Error('Bozuk .safetensors dosyası (başlık dosya sınırını aşıyor)');
  }

  let headerObj;
  try {
    headerObj = JSON.parse(buf.subarray(8, dataStart).toString('utf8'));
  } catch {
    throw new Error('Geçersiz .safetensors JSON başlığı');
  }
  if (!headerObj || typeof headerObj !== 'object' || Array.isArray(headerObj)) {
    throw new Error('Geçersiz .safetensors başlık yapısı');
  }

  const metadata = (headerObj.__metadata__ && typeof headerObj.__metadata__ === 'object')
    ? { ...headerObj.__metadata__ }
    : {};
  const dataSection = buf.subarray(dataStart);
  const tensors = [];
  const tensorMap = {};

  for (const [name, entry] of Object.entries(headerObj)) {
    if (name === '__metadata__') continue;
    if (!entry || typeof entry !== 'object') continue;
    const dtype = String(entry.dtype || '').toUpperCase();
    const shape = Array.isArray(entry.shape) ? entry.shape.map((n) => Number(n)) : [];
    const offsets = Array.isArray(entry.data_offsets) ? entry.data_offsets : [0, 0];
    const start = Number(offsets[0] || 0);
    const end = Number(offsets[1] || 0);
    if (start < 0 || end < start || end > dataSection.length) {
      throw new Error(`Geçersiz tensör veri aralığı (${name})`);
    }
    const slice = dataSection.subarray(start, end);
    const elementCount = shape.reduce((acc, d) => acc * d, 1);
    const preview = readTensorNumericValues(slice, dtype, previewValues).map((v) =>
      Number.isFinite(v) ? Number(v.toFixed(6)) : v
    );
    const stats = computeNumericStats(slice, dtype);

    const item = {
      name,
      dtype,
      shape,
      dataOffsets: [start, end],
      byteLength: slice.length,
      elementCount,
      preview,
      stats,
      buffer: slice,
    };
    tensors.push(item);
    tensorMap[name] = item;
  }

  return {
    metadata,
    tensors,
    tensorMap,
    headerByteLength: headerLen,
    totalByteLength: buf.length,
  };
}

function encodeStringColumnTensor(values) {
  const byteParts = [];
  const offsets = new BigInt64Array(values.length + 1);
  let cursor = 0n;
  offsets[0] = 0n;
  for (let i = 0; i < values.length; i++) {
    const raw = values[i] === null || values[i] === undefined
      ? ''
      : (typeof values[i] === 'object' ? JSON.stringify(values[i]) : String(values[i]));
    const b = Buffer.from(raw, 'utf8');
    byteParts.push(b);
    cursor += BigInt(b.length);
    offsets[i + 1] = cursor;
  }
  const utf8Buf = Buffer.concat(byteParts);
  return {
    utf8: { dtype: 'U8', shape: [utf8Buf.length], data: utf8Buf },
    offsets: { dtype: 'I64', shape: [offsets.length], data: offsets },
  };
}

function decodeStringColumnTensor(utf8Buf, offsetsBuf) {
  const offsetCount = Math.floor(offsetsBuf.length / 8);
  if (offsetCount < 1) return [];
  const rows = [];
  for (let i = 0; i < offsetCount - 1; i++) {
    const start = Number(offsetsBuf.readBigInt64LE(i * 8));
    const end = Number(offsetsBuf.readBigInt64LE((i + 1) * 8));
    rows.push(utf8Buf.subarray(start, end).toString('utf8'));
  }
  return rows;
}

/**
 * Packs semantic_chunks Float32 embeddings from BrainEngine into a .safetensors Buffer.
 * @param {import('./brain').BrainEngine} brain
 */
function semanticVectorsToSafetensors(brain) {
  const hasTable = brain.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='semantic_chunks'"
  ).get();
  const rows = hasTable
    ? brain.db.prepare(
      'SELECT item_type, item_id, chunk, content_hash, model, vector FROM semantic_chunks ORDER BY item_type ASC, item_id ASC, chunk ASC'
    ).all()
    : [];

  if (rows.length === 0) {
    const emptyEmbeddings = new Float32Array(0);
    const emptyChunks = new Int32Array(0);
    const buffer = encodeSafetensors(
      {
        embeddings: { dtype: 'F32', shape: [0, 0], data: emptyEmbeddings },
        chunk_indices: { dtype: 'I32', shape: [0], data: emptyChunks },
      },
      {
        format: 'omnibase-semantic-vectors',
        version: '1',
        count: '0',
        dim: '0',
        model: '',
        items_json: '[]',
        exported_at: new Date().toISOString(),
      }
    );
    return { buffer, rowCount: 0, tensorCount: 2, dim: 0, model: '' };
  }

  // Group by the dominant model/dim so the 2D embeddings tensor has uniform shape [N, D]
  const firstVec = Buffer.from(rows[0].vector);
  const dim = Math.floor(firstVec.length / 4);
  const model = String(rows[0].model || '');
  const compatible = rows.filter((r) => {
    const b = Buffer.from(r.vector);
    return Math.floor(b.length / 4) === dim && dim > 0;
  });

  const embeddingBuf = Buffer.alloc(compatible.length * dim * 4);
  const chunkIndices = new Int32Array(compatible.length);
  const itemsMeta = [];

  for (let i = 0; i < compatible.length; i++) {
    const r = compatible[i];
    const vecBuf = Buffer.from(r.vector);
    vecBuf.copy(embeddingBuf, i * dim * 4, 0, dim * 4);
    chunkIndices[i] = Number(r.chunk || 0);
    itemsMeta.push({
      item_type: r.item_type,
      item_id: r.item_id,
      chunk: Number(r.chunk || 0),
      content_hash: r.content_hash,
      model: r.model,
    });
  }

  const itemIdsCol = encodeStringColumnTensor(itemsMeta.map((m) => m.item_id));
  const itemTypesCol = encodeStringColumnTensor(itemsMeta.map((m) => m.item_type));
  const hashesCol = encodeStringColumnTensor(itemsMeta.map((m) => m.content_hash));

  const buffer = encodeSafetensors(
    {
      embeddings: { dtype: 'F32', shape: [compatible.length, dim], data: embeddingBuf },
      chunk_indices: { dtype: 'I32', shape: [compatible.length], data: chunkIndices },
      item_id__utf8: itemIdsCol.utf8,
      item_id__offsets: itemIdsCol.offsets,
      item_type__utf8: itemTypesCol.utf8,
      item_type__offsets: itemTypesCol.offsets,
      content_hash__utf8: hashesCol.utf8,
      content_hash__offsets: hashesCol.offsets,
    },
    {
      format: 'omnibase-semantic-vectors',
      version: '1',
      count: String(compatible.length),
      dim: String(dim),
      model,
      exported_at: new Date().toISOString(),
    }
  );

  return {
    buffer,
    rowCount: compatible.length,
    tensorCount: 8,
    dim,
    model,
  };
}

/**
 * Packs any OmniBase dataset (rows + columns) into a standard .safetensors Buffer.
 * Numeric columns become native F64/I64 tensors; vector columns become 2D F32 tensors;
 * text columns become ragged UTF-8 U8 + I64 offset tensors for lossless round-trip.
 */
function datasetRowsToSafetensors(rows, columns, extraMeta = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const safeCols = Array.isArray(columns) && columns.length > 0
    ? columns
    : (safeRows[0] ? Object.keys(safeRows[0]).map((name) => ({ name, type: 'TEXT' })) : []);

  const tensors = {};
  const colDescriptors = [];

  for (const col of safeCols) {
    const colName = String(col.name || '').trim();
    if (!colName) continue;
    const rawValues = safeRows.map((r) => (r ? r[colName] : null));

    // Check if column is a uniform numeric vector column (e.g. embedding array)
    const firstNonEmpty = rawValues.find((v) => v !== null && v !== undefined && v !== '');
    if (Array.isArray(firstNonEmpty) && firstNonEmpty.length > 0 && firstNonEmpty.every((x) => typeof x === 'number')) {
      const dim = firstNonEmpty.length;
      const uniform = rawValues.every((v) => Array.isArray(v) && v.length === dim);
      if (uniform && safeRows.length > 0) {
        const arr = new Float32Array(safeRows.length * dim);
        for (let i = 0; i < safeRows.length; i++) {
          for (let j = 0; j < dim; j++) arr[i * dim + j] = Number(rawValues[i][j] || 0);
        }
        tensors[colName] = { dtype: 'F32', shape: [safeRows.length, dim], data: arr };
        colDescriptors.push({ name: colName, encoding: 'f32_2d', dim });
        continue;
      }
    }

    const colType = String(col.type || 'TEXT').toUpperCase();
    const isNumericCol = (colType === 'INTEGER' || colType === 'REAL' || colType === 'FLOAT')
      && rawValues.every((v) => v === null || v === undefined || v === '' || Number.isFinite(Number(v)));

    if (isNumericCol) {
      if (colType === 'INTEGER') {
        const arr = new BigInt64Array(safeRows.length);
        for (let i = 0; i < safeRows.length; i++) {
          const v = rawValues[i];
          arr[i] = (v === null || v === undefined || v === '') ? 0n : BigInt(Math.trunc(Number(v)));
        }
        tensors[colName] = { dtype: 'I64', shape: [safeRows.length], data: arr };
        colDescriptors.push({ name: colName, encoding: 'i64' });
      } else {
        const arr = new Float64Array(safeRows.length);
        for (let i = 0; i < safeRows.length; i++) {
          const v = rawValues[i];
          arr[i] = (v === null || v === undefined || v === '') ? NaN : Number(v);
        }
        tensors[colName] = { dtype: 'F64', shape: [safeRows.length], data: arr };
        colDescriptors.push({ name: colName, encoding: 'f64' });
      }
    } else {
      const encoded = encodeStringColumnTensor(rawValues);
      tensors[`${colName}__utf8`] = encoded.utf8;
      tensors[`${colName}__offsets`] = encoded.offsets;
      colDescriptors.push({ name: colName, encoding: 'utf8' });
    }
  }

  // Always include at least one valid tensor even when dataset has 0 rows
  if (Object.keys(tensors).length === 0) {
    tensors.row_indices = { dtype: 'I64', shape: [0], data: new BigInt64Array(0) };
  }

  const metadata = {
    format: 'omnibase-dataset',
    version: '1',
    row_count: String(safeRows.length),
    columns_json: JSON.stringify(colDescriptors),
    exported_at: new Date().toISOString(),
    ...extraMeta,
  };

  const buffer = encodeSafetensors(tensors, metadata);
  return {
    buffer,
    rowCount: safeRows.length,
    tensorCount: Object.keys(tensors).length,
    columns: colDescriptors,
  };
}

/**
 * Decodes any .safetensors Buffer into OmniBase dataset rows & optional semantic vectors.
 */
function safetensorsToDatasetRows(buffer, { maxRows = 5000 } = {}) {
  const decoded = decodeSafetensors(buffer);
  const meta = decoded.metadata || {};

  // Case 1: OmniBase Dataset Safetensors (lossless tabular reconstruction)
  if (meta.format === 'omnibase-dataset' && meta.columns_json) {
    let colDescs = [];
    try { colDescs = JSON.parse(meta.columns_json); } catch { colDescs = []; }
    const totalRows = Math.min(maxRows, Math.max(0, Number(meta.row_count || 0)));
    const colValues = {};

    for (const cd of colDescs) {
      if (cd.encoding === 'utf8') {
        const u = decoded.tensorMap[`${cd.name}__utf8`];
        const o = decoded.tensorMap[`${cd.name}__offsets`];
        if (u && o) colValues[cd.name] = decodeStringColumnTensor(u.buffer, o.buffer);
      } else if (cd.encoding === 'i64' || cd.encoding === 'f64') {
        const t = decoded.tensorMap[cd.name];
        if (t) colValues[cd.name] = readTensorNumericValues(t.buffer, t.dtype, totalRows);
      } else if (cd.encoding === 'f32_2d') {
        const t = decoded.tensorMap[cd.name];
        if (t && t.shape.length === 2) {
          const dim = t.shape[1];
          const vals = readTensorNumericValues(t.buffer, 'F32', totalRows * dim);
          const vecs = [];
          for (let r = 0; r < totalRows; r++) {
            vecs.push(vals.slice(r * dim, (r + 1) * dim));
          }
          colValues[cd.name] = vecs;
        }
      }
    }

    const rows = [];
    for (let i = 0; i < totalRows; i++) {
      const row = {};
      for (const cd of colDescs) {
        const arr = colValues[cd.name];
        const val = arr ? arr[i] : '';
        row[cd.name] = (typeof val === 'number' && Number.isNaN(val)) ? null : val;
      }
      rows.push(row);
    }

    return {
      kind: 'omnibase-dataset',
      metadata: meta,
      tensors: decoded.tensors.map(({ buffer: _b, ...rest }) => rest),
      rows,
      semanticVectors: [],
    };
  }

  // Case 2: OmniBase Semantic Embedding Vectors Safetensors
  if (meta.format === 'omnibase-semantic-vectors' && decoded.tensorMap.embeddings) {
    const emb = decoded.tensorMap.embeddings;
    const count = Math.min(maxRows, emb.shape[0] || 0);
    const dim = emb.shape[1] || 0;
    const model = String(meta.model || '');

    const chunkVals = decoded.tensorMap.chunk_indices
      ? readTensorNumericValues(decoded.tensorMap.chunk_indices.buffer, 'I32', count)
      : [];
    const itemIds = (decoded.tensorMap.item_id__utf8 && decoded.tensorMap.item_id__offsets)
      ? decodeStringColumnTensor(decoded.tensorMap.item_id__utf8.buffer, decoded.tensorMap.item_id__offsets.buffer)
      : [];
    const itemTypes = (decoded.tensorMap.item_type__utf8 && decoded.tensorMap.item_type__offsets)
      ? decodeStringColumnTensor(decoded.tensorMap.item_type__utf8.buffer, decoded.tensorMap.item_type__offsets.buffer)
      : [];
    const hashes = (decoded.tensorMap.content_hash__utf8 && decoded.tensorMap.content_hash__offsets)
      ? decodeStringColumnTensor(decoded.tensorMap.content_hash__utf8.buffer, decoded.tensorMap.content_hash__offsets.buffer)
      : [];

    const rows = [];
    const semanticVectors = [];
    for (let i = 0; i < count; i++) {
      const vecSlice = emb.buffer.subarray(i * dim * 4, (i + 1) * dim * 4);
      const preview = readTensorNumericValues(vecSlice, 'F32', 6).map((v) => Number(v.toFixed(5)));
      let normSq = 0;
      const fullVals = readTensorNumericValues(vecSlice, 'F32', dim);
      for (let j = 0; j < fullVals.length; j++) normSq += fullVals[j] * fullVals[j];
      const norm = Number(Math.sqrt(normSq).toFixed(6));

      const itemType = itemTypes[i] || 'note';
      const itemId = itemIds[i] || `vector_${i}`;
      const chunk = Number(chunkVals[i] || 0);
      const contentHash = hashes[i] || crypto.createHash('sha256').update(`${itemType}:${itemId}:${chunk}`).digest('hex');

      rows.push({
        item_type: itemType,
        item_id: itemId,
        chunk,
        model,
        dim,
        l2_norm: norm,
        vector_preview: JSON.stringify(preview),
        content_hash: contentHash,
      });

      semanticVectors.push({
        item_type: itemType,
        item_id: itemId,
        chunk,
        content_hash: contentHash,
        model: model || 'imported',
        vector: Buffer.from(vecSlice),
      });
    }

    return {
      kind: 'omnibase-semantic-vectors',
      metadata: meta,
      tensors: decoded.tensors.map(({ buffer: _b, ...rest }) => rest),
      rows,
      semanticVectors,
    };
  }

  // Case 3: Generic external Hugging Face .safetensors file (model weights or generic tensors)
  const rows = decoded.tensors.slice(0, maxRows).map((t) => ({
    tensor_name: t.name,
    dtype: t.dtype,
    shape: JSON.stringify(t.shape),
    elements: t.elementCount,
    byte_size: t.byteLength,
    min_val: t.stats.min,
    max_val: t.stats.max,
    mean_val: t.stats.mean,
    l2_norm: t.stats.l2Norm,
    sample_values: JSON.stringify(t.preview),
  }));

  return {
    kind: 'generic-safetensors',
    metadata: meta,
    tensors: decoded.tensors.map(({ buffer: _b, ...rest }) => rest),
    rows,
    semanticVectors: [],
  };
}

// -----------------------------------------------------------------------------
// Dataset Card (README.md) Builder for Hugging Face Hub Push
// -----------------------------------------------------------------------------
function buildHuggingFaceDatasetCard({ repoId, datasetName, description, format, filePaths, rowCount, tensorCount, columns }) {
  const tags = ['omnibase', 'personal-knowledge'];
  if (format === 'safetensors' || format === 'both') tags.push('safetensors', 'tensors');
  if (format === 'jsonl' || format === 'both') tags.push('jsonl');

  const yamlLines = [
    '---',
    'tags:',
    ...tags.map((t) => `  - ${t}`),
    'pretty_name: ' + JSON.stringify(String(datasetName || repoId)),
    '---',
    '',
    `# ${datasetName || repoId}`,
    '',
    description ? `${description}\n` : 'Exported from OmniBase Dataset & Tensor Hub.\n',
    '## Summary',
    '',
    `- **Repository:** \`${repoId}\``,
    `- **Records:** ${Number(rowCount || 0)}`,
    `- **Tensors:** ${Number(tensorCount || 0)}`,
    `- **Uploaded Files:** ${(filePaths || []).map((f) => `\`${f}\``).join(', ')}`,
    `- **Exported At:** ${new Date().toISOString()}`,
    '',
  ];

  if (Array.isArray(columns) && columns.length > 0) {
    yamlLines.push('## Schema', '', '| Column | Type |', '| --- | --- |');
    for (const c of columns) {
      yamlLines.push(`| \`${c.name}\` | ${c.type || c.encoding || 'TEXT'} |`);
    }
    yamlLines.push('');
  }

  return Buffer.from(yamlLines.join('\n'), 'utf8');
}

// -----------------------------------------------------------------------------
// HuggingFaceService
// -----------------------------------------------------------------------------
class HuggingFaceService {
  /**
   * @param {import('./brain').BrainEngine} brain
   * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
   */
  constructor(brain, options = {}) {
    this.brain = brain;
    this.env = options.env || process.env;
    this.fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    this.configPath = path.join(brain.dataDir, 'huggingface.json');
  }

  _readLocalConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  _resolveRuntimeConfig() {
    const local = this._readLocalConfig() || {};
    const envToken = String(this.env.HF_TOKEN || this.env.HUGGINGFACE_TOKEN || '').trim();
    const token = String(local.token || envToken || '').trim();
    const source = local.token ? 'local' : (envToken ? 'env' : 'none');

    return {
      source,
      token,
      hasToken: Boolean(token),
      maskedToken: maskToken(token),
      username: String(local.username || '').trim(),
      defaultNamespace: String(local.defaultNamespace || local.username || '').trim(),
      hubUrl: String(local.hubUrl || DEFAULT_HUB_URL).replace(/\/+$/, ''),
      datasetsServerUrl: String(local.datasetsServerUrl || DEFAULT_DATASETS_SERVER_URL).replace(/\/+$/, ''),
      lastCheckedAt: local.lastCheckedAt || null,
      updatedAt: local.updatedAt || null,
    };
  }

  getPublicConfig() {
    const cfg = this._resolveRuntimeConfig();
    return {
      configured: cfg.hasToken,
      source: cfg.source,
      hasToken: cfg.hasToken,
      maskedToken: cfg.maskedToken,
      username: cfg.username,
      defaultNamespace: cfg.defaultNamespace,
      hubUrl: cfg.hubUrl,
      datasetsServerUrl: cfg.datasetsServerUrl,
      lastCheckedAt: cfg.lastCheckedAt,
      updatedAt: cfg.updatedAt,
      history: this.listHistory(15),
    };
  }

  saveLocalConfig({ token, defaultNamespace, hubUrl, datasetsServerUrl, username } = {}) {
    const existing = this._readLocalConfig() || {};
    const nextToken = (token !== undefined && String(token).trim() !== '')
      ? String(token).trim()
      : String(existing.token || '').trim();
    const nextHubUrl = hubUrl !== undefined
      ? normalizeHttpUrl(hubUrl, DEFAULT_HUB_URL)
      : (existing.hubUrl || DEFAULT_HUB_URL);
    const nextDsUrl = datasetsServerUrl !== undefined
      ? normalizeHttpUrl(datasetsServerUrl, DEFAULT_DATASETS_SERVER_URL)
      : (existing.datasetsServerUrl || DEFAULT_DATASETS_SERVER_URL);
    const nextNs = defaultNamespace !== undefined
      ? String(defaultNamespace || '').trim().replace(/^@/, '')
      : String(existing.defaultNamespace || '');
    const nextUsername = username !== undefined
      ? String(username || '').trim()
      : String(existing.username || '');

    const payload = {
      token: nextToken,
      username: nextUsername,
      defaultNamespace: nextNs || nextUsername,
      hubUrl: nextHubUrl,
      datasetsServerUrl: nextDsUrl,
      lastCheckedAt: existing.lastCheckedAt || null,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    return this.getPublicConfig();
  }

  clearLocalConfig() {
    if (fs.existsSync(this.configPath)) {
      fs.unlinkSync(this.configPath);
    }
    return this.getPublicConfig();
  }

  _authHeaders(tokenOverride = '') {
    const cfg = this._resolveRuntimeConfig();
    const tok = String(tokenOverride || cfg.token || '').trim();
    return tok ? { Authorization: `Bearer ${tok}` } : {};
  }

  async _fetchJson(url, options = {}) {
    let res;
    try {
      res = await this.fetchImpl(url, {
        ...options,
        signal: AbortSignal.timeout(options.timeoutMs || REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Hugging Face bağlantı hatası: ${err.message}`);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : {}; } catch { json = null; }
    if (!res.ok) {
      const detail = (json && (json.error || json.message)) || text.slice(0, 220) || `HTTP ${res.status}`;
      const e = new Error(`Hugging Face API hatası (${res.status}): ${detail}`);
      e.statusCode = res.status;
      throw e;
    }
    return json;
  }

  async verifyConnection({ token } = {}) {
    const cfg = this._resolveRuntimeConfig();
    const activeToken = String(token || cfg.token || '').trim();
    if (!activeToken) {
      throw new Error('Hugging Face Access Token (hf_...) tanımlı değil');
    }
    const info = await this._fetchJson(`${cfg.hubUrl}/api/whoami-v2`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${activeToken}`,
        Accept: 'application/json',
      },
    });
    const username = String(info.name || info.username || '').trim();
    const orgs = Array.isArray(info.orgs) ? info.orgs.map((o) => o.name).filter(Boolean) : [];
    const role = String(info.auth?.accessToken?.role || info.type || '').trim();

    const existing = this._readLocalConfig() || {};
    const updated = {
      ...existing,
      token: activeToken,
      username,
      defaultNamespace: existing.defaultNamespace || username,
      hubUrl: cfg.hubUrl,
      datasetsServerUrl: cfg.datasetsServerUrl,
      lastCheckedAt: new Date().toISOString(),
      updatedAt: existing.updatedAt || new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(updated, null, 2), { encoding: 'utf8', mode: 0o600 });

    return {
      ok: true,
      username,
      fullname: String(info.fullname || username),
      orgs,
      role,
      canWrite: role !== 'read',
      config: this.getPublicConfig(),
    };
  }

  async searchHub({ q = '', repoType = 'dataset', limit = 12 } = {}) {
    const cfg = this._resolveRuntimeConfig();
    const type = normalizeRepoType(repoType);
    const safeLimit = Math.max(1, Math.min(30, Number(limit) || 12));
    const endpoint = type === 'model' ? 'models' : 'datasets';
    const qs = new URLSearchParams({
      limit: String(safeLimit),
      sort: 'downloads',
      direction: '-1',
    });
    if (String(q || '').trim()) {
      qs.set('search', String(q).trim());
    }
    const data = await this._fetchJson(`${cfg.hubUrl}/api/${endpoint}?${qs.toString()}`, {
      method: 'GET',
      headers: {
        ...this._authHeaders(),
        Accept: 'application/json',
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      repoType: type,
      items: list.map((item) => ({
        id: String(item.id || item._id || ''),
        author: String(item.author || (String(item.id || '').includes('/') ? String(item.id).split('/')[0] : '')),
        downloads: Number(item.downloads || 0),
        likes: Number(item.likes || 0),
        private: Boolean(item.private),
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 8) : [],
        lastModified: item.lastModified || '',
      })),
    };
  }

  async inspectRepo({ repoId, repoType = 'dataset' } = {}) {
    const cfg = this._resolveRuntimeConfig();
    const type = normalizeRepoType(repoType);
    const cleanRepoId = normalizeRepoId(repoId, cfg.defaultNamespace);
    const apiPrefix = type === 'model' ? 'models' : 'datasets';

    let files = [];
    try {
      const tree = await this._fetchJson(`${cfg.hubUrl}/api/${apiPrefix}/${cleanRepoId}/tree/main?recursive=true`, {
        method: 'GET',
        headers: { ...this._authHeaders(), Accept: 'application/json' },
      });
      if (Array.isArray(tree)) {
        files = tree
          .filter((f) => f && f.type === 'file' && f.path)
          .map((f) => ({
            path: String(f.path),
            size: Number(f.size || 0),
            ext: path.extname(String(f.path)).toLowerCase(),
          }));
      }
    } catch (err) {
      // Fallback without recursive query
      const tree = await this._fetchJson(`${cfg.hubUrl}/api/${apiPrefix}/${cleanRepoId}/tree/main`, {
        method: 'GET',
        headers: { ...this._authHeaders(), Accept: 'application/json' },
      });
      if (Array.isArray(tree)) {
        files = tree
          .filter((f) => f && f.type === 'file' && f.path)
          .map((f) => ({
            path: String(f.path),
            size: Number(f.size || 0),
            ext: path.extname(String(f.path)).toLowerCase(),
          }));
      } else {
        throw err;
      }
    }

    let splits = [];
    if (type === 'dataset') {
      try {
        const splitRes = await this._fetchJson(
          `${cfg.datasetsServerUrl}/splits?dataset=${encodeURIComponent(cleanRepoId)}`,
          { method: 'GET', headers: { ...this._authHeaders(), Accept: 'application/json' } }
        );
        if (splitRes && Array.isArray(splitRes.splits)) {
          splits = splitRes.splits.map((s) => ({
            config: String(s.config || 'default'),
            split: String(s.split || 'train'),
          }));
        }
      } catch {
        // Not all dataset repos have datasets-server splits (e.g. raw safetensors-only repos)
      }
    }

    const safetensorFiles = files.filter((f) => f.ext === '.safetensors');
    const dataFiles = files.filter((f) => ['.safetensors', '.jsonl', '.json', '.csv', '.ndjson'].includes(f.ext));

    return {
      repoId: cleanRepoId,
      repoType: type,
      files: dataFiles,
      allFileCount: files.length,
      safetensorFiles,
      splits,
    };
  }

  _recordHistory({
    direction,
    repoId,
    repoType,
    format,
    filePath = '',
    datasetId = '',
    rowCount = 0,
    tensorCount = 0,
    byteSize = 0,
    commitUrl = '',
    status = 'ok',
    error = '',
  }) {
    const id = `hf_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    try {
      this.brain.db.prepare(`
        INSERT INTO hf_sync_history (
          id, direction, repo_id, repo_type, format, file_path, dataset_id,
          row_count, tensor_count, byte_size, commit_url, status, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        String(direction || 'pull'),
        String(repoId || ''),
        String(repoType || 'dataset'),
        String(format || ''),
        String(filePath || ''),
        String(datasetId || ''),
        Math.max(0, Number(rowCount || 0)),
        Math.max(0, Number(tensorCount || 0)),
        Math.max(0, Number(byteSize || 0)),
        String(commitUrl || ''),
        String(status || 'ok'),
        String(error || ''),
        now
      );
    } catch {
      // Non-fatal if history table is absent in custom test harness
    }
    return { id, createdAt: now };
  }

  listHistory(limit = 30) {
    try {
      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
      const rows = this.brain.db.prepare(
        'SELECT * FROM hf_sync_history ORDER BY created_at DESC LIMIT ?'
      ).all(safeLimit);
      return rows.map((r) => ({
        id: r.id,
        direction: r.direction,
        repoId: r.repo_id,
        repoType: r.repo_type,
        format: r.format,
        filePath: r.file_path || '',
        datasetId: r.dataset_id || '',
        rowCount: Number(r.row_count || 0),
        tensorCount: Number(r.tensor_count || 0),
        byteSize: Number(r.byte_size || 0),
        commitUrl: r.commit_url || '',
        status: r.status || 'ok',
        error: r.error || '',
        createdAt: r.created_at,
      }));
    } catch {
      return [];
    }
  }

  _importSemanticVectors(vectors) {
    if (!Array.isArray(vectors) || vectors.length === 0) return 0;
    this.brain.db.exec(`
      CREATE TABLE IF NOT EXISTS semantic_chunks (
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        chunk INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY (item_type, item_id, chunk)
      );
    `);
    const stmt = this.brain.db.prepare(`
      INSERT OR REPLACE INTO semantic_chunks (item_type, item_id, chunk, content_hash, model, vector)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    let count = 0;
    this.brain.db.exec('BEGIN');
    try {
      for (const v of vectors) {
        if (!v || !v.vector || v.vector.length === 0) continue;
        stmt.run(
          String(v.item_type || 'note'),
          String(v.item_id || `hf_${count}`),
          Number(v.chunk || 0),
          String(v.content_hash || ''),
          String(v.model || 'imported'),
          Buffer.from(v.vector)
        );
        count += 1;
      }
      this.brain.db.exec('COMMIT');
    } catch (err) {
      this.brain.db.exec('ROLLBACK');
      throw err;
    }
    if (this.brain.semantic) {
      this.brain.semantic.cache = null;
    }
    return count;
  }

  /**
   * Pulls tensors (.safetensors) or dataset rows/files from Hugging Face Hub into OmniBase.
   */
  async pullFromHub(datasetsApi, {
    repoId,
    repoType = 'dataset',
    mode = 'auto',
    filePath = '',
    config = '',
    split = '',
    offset = 0,
    length = 100,
    datasetName = '',
    importIntoSemantic = false,
  } = {}) {
    const cfg = this._resolveRuntimeConfig();
    const type = normalizeRepoType(repoType);
    const cleanRepoId = normalizeRepoId(repoId, cfg.defaultNamespace);
    const cleanMode = String(mode || 'auto').toLowerCase();
    const requestedLen = Math.max(1, Math.min(MAX_PULL_ROWS, Number(length) || 100));
    const startOffset = Math.max(0, Number(offset) || 0);

    let resolvedMode = cleanMode;
    let resolvedFile = String(filePath || '').trim();
    let resolvedConfig = String(config || '').trim();
    let resolvedSplit = String(split || '').trim();

    if (resolvedMode === 'auto' || (resolvedMode === 'safetensors' && !resolvedFile) || (resolvedMode === 'rows' && (!resolvedConfig || !resolvedSplit))) {
      const inspected = await this.inspectRepo({ repoId: cleanRepoId, repoType: type });
      if (resolvedMode === 'auto') {
        if (resolvedFile && resolvedFile.toLowerCase().endsWith('.safetensors')) {
          resolvedMode = 'safetensors';
        } else if (type === 'model' || inspected.safetensorFiles.length > 0 && inspected.splits.length === 0) {
          resolvedMode = 'safetensors';
          if (!resolvedFile && inspected.safetensorFiles[0]) resolvedFile = inspected.safetensorFiles[0].path;
        } else if (inspected.splits.length > 0) {
          resolvedMode = 'rows';
        } else if (inspected.files.length > 0) {
          const first = inspected.files[0];
          resolvedFile = first.path;
          resolvedMode = first.ext === '.safetensors' ? 'safetensors' : 'file';
        } else {
          resolvedMode = type === 'model' ? 'safetensors' : 'rows';
        }
      }
      if (resolvedMode === 'safetensors' && !resolvedFile && inspected.safetensorFiles[0]) {
        resolvedFile = inspected.safetensorFiles[0].path;
      }
      if (resolvedMode === 'rows' && (!resolvedConfig || !resolvedSplit) && inspected.splits[0]) {
        resolvedConfig = resolvedConfig || inspected.splits[0].config;
        resolvedSplit = resolvedSplit || inspected.splits[0].split;
      }
    }

    let rows = [];
    let formatUsed = resolvedMode;
    let tensorCount = 0;
    let byteSize = 0;
    let semanticImported = 0;
    let safetensorsSummary = null;

    if (resolvedMode === 'safetensors' || resolvedMode === 'file') {
      if (!resolvedFile) {
        throw new Error('Çekilecek dosya yolu belirtilmedi (depoda .safetensors veya veri dosyası bulunamadı)');
      }
      const cleanPath = normalizeRepoFilePath(resolvedFile);
      const urlPrefix = type === 'dataset' ? `datasets/${cleanRepoId}` : cleanRepoId;
      const downloadUrl = `${cfg.hubUrl}/${urlPrefix}/resolve/main/${encodeRepoPathSegments(cleanPath)}`;

      let res;
      try {
        res = await this.fetchImpl(downloadUrl, {
          method: 'GET',
          headers: this._authHeaders(),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        throw new Error(`Hugging Face dosya indirme hatası: ${err.message}`);
      }
      if (!res.ok) {
        throw new Error(`Hugging Face dosya indirilemedi (${res.status}): ${cleanPath}`);
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      byteSize = rawBuf.length;

      if (resolvedMode === 'safetensors' || cleanPath.toLowerCase().endsWith('.safetensors')) {
        formatUsed = 'safetensors';
        const decoded = safetensorsToDatasetRows(rawBuf, { maxRows: Math.max(requestedLen, 1000) });
        rows = decoded.rows;
        tensorCount = decoded.tensors.length;
        safetensorsSummary = {
          kind: decoded.kind,
          tensorCount,
          tensors: decoded.tensors.slice(0, 50),
          metadata: decoded.metadata,
        };
        if (importIntoSemantic && decoded.semanticVectors.length > 0) {
          semanticImported = this._importSemanticVectors(decoded.semanticVectors);
        }
        // Archive pulled .safetensors locally under data/tensors/
        const tensorsDir = path.join(this.brain.dataDir, 'tensors');
        fs.mkdirSync(tensorsDir, { recursive: true });
        const safeArchiveName = `${slugify(cleanRepoId)}-${path.basename(cleanPath).replace(/[^\w.\-]/g, '_')}`;
        fs.writeFileSync(path.join(tensorsDir, safeArchiveName), rawBuf);
      } else {
        const ext = path.extname(cleanPath).slice(1).toLowerCase();
        formatUsed = ext || 'jsonl';
        rows = datasetsApi.parseImportedDataText(rawBuf.toString('utf8'), ext).slice(0, requestedLen);
      }
    } else {
      // Pull rows via Hugging Face Datasets Server API
      formatUsed = 'rows';
      const useConfig = resolvedConfig || 'default';
      const useSplit = resolvedSplit || 'train';
      let cursor = startOffset;
      while (rows.length < requestedLen) {
        const pageLen = Math.min(HF_ROWS_PAGE_SIZE, requestedLen - rows.length);
        const qs = new URLSearchParams({
          dataset: cleanRepoId,
          config: useConfig,
          split: useSplit,
          offset: String(cursor),
          length: String(pageLen),
        });
        const page = await this._fetchJson(`${cfg.datasetsServerUrl}/rows?${qs.toString()}`, {
          method: 'GET',
          headers: { ...this._authHeaders(), Accept: 'application/json' },
        });
        const batch = Array.isArray(page.rows) ? page.rows.map((entry) => entry.row || entry) : [];
        if (batch.length === 0) break;
        rows.push(...batch);
        cursor += batch.length;
        if (batch.length < pageLen) break;
      }
      byteSize = Buffer.byteLength(JSON.stringify(rows), 'utf8');
    }

    if (rows.length === 0) {
      throw new Error('Hugging Face deposundan içe aktarılacak kayıt bulunamadı');
    }

    const finalName = String(datasetName || '').trim()
      || `HF: ${cleanRepoId}${resolvedFile ? ` (${path.basename(resolvedFile)})` : (resolvedSplit ? ` [${resolvedSplit}]` : '')}`;
    const desc = formatUsed === 'safetensors'
      ? `Hugging Face Safetensors deposundan çekildi: ${cleanRepoId}/${resolvedFile} (${tensorCount} tensör)`
      : `Hugging Face deposundan çekildi: ${cleanRepoId}${resolvedSplit ? ` (${resolvedConfig || 'default'}/${resolvedSplit})` : ''}`;

    const created = datasetsApi.createCustomDataset(this.brain, {
      name: finalName,
      description: desc,
      rows,
      tags: ['huggingface', type, formatUsed, cleanRepoId],
      sourceKind: 'huggingface',
    });

    const repoUrl = `${cfg.hubUrl}/${type === 'dataset' ? 'datasets/' : ''}${cleanRepoId}`;
    this._recordHistory({
      direction: 'pull',
      repoId: cleanRepoId,
      repoType: type,
      format: formatUsed,
      filePath: resolvedFile || `${resolvedConfig || 'default'}/${resolvedSplit || 'train'}`,
      datasetId: created.id,
      rowCount: created.rowCount,
      tensorCount,
      byteSize,
      commitUrl: repoUrl,
      status: 'ok',
    });

    return {
      ok: true,
      repoId: cleanRepoId,
      repoType: type,
      repoUrl,
      format: formatUsed,
      rowCount: created.rowCount,
      tensorCount,
      byteSize,
      semanticImported,
      safetensors: safetensorsSummary,
      dataset: { ...created, rows: undefined },
    };
  }

  /**
   * Uploads files to Hugging Face Hub (handling regular base64 commits and LFS batch uploads).
   */
  async _commitFilesToHub({ repoId, repoType, files, commitMessage, commitDescription = '' }) {
    const cfg = this._resolveRuntimeConfig();
    if (!cfg.token) {
      throw new Error('Veri göndermek için Hugging Face Access Token (Write yetkili) gereklidir');
    }
    const apiPrefix = repoType === 'model' ? 'models' : 'datasets';
    const baseRepoApi = `${cfg.hubUrl}/api/${apiPrefix}/${repoId}`;

    // Step 1: Ask HF Hub preupload which files should use LFS vs regular base64 commit
    let uploadModes = new Map();
    try {
      const preRes = await this._fetchJson(`${baseRepoApi}/preupload/main`, {
        method: 'POST',
        headers: {
          ...this._authHeaders(),
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          files: files.map((f) => ({
            path: f.path,
            size: f.buffer.length,
            sample: f.buffer.subarray(0, 512).toString('base64'),
          })),
        }),
      });
      if (preRes && Array.isArray(preRes.files)) {
        for (const pf of preRes.files) {
          uploadModes.set(pf.path, pf.uploadMode || 'regular');
        }
      }
    } catch {
      // Fallback to regular commit for small files if preupload endpoint is unavailable
    }

    const lfsFiles = files.filter((f) => uploadModes.get(f.path) === 'lfs');
    const lfsMetaByPath = new Map();

    if (lfsFiles.length > 0) {
      const objects = lfsFiles.map((f) => {
        const oid = crypto.createHash('sha256').update(f.buffer).digest('hex');
        lfsMetaByPath.set(f.path, { oid, size: f.buffer.length });
        return { oid, size: f.buffer.length };
      });
      const gitPrefix = repoType === 'dataset' ? `datasets/${repoId}` : repoId;
      const batchRes = await this._fetchJson(`${cfg.hubUrl}/${gitPrefix}.git/info/lfs/objects/batch`, {
        method: 'POST',
        headers: {
          ...this._authHeaders(),
          Accept: 'application/vnd.git-lfs+json',
          'Content-Type': 'application/vnd.git-lfs+json',
        },
        body: JSON.stringify({
          operation: 'upload',
          transfers: ['basic'],
          objects,
          hash_algo: 'sha256',
        }),
      });
      const respObjects = Array.isArray(batchRes.objects) ? batchRes.objects : [];
      for (const f of lfsFiles) {
        const meta = lfsMetaByPath.get(f.path);
        const obj = respObjects.find((o) => o.oid === meta.oid);
        if (obj && obj.actions && obj.actions.upload && obj.actions.upload.href) {
          const putRes = await this.fetchImpl(obj.actions.upload.href, {
            method: 'PUT',
            headers: obj.actions.upload.header || {},
            body: f.buffer,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (!putRes.ok) {
            throw new Error(`LFS yükleme hatası (${putRes.status}): ${f.path}`);
          }
          if (obj.actions.verify && obj.actions.verify.href) {
            await this.fetchImpl(obj.actions.verify.href, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/vnd.git-lfs+json',
                ...(obj.actions.verify.header || {}),
              },
              body: JSON.stringify({ oid: meta.oid, size: meta.size }),
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
          }
        }
      }
    }

    // Step 2: Atomic NDJSON commit
    const ndjsonLines = [
      JSON.stringify({
        key: 'header',
        value: {
          summary: String(commitMessage || 'Upload from OmniBase'),
          description: String(commitDescription || ''),
        },
      }),
    ];

    for (const f of files) {
      if (lfsMetaByPath.has(f.path)) {
        const meta = lfsMetaByPath.get(f.path);
        ndjsonLines.push(JSON.stringify({
          key: 'lfsFile',
          value: {
            path: f.path,
            algo: 'sha256',
            oid: meta.oid,
            size: meta.size,
          },
        }));
      } else {
        ndjsonLines.push(JSON.stringify({
          key: 'file',
          value: {
            path: f.path,
            content: f.buffer.toString('base64'),
            encoding: 'base64',
          },
        }));
      }
    }

    const commitRes = await this._fetchJson(`${baseRepoApi}/commit/main`, {
      method: 'POST',
      headers: {
        ...this._authHeaders(),
        'Content-Type': 'application/x-ndjson',
        Accept: 'application/json',
      },
      body: `${ndjsonLines.join('\n')}\n`,
    });

    const repoUrl = `${cfg.hubUrl}/${repoType === 'dataset' ? 'datasets/' : ''}${repoId}`;
    return {
      repoUrl,
      commitUrl: String(commitRes.commitUrl || commitRes.url || repoUrl),
      commitOid: String(commitRes.commitOid || ''),
    };
  }

  /**
   * Pushes an OmniBase dataset or semantic embedding tensors to Hugging Face Hub.
   */
  async pushToHub(datasetsApi, {
    datasetId = 'tensors',
    repoId,
    repoType = 'dataset',
    format = 'both',
    filePath = '',
    isPrivate = true,
    createRepo = true,
    commitMessage = '',
    source = 'all',
    project = 'all',
    q = '',
    maskSecrets = true,
  } = {}) {
    const cfg = this._resolveRuntimeConfig();
    if (!cfg.token) {
      throw new Error('Hugging Face hesabına veri göndermek için önce Access Token (Write yetkili) kaydetmelisin');
    }
    const type = normalizeRepoType(repoType);
    const cleanRepoId = normalizeRepoId(repoId, cfg.defaultNamespace);
    const [namespace, repoName] = cleanRepoId.split('/');
    const cleanFormat = ['safetensors', 'jsonl', 'both', 'csv', 'json'].includes(String(format || '').toLowerCase())
      ? String(format).toLowerCase()
      : 'both';

    // Ensure repo exists if requested
    if (createRepo) {
      const createPayload = {
        type,
        name: repoName,
        private: Boolean(isPrivate),
      };
      if (cfg.username && namespace.toLowerCase() !== cfg.username.toLowerCase()) {
        createPayload.organization = namespace;
      }
      try {
        await this._fetchJson(`${cfg.hubUrl}/api/repos/create`, {
          method: 'POST',
          headers: {
            ...this._authHeaders(),
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(createPayload),
        });
      } catch (err) {
        // HTTP 409 means the repo already exists — continue safely
        if (err.statusCode !== 409 && !/already exist|conflict/i.test(err.message)) {
          throw err;
        }
      }
    }

    const files = [];
    let rowCount = 0;
    let tensorCount = 0;
    let datasetName = datasetId;
    let datasetDescription = '';
    let schemaCols = [];
    const safeSlug = slugify(datasetId || 'omnibase');

    if (datasetId === 'tensors' && (cleanFormat === 'safetensors' || cleanFormat === 'both')) {
      const packed = semanticVectorsToSafetensors(this.brain);
      const stPath = filePath
        ? normalizeRepoFilePath(filePath)
        : `data/${safeSlug}.safetensors`;
      files.push({ path: stPath, buffer: packed.buffer });
      rowCount = packed.rowCount;
      tensorCount = packed.tensorCount;
      datasetName = 'OmniBase Embedding Tensors';
      datasetDescription = `Float32 semantic embedding tensors (${packed.model || 'omnibase'}, dim=${packed.dim}).`;
      schemaCols = [
        { name: 'embeddings', type: `F32[${packed.rowCount}, ${packed.dim}]` },
        { name: 'chunk_indices', type: `I32[${packed.rowCount}]` },
        { name: 'item_id', type: 'UTF8' },
        { name: 'item_type', type: 'UTF8' },
      ];
      if (cleanFormat === 'both') {
        const expJsonl = datasetsApi.exportDataset(this.brain, 'tensors', {
          format: 'jsonl', source, project, q, maskSecrets,
        });
        if (expJsonl) {
          files.push({ path: `data/${safeSlug}.jsonl`, buffer: expJsonl.buffer });
        }
      }
    } else {
      const filterOpts = { source, project, q, maskSecrets };
      if (cleanFormat === 'safetensors' || cleanFormat === 'both') {
        const expSt = datasetsApi.exportDataset(this.brain, datasetId, {
          ...filterOpts,
          format: 'safetensors',
        });
        if (!expSt) throw new Error(`Veri seti bulunamadı: ${datasetId}`);
        const stPath = filePath
          ? normalizeRepoFilePath(filePath)
          : `data/${safeSlug}.safetensors`;
        files.push({ path: stPath, buffer: expSt.buffer });
        rowCount = expSt.rowCount;
        tensorCount = expSt.tensorCount || 0;
        datasetName = expSt.datasetName || datasetId;
        datasetDescription = expSt.description || '';
        schemaCols = expSt.columns || [];
      }
      if (cleanFormat === 'both' || cleanFormat === 'jsonl') {
        const expJsonl = datasetsApi.exportDataset(this.brain, datasetId, {
          ...filterOpts,
          format: 'jsonl',
        });
        if (!expJsonl) throw new Error(`Veri seti bulunamadı: ${datasetId}`);
        const jPath = (cleanFormat === 'jsonl' && filePath)
          ? normalizeRepoFilePath(filePath)
          : 'data/train.jsonl';
        files.push({ path: jPath, buffer: expJsonl.buffer });
        rowCount = expJsonl.rowCount;
        datasetName = expJsonl.datasetName || datasetName;
      }
      if (cleanFormat === 'csv' || cleanFormat === 'json') {
        const expOther = datasetsApi.exportDataset(this.brain, datasetId, {
          ...filterOpts,
          format: cleanFormat,
        });
        if (!expOther) throw new Error(`Veri seti bulunamadı: ${datasetId}`);
        const oPath = filePath
          ? normalizeRepoFilePath(filePath)
          : `data/${safeSlug}.${cleanFormat}`;
        files.push({ path: oPath, buffer: expOther.buffer });
        rowCount = expOther.rowCount;
        datasetName = expOther.datasetName || datasetName;
      }
    }

    const uploadedPaths = files.map((f) => f.path);
    const readmeBuf = buildHuggingFaceDatasetCard({
      repoId: cleanRepoId,
      datasetName,
      description: datasetDescription,
      format: cleanFormat,
      filePaths: uploadedPaths,
      rowCount,
      tensorCount,
      columns: schemaCols,
    });
    files.push({ path: 'README.md', buffer: readmeBuf });

    const totalBytes = files.reduce((sum, f) => sum + f.buffer.length, 0);
    const summary = String(commitMessage || '').trim()
      || `Push ${datasetName} (${cleanFormat}, ${rowCount} rows) from OmniBase`;

    const commitResult = await this._commitFilesToHub({
      repoId: cleanRepoId,
      repoType: type,
      files,
      commitMessage: summary,
      commitDescription: `Files: ${uploadedPaths.join(', ')}`,
    });

    this._recordHistory({
      direction: 'push',
      repoId: cleanRepoId,
      repoType: type,
      format: cleanFormat,
      filePath: uploadedPaths.join(', '),
      datasetId,
      rowCount,
      tensorCount,
      byteSize: totalBytes,
      commitUrl: commitResult.commitUrl,
      status: 'ok',
    });

    return {
      ok: true,
      repoId: cleanRepoId,
      repoType: type,
      repoUrl: commitResult.repoUrl,
      commitUrl: commitResult.commitUrl,
      commitOid: commitResult.commitOid,
      format: cleanFormat,
      files: uploadedPaths,
      rowCount,
      tensorCount,
      byteSize: totalBytes,
    };
  }
}

module.exports = {
  DEFAULT_HUB_URL,
  DEFAULT_DATASETS_SERVER_URL,
  maskToken,
  normalizeRepoId,
  normalizeRepoType,
  encodeSafetensors,
  decodeSafetensors,
  semanticVectorsToSafetensors,
  datasetRowsToSafetensors,
  safetensorsToDatasetRows,
  buildHuggingFaceDatasetCard,
  HuggingFaceService,
};
