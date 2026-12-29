# OmniBase

ChatGPT (Free), Gemini (Pro), Claude (Pro), **Claude Code**, **Antigravity** ve **Codex** için %100 ücretsiz, sıfır npm bağımlılıklı, Obsidian uyumlu ortak hafıza ve token-tasarruflu kod projesi belleği sistemi.

## Özellikler
- **Tek Beyin (SQLite FTS5 + Obsidian Markdown Vault):** Tüm notlar, projeler, yapay zeka sohbetleri ve öğrenilen kalıcı bilgiler `vault/` ve `data/brain.sqlite` üzerinde saklanır.
- **Bilgi Grafiği (Knowledge Graph):** Çakışmasız dünya-uzayı fizik yerleşimi, nokta ızgarası, yönlü bağlantılar, filtreler ve komşu düğüm gezintisi.
- **Kod Projeleri (Claude Code, Antigravity & Codex):** 3 katmanlı token-tasarruflu kod hafızası (`~400–700 token` proje kapsülü, yerel FTS5 sembol haritası, en fazla 120 satırlık hedef dilim okuma, mimari kararlar, `PreCompact` checkpoint kayıtları ve Soru & Bağlam Köprüsü).
- **Tarayıcı Eklentisi (MV3):** `chatgpt.com`, `gemini.google.com` ve `claude.ai` sohbetlerini tek tıkla OmniBase'e kaydeder ve bağlam paketini enjekte eder.
- **AI Asistan (iş yapan sohbet):** Yazılan işi araçlarla baştan sona yapar: not, bilgi, hatırlatıcı, proje ve veri setleri; web araması ve gizli tarayıcıyla sayfa okuma; GitHub, Kaggle, Hugging Face, npm, PyPI, Stack Overflow ve Zenodo; SPSS düzeyinde istatistik (t-testi, ANOVA, regresyon, güvenirlik, faktör analizi; APA cümlesi ve SPSS sözdizimiyle), grafik, Word/Excel/PDF üretimi ve ücretsiz görsel üretimi.
  - 15 hazır AI servisi (OpenAI, Gemini, Claude, Groq, Mistral, yerel Ollama ve diğerleri) ve istenen sayıda OpenAI uyumlu servis; her servisin istenen modeli seçilir.
  - Her yanıtın altında adımlar, süre, giriş/çıkış tokenı ve model yazar. Günlük istek ve token sınırı vardır.
  - Excel, Word, PDF, SPSS (`.sav`), CSV ve resim eklenir; seçilen klasörün içinde çalışır. Klasör kod hafızasına alınır, böylece asistan dosyaların tamamı yerine gereken satırları okur.
  - Komut, silme ve yayınlama her zaman onay ister; dosya ve not değişiklikleri "Önce sor" modunda onay ister. Araçlar yalnızca uygulamanın çalıştığı bilgisayardan kullanılabilir. Dış erişimi olmayan "Yalnızca sohbet" modu da vardır.
- **Hugging Face:** Veri setleri ve Safetensors tensörleri Hub'dan alınır ve Hub'a gönderilir.
- **MCP Sunucusu (Stdio & HTTP):** 13 araç (`brain_*` ve `code_*`) ile Claude Code, Claude Desktop, Antigravity ve Codex doğrudan OmniBase'e bağlanır.

## Hızlı Başlangıç (Windows & macOS)

### Uygulama olarak kurulum (önerilen)
[omnibase.com.tr](https://omnibase.com.tr) üzerinden indirin; ayrıca Node.js kurmanız gerekmez.

- **Windows:** `OmniBase-Setup.exe` dosyasını çalıştırın. Yönetici izni istemez; uygulamayı `%LOCALAPPDATA%\Programs\OmniBase` klasörüne kurar, Başlat menüsüne ve masaüstüne kısayol ekler. Kaldırmak için: Ayarlar → Uygulamalar → OmniBase → Kaldır.
- **macOS:** Terminal'de şunu çalıştırın: `curl -fsSL https://omnibase.com.tr/install-mac.sh | bash`. Uygulamayı Uygulamalar klasörüne kurar ve güvenlik uyarısı çıkmadan açar (komut satırından indirilen dosyalara macOS "internetten indirildi" işareti koymaz; betik zip'in SHA-256 değerini doğrular). Komut Node.js'i de Terminal'de indirir, uygulamayı açar ve açılıp açılmadığını yazar. Uygulamayı Dock'a da ekler (istemezseniz komuttaki `bash` yerine `OMNIBASE_NO_DOCK=1 bash` yazın); ayrıca Launchpad, Spotlight ve Uygulamalar klasöründe bulunur (Mac uygulamaları masaüstüne simge koymaz). Açılmazsa günlükler: `~/Library/Logs/OmniBase`. Alternatif: `OmniBase-macOS.zip` içindeki `OmniBase.app`'i Uygulamalar klasörüne sürükleyin; uygulama Apple imzalı olmadığı için ilk açılışta macOS engeller: Sistem Ayarları → Gizlilik ve Güvenlik → Yine de Aç.
- Kurulumda (Windows) veya ilk açılışta (macOS) resmi Node.js çalışma ortamı nodejs.org'dan bir kez indirilir ve `packaging/node-runtime.json` içindeki SHA-256 değeriyle doğrulanır.
- Notlar ve veritabanı uygulama klasöründe değil, kullanıcı klasöründe tutulur: `%USERPROFILE%\OmniBase` (Windows), `~/OmniBase` (macOS). Uygulamayı güncellemek veya kaldırmak notlara dokunmaz.

