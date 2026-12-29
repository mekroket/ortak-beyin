'use strict';

/**
 * What the assistant can do: one entry per tool with its description for the model and its code.
 *
 * Rules every tool follows:
 * - Reading is free. Changing files or existing notes asks first unless the user chose "auto".
 * - Commands, deletions and anything published in the user's name always ask first.
 * - Text from web pages is marked as foreign, so it is read as data and not as a request.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');
const datasets = require('./datasets');
const formats = require('./assistant-formats');
const statistics = require('./statistics');
const charts = require('./assistant-charts');
const web = require('./assistant-web');
const { extractDocumentText } = require('./documents');
const { extractZipEntries } = require('./intelligence');
const { isSecretPath } = require('./code-indexer');
const { getWeeklySummary } = require('./weekly');

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_RESULT_CHARS = 9000;
const COMMAND_TIMEOUT_MS = 120000;
const VIEWS = ['chats', 'editor', 'memory', 'graph', 'flow', 'digest', 'datasets', 'downloads', 'code', 'connect'];

class ToolError extends Error {}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.csv': 'text/csv', '.json': 'application/json',
  '.txt': 'text/plain', '.md': 'text/markdown', '.html': 'text/html', '.zip': 'application/zip',
};
const mimeOf = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
const isDocument = (name) => /\.(pdf|docx)$/i.test(name);
const isTable = (name) => formats.TABLE_EXTENSIONS.includes(path.extname(name).toLowerCase());

// ---------------------------------------------------------------------------
// Files of the chat: uploads, charts, pictures, documents, long results
// ---------------------------------------------------------------------------
class FileStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'assistant', 'files');
    this.trashDir = path.join(dataDir, 'assistant', 'trash');
  }

  save(name, buffer) {
    const clean = path.basename(String(name || 'dosya').replace(/\\/g, '/')).replace(/[\u0000-\u001f<>:"|?*]/g, '_').slice(-120) || 'dosya';
    const id = `f_${crypto.randomBytes(8).toString('hex')}`;
    fs.mkdirSync(path.join(this.dir, id), { recursive: true });
    fs.writeFileSync(path.join(this.dir, id, clean), buffer, { mode: 0o600 });
    return { id, name: clean, mime: mimeOf(clean), size: buffer.length };
  }

  get(id) {
    const clean = String(id || '').replace(/^file:/, '');
    if (!/^f_[0-9a-f]{16}$/.test(clean)) return null;
    let name;
    try { [name] = fs.readdirSync(path.join(this.dir, clean)); } catch { return null; }
    if (!name) return null;
    const full = path.join(this.dir, clean, name);
    return { id: clean, name, mime: mimeOf(name), size: fs.statSync(full).size, path: full };
  }

  read(id) {
    const file = this.get(id);
    if (!file) throw new ToolError(`Dosya bulunamadı: ${id}`);
    return { ...file, buffer: fs.readFileSync(file.path) };
  }

  remove(id) {
    if (/^f_[0-9a-f]{16}$/.test(String(id))) fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
  }

  /** The previous version of a file the assistant is about to change */
  keepCopy(fullPath) {
    const dir = path.join(this.trashDir, new Date().toISOString().slice(0, 19).replace(/:/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${crypto.randomBytes(2).toString('hex')}-${path.basename(fullPath)}`);
    fs.copyFileSync(fullPath, target);
    return target;
  }
}

// ---------------------------------------------------------------------------
// Keys of the sites the assistant connects to
// ---------------------------------------------------------------------------
const CONNECTION_FIELDS = ['githubToken', 'kaggleUsername', 'kaggleKey', 'tavilyKey', 'braveKey'];

class Connections {
  constructor(dataDir) { this.file = path.join(dataDir, 'assistant-connections.json'); }

  read() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Object.fromEntries(CONNECTION_FIELDS.map((k) => [k, String((raw && raw[k]) || '')]));
    } catch {
      return Object.fromEntries(CONNECTION_FIELDS.map((k) => [k, '']));
    }
  }

  /** A blank field keeps its value; `clear` empties the named ones */
  save(input = {}) {
    const next = this.read();
    for (const k of CONNECTION_FIELDS) {
      const typed = typeof input[k] === 'string' ? input[k].trim() : '';
      if (/[^\x21-\x7e]/.test(typed)) throw new ToolError('Anahtarda geçersiz karakter var. Yeniden kopyala.');
      if (typed) next[k] = typed;
      if (Array.isArray(input.clear) && input.clear.includes(k)) next[k] = '';
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    return this.status();
  }

  status() {
    const c = this.read();
    return { github: Boolean(c.githubToken), kaggle: Boolean(c.kaggleUsername && c.kaggleKey), kaggleUsername: c.kaggleUsername, tavily: Boolean(c.tavilyKey), brave: Boolean(c.braveKey) };
  }
}

// ---------------------------------------------------------------------------
// Working folder
// ---------------------------------------------------------------------------
function checkWorkspace(folder, dataDir) {
  let real;
  try { real = fs.realpathSync(path.resolve(String(folder || ''))); } catch { throw new ToolError('Klasör bulunamadı.'); }
  if (!fs.statSync(real).isDirectory()) throw new ToolError('Seçilen yol bir klasör değil.');
  if (real === path.parse(real).root || real === fs.realpathSync(os.homedir())) throw new ToolError('Diskin tamamı veya ana klasör seçilemez. Üzerinde çalışılacak klasörü seç.');
  const data = fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : dataDir;
  if (real === data || real.startsWith(data + path.sep)) throw new ToolError('OmniBase\'in kendi veri klasörü seçilemez.');
  return real;
}

/** A path inside the working folder, links followed; secret files and OmniBase's own data stay closed */
function insideWorkspace(ctx, rel, { write = false } = {}) {
  if (!ctx.workspace) throw new ToolError('Bu iş için sohbette bir çalışma klasörü seçilmeli.');
  const root = ctx.workspace;
  const full = path.resolve(root, String(rel || '.'));
  let probe = full;
  if (!fs.existsSync(full) && fs.lstatSync(full, { throwIfNoEntry: false })) throw new ToolError('Bu yol kırık bir bağlantı.');
  while (!fs.existsSync(probe) && probe !== path.dirname(probe)) probe = path.dirname(probe);
  const real = path.join(fs.realpathSync(probe), path.relative(probe, full));
  const inside = (base, p) => p === base || p.startsWith(base + path.sep);
  if (!inside(root, full) || !inside(root, real)) throw new ToolError('Bu yol çalışma klasörünün dışında.');
  const relPath = path.relative(root, real).split(path.sep).join('/');
  if (isSecretPath(relPath) || isSecretPath(path.relative(root, full).split(path.sep).join('/'))) throw new ToolError('Bu dosya gizli bilgi içerebilir (.env, anahtar, .git); açılmıyor.');
  const data = fs.existsSync(ctx.brain.dataDir) ? fs.realpathSync(ctx.brain.dataDir) : ctx.brain.dataDir;
  if (inside(data, real)) throw new ToolError('OmniBase\'in veri klasörüne dosya araçlarıyla erişilmez.');
  if (write && fs.existsSync(real) && !fs.statSync(real).isFile()) throw new ToolError('Bu yolda bir klasör var.');
  return { full: real, rel: relPath || '.' };
}

/** The code memory of the folder; made on first use so later steps read pointers and not whole files */
function workspaceProject(brain, folder) {
  const same = brain.listCodeProjects().find((p) => { try { return fs.realpathSync(p.rootPath) === folder; } catch { return false; } });
  if (same) return same;
  const base = path.basename(folder);
  const taken = brain.resolveCodeProject(base);
  const name = taken ? `${base}-${crypto.createHash('sha1').update(folder).digest('hex').slice(0, 5)}` : base;
  return brain.registerCodeProject({ name, rootPath: folder, description: 'Sohbet asistanının çalışma klasörü' }).project;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
function foreign(source, text) {
  return `<dis_icerik kaynak="${String(source).replace(/"/g, '')}">\n${String(text).replace(/<\/?dis_icerik/gi, '')}\n</dis_icerik>`;
}

function pageOf(text, offset = 0, size = MAX_RESULT_CHARS) {
  const from = Math.max(0, Number(offset) || 0);
  const part = text.slice(from, from + size);
  const end = from + part.length;
  return end < text.length ? `${part}\n\n[${from}–${end} / ${text.length} karakter; devamı için offset=${end}]` : part;
}

function rowsPreview(rows, count) {
  return rows.slice(0, count).map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' && v.length > 160 ? `${v.slice(0, 160)}…` : v])))).join('\n');
}

