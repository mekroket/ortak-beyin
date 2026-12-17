---
description: Ortak Beyin'den aktif kod projesinin düşük tokenli özet kapsülünü getirir.
---

`code_get_brief` MCP aracını mevcut çalışma klasörü (`cwd`) ve kullanıcının verdiği ek odak (`$ARGUMENTS`) ile çağır.

Kurallar:
- Tüm kaynak dosyalarını baştan okuma; önce dönen kapsüldeki kararları, son checkpoint'i ve `dosya:satır` işaretçilerini incele.
- Ek kod incelemesi gerekiyorsa önce `code_search_symbols`, ardından sadece gereken satırlar için `code_read_slice` kullan.
- Özet bilgiyi kullanıcıya 4-6 madde halinde net ve kısa sun.
