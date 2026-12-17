---
description: Önce OmniBase hafızasından düşük tokenle cevap arar; kullanıcı kararı gerekiyorsa soruyu OmniBase uygulamasına iletir.
---

Soru: `$ARGUMENTS`

Adımlar:
1. Önce `code_ask_memory` MCP aracını bu soruyla çağır (`maxTokens: 550`). Eğer geçmiş kararlarda, checkpoint'lerde veya kod haritasında net yanıt varsa kullanıcıyı yormadan doğrudan yanıtla.
2. Eğer kullanıcının mimari/ürün tercihi vermesi gerekiyorsa, `code_ask_user` MCP aracını kullanarak soruyu OmniBase uygulamasındaki **Kod Projeleri → Sorular & Köprü** sekmesine gönder (`sourceTool: "claude-code"`).
3. Kullanıcıya dönen `questionId` bilgisini ve soruyu OmniBase uygulamasından (geçmiş kararlarla yan yana) yanıtlayabileceğini kısaca bildir.
