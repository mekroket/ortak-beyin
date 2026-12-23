'use strict';

/*
 * OmniBase admin panel. The server decides who may use it (api.php, admin/*); this page only draws the answers.
 * All text goes through textContent: names, e-mails and log details are written by users.
 */
(() => {
  const i18n = window.OBI18n;
  const TEXT = {
    en: {
      title: 'Admin panel', admin: 'Admin', vault: 'My vault', langToggle: 'TR', langTitle: 'Türkçe', theme: 'Toggle theme', logout: 'Sign out', menu: 'Menu', refresh: 'Refresh',
      tabOverview: 'Overview', tabUsers: 'Users', tabData: 'Data', tabActivity: 'Activity', tabSettings: 'Settings',
      loading: 'Loading...', failed: 'Could not load: {msg}', retry: 'Try again',
      denied: 'This page is only for admins.',
      deniedHelp: 'Add your Google address to admin_emails in config.php on the server, then sign in with that Google account.', signIn: 'Sign in',
      period: 'Period', daysBtn: '{n} days', perDayTotal: '{n} in total', tip: '{day}: {n}', showTable: 'Show as table', day: 'Day', count: 'Count',
      users: 'Users', newUsers: 'New users', before: '{n} in the {d} days before', active1: 'Active today', activeSub: '{a} in 7 days, {b} in 30',
      backingUp: 'Backing up', ofUsers: '{n} of all accounts', notes: 'Notes', chats: 'Chats', facts: 'Memories', projects: 'Projects',
      codeDecisions: 'Code decisions', codeCheckpoints: 'Code checkpoints', codeRecords: 'Code records',
      signups: 'New accounts', logins: 'Sign-ins', backups: 'Backups received', newest: 'Newest accounts', allUsers: 'All users',
      accountsTitle: 'Accounts', google: 'Signs in with Google', emailOnly: 'Signs in with e-mail', encrypted: 'End-to-end encrypted', suspendedCount: 'Suspended', neverActive: 'Never active',
      securityTitle: 'Security', failed24: 'Failed sign-ins, 24 hours', locked: 'Locked addresses now', openSessions: 'Open web sessions',
      dataSub: 'Amounts and dates only. The text of notes, chats and memories is private and not shown.',
      storage: 'Storage by type', storageRow: '{n} items, {size}', sources: 'Chats by source', sourceRow: '{n} chats, {u} users', noChats: 'No chats yet',
      newChats: 'New chats', changedNotes: 'Notes changed', newFacts: 'New memories', largest: 'Accounts with the most data',
      system: 'System', database: 'Database size', php: 'PHP', db: 'Database', uploadLimit: 'Largest backup accepted', appVersion: 'Published app version', googleLogin: 'Google sign-in', on: 'On', off: 'Off', none: 'None',
      searchPh: 'Search name or e-mail', sort: 'Sort', filter: 'Filter', sortNewest: 'Newest', sortActive: 'Last active', sortSize: 'Most data', sortEmail: 'E-mail',
      filterAll: 'All accounts', filterGoogle: 'Google accounts', filterEmail: 'E-mail accounts', filterInactive: 'Inactive for 30 days', filterSuspended: 'Suspended',
      account: 'Account', joined: 'Joined', lastActive: 'Last active', lastBackup: 'Last backup', size: 'Size', never: 'Never', noUsers: 'No accounts match.',
      you: 'You', headAdmin: 'Head admin', adminTag: 'Admin', suspended: 'Suspended', enc: 'Encrypted', viaGoogle: 'Google', viaEmail: 'E-mail',
      page: 'Page {page} of {pages}, {total} accounts', prev: 'Previous', next: 'Next', back: 'All users',
      profile: 'Account details', name: 'Name', email: 'E-mail', emailUnverified: '{email} (not verified)', signInWith: 'Signs in with', status: 'Status', statusActive: 'Active', userId: 'Account ID', encryption: 'Encryption',
      sessions: 'Open web sessions', noSessions: 'No open web session.', device: 'Device', ip: 'IP', started: 'Started', lastSeen: 'Last seen', recent: 'Recent activity', unknownDevice: 'Unknown device',
      suspend: 'Suspend', activate: 'Reactivate', signOut: 'Sign out everywhere', makeAdmin: 'Make admin', removeAdmin: 'Remove admin', del: 'Delete account',
      activateAsk: 'The account can sign in and sync again.',
      suspendAsk: 'The account cannot sign in or sync until you reactivate it. Its data stays.',
      signOutAsk: 'Ends every web session and unpairs every computer. The user has to pair the desktop app again.',
      makeAdminAsk: 'This person will see all accounts and can suspend or delete normal users.',
      removeAdminAsk: 'This person will no longer be able to open the admin panel.',
      delAsk: 'Permanently deletes the account and everything it stored in the cloud. This cannot be undone. Copies on the user\'s own computer stay.',
      delConfirm: 'Type {email} to confirm', cancel: 'Cancel', done: 'Done',
      groupAll: 'All', groupSecurity: 'Security', groupAccounts: 'Sign-ins', groupAdmin: 'Admin actions',
      time: 'Time', event: 'Event', detail: 'Detail', noEvents: 'Nothing recorded yet.', more: 'Load more',
      site: 'Site', registration: 'Allow new accounts', registrationHelp: 'When off, nobody new can sign up by e-mail or Google. Existing accounts are not affected.',
      announcement: 'Announcement', announcementHelp: 'Shown at the top of the web vault to every signed-in user. Leave empty to show nothing.',
      save: 'Save settings', saved: 'Settings saved', headOnly: 'Only a head admin can change settings.',
      mySession: 'Your account', logoutAll: 'Sign out of all devices', logoutAllHelp: 'Ends every web session of {email}, including this one.',
      ev: { register: 'Account created', login_success: 'Signed in', google_login: 'Signed in with Google', google_linked: 'Google linked', login_failed: 'Failed sign-in', login_lockout: 'Address locked', logout: 'Signed out', logout_all: 'Signed out everywhere', token_rotated: 'Sync token renewed', desktop_paired: 'Desktop paired', e2e_enabled: 'Encryption on', e2e_disabled: 'Encryption off', admin_suspend: 'Account suspended', admin_activate: 'Account reactivated', admin_sign_out: 'Signed out by admin', admin_make_admin: 'Admin added', admin_remove_admin: 'Admin removed', admin_delete: 'Account deleted', admin_settings: 'Settings changed', sync_push: 'Backup received' },
    },
    tr: {
      title: 'Yönetici paneli', admin: 'Yönetici', vault: 'Kasam', langToggle: 'EN', langTitle: 'English', theme: 'Temayı değiştir', logout: 'Çıkış yap', menu: 'Menü', refresh: 'Yenile',
      tabOverview: 'Genel bakış', tabUsers: 'Kullanıcılar', tabData: 'Veriler', tabActivity: 'Etkinlik', tabSettings: 'Ayarlar',
      loading: 'Yükleniyor...', failed: 'Yüklenemedi: {msg}', retry: 'Tekrar dene',
      denied: 'Bu sayfa yalnızca yöneticiler içindir.',
      deniedHelp: 'Sunucudaki config.php dosyasında admin_emails bölümüne Google adresini ekle, sonra o Google hesabıyla giriş yap.', signIn: 'Giriş yap',
      period: 'Dönem', daysBtn: '{n} gün', perDayTotal: 'Toplam {n}', tip: '{day}: {n}', showTable: 'Tablo olarak göster', day: 'Gün', count: 'Sayı',
      users: 'Kullanıcı', newUsers: 'Yeni kullanıcı', before: 'Önceki {d} günde {n}', active1: 'Bugün aktif', activeSub: '7 günde {a}, 30 günde {b}',
      backingUp: 'Yedek alan hesap', ofUsers: 'Tüm hesaplara oranı {n}', notes: 'Not', chats: 'Sohbet', facts: 'Hafıza kaydı', projects: 'Proje',
      codeDecisions: 'Kod kararı', codeCheckpoints: 'Kod kontrol noktası', codeRecords: 'Kod kaydı',
      signups: 'Yeni hesaplar', logins: 'Girişler', backups: 'Alınan yedekler', newest: 'En yeni hesaplar', allUsers: 'Tüm kullanıcılar',
      accountsTitle: 'Hesaplar', google: 'Google ile giriş yapan', emailOnly: 'E-posta ile giriş yapan', encrypted: 'Uçtan uca şifreli', suspendedCount: 'Askıya alınan', neverActive: 'Hiç aktif olmamış',
      securityTitle: 'Güvenlik', failed24: 'Hatalı giriş, son 24 saat', locked: 'Şu an kilitli adres', openSessions: 'Açık web oturumu',
      dataSub: 'Yalnızca miktarlar ve tarihler. Not, sohbet ve hafıza metinleri kişiye özeldir ve gösterilmez.',
      storage: 'Türe göre depolama', storageRow: '{n} kayıt, {size}', sources: 'Kaynağa göre sohbetler', sourceRow: '{n} sohbet, {u} kullanıcı', noChats: 'Henüz sohbet yok',
      newChats: 'Yeni sohbetler', changedNotes: 'Değişen notlar', newFacts: 'Yeni hafıza kayıtları', largest: 'En çok verisi olan hesaplar',
      system: 'Sistem', database: 'Veritabanı boyutu', php: 'PHP', db: 'Veritabanı', uploadLimit: 'Kabul edilen en büyük yedek', appVersion: 'Yayındaki uygulama sürümü', googleLogin: 'Google ile giriş', on: 'Açık', off: 'Kapalı', none: 'Yok',
      searchPh: 'Ad veya e-posta ara', sort: 'Sırala', filter: 'Filtrele', sortNewest: 'En yeni', sortActive: 'Son aktif', sortSize: 'En çok veri', sortEmail: 'E-posta',
      filterAll: 'Tüm hesaplar', filterGoogle: 'Google hesapları', filterEmail: 'E-posta hesapları', filterInactive: '30 gündür aktif olmayan', filterSuspended: 'Askıya alınanlar',
      account: 'Hesap', joined: 'Kayıt', lastActive: 'Son aktif', lastBackup: 'Son yedek', size: 'Boyut', never: 'Hiç', noUsers: 'Eşleşen hesap yok.',
      you: 'Sen', headAdmin: 'Baş yönetici', adminTag: 'Yönetici', suspended: 'Askıda', enc: 'Şifreli', viaGoogle: 'Google', viaEmail: 'E-posta',
      page: 'Sayfa {page} / {pages}, {total} hesap', prev: 'Önceki', next: 'Sonraki', back: 'Tüm kullanıcılar',
      profile: 'Hesap bilgileri', name: 'Ad', email: 'E-posta', emailUnverified: '{email} (doğrulanmamış)', signInWith: 'Giriş yöntemi', status: 'Durum', statusActive: 'Etkin', userId: 'Hesap kimliği', encryption: 'Şifreleme',
      sessions: 'Açık web oturumları', noSessions: 'Açık web oturumu yok.', device: 'Cihaz', ip: 'IP', started: 'Başlangıç', lastSeen: 'Son görülme', recent: 'Son etkinlikler', unknownDevice: 'Bilinmeyen cihaz',
      suspend: 'Askıya al', activate: 'Yeniden etkinleştir', signOut: 'Her yerden çıkış yaptır', makeAdmin: 'Yönetici yap', removeAdmin: 'Yöneticiliği kaldır', del: 'Hesabı sil',
      activateAsk: 'Hesap yeniden giriş yapabilir ve eşitleme yapabilir.',
      suspendAsk: 'Sen yeniden etkinleştirene kadar hesap giriş yapamaz ve eşitleme yapamaz. Verileri silinmez.',
      signOutAsk: 'Tüm web oturumlarını kapatır ve tüm bilgisayarların eşleştirmesini kaldırır. Kullanıcının masaüstü uygulamasını yeniden eşleştirmesi gerekir.',
      makeAdminAsk: 'Bu kişi tüm hesapları görebilir, normal kullanıcıları askıya alabilir ve silebilir.',
      removeAdminAsk: 'Bu kişi artık yönetici panelini açamaz.',
      delAsk: 'Hesabı ve buluttaki tüm verilerini kalıcı olarak siler. Geri alınamaz. Kullanıcının kendi bilgisayarındaki kopyalar kalır.',
      delConfirm: 'Onaylamak için {email} yaz', cancel: 'Vazgeç', done: 'Tamamlandı',
      groupAll: 'Tümü', groupSecurity: 'Güvenlik', groupAccounts: 'Girişler', groupAdmin: 'Yönetici işlemleri',
      time: 'Zaman', event: 'Olay', detail: 'Ayrıntı', noEvents: 'Henüz kayıt yok.', more: 'Daha fazla yükle',
      site: 'Site', registration: 'Yeni kayıtlara izin ver', registrationHelp: 'Kapalıyken e-posta veya Google ile yeni hesap açılamaz. Mevcut hesaplar etkilenmez.',
      announcement: 'Duyuru', announcementHelp: 'Giriş yapmış tüm kullanıcılara web kasasının üstünde gösterilir. Boş bırakırsan duyuru görünmez.',
      save: 'Ayarları kaydet', saved: 'Ayarlar kaydedildi', headOnly: 'Ayarları yalnızca baş yönetici değiştirebilir.',
      mySession: 'Senin hesabın', logoutAll: 'Tüm cihazlardan çıkış yap', logoutAllHelp: '{email} hesabının bu cihaz dahil tüm web oturumlarını kapatır.',
      ev: { register: 'Hesap açıldı', login_success: 'Giriş yapıldı', google_login: 'Google ile giriş', google_linked: 'Google bağlandı', login_failed: 'Hatalı giriş', login_lockout: 'Adres kilitlendi', logout: 'Çıkış yapıldı', logout_all: 'Her yerden çıkış', token_rotated: 'Sync token yenilendi', desktop_paired: 'Masaüstü eşleştirildi', e2e_enabled: 'Şifreleme açıldı', e2e_disabled: 'Şifreleme kapatıldı', admin_suspend: 'Hesap askıya alındı', admin_activate: 'Hesap etkinleştirildi', admin_sign_out: 'Yönetici çıkış yaptırdı', admin_make_admin: 'Yönetici eklendi', admin_remove_admin: 'Yöneticilik kaldırıldı', admin_delete: 'Hesap silindi', admin_settings: 'Ayarlar değişti', sync_push: 'Yedek alındı' },
    },
  };
  const dict = TEXT[i18n.lang] || TEXT.en;
  const t = (key, vars = {}) => String(dict[key]).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

  const byId = (id) => document.getElementById(id);
  const main = byId('admin-main');
  const dialog = byId('admin-dialog');
  const state = { csrf: null, me: null, days: 30, users: { q: '', sort: 'newest', filter: '', page: 1 }, group: '' };
  let renderId = 0; // a slow answer for a page the admin has already left is dropped

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------
  const SVG_TAGS = ['svg', 'rect', 'line', 'text', 'path'];
  /** h('div', { class: 'x', onclick }, child, 'text') */
  function h(tag, props, ...children) {
    const node = SVG_TAGS.includes(tag) ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  }
  /** Icons are fixed drawings from icons.js, never user text. */
  const icon = (name, size = 15) => document.createRange().createContextualFragment(window.CVIcons.icon(name, size));

  const num = (n) => Number(n || 0).toLocaleString(i18n.locale);
  function bytes(n) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = Number(n || 0);
    let u = 0;
    while (v >= 1024 && u < units.length - 1) { v /= 1024; u += 1; }
    return `${v.toLocaleString(i18n.locale, { maximumFractionDigits: u > 1 ? 1 : 0 })} ${units[u]}`;
  }
  function date(iso, withTime = false) {
    const d = new Date(iso || '');
    if (Number.isNaN(d.getTime())) return t('never');
    return d.toLocaleString(i18n.locale, withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' });
  }
  const dayLabel = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(i18n.locale, { day: 'numeric', month: 'short' });

  /** "Chrome, Windows" from a browser's user agent text */
  function device(ua) {
    const pick = (list) => (list.find(([re]) => re.test(ua || '')) || [])[1];
    const browser = pick([[/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']]);
    const system = pick([[/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS/, 'macOS'], [/Linux/, 'Linux']]);
    return [browser, system].filter(Boolean).join(', ') || t('unknownDevice');
  }

  function toast(msg) {
    const el = byId('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.add('hidden'), 3000);
  }

  async function api(route, { method = 'GET', body, query } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-CSRF-Token'] = state.csrf || '';
    const qs = new URLSearchParams({ route, ...query });
    const res = await fetch(`/api.php?${qs}`, { method, headers, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined });
    const data = await res.json();
    if (!res.ok || data.ok === false) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    return data;
  }

  // -------------------------------------------------------------------------
  // Building blocks
  // -------------------------------------------------------------------------
  const stat = (label, value, sub) => h('div', { class: 'card' },
    h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value), h('div', { class: 'stat-sub' }, sub || ''));

  const details = (title, rows) => h('section', {}, h('h2', {}, title),
    h('dl', {}, rows.map(([k, v]) => h('div', { class: 'kv' }, h('dt', {}, k), h('dd', {}, v)))));

  /** rows: [{ label, value, text, dot }] */
  function meters(title, rows, empty) {
    const max = Math.max(1, ...rows.map((r) => r.value));
    return h('section', {}, h('h2', {}, title), rows.length ? rows.map((r) => {
      const fill = h('div', { class: 'meter-fill' });
      fill.style.width = `${r.value > 0 ? Math.max(1, (r.value / max) * 100) : 0}%`;
      return h('div', { class: 'meter-row' },
        h('div', { class: 'meter-head' }, h('span', {}, r.dot && h('i', { class: `ai-dot ${r.dot}` }), r.label), h('span', {}, r.text)),
        h('div', { class: 'meter-track' }, fill));
    }) : h('p', { class: 'muted' }, empty));
  }
  const SOURCES = { chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude' };
  const sourceMeters = (sources, text) => meters(t('sources'),
    sources.map((s) => ({ label: SOURCES[s.source] || s.source, value: s.count, text: text(s), dot: SOURCES[s.source] ? s.source : 'manual' })), t('noChats'));
  const CONTENT_KEYS = ['notes', 'conversations', 'facts', 'projects', 'codeDecisions', 'codeCheckpoints'];
  const contentName = (key) => (key === 'conversations' ? t('chats') : t(key));
  const storageMeters = (content) => meters(t('storage'),
    CONTENT_KEYS.map((k) => ({ label: contentName(k), value: content[k].bytes, text: t('storageRow', { n: num(content[k].count), size: bytes(content[k].bytes) }) })));

  function table(columns, rows) {
    return h('div', { class: 'table-wrap' }, h('table', { class: 'admin-table' },
      h('thead', {}, h('tr', {}, columns.map(([text, cls]) => h('th', { class: cls }, text)))), h('tbody', {}, rows)));
  }

  /** One bar per day; redrawn when the width changes so the labels stay readable on a phone. */
  function dayChart(title, days) {
    const total = days.reduce((sum, d) => sum + d.count, 0);
    const tip = h('div', { class: 'chart-tip hidden' });
    const plotBox = h('div', { class: 'chart-plot' });
    const draw = () => {
      const W = plotBox.clientWidth;
      if (!W) return;
      const H = 150, left = 30, bottom = 22, top = 10;
      const plot = H - bottom - top;
      const max = Math.max(4, ...days.map((d) => d.count));
      const step = (W - left) / days.length;
      const every = Math.ceil(days.length / Math.max(2, Math.floor((W - left) / 90)));
      const svg = h('svg', { width: W, height: H, role: 'img', 'aria-label': `${title}: ${t('perDayTotal', { n: num(total) })}` });
      for (const v of [max, Math.round(max / 2)]) {
        const y = top + plot * (1 - v / max);
        svg.append(h('line', { class: 'chart-grid', x1: left, x2: W, y1: y, y2: y }), h('text', { x: left - 7, y: y + 4, 'text-anchor': 'end' }, num(v)));
      }
      days.forEach((d, i) => {
        const x = left + i * step;
        const show = () => {
          tip.textContent = t('tip', { day: dayLabel(d.day), n: num(d.count) });
          tip.style.left = `${Math.min(W - 45, Math.max(45, x + step / 2))}px`;
          tip.classList.remove('hidden');
        };
        svg.append(h('rect', { class: 'chart-hit', x, y: top, width: step, height: plot, onmouseenter: show, onclick: show, onmouseleave: () => tip.classList.add('hidden') }));
        if (d.count > 0) {
          const bh = Math.max(3, plot * (d.count / max));
          const bw = Math.max(1, Math.min(24, step - Math.max(2, step * 0.3)));
          const bx = x + (step - bw) / 2;
          const by = top + plot - bh;
          const r = Math.min(4, bh, bw / 2);
          svg.append(h('path', { class: 'chart-bar', d: `M${bx} ${by + bh}V${by + r}Q${bx} ${by} ${bx + r} ${by}H${bx + bw - r}Q${bx + bw} ${by} ${bx + bw} ${by + r}V${by + bh}Z` }));
        }
        // Counted from the newest day, so today always has its label
        if ((days.length - 1 - i) % every === 0 && x + step / 2 > left + 14) {
          const last = i === days.length - 1;
          svg.append(h('text', { x: last ? W : x + step / 2, y: H - 5, 'text-anchor': last ? 'end' : 'middle' }, dayLabel(d.day)));
        }
      });
      svg.append(h('line', { class: 'chart-base', x1: left, x2: W, y1: top + plot, y2: top + plot }));
      plotBox.replaceChildren(svg, tip);
    };
    new ResizeObserver(draw).observe(plotBox);
    return h('section', { class: 'chart' },
      h('div', { class: 'chart-head' }, h('h2', {}, title), h('span', {}, t('perDayTotal', { n: num(total) }))), plotBox,
      h('details', {}, h('summary', {}, t('showTable')), h('div', { class: 'chart-table' }, h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {}, h('th', {}, t('day')), h('th', { class: 'num' }, t('count')))),
        h('tbody', {}, [...days].reverse().map((d) => h('tr', {}, h('td', {}, dayLabel(d.day)), h('td', { class: 'num' }, num(d.count)))))))));
  }

  const avatar = (u, big) => h('span', { class: `avatar${big ? ' big' : ''}`, 'aria-hidden': 'true' }, ([...(u.name || u.email || '?').trim()][0] || '?').toLocaleUpperCase(i18n.locale));
  const tag = (text, red) => h('span', { class: `cat-tag${red ? ' tag-red' : ''}` }, text);
  const userTags = (u) => [
    u.isMe && tag(t('you')), u.level === 2 && tag(t('headAdmin')), u.level === 1 && tag(t('adminTag')),
    tag(u.provider === 'google' ? t('viaGoogle') : t('viaEmail')), u.encrypted && tag(t('enc')), u.status === 'suspended' && tag(t('suspended'), true),
  ];
  const openUser = (u) => { window.location.hash = `users/${encodeURIComponent(u.id)}`; };

  function userTable(users) {
    const c = (u, key) => h('td', { class: 'num' }, num(u.content[key].count));
    return table([[t('account')], [''], [t('joined')], [t('lastActive')], [t('lastBackup')], [t('notes'), 'num'], [t('chats'), 'num'], [t('facts'), 'num'], [t('size'), 'num']],
      users.map((u) => h('tr', { class: 'clickable', onclick: () => openUser(u) },
        h('td', {}, h('div', { class: 'person' }, avatar(u), h('div', { class: 'person-text' },
          h('button', { class: 'row-link', type: 'button' }, u.name), h('div', { class: 'mail' }, u.email)))),
        h('td', {}, h('div', { class: 'tags' }, userTags(u))),
        h('td', { class: 'date' }, date(u.createdAt)), h('td', { class: 'date' }, date(u.lastActiveAt)), h('td', { class: 'date' }, date(u.lastBackupAt)),
        c(u, 'notes'), c(u, 'conversations'), c(u, 'facts'), h('td', { class: 'num' }, bytes(u.bytes)))));
  }

  const select = (label, value, options, onchange) => h('select', { 'aria-label': label, onchange: (e) => onchange(e.target.value) },
    options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));

  // -------------------------------------------------------------------------
  // Overview
  // -------------------------------------------------------------------------
  async function renderOverview() {
    const o = await api('admin/overview', { query: { days: state.days } });
    const u = o.users;
    const share = (u.total ? u.backingUp / u.total : 0).toLocaleString(i18n.locale, { style: 'percent' });
    return [
      h('div', { class: 'stat-grid wide' },
        stat(t('users'), num(u.total)),
        stat(t('newUsers'), num(u.newInPeriod), t('before', { n: num(u.newBefore), d: o.days })),
        stat(t('active1'), num(u.active1), t('activeSub', { a: num(u.active7), b: num(u.active30) })),
        stat(t('backingUp'), num(u.backingUp), t('ofUsers', { n: share })),
        stat(t('notes'), num(o.content.notes)), stat(t('chats'), num(o.content.conversations)), stat(t('facts'), num(o.content.facts)),
        stat(t('codeRecords'), num(o.content.codeDecisions + o.content.codeCheckpoints))),
      dayChart(t('signups'), o.signups),
      h('div', { class: 'cols' }, dayChart(t('logins'), o.logins), dayChart(t('backups'), o.backups)),
      h('section', {}, h('h2', {}, t('newest')), userTable(o.newest)),
      h('div', { class: 'cols' },
        details(t('accountsTitle'), [
          [t('google'), num(u.google)], [t('emailOnly'), num(u.total - u.google)], [t('encrypted'), num(u.encrypted)],
          [t('neverActive'), num(u.neverActive)], [t('suspendedCount'), num(u.suspended)],
        ]),
        details(t('securityTitle'), [
          [t('failed24'), num(o.security.failedLogins24h)], [t('locked'), num(o.security.lockedNow)], [t('openSessions'), num(o.security.openSessions)],
        ])),
    ];
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------
  async function renderData() {
    const d = await api('admin/data', { query: { days: state.days } });
    const s = d.system;
    return [
      h('p', { class: 'muted' }, t('dataSub')),
      h('div', { class: 'cols' }, storageMeters(d.content), sourceMeters(d.sources, (x) => t('sourceRow', { n: num(x.count), u: num(x.users) }))),
      dayChart(t('newChats'), d.newChats),
      h('div', { class: 'cols' }, dayChart(t('changedNotes'), d.changedNotes), dayChart(t('newFacts'), d.newFacts)),
      h('section', {}, h('h2', {}, t('largest')), userTable(d.largest)),
      details(t('system'), [
        [t('database'), bytes(s.databaseBytes)], [t('uploadLimit'), s.uploadLimit],
        [t('appVersion'), s.appVersion ? `v${s.appVersion} (${date(s.appBuiltAt)})` : t('none')],
        [t('googleLogin'), s.googleEnabled ? t('on') : t('off')], [t('php'), s.php], [t('db'), s.database],
      ]),
    ];
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------
  async function renderUsers() {
    const f = state.users;
    const box = h('div', {});
    let request = 0;
    const load = async () => {
      const mine = ++request;
      const res = await api('admin/users', { query: { q: f.q, sort: f.sort, filter: f.filter, page: f.page } });
      if (mine !== request) return;
      if (!res.users.length) { box.replaceChildren(h('div', { class: 'card note-box' }, t('noUsers'))); return; }
      const go = (delta) => () => { f.page += delta; refresh(); };
      box.replaceChildren(userTable(res.users),
        h('div', { class: 'pager' }, h('span', { class: 'muted-xs' }, t('page', { page: num(res.page), pages: num(res.pages), total: num(res.total) })),
          h('div', { class: 'row' },
            h('button', { class: 'btn btn-sm', type: 'button', disabled: res.page <= 1, onclick: go(-1) }, t('prev')),
            h('button', { class: 'btn btn-sm', type: 'button', disabled: res.page >= res.pages, onclick: go(1) }, t('next')))));
    };
    const refresh = () => load().catch((err) => toast(err.message));
    const change = (key) => (v) => { f[key] = v; f.page = 1; refresh(); };
    let typing;
    const search = h('input', { type: 'search', placeholder: t('searchPh'), 'aria-label': t('searchPh'), value: f.q, oninput: (e) => { clearTimeout(typing); const v = e.target.value; typing = setTimeout(() => change('q')(v), 250); } });
    await load();
    return [h('div', {},
      h('div', { class: 'admin-toolbar' }, search,
        select(t('filter'), f.filter, [['', t('filterAll')], ['google', t('filterGoogle')], ['email', t('filterEmail')], ['inactive', t('filterInactive')], ['suspended', t('filterSuspended')]], change('filter')),
        select(t('sort'), f.sort, [['newest', t('sortNewest')], ['active', t('sortActive')], ['size', t('sortSize')], ['email', t('sortEmail')]], change('sort'))),
      box)];
  }

  async function renderUser(id) {
    const d = await api('admin/user', { query: { id, days: state.days } });
    const u = d.user;
    const action = (name, key, text, danger) => h('button', { class: `btn btn-sm${danger ? ' btn-danger' : ''}`, type: 'button', onclick: () => ask(u, name, t(key), text, danger) }, t(key));
    return [
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { window.location.hash = 'users'; } }, t('back')),
      h('div', { class: 'user-head' }, avatar(u, true),
        h('div', { class: 'person-text' }, h('h1', {}, u.name), h('div', { class: 'mail' }, u.email), h('div', { class: 'tags' }, userTags(u))),
        u.canManage && h('div', { class: 'row' },
          u.status === 'suspended' ? action('activate', 'activate', t('activateAsk')) : action('suspend', 'suspend', t('suspendAsk'), true),
          action('sign-out', 'signOut', t('signOutAsk')),
          d.level === 2 && u.level === 1 && action('remove-admin', 'removeAdmin', t('removeAdminAsk'), true),
          d.level === 2 && u.level === 0 && u.provider === 'google' && action('make-admin', 'makeAdmin', t('makeAdminAsk')),
          action('delete', 'del', t('delAsk'), true))),
      h('div', { class: 'stat-grid' },
        CONTENT_KEYS.slice(0, 4).map((k) => stat(contentName(k), num(u.content[k].count))),
        stat(t('codeRecords'), num(u.content.codeDecisions.count + u.content.codeCheckpoints.count)), stat(t('size'), bytes(u.bytes))),
      h('div', { class: 'cols' },
        details(t('profile'), [
          [t('name'), u.name], [t('email'), u.provider === 'google' ? u.email : t('emailUnverified', { email: u.email })],
          [t('signInWith'), u.provider === 'google' ? t('viaGoogle') : t('viaEmail')],
          [t('status'), u.status === 'suspended' ? t('suspended') : t('statusActive')], [t('encryption'), u.encrypted ? t('on') : t('off')],
          [t('joined'), date(u.createdAt, true)], [t('lastActive'), date(u.lastActiveAt, true)], [t('lastBackup'), date(u.lastBackupAt, true)], [t('userId'), u.id],
        ]),
        h('div', { class: 'admin-page' }, storageMeters(u.content), sourceMeters(d.sources, (x) => num(x.count)))),
      h('div', { class: 'cols' }, dayChart(t('logins'), d.logins), dayChart(t('backups'), d.backups)),
      h('section', {}, h('h2', {}, t('sessions')), d.sessions.length
        ? table([[t('device')], [t('ip')], [t('started')], [t('lastSeen')]], d.sessions.map((s) => h('tr', {},
          h('td', { title: s.ua }, device(s.ua)), h('td', { class: 'date' }, s.ip), h('td', { class: 'date' }, date(s.createdAt, true)), h('td', { class: 'date' }, date(s.lastSeenAt, true)))))
        : h('p', { class: 'muted' }, t('noSessions'))),
      h('section', {}, h('h2', {}, t('recent')), d.events.length
        ? table([[t('time')], [t('event')], [t('detail')], [t('device')], [t('ip')]], d.events.map((e) => h('tr', {},
          h('td', { class: 'date' }, date(e.created_at, true)), h('td', {}, dict.ev[e.event_type] || e.event_type), h('td', {}, e.detail || ''),
          h('td', { title: e.ua_summary }, device(e.ua_summary)), h('td', { class: 'date' }, e.ip_masked))))
        : h('p', { class: 'muted' }, t('noEvents'))),
    ];
  }

  function ask(u, action, label, text, danger) {
    const input = action === 'delete' ? h('input', { type: 'text', autocomplete: 'off' }) : null;
    const error = h('div', { class: 'dialog-error hidden', role: 'alert' });
    const go = h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'submit' }, label);
    const sync = () => { go.disabled = Boolean(input) && input.value.trim().toLowerCase() !== u.email.toLowerCase(); };
    if (input) input.addEventListener('input', sync);
    sync();
    dialog.replaceChildren(h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        go.disabled = true;
        try {
          await api('admin/user-action', { method: 'POST', body: { id: u.id, action, confirm: input ? input.value.trim() : undefined } });
          dialog.close();
          toast(t('done'));
          if (action === 'delete') window.location.hash = 'users';
          else route();
        } catch (err) {
          error.textContent = err.message;
          error.classList.remove('hidden');
          sync();
        }
      },
    },
    h('h2', {}, label), h('div', { class: 'mail' }, u.email), h('p', {}, text),
    input && h('label', { class: 'field' }, t('delConfirm', { email: u.email }), input),
    error,
    h('div', { class: 'row' }, go, h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, t('cancel')))));
    dialog.showModal();
    if (input) input.focus();
  }

  // -------------------------------------------------------------------------
  // Activity
  // -------------------------------------------------------------------------
  async function renderActivity() {
    const rows = [];
    const box = h('div', {});
    const more = h('button', { class: 'btn btn-sm', type: 'button' }, t('more'));
    let before = '';
    const load = async () => {
      const res = await api('admin/audit', { query: { group: state.group, ...(before ? { before } : {}) } });
      for (const e of res.events) {
        before = e.id;
        rows.push(h('tr', {}, h('td', { class: 'date' }, date(e.created_at, true)), h('td', {}, dict.ev[e.event_type] || e.event_type),
          h('td', {}, h('div', { class: 'mail' }, e.email || '')), h('td', {}, e.detail || ''), h('td', { class: 'date' }, e.ip_masked)));
      }
      more.classList.toggle('hidden', !res.hasMore);
      box.replaceChildren(rows.length
        ? table([[t('time')], [t('event')], [t('account')], [t('detail')], [t('ip')]], rows)
        : h('div', { class: 'card note-box' }, t('noEvents')));
    };
    more.addEventListener('click', () => load().catch((err) => toast(err.message)));
    await load();
    const groups = [['', t('groupAll')], ['security', t('groupSecurity')], ['accounts', t('groupAccounts')], ['admin', t('groupAdmin')]];
    return [h('div', {},
      h('div', { class: 'admin-toolbar' }, h('div', { class: 'segmented', role: 'group', 'aria-label': t('filter') }, groups.map(([id, text]) =>
        h('button', { class: `seg-btn${id === state.group ? ' active' : ''}`, type: 'button', 'aria-pressed': String(id === state.group), onclick: () => { state.group = id; route(); } }, text)))),
      box, h('div', { class: 'pager' }, more))];
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------
  async function renderSettings() {
    const { settings, level } = await api('admin/settings');
    const locked = level < 2;
    const reg = h('input', { type: 'checkbox', checked: settings.registrationOpen, disabled: locked });
    const ann = h('textarea', { maxlength: 280, disabled: locked });
    ann.value = settings.announcement;
    const save = h('button', { class: 'btn btn-primary', type: 'submit', disabled: locked }, t('save'));
    return [
      h('form', {
        class: 'settings-form',
        onsubmit: async (e) => {
          e.preventDefault();
          save.disabled = true;
          try {
            await api('admin/settings', { method: 'POST', body: { registrationOpen: reg.checked, announcement: ann.value } });
            toast(t('saved'));
          } catch (err) {
            toast(err.message);
          }
          save.disabled = false;
        },
      },
      h('h2', {}, t('site')),
      h('label', { class: 'field check-row' }, reg, h('span', {}, t('registration'), h('div', { class: 'muted-xs' }, t('registrationHelp')))),
      h('label', { class: 'field' }, t('announcement'), h('div', { class: 'muted-xs' }, t('announcementHelp')), ann),
      save, locked && h('p', { class: 'muted' }, t('headOnly'))),
      h('section', { class: 'settings-form' }, h('h2', {}, t('mySession')), h('p', { class: 'muted' }, t('logoutAllHelp', { email: state.me.email })),
        h('div', { class: 'pager' }, h('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: () => signOut('auth/logout-all') }, t('logoutAll')))),
    ];
  }

  // -------------------------------------------------------------------------
  // Shell
  // -------------------------------------------------------------------------
  // [text, icon, page, has a period]
  const TABS = {
    overview: ['tabOverview', 'dashboard', renderOverview, true],
    users: ['tabUsers', 'users', renderUsers, false],
    data: ['tabData', 'layers', renderData, true],
    activity: ['tabActivity', 'shield', renderActivity, false],
    settings: ['tabSettings', 'sliders', renderSettings, false],
  };

  function drawNav(tab) {
    const item = (cls, size) => ([id, [key, ic]]) => h('button', {
      class: `${cls}${id === tab ? ' active' : ''}`, type: 'button', 'aria-current': id === tab ? 'page' : null,
      onclick: () => { drawer(false); if (window.location.hash.slice(1) === id) route(); else window.location.hash = id; },
    }, icon(ic, size), h('span', { class: cls === 'nav-item' ? 'nav-label' : null }, t(key)));
    byId('admin-nav').replaceChildren(...Object.entries(TABS).map(item('nav-item', 15)));
    byId('admin-nav-mobile').replaceChildren(...Object.entries(TABS).map(item('mobile-nav-btn', 17)));
  }

  function drawDays(visible) {
    const box = byId('days-control');
    box.classList.toggle('hidden', !visible);
    box.setAttribute('aria-label', t('period'));
    box.replaceChildren(...[7, 30, 90].map((n) => h('button', {
      class: `seg-btn${n === state.days ? ' active' : ''}`, type: 'button', 'aria-pressed': String(n === state.days), onclick: () => { state.days = n; route(); },
    }, t('daysBtn', { n }))));
  }

  function drawer(open) {
    byId('app-shell').classList.toggle('mobile-drawer-open', open);
    byId('mobile-backdrop').classList.toggle('hidden', !open);
  }

  let shown = null;
  /** Draws the page named in the address: #overview, #users, #users/<id>, ... */
  async function route() {
    const mine = ++renderId;
    const hash = window.location.hash.slice(1);
    const [name, id] = hash.split('/');
    const tab = Object.hasOwn(TABS, name) ? name : 'overview';
    const userId = tab === 'users' && id ? decodeURIComponent(id) : '';
    dialog.close();
    drawNav(tab);
    drawDays(TABS[tab][3] || Boolean(userId));
    byId('view-title').textContent = t(TABS[tab][0]);
    if (shown !== hash) main.replaceChildren(h('div', { class: 'note-box' }, t('loading')));
    try {
      const nodes = await (userId ? renderUser(userId) : TABS[tab][2]());
      if (mine !== renderId) return;
      const top = shown === hash ? main.scrollTop : 0;
      shown = hash;
      main.replaceChildren(h('div', { class: 'admin-page' }, nodes));
      main.scrollTop = top;
    } catch (err) {
      if (mine !== renderId) return;
      if (err.status === 401) { window.location.href = '/'; return; }
      shown = null;
      main.replaceChildren(h('div', { class: 'note-box' }, h('p', {}, t('failed', { msg: err.message })), h('button', { class: 'btn', type: 'button', onclick: route }, t('retry'))));
    }
  }

  async function signOut(apiRoute) {
    try {
      await api(apiRoute, { method: 'POST' });
      window.location.href = '/';
    } catch (err) {
      toast(err.message);
    }
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('ob_cloud_theme', theme); } catch { /* storage is off */ }
    byId('btn-theme').replaceChildren(icon(theme === 'dark' ? 'sun' : 'moon', 14));
  }

  function iconButton(id, name, key, onclick) {
    const btn = byId(id);
    if (name) btn.replaceChildren(icon(name, 14));
    btn.title = t(key);
    btn.setAttribute('aria-label', t(key));
    btn.addEventListener('click', onclick);
  }

  async function boot() {
    let theme = 'dark';
    try { theme = localStorage.getItem('ob_cloud_theme') || 'dark'; } catch { /* storage is off */ }
    applyTheme(theme);
    document.title = `OmniBase · ${t('title')}`;
    document.querySelectorAll('[data-text]').forEach((el) => { el.textContent = t(el.dataset.text); });
    byId('btn-lang').textContent = t('langToggle');
    iconButton('btn-lang', null, 'langTitle', () => i18n.toggle());
    iconButton('btn-theme', null, 'theme', () => applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));
    iconButton('btn-logout', 'lock', 'logout', () => signOut('auth/logout'));
    iconButton('btn-refresh', 'refresh', 'refresh', () => route());
    iconButton('btn-menu', 'panel-left', 'menu', () => {
      if (window.matchMedia('(max-width: 820px)').matches) drawer(true);
      else byId('app-shell').classList.toggle('left-collapsed');
    });
    byId('mobile-backdrop').addEventListener('click', () => drawer(false));

    const status = await api('auth/status');
    if (!status.authenticated) { window.location.href = '/'; return; }
    if (!status.user.isAdmin) {
      main.replaceChildren(h('div', { class: 'note-box' }, h('h1', {}, t('denied')), h('p', {}, t('deniedHelp')), h('a', { class: 'btn', href: '/app.html' }, t('vault'))));
      return;
    }
    state.csrf = status.csrfToken;
    state.me = status.user;
    byId('admin-email').textContent = status.user.email;
    byId('admin-email').title = status.user.email;
    const vault = byId('link-vault');
    vault.replaceChildren(icon('file-text'), h('span', { class: 'nav-label' }, t('vault')));
    vault.classList.toggle('hidden', status.user.adminOnly);
    window.addEventListener('hashchange', route);
    await route();
  }

  boot().catch((err) => main.replaceChildren(h('div', { class: 'note-box' }, t('failed', { msg: err.message }))));
})();
