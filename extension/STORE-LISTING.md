# Chrome Web Mağazası Yayın Rehberi

Bu dosya, OmniBase tarayıcı eklentisini Chrome Web Mağazası'na göndermek için
gereken her şeyi tek yerde toplar. Mağaza formundaki alanlar aşağıdaki sırayla
doldurulabilir. Bu dosya paketin içine girmez.

## 1. Paketi hazırla

```bash
npm run build:extension
```

Çıktı: `dist/OmniBase-Extension-<sürüm>.zip` (manifest.json arşivin kökünde).
Her yeni yüklemede `extension/manifest.json` içindeki `version` değerini
artırın; mağaza aynı sürümü ikinci kez kabul etmez.

## 2. Geliştirici hesabı (bir kez)

1. https://chrome.google.com/webstore/devconsole adresine Google hesabınızla girin.
2. Tek seferlik kayıt ücretini ödeyin ve geliştirici sözleşmesini onaylayın.
3. Yayıncı adı olarak "OmniBase" yazın ve iletişim e-postasını doğrulayın.

## 3. Mağaza girişi (Store listing)

**Kategori:** Verimlilik (Productivity) · **Dil:** Türkçe (isteğe bağlı İngilizce ek dil)

### Türkçe

- **Ad:** OmniBase — ChatGPT, Gemini, Claude Auto-Sync Bridge
- **Kısa açıklama (en fazla 132 karakter):**
  ChatGPT, Gemini ve Claude sohbetlerini otomatik olarak bilgisayarındaki OmniBase hafızasına kaydeder.
- **Ayrıntılı açıklama:**

  OmniBase, kullandığın tüm yapay zekalar için tek ve kalıcı bir hafızadır. Bu eklenti,
  ChatGPT, Gemini ve Claude'daki sohbetlerini bilgisayarında çalışan OmniBase
  uygulamasına aktarır; böylece bir araçta anlattığını diğerinde tekrar anlatmak
  zorunda kalmazsın.

  Neler yapar:
  • Açık sohbetlerini ve geçmiş sohbetlerini düzenli aralıklarla yerel hafızana kaydeder.
  • Yeni bir sohbete geçerken hafızanı ve proje özetini tek tıkla mesaj kutusuna ekler.
  • İstersen yazdığın mesaja hafızandaki ilgili bilgileri otomatik ekler (menüden kapatılabilir).

  Gizlilik:
  • Eklenti yalnızca chatgpt.com, claude.ai ve gemini.google.com sayfalarında çalışır.
  • Okunan sohbetler yalnızca bilgisayarındaki OmniBase uygulamasına (127.0.0.1) gider;
    eklenti hiçbir uzak sunucuya veri göndermez.
  • Şifre ve API anahtarı gibi gizli bilgiler hafıza eklemelerinden çıkarılır.

  Gereksinim: Ücretsiz OmniBase masaüstü uygulaması (https://omnibase.com.tr).

### English

- **Summary (max 132 characters):**
  Automatically saves your ChatGPT, Gemini and Claude chats into the OmniBase memory on your own computer.
- **Description:**

  OmniBase is one persistent memory for all the AIs you use. This extension copies your
  ChatGPT, Gemini and Claude chats into the OmniBase app running on your computer, so
  you never have to repeat yourself when you switch tools.

  What it does:
  • Regularly saves your open and past chats to your local memory.
  • Adds your memory and project summary to a new chat in one click.
  • Optionally adds relevant facts from your memory to the message you send (can be turned off in the menu).

  Privacy:
  • Runs only on chatgpt.com, claude.ai and gemini.google.com.
  • Chats are sent only to the OmniBase app on your computer (127.0.0.1); the extension
    sends no data to any remote server.
  • Passwords, API keys and similar secrets are removed from memory additions.

  Requires the free OmniBase desktop app (https://omnibase.com.tr).

### Görseller

| Alan | Boyut | Kaynak |
| --- | --- | --- |
| Mağaza simgesi | 128×128 PNG | `extension/icons/icon-128.png` |
| Ekran görüntüsü (en az 1, en fazla 5) | 1280×800 veya 640×400 | Hazırlanması gerekiyor (öneriler aşağıda) |
| Küçük tanıtım görseli | 440×280 | Hazırlanması gerekiyor |

Ekran görüntüsü önerileri:
1. Eklenti menüsü açıkken ChatGPT sayfası (senkron durumu görünür).
2. OmniBase uygulamasında Sohbetler ekranı (aktarılan sohbetler listesi).
3. Yeni sohbete bağlam paketinin eklendiği an.

Tanıtım görseli: koyu zemin (#070708), OmniBase logosu ve "Tüm yapay zekaların için tek kalıcı beyin" yazısı.

## 4. Gizlilik uygulamaları (Privacy practices)

**Tek amaç (Single purpose):**
ChatGPT, Gemini ve Claude sohbetlerini kullanıcının bilgisayarında çalışan OmniBase
hafıza uygulamasına kaydetmek ve bu hafızayı yeni sohbetlerde kullanılabilir kılmak.

**İzin gerekçeleri:**

| İzin | Gerekçe |
| --- | --- |
| `storage` | Senkron ayarlarını ve son senkron durumunu saklamak için. |
| `scripting` | Eklenti kurulduğunda veya güncellendiğinde, zaten açık olan ChatGPT/Claude/Gemini sekmelerine içerik betiğini yeniden yüklemek için. |
| `tabs` | Açık yapay zeka sekmelerini bulmak, geçmiş senkronu için yapay zeka sitesini arka planda açmak ve hesap eşleştirme sayfasını açmak için. |
| `alarms` | Sohbetleri düzenli aralıklarla arka planda senkronlamak için. |
| `127.0.0.1:3847`, `localhost:3847` | Kullanıcının bilgisayarındaki OmniBase uygulamasına sohbetleri kaydetmek ve hafızayı okumak için. |
| `chatgpt.com`, `chat.openai.com`, `claude.ai`, `gemini.google.com` | Bu sitelerdeki sohbetleri okumak ve mesaj kutusuna hafıza eklemek için. |
| `omnibase.com.tr` | **Şu an kullanılmıyor** — aşağıdaki nota bakın. |

**Uzak kod (Remote code):** Hayır. Tüm kod paketin içindedir.

**Veri kullanımı — işaretlenecek kategoriler:**
- Kişisel iletişimler (sohbet mesajları)
- Web sitesi içeriği (sohbet sayfalarındaki metin)

**Onaylanacak beyanlar:** Veriler üçüncü taraflara satılmaz; eklentinin tek amacı dışında
kullanılmaz; kredi değerlendirmesi veya borç verme amacıyla kullanılmaz.

**Gizlilik politikası URL'si:** https://omnibase.com.tr/gizlilik.html
(Bölüm 2 eklentiyi anlatır.)

## 5. Göndermeden önce karar verilecekler

- **`https://omnibase.com.tr/*` izni:** Eklenti bu adrese hiç istek göndermiyor; eşleştirme
  sayfasını açmak için bu izin gerekmez. Mağaza incelemesi gereksiz izinleri reddedebilir.
  Kaldırmak için `extension/manifest.json` ve `tests/ui.test.js` (UI 5 testi) birlikte
  güncellenmelidir.
- **Ad:** Adda ChatGPT, Gemini ve Claude marka adlarının geçmesi incelemede sorun
  çıkarabilir. Daha güvenli bir alternatif: "OmniBase — AI Chat Memory Sync" (marka adları
  açıklamada kalır).
- **Arayüz dili:** Eklenti menüsü şu an yalnızca Türkçe.
