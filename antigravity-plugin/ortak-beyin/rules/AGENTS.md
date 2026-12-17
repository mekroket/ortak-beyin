# Ortak Beyin — Claude Code & Antigravity Paylaşımlı Kod Hafızası

Bu eklenti aktif olduğunda yazılım projelerinde token israfını önlemek ve Claude Code ile tam senkron çalışmak için şu kuralları uygula:

1. **Önce Kapsül, Sonra Dilim**: Kayıtlı bir kod projesinde çalışırken repoyu baştan sona taramadan önce `code_get_brief` aracını `cwd` ile çağır (~400–600 token). İlgili dosya ve satırları bulmak için `code_search_symbols`, sadece gerekli aralığı okumak için `code_read_slice` kullan.
2. **Sorudan Önce Hafıza**: Mimari veya geçmiş tercihlerle ilgili kullanıcıya sormadan önce `code_ask_memory` ile Ortak Beyin kararlarını ve geçmiş soru-cevaplarını kontrol et.
3. **Karar ve Durum Paylaşımı**: Önemli bir mimari karar veya kısıt netleştiğinde `code_log_decision(..., sourceTool: "antigravity")` ile kaydet; büyük bir aşama tamamlandığında `code_save_checkpoint(..., sourceTool: "antigravity")` bırak ki Claude Code oturumu kaldığın yerden sıfır kayıpla devam edebilsin.
