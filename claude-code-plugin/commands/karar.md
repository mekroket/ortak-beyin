---
description: Mimari kararı, değişmez kısıtı veya çözülen hata dersini Ortak Beyin hafızasına kaydeder.
---

Kullanıcının ilettiği veya bu oturumda netleşen kararı `code_log_decision` MCP aracıyla Ortak Beyin'e kaydet.

Girdi: `$ARGUMENTS`

Kurallar:
- `kind` olarak uygun olanı seç: `karar` | `kisit` | `mimari` | `hata-cozumu`.
- `title` kısa ve taraması kolay olsun (maks. 90 karakter).
- `rationale` 1-2 cümlede gerekçeyi ve kaçınılacak hatayı özetlesin.
- İlgili dosyaları `files` dizisine ekle, `sourceTool: "claude-code"` gönder.
- Böylece hem Claude Code hem Antigravity sonraki oturumlarda bu kararı düşük tokenle hatırlar.
