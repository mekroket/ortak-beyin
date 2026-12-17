# OmniBase — Hosting & Mobil PWA Kurulum Rehberi

OmniBase hem **yerelde (SQLite + Vault)** hem de **kendi hostinginde (cPanel Node.js + MySQL + Mobil PWA)** çalışacak şekilde yapılandırılmıştır.

> **Güvenlik Notu:** Gerçek veritabanı şifreleriniz ve `.env` dosyaları `.gitignore` ile korunur ve **asla GitHub'a gönderilmez**. GitHub reposunda yalnızca boş şablon olan `.env.example` bulunur.

---

## 1. Lokal Kullanım (Test & Masaüstü)
Bilgisayarınızda `.env` dosyası `DB_MODE=sqlite` ile çalışır. Hiçbir ek ayar gerekmeden:
```bash
npm start
# veya testler için:
npm test
```
Adres: `http://127.0.0.1:3847`

---

## 2. cPanel Hosting Kurulumu (Node.js + MySQL)

1. **Dosyaları Yükle / Git Clone:**
   - cPanel → **Git Version Control** (veya Dosya Yöneticisi) ile `https://github.com/mekroket/ortak-beyin.git` reposunu örneğin `/home/oguz241/omnibase` klasörüne çekin.
2. **`.env` Dosyasını Yükle:**
   - Bilgisayarınızdaki git-dışı `.env.hosting` dosyasını hostingdeki proje klasörüne **`.env`** adıyla yükleyin (içinde `DB_MODE=mysql`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD` ve `OMNIBASE_AUTH_PASSWORD` hazır).
3. **cPanel → Setup Node.js App:**
   - **Node.js version:** `22.x` veya `24.x` (Node 22.13+ önerilir)
   - **Application mode:** `Production`
   - **Application root:** `omnibase`
   - **Application URL:** örn. `omnibase.alanadiniz.com` (HTTPS/SSL aktif olmalı)
   - **Application startup file:** `app.js`
   - **Create** dedikten sonra **Run NPM Install** butonuna basın (`mysql2` paketini kurar), ardından **Restart** yapın.
4. **Doğrulama:**
   - `https://omnibase.alanadiniz.com/api/health` adresini açın. `storage.connected: true` ve `authRequired: true` görmelisiniz.
   - Uygulama açıldığında şifre ekranı (`OMNIBASE_AUTH_PASSWORD`) sizi karşılar; tablolar (`ob_notes`, `ob_projects`, `ob_facts`, `ob_conversations`, `ob_code_decisions`, `ob_code_checkpoints`) MySQL'de otomatik oluşturulur.

---

## 3. Telefona PWA Olarak Kurma (iOS & Android)
- **Android (Chrome):** `https://omnibase.alanadiniz.com` adresini açın → sağ üst menü → **Uygulamayı yükle / Ana ekrana ekle**.
- **iPhone (Safari):** Adresi açın → **Paylaş** ikonu → **Ana Ekrana Ekle**.
- Uygulama tam ekran, alt gezinme çubuklu ve çekmeceli mobil arayüzle yerel uygulama gibi açılır.
