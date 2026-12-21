'use strict';

(() => {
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

  const STATIC_TR = {
    'nav.aria': 'Ana Menü',
    'nav.home': 'Ana Sayfa',
    'nav.guide': 'Rehber',
    'nav.download': 'İndir',
    'nav.about': 'Hakkımızda',
    'nav.openApp': 'Kasayı Aç',
    'footer.privacy': 'Gizlilik Politikası',
    'footer.terms': 'Kullanım Koşulları',

    // About page
    'about.metaTitle': 'Hakkımızda — OmniBase',
    'about.metaDesc': 'OmniBase geliştirici ekibi: Oğuz Kaan Ekin ve Şeyma Nur Kanat. Yerel öncelikli, gizlilik odaklı çapraz yapay zeka hafıza sistemi.',
    'about.eyebrow': 'HAKKIMIZDA · OMNIBASE',
    'about.title': 'Tüm Yapay Zekalar İçin<br />Tek, Özgür ve Yerel Bir Hafıza.',
    'about.lead': 'OmniBase; ChatGPT, Gemini, Claude, DeepSeek, Claude Code ve Antigravity arasında parçalanan bilgi ve sohbet geçmişini tek bir yerel, Obsidian uyumlu ve uçtan uca şifrelenebilir kasada birleştirmek amacıyla geliştirildi. Amacımız; verinin tam sahipliğini kullanıcıda tutarken tüm yapay zeka araçlarının aynı ortak hafızayla çalışmasını sağlamak.',
    'about.teamTitle': 'Kurucular &amp; Geliştiriciler',
    'about.role': 'Kurucu &amp; Geliştirici',
    'about.principles': 'Temel İlkelerimiz',
    'about.v1t': 'Yerel Öncelikli',
    'about.v1d': 'Notların, projelerin ve sohbet arşivlerin standart Markdown dosyaları olarak kendi bilgisayarında tutulur.',
    'about.v2t': 'Gizlilik &amp; Şifreleme',
    'about.v2d': 'İsteğe bağlı AES-256-GCM uçtan uca şifreleme ve kullanıcıya özel izole bulut kasası ile verilerin yalnız sana aittir.',
    'about.v3t': 'Sağlayıcıdan Bağımsız',
    'about.v3d': 'Tek bir yapay zeka ekosistemine kilitlenmeden ChatGPT, Claude, Gemini, DeepSeek ve yerel Ollama ile birlikte çalışır.',

    // Guide page
    'guide.metaTitle': 'OmniBase Nasıl Çalışır? — İnteraktif Rehber',
    'guide.metaDesc': 'OmniBase görsel kullanım rehberi: ne işe yarar, Windows ve macOS kurulumu, ChatGPT/Gemini/Claude senkronu, kendi API anahtarınla sohbet ve şifreli mobil erişim.',
    'guide.eyebrow': 'İNTERAKTİF ÜRÜN REHBERİ',
    'guide.title': 'OmniBase Ne İşe Yarar &amp;<br />Nasıl Kullanılır?',
    'guide.sub': 'OmniBase’in tüm yeteneklerini uygulama içi bir çalışma alanı gibi adım adım keşfet — tek komut kurulumdan çapraz AI senkronuna, kendi API anahtarınla sohbetten şifreli mobil erişime kadar.',
    'guide.getDesktop': 'Masaüstünü İndir',
    'guide.navStart': 'BAŞLANGIÇ',
    'guide.navCore': 'TEMEL AKIŞLAR',
    'guide.navPower': 'BİLGİ &amp; GÜVENLİK',
    'guide.tab.overview': 'OmniBase Nedir?',
    'guide.tab.install': 'Kurulum &amp; İkon Sabitleme',
    'guide.tab.sync': 'AI Senkron &amp; Web Clipper',
    'guide.tab.chat': 'Özel Sohbet (Kendi API’n)',
    'guide.tab.code': 'Kod Projeleri (MCP)',
    'guide.tab.knowledge': 'Günlük Radar, Belge &amp; Veri',
    'guide.tab.cloud': 'Bulut, Şifreleme &amp; Mobil',
    'guide.copy': 'Kopyala',
    'guide.prev': '&larr; Önceki',
    'guide.next': 'Sonraki &rarr;',

    'g1.kicker': '01 · GENEL BAKIŞ',
    'g1.title': 'Kullandığın Her Yapay Zeka İçin Tek Kalıcı Beyin',
    'g1.lead': 'ChatGPT, Gemini, Claude, Claude Code veya Antigravity arasında her geçiş yaptığında normalde sıfırdan başlarsın. OmniBase, bilgisayarında hızlı ve Obsidian uyumlu yerel bir kasa çalıştırarak tüm araçların ve telefonunun aynı hafızayı paylaşmasını sağlar.',
    'g1.c1t': 'Yerel Öncelikli Sahiplik',
    'g1.c1d': 'Tüm notların, sohbetlerin ve kararların kendi diskinde standart Markdown dosyaları ve hızlı SQLite FTS5 indeksi olarak tutulur.',
    'g1.c2t': 'Tüm AI’larda Ortak',
    'g1.c2d': 'Bir asistana öğrettiğin her bilgi otomatik indekslenir; eklenti veya MCP üzerinden diğer tüm yapay zekalara aktarılır.',
    'g1.c3t': 'Şifreli Mobil Erişim',
    'g1.c3d': 'Kişisel omnibase.com.tr bulut kasanla tek tıkla eşleştirerek iOS veya Android telefonundan her yerden eriş.',

    'g2.kicker': '02 · KURULUM &amp; MASAÜSTÜ İKONU',
    'g2.title': 'Windows ve macOS’ta Uyarısız Tek Komut Kurulum',
    'g2.lead': 'OmniBase tek bir doğrulanmış komutla kurulur — yönetici şifresi, SmartScreen uyarısı veya manuel Node.js kurulumu gerekmez. Sonraki güncellemeler SHA-256 doğrulamasıyla uygulama içinden yapılır.',
    'g2.s1t': 'Windows (PowerShell)',
    'g2.s1d': 'PowerShell’i aç ve aşağıdaki tek satırlık kurulumu çalıştır. Resmi Microsoft imzalı Node.js çalışma zamanını indirir ve arka plan oto-başlatmayı ayarlar.',
    'g2.s2t': 'macOS (Terminal)',
    'g2.s2d': 'Terminal’i açıp aşağıdaki komutu çalıştır; OmniBase Uygulamalar klasörüne kurulur ve Dock’a eklenir.',
    'g2.s3t': 'Kendi Başlangıç &amp; Görev Çubuğu İkonu (Windows)',
    'g2.s3d': 'Uygulamada <strong>Ayarlar &rarr; Genel &rarr; Uygulama İkonuyla Kur</strong> butonuna tıkla; kendi ikonuyla Başlangıç’a sabitlenir ve güncellemelerde açık pencere yerinde yenilenir.',

    'g3.kicker': '03 · TARAYICI EKLENTİSİ &amp; WEB CLIPPER',
    'g3.title': 'ChatGPT, Gemini ve Claude İçin Otomatik Senkron',
    'g3.lead': 'OmniBase tarayıcı eklentisi Chrome veya Edge üzerinde yerel çalışır. Yapay zeka sohbetlerini otomatik toplar, projelere eşleştirir, yeni istemleri hafızanla zenginleştirir ve beğendiğin web sayfalarını tek tıkla Markdown olarak kaydeder.',
    'g3.s1t': 'Rehberli Tek Tık Eklenti Kurulumu',
    'g3.s1d': 'OmniBase’de <strong>Ayarlar &rarr; Bağlantılar</strong> bölümünden <strong>Eklentiyi Kur</strong> butonuna bas; eklenti klasörü açılır ve <code>chrome://extensions</code> ekranına kolayca yükleyebilirsin.',
    'g3.s2t': 'Otomatik Sohbet Yakalama &amp; Bağlam Zenginleştirme',
    'g3.s2d': 'Normal ChatGPT, Claude veya Gemini sekmelerin açıkken OmniBase sohbetleri sessizce yerel kasana aktarır ve gizli anahtarları filtreleyerek ilgili hafızanı yeni sohbetlere ekler.',
    'g3.s3t': 'Tek Tık Web Clipper',
    'g3.s3d': 'Herhangi bir makalede eklenti simgesine tıkla veya sağ tıkla &rarr; <strong>Sayfayı OmniBase’e Kaydet</strong> diyerek temiz Markdown notu olarak Bilgi Bankası’na ekle.',

    'g4.kicker': '04 · ÖZEL AI SOHBET (KENDİ API ANAHTARIN)',
    'g4.title': 'Kendi Sohbet Geçmişinle Kendi API Anahtarın Üzerinden Konuş',
    'g4.lead': 'OmniBase, yalnızca kendi kayıtlı sohbet geçmişinde arama yapan izole bir Sohbet ekranı sunar — dış web erişimi kapalıdır ve anahtarların asla cihazından çıkmaz.',
    'g4.s1t': 'Sağlayıcını Seç &amp; Anahtarını Gir',
    'g4.s1d': '<strong>Ayarlar &rarr; AI &amp; Geliştirici</strong> sekmesine gir; OpenAI, Gemini, Claude, DeepSeek, Ollama veya özel OpenAI uyumlu adres seçip API anahtarını yapıştır ve <strong>Bağlantıyı Test Et</strong>’e bas.',
    'g4.s2t': '%100 Yerel Anahtar Saklama',
    'g4.s2d': 'API anahtarın yalnızca bilgisayarındaki yerel veri klasöründe saklanır; omnibase.com.tr bulutuna veya üçüncü taraflara asla gönderilmez.',

    'g5.kicker': '05 · CLAUDE CODE &amp; ANTIGRAVITY',
    'g5.title': 'MCP ile Paylaşımlı ve Düşük Tokenli Kod Belleği',
    'g5.lead': 'Her bağlam daralmasından (compaction) sonra projeni baştan anlatarak token harcama. OmniBase deponu 3 katmanlı sembol haritasına çıkarır; kararları, checkpoint’leri ve satır işaretçilerini Claude Code ile Antigravity arasında paylaşır.',
    'g5.c1t': 'Tek Tık Proje Kurulumu',
    'g5.c1d': '<strong>Kod Projeleri</strong> ekranından klasörünü seç; MCP, PreCompact hook’ları ve beceri dosyaları tek tıkla kurulur.',
    'g5.c2t': 'Tam Satır Dilimleri',
    'g5.c2d': 'Ajanlar tüm dosyayı okumak yerine kompakt kapsül ve <code>code_read_slice</code> ile yalnız gereken satır aralığını okur.',
    'g5.c3t': 'Gerçek Token Ölçümü',
    'g5.c3d': 'Şişirilmiş tahminler yerine gerçek MCP ve hook çağrılarından elde edilen net token tasarrufunu ölçer.',

    'g6.kicker': '06 · GÜNLÜK ÖZET, BELGELER &amp; VERİ MERKEZİ',
    'g6.title': 'Açık Görevler, PDF/Word, Anlamsal Arama &amp; Dışa Aktarım',
    'g6.lead': 'Not ve sohbetlerin ötesinde OmniBase, kasanı günlük takip radarına ve yapısal bir kişisel veri merkezine dönüştürür.',
    'g6.c1t': 'Günlük Özet &amp; Görev Radarı',
    'g6.c1d': 'Tüm notlarındaki açık <code>- [ ]</code> görevlerini tek ekranda gör ve Günlük ekranından doğrudan tamamlandı işaretle.',
    'g6.c2t': 'PDF, Word &amp; Ollama Arama',
    'g6.c2d': '<code>.pdf</code> veya <code>.docx</code> belgelerini sürükleyip tam metin indeksle; yerel Ollama ile kelimeden öte anlam tabanlı ara.',
    'g6.c3t': 'Veri Merkezi Dışa Aktarım',
    'g6.c3d': 'Not, sohbet veya özel CSV/JSON verilerini gizli veri maskelemesiyle filtrele; Excel, CSV veya SQL olarak indir.',

    'g7.kicker': '07 · BULUT SENKRON, UÇTAN UCA ŞİFRELEME &amp; MOBİL PWA',
    'g7.title': 'Özel Bulut Yedeği &amp; Telefondan Anında Erişim',
    'g7.lead': 'Masaüstünde yerel hızda çalışırken omnibase.com.tr üzerindeki izole ve şifreli yedeğinle tüm hafızanı cebinde taşı.',
    'g7.s1t': 'Google ile Tek Tık Eşleştirme',
    'g7.s1d': '<strong>Ayarlar &rarr; Hesap &amp; Bulut</strong> sekmesinden <strong>Google ile Hesabını Bağla</strong>’ya tıkla; masaüstü uygulaman tek kullanımlık OAuth doğrulamasıyla güvenle eşleşir.',
    'g7.s2t': 'İsteğe Bağlı Uçtan Uca Şifreleme',
    'g7.s2d': 'Aynı sekmeden <strong>Uçtan Uca Şifreleme</strong>’yi aç; notlar, sohbetler ve hafıza buluta yüklenmeden önce cihazında <code>AES-256-GCM</code> ile şifrelenir — sunucu dahi okuyamaz.',
    'g7.s3t': 'Telefon Ana Ekranına Ekle (PWA)',
    'g7.s3d': 'iOS Safari veya Android Chrome’da <code>omnibase.com.tr</code>’ye giriş yapıp <strong>Ana Ekrana Ekle</strong> de; uygulama gibi kullan.',
  };

  // Capture English defaults directly from the HTML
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
    if (lang === 'tr' && Object.prototype.hasOwnProperty.call(STATIC_TR, key)) {
      return STATIC_TR[key];
    }
    return STATIC_EN[key];
  }

  function applyLanguage() {
    document.documentElement.lang = lang;
    textNodes.forEach((node) => {
      const val = staticText(node.getAttribute('data-i18n'));
      if (val != null) node.innerHTML = val;
    });
    attrNodes.forEach((node) => {
      parseAttrSpec(node).forEach(({ attr, key }) => {
        const val = staticText(key);
        if (val != null) node.setAttribute(attr, val);
      });
    });

    const langBtn = document.getElementById('btn-lang');
    if (langBtn) {
      langBtn.textContent = lang === 'en' ? 'TR' : 'EN';
      langBtn.title = lang === 'en' ? 'Türkçe' : 'English';
      langBtn.setAttribute('aria-label', lang === 'en' ? 'Türkçe' : 'English');
      langBtn.setAttribute('lang', lang === 'en' ? 'tr' : 'en');
    }
  }

  const langBtn = document.getElementById('btn-lang');
  if (langBtn) {
    langBtn.onclick = () => {
      lang = lang === 'en' ? 'tr' : 'en';
      try {
        localStorage.setItem(LANG_STORAGE_KEY, lang);
      } catch {
        // ignore private mode
      }
      applyLanguage();
    };
  }

  // Interactive Guide workspace tab navigation
  const guideTabs = Array.from(document.querySelectorAll('.guide-nav-btn[data-guide-tab]'));
  if (guideTabs.length > 0) {
    const tabOrder = guideTabs.map((b) => b.getAttribute('data-guide-tab'));
    const pathEl = document.getElementById('guide-window-path');
    const prevBtn = document.getElementById('btn-guide-prev');
    const nextBtn = document.getElementById('btn-guide-next');
    const progressEl = document.getElementById('guide-progress-text');
    let currentIdx = 0;

    const activateTab = (tabId, { pushHash = false } = {}) => {
      const idx = tabOrder.indexOf(tabId);
      currentIdx = idx >= 0 ? idx : 0;
      const activeId = tabOrder[currentIdx];

      guideTabs.forEach((btn) => {
        const isActive = btn.getAttribute('data-guide-tab') === activeId;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      });

      document.querySelectorAll('.guide-panel').forEach((panel) => {
        panel.classList.toggle('active', panel.id === `guide-panel-${activeId}`);
      });

      if (pathEl) pathEl.textContent = `omnibase.local / guide / ${activeId}`;
      if (progressEl) progressEl.textContent = `${currentIdx + 1} / ${tabOrder.length}`;
      if (prevBtn) prevBtn.disabled = currentIdx === 0;
      if (nextBtn) nextBtn.disabled = currentIdx === tabOrder.length - 1;

      if (pushHash && window.history && window.history.replaceState) {
        window.history.replaceState(null, '', `#${activeId}`);
      }
    };

    guideTabs.forEach((btn) => {
      btn.onclick = () => activateTab(btn.getAttribute('data-guide-tab'), { pushHash: true });
    });

    if (prevBtn) {
      prevBtn.onclick = () => {
        if (currentIdx > 0) activateTab(tabOrder[currentIdx - 1], { pushHash: true });
      };
    }
    if (nextBtn) {
      nextBtn.onclick = () => {
        if (currentIdx < tabOrder.length - 1) activateTab(tabOrder[currentIdx + 1], { pushHash: true });
      };
    }

    const initialHash = String(window.location.hash || '').replace(/^#/, '').trim();
    activateTab(tabOrder.includes(initialHash) ? initialHash : tabOrder[0]);
  }

  // Copy command buttons inside the Guide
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

  applyLanguage();
})();
