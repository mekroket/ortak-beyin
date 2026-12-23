# OmniBase — Lokal Ana Beyin + omnibase.com.tr Bulut Yedekleme & Mobil PWA

OmniBase hibrit bir mimariyle çalışır:
- **Bilgisayarında (Lokal — Ana Motor):** Hızlı, internetsiz çalışır; Claude Code, Antigravity MCP, tarayıcı eklentisi (ChatGPT/Gemini/Claude) ve yerel kod projesi indeksleyicisi tam güçle çalışır.
- **Hostinginde (`https://omnibase.com.tr` — PHP + MySQL):** Paylaşımlı cPanel hostingde **Node.js gerekmeden** çalışır. Bilgisayarındaki tüm notları, sohbetleri, hafızayı ve kod kararlarını HTTPS üzerinden `MySQL` veritabanına otomatik yedekler ve telefondan şifreli **Mobil PWA** olarak erişmeni sağlar.

> **Güvenlik Notu:** Gerçek şifrelerin bulunduğu `.env` ve `hosting-php/config.php` dosyaları `.gitignore` ile korunur ve **asla GitHub'a gönderilmez**.

---

## 1. omnibase.com.tr Hosting Kurulumu — GitHub'tan Otomatik Güncelleme (cPanel Git)

Repoda hazır bulunan **`.cpanel.yml`** sayesinde her güncellemede dosya yüklemeden tek tıkla GitHub'tan yayın alabilirsiniz (yalnızca `hosting-php/` dosyalarını `~/omnibase.com.tr/` içine kopyalar, şifrelerin olduğu `config.php` dosyasına dokunmaz):

1. **cPanel → Git™ Version Control → Create:**
   - **Clone a Repository:** Açık
   - **Clone URL:** `https://github.com/mekroket/ortak-beyin.git`
   - **Repository Path:** `/home/oguz241/repositories/omnibase`
   - **Repository Name:** `omnibase`
   - **Create** butonuna bas.
2. **İlk Yayın (Deploy):**
   - Oluşturduğun repo satırında **Manage → Pull or Deploy** sekmesine gir.
   - **Update from Remote** ardından **Deploy HEAD Commit** butonuna bas.
   - `.cpanel.yml` tüm `hosting-php/` dosyalarını (`.htaccess`, `api.php`, PWA ve ikonlar dahil) otomatik olarak `~/omnibase.com.tr/` klasörüne kopyalar.
3. **Sadece 1 Kerelik `config.php` Yüklemesi:**
   - Güvenlik nedeniyle GitHub'da şifre bulunmaz. Bilgisayarındaki **`hosting-php/config.php`** dosyasını yalnızca bir kez cPanel Dosya Yöneticisi ile `~/omnibase.com.tr/config.php` konumuna yükle.
   - Sonraki tüm güncellemelerde sadece **Update from Remote → Deploy HEAD Commit** demen yeterli; `config.php` hiç silinmez veya üzerine yazılmaz!
4. **Bağlantıyı Doğrula:**
   - Tarayıcıdan `https://omnibase.com.tr/api.php?route=health` adresini aç.
   - `"ok": true, "dbConnected": true` gördüğünde MySQL bağlantısı ve tüm tablolar (`ob_notes`, `ob_projects`, `ob_facts`, `ob_conversations`, `ob_code_decisions`, `ob_code_checkpoints`) otomatik kurulmuş demektir.
5. **İlk Yedeklemeyi Başlat:**
   - Bilgisayarındaki lokal OmniBase uygulamasını aç (`http://127.0.0.1:3847`).
   - **AI Bağlantısı & Uygulama** sekmesinde **Bulut Yedekleme & Mobil Erişim (omnibase.com.tr)** kartında **Şimdi Senkronize Et** butonuna bas.
   - Bundan sonra yaptığın her değişiklik otomatik olarak `omnibase.com.tr` üzerine yedeklenir!

### Yönetici Paneli (`https://omnibase.com.tr/admin`)

1. cPanel Dosya Yöneticisi ile `~/omnibase.com.tr/config.php` dosyasını aç ve `return [` satırının altına kendi Google adresini ekle:
   ```php
   'admin_emails' => ['adin@gmail.com'],
   ```
2. Sitede **Google ile Devam Et** ile o hesaptan giriş yap, panel kendiliğinden açılır. Bu hesapta web kasası yerine her zaman `/admin` açılır; masaüstü eşitlemesi etkilenmez.

- Adres yalnızca Google ile giriş yapılmışsa geçerlidir; e-posta/şifre ile açılan hesaplar yönetici sayılmaz.
- Panel yalnızca sayıları ve hesap bilgilerini gösterir; not, sohbet ve hafıza içerikleri görünmez.
- Listeye bir adres eklediğinde owner hesabının ortak şifresi (`auth_password`) kalıcı olarak kapanır; açık owner oturumları da sonlanır. Sync token çalışmaya devam eder.
- Diğer yöneticileri panelden ekleyebilirsin. Onlar normal kullanıcıları yönetebilir ama ayarları ve yönetici yetkilerini değiştiremez.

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