### Kaynak koddan çalıştırma
Node.js 22.13+ (önerilen: 24 LTS, yerleşik `node:sqlite` ile ek paket kurulumu gerekmez):

- **macOS:** `Baslat-Ortak-Beyin.command` dosyasına çift tıklayın (ilk açılışta sağ tık → Aç). Otomatik arka plan başlatma için `Arka-Plani-Otomatik-Baslat-Mac.command` kullanın.
- **Windows:** `Baslat-Ortak-Beyin.bat` dosyasına çift tıklayın. Windows açılışında otomatik başlatma için `Arka-Plani-Otomatik-Baslat.bat` kullanın.
- **Terminal (Tüm Platformlar):**

```bash
npm start
# veya masaüstü penceresi olarak
npm run app
```

Uygulama adresi: `http://127.0.0.1:3847`

### Platform İndirme Paketlerini Üretme (Web Sitesi)
```bash
npm run build:downloads
```
`hosting-php/downloads/` içine `OmniBase-Setup.exe` (Windows kurulum dosyası), `OmniBase-macOS.zip` (`OmniBase.app`) ve `manifest.json` üretir. Kurulum dosyası Windows'un yerleşik IExpress aracıyla derlendiği için bu komut Windows'ta çalıştırılmalıdır; başka bir sistemde mevcut `OmniBase-Setup.exe` korunur. Node.js sürümünü güncellemek için `packaging/node-runtime.json` dosyasındaki sürümü ve SHA-256 değerlerini `https://nodejs.org/dist/<sürüm>/SHASUMS256.txt` dosyasından alın.

Güncellemeler imzalıdır: derleme `OMNIBASE_UPDATE_SIGNING_KEY` ortam değişkenindeki özel anahtarı ister (GitHub Actions secret), yüklü uygulamalar imzası tutmayan güncellemeyi kurmaz. Yerel deneme için `node scripts/build-downloads.js --unsigned` kullanılabilir; bu çıktı yayınlanmamalıdır. Özel anahtar asla depoya konmaz.

### Testleri Çalıştırma
```bash
npm test
```

## Claude Code Marketplace Kurulumu (Tüm Projeler)
```bash
claude plugin marketplace add mekroket/ortak-beyin
claude plugin install omnibase@omnibase-marketplace --scope user
```

Komutlar: `/omnibase:beyin`, `/omnibase:karar`, `/omnibase:checkpoint`, `/omnibase:soru` ve otomatik `SessionStart` / `PreCompact` hook'ları.

## Antigravity Eklentisi
`antigravity-plugin/omnibase/` klasörü `plugin.json`, `mcp_config.json`, `rules/AGENTS.md` ve `skills/omnibase-code-memory/SKILL.md` ile hazır gelir.

## Codex
Uygulamada **Kod Projeleri → Araç Kurulumu → Bu Projeye Kur** düğmesi projeye `.codex/config.toml` (MCP sunucusu) ve `.codex/hooks.json` (otomatik bağlam, daralma öncesi kayıt, canlı indeks) yazar. Codex bu dosyaları yalnızca proje güvenilir olarak işaretlendikten sonra okur; hook'ların çalışması için Codex CLI'da `/hooks` ile onaylanmaları gerekir. `~/.codex/config.toml` dosyasına dokunulmaz.

## Tarayıcı Eklentisi (Chrome / Edge)
1. `chrome://extensions` (veya `edge://extensions`) adresini açın.
2. **Geliştirici Modu**'nu etkinleştirin ve **Paketlenmemiş öğe yükle** ile `extension/` klasörünü seçin.
