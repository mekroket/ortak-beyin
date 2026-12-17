<?php
declare(strict_types=1);

/**
 * OmniBase Cloud Configuration Template (PHP + MySQL)
 * Bu dosyayı "config.php" adıyla kopyalayıp kendi bilgilerinizi girin.
 * config.php dosyası .gitignore ile korunur, ASLA GitHub'a göndermeyin.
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
    // Telefondan ve web'den https://omnibase.com.tr giriş şifresi
    'auth_password' => 'change-me-strong-password',
    // Bilgisayarındaki lokal OmniBase ile senkronizasyon için gizli Bearer anahtarı
    'sync_token' => 'change-me-long-random-sync-token',
    // Oturum çerezi imzalama anahtarı
    'session_secret' => 'change-me-random-session-secret',
];
