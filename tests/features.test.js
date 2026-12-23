'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BrainEngine } = require('../server/brain');
const { createBrainServer } = require('../server/index');
const { CloudSyncClient } = require('../server/cloud-sync');
const { AssistantChatService } = require('../server/assistant-chat');
const { parseReminder, isReminderRequest, ReminderService, notifyDesktop } = require('../server/reminders');
const { getWeeklySummary } = require('../server/weekly');

function openBrain(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-features-'));
  const brain = new BrainEngine({ rootDir: dir, seedDefaults: false, ...options });
  brain.init();
  return { brain, close: () => { brain.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('MEM 1. Commands and passing words add no memory; a real topic or an explicit request does', () => {
  const { brain, close } = openBrain();
  try {
    brain.ingestConversation({
      source: 'gemini',
      externalId: 'gemini:ders',
      title: 'Sesli Notların Özetlenmesi - Google Gemini',
      messages: [
        { role: 'user', content: 'Bu sesli notları dinle ve özetini çıkar' },
        { role: 'assistant', content: 'Belediye meclis kararları 7 gün içinde mülki idare amirine gönderilir. Ana (main) konular ve sistem özeti hazır.' },
      ],
    });
    brain.ingestConversation({
      source: 'gemini',
      externalId: 'gemini:katar',
      title: 'Katar Seyahat Maliyeti',
      messages: [{ role: 'user', content: 'Katar uçak bileti ve otel ne tutar' }, { role: 'assistant', content: 'Katar için uçak ve otel yaklaşık 45 bin TL.' }],
    });

    for (const prompt of ["Main'e gönder", 'haftalık özeti yap, hatırlatıcı yap', 'başka sisteme neler yapabiliriz', 'burdaki butonlar taşmış düzenle', 'tamam devam et', "claude'un tasarımı gibi olsun"]) {
      assert.equal(brain.matchPromptMemory({ prompt }).matched, false, prompt);
    }

    const topic = brain.matchPromptMemory({ prompt: "Katar'a gitmek kaç para tutar" });
    assert.equal(topic.matched, true);
    assert.equal(topic.isRecallIntent, false);
    assert.ok(topic.appendixText.includes('Katar'));
    assert.equal(topic.appendixText.includes('Belediye'), false);

    const recall = brain.matchPromptMemory({ prompt: "Gemini'deki sesli notlar sohbetini getir" });
    assert.equal(recall.isRecallIntent, true);
    assert.equal(recall.requestedSource, 'gemini');
    assert.ok(recall.appendixText.includes('mülki idare amirine'));
  } finally {
    close();
  }
});

test('MEM 2. A new installation knows nothing about its user, and copies of a fact or decision are merged on every device alike', () => {
  const fresh = openBrain({ seedDefaults: true });
  assert.equal(fresh.brain.listFacts({ status: 'all' }).length, 0);
  fresh.close();

  const fact = (id, value, day, key = 'butce') => ({ id, category: 'kisit', fact_key: key, value, project_slug: 'genel', status: 'active', created_at: `2026-12-${day}T10:00:00.000Z`, updated_at: `2026-12-${day}T10:00:00.000Z` });
  const decision = (id, day) => ({ id, project_slug: 'uygulama', kind: 'kisit', title: 'Sıfır bağımlılık', rationale: '', status: 'active', created_at: `2026-12-${day}T10:00:00.000Z`, updated_at: `2026-12-${day}T10:00:00.000Z` });
  const facts = [fact('fact_c', 'Ücret ödemek istemiyor', 21), fact('fact_a', 'Ücret ödemek istemiyor', 15), fact('fact_b', 'ücret ödemek istemiyor.', 20), fact('fact_d', 'Siz şunu dediniz: ücret ödemek istemiyor', 14, 'baska'), fact('fact_e', 'Python kullanıyor', 16, 'dil')];
  const survivors = [facts, [...facts].reverse()].map((order) => {
    const { brain, close } = openBrain();
    const sync = new CloudSyncClient(brain, { env: {} });
    try {
      sync.importSnapshot({ facts: order, codeDecisions: [decision('dec_2', 20), decision('dec_1', 15)] });
      // The removed copies are reported to the cloud, and do not come back from it
      const deleted = brain.listDeletions().map((d) => d.id).sort();
      assert.deepEqual(deleted, ['dec_2', 'fact_b', 'fact_c', 'fact_d']);
      sync.importSnapshot({ facts: order });
      assert.equal(brain.db.prepare('SELECT COUNT(*) AS n FROM code_decisions').get().n, 1);
      // Saying the same thing again, even under another key, adds nothing
      assert.equal(brain.upsertFact({ category: 'kisit', key: 'yeni-anahtar', value: 'Ücret ödemek istemiyor!' }).action, 'reinforced');
      return brain.listFacts().map((f) => f.id).sort();
    } finally {
      sync.stop();
      close();
    }
  });
  assert.deepEqual(survivors, [['fact_a', 'fact_e'], ['fact_a', 'fact_e']]);
});

test('WEEK 1. The weekly summary counts Monday to Sunday and compares with the week before', () => {
  const { brain, close } = openBrain();
  try {
    const now = new Date(2026, 11, 23, 16, 30); // Wednesday
    const addFact = (key, date) => {
      const { fact } = brain.upsertFact({ category: 'tercih', key, value: `Bilgi ${key}` });
      brain.db.prepare('UPDATE user_facts SET created_at = ? WHERE id = ?').run(date.toISOString(), fact.id);
    };
    addFact('pazartesi', new Date(2026, 11, 21, 0, 0));
    addFact('bugun', new Date(2026, 11, 23, 9, 0));
    addFact('pazar', new Date(2026, 11, 20, 23, 59));
    const week = getWeeklySummary(brain, { now });
    assert.equal(week.start, '2026-12-21');
    assert.equal(week.end, '2026-12-27');
    assert.equal(week.counts.facts, 2);
    assert.equal(week.previous.facts, 1);
    assert.deepEqual(week.days.map((d) => d.facts), [1, 0, 1, 0, 0, 0, 0]);
    const last = getWeeklySummary(brain, { now, offset: -1 });
    assert.equal(last.counts.facts, 1);
    assert.equal(last.days[6].facts, 1);
    assert.equal(getWeeklySummary(brain, { now, offset: 5 }).offset, 0);
  } finally {
    close();
  }
});

test('REM 1. Reminder sentences are understood in Turkish and English', () => {
  const now = new Date(2026, 11, 23, 16, 30); // Wednesday
  const at = (...parts) => new Date(...parts).toISOString();
  const cases = [
    ["cuma 15:00'te Ali'yi aramayı hatırlat", "Ali'yi aramayı", at(2026, 11, 25, 15), 'none'],
    ['yarın sabah ilaç', 'İlaç', at(2026, 11, 24, 9), 'none'],
    ['2 saat sonra çayı kapat', 'Çayı kapat', at(2026, 11, 23, 18, 30), 'none'],
    ["saat 3'te toplantı", 'Toplantı', at(2026, 11, 24, 15), 'none'],
    ['çarşamba 10:00 spor', 'Spor', at(2026, 11, 30, 10), 'none'],
    ["her pazartesi 9'da rapor gönder", 'Rapor gönder', at(2026, 11, 28, 9), 'weekly'],
    ['15 ocak vergi öde', 'Vergi öde', at(2027, 0, 15, 9), 'none'],
    ["gece 12'de yedekle", 'Yedekle', at(2026, 11, 24, 0), 'none'],
    ['remind me to call mom tomorrow at 5pm', 'Call mom', at(2026, 11, 24, 17), 'none'],
  ];
  for (const [sentence, text, due, repeat] of cases) {
    const r = parseReminder(sentence, now);
    assert.deepEqual([r.text, r.dueAt && r.dueAt.toISOString(), r.repeat], [text, due, repeat], sentence);
  }
  assert.equal(parseReminder('31.02 toplantı', now).error, 'invalid');
  assert.equal(parseReminder('22 aralık 2026 toplantı', now).error, 'past');
  assert.equal(parseReminder('pazardan elma al', now).dueAt, null);
  assert.equal(isReminderRequest('yarın bankayı aramayı hatırlat', now), true);
  assert.equal(isReminderRequest('geçen haftaki konuşmamızı hatırlat', now), false);
  assert.equal(isReminderRequest('haftalık özeti yap, hatırlatıcı yap', now), false);
});

test('REM 2. A due reminder is announced once, falls back to a system notification, and can be put off, repeated or finished', async () => {
  const { brain, close } = openBrain();
  let now = new Date(2026, 11, 23, 8, 0);
  const shown = [];
  const events = [];
  brain.events.on('reminder', (e) => events.push(e));
  const service = new ReminderService(brain, { now: () => now, graceMs: 5, notify: (title, body) => shown.push(body) });
  const other = new ReminderService(brain, { now: () => now, graceMs: 5, notify: () => assert.fail('announced twice') });
  const settle = () => new Promise((r) => setTimeout(r, 40));
  try {
    const once = service.add({ sentence: '1 saat sonra çayı kapat' });
    const daily = service.add({ sentence: 'her gün 09:30 ilaç iç' });
    assert.equal(service.tick().length, 0);

    now = new Date(2026, 11, 23, 9, 0);
    assert.deepEqual(service.tick().map((r) => r.id), [once.id]);
    assert.equal(other.tick().length, 0);
    assert.equal(service.tick().length, 0);
    await settle();
    assert.deepEqual(shown, ['Çayı kapat']);
    assert.ok(events.some((e) => e.type === 'reminder-due' && e.ids[0] === once.id));

    service.snooze(once.id, 10);
    now = new Date(2026, 11, 23, 9, 10);
    assert.equal(service.tick().length, 1);
    service.markSeen([once.id]); // an open window shows it
    await settle();
    assert.equal(shown.length, 1);
    service.done(once.id);
    assert.deepEqual(service.list().map((r) => r.id), [daily.id]);

    // The computer was off for three days: one announcement, then the series goes on
    now = new Date(2026, 11, 26, 12, 0);
    assert.equal(service.tick().length, 1);
    const next = service.done(daily.id);
    assert.equal(next.dueAt, new Date(2026, 11, 27, 9, 30).toISOString());

    // The 31st stays the 31st after a shorter month
    const monthly = service.add({ text: 'Kira', dueAt: new Date(2027, 0, 31, 9), repeat: 'monthly' });
    assert.equal(service.done(monthly.id).dueAt, new Date(2027, 1, 28, 9).toISOString());
    assert.equal(service.done(monthly.id).dueAt, new Date(2027, 2, 31, 9).toISOString());
    assert.throws(() => service.add({ sentence: 'elma al' }), (e) => e.code === 'REMINDER_WHEN');
    assert.throws(() => service.add({ sentence: 'yarın 10:00' }), (e) => e.code === 'REMINDER_WHAT');
  } finally {
    await settle();
    service.stop();
    other.stop();
    close();
  }
});

test('REM 3. Reminders work over the API and in the chat without an AI service; their text never becomes a command', async () => {
  const { brain, close } = openBrain();
  const assistantChat = new AssistantChatService(brain, { env: {}, fetchImpl: () => assert.fail('no request may leave the computer') });
  const server = createBrainServer(brain, { assistantChat });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    const chat = await call('POST', '/api/assistant/chat', { message: 'yarın 10:00 bankayı aramayı hatırlat' });
    assert.equal(chat.status, 200);
    assert.ok(chat.data.assistantMessage.content.includes('Bankayı aramayı'));
    assert.equal(chat.data.reminder.text, 'Bankayı aramayı');

    const missing = await call('POST', '/api/reminders', { sentence: 'bankayı ara' });
    assert.equal(missing.status, 400);
    assert.equal(missing.data.code, 'REMINDER_WHEN');
    const { data } = await call('GET', '/api/reminders');
    assert.equal(data.reminders.length, 1);
    assert.equal((await call('POST', `/api/reminders/${data.reminders[0].id}/done`, {})).status, 200);
    assert.equal((await call('POST', '/api/reminders/rem_yok/done', {})).status, 404);
    assert.equal((await call('GET', '/api/reminders')).data.reminders.length, 0);
    const week = await call('GET', '/api/weekly');
    assert.equal(week.data.remindersDone, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    close();
  }

  const evil = `"; Remove-Item C:\\ -Recurse; $(calc) '`;
  for (const platform of ['win32', 'darwin', 'linux']) {
    let spawned = null;
    notifyDesktop('Nodi', evil, { platform, spawnImpl: (cmd, args, opts) => { spawned = { cmd, args, opts }; return { on() {} }; } });
    assert.ok(!spawned.opts.shell);
    if (platform === 'win32') {
      assert.equal(spawned.opts.env.OB_BODY, evil);
      assert.equal(Buffer.from(spawned.args.at(-1), 'base64').toString('utf16le').includes('Remove-Item C:'), false);
    } else {
      assert.equal(spawned.args.at(-1), evil);
      assert.ok(spawned.args.includes('--'));
    }
  }
});

test('CHAT 1. ChatGPT layout code, stock photos, source marks and tool calls are not stored; code and typed text stay', () => {
  const { cleanChatMessage } = require('../server/chat-noise');
  const answer = [
    '## 4. Karın – 5 dakika', '',
    '<grid columns={2} gap={3}>', '  <grid-item>',
    '    <AsyncImage query="forearm plank exercise demonstration" aspectRatio="5:4" width="100%"/>',
    '    **Plank**', '', '    2 × 20 saniye', '  </grid-item>', '</grid>', '',
    '{@body const [kilo,setKilo] = DIL.useState("80–90 kg")}',
    '<box border padding={3}>', '  **Kaç kilosun?**',
    '  <radio-group value={kilo} onChange={setKilo}>',
    '    {#each ["70–80 kg","80–90 kg"] as v}<radio value={v}>{v}</radio>{/each}',
    '  </radio-group>',
    '  <button block onClick={()=>GenUI.issueNewTurn("Kilom: "+kilo+" > {hedef}")}>Kişiselleştir</button>',
    '</box>', '',
    'İtiraz süresi 5 iş günü. <Cite refs={["turn5search0"]}/>',
    'Yer: <Entity ref="turn6business6" value="QUI MANGE"/>, <Link url="https://example.com/a" title="Başvuru"/>',
    '\ue200url\ue202Harran\ue202https://example.org/\ue201 açık \ue200cite\ue202turn1view0\ue201.',
  ].join('\n');
  assert.equal(cleanChatMessage(answer, 'assistant'), [
    '## 4. Karın – 5 dakika', '', '**Plank**', '', '2 × 20 saniye', '',
    '**Kaç kilosun?**', '', '- 70–80 kg', '- 80–90 kg', '',
    'İtiraz süresi 5 iş günü.', 'Yer: QUI MANGE, [Başvuru](https://example.com/a)', '[Harran](https://example.org/) açık.',
  ].join('\n'));

  // What the user typed, code, and answers about HTML are left alone
  assert.equal(cleanChatMessage('<AsyncImage query="x"/> ne demek?', 'user'), '<AsyncImage query="x"/> ne demek?');
  for (const kept of [
    'Şöyle yaz:\n```jsx\n<box gap={2}>\n    <AsyncImage query="x"/>\n</box>\n```\nve `<Cite refs={[]}/>` ekle.',
    'a < b ve c > d ise <title> etiketi <button> içine konmaz.',
    '{"ad": "Ali", "query": "x"}',
    '<AsyncImage query="yarım kalan',
  ]) assert.equal(cleanChatMessage(kept, 'assistant'), kept);
  // A link can only lead to a web page
  assert.equal(cleanChatMessage('<Link url="javascript:alert(1)" title="Tıkla"/>', 'assistant'), 'Tıkla');

  assert.equal(cleanChatMessage('{"size":"1536x1024","n":1,"prompt":"Create a cat"}', 'assistant'), '[Görsel oluşturuldu]');
  assert.equal(cleanChatMessage('{"path":"/Google Calendar/link_1/create","args":{}}', 'assistant'), '');

  // Large or broken input must not hang the capture
  const started = Date.now();
  cleanChatMessage('<box a={'.repeat(20000), 'assistant');
  for (const part of ['{#each [', '{#each [1] as v}', ' ', '<button>', '`', '<CodeBlock>']) cleanChatMessage(`<box>${part.repeat(20000)}x`, 'assistant');
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);

  const { brain, close } = openBrain();
  try {
    const item = {
      source: 'chatgpt',
      externalId: 'chatgpt:spor',
      title: 'Spor',
      updatedAt: '2026-12-20T10:00:00.000Z',
      messages: [
        { role: 'user', content: 'Program yap ve resim çiz' },
        { role: 'assistant', content: '{"path":"/Google Calendar/link_1/create","args":{}}' },
        { role: 'assistant', content: answer },
        { role: 'assistant', content: '{"size":"1024x1024","n":1,"prompt":"gym"}' },
      ],
    };
    assert.equal(brain.ingestConversationBatch({ items: [item] }).ingestedCount, 1);
    const { id } = brain.db.prepare('SELECT id FROM conversations').get();
    assert.equal(brain.getConversation(id).messages.length, 3);
    // Importing the same history again finds nothing new although messages were left out
    assert.equal(brain.ingestConversationBatch({ items: [item] }).skippedCount, 1);

    // Chats stored by an earlier version are repaired once, without losing their date
    brain.db.prepare("UPDATE messages SET content = ? WHERE conversation_id = ? AND seq = (SELECT MAX(seq) FROM messages WHERE conversation_id = ?)").run(answer, id, id);
    fs.rmSync(path.join(brain.dataDir, 'ui-noise-clean-v2.done'));
    assert.equal(brain._cleanStoredUiNoiseOnce(), 1);
    const repaired = brain.getConversation(id);
    assert.equal(repaired.updated_at, item.updatedAt);
    assert.ok(repaired.messages.every((m) => !/AsyncImage|GenUI|\ue200/.test(m.content)));
    assert.equal(/AsyncImage|GenUI/.test(fs.readFileSync(path.join(brain.vaultDir, repaired.note_path), 'utf8')), false);
  } finally {
    close();
  }
});
