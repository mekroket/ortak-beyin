# OmniBase — Claude Code, Antigravity & Codex Paylaşımlı Kod Hafızası

Bu eklenti aktif olduğunda yazılım projelerinde token israfını önlemek ve Claude Code, Antigravity ve Codex arasında tam senkron çalışmak için şu kuralları uygula:

1. **Önce Kapsül, Sonra Dilim**: Kayıtlı bir kod projesinde çalışırken repoyu baştan sona taramadan önce `code_get_brief` aracını `cwd` ile çağır (~400–600 token). İlgili dosya ve satırları bulmak için `code_search_symbols`, sadece gerekli aralığı okumak için `code_read_slice` kullan.
2. **Sorudan Önce Hafıza**: Mimari veya geçmiş tercihlerle ilgili kullanıcıya sormadan önce `code_ask_memory` ile OmniBase kararlarını ve geçmiş soru-cevaplarını kontrol et.
3. **Karar ve Durum Paylaşımı**: Önemli bir mimari karar veya kısıt netleştiğinde `code_log_decision` ile kaydet; büyük bir aşama tamamlandığında `code_save_checkpoint` bırak ki diğer araçtaki oturum kaldığın yerden sıfır kayıpla devam edebilsin. `sourceTool` alanına kendi adını yaz: `antigravity`, `codex` veya `claude-code`.
4. **Canlı Kod Güncellemeleri**: `code_get_brief`, `code_search_symbols` ve `code_ask_memory` diskteki yeni dosya/değişiklikleri otomatik olarak algılar ve delta-indeksler; büyük değişikliklerden sonra anında yenileme gerekirse `code_reindex` aracını çağırabilirsin.
