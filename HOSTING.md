# OmniBase — Lokal Ana Beyin + omnibase.com.tr Bulut Yedekleme & Mobil PWA

OmniBase hibrit bir mimariyle çalışır:
- **Bilgisayarında (Lokal — Ana Motor):** Hızlı, internetsiz çalışır; Claude Code, Antigravity MCP, tarayıcı eklentisi (ChatGPT/Gemini/Claude) ve yerel kod projesi indeksleyicisi tam güçle çalışır.
- **Hostinginde (`https://omnibase.com.tr` — PHP + MySQL):** Paylaşımlı cPanel hostingde **Node.js gerekmeden** çalışır. Bilgisayarındaki tüm notları, sohbetleri, hafızayı ve kod kararlarını HTTPS üzerinden `MySQL` veritabanına otomatik yedekler ve telefondan şifreli **Mobil PWA** olarak erişmeni sağlar.

> **Güvenlik Notu:** Gerçek şifrelerin bulunduğu `.env` ve `hosting-php/config.php` dosyaları `.gitignore` ile korunur ve **asla GitHub'a gönderilmez**.

---

## 1. omnibase.com.tr Hosting Kurulumu (3 Dakika — Node.js Gerekmez)

1. **Dosyaları Yükle:**
   - cPanel → **Dosya Yöneticisi (File Manager)** → `omnibase.com.tr` kök dizinine (genelde `public_html/`) gir.
   - Bilgisayarındaki **`hosting-php/`** klasörünün içindeki **tüm dosyaları** (`.htaccess`, `api.php`, `config.php`, `index.html`, `app.js`, `styles.css`, `manifest.json`, `sw.js` ve ikonlar) bu dizine yükle.
   - *(Not: `.htaccess` gizli dosyadır; cPanel Dosya Yöneticisi sağ üstten **Ayarlar → Gizli Dosyaları Göster** açık olsun.)*
2. **Bağlantıyı Doğrula:**
   - Tarayıcıdan `https://omnibase.com.tr/api.php?route=health` adresini aç.
   - `"ok": true, "dbConnected": true` gördüğünde MySQL bağlantısı ve tüm tablolar (`ob_notes`, `ob_projects`, `ob_facts`, `ob_conversations`, `ob_code_decisions`, `ob_code_checkpoints`) otomatik kurulmuş demektir.
3. **İlk Yedeklemeyi Başlat:**
   - Bilgisayarındaki lokal OmniBase uygulamasını aç (`http://127.0.0.1:3847`).
   - **AI Bağlantısı & Uygulama** sekmesinde **Bulut Yedekleme & Mobil Erişim (omnibase.com.tr)** kartında **Şimdi Senkronize Et** butonuna bas.
   - Bundan sonra yaptığın her değişiklik otomatik olarak `omnibase.com.tr` üzerine yedeklenir!

---

## 2. Telefona PWA Olarak Kurma (iOS & Android)

- **Android (Chrome):** `https://omnibase.com.tr` adresini aç → giriş şifreni gir → sağ üst menü → **Uygulamayı yükle / Ana ekrana ekle**.
- **iPhone (Safari):** `https://omnibase.com.tr` adresini aç → giriş yap → **Paylaş** → **Ana Ekrana Ekle**.
- Telefondan eklediğin notlar ve hafıza kayıtları, bilgisayarında **Şimdi Senkronize Et** veya **Buluttan Çek** dediğinde yerel `vault/` klasörüne otomatik çekilir.

---

## 3. Yeni Bilgisayarda Geri Yükleme
1. Repoyu klonla: `git clone https://github.com/mekroket/ortak-beyin.git`
2. `npm start` ile yerelde çalıştır.
3. **AI Bağlantısı & Uygulama** → **Bulut Yedekleme** bölümüne `https://omnibase.com.tr/api.php` ve `sync_token` değerini girip **Buluttan Çek** butonuna bas — tüm notların, sohbetlerin ve hafızan saniyeler içinde geri yüklenir.
