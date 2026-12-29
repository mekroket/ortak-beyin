---
name: omnibase-code-memory
description: OmniBase token-tasarruflu kod projesi hafızası. Claude Code, Antigravity ve Codex arasında aynı SQLite + Obsidian Vault hafızasını paylaşmak, bağlam daralmasını önlemek ve az tokenle doğru satırlara ulaşmak için kullan.
---

# OmniBase Kod Hafızası (Antigravity + Claude Code + Codex)

## Token-Dengeli İş Akışı
1. **Oturum / Görev Başı**: `code_get_brief({ cwd, query })` ile aktif odak, son checkpoint, kısıtlar ve sembol işaretçilerini al.
2. **Hedefli Keşif**: `code_search_symbols({ cwd, query })` ile ilgili `dosya:satır` referanslarını bul; gerekiyorsa `code_read_slice` ile en fazla 120 satırlık hedef aralığı oku.
3. **Soru Köprüsü**: Belirsiz mimari konularda önce `code_ask_memory` sorgula; hâlâ kullanıcı kararı gerekiyorsa `code_ask_user({ cwd, question, contextHint, sourceTool })` (`sourceTool`: `antigravity`, `codex` veya `claude-code`) ile OmniBase uygulamasına gönder.
4. **Senkronizasyon**: Kararları `code_log_decision`, aşama özetlerini `code_save_checkpoint` ile kaydederek diğer araçların oturumlarıyla tek ortak beyin paylaş.
