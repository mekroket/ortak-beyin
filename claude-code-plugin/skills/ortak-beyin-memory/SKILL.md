---
name: ortak-beyin-memory
description: Token-tasarruflu 3 katmanlı yerel kod hafızası protokolü. Claude Code ve Antigravity arasında tek ortak proje hafızası paylaşmak, bağlam daralmasında (compaction) bilgi kaybetmemek ve gereksiz dosya okuma tokenlarını azaltmak için kullan.
---

# Ortak Beyin — 3 Katmanlı Token-Tasarruflu Kod Hafızası

Bu çalışma ortamı yerel **Ortak Beyin** MCP sunucusuna bağlıdır. Amaç: **az token harcayarak yüksek proje netliği** sağlamak.

## 1. Katmanlı Erişim Kuralı (Token Dengesi)
1. **Katman 0 — Proje Kapsülü (`code_get_brief`)**: Görev başında veya bağlam daralması (compaction) sonrası tüm repoyu tarama; `code_get_brief` ile ~400–600 tokenlik aktif odak, son checkpoint, kısıtlar ve sembol işaretçilerini al.
2. **Katman 1 — Sembol Haritası (`code_search_symbols`)**: Bir özelliği veya hatayı ararken dosyaları tek tek açmak yerine önce `code_search_symbols` ile ilgili `dosya:satır` konumlarını bul.
3. **Katman 2 — Hedefli Satır Dilimi (`code_read_slice`)**: 1000+ satırlık dosyaların tamamını okumak yerine yalnızca gerekli 40–100 satırlık dilimi oku.

## 2. Soru Sorma & Karar Koruma
- Kullanıcıya tekrarlayan mimari soru sormadan önce `code_ask_memory` ile geçmiş kararları ve önceki soru-cevapları kontrol et.
- Kullanıcının proje geçmişiyle birlikte karar vermesi gereken soruları `code_ask_user` ile Ortak Beyin uygulamasına iletebilirsin.
- Yeni bir mimari karar, değişmez kısıt veya önemli hata çözümü çıktığında hemen `code_log_decision` çağır.
- Uzun bir görev tamamlandığında veya bağlam dolmaya yaklaştığında `code_save_checkpoint` ile özet bırak.
