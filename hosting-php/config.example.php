<?php
declare(strict_types=1);

/**
 * OmniBase Cloud Configuration Template (Multi-User SaaS + Google OAuth)
 * Bu dosyayı "config.php" adıyla kopyalayıp kendi bilgilerinizi girin.
 * config.php dosyası .gitignore ile korunur, ASLA GitHub'a göndermeyin.
 */
return [
    'domain' => 'omnibase.com.tr',
    'base_url' => 'https://omnibase.com.tr',
    'db' => [
        'host' => 'localhost',
        'port' => 3306,
        'name' => 'your_cpanel_db_name',
        'user' => 'your_cpanel_db_user',
        'pass' => 'your_db_password',
    ],
    // Kurucu (owner) hesabı varsayılan bilgileri (ilk geçişte mevcut verileri sahiplenir)
    'owner_email' => 'admin@omnibase.com.tr',
    'owner_name' => 'OmniBase Owner',
    'auth_password_hash' => '', // php -r "echo password_hash('SIFRE', PASSWORD_BCRYPT);"
    'sync_token' => 'change-me-long-random-sync-token',
    'session_secret' => 'change-me-random-session-secret',

    // Google ile Giriş (Google Cloud Console -> OAuth 2.0 Client ID)
    // Authorized redirect URI: https://omnibase.com.tr/api.php?route=auth/google-callback
    'google_client_id' => '',
    'google_client_secret' => '',
];
