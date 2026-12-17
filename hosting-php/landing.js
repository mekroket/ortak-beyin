'use strict';

(() => {
  let mode = 'login';
  let isAuthenticated = false;

  const el = (id) => document.getElementById(id);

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
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    const params = new URLSearchParams(window.location.search);
    const authErr = params.get('auth_error');
    if (authErr) {
      openModal('login', authErr);
      history.replaceState({}, '', '/');
    }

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
