'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');

const { TRUSTED_UPDATE_KEYS, verifyManifest } = require('./update-signature');

const DEFAULT_MANIFEST_URL = 'https://omnibase.com.tr/downloads/manifest.json';
const CACHE_TTL_MS = 10 * 60 * 1000;

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

class AppUpdater {
  /**
   * @param {{ rootDir: string, manifestUrl?: string, fetchImpl?: typeof fetch, platform?: string, trustedKeys?: string[] }} options
   */
  constructor({ rootDir, manifestUrl, fetchImpl, platform, trustedKeys } = {}) {
    this.trustedKeys = trustedKeys || TRUSTED_UPDATE_KEYS;
    this.rootDir = path.resolve(rootDir || path.join(__dirname, '..'));
    this.manifestUrl = String(manifestUrl || process.env.OMNIBASE_UPDATE_MANIFEST_URL || DEFAULT_MANIFEST_URL).trim();
    this.fetchImpl = fetchImpl || globalThis.fetch.bind(globalThis);
    this.platform = platform || process.platform;
    this.cachedResult = null;
    this.cachedAt = 0;
    this.applying = false;
  }

  getLocalBuildInfo() {
    let version = '1.0.0';
    let builtAt = null;
    let buildId = null;
    let installedAt = null;
    let previousVersion = null;
    let previousBuiltAt = null;
    const isGitCheckout = fs.existsSync(path.join(this.rootDir, '.git'));
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf8'));
      if (pkg.version) version = String(pkg.version);
    } catch { /* ignore */ }
    try {
      const metaPath = path.join(this.rootDir, '.omnibase-build.json');
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (meta.version) version = String(meta.version);
        if (meta.builtAt) builtAt = String(meta.builtAt);
        if (meta.buildId) buildId = String(meta.buildId);
        if (meta.previousVersion) previousVersion = String(meta.previousVersion);
        if (meta.previousBuiltAt) previousBuiltAt = String(meta.previousBuiltAt);
        if (meta.installedAt) installedAt = String(meta.installedAt);
        // Updaters before 1.1.0 did not note the time; only they and we write a buildId, at install time
        else if (buildId) installedAt = fs.statSync(metaPath).mtime.toISOString();
      } else if (isGitCheckout) {
        // A developer copy is as new as the last published build it contains
        const published = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'hosting-php', 'downloads', 'manifest.json'), 'utf8'));
        if (compareSemver(published.version, version) > 0) version = String(published.version);
      }
    } catch { /* ignore */ }

    const canAutoApply = !isGitCheckout && (this.platform === 'win32' || this.platform === 'darwin');
    return { version, builtAt, buildId, installedAt, previousVersion, previousBuiltAt, isGitCheckout, canAutoApply };
  }

  async checkForUpdate({ force = false } = {}) {
    const local = this.getLocalBuildInfo();
    const installed = {
      currentVersion: local.version,
      currentBuiltAt: local.builtAt,
      installedAt: local.installedAt,
      previousVersion: local.previousVersion,
      previousBuiltAt: local.previousBuiltAt,
    };
    if (!force && this.cachedResult && (Date.now() - this.cachedAt) < CACHE_TTL_MS) {
      return { ...this.cachedResult, cached: true };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const res = await this.fetchImpl(this.manifestUrl, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = await res.json();
      const platKey = this.platform === 'darwin' ? 'mac' : 'windows';
      const platInfo = (manifest.platforms && manifest.platforms[platKey]) || null;

      const latestVersion = String(manifest.version || local.version);
      const latestBuiltAt = manifest.builtAt ? String(manifest.builtAt) : null;
      const latestBuildId = platInfo
        ? String(platInfo.appZipSha256 || platInfo.sha256 || '')
        : '';

      // Only a manifest signed by our key may offer an update; the website alone is not trusted
      const signatureOk = verifyManifest(manifest, this.trustedKeys);

      let available = false;
      if (compareSemver(latestVersion, local.version) !== 0) {
        // Never step back: an old but correctly signed version could bring back a fixed hole
        available = compareSemver(latestVersion, local.version) > 0;
      } else if (latestBuildId && local.buildId && latestBuildId !== local.buildId) {
        available = true;
      } else if (latestBuiltAt && local.builtAt && Date.parse(latestBuiltAt) > Date.parse(local.builtAt) + 5000) {
        available = true;
      }

      const baseOrigin = new URL(this.manifestUrl).origin;
      const downloadFilename = this.platform === 'darwin'
        ? (platInfo && platInfo.filename) || 'OmniBase-macOS.zip'
        : (platInfo && platInfo.appZipFilename) || 'OmniBase-Windows-App.zip';
      const downloadSha256 = this.platform === 'darwin'
        ? (platInfo && platInfo.sha256) || ''
        : (platInfo && platInfo.appZipSha256) || '';

      const result = {
        ok: true,
        available: available && signatureOk,
        rejected: available && !signatureOk,
        ...installed,
        latestVersion,
        latestBuiltAt,
        isGitCheckout: local.isGitCheckout,
        canAutoApply: local.canAutoApply && Boolean(downloadSha256) && signatureOk,
        installCommand: (platInfo && platInfo.installCommand) || null,
        downloadUrl: `${baseOrigin}/downloads/${downloadFilename}`,
        downloadSha256,
        checkedAt: new Date().toISOString(),
      };
      this.cachedResult = result;
      this.cachedAt = Date.now();
      return result;
    } catch (err) {
      return {
        ok: false,
        available: false,
        ...installed,
        isGitCheckout: local.isGitCheckout,
        canAutoApply: local.canAutoApply,
        error: err && err.message ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Downloads, SHA-256 verifies, and applies an in-place update for installed desktop copies.
   * Never modifies user notes/vault/data and refuses to run inside a git development checkout.
   * @param {{ onRestart?: () => void }} [hooks]
   */
  async applyUpdate({ onRestart } = {}) {
    if (this.applying) {
      throw new Error('Güncelleme zaten devam ediyor.');
    }
    const check = await this.checkForUpdate({ force: true });
    if (!check.ok) {
      throw new Error(`Güncelleme sunucusuna ulaşılamadı: ${check.error || 'bağlantı hatası'}`);
    }
    if (check.isGitCheckout) {
      throw new Error('Geliştirici git klasöründe otomatik güncelleme kapalıdır. "git pull" ile güncelleyebilirsiniz.');
    }
    if (check.rejected) {
      throw new Error('Bu güncellemenin imzası doğrulanamadı, bu yüzden kurulmadı. Yüklü sürümün çalışmaya devam ediyor.');
    }
    if (!check.available) {
      throw new Error('Kurulacak daha yeni bir sürüm yok.');
    }
    if (!check.downloadSha256 || !/^[0-9a-f]{64}$/i.test(check.downloadSha256)) {
      throw new Error('Güncelleme paketinin SHA-256 doğrulama bilgisi eksik.');
    }

    this.applying = true;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-selfupdate-'));
    try {
      const zipPath = path.join(tmpDir, 'update.zip');
      const res = await this.fetchImpl(check.downloadUrl);
      if (!res.ok) throw new Error(`Paket indirilemedi (HTTP ${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha.toLowerCase() !== check.downloadSha256.toLowerCase()) {
        throw new Error('İndirilen güncelleme paketi SHA-256 güvenlik doğrulamasından geçemedi.');
      }
      fs.writeFileSync(zipPath, buf);

      const extractDir = path.join(tmpDir, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });
      if (this.platform === 'win32') {
        execFileSync('powershell.exe', [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
        ], { stdio: 'pipe', windowsHide: true });
      } else {
        execFileSync('unzip', ['-q', zipPath, '-d', extractDir], { stdio: 'pipe' });
      }

      const sourceAppDir = this.platform === 'darwin'
        ? path.join(extractDir, 'OmniBase.app', 'Contents', 'Resources', 'app')
        : extractDir;
      if (!fs.existsSync(path.join(sourceAppDir, 'server', 'index.js'))) {
        throw new Error('Güncelleme paketi eksik veya bozuk.');
      }

      // Copy updated app code files cleanly into rootDir without touching vault/ or data/
      const entries = fs.readdirSync(sourceAppDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'data' || entry.name === 'vault' || entry.name === '.env') continue;
        const src = path.join(sourceAppDir, entry.name);
        const dst = path.join(this.rootDir, entry.name);
        fs.cpSync(src, dst, { recursive: true, force: true });
      }

      // Stamp local build metadata so update-check recognizes the installed build immediately
      fs.writeFileSync(
        path.join(this.rootDir, '.omnibase-build.json'),
        JSON.stringify({
          version: check.latestVersion,
          builtAt: check.latestBuiltAt || new Date().toISOString(),
          buildId: check.downloadSha256,
          installedAt: new Date().toISOString(),
          previousVersion: check.currentVersion,
          previousBuiltAt: check.currentBuiltAt || undefined,
        }, null, 2) + '\n',
        'utf8'
      );

      this.cachedResult = null;
      this.cachedAt = 0;

      if (typeof onRestart === 'function') {
        setTimeout(() => {
          try {
            const launcher = path.join(this.rootDir, 'desktop', 'launch-app.js');
            // Restart ONLY the background server (no duplicate browser window); the open page refreshes in place.
            const child = spawn(process.execPath, ['--no-warnings', launcher, '--server-only', '--wait-restart'], {
              cwd: this.rootDir,
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              env: { ...process.env },
            });
            child.unref();
          } catch { /* ignore */ }
          onRestart();
        }, 350);
      }

      return {
        ok: true,
        updated: true,
        version: check.latestVersion,
        previousVersion: check.currentVersion,
        builtAt: check.latestBuiltAt,
        restarting: typeof onRestart === 'function',
      };
    } finally {
      this.applying = false;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

module.exports = {
  AppUpdater,
  compareSemver,
  DEFAULT_MANIFEST_URL,
};
