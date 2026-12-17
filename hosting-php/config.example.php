<?php
declare(strict_types=1);

/**
 * OmniBase Cloud Configuration Template (PHP + MySQL)
 * Bu dosyayı "config.php" adıyla kopyalayıp kendi bilgilerinizi girin.
 * config.php dosyası .gitignore ile korunur, ASLA GitHub'a göndermeyin.
 *
 * Şifre hash üretmek için (PHP 8):
 *   php -r "echo password_hash('GUCLU_SIFRENIZ', PASSWORD_BCRYPT);"
 */
return [
    'domain' => 'omnibase.com.tr',
    'db' => [
        'host' => 'localhost',
        'port' => 3306,
        'name' => 'your_cpanel_db_name',
        'user' => 'your_cpanel_db_user',
        'pass' => 'your_db_password',
    ],
    // Önerilen: bcrypt veya Argon2id hash (düz metin şifre yerine)
    'auth_password_hash' => '',
    // Opsiyonel: Google Authenticator / Authy TOTP 2FA (Base32 gizli anahtar, boşsa kapalı)
    'totp_secret' => '',
    // Bilgisayarındaki lokal OmniBase ile senkronizasyon için gizli Bearer anahtarı
    'sync_token' => 'change-me-long-random-sync-token',
    // IP rate-limit ve oturum pepper anahtarı
    'session_secret' => 'change-me-random-session-secret',
];
