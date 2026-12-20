// OmniBase: runs in the page's own context (manifest "world": "MAIN").
// Some chat sites open the file picker from an <input type="file"> that is
// never added to the page, so the content script cannot see its "change"
// event. This hook watches those inputs (and the File System Access picker)
// and hands the chosen files to the content script with window.postMessage.
// It reads nothing else and sends nothing anywhere itself.
(() => {
  if (window.__omnibaseUploadHook) return;
  window.__omnibaseUploadHook = true;

  const post = (files) => {
    const list = Array.from(files || []).filter((f) => f instanceof File);
    if (list.length === 0) return;
    try {
      window.postMessage({ __omnibase: 'upload', files: list }, window.location.origin);
    } catch {
      // ignore
    }
  };

  const watch = (input) => {
    if (!input || input.type !== 'file' || input.__omnibaseWatched) return;
    input.__omnibaseWatched = true;
    input.addEventListener('change', () => post(input.files), true);
  };

  const origClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function omnibaseClick(...args) {
    try { watch(this); } catch { /* ignore */ }
    return origClick.apply(this, args);
  };

  if (typeof HTMLInputElement.prototype.showPicker === 'function') {
    const origShowPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function omnibaseShowPicker(...args) {
      try { watch(this); } catch { /* ignore */ }
      return origShowPicker.apply(this, args);
    };
  }

  if (typeof window.showOpenFilePicker === 'function') {
    const origPicker = window.showOpenFilePicker;
    window.showOpenFilePicker = async function omnibaseOpenPicker(...args) {
      const handles = await origPicker.apply(this, args);
      Promise.all(Array.from(handles || []).map((h) => h.getFile())).then(post).catch(() => {});
      return handles;
    };
  }
})();