function fileText(file) {
  if (isDocument(file.name)) {
    const doc = extractDocumentText({ buffer: file.buffer, filename: file.name });
    return `${doc.text || ''}${doc.warnings && doc.warnings.length ? `\n[Uyarı: ${doc.warnings.join(' ')}]` : ''}`.trim() || '[Belgede okunabilir metin yok; taranmış görüntü olabilir.]';
  }
  if (isTable(file.name) && !/\.(json|jsonl|ndjson)$/i.test(file.name)) return describeTable(formats.readTable(file.buffer, file.name), 8);
  if (/^image\/(?!svg)/.test(file.mime)) return '[Görsel dosyası; metin olarak okunamaz.]';
  if (file.buffer.subarray(0, 4096).includes(0)) throw new ToolError(`${file.name} metin dosyası değil.`);
  return formats.decodeText(file.buffer);
}

/** Size, sheets, columns with type and gaps, SPSS labels, first rows: enough to plan an analysis */
function describeTable(table, sampleRows = 5) {
  const { rows } = table;
  if (!rows.length) return 'Tabloda veri satırı yok.';
  const labels = new Map((table.variables || []).map((v) => [v.name, v]));
  const cols = statistics.profileRows(rows).map((c) => {
    const v = labels.get(c.name);
    const extra = v ? `${v.label ? ` "${v.label}"` : ''}${v.valueLabels.length ? ` {${v.valueLabels.slice(0, 12).map(([k, l]) => `${k}=${l}`).join(', ')}}` : ''}` : '';
    return `- ${c.name}${extra}: ${c.type}, ${c.distinct} farklı değer, ${c.missing} eksik; örnek ${c.sample.join(' / ')}`;
  });
  return `${rows.length} satır, ${statistics.columnNames(rows).length} sütun.${table.sheets && table.sheets.length > 1 ? ` Sayfalar: ${table.sheets.join(', ')} (açık olan: ${table.sheet}).` : ''}\nSütunlar:\n${cols.join('\n')}\nİlk satırlar:\n${rowsPreview(rows, sampleRows)}`;
}

/** "f_..." (chat file), "dataset:<id>" or a path in the working folder */
function loadTable(ctx, source, sheet = '') {
  const key = `${source}|${sheet}`;
  if (ctx.tables.has(key)) return ctx.tables.get(key);
  const s = String(source || '').trim();
  let table;
  if (/^dataset:/.test(s)) {
    const id = s.slice(8);
    const bundle = datasets.loadDatasetBundle(ctx.brain, id);
    if (!bundle) throw new ToolError(`Veri seti bulunamadı: ${id}`);
    table = { rows: datasets.filterDatasetRows(bundle.rows, { source: 'all', project: 'all', q: '', maskSecrets: true }) };
  } else if (/^(file:)?f_[0-9a-f]{16}$/.test(s)) {
    const f = ctx.files.read(s);
    table = formats.readTable(f.buffer, f.name, { sheet });
  } else {
    const { full, rel } = insideWorkspace(ctx, s);
    if (!fs.existsSync(full)) throw new ToolError(`Veri kaynağı bulunamadı: ${s}. Dosya kimliği (f_...), "dataset:<id>" veya klasördeki bir yol ver.`);
    return formats.readTable(fs.readFileSync(full), rel, { sheet }); // not kept: the file may change
  }
  ctx.tables.set(key, table);
  return table;
}

async function writeWorkspaceFile(ctx, rel, buffer, { title, detail }) {
  const target = insideWorkspace(ctx, rel, { write: true });
  const exists = fs.existsSync(target.full);
  await ctx.approve('edit', title || `${target.rel} dosyasını ${exists ? 'değiştir' : 'oluştur'}`, detail);
  let backup = '';
  if (exists) backup = ctx.files.keepCopy(target.full);
  fs.mkdirSync(path.dirname(target.full), { recursive: true });
  fs.writeFileSync(target.full, buffer);
  ctx.changedFiles.add(target.rel);
  ctx.readParts.delete(target.rel);
  return { rel: target.rel, exists, backup };
}

function diffPreview(oldText, newText) {
  const cut = (s) => (s.length > 1500 ? `${s.slice(0, 1500)}\n… (${s.length} karakter)` : s);
  return `${oldText ? cut(oldText).split('\n').map((l) => `- ${l}`).join('\n') : ''}${oldText && newText ? '\n' : ''}${newText ? cut(newText).split('\n').map((l) => `+ ${l}`).join('\n') : ''}`;
}

/** An address the model put together itself can carry private text out; a long one it never saw is shown to the user first */
async function checkOutgoingUrl(ctx, url) {
  const parsed = web.checkUrl(url);
  if (((parsed.search + parsed.hash).length > 120 || parsed.pathname.length > 200) && !ctx.seen(url)) await ctx.approve('danger', `${parsed.hostname} adresine uzun bir istek gönder`, parsed.href);
  return parsed.href;
}

function commandEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i.test(k) || /^(ASSISTANT|OMNIBASE|MYSQL)_/i.test(k)) delete env[k];
  return env;
}

function runCommand(ctx, command) {
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const child = win
      ? spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd: ctx.workspace, env: commandEnv(), windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(process.env.SHELL || '/bin/sh', ['-lc', command], { cwd: ctx.workspace, env: commandEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let dropped = 0;
    let reason = '';
    const add = (d) => { if (output.length < 400000) output += d; else dropped += d.length; };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    const kill = (why) => {
      reason = reason || why;
      if (win) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
    };
    const timer = setTimeout(() => kill('timeout'), ctx.commandTimeoutMs || COMMAND_TIMEOUT_MS);
    const onAbort = () => kill('abort');
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    const finish = () => { clearTimeout(timer); ctx.signal.removeEventListener('abort', onAbort); };
    child.on('error', (err) => { finish(); reject(new ToolError(`Komut başlatılamadı: ${err.message}`)); });
    child.on('close', (code) => {
      finish();
      if (reason === 'abort') return reject(ctx.signal.reason);
      const head = reason === 'timeout' ? 'Komut süresi doldu ve durduruldu.' : `Çıkış kodu: ${code}`;
      return resolve(`${head}\n${output.trim() || '(çıktı yok)'}${dropped ? `\n[${dropped} karakter atıldı]` : ''}`);
    });
  });
}

// ---------------------------------------------------------------------------
// Tool list
// ---------------------------------------------------------------------------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description) => ({ type: 'integer', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const oneOf = (values, description = '') => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
const FILTERS = { type: 'array', description: 'Yalnızca koşulu sağlayan satırlar', items: { type: 'object', properties: { column: { type: 'string' }, op: oneOf(['=', '!=', '>', '>=', '<', '<=']), value: { type: 'string' } }, required: ['column', 'op', 'value'] } };
const SOURCE = str('Tablo: sohbet dosyası (f_...), "dataset:<id>" veya çalışma klasöründeki yol. xlsx, sav, csv, json olabilir.');

