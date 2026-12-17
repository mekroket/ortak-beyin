# OmniBase

ChatGPT (Free), Gemini (Pro), Claude (Pro), **Claude Code** ve **Antigravity** için %100 ücretsiz, sıfır npm bağımlılıklı, Obsidian uyumlu ortak hafıza ve token-tasarruflu kod projesi belleği sistemi.

## Özellikler
- **Tek Beyin (SQLite FTS5 + Obsidian Markdown Vault):** Tüm notlar, projeler, yapay zeka sohbetleri ve öğrenilen kalıcı bilgiler `vault/` ve `data/brain.sqlite` üzerinde saklanır.
- **Bilgi Grafiği (Knowledge Graph):** Çakışmasız dünya-uzayı fizik yerleşimi, nokta ızgarası, yönlü bağlantılar, filtreler ve komşu düğüm gezintisi.
- **Kod Projeleri (Claude Code & Antigravity):** 3 katmanlı token-tasarruflu kod hafızası (`~400–700 token` proje kapsülü, yerel FTS5 sembol haritası, en fazla 120 satırlık hedef dilim okuma, mimari kararlar, `PreCompact` checkpoint kayıtları ve Soru & Bağlam Köprüsü).
- **Tarayıcı Eklentisi (MV3):** `chatgpt.com`, `gemini.google.com` ve `claude.ai` sohbetlerini tek tıkla OmniBase'e kaydeder ve bağlam paketini enjekte eder.
- **MCP Sunucusu (Stdio & HTTP):** 12 araç (`brain_*` ve `code_*`) ile Claude Code, Claude Desktop ve Antigravity doğrudan OmniBase'e bağlanır.

## Hızlı Başlangıç
Node.js 24+ (yerleşik `node:sqlite` ile, ek paket kurulumu gerekmez):

```bash
npm start
# veya
node --no-warnings server/index.js
```

Uygulama adresi: `http://127.0.0.1:3847`

### Testleri Çalıştırma
```bash
node --no-warnings --test tests/brain.test.js tests/ui.test.js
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
