'use strict';

(() => {
  let mode = 'login';
  let isAuthenticated = false;
  let activeOs = 'windows';
  let detectedOs = 'other';
  let downloadManifest = null;

  const el = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // Language (default: English; the visitor's choice is remembered)
  // ---------------------------------------------------------------------------
  const LANG_STORAGE_KEY = 'omnibase-lang';
  const SUPPORTED_LANGS = ['en', 'tr'];
  const DEFAULT_LANG = 'en';

  function readSavedLang() {
    try {
      const saved = localStorage.getItem(LANG_STORAGE_KEY);
      return SUPPORTED_LANGS.includes(saved) ? saved : DEFAULT_LANG;
    } catch {
      return DEFAULT_LANG;
    }
  }

  let lang = readSavedLang();

  // Static page text. English comes from index.html itself; Turkish lives here.
  const STATIC_TR = {
    'meta.title': 'OmniBase — Tüm Yapay Zekaların İçin Tek Kalıcı Beyin',
    'meta.desc': 'ChatGPT, Gemini, Claude, Claude Code ve Antigravity için yerel öncelikli, Obsidian uyumlu ve bulut senkronlu kişisel hafıza sistemi.',
    'nav.aria': 'Ana Menü',
    'nav.why': 'Neden OmniBase',
    'nav.features': 'Özellikler',
    'nav.guide': 'Rehber',
    'nav.download': 'İndir',
    'nav.security': 'Güvenlik',
    'nav.about': 'Hakkımızda',
    'nav.login': 'Giriş Yap',
    'hero.pill': 'Yapay zekalar için yerel &amp; bulut ortak hafıza',
    'hero.title': 'Tüm Yapay Zekaların İçin<br />Tek Bir Kalıcı Beyin',
    'hero.sub': 'ChatGPT, Gemini, Claude ve kod editörlerinin öğrendiği her şeyi kendi bilgisayarında birleştir — şifreli yedeğinle telefonundan her yerden eriş.',
    'hero.badgeTitle': 'Yerel Öncelikli',
    'hero.badgeSub': 'Obsidian .md · AES-256',
    'hero.brandLabel': 'Her Çalışma Alanında<br />Ortak Yapay Zeka Hafızası',
    'hero.logosAria': 'Desteklenen Platformlar',
    'mock.search': 'Ara...',
    'mock.overview': 'ÇALIŞMA ALANI',
    'mock.chat': 'Özel Sohbet',
    'mock.flow': 'Hafıza Akışı',
    'mock.notes': 'Notlar (.md)',
    'mock.code': 'Kod Projeleri',
    'mock.data': 'Veri Merkezi',
    'mock.projects': 'PROJELER',
    'mock.crumb': 'Ortak Hafıza Akışı',
    'mock.synced': 'Az önce eşitlendi',
    'mock.vault': 'Kasa',
    'mock.syncBtn': 'Eşitle',
    'mock.canvasTitle': 'Çapraz AI Hafıza Hattı',
    'mock.n1t': 'AI Yakalama',
    'mock.n1d': 'ChatGPT · Claude · Gemini',
    'mock.n2t': 'Yerel Kasa &amp; İndeks',
    'mock.n2d': 'Obsidian .md · SQLite FTS5',
    'mock.goodPill': 'otomatik eşitlendi!',
    'mock.n3t': 'Kod Belleği (MCP)',
    'mock.n3d': 'Claude Code &amp; Antigravity dilimleri',
    'mock.n4t': 'Özel Sohbet &amp; PWA',
    'mock.n4d': 'Kendi API Anahtarın · Mobil yedek',
    'mock.insTitle': 'Yerel Kasa',
    'mock.insPath': 'Kasa Konumu',
    'mock.insEnc': 'Şifreleme',
    'mock.insSync': 'Aktif Köprüler',
    'why.pill': 'Neden OmniBase',
    'why.title': 'Yapay Zeka Kullanımın Büyüdükçe,<br />Hafızayı Bir Arada Tutmak<br />Zorlaşır',
    'why.cardTitle': 'Ortak Hafıza Akışı',
    'why.callout': 'hafıza eşitlendi!',
    'why.cardHeading': 'Neden OmniBase?',
    'why.cardDesc': 'Farklı yapay zeka modelleri arasında geçtikçe değerli bilgiler sekmelerde dağılır. <strong>OmniBase</strong>, basit yer imlerinden fazlasını isteyenler için tüm araçlarını ortak ve yerel öncelikli tek bir kasada birleştirir.',
    'why.cta': 'İnteraktif Rehberi Keşfet',
    'feat.title': 'Hız ve Gizlilik İçin<br />Tasarlanan Zeka.',
    'feat.sub': 'Otomasyonun ötesine geçen çapraz AI hafızası, token dostu kod belleği ve her cihazdan anında erişim — tek bir sade kasada.',
    'kpi.notes': 'Kayıtlı Not',
    'kpi.facts': 'Öğrenilen Bilgi',
    'kpi.sources': '3 AI Kaynağı',
    'kpi.context': 'Bulut Şifreleme',
    'kpi.lowToken': 'Uçtan Uca',
    'kpi.sync': 'Senkron Hızı',
    'card1.title': 'Çapraz AI Ortak Hafızası',
    'card1.desc': 'ChatGPT, Gemini ve Claude sohbetlerinde öğrendiklerin tek merkezde toplanır; her yeni sohbette kendini tekrar etmezsin.',
    'chip.code': 'Kod Belleği',
    'chip.tokens': 'Gerçek Ölçüm',
    'card2.title': 'Token Dostu Kod Projeleri',
    'card2.desc': 'Claude Code ve Antigravity için 3 katmanlı yerel kod haritası, mimari kararlar ve otomatik bağlam daralması checkpointleri.',
    'feed1.title': 'Mimari Karar Kaydedildi',
    'feed1.sub': 'Claude Code · HttpOnly cookie oturumu',
    'feed2.title': 'Mobil Not Senkronlandı',
    'feed2.sub': 'omnibase.com.tr &rarr; Yerel Obsidian Vault',
    'feed3.title': 'ChatGPT Sohbeti İndekslendi',
    'feed3.sub': 'Proje otomatik eşleştirildi',
    'card3.title': 'Obsidian Uyumlu Canlı Kasa',
    'card3.desc': 'Tüm notların standart Markdown, wikilink ve etiketlerle kendi diskinde tutulur; dilediğin an Obsidian ile de açabilirsin.',
    'card6.title': 'Kendi Anahtarınla Özel Sohbet',
    'card6.desc': 'Kayıtlı sohbet geçmişinle dilediğin yapay zeka sağlayıcısı üzerinden konuş; API anahtarın cihazında kalır.',
    'art2.pill': 'Günlük Radar · Web Clipper · Güncelleyici',
    'card7.title': 'Günlük Özet &amp; Web Clipper',
    'card7.desc': 'Notlardaki açık görevleri tek ekranda gör, web sayfalarını Markdown kaydet, tek tıkla güncel kal.',
    'art3.pill': 'AES-256 · PDF/Word · Ollama · Excel/SQL',
    'card8.title': 'Şifreli Kasa &amp; Veri Merkezi',
    'card8.desc': 'Buluta yüklemeden şifrele, PDF/Word aktar, lokalde anlamca ara, Excel veya SQL dışa aktar.',
    'sync.local': 'Bilgisayarın (Lokal)',
    'sync.localSub': 'SQLite + Vault + MCP + Eklenti',
    'sync.cloudSub': 'Kişisel İzole Bulut Kasan',
    'sync.mobile': '&harr; Mobil PWA &harr;',
    'sync.phone': 'Telefon &amp; Web',
    'sync.phoneSub': 'iOS / Android Ana Ekran',
    'card4.title': 'Yerelde Hızlı, Bulutta Her Yerden Erişilebilir',
    'card4.desc': 'Bilgisayarında sıfır gecikmeyle ve internetsiz çalış; değişikliklerin şifreli kanaldan kendi hesabına yedeklensin, telefondan eklediklerin bilgisayarına geri çekilsin.',
    'sec.active': 'Aktif',
    'sec.e2e': 'Uçtan Uca Şifreleme',
    'sec.isolation': 'Kullanıcı İzolasyonu',
    'sec.private': '%100 Özel Kasa',
    'sec.session': 'Oturum &amp; Brute-Force',
    'sec.sessionVal': 'HttpOnly · CSRF · Kilit',
    'card5.title': 'Kurumsal Siber Güvenlik &amp; Özel Hesap İzolasyonu',
    'card5.desc': 'Her kullanıcının verisi kendi hesabına izole edilir. Google ile tek tıkla giriş, Bcrypt şifreleme, aktif cihaz yönetimi ve kişisel Sync Token yenileme dahildir.',
    'dl.eyebrow': 'MASAÜSTÜ UYGULAMASI',
    'dl.title': 'Bilgisayarına İndir,<br />Kendi Hesabınla Eşleştir.',
    'dl.sub': 'Lokal OmniBase bilgisayarında ücretsiz ve sıfır bağımlılıkla çalışır. Hesabına bağlandığında tüm notların ve yapay zeka hafızan bulut kasanla senkronlanır.',
    'dl.osAria': 'İşletim Sistemi Seçimi',
    'dl.start': 'Hesap Aç ve Token Al',
    'dl.mobileNote': 'Telefondan bağlanıyorsun — tarayıcıdan Web &amp; Mobil PWA kullanabilir veya bilgisayarın için yukarıdan Windows / macOS paketini indirebilirsin.',
    'footer.tagline': 'Tüm yapay zeka sohbetlerini, notlarını ve kod belleğini tek bir güvenli kasada birleştirir.',
    'footer.linksAria': 'Bağlantılar',
    'footer.webVault': 'Web Kasası',
    'footer.privacyTitle': 'Gizlilik ve Güvenlik',
    'footer.privacyAria': 'Gizlilik',
    'footer.product': 'Ürün',
    'footer.crossAi': 'Çapraz AI Hafızası',
    'footer.privateChat': 'Özel AI Sohbet',
    'footer.codeMem': 'Kod Projeleri Belleği',
    'footer.desktop': 'Masaüstü Uygulaması',
    'footer.pwa': 'Web &amp; Mobil PWA',
    'footer.isolated': 'İzole Kişisel Kasa',
    'footer.privacy': 'Gizlilik Politikası',
    'footer.terms': 'Kullanım Koşulları',
    'footer.resources': 'Kaynaklar',
    'footer.guide': 'İnteraktif Rehber',
    'footer.about': 'Hakkımızda',
    'footer.github': 'GitHub Deposu',
    'footer.setup': 'Kurulum Rehberi',
    'footer.contact': 'İletişim &amp; Destek',
    'footer.brandLine': 'omnibase.com.tr · Yerel &amp; Bulut İkinci Beyin',
    'footer.copy': 'OmniBase &copy; 2026. Tüm Hakları Saklıdır.',
    'modal.close': 'Kapat',
    'modal.login': 'Giriş Yap',
    'modal.register': 'Kayıt Ol',
    'modal.google': 'Google ile Devam Et',
    'modal.or': 'veya e-posta ile',
    'modal.name': 'Ad Soyad',
    'modal.namePh': 'Adın Soyadın',
    'modal.email': 'E-posta',
    'modal.emailPh': 'ornek@eposta.com',
    'modal.password': 'Şifre',
    'modal.passwordPh': 'En az 8 karakter',
  };

  // Text set from script (auth state, detected OS, download steps).
  const STRINGS = {
    en: {
      navStart: 'Get Started',
      navVault: 'Go to My Vault',
      heroStart: 'Start for Free',
      heroOpenVault: 'Open My Vault',
      submitLogin: 'Sign In',
      submitRegister: 'Create Free Account',
      authFailed: 'Something went wrong',
      langToggle: 'TR',
      langToggleTitle: 'Türkçe',
      langToggleLang: 'tr',
      os: {
        windows: {
          heroLabel: 'Download for Windows',
          buttonLabel: 'Download for Windows',
          altLabel: 'Download for macOS',
          detectedBadge: 'Windows detected',
          step1Title: 'Install with One Command (Recommended)',
          step1Html: 'Open <strong>PowerShell</strong> (Start &rarr; type <code>powershell</code>) and run: <span class="cmd-box"><code>irm https://omnibase.com.tr/install-win.ps1 | iex</code><button type="button" class="cmd-copy" data-copy="irm https://omnibase.com.tr/install-win.ps1 | iex">Copy</button></span> Installs without admin rights, browser warnings, or SmartScreen blocks, adds a desktop shortcut, and opens OmniBase. (Prefer the standalone installer? Use the download button on the left.)',
          step2Title: 'Sign In to Your Account',
          step2Html: 'Create your personal vault at <code>omnibase.com.tr</code> with Google or email.',
          step3Title: 'Pair with Google & Add Your AI Key',
          step3Html: 'In the app, open <strong>Settings &rarr; Account &amp; Cloud</strong> to connect Google, and optionally add your own API key under <strong>Settings &rarr; AI &amp; Developer</strong>.',
        },
        mac: {
          heroLabel: 'Download for macOS',
          buttonLabel: 'Download for macOS',
          altLabel: 'Download for Windows',
          detectedBadge: 'macOS detected',
          step1Title: 'Install with One Command',
          step1Html: 'Open <strong>Terminal</strong> and run: <span class="cmd-box"><code>curl -fsSL https://omnibase.com.tr/install-mac.sh | bash</code><button type="button" class="cmd-copy" data-copy="curl -fsSL https://omnibase.com.tr/install-mac.sh | bash">Copy</button></span> It installs OmniBase into <strong>Applications</strong> and opens it, with no security prompt. The first launch downloads Node.js (about 50 MB). Prefer the zip? Use the macOS link below; if macOS blocks it, go to <strong>System Settings &rarr; Privacy &amp; Security</strong> and click <strong>Open Anyway</strong>.',
          step2Title: 'Sign In to Your Account',
          step2Html: 'Create your personal vault at <code>omnibase.com.tr</code> with Google or email.',
          step3Title: 'Pair with Google & Add Your AI Key',
          step3Html: 'In the app, open <strong>Settings &rarr; Account &amp; Cloud</strong> to connect Google, and optionally add your own API key under <strong>Settings &rarr; AI &amp; Developer</strong>.',
        },
      },
    },
    tr: {
      navStart: 'Başla',
      navVault: 'Kasama Git',
      heroStart: 'Ücretsiz Başla',
      heroOpenVault: 'Kasamı Aç',
      submitLogin: 'Giriş Yap',
      submitRegister: 'Ücretsiz Hesap Oluştur',
      authFailed: 'İşlem başarısız',
      langToggle: 'EN',
      langToggleTitle: 'English',
      langToggleLang: 'en',
      os: {
        windows: {
          heroLabel: 'Windows için İndir',
          buttonLabel: 'Windows için İndir',
          altLabel: 'macOS için İndir',
          detectedBadge: 'Windows algılandı',
          step1Title: 'Tek Komutla Kur (Önerilen — Uyarısız)',
          step1Html: '<strong>PowerShell</strong>’i aç (Başlat &rarr; <code>powershell</code>) ve şunu çalıştır: <span class="cmd-box"><code>irm https://omnibase.com.tr/install-win.ps1 | iex</code><button type="button" class="cmd-copy" data-copy="irm https://omnibase.com.tr/install-win.ps1 | iex">Kopyala</button></span> Tarayıcı veya Windows güvenlik uyarısı çıkmadan, yönetici izni gerekmeden kurar, masaüstüne kısayol ekler ve OmniBase’i açar.',
          step2Title: 'Hesabına Giriş Yap',
          step2Html: '<code>omnibase.com.tr</code> üzerinden Google veya e-posta ile kişisel kasanı oluştur.',
          step3Title: 'Google ile Eşleştir & AI Anahtarını Ekle',
          step3Html: 'Uygulamada <strong>Ayarlar &rarr; Hesap &amp; Bulut</strong> sekmesinden Google hesabını bağla; istersen <strong>Ayarlar &rarr; AI &amp; Geliştirici</strong> altından kendi API anahtarını ekle.',
        },
        mac: {
          heroLabel: 'macOS için İndir',
          buttonLabel: 'macOS için İndir',
          altLabel: 'Windows için İndir',
          detectedBadge: 'macOS algılandı',
          step1Title: 'Tek Komutla Kur',
          step1Html: '<strong>Terminal</strong>’i aç ve şunu çalıştır: <span class="cmd-box"><code>curl -fsSL https://omnibase.com.tr/install-mac.sh | bash</code><button type="button" class="cmd-copy" data-copy="curl -fsSL https://omnibase.com.tr/install-mac.sh | bash">Kopyala</button></span> OmniBase’i <strong>Uygulamalar</strong> klasörüne kurar ve güvenlik uyarısı çıkmadan açar. İlk açılışta Node.js (yaklaşık 50 MB) indirilir. Zip dosyasını tercih edersen aşağıdaki macOS bağlantısını kullan; macOS engellerse <strong>Sistem Ayarları &rarr; Gizlilik ve Güvenlik</strong> bölümünden <strong>Yine de Aç</strong>’a tıkla.',
          step2Title: 'Hesabına Giriş Yap',
          step2Html: '<code>omnibase.com.tr</code> üzerinden Google veya e-posta ile kişisel kasanı oluştur.',
          step3Title: 'Google ile Eşleştir & AI Anahtarını Ekle',
          step3Html: 'Uygulamada <strong>Ayarlar &rarr; Hesap &amp; Bulut</strong> sekmesinden Google hesabını bağla; istersen <strong>Ayarlar &rarr; AI &amp; Geliştirici</strong> altından kendi API anahtarını ekle.',
        },
      },
    },
  };

  const t = (key) => STRINGS[lang][key];
  const osText = (osKey) => STRINGS[lang].os[osKey];

  // Capture the English text that index.html ships with, so it is not duplicated here.
  const STATIC_EN = {};
  const textNodes = Array.from(document.querySelectorAll('[data-i18n]'));
  const attrNodes = Array.from(document.querySelectorAll('[data-i18n-attr]'));

  function parseAttrSpec(node) {
    return node.getAttribute('data-i18n-attr').split(',').map((pair) => {
      const [attr, key] = pair.split(':').map((s) => s.trim());
      return { attr, key };
    });
  }

  textNodes.forEach((node) => {
    const key = node.getAttribute('data-i18n');
    if (!(key in STATIC_EN)) STATIC_EN[key] = node.innerHTML;
  });
  attrNodes.forEach((node) => {
    parseAttrSpec(node).forEach(({ attr, key }) => {
      if (!(key in STATIC_EN)) STATIC_EN[key] = node.getAttribute(attr);
    });
  });

  function staticText(key) {
    if (lang === 'tr' && key in STATIC_TR) return STATIC_TR[key];
    return STATIC_EN[key];
  }

  function applyStaticText() {
    document.documentElement.lang = lang;
    textNodes.forEach((node) => {
      const value = staticText(node.getAttribute('data-i18n'));
      if (value != null) node.innerHTML = value;
    });
    attrNodes.forEach((node) => {
      parseAttrSpec(node).forEach(({ attr, key }) => {
        const value = staticText(key);
        if (value != null) node.setAttribute(attr, value);
      });
    });

    const langBtn = el('btn-lang');
    if (langBtn) {
      langBtn.textContent = t('langToggle');
      langBtn.title = t('langToggleTitle');
      langBtn.setAttribute('aria-label', t('langToggleTitle'));
      langBtn.setAttribute('lang', t('langToggleLang'));
    }
  }

  function renderAuthButtons() {
    el('btn-nav-auth').textContent = isAuthenticated ? t('navVault') : t('navStart');
    el('btn-hero-start').textContent = isAuthenticated ? t('heroOpenVault') : t('heroStart');
    const loginBtn = el('btn-nav-login');
    if (loginBtn) {
      loginBtn.classList.toggle('hidden', isAuthenticated);
    }
  }

  function renderSubmitLabel() {
    el('btn-auth-submit').textContent = mode === 'register' ? t('submitRegister') : t('submitLogin');
  }

  function setLanguage(next) {
    lang = SUPPORTED_LANGS.includes(next) ? next : DEFAULT_LANG;
    try {
      localStorage.setItem(LANG_STORAGE_KEY, lang);
    } catch {
      // storage unavailable (private mode); the choice lasts for this page only
    }
    applyStaticText();
    renderAuthButtons();
    renderSubmitLabel();
    renderHeroDownload();
    renderDownloadPlatform(activeOs);
  }

  // ---------------------------------------------------------------------------
  // Platform detection & download section
  // ---------------------------------------------------------------------------
  const OS_CONFIG = {
    windows: {
      key: 'windows',
      altKey: 'mac',
      filename: 'OmniBase-Setup.exe',
      requirement: 'Windows 10/11',
      downloadUrl: '/indir/windows',
    },
    mac: {
      key: 'mac',
      altKey: 'windows',
      filename: 'OmniBase-macOS.zip',
      requirement: 'macOS 13.5+',
      downloadUrl: '/indir/mac',
    },
  };

  function detectClientOs() {
    const uaDataPlatform = (navigator.userAgentData && navigator.userAgentData.platform) || '';
    const platform = navigator.platform || '';
    const ua = navigator.userAgent || '';
    const combined = `${uaDataPlatform} ${platform} ${ua}`;

    if (/iphone|ipad|ipod|android|mobile/i.test(combined)) {
      return 'mobile';
    }
    if (/mac|darwin|macintosh/i.test(uaDataPlatform || platform) || /Macintosh|Mac OS X/i.test(ua)) {
      return 'mac';
    }
    if (/win/i.test(uaDataPlatform || platform) || /Windows/i.test(ua)) {
      return 'windows';
    }
    return 'other';
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function renderDownloadPlatform(osKey) {
    activeOs = osKey === 'mac' ? 'mac' : 'windows';
    const cfg = OS_CONFIG[activeOs];
    const altCfg = OS_CONFIG[cfg.altKey];
    const txt = osText(activeOs);

    const winTab = el('os-tab-windows');
    const macTab = el('os-tab-mac');
    if (winTab && macTab) {
      winTab.classList.toggle('active', activeOs === 'windows');
      winTab.setAttribute('aria-selected', activeOs === 'windows' ? 'true' : 'false');
      macTab.classList.toggle('active', activeOs === 'mac');
      macTab.setAttribute('aria-selected', activeOs === 'mac' ? 'true' : 'false');
    }

    const dlBtn = el('btn-os-download');
    const dlLabel = el('btn-os-download-label');
    if (dlBtn && dlLabel) {
      if (activeOs === 'windows') {
        dlBtn.href = '#indir';
        dlBtn.removeAttribute('download');
        dlLabel.textContent = lang === 'tr' ? 'PowerShell Kurulum Komutunu Kopyala' : 'Copy Windows Install Command';
        dlBtn.onclick = async (e) => {
          e.preventDefault();
          const cmd = 'irm https://omnibase.com.tr/install-win.ps1 | iex';
          try { await navigator.clipboard.writeText(cmd); } catch { /* ignore */ }
          const prev = dlLabel.textContent;
          dlLabel.textContent = lang === 'tr' ? 'Kopyalandı — PowerShell’e Yapıştır' : 'Copied — Paste in PowerShell';
          setTimeout(() => { dlLabel.textContent = prev; }, 2600);
        };
      } else {
        dlBtn.href = cfg.downloadUrl;
        dlBtn.setAttribute('download', cfg.filename);
        dlLabel.textContent = txt.buttonLabel;
        dlBtn.onclick = null;
      }
    }

    const heroWinBtn = el('btn-hero-dl-windows');
    if (heroWinBtn) {
      heroWinBtn.href = '#indir';
      heroWinBtn.removeAttribute('download');
      heroWinBtn.onclick = () => {
        renderDownloadPlatform('windows');
      };
    }

    const altLink = el('btn-alt-os-download');
    if (altLink) {
      altLink.href = altCfg.downloadUrl;
      altLink.setAttribute('download', altCfg.filename);
      altLink.textContent = txt.altLabel;
    }

    const metaEl = el('download-file-meta');
    if (metaEl) {
      const mInfo = downloadManifest && downloadManifest.platforms && downloadManifest.platforms[activeOs];
      const sizeText = mInfo ? formatBytes(mInfo.bytes) : '';
      const parts = [cfg.filename];
      if (sizeText) parts.push(sizeText);
      parts.push(cfg.requirement);
      metaEl.textContent = parts.join(' · ');
    }

    const s1t = el('step-1-title');
    const s1d = el('step-1-desc');
    const s2t = el('step-2-title');
    const s2d = el('step-2-desc');
    const s3t = el('step-3-title');
    const s3d = el('step-3-desc');
    if (s1t) s1t.textContent = txt.step1Title;
    if (s1d) s1d.innerHTML = txt.step1Html;
    if (s2t) s2t.textContent = txt.step2Title;
    if (s2d) s2d.innerHTML = txt.step2Html;
    if (s3t) s3t.textContent = txt.step3Title;
    if (s3d) s3d.innerHTML = txt.step3Html;
  }

  // Both platform buttons are always shown; the visitor's own OS gets the
  // primary style and comes first (Windows when the OS is unknown).
  function renderHeroDownload() {
    const pill = el('os-detected-pill');
    if (pill && (detectedOs === 'mac' || detectedOs === 'windows')) {
      pill.textContent = osText(detectedOs).detectedBadge;
      pill.classList.remove('hidden');
    }

    const primaryOs = detectedOs === 'mac' ? 'mac' : 'windows';
    const container = el('btn-hero-dl-windows').parentElement;
    ['windows', 'mac'].forEach((osKey) => {
      const btn = el(`btn-hero-dl-${osKey}`);
      const label = el(`btn-hero-dl-${osKey}-label`);
      const isPrimary = osKey === primaryOs;
      label.textContent = osText(osKey).heroLabel;
      btn.classList.toggle('cta-light', isPrimary);
      btn.classList.toggle('cta-outline', !isPrimary);
      if (!isPrimary) container.appendChild(btn);
    });
  }

  function initPlatformDetection() {
    detectedOs = detectClientOs();
    const initialOs = detectedOs === 'mac' ? 'mac' : 'windows';

    const mobileNote = el('download-mobile-note');
    if (detectedOs === 'mobile' && mobileNote) {
      mobileNote.classList.remove('hidden');
    }

    renderHeroDownload();
    renderDownloadPlatform(initialOs);

    const winTab = el('os-tab-windows');
    const macTab = el('os-tab-mac');
    if (winTab) winTab.onclick = () => renderDownloadPlatform('windows');
    if (macTab) macTab.onclick = () => renderDownloadPlatform('mac');

    // Mac: the browser-downloaded zip is stopped by Gatekeeper, so the hero
    // button leads to the Terminal install step instead of downloading.
    const heroMac = el('btn-hero-dl-mac');
    if (heroMac) {
      heroMac.setAttribute('href', '#indir');
      heroMac.removeAttribute('download');
      heroMac.addEventListener('click', () => renderDownloadPlatform('mac'));
    }

    // Copy buttons inside the install steps
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.cmd-copy') : null;
      if (!btn) return;
      const text = btn.getAttribute('data-copy') || '';
      const done = () => {
        const prev = btn.textContent;
        btn.textContent = lang === 'tr' ? 'Kopyalandı' : 'Copied';
        setTimeout(() => { btn.textContent = prev; }, 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => {});
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Auth modal
  // ---------------------------------------------------------------------------
  function openModal(initialMode = 'login', errorMsg = '') {
    mode = initialMode;
    el('tab-login').classList.toggle('active', mode === 'login');
    el('tab-register').classList.toggle('active', mode === 'register');
    el('field-name-wrap').classList.toggle('hidden', mode !== 'register');
    el('input-name').required = mode === 'register';
    renderSubmitLabel();
    el('input-password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';

    const errEl = el('auth-error');
    if (errorMsg) {
      errEl.textContent = errorMsg;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
    el('auth-modal').classList.remove('hidden');
    setTimeout(() => (mode === 'register' ? el('input-name') : el('input-email')).focus(), 40);
  }

  function closeModal() {
    el('auth-modal').classList.add('hidden');
  }

  function handlePrimaryAction(preferredMode = 'register') {
    if (isAuthenticated) {
      window.location.href = '/app.html';
    } else {
      openModal(preferredMode);
    }
  }

  el('btn-lang').onclick = () => setLanguage(lang === 'en' ? 'tr' : 'en');
  if (el('btn-nav-login')) el('btn-nav-login').onclick = () => handlePrimaryAction('login');
  el('btn-nav-auth').onclick = () => handlePrimaryAction('register');
  el('btn-hero-start').onclick = () => handlePrimaryAction('register');
  el('btn-download-start').onclick = () => handlePrimaryAction('register');
  el('btn-modal-close').onclick = closeModal;
  el('auth-modal').onclick = (e) => {
    if (e.target === el('auth-modal')) closeModal();
  };
  el('tab-login').onclick = () => openModal('login');
  el('tab-register').onclick = () => openModal('register');

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });

  el('auth-form').onsubmit = async (e) => {
    e.preventDefault();
    const errEl = el('auth-error');
    const btn = el('btn-auth-submit');
    errEl.classList.add('hidden');
    btn.disabled = true;

    try {
      const route = mode === 'register' ? 'auth/register' : 'auth/login';
      const payload = mode === 'register'
        ? {
            name: el('input-name').value.trim(),
            email: el('input-email').value.trim(),
            password: el('input-password').value,
          }
        : {
            email: el('input-email').value.trim(),
            password: el('input-password').value,
          };

      const res = await fetch(`/api.php?route=${encodeURIComponent(route)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || t('authFailed'));
      }
      window.location.href = '/app.html';
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  };

  async function init() {
    applyStaticText();
    renderAuthButtons();
    renderSubmitLabel();
    initPlatformDetection();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    const params = new URLSearchParams(window.location.search);
    const authErr = params.get('auth_error');
    if (authErr) {
      openModal('login', authErr);
      history.replaceState({}, '', '/');
    }

    // Load package sizes & version metadata if available
    fetch('/downloads/manifest.json', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && data.platforms) {
          downloadManifest = data;
          renderDownloadPlatform(activeOs);
        }
      })
      .catch(() => {});

    try {
      const res = await fetch('/api.php?route=auth/status', { credentials: 'same-origin' });
      const data = await res.json();
      if (data.authenticated) {
        isAuthenticated = true;
        renderAuthButtons();
      }
    } catch {
      // ignore offline
    }
  }

  init();
})();
