'use strict';

/*
 * OmniBase admin panel. The server decides who may use it (api.php, admin/*); this page only draws the answers.
 * All text goes through textContent: names, e-mails and log details are written by users.
 */
(() => {
  const i18n = window.OBI18n;
  const TEXT = {
    en: {
      title: 'Admin panel', back: 'Back to vault', langToggle: 'TR',
      tabOverview: 'Overview', tabUsers: 'Users', tabActivity: 'Activity', tabSettings: 'Settings',
      loading: 'Loading...', failed: 'Could not load: {msg}', retry: 'Try again',
      denied: 'This page is only for admins.',
      deniedHelp: 'Add your Google address to admin_emails in config.php on the server, then sign in with that Google account.',
      signIn: 'Sign in', overviewSub: 'Counts only. Notes, chats and memories are never shown here.',
      users: 'Users', usersSub: '{n} new in 7 days', active7: 'Active in 7 days', active30: '{n} in 30 days',
      notes: 'Notes', chats: 'Chats', facts: 'Memories', database: 'Database size',
      signups: 'New accounts, last 30 days', signupTip: '{day}: {n}', showTable: 'Show as table', day: 'Day', accounts: 'Accounts',
      accountsTitle: 'Accounts', google: 'Signs in with Google', encrypted: 'End-to-end encrypted', suspendedCount: 'Suspended', new30: 'New in 30 days',
      contentTitle: 'Content', projects: 'Projects', decisions: 'Code decisions', checkpoints: 'Code checkpoints',
      sources: 'Chats by source', noChats: 'No chats yet',
      securityTitle: 'Security and system', failed24: 'Failed sign-ins, 24 hours', locked: 'Locked addresses now', appVersion: 'Published app version', googleLogin: 'Google sign-in',
      on: 'On', off: 'Off', php: 'PHP', db: 'Database', none: 'None',
      searchPh: 'Search name or e-mail', sortNewest: 'Newest', sortActive: 'Last active', sortEmail: 'E-mail', filterAll: 'All accounts', filterSuspended: 'Suspended',
      account: 'Account', joined: 'Joined', lastActive: 'Last active', size: 'Size', manage: 'Manage', never: 'Never', noUsers: 'No accounts match.',
      you: 'You', headAdmin: 'Head admin', admin: 'Admin', suspended: 'Suspended', enc: 'Encrypted', viaGoogle: 'Google', viaEmail: 'E-mail',
      page: 'Page {page} of {pages}, {total} accounts', prev: 'Previous', next: 'Next', close: 'Close',
      suspend: 'Suspend', activate: 'Reactivate', signOut: 'Sign out everywhere', makeAdmin: 'Make admin', removeAdmin: 'Remove admin', del: 'Delete account',
      suspendAsk: 'The account cannot sign in or sync until you reactivate it. Its data stays.',
      signOutAsk: 'Ends every web session and unpairs every computer. The user has to pair the desktop app again.',
      makeAdminAsk: 'This person will see all accounts and can suspend or delete normal users.',
      removeAdminAsk: 'This person will no longer be able to open the admin panel.',
      delAsk: 'Permanently deletes the account and everything it stored in the cloud. This cannot be undone. Copies on the user\'s own computer stay.',
      delConfirm: 'Type {email} to confirm', confirm: 'Confirm', cancel: 'Cancel', done: 'Done',
      cannotManage: 'You cannot change this account.',
      groupAll: 'All', groupSecurity: 'Security', groupAccounts: 'Sign-ins', groupAdmin: 'Admin actions',
      time: 'Time', event: 'Event', detail: 'Detail', ip: 'IP', noEvents: 'Nothing recorded yet.', more: 'Load more',
      registration: 'Allow new accounts', registrationHelp: 'When off, nobody new can sign up by e-mail or Google. Existing accounts are not affected.',
      announcement: 'Announcement', announcementHelp: 'Shown at the top of the web vault to every signed-in user. Leave empty to show nothing.',
      save: 'Save settings', saved: 'Settings saved', headOnly: 'Only a head admin can change settings.',
      ev: { register: 'Account created', login_success: 'Signed in', google_login: 'Signed in with Google', google_linked: 'Google linked', login_failed: 'Failed sign-in', login_lockout: 'Address locked', logout: 'Signed out', logout_all: 'Signed out everywhere', token_rotated: 'Sync token renewed', desktop_paired: 'Desktop paired', e2e_enabled: 'Encryption on', e2e_disabled: 'Encryption off', admin_suspend: 'Account suspended', admin_activate: 'Account reactivated', admin_sign_out: 'Signed out by admin', admin_make_admin: 'Admin added', admin_remove_admin: 'Admin removed', admin_delete: 'Account deleted', admin_settings: 'Settings changed' },
    },
    tr: {
      title: 'Yönetici paneli', back: 'Kasaya dön', langToggle: 'EN',
      tabOverview: 'Genel bakış', tabUsers: 'Kullanıcılar', tabActivity: 'Etkinlik', tabSettings: 'Ayarlar',
      loading: 'Yükleniyor...', failed: 'Yüklenemedi: {msg}', retry: 'Tekrar dene',
      denied: 'Bu sayfa yalnızca yöneticiler içindir.',
      deniedHelp: 'Sunucudaki config.php dosyasında admin_emails bölümüne Google adresini ekle, sonra o Google hesabıyla giriş yap.',
      signIn: 'Giriş yap', overviewSub: 'Yalnızca sayılar. Notlar, sohbetler ve hafıza kayıtları burada hiç gösterilmez.',
      users: 'Kullanıcı', usersSub: 'Son 7 günde {n} yeni', active7: 'Son 7 günde aktif', active30: '30 günde {n}',
      notes: 'Not', chats: 'Sohbet', facts: 'Hafıza kaydı', database: 'Veritabanı boyutu',
      signups: 'Yeni hesaplar, son 30 gün', signupTip: '{day}: {n}', showTable: 'Tablo olarak göster', day: 'Gün', accounts: 'Hesap',
      accountsTitle: 'Hesaplar', google: 'Google ile giriş yapan', encrypted: 'Uçtan uca şifreli', suspendedCount: 'Askıya alınan', new30: 'Son 30 günde yeni',
      contentTitle: 'İçerik', projects: 'Proje', decisions: 'Kod kararı', checkpoints: 'Kod kontrol noktası',
      sources: 'Kaynağa göre sohbetler', noChats: 'Henüz sohbet yok',
      securityTitle: 'Güvenlik ve sistem', failed24: 'Hatalı giriş, son 24 saat', locked: 'Şu an kilitli adres', appVersion: 'Yayındaki uygulama sürümü', googleLogin: 'Google ile giriş',
      on: 'Açık', off: 'Kapalı', php: 'PHP', db: 'Veritabanı', none: 'Yok',
      searchPh: 'Ad veya e-posta ara', sortNewest: 'En yeni', sortActive: 'Son aktif', sortEmail: 'E-posta', filterAll: 'Tüm hesaplar', filterSuspended: 'Askıya alınanlar',
      account: 'Hesap', joined: 'Kayıt', lastActive: 'Son aktif', size: 'Boyut', manage: 'Yönet', never: 'Hiç', noUsers: 'Eşleşen hesap yok.',
      you: 'Sen', headAdmin: 'Baş yönetici', admin: 'Yönetici', suspended: 'Askıda', enc: 'Şifreli', viaGoogle: 'Google', viaEmail: 'E-posta',
      page: 'Sayfa {page} / {pages}, {total} hesap', prev: 'Önceki', next: 'Sonraki', close: 'Kapat',
      suspend: 'Askıya al', activate: 'Yeniden etkinleştir', signOut: 'Her yerden çıkış yaptır', makeAdmin: 'Yönetici yap', removeAdmin: 'Yöneticiliği kaldır', del: 'Hesabı sil',
      suspendAsk: 'Sen yeniden etkinleştirene kadar hesap giriş yapamaz ve eşitleme yapamaz. Verileri silinmez.',
      signOutAsk: 'Tüm web oturumlarını kapatır ve tüm bilgisayarların eşleştirmesini kaldırır. Kullanıcının masaüstü uygulamasını yeniden eşleştirmesi gerekir.',
      makeAdminAsk: 'Bu kişi tüm hesapları görebilir, normal kullanıcıları askıya alabilir ve silebilir.',
      removeAdminAsk: 'Bu kişi artık yönetici panelini açamaz.',
      delAsk: 'Hesabı ve buluttaki tüm verilerini kalıcı olarak siler. Geri alınamaz. Kullanıcının kendi bilgisayarındaki kopyalar kalır.',
      delConfirm: 'Onaylamak için {email} yaz', confirm: 'Onayla', cancel: 'Vazgeç', done: 'Tamamlandı',
      cannotManage: 'Bu hesabı değiştiremezsin.',
      groupAll: 'Tümü', groupSecurity: 'Güvenlik', groupAccounts: 'Girişler', groupAdmin: 'Yönetici işlemleri',
      time: 'Zaman', event: 'Olay', detail: 'Ayrıntı', ip: 'IP', noEvents: 'Henüz kayıt yok.', more: 'Daha fazla yükle',
      registration: 'Yeni kayıtlara izin ver', registrationHelp: 'Kapalıyken e-posta veya Google ile yeni hesap açılamaz. Mevcut hesaplar etkilenmez.',
      announcement: 'Duyuru', announcementHelp: 'Giriş yapmış tüm kullanıcılara web kasasının üstünde gösterilir. Boş bırakırsan duyuru görünmez.',
      save: 'Ayarları kaydet', saved: 'Ayarlar kaydedildi', headOnly: 'Ayarları yalnızca baş yönetici değiştirebilir.',
      ev: { register: 'Hesap açıldı', login_success: 'Giriş yapıldı', google_login: 'Google ile giriş', google_linked: 'Google bağlandı', login_failed: 'Hatalı giriş', login_lockout: 'Adres kilitlendi', logout: 'Çıkış yapıldı', logout_all: 'Her yerden çıkış', token_rotated: 'Sync token yenilendi', desktop_paired: 'Masaüstü eşleştirildi', e2e_enabled: 'Şifreleme açıldı', e2e_disabled: 'Şifreleme kapatıldı', admin_suspend: 'Hesap askıya alındı', admin_activate: 'Hesap etkinleştirildi', admin_sign_out: 'Yönetici çıkış yaptırdı', admin_make_admin: 'Yönetici eklendi', admin_remove_admin: 'Yöneticilik kaldırıldı', admin_delete: 'Hesap silindi', admin_settings: 'Ayarlar değişti' },
    },
  };
  const dict = TEXT[i18n.lang] || TEXT.en;
  const t = (key, vars = {}) => String(dict[key]).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

  const main = document.getElementById('admin-main');
  const dialog = document.getElementById('admin-dialog');
  const state = { csrf: null, tab: 'overview', users: { q: '', sort: 'newest', status: '', page: 1 }, group: '' };
  let renderId = 0; // a slow answer for a tab the admin has already left is dropped

  /** h('div', { class: 'x', onclick }, child, 'text') */
  function h(tag, props, ...children) {
    const svg = ['svg', 'rect', 'line', 'text', 'path'].includes(tag);
    const node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  }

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

  function toast(msg) {
    const el = document.getElementById('toast');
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
  // Overview
  // -------------------------------------------------------------------------
  const stat = (label, value, sub) => h('div', { class: 'card' },
    h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value), h('div', { class: 'stat-sub' }, sub || ''));
  const list = (title, rows) => h('div', {}, title && h('h2', {}, title),
    rows.map(([k, v]) => h('div', { class: 'kv' }, h('span', {}, k), h('span', {}, v))));

  function signupChart(days) {
    const W = 1100, H = 190, left = 34, bottom = 24, top = 26;
    const max = Math.max(4, ...days.map((d) => d.count));
    const step = (W - left) / days.length;
    const plot = H - bottom - top;
    const label = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(i18n.locale, { day: 'numeric', month: 'short' });
    const tip = h('div', { class: 'chart-tip hidden' });
    const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('signups') });
    for (const v of [max, Math.round(max / 2)]) {
      const y = top + plot * (1 - v / max);
      svg.append(h('line', { class: 'chart-grid', x1: left, x2: W, y1: y, y2: y }), h('text', { x: left - 8, y: y + 4, 'text-anchor': 'end' }, num(v)));
    }
    days.forEach((d, i) => {
      const x = left + i * step;
      const show = () => {
        tip.textContent = t('signupTip', { day: label(d.day), n: num(d.count) });
        tip.style.left = `${Math.min(94, Math.max(6, ((x + step / 2) / W) * 100))}%`;
        tip.classList.remove('hidden');
      };
      svg.append(h('rect', { class: 'chart-hit', x, y: top, width: step, height: plot, onmouseenter: show, onmouseleave: () => tip.classList.add('hidden') }));
      if (d.count > 0) {
        const bh = Math.max(3, plot * (d.count / max));
        const bw = Math.min(24, step - 10);
        const bx = x + (step - bw) / 2;
        const by = top + plot - bh;
        const r = Math.min(4, bh);
        svg.append(h('path', { class: 'chart-bar', 'pointer-events': 'none', d: `M${bx} ${by + bh}V${by + r}Q${bx} ${by} ${bx + r} ${by}H${bx + bw - r}Q${bx + bw} ${by} ${bx + bw} ${by + r}V${by + bh}Z` }));
      }
      if (i % 7 === 1) svg.append(h('text', { x: x + step / 2, y: H - 6, 'text-anchor': 'middle' }, label(d.day)));
    });
    svg.append(h('line', { class: 'chart-base', x1: left, x2: W, y1: top + plot, y2: top + plot }));
    const table = h('table', { class: 'admin-table' },
      h('thead', {}, h('tr', {}, h('th', {}, t('day')), h('th', { class: 'num' }, t('accounts')))),
      h('tbody', {}, days.map((d) => h('tr', {}, h('td', {}, label(d.day)), h('td', { class: 'num' }, num(d.count))))));
    return h('div', { class: 'chart' }, svg, tip, h('details', {}, h('summary', {}, t('showTable')), table));
  }

  async function renderOverview() {
    const o = await api('admin/overview');
    const sourceNames = { chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude' };
    const sys = o.system;
    return [
      h('h1', {}, t('title')),
      h('p', { class: 'muted' }, t('overviewSub')),
      h('div', { class: 'stat-grid' },
        stat(t('users'), num(o.users.total), t('usersSub', { n: num(o.users.new7) })),
        stat(t('active7'), num(o.users.active7), t('active30', { n: num(o.users.active30) })),
        stat(t('notes'), num(o.content.notes)),
        stat(t('chats'), num(o.content.conversations)),
        stat(t('facts'), num(o.content.facts)),
        stat(t('database'), bytes(sys.databaseBytes))),
      h('section', {}, h('h2', {}, t('signups')), signupChart(o.signups)),
      h('section', { class: 'admin-cols' },
        list(t('accountsTitle'), [
          [t('new30'), num(o.users.new30)], [t('google'), num(o.users.google)],
          [t('encrypted'), num(o.users.encrypted)], [t('suspendedCount'), num(o.users.suspended)],
        ]),
        list(t('contentTitle'), [
          [t('projects'), num(o.content.projects)], [t('decisions'), num(o.content.codeDecisions)], [t('checkpoints'), num(o.content.codeCheckpoints)],
        ]),
        list(t('sources'), o.sources.length ? o.sources.map((s) => [sourceNames[s.source] || s.source, num(s.count)]) : [[t('noChats'), '']]),
        list(t('securityTitle'), [
          [t('failed24'), num(o.security.failedLogins24h)], [t('locked'), num(o.security.lockedNow)],
          [t('googleLogin'), sys.googleEnabled ? t('on') : t('off')],
          [t('appVersion'), sys.appVersion ? `v${sys.appVersion} (${date(sys.appBuiltAt)})` : t('none')],
          [t('php'), sys.php], [t('db'), sys.database],
        ])),
    ];
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------
  const levelTag = (u) => (u.level === 2 ? t('headAdmin') : u.level === 1 ? t('admin') : null);

  function openUser(u) {
    const view = (...nodes) => dialog.replaceChildren(...nodes);
    const closeBtn = () => h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, t('close'));

    const ask = (action, label, text, danger) => {
      const input = action === 'delete' ? h('input', { type: 'text', autocomplete: 'off', 'aria-label': t('delConfirm', { email: u.email }) }) : null;
      const error = h('div', { class: 'dialog-error hidden', role: 'alert' });
      const go = h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'submit' }, label);
      const sync = () => { go.disabled = Boolean(input) && input.value.trim().toLowerCase() !== u.email.toLowerCase(); };
      if (input) input.addEventListener('input', sync);
      sync();
      view(h('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          go.disabled = true;
          try {
            await api('admin/user-action', { method: 'POST', body: { id: u.id, action, confirm: input ? input.value.trim() : undefined } });
            dialog.close();
            toast(t('done'));
            show('users');
          } catch (err) {
            error.textContent = err.message;
            error.classList.remove('hidden');
            sync();
          }
        },
      },
      h('h2', {}, label), h('div', { class: 'user-mail' }, u.email), h('p', {}, text),
      input && h('label', { class: 'field' }, t('delConfirm', { email: u.email }), input),
      error,
      h('div', { class: 'dialog-actions' }, go, h('button', { class: 'btn', type: 'button', onclick: details }, t('cancel')))));
      if (input) input.focus();
    };

    function details() {
      const btn = (action, key, text, danger) => h('button', { class: `btn ${danger ? 'btn-danger' : ''}`, type: 'button', onclick: () => ask(action, t(key), text, danger) }, t(key));
      const head = state.level === 2;
      view(
        h('h2', {}, u.name), h('div', { class: 'user-mail' }, u.email),
        list('', [
          [t('joined'), date(u.createdAt, true)], [t('lastActive'), date(u.lastActiveAt, true)],
          [t('notes'), num(u.notes)], [t('chats'), num(u.conversations)], [t('facts'), num(u.facts)], [t('size'), bytes(u.bytes)],
        ]),
        u.canManage
          ? h('div', { class: 'dialog-actions' },
            u.status === 'suspended' ? btn('activate', 'activate', '', false) : btn('suspend', 'suspend', t('suspendAsk'), true),
            btn('sign-out', 'signOut', t('signOutAsk'), false),
            head && u.level === 1 && btn('remove-admin', 'removeAdmin', t('removeAdminAsk'), true),
            head && u.level === 0 && u.provider === 'google' && btn('make-admin', 'makeAdmin', t('makeAdminAsk'), false),
            btn('delete', 'del', t('delAsk'), true), closeBtn())
          : h('div', {}, h('p', { class: 'muted' }, t('cannotManage')), h('div', { class: 'dialog-actions' }, closeBtn())),
      );
    }
    details();
    dialog.showModal();
  }

  function select(label, value, options, onchange) {
    return h('select', { 'aria-label': label, onchange: (e) => onchange(e.target.value) },
      options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));
  }

  async function renderUsers() {
    const f = state.users;
    const box = h('div', {});
    let request = 0;
    const load = async () => {
      const mine = ++request;
      const res = await api('admin/users', { query: { q: f.q, sort: f.sort, status: f.status, page: f.page } });
      if (mine !== request) return;
      state.level = res.level;
      if (!res.users.length) return box.replaceChildren(h('div', { class: 'card admin-note' }, t('noUsers')));
      const rows = res.users.map((u) => h('tr', {},
        h('td', {}, h('div', { class: 'user-name' }, u.name), h('div', { class: 'user-mail' }, u.email),
          [u.isMe && t('you'), levelTag(u), u.provider === 'google' ? t('viaGoogle') : t('viaEmail'), u.encrypted && t('enc')]
            .filter(Boolean).map((x) => h('span', { class: 'tag' }, x)),
          u.status === 'suspended' && h('span', { class: 'tag warn' }, t('suspended'))),
        h('td', { class: 'date' }, date(u.createdAt)), h('td', { class: 'date' }, date(u.lastActiveAt)),
        h('td', { class: 'num' }, num(u.notes)), h('td', { class: 'num' }, num(u.conversations)), h('td', { class: 'num' }, num(u.facts)), h('td', { class: 'num' }, bytes(u.bytes)),
        h('td', { class: 'num' }, h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': `${t('manage')}: ${u.email}`, onclick: () => openUser(u) }, t('manage')))));
      const go = (delta) => () => { f.page += delta; refresh(); };
      return box.replaceChildren(
        h('div', { class: 'table-wrap' }, h('table', { class: 'admin-table' },
          h('thead', {}, h('tr', {}, h('th', {}, t('account')), h('th', {}, t('joined')), h('th', {}, t('lastActive')),
            [t('notes'), t('chats'), t('facts'), t('size')].map((x) => h('th', { class: 'num' }, x)), h('th', {}))),
          h('tbody', {}, rows))),
        h('div', { class: 'pager' }, h('span', { class: 'muted-xs' }, t('page', { page: num(res.page), pages: num(res.pages), total: num(res.total) })),
          h('div', { class: 'action-row' },
            h('button', { class: 'btn btn-sm', type: 'button', disabled: res.page <= 1, onclick: go(-1) }, t('prev')),
            h('button', { class: 'btn btn-sm', type: 'button', disabled: res.page >= res.pages, onclick: go(1) }, t('next')))));
    };
    const refresh = () => load().catch((err) => toast(err.message));
    const change = (key) => (v) => { f[key] = v; f.page = 1; refresh(); };
    let typing;
    const search = h('input', { type: 'search', placeholder: t('searchPh'), 'aria-label': t('searchPh'), value: f.q, oninput: (e) => { clearTimeout(typing); const v = e.target.value; typing = setTimeout(() => change('q')(v), 250); } });
    await load();
    return [
      h('h1', {}, t('tabUsers')),
      h('div', { class: 'admin-toolbar' }, search,
        select(t('tabUsers'), f.status, [['', t('filterAll')], ['suspended', t('filterSuspended')]], change('status')),
        select(t('sortNewest'), f.sort, [['newest', t('sortNewest')], ['active', t('sortActive')], ['email', t('sortEmail')]], change('sort'))),
      box,
    ];
  }

  // -------------------------------------------------------------------------
  // Activity
  // -------------------------------------------------------------------------
  async function renderActivity() {
    const tbody = h('tbody', {});
    const more = h('button', { class: 'btn btn-sm', type: 'button' }, t('more'));
    let before = '';
    const load = async () => {
      const res = await api('admin/audit', { query: { group: state.group, ...(before ? { before } : {}) } });
      for (const e of res.events) {
        before = e.id;
        tbody.append(h('tr', {}, h('td', { class: 'date' }, date(e.created_at, true)), h('td', {}, dict.ev[e.event_type] || e.event_type),
          h('td', {}, h('div', { class: 'user-mail' }, e.email || '')), h('td', {}, e.detail || ''), h('td', { class: 'date' }, e.ip_masked)));
      }
      more.classList.toggle('hidden', !res.hasMore);
    };
    more.addEventListener('click', () => load().catch((err) => toast(err.message)));
    await load();
    return [
      h('h1', {}, t('tabActivity')),
      h('div', { class: 'admin-toolbar' }, select(t('tabActivity'), state.group,
        [['', t('groupAll')], ['security', t('groupSecurity')], ['accounts', t('groupAccounts')], ['admin', t('groupAdmin')]], (v) => { state.group = v; show('activity'); })),
      tbody.children.length
        ? h('div', { class: 'table-wrap' }, h('table', { class: 'admin-table' },
          h('thead', {}, h('tr', {}, [t('time'), t('event'), t('account'), t('detail'), t('ip')].map((x) => h('th', {}, x)))), tbody))
        : h('div', { class: 'card admin-note' }, t('noEvents')),
      h('div', { class: 'action-row' }, more),
    ];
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
      h('h1', {}, t('tabSettings')),
      h('form', {
        class: 'admin-settings',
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
      h('label', { class: 'field check-row' }, reg, h('span', {}, t('registration'), h('div', { class: 'muted-xs' }, t('registrationHelp')))),
      h('label', { class: 'field' }, t('announcement'), h('div', { class: 'muted-xs' }, t('announcementHelp')), ann),
      h('div', { class: 'action-row' }, save),
      locked && h('p', { class: 'muted' }, t('headOnly'))),
    ];
  }

  // -------------------------------------------------------------------------
  // Shell
  // -------------------------------------------------------------------------
  const TABS = { overview: ['tabOverview', renderOverview], users: ['tabUsers', renderUsers], activity: ['tabActivity', renderActivity], settings: ['tabSettings', renderSettings] };

  function drawTabs() {
    document.getElementById('admin-tabs').replaceChildren(...Object.entries(TABS).map(([id, [key]]) =>
      h('button', { class: 'admin-tab', type: 'button', 'aria-current': id === state.tab ? 'page' : null, onclick: () => { window.location.hash = id; } }, t(key))));
  }

  async function show(tab) {
    const mine = ++renderId;
    if (tab !== state.tab || !main.children.length) main.replaceChildren(h('div', { class: 'admin-note' }, t('loading')));
    state.tab = tab;
    drawTabs();
    try {
      const nodes = await TABS[tab][1]();
      if (mine === renderId) main.replaceChildren(...nodes);
    } catch (err) {
      if (mine !== renderId) return;
      if (err.status === 401) window.location.href = '/';
      else main.replaceChildren(h('div', { class: 'admin-note' }, h('p', {}, t('failed', { msg: err.message })), h('button', { class: 'btn', type: 'button', onclick: () => show(tab) }, t('retry'))));
    }
  }

  const tabFromHash = () => (TABS[window.location.hash.slice(1)] ? window.location.hash.slice(1) : 'overview');

  async function boot() {
    let theme = 'dark';
    try { theme = localStorage.getItem('ob_cloud_theme') || 'dark'; } catch { /* storage is off */ }
    document.documentElement.setAttribute('data-theme', theme);
    document.title = `OmniBase · ${t('title')}`;
    document.getElementById('link-back').textContent = t('back');
    const lang = document.getElementById('btn-lang');
    lang.textContent = t('langToggle');
    lang.addEventListener('click', () => i18n.toggle());

    const status = await api('auth/status');
    if (!status.authenticated || !status.user.isAdmin) {
      main.replaceChildren(h('div', { class: 'admin-note' }, h('h1', {}, t('denied')), h('p', {}, t('deniedHelp')),
        !status.authenticated && h('a', { class: 'btn btn-primary', href: '/' }, t('signIn'))));
      return;
    }
    state.csrf = status.csrfToken;
    window.addEventListener('hashchange', () => { dialog.close(); show(tabFromHash()); });
    await show(tabFromHash());
  }

  boot().catch((err) => main.replaceChildren(h('div', { class: 'admin-note' }, t('failed', { msg: err.message }))));
})();
