'use strict';

/**
 * Reminders: understands "cuma 15:00'te Ali'yi ara", keeps the reminder in the local
 * database and speaks up when it is due. Everything runs on this computer, without AI.
 */
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { fold } = require('./relevance');

const REPEATS = ['none', 'daily', 'weekly', 'monthly'];
const MAX_TEXT = 300;
const DEFAULT_HOUR = 9;

const WEEKDAYS = { pazartesi: 1, sali: 2, carsamba: 3, persembe: 4, cuma: 5, cumartesi: 6, pazar: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 0 };
const MONTHS = { ocak: 0, subat: 1, mart: 2, nisan: 3, mayis: 4, haziran: 5, temmuz: 6, agustos: 7, eylul: 8, ekim: 9, kasim: 10, aralik: 11, january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
const NUMBERS = { bir: 1, iki: 2, uc: 3, dort: 4, bes: 5, alti: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10, onbes: 15, yirmi: 20, otuz: 30, yarim: 0.5, a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, ten: 10, half: 0.5 };
const alt = (obj) => Object.keys(obj).sort((x, y) => y.length - x.length).join('|');

const B = '(?<![\\p{L}\\p{N}])'; // word start
const E = '(?![\\p{L}\\p{N}])'; // word end
const APOS = "['’]?";
const DAY_ENDING = `(?:${APOS}(?:ya|ye|yi|a|e|i|si))?(?:\\s+(?:gunu|gunune))?`;

const RE = {
  relative: new RegExp(`${B}(\\d{1,3}|${alt(NUMBERS)})\\s*(dakika|dk|saat|gun|hafta|ay)\\s+(?:sonra|sonraya|icinde)${E}`, 'u'),
  relativeEn: new RegExp(`${B}in\\s+(\\d{1,3}|${alt(NUMBERS)})\\s+(minute|hour|day|week|month)s?${E}`, 'u'),
  every: new RegExp(`${B}(?:her|every)\\s+(gun|sabah|aksam|gece|hafta|ay|day|morning|evening|week|month|${alt(WEEKDAYS)})${E}`, 'u'),
  timeWord: new RegExp(`${B}(?:saat|at)\\s+(\\d{1,2})(?:[:.](\\d{2}))?(\\s+bucuk)?\\s*(am|pm)?(?:${APOS}(?:da|de|ta|te|a|e|ya|ye))?${E}`, 'u'),
  timeColon: new RegExp(`${B}(\\d{1,2}):(\\d{2})\\s*(am|pm)?(?:${APOS}(?:da|de|ta|te|a|e|ya|ye))?${E}`, 'u'),
  timeSuffix: new RegExp(`${B}(\\d{1,2})(?:\\s+(bucuk)(?:da|ta)|['’](?:da|de|ta|te))${E}`, 'u'),
  timeAmPm: new RegExp(`${B}(\\d{1,2})\\s*(am|pm)${E}`, 'u'),
  iso: new RegExp(`${B}(\\d{4})-(\\d{2})-(\\d{2})${E}`, 'u'),
  dotted: new RegExp(`${B}(\\d{1,2})[./](\\d{1,2})(?:[./](\\d{4}|\\d{2}))?${E}`, 'u'),
  monthName: new RegExp(`${B}(\\d{1,2})\\s+(${alt(MONTHS)})(?:${APOS}(?:da|de|ta|te|a|e))?(?:\\s+(\\d{4}))?${E}`, 'u'),
  monthNameEn: new RegExp(`${B}(${alt(MONTHS)})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?${E}`, 'u'),
  nextWeekday: new RegExp(`${B}(?:haftaya|gelecek hafta|onumuzdeki hafta)\\s+(${alt(WEEKDAYS)})${DAY_ENDING}${E}`, 'u'),
  weekday: new RegExp(`${B}(?:bu\\s+|on\\s+|this\\s+|next\\s+|onumuzdeki\\s+|gelecek\\s+)?(${alt(WEEKDAYS)})${DAY_ENDING}${E}`, 'u'),
  nextWeek: new RegExp(`${B}(?:haftaya|gelecek hafta|onumuzdeki hafta|next week)(?:\\s+bugun)?${E}`, 'u'),
  dayAfter: new RegExp(`${B}(?:obur gun|yarindan sonra|the day after tomorrow|day after tomorrow)${E}`, 'u'),
  tomorrow: new RegExp(`${B}(?:yarina|yarin|tomorrow)${E}`, 'u'),
  today: new RegExp(`${B}(?:bugune|bugun|bu|today|this)(?=\\s+(?:sabah|ogle|oglen|ogleden|ikindi|aksam|gece|morning|afternoon|evening))|${B}(?:bugun|today|tonight)${E}`, 'u'),
  part: new RegExp(`${B}(sabaha|sabahleyin|sabah|ogleden sonra|oglene|oglen|ogle|ikindi|aksamustu|aksama|aksam|geceye|gece|(?:in the )?morning|(?:in the )?afternoon|(?:in the )?evening)${E}`, 'u'),
};

const COMMAND = new RegExp([
  `${B}(?:bana\\s+|beni\\s+)?(?:bunu\\s+|sunu\\s+)?(?:hatirlatir\\s+mis[iı]n|hatirlatabilir\\s+mis[iı]n|hatirlatsana|hatirlatirsin|hatirlatma(?:si)?\\s+(?:kur|ekle|olustur)|hatirlatici(?:si)?\\s+(?:kur|ekle|olustur|yap)|hatirlat|uyar)(?:\\s+lutfen)?${E}`,
  `${B}(?:please\\s+)?(?:set\\s+a\\s+reminder(?:\\s+(?:to|for))?|remind\\s+me(?:\\s+(?:to|about|that))?)${E}`,
  `${B}(?:bana|lutfen|please|diye)${E}`,
].join('|'), 'gu');

const ASKS_FOR_REMINDER = new RegExp(`${B}(?:hatirlat(?:ir\\s+mis[iı]n|abilir\\s+mis[iı]n|sana|irsin)?|hatirlatma(?:si)?\\s+(?:kur|ekle|olustur)|hatirlatici(?:si)?\\s+(?:kur|ekle|olustur)|remind\\s+me|set\\s+a\\s+reminder)${E}`, 'u');

/** fold() that keeps every character's position, so matches can be cut out of the original text */
function foldInPlace(text) {
  return Array.from({ length: text.length }, (_, i) => {
    const c = fold(text[i]);
    return c.length === 1 ? c : text[i];
  }).join('');
}

const numberOf = (word) => (/^\d+$/.test(word) ? Number(word) : NUMBERS[word]);

function addMonths(date, count, day = date.getDate()) {
  const next = new Date(date);
  next.setDate(1);
  next.setMonth(next.getMonth() + count);
  next.setDate(Math.min(day, new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()));
  return next;
}

/**
 * Splits a sentence into what to remember and when.
 * @returns {{ text: string, dueAt: Date|null, repeat: string, error?: 'past'|'invalid' }}
 */
function parseReminder(input, now = new Date()) {
  const original = String(input || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  let rest = original;
  let folded = foldInPlace(original);
  const take = (re) => {
    const m = folded.match(re);
    if (!m) return null;
    const gap = ' '.repeat(m[0].length);
    rest = rest.slice(0, m.index) + gap + rest.slice(m.index + m[0].length);
    folded = folded.slice(0, m.index) + gap + folded.slice(m.index + m[0].length);
    return m;
  };

  let repeat = 'none';
  let day = null; // local midnight of the chosen day
  let hour = null;
  let minute = 0;
  let due = null;
  let part = '';
  let yearGiven = true;
  let literalHour = false;
  const midnight = (offset = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const comingWeekday = (wd) => midnight((wd - now.getDay() + 7) % 7);
  let weekdayMayBeToday = false;

  const rel = take(RE.relative) || take(RE.relativeEn);
  if (rel) {
    const amount = numberOf(rel[1]);
    const unit = rel[2];
    if (/^(dakika|dk|minute)$/.test(unit)) due = new Date(now.getTime() + amount * 60000);
    else if (/^(saat|hour)$/.test(unit)) due = new Date(now.getTime() + amount * 3600000);
    else if (/^(gun|day)$/.test(unit)) day = midnight(Math.max(1, Math.round(amount)));
    else if (/^(hafta|week)$/.test(unit)) day = midnight(Math.max(1, Math.round(amount * 7)));
    else day = addMonths(midnight(), Math.max(1, Math.round(amount)));
  }

  if (!due) {
    const every = take(RE.every);
    if (every) {
      const what = every[1];
      if (what in WEEKDAYS) { repeat = 'weekly'; day = comingWeekday(WEEKDAYS[what]); weekdayMayBeToday = true; }
      else if (/^(hafta|week)$/.test(what)) repeat = 'weekly';
      else if (/^(ay|month)$/.test(what)) repeat = 'monthly';
      else {
        repeat = 'daily';
        if (/^(sabah|morning)$/.test(what)) part = 'sabah';
        if (/^(aksam|evening)$/.test(what)) part = 'aksam';
        if (what === 'gece') part = 'gece';
      }
    }

    let m = take(RE.timeWord);
    if (m) { hour = Number(m[1]); minute = m[3] ? 30 : Number(m[2] || 0); literalHour = Boolean(m[2]) || /^0/.test(m[1]); if (m[4]) part = m[4]; }
    if (hour === null && (m = take(RE.timeColon))) { hour = Number(m[1]); minute = Number(m[2]); literalHour = true; if (m[3]) part = m[3]; }
    if (hour === null && (m = take(RE.timeAmPm))) { hour = Number(m[1]); part = m[2]; }

    const setDate = (y, mo, d) => {
      const date = new Date(y, mo, d);
      if (date.getMonth() !== mo || date.getDate() !== d) return false;
      day = date;
      return true;
    };
    let invalid = false;
    if (!day && (m = take(RE.iso))) invalid = !setDate(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (!day && !invalid && (m = folded.match(RE.dotted))) {
      if (Number(m[2]) >= 1 && Number(m[2]) <= 12) {
        take(RE.dotted);
        yearGiven = Boolean(m[3]);
        const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : now.getFullYear();
        invalid = !setDate(y, Number(m[2]) - 1, Number(m[1]));
      } else if (hour === null && Number(m[1]) < 24 && Number(m[2]) < 60 && !m[3]) {
        take(RE.dotted); // "15.30" is a time
        hour = Number(m[1]); minute = Number(m[2]); literalHour = true;
      }
    }
    if (!day && !invalid && (m = take(RE.monthName))) {
      yearGiven = Boolean(m[3]);
      invalid = !setDate(Number(m[3] || now.getFullYear()), MONTHS[m[2]], Number(m[1]));
    }
    if (!day && !invalid && (m = take(RE.monthNameEn))) {
      yearGiven = Boolean(m[3]);
      invalid = !setDate(Number(m[3] || now.getFullYear()), MONTHS[m[1]], Number(m[2]));
    }
    if (invalid) return { text: '', dueAt: null, repeat: 'none', error: 'invalid' };

    if (!day && (m = take(RE.nextWeekday))) {
      const monday = midnight(7 - ((now.getDay() + 6) % 7));
      day = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + ((WEEKDAYS[m[1]] + 6) % 7));
    }
    if (!day && take(RE.dayAfter)) day = midnight(2);
    if (!day && take(RE.tomorrow)) day = midnight(1);
    if (!day && take(RE.nextWeek)) day = midnight(7);
    if (!day && (m = take(RE.weekday))) { day = comingWeekday(WEEKDAYS[m[1]]); weekdayMayBeToday = true; }
    let isToday = false;
    if (!day && (m = take(RE.today))) { day = midnight(); isToday = true; if (m[0] === 'tonight') part = 'aksam'; }
    if (hour === null && (m = take(RE.timeSuffix))) { hour = Number(m[1]); minute = m[2] ? 30 : 0; }

    const partWord = take(RE.part);
    if (partWord) {
      const w = partWord[1].replace('in the ', '');
      part = /^(sabah|morning)/.test(w) ? 'sabah' : /^(ogleden sonra|afternoon)/.test(w) ? 'ogleden sonra' : /^ogle/.test(w) ? 'ogle'
        : w === 'ikindi' ? 'ikindi' : /^(aksam|evening)/.test(w) ? 'aksam' : 'gece';
    }

    if (hour === null && part) {
      hour = { sabah: 9, ogle: 12, 'ogleden sonra': 15, ikindi: 16, aksam: 19, gece: 22 }[part] ?? null;
    } else if (hour !== null) {
      if (hour > 23 || minute > 59) return { text: '', dueAt: null, repeat: 'none', error: 'invalid' };
      // "Gece 12" is the midnight that ends the day
      if (part === 'gece' && hour === 12) { hour = 0; if (day) day.setDate(day.getDate() + 1); }
      else if (part === 'am') hour %= 12;
      else if (part === 'pm') hour = (hour % 12) + 12;
      else if (hour < 12 && /^(ogleden sonra|ikindi|aksam)$/.test(part)) hour += 12;
      else if (part === 'ogle' && hour < 6) hour += 12;
      else if (part === 'gece' && hour >= 7 && hour < 12) hour += 12;
      // "saat 3'te" is said in the afternoon; "03:00" is written for the night
      else if (!part && !literalHour && hour >= 1 && hour <= 6) hour += 12;
    }

    if (!day && hour === null && repeat === 'none') {
      return { text: cleanText(rest), dueAt: null, repeat: 'none' };
    }
    if (isToday && hour === null) {
      due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1);
    } else {
      const base = day || midnight();
      due = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour === null ? DEFAULT_HOUR : hour, minute);
      if (due <= now) {
        if (repeat !== 'none') due = nextOccurrence(due, repeat, now);
        else if (weekdayMayBeToday) due.setDate(due.getDate() + 7);
        else if (!day) due.setDate(due.getDate() + 1);
        else if (!yearGiven) due.setFullYear(due.getFullYear() + 1);
        else return { text: cleanText(rest), dueAt: null, repeat: 'none', error: 'past' };
      }
    }
  }
  return { text: cleanText(rest), dueAt: due, repeat };
}

/** What is left of the sentence once the time and "hatırlat" are taken out */
function cleanText(rest) {
  let text = rest;
  const folded = foldInPlace(text);
  for (const m of Array.from(folded.matchAll(COMMAND)).reverse()) {
    text = text.slice(0, m.index) + ' '.repeat(m[0].length) + text.slice(m.index + m[0].length);
  }
  text = text.replace(/\s+/g, ' ').replace(/^[\s,.;:!?'’–-]+|[\s,;:'’–-]+$/g, '').replace(/^(?:to|for|için)\s+/i, '').trim();
  return text ? (text[0].toLocaleUpperCase('tr-TR') + text.slice(1)).slice(0, MAX_TEXT) : '';
}

function nextOccurrence(due, repeat, now, day = due.getDate()) {
  let next = new Date(due);
  const step = { daily: 1, weekly: 7 }[repeat];
  if (step && next <= now) {
    // Jump close first, so a reminder from years ago does not loop day by day
    const days = Math.floor((now - next) / 86400000 / step) * step;
    next.setDate(next.getDate() + days);
  }
  while (next <= now) {
    if (step) next.setDate(next.getDate() + step);
    else next = addMonths(next, 1, day);
  }
  return next;
}

/** A chat message that asks for a reminder and says when (or plainly asks to set one) */
function isReminderRequest(message, now = new Date()) {
  const text = String(message || '');
  if (text.length > 400 || !ASKS_FOR_REMINDER.test(fold(text))) return false;
  const parsed = parseReminder(text, now);
  return Boolean(parsed.dueAt || parsed.error) || /hatirlatici(si)?\s+(kur|ekle|olustur)|hatirlatma(si)?\s+(kur|ekle|olustur)|set a reminder/.test(fold(text));
}

class ReminderService {
  /**
   * @param {import('./brain').BrainEngine} brain
   * @param {{ notify?: (title: string, body: string) => void, graceMs?: number, now?: () => Date }} [options]
   *   notify shows a system notification; it is used when no open window shows the reminder within graceMs
   */
  constructor(brain, { notify = null, graceMs = 5000, now = () => new Date() } = {}) {
    this.brain = brain;
    this.notify = notify;
    this.graceMs = graceMs;
    this.now = now;
    this.timer = null;
    this.seen = new Set();
    this.graceTimers = new Set();
  }

  start(intervalMs = 15000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref();
    setTimeout(() => this.tick(), 1500).unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const t of this.graceTimers) clearTimeout(t);
    this.graceTimers.clear();
  }

  _row(row) {
    return row && {
      id: row.id,
      text: row.text,
      dueAt: row.due_at,
      repeat: row.repeat_kind,
      status: row.status,
      isDue: row.status === 'active' && Boolean(row.fired_at),
      doneAt: row.done_at || null,
      createdAt: row.created_at,
    };
  }

  get(id) {
    return this._row(this.brain.db.prepare('SELECT * FROM reminders WHERE id = ?').get(String(id)));
  }

  list() {
    return this.brain.db.prepare("SELECT * FROM reminders WHERE status = 'active' ORDER BY due_at LIMIT 200").all().map((r) => this._row(r));
  }

  /** Adds a reminder from a sentence, or from `text` and `dueAt` */
  add({ sentence = '', text = '', dueAt = '', repeat = 'none' } = {}) {
    const fail = (message, code) => { throw Object.assign(new Error(message), { statusCode: 400, code }); };
    const now = this.now();
    let item;
    if (sentence) {
      item = parseReminder(sentence, now);
      if (item.error === 'past') fail('Bu zaman geçmiş. İleri bir tarih yazar mısın?', 'REMINDER_PAST');
      if (item.error) fail('Bu tarihi veya saati anlayamadım.', 'REMINDER_INVALID');
      if (!item.dueAt) fail('Ne zaman hatırlatayım? Örneğin: "cuma 15:00" veya "2 saat sonra".', 'REMINDER_WHEN');
    } else {
      const due = new Date(dueAt);
      if (Number.isNaN(due.getTime())) fail('Bu tarihi veya saati anlayamadım.', 'REMINDER_INVALID');
      if (due <= now) fail('Bu zaman geçmiş. İleri bir tarih yazar mısın?', 'REMINDER_PAST');
      item = { text: String(text || '').trim().slice(0, MAX_TEXT), dueAt: due, repeat: REPEATS.includes(repeat) ? repeat : 'none' };
    }
    if (!item.text) fail('Neyi hatırlatayım?', 'REMINDER_WHAT');
    const id = `rem_${crypto.randomBytes(6).toString('hex')}`;
    this.brain.db.prepare(`
      INSERT INTO reminders (id, text, due_at, repeat_kind, repeat_day, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(id, item.text, item.dueAt.toISOString(), item.repeat, item.dueAt.getDate(), now.toISOString(), now.toISOString());
    this._changed();
    return this.get(id);
  }

  /** Marks a reminder done; a repeating one moves on to its next time */
  done(id) {
    const row = this.brain.db.prepare("SELECT * FROM reminders WHERE id = ? AND status = 'active'").get(String(id));
    if (!row) return null;
    const now = this.now();
    if (row.repeat_kind === 'none') {
      this.brain.db.prepare("UPDATE reminders SET status = 'done', done_at = ?, updated_at = ? WHERE id = ?").run(now.toISOString(), now.toISOString(), row.id);
    } else {
      // Ticked off before it was due: skip that one occurrence
      const from = new Date(Math.max(now.getTime(), Date.parse(row.due_at)));
      this._reschedule(row, nextOccurrence(new Date(row.due_at), row.repeat_kind, from, row.repeat_day), { done: true });
    }
    this._changed();
    return this.get(row.id);
  }

  snooze(id, minutes = 10) {
    const row = this.brain.db.prepare("SELECT * FROM reminders WHERE id = ? AND status = 'active'").get(String(id));
    if (!row) return null;
    const mins = Math.max(1, Math.min(60 * 24 * 30, Math.round(Number(minutes) || 10)));
    const until = new Date(this.now().getTime() + mins * 60000);
    if (row.repeat_kind === 'none') {
      this._reschedule(row, until);
    } else {
      // The series keeps its own time; only this occurrence is put off
      this.brain.db.prepare(`
        INSERT INTO reminders (id, text, due_at, repeat_kind, repeat_day, status, created_at, updated_at)
        VALUES (?, ?, ?, 'none', ?, 'active', ?, ?)
      `).run(`rem_${crypto.randomBytes(6).toString('hex')}`, row.text, until.toISOString(), until.getDate(), this.now().toISOString(), this.now().toISOString());
      this._reschedule(row, nextOccurrence(new Date(row.due_at), row.repeat_kind, this.now(), row.repeat_day));
    }
    this._changed();
    return this.get(row.id);
  }

  remove(id) {
    const removed = this.brain.db.prepare('DELETE FROM reminders WHERE id = ?').run(String(id)).changes > 0;
    if (removed) this._changed();
    return removed;
  }

  /** An open window is showing these, so no system notification is needed */
  markSeen(ids) {
    for (const id of Array.isArray(ids) ? ids.slice(0, 200) : []) this.seen.add(String(id));
  }

  _reschedule(row, due, { done = false } = {}) {
    const now = this.now().toISOString();
    this.brain.db.prepare('UPDATE reminders SET due_at = ?, fired_at = NULL, done_at = COALESCE(?, done_at), updated_at = ? WHERE id = ?')
      .run(due.toISOString(), done ? now : null, now, row.id);
  }

  _changed() {
    this.brain.events.emit('reminder', { type: 'reminders-changed' });
  }

  /** Announces what became due since the last look, also after the computer was asleep */
  tick() {
    if (!this.brain.db) return [];
    const now = this.now();
    const nowIso = now.toISOString();
    // A repeating reminder nobody answered comes up again at its next time
    for (const row of this.brain.db.prepare("SELECT * FROM reminders WHERE status = 'active' AND fired_at IS NOT NULL AND repeat_kind != 'none'").all()) {
      const next = nextOccurrence(new Date(row.due_at), row.repeat_kind, new Date(row.fired_at), row.repeat_day);
      if (next <= now) this._reschedule(row, next);
    }
    const due = this.brain.db.prepare("SELECT * FROM reminders WHERE status = 'active' AND fired_at IS NULL AND due_at <= ? ORDER BY due_at LIMIT 50").all(nowIso)
      // Only the process whose update goes through announces it
      .filter((row) => this.brain.db.prepare('UPDATE reminders SET fired_at = ? WHERE id = ? AND fired_at IS NULL').run(nowIso, row.id).changes === 1);
    if (due.length === 0) return [];
    const items = due.map((row) => this.get(row.id));
    for (const item of items) this.seen.delete(item.id);
    this.brain.events.emit('reminder', { type: 'reminder-due', ids: items.map((r) => r.id) });
    if (this.notify) {
      const timer = setTimeout(() => {
        this.graceTimers.delete(timer);
        const missed = items.filter((r) => !this.seen.has(r.id));
        if (missed.length === 1) this.notify('Nodi hatırlatıyor', missed[0].text);
        else if (missed.length > 1) this.notify(`Nodi: ${missed.length} hatırlatman var`, missed.slice(0, 3).map((r) => r.text).join(' · '));
      }, this.graceMs);
      this.graceTimers.add(timer);
    }
    return items;
  }
}

const WINDOWS_TOAST = `
$ErrorActionPreference = 'Stop'
$id = 'OmniBase.App'
$key = "HKCU:\\Software\\Classes\\AppUserModelId\\$id"
if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
Set-ItemProperty $key DisplayName 'OmniBase'
if ($env:OB_ICON) { Set-ItemProperty $key IconUri $env:OB_ICON }
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
$esc = { param($t) [System.Security.SecurityElement]::Escape($t) }
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast scenario="reminder" activationType="protocol" launch="' + (& $esc $env:OB_URL) + '"><visual><binding template="ToastGeneric"><text>' + (& $esc $env:OB_TITLE) + '</text><text>' + (& $esc $env:OB_BODY) + '</text></binding></visual><actions><action content="OmniBase" activationType="protocol" arguments="' + (& $esc $env:OB_URL) + '"/></actions></toast>')
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show((New-Object Windows.UI.Notifications.ToastNotification $xml))
`;

/**
 * Shows a notification of the operating system. The text goes through the environment or
 * as plain arguments, never into a command, so nothing written in a reminder can run.
 */
function notifyDesktop(title, body, { url = '', iconPath = '', platform = process.platform, spawnImpl = spawn } = {}) {
  const clean = (t) => String(t || '').replace(/[\u0000-\u001f]+/g, ' ').slice(0, MAX_TEXT);
  let child;
  if (platform === 'win32') {
    child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_TOAST, 'utf16le').toString('base64')], {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OB_TITLE: clean(title), OB_BODY: clean(body), OB_URL: url, OB_ICON: iconPath },
    });
  } else if (platform === 'darwin') {
    child = spawnImpl('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"', '-e', 'end run', '--', clean(title), clean(body)], { stdio: 'ignore' });
  } else {
    child = spawnImpl('notify-send', ['--', clean(title), clean(body)], { stdio: 'ignore' });
  }
  child.on('error', () => { /* no notification service: the app still shows the reminder */ });
  return child;
}

module.exports = { ReminderService, parseReminder, isReminderRequest, nextOccurrence, notifyDesktop };
