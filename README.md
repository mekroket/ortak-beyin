# Ortak Beyin (CortexVault)

ChatGPT (Free), Gemini (Pro), Claude (Pro), **Claude Code** ve **Antigravity** için %100 ücretsiz, sıfır npm bağımlılıklı, yerel (local-first) ve Obsidian uyumlu ortak hafıza & kod projesi belleği sistemi.

## Özellikler
- **Tek Yerel Beyin (SQLite FTS5 + Obsidian Markdown Vault):** Tüm notlar, projeler, yapay zeka sohbetleri ve öğrenilen kalıcı bilgiler yerel `vault/` ve `data/brain.sqlite` üzerinde saklanır; bulut veya abonelik gerektirmez.
- **Bilgi Grafiği (Knowledge Graph):** Çakışmasız dünya-uzayı fizik yerleşimi, nokta ızgarası, yönlü bağlantılar, filtreler ve komşu düğüm gezintisi.
- **Kod Projeleri (Claude Code & Antigravity):** 3 katmanlı token-tasarruflu kod hafızası (`~400–700 token` proje kapsülü, yerel FTS5 sembol haritası, en fazla 120 satırlık hedef dilim okuma, mimari kararlar, `PreCompact` checkpoint kayıtları ve Soru & Bağlam Köprüsü).
- **Tarayıcı Eklentisi (MV3):** `chatgpt.com`, `gemini.google.com` ve `claude.ai` sohbetlerini tek tıkla yerel beyne kaydeder ve bağlam paketini enjekte eder.
- **MCP Sunucusu (Stdio & HTTP):** 12 araç (`brain_*` ve `code_*`) ile Claude Code, Claude Desktop ve Antigravity doğrudan yerel hafızaya bağlanır.

## Hızlı Başlangıç
Node.js 24+ (yerleşik `node:sqlite` ile, ek paket kurulumu gerekmez):

```bash
npm start
# veya
node --no-warnings server/index.js
```

Tarayıcıda veya masaüstü uygulama penceresinde açılır: `http://127.0.0.1:3847`

### Testleri Çalıştırma
```bash
node --no-warnings --test tests/brain.test.js tests/ui.test.js
```

## Claude Code Marketplace Kurulumu (Tüm Projeler)
```bash
claude plugin marketplace add "C:\path\to\ortak-beyin"
claude plugin install ortak-beyin@ortak-beyin-marketplace --scope user
```

Komutlar: `/ortak-beyin:beyin`, `/ortak-beyin:karar`, `/ortak-beyin:checkpoint`, `/ortak-beyin:soru` ve otomatik `SessionStart` / `PreCompact` hook'ları.

## Antigravity Eklentisi
`antigravity-plugin/ortak-beyin/` klasörü `plugin.json`, `mcp_config.json`, `rules/AGENTS.md` ve `skills/ortak-beyin-code-memory/SKILL.md` ile hazır gelir.

## Tarayıcı Eklentisi (Chrome / Edge)
1. `chrome://extensions` (veya `edge://extensions`) adresini açın.
2. **Geliştirici Modu**'nu etkinleştirin ve **Paketlenmemiş öğe yükle** ile `extension/` klasörünü seçin.