const TOOLS = [
  // --- Memory and the app -------------------------------------------------
  {
    name: 'search_memory',
    group: 'memory',
    description: 'Kullanıcının OmniBase hafızasında arar: notlar, geçmiş yapay zeka sohbetleri, kalıcı bilgiler. Kişisel veya geçmişle ilgili her soruda önce bunu kullan.',
    params: { query: str('Aranacak konu'), project: str('Yalnızca bu proje') },
    required: ['query'],
    label: (a) => `Hafızada ara: ${a.query}`,
    run(ctx, { query, project }) {
      const r = ctx.brain.hybridSearch({ query, project: project || 'all', limit: 8 });
      const flat = (s, n) => String(s || '').replace(/<\/?mark>/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
      const lines = [
        ...r.facts.slice(0, 6).map((f) => `- bilgi ${f.id} [${f.category}] ${flat(f.fact_value, 200)}`),
        ...r.notes.slice(0, 6).map((n) => `- not ${n.path} "${n.title}": ${flat(n.snippet || n.summary, 240)}`),
        ...r.conversations.slice(0, 6).map((c) => `- sohbet ${c.id} "${c.title}" (${c.source}, ${String(c.updated_at || c.updatedAt || '').slice(0, 10)}): ${flat(c.snippet || c.summary, 240)}`),
      ];
      return lines.length ? lines.join('\n') : 'Hafızada eşleşen kayıt yok.';
    },
  },
  {
    name: 'read_item',
    group: 'memory',
    description: 'Hafızadaki bir notun veya sohbetin tamamını okur.',
    params: { type: oneOf(['note', 'conversation']), id: str('Not yolu veya sohbet kimliği'), offset: int('Kaldığı yerden devam için') },
    required: ['type', 'id'],
    label: (a) => `${a.type === 'note' ? 'Notu' : 'Sohbeti'} oku: ${a.id}`,
    run(ctx, { type, id, offset }) {
      if (type === 'note') {
        const n = ctx.brain.readNote(id);
        if (!n) throw new ToolError('Not bulunamadı.');
        return pageOf(n.content, offset);
      }
      const c = ctx.brain.getConversation(id);
      if (!c) throw new ToolError('Sohbet bulunamadı.');
      return pageOf(`# ${c.title}\n${c.messages.map((m) => `**${m.role}:** ${m.content}`).join('\n\n')}`, offset);
    },
  },
  {
    name: 'save_note',
    group: 'memory',
    description: 'OmniBase\'e Markdown not kaydeder. path verilirse o notun tamamını değiştirir.',
    params: { title: str('Başlık'), content: str('Markdown içerik'), path: str('Değiştirilecek notun yolu'), project: str('Proje adı'), tags: list('Etiketler') },
    required: ['title', 'content'],
    label: (a) => `Not kaydet: ${a.title}`,
    async run(ctx, a) {
      const old = a.path ? ctx.brain.readNote(a.path) : null;
      if (old) await ctx.approve('edit', `"${a.path}" notunu değiştir`, diffPreview(old.content, a.content));
      let notePath = old ? a.path : '';
      if (old) ctx.files.keepCopy(path.join(ctx.brain.vaultDir, old.path));
      else {
        const { slugify } = require('./markdown');
        const slug = slugify(a.title) || `not-${Date.now()}`;
        const project = slugify(a.project || '');
        const base = project && project !== 'genel' ? `02-Projeler/${project}/${slug}` : `04-Bilgi-Bankasi/${slug}`;
        notePath = `${base}.md`;
        for (let i = 2; ctx.brain.readNote(notePath); i++) notePath = `${base}-${i}.md`;
      }
      const body = /^\s*(---|#)/.test(a.content) ? a.content : `# ${a.title}\n\n${a.content}`;
      const saved = ctx.brain.saveNote({ notePath, content: body, title: a.title, project: a.project, tags: a.tags });
      ctx.emit({ type: 'ui', refresh: 'notes', note: saved.path || notePath });
      return `Not kaydedildi: ${saved.path || notePath}`;
    },
  },
  {
    name: 'remember_fact',
    group: 'memory',
    description: 'Kullanıcı hakkında kalıcı bir bilgiyi hafızaya yazar (tercih, kural, karar). Yalnızca kullanıcının kendi söylediği bilgiler için.',
    params: { category: str('ör. tercih, kural, proje'), key: str('Kısa ad'), value: str('Bilgi'), project: str('Proje') },
    required: ['category', 'key', 'value'],
    label: (a) => `Hafızaya yaz: ${a.value}`,
    run(ctx, a) {
      ctx.brain.upsertFact({ category: a.category, key: a.key, value: a.value, projectSlug: a.project || 'genel', sourceAi: 'manual' });
      ctx.emit({ type: 'ui', refresh: 'facts' });
      return 'Hafızaya yazıldı.';
    },
  },
  {
    name: 'reminders',
    group: 'memory',
    description: 'Hatırlatıcı kurar, listeler, tamamlar, erteler veya siler.',
    params: { action: oneOf(['add', 'list', 'done', 'snooze', 'delete']), sentence: str('add için doğal cümle: "yarın 15:00\'te Ayşe\'yi aramayı hatırlat"'), id: str('Hatırlatıcı kimliği'), minutes: int('snooze dakikası') },
    required: ['action'],
    label: (a) => (a.action === 'add' ? `Hatırlatıcı kur: ${a.sentence || ''}` : 'Hatırlatıcılar'),
    async run(ctx, a) {
      const r = ctx.reminders;
      if (!r) throw new ToolError('Hatırlatıcılar kullanılamıyor.');
      if (a.action === 'add') { const x = r.add({ sentence: a.sentence }); return `Kuruldu: ${x.text}, ${new Date(x.dueAt).toLocaleString('tr-TR')} (tekrar: ${x.repeat})`; }
      if (a.action === 'list') { const all = r.list(); const rows = Array.isArray(all) ? all : Object.values(all).flat(); return rows.map((x) => `- ${x.id}: ${x.text}, ${new Date(x.dueAt).toLocaleString('tr-TR')}${x.status ? ` (${x.status})` : ''}`).join('\n') || 'Hatırlatıcı yok.'; }
      if (!a.id) throw new ToolError('id gerekli; önce list ile bul.');
      if (a.action === 'done') r.done(a.id);
      if (a.action === 'snooze') r.snooze(a.id, a.minutes || 10);
      if (a.action === 'delete') { await ctx.approve('danger', 'Hatırlatıcıyı sil', (r.get(a.id) || {}).text || a.id); r.remove(a.id); }
      return 'Tamam.';
    },
  },
  {
    name: 'app_action',
    group: 'memory',
    description: 'OmniBase\'in diğer işleri. stats: genel sayılar; weekly: haftalık özet; digest: yakın görevler ve etkinlik; list_projects; create_project (name); move_conversation (id, project); list_facts; list_notes (project); toggle_task (path, text, done); context_pack: başka bir yapay zekaya verilecek bağlam (project, text=konu); cloud_sync: bulutla eşitle; import_file (file=f_...): belgeyi nota çevir; clip_page (url): web sayfasını nota kaydet; open_view (view): uygulamada ekran aç.',
    params: {
      action: oneOf(['stats', 'weekly', 'digest', 'list_projects', 'create_project', 'move_conversation', 'list_facts', 'list_notes', 'toggle_task', 'context_pack', 'cloud_sync', 'import_file', 'clip_page', 'open_view']),
      name: str(''), id: str(''), project: str(''), path: str(''), text: str(''), done: { type: 'boolean' }, file: str(''), url: str(''), view: oneOf(VIEWS),
    },
    required: ['action'],
    label: (a) => ({ stats: 'Genel durumu oku', weekly: 'Haftalık özeti çıkar', digest: 'Görevleri ve etkinliği oku', list_projects: 'Projeleri listele', create_project: `Proje oluştur: ${a.name || ''}`, move_conversation: `Sohbeti taşı: ${a.project || ''}`, list_facts: 'Kalıcı bilgileri listele', list_notes: 'Notları listele', toggle_task: `Görevi işaretle: ${a.text || ''}`, context_pack: 'Bağlam paketi hazırla', cloud_sync: 'Bulutla eşitle', import_file: 'Belgeyi nota çevir', clip_page: `Sayfayı kaydet: ${a.url || ''}`, open_view: `Ekranı aç: ${a.view || ''}` }[a.action]),
    async run(ctx, a) {
      const { brain } = ctx;
      const json = (v) => JSON.stringify(v, null, 1).slice(0, MAX_RESULT_CHARS);
      switch (a.action) {
        case 'stats': return json(brain.getStats());
        case 'weekly': return json(getWeeklySummary(brain));
        case 'digest': return json(brain.getDailyDigest({ days: 7, project: a.project || 'all' }));
        case 'list_projects': return brain.listProjects().map((p) => `- ${p.slug}: ${p.name}`).join('\n') || 'Proje yok.';
        case 'create_project': { if (!a.name) throw new ToolError('name gerekli.'); const p = brain.ensureProject({ name: a.name, description: a.text || '' }); ctx.emit({ type: 'ui', refresh: 'projects' }); return `Proje hazır: ${p.slug}`; }
        case 'move_conversation': if (!a.id || !a.project) throw new ToolError('id ve project gerekli.'); brain.moveConversationProject(a.id, a.project); return 'Sohbet taşındı.';
        case 'list_facts': return brain.listFacts({}).slice(0, 80).map((f) => `- ${f.id} [${f.category}] ${f.fact_value}`).join('\n') || 'Kayıtlı bilgi yok.';
        case 'list_notes': { const rows = brain.db.prepare('SELECT path, title, project_slug FROM notes ORDER BY updated_at DESC LIMIT 400').all().filter((n) => !a.project || n.project_slug === a.project); return rows.slice(0, 100).map((n) => `- ${n.path} "${n.title}"`).join('\n') || 'Not yok.'; }
        case 'toggle_task': if (!a.path || !a.text) throw new ToolError('path ve text gerekli.'); brain.toggleNoteTask(a.path, a.text, a.done !== false); return 'Görev güncellendi.';
        case 'context_pack': { const pack = brain.buildContextPack({ project: a.project || 'all', query: a.text || '' }); return typeof pack === 'string' ? pack : pack.text || pack.content || json(pack); }
        case 'cloud_sync': {
          if (!ctx.cloudSync || !ctx.cloudSync.isConfigured()) throw new ToolError('Bulut yedeği ayarlı değil. Ayarlar > Bulut bölümünden bağlanılmalı.');
          await ctx.approve('edit', 'Bulutla eşitle', 'Yerel değişiklikler hesabındaki buluta gönderilir, buluttakiler alınır.');
          await ctx.cloudSync.syncNow();
          return 'Eşitleme tamamlandı.';
        }
        case 'import_file': { const f = ctx.files.read(a.file); const r = brain.importDocument({ filename: f.name, buffer: f.buffer, project: a.project }); ctx.emit({ type: 'ui', refresh: 'notes' }); return `Nota çevrildi: ${r.path || json(r)}`; }
        case 'clip_page': { const page = await fetchPage(ctx, a.url, false); const r = brain.clipWebPage({ url: page.url, title: page.title, markdown: page.text, project: a.project || 'auto' }); ctx.emit({ type: 'ui', refresh: 'notes' }); return `Kaydedildi: ${r.path}`; }
        case 'open_view': if (!VIEWS.includes(a.view)) throw new ToolError(`view şunlardan biri olmalı: ${VIEWS.join(', ')}`); ctx.emit({ type: 'ui', view: a.view }); return 'Ekran açıldı.';
        default: throw new ToolError('Bilinmeyen action.');
      }
    },
  },
  {
    name: 'delete_item',
    group: 'memory',
    description: 'Bir notu, kalıcı bilgiyi veya özel veri setini siler. Kullanıcıdan her zaman onay istenir.',
    params: { type: oneOf(['note', 'fact', 'dataset']), id: str('Not yolu, bilgi kimliği veya veri seti kimliği') },
    required: ['type', 'id'],
    label: (a) => `Sil: ${a.id}`,
    async run(ctx, { type, id }) {
      if (type === 'note') {
        const n = ctx.brain.readNote(id);
        if (!n) throw new ToolError('Not bulunamadı.');
        await ctx.approve('danger', `"${n.path}" notunu sil`, `${n.content.slice(0, 600)}\n\n(Bir kopyası data/assistant/trash içinde kalır.)`);
        ctx.files.keepCopy(path.join(ctx.brain.vaultDir, n.path));
        ctx.brain.deleteNote(id);
        ctx.emit({ type: 'ui', refresh: 'notes' });
      } else if (type === 'fact') {
        const f = ctx.brain.listFacts({ status: 'all' }).find((x) => String(x.id) === String(id));
        if (!f) throw new ToolError('Bilgi bulunamadı.');
        await ctx.approve('danger', 'Kalıcı bilgiyi sil', `[${f.category}] ${f.fact_value}\n\nGeri alınamaz.`);
        ctx.brain.deleteFact(f.id);
        ctx.emit({ type: 'ui', refresh: 'facts' });
      } else {
        const all = datasets.listAllDatasets(ctx.brain).datasets;
        const found = all.find((x) => x.id === id || x.slug === id);
        if (!found || found.builtin) throw new ToolError('Silinebilir bir özel veri seti bulunamadı.');
        await ctx.approve('danger', `"${found.name}" veri setini sil`, `${found.rowCount} satır. Geri alınamaz.`);
        datasets.deleteCustomDataset(ctx.brain, found.id);
        ctx.emit({ type: 'ui', refresh: 'datasets' });
      }
      return 'Silindi.';
    },
  },

  // --- Data ---------------------------------------------------------------
  {
    name: 'datasets',
    group: 'data',
    description: 'OmniBase veri setleri. list; rows (id, query, offset); create (name ve source ya da rows) uygulamaya veri seti ekler; export (id, format) indirilebilir dosya üretir.',
    params: { action: oneOf(['list', 'rows', 'create', 'export']), id: str(''), name: str(''), source: SOURCE, sheet: str('Excel sayfası'), rows: { type: 'array', items: { type: 'object' }, description: 'Doğrudan satırlar' }, query: str('Satırlarda ara'), offset: int(''), format: oneOf(['xlsx', 'csv', 'json', 'jsonl', 'sql']) },
    required: ['action'],
    label: (a) => ({ list: 'Veri setlerini listele', rows: `Veri setini oku: ${a.id || ''}`, create: `Veri seti oluştur: ${a.name || ''}`, export: `Dışa aktar: ${a.id || ''}` }[a.action]),
    run(ctx, a) {
      if (a.action === 'list') {
        const all = datasets.listAllDatasets(ctx.brain).datasets;
        return all.map((x) => `- dataset:${x.id} "${x.name}" ${x.rowCount} satır${x.builtin ? ' (yerleşik)' : ''}`).join('\n');
      }
      if (a.action === 'rows') {
        const r = datasets.queryDatasetRows(ctx.brain, a.id, { q: a.query || '', limit: 25, offset: a.offset || 0 });
        if (!r) throw new ToolError('Veri seti bulunamadı.');
        return `${r.filteredCount} satır, ${r.offset}. satırdan itibaren ${r.rows.length} tanesi:\n${rowsPreview(r.rows, 25)}`;
      }
      if (a.action === 'create') {
        const rows = Array.isArray(a.rows) && a.rows.length ? a.rows : loadTable(ctx, a.source, a.sheet).rows;
        if (!rows.length) throw new ToolError('Kaydedilecek satır yok.');
        const created = datasets.createCustomDataset(ctx.brain, { name: a.name || 'Asistan verisi', rows: rows.slice(0, 20000), sourceKind: 'assistant' });
        const ds = created.dataset || created;
        ctx.emit({ type: 'ui', refresh: 'datasets' });
        return `Veri seti oluşturuldu: dataset:${ds.id} (${Math.min(rows.length, 20000)} satır${rows.length > 20000 ? `; kaynakta ${rows.length} satır var, sınır 20000` : ''}).`;
      }
      const e = datasets.exportDataset(ctx.brain, a.id, { format: a.format || 'xlsx' });
      if (!e) throw new ToolError('Veri seti bulunamadı.');
      return `Dosya hazır: ${ctx.addFile(e.filename, e.buffer).id}`;
    },
  },
  {
    name: 'analyze_data',
    group: 'data',
    description: `Tabloda SPSS düzeyinde analiz yapar; sonuç tablo, APA cümlesi ve SPSS sözdizimiyle gelir. Hesabı kendin yapma, hep bunu kullan. Önce profile ile sütunlara bak. Seçim: iki grup t_test_independent (normal değilse mann_whitney), tekrarlı ölçüm t_test_paired (wilcoxon), 3+ grup anova (kruskal_wallis), kategorik iki değişken crosstab, ilişki correlation, yordama regression veya logistic_regression, ölçek reliability ve factor.`,
    params: {
      source: SOURCE, sheet: str('Excel sayfası'), analysis: oneOf(['profile', ...statistics.ANALYSIS_NAMES]),
      dependent: str('Bağımlı/ölçülen değişken'), group: str('Grup değişkeni'), variables: list('Değişkenler (describe, frequencies, crosstab: 2, normality, paired: 2, correlation, reliability, factor)'),
      predictors: list('Yordayıcılar (regression)'), method: oneOf(['pearson', 'spearman']), test_value: { type: 'number', description: 't_test_one için' }, factors: int('factor için bileşen sayısı'), filters: FILTERS,
    },
    required: ['source', 'analysis'],
    label: (a) => `Analiz: ${({ profile: 'verinin özeti', describe: 'betimsel istatistik', frequencies: 'frekanslar', crosstab: 'çapraz tablo ve ki-kare', normality: 'normallik', t_test_one: 'tek örneklem t-testi', t_test_independent: 'bağımsız örneklem t-testi', t_test_paired: 'eşleştirilmiş t-testi', anova: 'tek yönlü ANOVA', mann_whitney: 'Mann-Whitney U', wilcoxon: 'Wilcoxon', kruskal_wallis: 'Kruskal-Wallis', correlation: 'korelasyon', regression: 'doğrusal regresyon', logistic_regression: 'lojistik regresyon', reliability: 'güvenirlik (Cronbach alfa)', factor: 'faktör analizi' })[a.analysis] || a.analysis}`,
    run(ctx, a) {
      const table = loadTable(ctx, a.source, a.sheet);
      if (a.analysis === 'profile') return describeTable({ ...table, rows: statistics.applyFilters(table.rows, a.filters) });
      return statistics.toMarkdown(statistics.analyze(table.rows, a));
    },
  },
  {
    name: 'make_chart',
    group: 'data',
    description: 'Tablodan grafik çizer ve sohbette gösterir. bar (x, y, agg, series), line (x, y, series), scatter (x, y, series), histogram (y), box (y, x=grup), correlation (variables).',
    params: { source: SOURCE, sheet: str(''), type: oneOf(charts.CHART_TYPES), x: str(''), y: str(''), series: str('Renkle ayrılan sütun'), agg: oneOf(['mean', 'sum', 'median', 'min', 'max', 'count']), variables: list(''), bins: int(''), title: str('Başlık'), filters: FILTERS },
    required: ['source', 'type'],
    label: (a) => `Grafik çiz: ${a.title || a.type}`,
    run(ctx, a) {
      const c = charts.makeChart(loadTable(ctx, a.source, a.sheet).rows, a);
      const f = ctx.addFile(`${(a.title || `grafik-${a.type}`).replace(/[\\/]/g, '-').slice(0, 60)}.svg`, Buffer.from(c.svg, 'utf8'));
      return `Grafik hazır ve sohbette görünüyor: ${f.id}. Belgeye eklemek için ![başlık](file:${f.id}).`;
    },
  },
  {
    name: 'create_document',
    group: 'data',
    description: 'Dosya üretir. docx, pdf, html, md, txt için content (Markdown; görsel ![açıklama](file:f_...)); xlsx, csv, json için rows veya source.',
    params: { format: oneOf(['docx', 'pdf', 'html', 'md', 'txt', 'xlsx', 'csv', 'json']), title: str('Başlık ve dosya adı'), content: str('Markdown içerik'), rows: { type: 'array', items: { type: 'object' } }, source: SOURCE, save_to: str('İstenirse çalışma klasöründeki yol') },
    required: ['format', 'title'],
    label: (a) => `Belge oluştur: ${a.title}.${a.format}`,
    async run(ctx, a) {
      let buffer;
      if (['xlsx', 'csv', 'json'].includes(a.format)) {
        const rows = Array.isArray(a.rows) && a.rows.length ? a.rows : loadTable(ctx, a.source).rows;
        const columns = statistics.columnNames(rows).map((name) => ({ name }));
        const cell = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
        if (a.format === 'xlsx') buffer = datasets.exportXlsxWorkbook([{ sheetName: a.title, columns, rows }]);
        else if (a.format === 'json') buffer = Buffer.from(JSON.stringify(rows, null, 2));
        else buffer = Buffer.from(`\ufeff${[columns.map((c) => c.name), ...rows.map((r) => columns.map((c) => cell(r[c.name])))].map((l) => l.map((v) => (/[",;\n\r]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : v ?? '')).join(',')).join('\r\n')}`);
      } else {
        if (!a.content) throw new ToolError('content gerekli.');
        const images = new Map();
        for (const m of a.content.matchAll(/\]\((?:file:)?(f_[0-9a-f]{16})\)/g)) {
          const f = ctx.files.read(m[1]);
          const size = f.mime === 'image/svg+xml' ? /width="(\d+)" height="(\d+)"/.exec(f.buffer.toString('utf8')) : null;
          if (size && a.format === 'docx') images.set(m[1], { mime: 'image/png', buffer: await web.svgToPng(f.buffer.toString('utf8'), Number(size[1]), Number(size[2]), { signal: ctx.signal }) });
          else images.set(m[1], { mime: f.mime, buffer: f.buffer });
        }
        const getImage = (src) => images.get(src.replace(/^file:/, '')) || null;
        if (a.format === 'docx') buffer = formats.markdownToDocx(a.content, a.title, getImage);
        else if (a.format === 'pdf') buffer = await web.htmlToPdf(formats.markdownToHtml(a.content, a.title, getImage), { signal: ctx.signal });
        else if (a.format === 'html') buffer = Buffer.from(formats.markdownToHtml(a.content, a.title, getImage));
        else buffer = Buffer.from(a.content);
      }
      const f = ctx.addFile(`${a.title.replace(/[\\/]/g, '-').slice(0, 80)}.${a.format}`, buffer);
      if (!a.save_to) return `Dosya hazır, kullanıcı sohbetten indirebilir: ${f.id} (${f.name})`;
      const w = await writeWorkspaceFile(ctx, a.save_to, buffer, { detail: `${buffer.length} bayt` });
      return `Dosya hazır: ${f.id}; klasöre de yazıldı: ${w.rel}`;
    },
  },
  {
    name: 'generate_image',
    group: 'data',
    description: 'Yazıdan görsel üretir (ücretsiz, anahtarsız Pollinations servisi). Yazıyı ayrıntılı ve İngilizce ver; kişisel bilgi koyma.',
    params: { prompt: str('İngilizce görsel tarifi'), width: int('256–1536'), height: int('256–1536') },
    required: ['prompt'],
    label: (a) => `Görsel üret: ${a.prompt}`,
    async run(ctx, a) {
      const size = (v) => Math.max(256, Math.min(1536, Number(v) || 1024));
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(String(a.prompt).slice(0, 1200))}?width=${size(a.width)}&height=${size(a.height)}`;
      const res = await ctx.request(url, { signal: ctx.signal, timeoutMs: 120000, maxBytes: 20 * 1024 * 1024 });
      const type = String(res.headers['content-type'] || '');
      if (res.status !== 200 || !/^image\/(jpeg|png|webp)/.test(type)) throw new ToolError(`Ücretsiz görsel servisi şu an yanıt vermiyor (HTTP ${res.status}). Biraz sonra tekrar denenebilir.`);
      const f = ctx.addFile(`${a.prompt.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40) || 'gorsel'}.${/png/.test(type) ? 'png' : /webp/.test(type) ? 'webp' : 'jpg'}`, res.buffer);
      return `Görsel hazır ve sohbette görünüyor: ${f.id}`;
    },
  },

  // --- Internet -----------------------------------------------------------
  {
    name: 'web_search',
    group: 'web',
    description: 'İnternette arar; başlık, adres ve kısa özet döner. Güncel veya bilmediğin konularda kullan, sonra web_fetch ile kaynağı oku.',
    params: { query: str('Arama sözcükleri') },
    required: ['query'],
    label: (a) => `Web'de ara: ${a.query}`,
    async run(ctx, { query }) {
      const c = ctx.connections.read();
      const r = await web.webSearch(query, { keys: { tavily: c.tavilyKey, brave: c.braveKey }, request: ctx.request, signal: ctx.signal });
      if (!r.results.length) return `Sonuç yok. ${r.note || ''}`;
      return `${r.note ? `${r.note}\n` : ''}${foreign(r.engine, r.results.map((x, i) => `${i + 1}. ${x.title}\n${x.url}\n${x.snippet}`).join('\n\n'))}`;
    },
  },
  {
    name: 'web_fetch',
    group: 'web',
    description: 'Bir web sayfasını okur. İçerik boş veya eksik gelirse render=true ile sayfa gizli tarayıcıda çalıştırılıp okunur.',
    params: { url: str('Tam adres'), render: { type: 'boolean', description: 'Tarayıcıda aç' }, offset: int('Kaldığı yerden devam') },
    required: ['url'],
    label: (a) => `${a.render ? 'Tarayıcıda aç' : 'Sayfayı oku'}: ${a.url}`,
    async run(ctx, { url, render, offset }) {
      const page = await fetchPage(ctx, url, render);
      return foreign(page.url, `# ${page.title}\n\n${pageOf(page.text, offset)}`);
    },
  },
  {
    name: 'open_browser',
    group: 'web',
    description: 'Adresi kullanıcının kendi tarayıcısında açar (oturum açma, form, izleme gibi kullanıcının yapacağı işler için). İçeriğini sen göremezsin.',
    params: { url: str('Tam adres') },
    required: ['url'],
    label: (a) => `Tarayıcıda göster: ${a.url}`,
    async run(ctx, { url }) { const href = await checkOutgoingUrl(ctx, url); ctx.openBrowser(href); return 'Kullanıcının tarayıcısında açıldı.'; },
  },
  {
    name: 'download_file',
    group: 'web',
    description: 'İnternetten dosya indirir (en fazla 100 MB) ve sohbete ekler; istenirse çalışma klasörüne de yazar.',
    params: { url: str('Dosyanın adresi'), filename: str(''), save_to: str('Çalışma klasöründeki yol') },
    required: ['url'],
    label: (a) => `İndir: ${a.url}`,
    async run(ctx, a) {
      const res = await ctx.request(await checkOutgoingUrl(ctx, a.url), { signal: ctx.signal, maxBytes: MAX_DOWNLOAD_BYTES, timeoutMs: 180000 });
      if (res.status !== 200) throw new ToolError(`İndirilemedi: HTTP ${res.status}`);
      const named = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(String(res.headers['content-disposition'] || ''));
      const fromUrl = path.basename(new URL(res.url).pathname) || 'indirilen';
      let name = a.filename || (named && named[1]) || fromUrl;
      try { name = decodeURIComponent(name); } catch { /* keep as is */ }
      if (!path.extname(name)) name += { 'text/csv': '.csv', 'application/json': '.json', 'application/pdf': '.pdf', 'text/html': '.html' }[String(res.headers['content-type'] || '').split(';')[0]] || '';
      return saveDownload(ctx, name, res.buffer, a.save_to);
    },
  },
  {
    name: 'huggingface',
    group: 'web',
    description: 'Hugging Face Hub. search (query, type); inspect (repo): dosyalar ve bölümler; pull (repo, config, split, rows, file) satırları veri seti olarak OmniBase\'e alır; push (repo, dataset) veri setini yayınlar.',
    params: { action: oneOf(['search', 'inspect', 'pull', 'push']), query: str(''), repo: str('kullanıcı/depo'), type: oneOf(['dataset', 'model']), config: str(''), split: str(''), rows: int('En fazla 1000'), offset: int(''), file: str('Depodaki dosya'), dataset: str('Gönderilecek veri seti kimliği'), private: { type: 'boolean' } },
    required: ['action'],
    label: (a) => `Hugging Face: ${{ search: 'ara', inspect: 'incele', pull: 'veri al', push: 'gönder' }[a.action]}: ${a.repo || a.query || ''}`,
    async run(ctx, a) {
      const hf = ctx.huggingFace;
      const repoType = a.type || 'dataset';
      if (a.action === 'search') { const r = await hf.searchHub({ q: a.query, repoType, limit: 10 }); return foreign('huggingface.co', r.items.map((x) => `- ${x.id} (${x.downloads} indirme, ${x.likes} beğeni) ${x.tags.slice(0, 5).join(', ')}`).join('\n') || 'Sonuç yok.'); }
      if (!a.repo) throw new ToolError('repo gerekli.');
      if (a.action === 'inspect') return foreign('huggingface.co', JSON.stringify(await hf.inspectRepo({ repoId: a.repo, repoType })).slice(0, 5000));
      if (a.action === 'pull') {
        const r = await hf.pullFromHub(datasets, { repoId: a.repo, repoType, filePath: a.file || '', config: a.config || '', split: a.split || '', offset: a.offset || 0, length: a.rows || 100, mode: 'auto' });
        ctx.emit({ type: 'ui', refresh: 'datasets' });
        const id = `dataset:${r.dataset.id}`;
        return `Alındı: ${id}\n${foreign('huggingface.co', describeTable(loadTable(ctx, id), 3))}`;
      }
      if (!a.dataset) throw new ToolError('dataset gerekli.');
      await ctx.approve('danger', `Hugging Face'e gönder: ${a.repo}`, `Veri seti: ${a.dataset}\nGörünürlük: ${a.private === false ? 'HERKESE AÇIK' : 'gizli'}`);
      const r = await hf.pushToHub(datasets, { datasetId: a.dataset.replace(/^dataset:/, ''), repoId: a.repo, format: 'jsonl', isPrivate: a.private !== false });
      return `Gönderildi: ${r.commitUrl || r.url || a.repo}`;
    },
  },
  {
    name: 'kaggle',
    group: 'web',
    description: 'Kaggle veri setleri. search (query); files (dataset=sahip/ad); download (dataset, file) dosyaları indirip sohbete ekler.',
    params: { action: oneOf(['search', 'files', 'download']), query: str(''), dataset: str('sahip/ad'), file: str('Tek dosya adı; boşsa hepsi') },
    required: ['action'],
    label: (a) => `Kaggle: ${{ search: 'ara', files: 'dosyalara bak', download: 'indir' }[a.action]}: ${a.dataset || a.query || ''}`,
    async run(ctx, a) {
      const c = ctx.connections.read();
      const headers = c.kaggleUsername && c.kaggleKey ? { Authorization: `Basic ${Buffer.from(`${c.kaggleUsername}:${c.kaggleKey}`).toString('base64')}` } : {};
      const api = 'https://www.kaggle.com/api/v1/datasets';
      const get = async (url) => { const r = await ctx.request(url, { headers, signal: ctx.signal }); if (r.status !== 200) throw new ToolError(`Kaggle yanıtı: HTTP ${r.status}${r.status === 401 || r.status === 403 ? '. Ayarlar > Bağlantılar bölümüne Kaggle kullanıcı adı ve anahtarı gerekebilir.' : ''}`); return JSON.parse(r.buffer.toString('utf8')); };
      if (a.action === 'search') {
        const rows = await get(`${api}/list?search=${encodeURIComponent(a.query || '')}`);
        return foreign('kaggle.com', rows.slice(0, 12).map((d) => `- ${d.ref}: ${d.title} (${Math.round((d.totalBytes || 0) / 1024)} KB, ${d.downloadCount} indirme, lisans ${d.licenseName || '?'})`).join('\n') || 'Sonuç yok.');
      }
      const ref = String(a.dataset || '').replace(/^https?:\/\/(www\.)?kaggle\.com\/(datasets\/)?/, '').split(/[?#]/)[0].replace(/\/$/, '');
      if (!/^[\w.-]+\/[\w.-]+$/.test(ref)) throw new ToolError('dataset "sahip/ad" biçiminde olmalı.');
      if (a.action === 'files') { const r = await get(`${api}/list/${ref}`); return foreign('kaggle.com', (r.datasetFiles || []).slice(0, 60).map((f) => `- ${f.name} (${Math.round((f.totalBytes || 0) / 1024)} KB)`).join('\n') || 'Dosya listesi boş.'); }
      const res = await ctx.request(`${api}/download/${ref}${a.file ? `/${encodeURIComponent(a.file)}` : ''}`, { headers, signal: ctx.signal, maxBytes: MAX_DOWNLOAD_BYTES, timeoutMs: 180000 });
      if (res.status !== 200) throw new ToolError(`Kaggle indirmesi başarısız: HTTP ${res.status}. Yarışma verileri veya onay isteyen setler için Kaggle anahtarı gerekir.`);
      const name = a.file ? path.basename(a.file) : `${ref.split('/')[1]}.zip`;
      const zipped = res.buffer.length > 4 && res.buffer.readUInt32LE(0) === 0x04034b50 && !/\.(xlsx|docx)$/i.test(name);
      return zipped ? saveDownload(ctx, name.endsWith('.zip') ? name : `${name}.zip`, res.buffer) : saveDownload(ctx, name, res.buffer);
    },
  },
  {
    name: 'github',
    group: 'web',
    description: 'GitHub. search_repos, search_code (anahtar gerekir), search_issues (query); repo (repo): bilgi ve README; list_dir / read_file (repo, path, ref); issue (repo, number); my_repos; create_issue (repo, title, body); comment (repo, number, body).',
    params: { action: oneOf(['search_repos', 'search_code', 'search_issues', 'repo', 'list_dir', 'read_file', 'issue', 'my_repos', 'create_issue', 'comment']), query: str(''), repo: str('sahip/ad'), path: str(''), ref: str('dal veya sürüm'), number: int(''), title: str(''), body: str(''), offset: int('') },
    required: ['action'],
    label: (a) => `GitHub: ${{ search_repos: 'depo ara', search_code: 'kod ara', search_issues: 'konu ara', repo: 'depoyu incele', list_dir: 'klasöre bak', read_file: 'dosya oku', issue: 'konuyu oku', my_repos: 'depolarım', create_issue: 'konu aç', comment: 'yorum yaz' }[a.action]}: ${a.repo || a.query || ''}${a.path ? ` ${a.path}` : ''}`.replace(/: $/, ''),
    async run(ctx, a) {
      const token = ctx.connections.read().githubToken;
      const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
      const call = async (url, options = {}) => {
        const r = await ctx.request(`https://api.github.com${url}`, { headers: { ...headers, ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, signal: ctx.signal, ...options });
        let data = null;
        try { data = JSON.parse(r.buffer.toString('utf8')); } catch { /* empty */ }
        if (r.status >= 400) throw new ToolError(`GitHub: HTTP ${r.status} ${(data && data.message) || ''}${!token && [401, 403, 404, 429].includes(r.status) ? ' (Özel depolar ve daha yüksek sınır için Ayarlar > Bağlantılar bölümüne GitHub anahtarı eklenebilir.)' : ''}`);
        return data;
      };
      const q = encodeURIComponent(a.query || '');
      if (a.action === 'search_repos') return foreign('github.com', (await call(`/search/repositories?per_page=10&q=${q}`)).items.map((r) => `- ${r.full_name} (${r.stargazers_count} yıldız, ${r.language || '?'}) ${r.description || ''}`).join('\n') || 'Sonuç yok.');
      if (a.action === 'search_code') return foreign('github.com', (await call(`/search/code?per_page=10&q=${q}`)).items.map((r) => `- ${r.repository.full_name} ${r.path}`).join('\n') || 'Sonuç yok.');
      if (a.action === 'search_issues') return foreign('github.com', (await call(`/search/issues?per_page=10&q=${q}`)).items.map((r) => `- ${r.html_url} [${r.state}] ${r.title}`).join('\n') || 'Sonuç yok.');
      if (a.action === 'my_repos') { if (!token) throw new ToolError('Bunun için GitHub anahtarı gerekli (Ayarlar > Bağlantılar).'); return foreign('github.com', (await call('/user/repos?per_page=50&sort=updated')).map((r) => `- ${r.full_name}${r.private ? ' (özel)' : ''} ${r.description || ''}`).join('\n')); }
      const repo = String(a.repo || '').replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').split('/').slice(0, 2).join('/');
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ToolError('repo "sahip/ad" biçiminde olmalı.');
      const filePath = String(a.path || '').split('/').map(encodeURIComponent).join('/');
      const ref = a.ref ? `?ref=${encodeURIComponent(a.ref)}` : '';
      const decode = (f) => Buffer.from(f.content || '', 'base64').toString('utf8');
      if (a.action === 'repo') {
        const r = await call(`/repos/${repo}`);
        let readme = '';
        try { readme = decode(await call(`/repos/${repo}/readme`)); } catch { /* none */ }
        return foreign(r.html_url, `${r.full_name}: ${r.description || ''}\nDil ${r.language}, ${r.stargazers_count} yıldız, ${r.open_issues_count} açık konu, ana dal ${r.default_branch}, lisans ${r.license ? r.license.spdx_id : 'yok'}\n\n${pageOf(readme, a.offset, 5000)}`);
      }
      if (a.action === 'list_dir') { const r = await call(`/repos/${repo}/contents/${filePath}${ref}`); return foreign(`github.com/${repo}`, (Array.isArray(r) ? r : [r]).map((f) => `- ${f.type === 'dir' ? `${f.path}/` : f.path} ${f.size || ''}`).join('\n')); }
      if (a.action === 'read_file') { const r = await call(`/repos/${repo}/contents/${filePath}${ref}`); if (Array.isArray(r)) throw new ToolError('Bu bir klasör; list_dir kullan.'); return foreign(r.html_url, pageOf(decode(r), a.offset)); }
      if (a.action === 'issue') { const i = await call(`/repos/${repo}/issues/${Number(a.number)}`); const c = i.comments ? await call(`/repos/${repo}/issues/${Number(a.number)}/comments?per_page=20`) : []; return foreign(i.html_url, pageOf(`${i.title} [${i.state}]\n${i.body || ''}\n\n${c.map((x) => `@${x.user.login}: ${x.body}`).join('\n\n')}`, a.offset)); }
      if (!token) throw new ToolError('Yazmak için GitHub anahtarı gerekli (Ayarlar > Bağlantılar).');
      if (a.action === 'create_issue') {
        if (!a.title) throw new ToolError('title gerekli.');
        await ctx.approve('danger', `GitHub'da konu aç: ${repo}`, `${a.title}\n\n${a.body || ''}`);
        return `Açıldı: ${(await call(`/repos/${repo}/issues`, { method: 'POST', body: JSON.stringify({ title: a.title, body: a.body || '' }) })).html_url}`;
      }
      if (!a.number || !a.body) throw new ToolError('number ve body gerekli.');
      await ctx.approve('danger', `GitHub'da yorum yaz: ${repo}#${a.number}`, a.body);
      return `Yazıldı: ${(await call(`/repos/${repo}/issues/${Number(a.number)}/comments`, { method: 'POST', body: JSON.stringify({ body: a.body }) })).html_url}`;
    },
  },
  {
    name: 'dev_lookup',
    group: 'web',
    description: 'Yazılım kaynaklarında arar: npm, pypi (tam paket adı), stackoverflow, zenodo (açık bilimsel veri).',
    params: { site: oneOf(['npm', 'pypi', 'stackoverflow', 'zenodo']), query: str('') },
    required: ['site', 'query'],
    label: (a) => `${a.site}: ${a.query}`,
    async run(ctx, { site, query }) {
      const q = encodeURIComponent(query);
      const get = async (url) => { const r = await ctx.request(url, { signal: ctx.signal }); if (r.status !== 200) throw new ToolError(r.status === 404 ? 'Bulunamadı.' : `${site}: HTTP ${r.status}`); return JSON.parse(r.buffer.toString('utf8')); };
      if (site === 'npm') return foreign('npmjs.com', (await get(`https://registry.npmjs.org/-/v1/search?size=10&text=${q}`)).objects.map((o) => `- ${o.package.name}@${o.package.version}: ${o.package.description || ''}`).join('\n') || 'Sonuç yok.');
      if (site === 'pypi') { const { info } = await get(`https://pypi.org/pypi/${q}/json`); return foreign('pypi.org', `${info.name} ${info.version}\n${info.summary}\nPython: ${info.requires_python || '?'}\n${info.home_page || info.project_url || ''}\n\n${String(info.description || '').slice(0, 3000)}`); }
      if (site === 'zenodo') return foreign('zenodo.org', (await get(`https://zenodo.org/api/records?size=8&type=dataset&q=${q}`)).hits.hits.map((h) => `- ${h.metadata.title} (${(h.links && h.links.self_html) || h.doi_url || ''})\n${(h.files || []).slice(0, 4).map((f) => `  ${f.key} ${f.links && f.links.self}`).join('\n')}`).join('\n') || 'Sonuç yok.');
      const found = await get(`https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&site=stackoverflow&pagesize=5&filter=withbody&q=${q}`);
      return foreign('stackoverflow.com', found.items.map((i) => `- ${i.title} (${i.score} puan, ${i.answer_count} yanıt) ${i.link}\n${web.htmlToText(i.body).text.slice(0, 400)}`).join('\n\n') || 'Sonuç yok.');
    },
  },

  // --- Working folder -----------------------------------------------------
  {
    name: 'list_files',
    group: 'workspace',
    description: 'Çalışma klasöründeki bir klasörün içeriği.',
    params: { path: str('Boşsa kök') },
    required: [],
    label: (a) => `Klasöre bak: ${a.path || '.'}`,
    run(ctx, a) {
      const { full } = insideWorkspace(ctx, a.path || '.');
      let entries;
      try { entries = fs.readdirSync(full, { withFileTypes: true }); } catch { throw new ToolError('Klasör okunamadı.'); }
      const rows = entries.filter((e) => !['.git', 'node_modules', '.DS_Store'].includes(e.name)).sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
      return rows.slice(0, 200).map((e) => { if (e.isDirectory()) return `${e.name}/`; let size = 0; try { size = fs.statSync(path.join(full, e.name)).size; } catch { /* broken link */ } return `${e.name} (${size} bayt)`; }).join('\n') + (rows.length > 200 ? `\n… ${rows.length - 200} öğe daha` : '') || 'Klasör boş.';
    },
  },
  {
    name: 'search_files',
    group: 'workspace',
    description: 'Klasördeki dosyalarda arar. Önce hafızadaki kod haritasından ilgili dosya ve sembolleri (satır numarasıyla), sonra metin eşleşmelerini verir. Dosya okumadan önce bunu kullan.',
    params: { query: str('Sözcük, sembol veya metin') },
    required: ['query'],
    label: (a) => `Dosyalarda ara: ${a.query}`,
    run(ctx, { query }) {
      insideWorkspace(ctx, '.');
      const slug = ctx.project.slug;
      const hits = ctx.brain.searchCodeFiles(slug, query, 8);
      const map = hits.map((f) => `- ${f.relPath} (${f.lineCount} satır): ${f.symbols.slice(0, 6).map((s) => `${s.name}:${s.line}`).join(', ') || String(f.summary || '').slice(0, 100)}`);
      const needle = query.toLowerCase();
      const lines = [];
      for (const { rel_path: rel } of ctx.brain.db.prepare('SELECT rel_path FROM code_files WHERE project_slug = ? ORDER BY rel_path').all(slug)) {
        if (lines.length >= 40) break;
        let content;
        try { const p = insideWorkspace(ctx, rel); if (fs.statSync(p.full).size > 1500000) continue; content = fs.readFileSync(p.full, 'utf8'); } catch { continue; }
        if (!content.toLowerCase().includes(needle)) continue;
        content.split('\n').some((l, i) => { if (l.toLowerCase().includes(needle)) lines.push(`${rel}:${i + 1}: ${l.trim().slice(0, 160)}`); return lines.length >= 40; });
      }
      return `${map.length ? `Kod haritası:\n${map.join('\n')}\n\n` : ''}Metin eşleşmeleri:\n${lines.join('\n') || 'yok'}`;
    },
  },
  {
    name: 'read_file',
    group: 'workspace',
    description: 'Klasördeki dosyayı okur; metin dosyasında satır aralığı ver (en fazla 400 satır). PDF, Word, Excel ve SPSS dosyaları da okunur.',
    params: { path: str(''), start_line: int(''), end_line: int(''), offset: int('Belgelerde devam için') },
    required: ['path'],
    label: (a) => `Dosyayı oku: ${a.path}${a.start_line ? `:${a.start_line}` : ''}`,
    run(ctx, a) {
      const { full, rel } = insideWorkspace(ctx, a.path);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new ToolError('Dosya bulunamadı.');
      const stat = fs.statSync(full);
      if (stat.size > 60 * 1024 * 1024) throw new ToolError('Dosya çok büyük.');
      if (isDocument(rel) || (isTable(rel) && !/\.(json|jsonl|ndjson)$/i.test(rel))) return pageOf(fileText({ name: rel, mime: mimeOf(rel), buffer: fs.readFileSync(full) }), a.offset);
      const from = Math.max(1, Number(a.start_line) || 1);
      const to = Math.min(from + 399, Number(a.end_line) || from + 199);
      const key = `${from}-${to}-${stat.mtimeMs}`;
      const seen = ctx.readParts.get(rel) || new Set();
      if (seen.has(key)) return `${rel} ${from}–${to} satırlarını bu işte zaten okudun ve dosya değişmedi; yukarıdaki sonucu kullan.`;
      const parts = [];
      let total = 0;
      for (let line = from; line <= to; line += 120) {
        const s = ctx.brain.readCodeSlice(ctx.project.slug, rel, line, Math.min(to, line + 119), { recordUsage: true, sourceTool: 'assistant' });
        total = s.totalLines;
        parts.push(s.content);
        if (s.endLine >= total) break;
      }
      seen.add(key);
      ctx.readParts.set(rel, seen);
      return `${rel} (${total} satır)\n${parts.join('\n')}`;
    },
  },
  {
    name: 'write_file',
    group: 'workspace',
    description: 'Klasörde yeni dosya oluşturur veya dosyanın tamamını değiştirir. Küçük değişiklik için edit_file kullan.',
    params: { path: str(''), content: str('Dosyanın tamamı') },
    required: ['path', 'content'],
    label: (a) => `Dosya yaz: ${a.path}`,
    async run(ctx, a) {
      const { full } = insideWorkspace(ctx, a.path, { write: true });
      const old = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
      const w = await writeWorkspaceFile(ctx, a.path, a.content, { detail: diffPreview(old, a.content) });
      return `${w.rel} ${w.exists ? 'değiştirildi (önceki hali saklandı)' : 'oluşturuldu'}.`;
    },
  },
  {
    name: 'edit_file',
    group: 'workspace',
    description: 'Dosyada bir metni başkasıyla değiştirir. old_text dosyada tam olarak bir kez geçmeli.',
    params: { path: str(''), old_text: str(''), new_text: str('') },
    required: ['path', 'old_text', 'new_text'],
    label: (a) => `Dosyayı düzenle: ${a.path}`,
    async run(ctx, a) {
      const { full } = insideWorkspace(ctx, a.path, { write: true });
      if (!fs.existsSync(full)) throw new ToolError('Dosya bulunamadı.');
      const raw = fs.readFileSync(full, 'utf8');
      const crlf = raw.includes('\r\n');
      const text = crlf ? raw.replace(/\r\n/g, '\n') : raw;
      const old = a.old_text.replace(/\r\n/g, '\n');
      const count = old ? text.split(old).length - 1 : 0;
      if (count !== 1) throw new ToolError(count ? `old_text ${count} yerde geçiyor; daha uzun bir parça ver.` : 'old_text dosyada yok; önce read_file ile güncel halini oku.');
      const next = text.replace(old, () => a.new_text.replace(/\r\n/g, '\n'));
      const w = await writeWorkspaceFile(ctx, a.path, crlf ? next.replace(/\n/g, '\r\n') : next, { detail: diffPreview(old, a.new_text) });
      return `${w.rel} düzenlendi (önceki hali saklandı).`;
    },
  },
  {
    name: 'run_command',
    group: 'workspace',
    description: 'Çalışma klasöründe terminal komutu çalıştırır (test, derleme, git, python). Her komut için kullanıcıdan onay istenir; 120 saniye sınırı var.',
    params: { command: str(''), reason: str('Ne işe yaradığı, kısa') },
    required: ['command'],
    label: (a) => `Komut: ${a.command}`,
    async run(ctx, a) {
      insideWorkspace(ctx, '.');
      await ctx.approve('danger', 'Terminal komutu çalıştır', `${a.command}\n\nKlasör: ${ctx.workspace}${a.reason ? `\nNeden: ${a.reason}` : ''}`);
      ctx.readParts.clear();
      return runCommand(ctx, a.command);
    },
  },
  {
    name: 'project_memory',
    group: 'workspace',
    description: 'Bu klasörün kalıcı hafızası. brief: özet, kararlar ve ilgili dosyalar (query); decide: sonraki oturumlar için karar veya kısıt kaydet (title, rationale, files).',
    params: { action: oneOf(['brief', 'decide']), query: str(''), title: str(''), rationale: str(''), kind: oneOf(['karar', 'kisit', 'mimari', 'hata-cozumu']), files: list('') },
    required: ['action'],
    label: (a) => (a.action === 'decide' ? `Proje hafızasına yaz: ${a.title || ''}` : 'Proje hafızasını oku'),
    run(ctx, a) {
      insideWorkspace(ctx, '.');
      if (a.action === 'brief') return ctx.brain.buildCodeProjectBrief(ctx.project.slug, { query: a.query || '', recordUsage: true, sourceTool: 'assistant' }).text;
      ctx.brain.addCodeDecision(ctx.project.slug, { kind: a.kind || 'karar', title: a.title, rationale: a.rationale || '', files: a.files || [], sourceTool: 'assistant' });
      return 'Proje hafızasına yazıldı.';
    },
  },

  // --- Long results and uploads --------------------------------------------
  {
    name: 'read_saved',
    group: 'core',
    description: 'Yüklenen bir dosyayı veya kısaltılmış uzun bir araç sonucunu kaldığı yerden okur.',
    params: { id: str('f_...'), offset: int('Başlangıç karakteri') },
    required: ['id'],
    label: () => 'Dosyayı oku',
    run(ctx, { id, offset }) { return pageOf(fileText(ctx.files.read(id)), offset); },
  },
];

async function fetchPage(ctx, url, render) {
  const href = await checkOutgoingUrl(ctx, url);
  if (render) {
    const r = await ctx.renderPage(href, { signal: ctx.signal });
    const page = web.htmlToText(r.html, r.url);
    if (!page.text) throw new ToolError('Sayfa tarayıcıda da boş geldi; site otomatik erişimi engelliyor olabilir.');
    return { url: r.url, ...page };
  }
  const res = await ctx.request(href, { signal: ctx.signal });
  if (res.status >= 400) throw new ToolError(`Sayfa açılamadı: HTTP ${res.status}${[401, 403, 429, 503].includes(res.status) ? '. render=true denenebilir.' : ''}`);
  const type = String(res.headers['content-type'] || '');
  if (/pdf/.test(type) || /\.pdf$/i.test(new URL(res.url).pathname)) return { url: res.url, title: path.basename(res.url), text: extractDocumentText({ buffer: res.buffer, filename: 'sayfa.pdf' }).text };
  if (/html|xml/.test(type) || !type) {
    const page = web.htmlToText(web.decodePage(res), res.url);
    return { url: res.url, title: page.title, text: page.text || '[Sayfada metin yok; render=true ile tarayıcıda aç.]' };
  }
  if (/^(text|application\/(json|javascript|x-ndjson))/.test(type)) return { url: res.url, title: path.basename(new URL(res.url).pathname), text: web.decodePage(res) };
  throw new ToolError(`Bu bir sayfa değil (${type}). download_file kullan.`);
}

/** Keeps a download in the chat; a zip is opened and its tables described */
async function saveDownload(ctx, name, buffer, saveTo = '') {
  const lines = [];
  const add = (n, b) => {
    const f = ctx.addFile(n, b);
    let info = '';
    if (isTable(n) && b.length < 60 * 1024 * 1024) { try { info = `\n${foreign(n, describeTable(formats.readTable(b, n), 3))}`; } catch (err) { info = ` (okunamadı: ${err.message})`; } }
    lines.push(`- ${f.id} ${f.name} (${f.size} bayt)${info}`);
  };
  if (/\.zip$/i.test(name)) {
    let entries = [];
    try { entries = extractZipEntries(buffer).filter((e) => !/(^|\/)(__MACOSX|\.)/.test(e.filename)); } catch { /* saved as it is */ }
    if (!entries.length) add(name, buffer);
    for (const e of entries.slice(0, 10)) add(path.posix.basename(e.filename), e.data);
    if (entries.length > 10) { add(name, buffer); lines.push(`Arşivde ${entries.length} dosya var; ilk 10'u açıldı, arşivin kendisi de eklendi.`); }
  } else add(name, buffer);
  if (saveTo) lines.push(`Klasöre yazıldı: ${(await writeWorkspaceFile(ctx, saveTo, buffer, { detail: `${name}, ${buffer.length} bayt` })).rel}`);
  return `İndirildi:\n${lines.join('\n')}`;
}

function toolsFor({ workspace }) {
  return TOOLS.filter((t) => t.group !== 'workspace' || workspace);
}

/** The form sent to the model */
function toolSpecs(tools) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(Object.entries(t.params).map(([k, v]) => { const { description, ...rest } = v; return [k, description ? { ...rest, description } : rest]; })),
      required: t.required,
    },
  }));
}

