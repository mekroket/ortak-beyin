'use strict';

/*
 * OmniBase web vault language support.
 * English is the default and lives in app.html itself; Turkish is applied from
 * the dictionaries below. The choice is shared with the landing page through
 * the same localStorage key.
 */
(() => {
  const STORAGE_KEY = 'omnibase-lang';
  const SUPPORTED = ['en', 'tr'];
  const DEFAULT_LANG = 'en';

  let lang = DEFAULT_LANG;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (SUPPORTED.includes(saved)) lang = saved;
  } catch {
    // storage unavailable: stay on the default language
  }

  // Turkish text for elements marked with data-i18n / data-i18n-attr in app.html.
  const STATIC_TR = {
    'nav.admin': 'Yönetici',
    'auth.desc': 'Kişisel bilgi tabanına erişmek için kasayı aç. Oturumlar sunucu tarafında doğrulanır ve CSRF/hız sınırlaması ile korunur.',
    'auth.password': 'Erişim Şifresi',
    'auth.passwordPh': 'Şifreni gir',
    'auth.totp': '2FA Doğrulama Kodu (6 hane)',
    'auth.submit': 'Kasayı Aç',
    'auth.footer': 'HTTPS · HttpOnly SameSite=Strict · Brute-Force Korumalı',
    'side.search': 'Hızlı Ara (Ctrl+K)',
    'side.newNote': 'Yeni Not (Ctrl+N)',
    'side.navAria': 'Ana Görünümler',
    'nav.notes': 'Notlar',
    'nav.chats': 'Sohbetler',
    'nav.memory': 'Hafıza',
    'nav.code': 'Kod Projeleri',
    'nav.security': 'Güvenlik',
    'side.projects': 'PROJELER',
    'side.files': 'KASA DOSYALARI',
    'side.cloudBackup': 'Bulut Yedek',
    'side.refresh': 'Yenile',
    'side.theme': 'Tema Değiştir',
    'side.logout': 'Oturumu Kapat',
    'top.sidebar': 'Kenar Çubuğu',
    'top.editorMode': 'Editör Modu',
    'top.read': 'Oku',
    'top.split': 'Böl',
    'top.write': 'Yaz',
    'top.save': 'Kaydet',
    'editor.titlePh': 'Not başlığı...',
    'editor.unsaved': 'Kaydedilmedi',
    'editor.bodyPh': 'Markdown notunu buraya yaz...',
    'chats.searchPh': 'Sohbetlerde ara...',
    'chats.all': 'Tümü',
    'chats.empty': 'İncelemek için soldan bir sohbet seç.',
    'chats.back': 'Geri',
    'memory.title': 'Öğrenilen Hafıza',
    'memory.sub': 'Yapay zeka oturumlarından ve mobilden eklenen kalıcı bilgilerin.',
    'memory.add': 'Bilgi Ekle',
    'cat.genel': 'Genel',
    'cat.karar': 'Karar',
    'cat.hedef': 'Hedef',
    'cat.tercih': 'Tercih',
    'cat.teknoloji': 'Teknoloji',
    'cat.kisit': 'Kısıt',
    'cat.kimlik': 'Kimlik',
    'memory.valuePh': 'Kalıcı bilgi veya kural yaz...',
    'memory.searchPh': 'Hafızada ara...',
    'code.title': 'Kod Projeleri Hafızası',
    'code.sub': 'Claude Code ve Antigravity oturumlarından senkronlanan mimari kararlar ve checkpointler.',
    'code.decisions': 'Mimari Kararlar &amp; Kısıtlar',
    'code.checkpoints': 'Son Checkpointler',
    'sec.title': 'Güvenlik &amp; Oturum Yönetimi',
    'sec.sub': 'Aktif cihaz oturumları, son giriş denemeleri ve siber güvenlik korumaları.',
    'sec.logoutAll': 'Tüm Cihazlardan Çıkış Yap',
    'sec.pairTitle': 'Masaüstü Uygulaması Eşleştirme (Kişisel Sync Token)',
    'sec.pairDesc': 'Bilgisayarındaki lokal OmniBase uygulamasında <strong>AI Bağlantısı &amp; Uygulama &rarr; Bulut Yedekleme</strong> alanına bu URL ve kişisel token\'ı yapıştır.',
    'sec.token': 'Kişisel Sync Token',
    'sec.loading': 'Yükleniyor...',
    'sec.copyToken': 'Token Kopyala',
    'sec.rotateToken': 'Tokeni Yenile',
    'sec.sessions': 'Aktif Oturumlar',
    'sec.audit': 'Güvenlik Denetim Kaydı (Audit Log)',
    'palette.ph': 'Not, sohbet veya hafıza ara... (Esc)',
    'mnav.aria': 'Mobil Gezinme',
    'mnav.chat': 'Sohbet',
    'mnav.code': 'Kod',
    'e2e.title': 'Şifreli Kasa',
    'e2e.desc': 'Yedeğin uçtan uca şifreli. Masaüstü uygulamasında belirlediğin şifreleme parolasını gir. Parola bu tarayıcıda kalır; sunucu onu hiç görmez.',
    'e2e.passphrase': 'Şifreleme Parolası',
    'e2e.submit': 'Kilidi Aç',
    'e2e.footer': 'AES-256-GCM · yalnızca bu tarayıcıda çözülür',
  };

  // Text built from script.
  const STRINGS = {
    en: {
      'view.editor': 'Notes',
      'view.chats': 'Chat Archive',
      'view.memory': 'Learned Memory',
      'view.code': 'Code Projects',
      'view.security': 'Security & Sessions',
      sessionExpired: 'Your session has expired. Please sign in again.',
      noteEmpty: 'This note is empty.',
      backupAt: 'Backup: {date}',
      cloudBackup: 'Cloud Backup',
      allProjects: 'All Projects',
      rootFolder: 'Root',
      newNotePath: 'New note (syncs to the cloud and your computer when saved)',
      noteSaved: 'Note saved',
      noChats: 'No matching chats.',
      chatFallback: 'Chat',
      noFacts: 'No memory entries yet.',
      noDecisions: 'No code decisions.',
      noCheckpoints: 'No checkpoints.',
      passwordStorage: 'Password Storage',
      hashRecommended: 'Hashing Recommended',
      sessionProtection: 'Session Protection',
      bruteActive: 'Active (5 Failures / 15 min Lockout)',
      active: 'Active',
      configurable: 'Configurable',
      thisDevice: 'This Device',
      otherDevice: 'Other Device',
      sessionMeta: 'IP: {ip} · Last activity: {date}',
      paletteNote: 'Note',
      paletteChat: 'Chat',
      backupRefreshed: 'Cloud backup refreshed',
      factAdded: 'Fact added to memory',
      confirmLogoutAll: 'End the active sessions on all devices?',
      tokenCopied: 'Personal Sync Token copied',
      confirmRotate: 'Revoke the current Sync Token and generate a new one?',
      tokenRotated: 'New Sync Token generated',
      confirmLangDirty: 'Your note has unsaved changes. Switch the language anyway?',
      langToggle: 'TR',
      langToggleTitle: 'Türkçe',
      e2eWrong: 'Wrong encryption passphrase',
      e2eUnlocking: 'Unlocking...',
      e2eUnsupported: 'This browser cannot open encrypted vaults. Use an up-to-date browser over HTTPS.',
      e2eDamaged: 'Some encrypted data could not be opened. Enter the passphrase again.',
    },
    tr: {
      'view.editor': 'Notlar',
      'view.chats': 'Sohbet Arşivi',
      'view.memory': 'Öğrenilen Hafıza',
      'view.code': 'Kod Projeleri',
      'view.security': 'Güvenlik & Oturumlar',
      sessionExpired: 'Oturum süresi doldu, tekrar giriş yapın',
      noteEmpty: 'Bu not boş.',
      backupAt: 'Yedek: {date}',
      cloudBackup: 'Bulut Yedek',
      allProjects: 'Tüm Projeler',
      rootFolder: 'Kök',
      newNotePath: 'Yeni not (kaydedince buluta ve lokale senkronlanır)',
      noteSaved: 'Not kaydedildi',
      noChats: 'Eşleşen sohbet yok.',
      chatFallback: 'Sohbet',
      noFacts: 'Henüz hafıza kaydı yok.',
      noDecisions: 'Kod kararı yok.',
      noCheckpoints: 'Checkpoint yok.',
      passwordStorage: 'Şifre Saklama',
      hashRecommended: 'Hash Önerilir',
      sessionProtection: 'Oturum Koruması',
      bruteActive: 'Aktif (5 Hata / 15 dk Kilit)',
      active: 'Aktif',
      configurable: 'Yapılandırılabilir',
      thisDevice: 'Bu Cihaz',
      otherDevice: 'Diğer Cihaz',
      sessionMeta: 'IP: {ip} · Son işlem: {date}',
      paletteNote: 'Not',
      paletteChat: 'Sohbet',
      backupRefreshed: 'Bulut yedeği yenilendi',
      factAdded: 'Bilgi hafızaya eklendi',
      confirmLogoutAll: 'Tüm cihazlardaki aktif oturumlar sonlandırılsın mı?',
      tokenCopied: 'Kişisel Sync Token kopyalandı',
      confirmRotate: 'Mevcut Sync Token iptal edilip yeni bir token üretilsin mi?',
      tokenRotated: 'Yeni Sync Token üretildi',
      confirmLangDirty: 'Notunda kaydedilmemiş değişiklikler var. Yine de dil değiştirilsin mi?',
      langToggle: 'EN',
      langToggleTitle: 'English',
      e2eWrong: 'Şifreleme parolası yanlış',
      e2eUnlocking: 'Kilit açılıyor...',
      e2eUnsupported: 'Bu tarayıcı şifreli kasaları açamıyor. HTTPS üzerinden güncel bir tarayıcı kullan.',
      e2eDamaged: 'Bazı şifreli veriler açılamadı. Parolayı yeniden gir.',
    },
  };

  function t(key, vars) {
    let s = STRINGS[lang][key];
    if (s == null) s = STRINGS.en[key];
    if (s == null) return key;
    if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
    return s;
  }

  function applyStatic() {
    document.documentElement.lang = lang;
    if (lang === 'en') return;
    document.querySelectorAll('[data-i18n]').forEach((node) => {
      const value = STATIC_TR[node.getAttribute('data-i18n')];
      if (value != null) node.innerHTML = value;
    });
    document.querySelectorAll('[data-i18n-attr]').forEach((node) => {
      node.getAttribute('data-i18n-attr').split(',').forEach((pair) => {
        const [attr, key] = pair.split(':').map((s) => s.trim());
        const value = STATIC_TR[key];
        if (value != null) node.setAttribute(attr, value);
      });
    });
  }

  function setLang(next) {
    const target = SUPPORTED.includes(next) ? next : DEFAULT_LANG;
    try {
      localStorage.setItem(STORAGE_KEY, target);
    } catch {
      // ignore: the reload below will fall back to the default
    }
    window.location.reload();
  }

  window.OBI18n = {
    get lang() { return lang; },
    get locale() { return lang === 'tr' ? 'tr-TR' : 'en-US'; },
    t,
    setLang,
    toggle() { setLang(lang === 'en' ? 'tr' : 'en'); },
  };

  applyStatic();
})();
