# OmniBase

ChatGPT (Free), Gemini (Pro), Claude (Pro), **Claude Code** ve **Antigravity** için %100 ücretsiz, sıfır npm bağımlılıklı, Obsidian uyumlu ortak hafıza ve token-tasarruflu kod projesi belleği sistemi.

## Özellikler
- **Tek Beyin (SQLite FTS5 + Obsidian Markdown Vault):** Tüm notlar, projeler, yapay zeka sohbetleri ve öğrenilen kalıcı bilgiler `vault/` ve `data/brain.sqlite` üzerinde saklanır.
- **Bilgi Grafiği (Knowledge Graph):** Çakışmasız dünya-uzayı fizik yerleşimi, nokta ızgarası, yönlü bağlantılar, filtreler ve komşu düğüm gezintisi.
- **Kod Projeleri (Claude Code & Antigravity):** 3 katmanlı token-tasarruflu kod hafızası (`~400–700 token` proje kapsülü, yerel FTS5 sembol haritası, en fazla 120 satırlık hedef dilim okuma, mimari kararlar, `PreCompact` checkpoint kayıtları ve Soru & Bağlam Köprüsü).
- **Tarayıcı Eklentisi (MV3):** `chatgpt.com`, `gemini.google.com` ve `claude.ai` sohbetlerini tek tıkla OmniBase'e kaydeder ve bağlam paketini enjekte eder.
- **MCP Sunucusu (Stdio & HTTP):** 12 araç (`brain_*` ve `code_*`) ile Claude Code, Claude Desktop ve Antigravity doğrudan OmniBase'e bağlanır.

## Hızlı Başlangıç (Windows & macOS)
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
`hosting-php/downloads/` içine `OmniBase-Windows.zip`, `OmniBase-macOS.zip` ve `manifest.json` üretir.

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

## Tarayıcı Eklentisi (Chrome / Edge)
1. `chrome://extensions` (veya `edge://extensions`) adresini açın.
2. **Geliştirici Modu**'nu etkinleştirin ve **Paketlenmemiş öğe yükle** ile `extension/` klasörünü seçin.