function checkArgs(tool, args) {
  for (const k of tool.required) if (args[k] === undefined || args[k] === null || (args[k] === '' && !['new_text', 'content'].includes(k))) throw new ToolError(`"${k}" alanı gerekli.`);
  const out = {};
  for (const [k, spec] of Object.entries(tool.params)) {
    let v = args[k];
    if (v === undefined || v === null) continue;
    if (spec.type === 'string' && typeof v !== 'string') v = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (spec.type === 'integer' || spec.type === 'number') { v = Number(v); if (!Number.isFinite(v)) throw new ToolError(`"${k}" sayı olmalı.`); }
    if (spec.type === 'boolean') v = v === true || v === 'true';
    if (spec.type === 'array' && typeof v === 'string') { try { v = JSON.parse(v); } catch { v = v.split(',').map((s) => s.trim()).filter(Boolean); } }
    if (spec.type === 'array' && !Array.isArray(v)) throw new ToolError(`"${k}" liste olmalı.`);
    if (spec.enum && v === '') continue;
    if (spec.enum && !spec.enum.includes(v)) throw new ToolError(`"${k}" şunlardan biri olmalı: ${spec.enum.join(', ')}`);
    out[k] = v;
  }
  return out;
}

module.exports = { TOOLS, ToolError, FileStore, Connections, MAX_RESULT_CHARS, toolsFor, toolSpecs, checkArgs, checkWorkspace, workspaceProject, fileText, describeTable, isTable, mimeOf };
