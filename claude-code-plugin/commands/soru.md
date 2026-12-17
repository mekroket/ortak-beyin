---
description: Önce Ortak Beyin hafızasından düşük tokenle cevap arar; kullanıcı kararı gerekiyorsa soruyu Ortak Beyin uygulamasına iletir.
---

Soru: `$ARGUMENTS`

Adımlar:
1. Önce `code_ask_memory` MCP aracını bu soruyla çağır (`maxTokens: 550`). Eğer geçmiş kararlarda, checkpoint'lerde veya kod haritasında net yanıt varsa kullanıcıyı yormadan doğrudan yanıtla.
2. Eğer kullanıcının mimari/ürün tercihi vermesi gerekiyorsa, `code_ask_user` MCP aracını kullanarak soruyu Ortak Beyin uygulamasındaki **Kod Projeleri → Sorular & Köprü** sekmesine gönder (`sourceTool: "claude-code"`).
3. Kullanıcıya dönen `questionId` bilgisini ve soruyu Ortak Beyin uygulamasından (geçmiş kararlarla yan yana) yanıtlayabileceğini kısaca bildir.
