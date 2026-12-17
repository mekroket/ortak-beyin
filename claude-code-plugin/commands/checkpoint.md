---
description: Bağlam daralması veya oturum bitimi öncesi kompakt ilerleme kaydı (checkpoint) oluşturur.
---

Şu ana kadarki ilerlemeyi `code_save_checkpoint` MCP aracıyla Ortak Beyin'e kaydet.

Ek not: `$ARGUMENTS`

Şunları kısa ve net doldur:
- `summary`: 1-2 cümlelik durum özeti
- `completed`: Tamamlanan işler (en fazla 5 madde)
- `nextSteps`: Kaldığımız yerden devam etmek için net sonraki adımlar (en fazla 5 madde)
- `changedFiles`: Değiştirilen önemli dosyalar
- `openBlockers`: Varsa açık risk veya engeller
- `sourceTool`: `"claude-code"`, `triggerKind`: `"milestone"`
