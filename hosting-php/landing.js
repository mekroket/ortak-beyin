'use strict';

(() => {
  let mode = 'login';
  let isAuthenticated = false;
  let activeOs = 'windows';
  let detectedOs = 'other';
  let downloadManifest = null;

  const el = (id) => document.getElementById(id);

  const OS_CONFIG = {
    windows: {
      key: 'windows',
      label: 'Windows',
      heroLabel: 'Windows için İndir',
      buttonLabel: 'Windows için İndir (.zip)',
      altLabel: 'macOS için İndir (.zip)',
      altKey: 'mac',
      filename: 'OmniBase-Windows.zip',
      downloadUrl: '/indir/windows',
      detectedBadge: 'Windows algılandı',
      step1Title: 'İndir & Çift Tıkla Başlat',
      step1Html: '<code>OmniBase-Windows.zip</code> paketini çıkar ve <code>Baslat-Ortak-Beyin.bat</code> dosyasına çift tıkla; <code>http://127.0.0.1:3847</code> masaüstü penceresi anında açılır.',
      step2Title: 'Hesabına Giriş Yap',
      step2Html: '<code>omnibase.com.tr</code> üzerinden Google veya e-posta ile kişisel kasanı oluştur.',
      step3Title: 'Eşleştir & Otomatik Başlat',
      step3Html: 'Uygulamada <strong>Bağlantı</strong> sekmesinden <strong>Google ile Hesabını Bağla</strong> butonuna bas. İstersen <code>Arka-Plani-Otomatik-Baslat.bat</code> ile Windows açılışında otomatik çalıştır.',
    },
    mac: {
      key: 'mac',
      label: 'macOS',
      heroLabel: 'macOS için İndir',
      buttonLabel: 'macOS için İndir (.zip)',
      altLabel: 'Windows için İndir (.zip)',
      altKey: 'windows',
      filename: 'OmniBase-macOS.zip',
      downloadUrl: '/indir/mac',
      detectedBadge: 'macOS algılandı',
      step1Title: 'İndir & Çift Tıkla Başlat',
      step1Html: '<code>OmniBase-macOS.zip</code> paketini aç ve <code>Baslat-Ortak-Beyin.command</code> dosyasına çift tıkla (ilk açılışta sağ tık &rarr; <strong>Aç</strong>; Node.js 22.13+ gerekir).',
      step2Title: 'Hesabına Giriş Yap',
      step2Html: '<code>omnibase.com.tr</code> üzerinden Google veya e-posta ile kişisel kasanı oluştur.',
      step3Title: 'Eşleştir & Mac Açılışında Başlat',
      step3Html: 'Uygulamada <strong>Bağlantı</strong> sekmesinden <strong>Google ile Hesabını Bağla</strong> butonuna bas. İstersen <code>Arka-Plani-Otomatik-Baslat-Mac.command</code> ile Mac açılışında arka planda başlat.',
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
      dlBtn.href = cfg.downloadUrl;
      dlBtn.setAttribute('download', cfg.filename);
      dlLabel.textContent = cfg.buttonLabel;
    }

    const altLink = el('btn-alt-os-download');
    if (altLink) {
      altLink.href = altCfg.downloadUrl;
      altLink.setAttribute('download', altCfg.filename);
      altLink.textContent = cfg.altLabel;
    }

    const metaEl = el('download-file-meta');
    if (metaEl) {
      const mInfo = downloadManifest && downloadManifest.platforms && downloadManifest.platforms[activeOs];
      const sizeText = mInfo ? formatBytes(mInfo.bytes) : '';
      const parts = [cfg.filename];
      if (sizeText) parts.push(sizeText);
      parts.push('Node.js 22.13+');
      metaEl.textContent = parts.join(' · ');
    }

    const s1t = el('step-1-title');
    const s1d = el('step-1-desc');
    const s2t = el('step-2-title');
    const s2d = el('step-2-desc');
    const s3t = el('step-3-title');
    const s3d = el('step-3-desc');
    if (s1t) s1t.textContent = cfg.step1Title;
    if (s1d) s1d.innerHTML = cfg.step1Html;
    if (s2t) s2t.textContent = cfg.step2Title;
    if (s2d) s2d.innerHTML = cfg.step2Html;
    if (s3t) s3t.textContent = cfg.step3Title;
    if (s3d) s3d.innerHTML = cfg.step3Html;
  }

  function initPlatformDetection() {
    detectedOs = detectClientOs();
    const initialOs = detectedOs === 'mac' ? 'mac' : 'windows';

    const pill = el('os-detected-pill');
    const heroBtn = el('btn-hero-download');
    const mobileNote = el('download-mobile-note');

    if (detectedOs === 'mac' || detectedOs === 'windows') {
      const cfg = OS_CONFIG[detectedOs];
      if (pill) {
        pill.textContent = cfg.detectedBadge;
        pill.classList.remove('hidden');
      }
      if (heroBtn) {
        heroBtn.textContent = cfg.heroLabel;
        heroBtn.href = cfg.downloadUrl;
        heroBtn.setAttribute('download', cfg.filename);
      }
    } else if (detectedOs === 'mobile' && mobileNote) {
      mobileNote.classList.remove('hidden');
    }

    renderDownloadPlatform(initialOs);

    const winTab = el('os-tab-windows');
    const macTab = el('os-tab-mac');
    if (winTab) winTab.onclick = () => renderDownloadPlatform('windows');
    if (macTab) macTab.onclick = () => renderDownloadPlatform('mac');
  }

  function openModal(initialMode = 'login', errorMsg = '') {
    mode = initialMode;
    el('tab-login').classList.toggle('active', mode === 'login');
    el('tab-register').classList.toggle('active', mode === 'register');
    el('field-name-wrap').classList.toggle('hidden', mode !== 'register');
    el('input-name').required = mode === 'register';
    el('btn-auth-submit').textContent = mode === 'register' ? 'Ücretsiz Hesap Oluştur' : 'Giriş Yap';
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

  el('btn-nav-auth').onclick = () => handlePrimaryAction('login');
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
        throw new Error(data.error || 'İşlem başarısız');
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
        el('btn-nav-auth').textContent = 'Kasama Git';
        el('btn-hero-start').textContent = 'Kasamı Aç';
      }
    } catch {
      // ignore offline
    }
  }

  init();
})();
