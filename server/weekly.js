'use strict';

/** The week in numbers, counted on this computer without AI */
const GENERATED_NOTE = /^(00-Merkez-Beyin|01-Gunluk-Notlar|03-Sohbet-Arsivi|05-Sablonlar)\/|-Index\.md$/;

/** Monday 00:00 local time of the week `offset` weeks away */
function weekStart(now, offset = 0) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) + offset * 7);
}

function localDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function collect(brain, from, to) {
  const range = [from.toISOString(), to.toISOString()];
  const between = (col) => `${col} >= ? AND ${col} < ?`;
  return {
    chats: brain.db.prepare(`SELECT id, title, source, project_slug, updated_at AS at FROM conversations WHERE ${between('updated_at')} ORDER BY updated_at DESC`).all(...range),
    notes: brain.db.prepare(`SELECT path, title, project_slug, updated_at AS at FROM notes WHERE ${between('updated_at')} ORDER BY updated_at DESC`).all(...range)
      .filter((n) => !GENERATED_NOTE.test(n.path)),
    facts: brain.db.prepare(`SELECT id, fact_value AS title, project_slug, created_at AS at FROM user_facts WHERE status = 'active' AND ${between('created_at')} ORDER BY created_at DESC`).all(...range),
    decisions: brain.db.prepare(`SELECT id, title, project_slug, created_at AS at FROM code_decisions WHERE status = 'active' AND ${between('created_at')} ORDER BY created_at DESC`).all(...range),
  };
}

const countsOf = (week) => Object.fromEntries(Object.entries(week).map(([k, rows]) => [k, rows.length]));

/**
 * @param {import('./brain').BrainEngine} brain
 * @param {{ offset?: number, now?: Date }} [options] offset 0 is this week, -1 last week
 */
function getWeeklySummary(brain, { offset = 0, now = new Date() } = {}) {
  const shift = Math.max(-520, Math.min(0, Math.trunc(Number(offset)) || 0));
  const start = weekStart(now, shift);
  const end = weekStart(now, shift + 1);
  const week = collect(brain, start, end);
  const counts = countsOf(week);
  const previous = countsOf(collect(brain, weekStart(now, shift - 1), start));

  const days = Array.from({ length: 7 }, (_, i) => ({
    date: localDay(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)), chats: 0, notes: 0, facts: 0, decisions: 0, total: 0,
  }));
  const byDate = new Map(days.map((d) => [d.date, d]));
  const projects = new Map();
  for (const [kind, rows] of Object.entries(week)) {
    for (const row of rows) {
      const day = byDate.get(localDay(new Date(row.at)));
      if (day) { day[kind] += 1; day.total += 1; }
      const slug = row.project_slug || 'genel';
      if (slug !== 'genel') projects.set(slug, (projects.get(slug) || 0) + 1);
    }
  }
  const names = new Map(brain.listProjects().map((p) => [p.slug, p.name]));
  const topProject = Array.from(projects).sort((a, b) => b[1] - a[1])[0];
  const bySource = {};
  for (const c of week.chats) bySource[c.source] = (bySource[c.source] || 0) + 1;

  return {
    offset: shift,
    start: localDay(start),
    end: localDay(new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1)),
    counts,
    previous,
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    days,
    bySource,
    topProject: topProject ? { slug: topProject[0], name: names.get(topProject[0]) || topProject[0], count: topProject[1] } : null,
    chats: week.chats.slice(0, 5).map(({ id, title, source }) => ({ id, title, source })),
    openTasks: brain.getDailyDigest({ days: 7 }).summary.openTasksCount,
    remindersDone: brain.db.prepare('SELECT COUNT(*) AS n FROM reminders WHERE done_at >= ? AND done_at < ?').get(start.toISOString(), end.toISOString()).n,
    remindersAhead: brain.db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE status = 'active' AND due_at < ?")
      .get(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7).toISOString()).n,
  };
}

module.exports = { getWeeklySummary, weekStart };
