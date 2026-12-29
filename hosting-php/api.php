<?php
declare(strict_types=1);

/**
 * OmniBase Cloud — Multi-User SaaS + Google OAuth 2.0 + Per-User Isolated Vault & Sync API
 *
 * Security controls:
 *  - Full multi-tenant isolation: every note, project, fact, chat, decision, checkpoint,
 *    session, and audit log is scoped strictly to user_id
 *  - Email + Password registration/login (PASSWORD_BCRYPT) + Google OAuth 2.0 (state CSRF protected)
 *  - Per-user personal Sync Token (Bearer auth) for pairing local desktop OmniBase
 *  - Server-side revocable sessions in MySQL (ob_sessions, SHA-256 hashed 256-bit token)
 *  - HttpOnly + Secure + SameSite=Lax cookie (Lax required for Google OAuth redirect return)
 *  - Per-session CSRF token validation (X-CSRF-Token) + Same-Origin check on mutating requests
 *  - IP-based brute-force rate limiting & 15-minute lockout (ob_auth_attempts), also for new accounts
 *  - Admin panel routes (admin/*) need a web session of an admin; they return counts and account data, never content
 *  - Linking Google to an unverified e-mail account revokes the old password, token and sessions
 */

header_remove('X-Powered-By');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: strict-origin-when-cross-origin');

// Public OS-specific desktop installer downloads (strict allowlist, no DB required)
$earlyRoute = trim((string) ($_GET['route'] ?? ''), '/');
$earlyMethod = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($earlyRoute === 'download' && ($earlyMethod === 'GET' || $earlyMethod === 'HEAD')) {
    $rawPlatform = strtolower(trim((string) ($_GET['platform'] ?? $_GET['os'] ?? '')));
    $downloadMap = [
        'windows' => 'OmniBase-Setup.exe',
        'win'     => 'OmniBase-Setup.exe',
        'mac'     => 'OmniBase-macOS.zip',
        'macos'   => 'OmniBase-macOS.zip',
        'darwin'  => 'OmniBase-macOS.zip',
    ];
    if (!isset($downloadMap[$rawPlatform])) {
        header('Content-Type: application/json; charset=utf-8');
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'Geçersiz platform. Desteklenenler: windows, mac']);
        exit;
    }
    $filename = $downloadMap[$rawPlatform];
    $filePath = __DIR__ . '/downloads/' . $filename;
    if (!is_file($filePath) || !is_readable($filePath)) {
        header('Content-Type: application/json; charset=utf-8');
        http_response_code(404);
        echo json_encode(['ok' => false, 'error' => 'İndirme paketi henüz hazır değil']);
        exit;
    }
    $size = filesize($filePath);
    $isExe = substr($filename, -4) === '.exe';
    header('Content-Type: ' . ($isExe ? 'application/vnd.microsoft.portable-executable' : 'application/zip'));
    header('Content-Disposition: attachment; filename="' . $filename . '"');
    header('X-Content-Type-Options: nosniff');
    header('Content-Length: ' . (string) $size);
    header('Cache-Control: public, max-age=300');
    header('X-Robots-Tag: noindex');
    if ($earlyMethod === 'HEAD') {
        exit;
    }
    if (function_exists('ob_get_level')) {
        while (ob_get_level() > 0) {
            ob_end_clean();
        }
    }
    readfile($filePath);
    exit;
}

$configFile = __DIR__ . '/config.php';
if (!is_file($configFile)) {
    header('Content-Type: application/json; charset=utf-8');
    http_response_code(503);
    echo json_encode(['ok' => false, 'error' => 'Sunucu yapılandırması eksik']);
    exit;
}

$config = require $configFile;
$cookieName = 'omnibase_cloud_session';
$oauthStateCookie = 'omnibase_oauth_state';
$pairCtxCookie = 'omnibase_pair_ctx';
$sessionTtl = 60 * 60 * 24 * 14; // 14 days
$maxAttempts = 5;
$lockoutSeconds = 15 * 60; // 15 minutes
$maxRegistrations = 10; // attempts per IP within the same window

$route = trim((string) ($_GET['route'] ?? 'health'), '/');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$baseUrl = rtrim((string) ($config['base_url'] ?? ('https://' . ($config['domain'] ?? 'omnibase.com.tr'))), '/');

// CORS for local OmniBase desktop app (127.0.0.1 / localhost) & own domain
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$hostHeader = preg_replace('/:\d+$/', '', (string) ($_SERVER['HTTP_HOST'] ?? ''));
if ($origin !== '') {
    $isLocal = (bool) preg_match('/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i', $origin);
    $originHost = (string) (parse_url($origin, PHP_URL_HOST) ?: '');
    $isSameDomain = $originHost !== '' && strcasecmp($originHost, $hostHeader) === 0;
    if ($isLocal || $isSameDomain) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Access-Control-Allow-Credentials: true');
        header('Vary: Origin');
    } else {
        header('Content-Type: application/json; charset=utf-8');
        http_response_code(403);
        echo json_encode(['ok' => false, 'error' => 'İzin verilmeyen Origin']);
        exit;
    }
}
header('Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type, Authorization, X-CSRF-Token');

if ($method === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function sendJson(int $status, array $payload): void
{
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate, private');
    header('Pragma: no-cache');
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function redirectTo(string $url): void
{
    header('Cache-Control: no-store, no-cache, must-revalidate, private');
    header('Location: ' . $url, true, 302);
    exit;
}

function readJsonBody(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') return [];
    if (strlen($raw) > 32 * 1024 * 1024) {
        sendJson(413, ['ok' => false, 'error' => 'İstek boyutu çok büyük']);
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : [];
}

function getClientIp(): string
{
    return (string) ($_SERVER['REMOTE_ADDR'] ?? '0.0.0.0');
}

function maskIp(string $ip): string
{
    if (strpos($ip, ':') !== false) {
        return implode(':', array_slice(explode(':', $ip), 0, 3)) . ':****';
    }
    $parts = explode('.', $ip);
    return count($parts) === 4 ? ($parts[0] . '.' . $parts[1] . '.*.*') : 'masked';
}

/** The example values in config.example.php are public, so they must never work as a secret. */
function isExampleSecret(string $value): bool
{
    return stripos(trim($value), 'change-me') === 0;
}

function hashSecret(string $value, array $config): string
{
    $pepper = (string) ($config['session_secret'] ?? $config['sync_token'] ?? 'omnibase');
    return hash_hmac('sha256', $value, $pepper);
}

function getBearerToken(): string
{
    $hdr = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if ($hdr === '' && function_exists('apache_request_headers')) {
        foreach (apache_request_headers() as $k => $v) {
            if (strtolower($k) === 'authorization') {
                $hdr = (string) $v;
                break;
            }
        }
    }
    return stripos($hdr, 'Bearer ') === 0 ? trim(substr($hdr, 7)) : '';
}

function isHttpsRequest(): bool
{
    return (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
}

function setCookieSafe(string $name, string $value, int $expires, string $sameSite = 'Lax'): void
{
    setcookie($name, $value, [
        'expires' => $expires,
        'path' => '/',
        'secure' => isHttpsRequest(),
        'httponly' => true,
        'samesite' => $sameSite,
    ]);
}

function normalizeRelPath(string $relPath): string
{
    $cleaned = ltrim(str_replace('\\', '/', trim($relPath)), '/');
    if ($cleaned === '' || strpos($cleaned, "\0") !== false) {
        sendJson(400, ['ok' => false, 'error' => 'Geçersiz dosya yolu']);
    }
    $parts = array_values(array_filter(explode('/', $cleaned), fn($p) => $p !== '' && $p !== '.'));
    foreach ($parts as $p) {
        if ($p === '..' || strlen($p) > 180) {
            sendJson(400, ['ok' => false, 'error' => 'Geçersiz dosya yolu']);
        }
    }
    return implode('/', $parts);
}

function columnExists(PDO $pdo, string $table, string $column): bool
{
    $stmt = $pdo->prepare('SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?');
    $stmt->execute([$table, $column]);
    return ((int) $stmt->fetchColumn()) > 0;
}

function connectDb(array $dbConfig, array $config): PDO
{
    $dsn = sprintf(
        'mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4',
        $dbConfig['host'] ?? 'localhost',
        (int) ($dbConfig['port'] ?? 3306),
        $dbConfig['name'] ?? ''
    );
    $pdo = new PDO($dsn, (string) ($dbConfig['user'] ?? ''), (string) ($dbConfig['pass'] ?? ''), [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]);
    ensureSchema($pdo, $config);
    return $pdo;
}

function ensureSchema(PDO $pdo, array $config): void
{
    $ddls = [
        "CREATE TABLE IF NOT EXISTS ob_users (
            id VARCHAR(64) NOT NULL PRIMARY KEY,
            email VARCHAR(255) NOT NULL UNIQUE,
            name VARCHAR(160) NOT NULL,
            avatar_url VARCHAR(512) NULL,
            password_hash VARCHAR(255) NULL,
            google_sub VARCHAR(191) NULL UNIQUE,
            sync_token VARCHAR(128) NOT NULL UNIQUE,
            role VARCHAR(32) NOT NULL DEFAULT 'user',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_projects (
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            slug VARCHAR(191) NOT NULL,
            name VARCHAR(255) NOT NULL,
            description TEXT NULL,
            keywords_json TEXT NULL,
            status VARCHAR(64) NOT NULL DEFAULT 'active',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            PRIMARY KEY (user_id, slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_notes (
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            rel_path VARCHAR(512) NOT NULL,
            title VARCHAR(512) NOT NULL,
            project_slug VARCHAR(191) NULL,
            content LONGTEXT NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            content_hash VARCHAR(64) NOT NULL,
            PRIMARY KEY (user_id, rel_path),
            INDEX idx_ob_notes_user_proj (user_id, project_slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_facts (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            category VARCHAR(128) NOT NULL,
            fact_key VARCHAR(255) NOT NULL,
            value TEXT NOT NULL,
            project_slug VARCHAR(191) NULL,
            source_ai VARCHAR(64) NOT NULL,
            confidence DOUBLE NOT NULL DEFAULT 0.85,
            status VARCHAR(32) NOT NULL DEFAULT 'active',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_facts_user (user_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_conversations (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            external_id VARCHAR(255) NULL,
            source_ai VARCHAR(64) NOT NULL,
            title VARCHAR(512) NOT NULL,
            project_slug VARCHAR(191) NULL,
            summary TEXT NULL,
            messages_json LONGTEXT NOT NULL,
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_conv_user (user_id, updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_code_decisions (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            project_slug VARCHAR(191) NOT NULL,
            kind VARCHAR(64) NOT NULL,
            title VARCHAR(512) NOT NULL,
            rationale TEXT NOT NULL,
            files_json TEXT NULL,
            source_tool VARCHAR(64) NULL,
            status VARCHAR(32) NOT NULL DEFAULT 'active',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_cd_user (user_id, project_slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_code_checkpoints (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            project_slug VARCHAR(191) NOT NULL,
            summary TEXT NOT NULL,
            completed_json TEXT NULL,
            next_steps_json TEXT NULL,
            changed_files_json TEXT NULL,
            open_blockers_json TEXT NULL,
            source_tool VARCHAR(64) NULL,
            trigger_kind VARCHAR(64) NULL,
            created_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_cc_user (user_id, project_slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        // What was deleted and when, so a device that has not heard of it yet cannot bring it back
        "CREATE TABLE IF NOT EXISTS ob_deletions (
            user_id VARCHAR(64) NOT NULL,
            kind VARCHAR(32) NOT NULL,
            item_id VARCHAR(512) NOT NULL,
            deleted_at VARCHAR(64) NOT NULL,
            PRIMARY KEY (user_id, kind, item_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_sync_meta (
            meta_key VARCHAR(191) NOT NULL PRIMARY KEY,
            meta_value TEXT NOT NULL,
            updated_at VARCHAR(64) NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_sessions (
            token_hash CHAR(64) NOT NULL PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            csrf_token CHAR(64) NOT NULL,
            ip_masked VARCHAR(64) NOT NULL,
            ua_summary VARCHAR(160) NOT NULL,
            created_at INT NOT NULL,
            last_seen_at INT NOT NULL,
            expires_at INT NOT NULL,
            INDEX idx_ob_sess_user (user_id),
            INDEX idx_ob_sess_exp (expires_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_auth_attempts (
            ip_hash CHAR(64) NOT NULL PRIMARY KEY,
            fail_count INT NOT NULL DEFAULT 0,
            first_fail_at INT NOT NULL,
            locked_until INT NOT NULL DEFAULT 0
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_audit_log (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL DEFAULT 'owner',
            event_type VARCHAR(64) NOT NULL,
            ip_masked VARCHAR(64) NOT NULL,
            ua_summary VARCHAR(160) NOT NULL,
            detail VARCHAR(255) NULL,
            created_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_audit_user (user_id, id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    ];
    foreach ($ddls as $sql) {
        $pdo->exec($sql);
    }

    // Safe online migration for pre-existing single-user tables (preserves all owner data!)
    $tablesNeedingUserId = [
        'ob_projects', 'ob_notes', 'ob_facts', 'ob_conversations',
        'ob_code_decisions', 'ob_code_checkpoints', 'ob_sessions', 'ob_audit_log',
    ];
    foreach ($tablesNeedingUserId as $tbl) {
        if (!columnExists($pdo, $tbl, 'user_id')) {
            $pdo->exec("ALTER TABLE {$tbl} ADD COLUMN user_id VARCHAR(64) NOT NULL DEFAULT 'owner'");
            if ($tbl === 'ob_projects') {
                $pdo->exec('ALTER TABLE ob_projects DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, slug)');
            } elseif ($tbl === 'ob_notes') {
                $pdo->exec('ALTER TABLE ob_notes DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, rel_path)');
            }
        }
    }

    // Account status and last activity, for the admin panel
    if (!columnExists($pdo, 'ob_users', 'last_active_at')) {
        $pdo->exec("ALTER TABLE ob_users
            ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'active',
            ADD COLUMN last_active_at INT NOT NULL DEFAULT 0");
        $upd = $pdo->prepare('UPDATE ob_users SET last_active_at = ? WHERE id = ?');
        $pushes = $pdo->query("SELECT meta_key, meta_value FROM ob_sync_meta WHERE meta_key LIKE 'last\\_push\\_at:%'")->fetchAll();
        foreach ($pushes as $row) {
            $upd->execute([(int) isoToSeconds((string) $row['meta_value']), substr((string) $row['meta_key'], strlen('last_push_at:'))]);
        }
    }

    // Ensure default owner account exists so existing synced data and local sync_token keep working seamlessly
    // Once a Google head admin is set in config.php, the shared owner password stops working everywhere
    $ownerPasswordOff = array_filter((array) ($config['admin_emails'] ?? [])) !== []
        && !empty($config['google_client_id']) && !empty($config['google_client_secret']);
    $owner = $pdo->query("SELECT id, password_hash FROM ob_users WHERE id = 'owner' LIMIT 1")->fetch();
    if ($owner && $ownerPasswordOff && $owner['password_hash'] !== null) {
        $pdo->exec("UPDATE ob_users SET password_hash = NULL WHERE id = 'owner'");
        $pdo->exec("DELETE FROM ob_sessions WHERE user_id = 'owner'");
    }
    if (!$owner) {
        $nowIso = gmdate('Y-m-d\TH:i:s\Z');
        $ownerEmail = strtolower(trim((string) ($config['owner_email'] ?? 'admin@omnibase.com.tr')));
        $ownerName = trim((string) ($config['owner_name'] ?? 'OmniBase Owner'));
        $ownerSyncToken = trim((string) ($config['sync_token'] ?? ''));
        if (strlen($ownerSyncToken) < 24 || isExampleSecret($ownerSyncToken)) {
            $ownerSyncToken = 'ob_sync_' . bin2hex(random_bytes(20));
        }
        $pwHash = trim((string) ($config['auth_password_hash'] ?? ''));
        if ($pwHash === '' && !empty($config['auth_password'])) {
            $pwHash = password_hash((string) $config['auth_password'], PASSWORD_BCRYPT);
        }
        if ($ownerPasswordOff) $pwHash = '';
        $pdo->prepare(
            "INSERT IGNORE INTO ob_users (id, email, name, password_hash, sync_token, role, created_at, updated_at)
             VALUES ('owner', ?, ?, ?, ?, 'owner', ?, ?)"
        )->execute([$ownerEmail, $ownerName, $pwHash !== '' ? $pwHash : null, $ownerSyncToken, $nowIso, $nowIso]);
    }
}

/** ISO time to seconds with fractions; 0 when it cannot be read. */
function isoToSeconds(string $value): float
{
    if (trim($value) === '') return 0.0;
    try {
        return (float) (new DateTimeImmutable($value))->format('U.u');
    } catch (Throwable $e) {
        return 0.0;
    }
}

function rememberDeletion(PDO $pdo, string $userId, string $kind, string $itemId, string $deletedAt): void
{
    $pdo->prepare(
        'INSERT INTO ob_deletions (user_id, kind, item_id, deleted_at) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE deleted_at = GREATEST(deleted_at, VALUES(deleted_at))'
    )->execute([$userId, $kind, $itemId, $deletedAt]);
}

function forgetDeletion(PDO $pdo, string $userId, string $kind, string $itemId): void
{
    $pdo->prepare('DELETE FROM ob_deletions WHERE user_id = ? AND kind = ? AND item_id = ?')
        ->execute([$userId, $kind, $itemId]);
}

/** Row id in the shared tables: every account but the owner's is prefixed, so accounts cannot collide. */
function scopedId(string $userId, string $rawId): string
{
    $clean = (string) preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', $rawId);
    return $userId === 'owner' ? $clean : ($userId . ':' . $clean);
}

/** Keeps the first row for each id once the account prefix is ignored (newest first in all callers). */
function uniqueByCleanId(array $rows): array
{
    $seen = [];
    $out = [];
    foreach ($rows as $row) {
        $clean = (string) preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', (string) $row['id']);
        if (isset($seen[$clean])) continue;
        $seen[$clean] = true;
        $out[] = $row;
    }
    return $out;
}

function logAudit(PDO $pdo, string $userId, string $eventType, string $detail = ''): void
{
    $ipMasked = maskIp(getClientIp());
    $ua = substr(preg_replace('/[\r\n\t]+/', ' ', (string) ($_SERVER['HTTP_USER_AGENT'] ?? 'unknown')), 0, 155);
    $pdo->prepare(
        'INSERT INTO ob_audit_log (user_id, event_type, ip_masked, ua_summary, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )->execute([$userId, $eventType, $ipMasked, $ua, substr($detail, 0, 250), gmdate('Y-m-d\TH:i:s\Z')]);
}

function createUserSession(PDO $pdo, string $userId, string $cookieName, int $sessionTtl): array
{
    $now = time();
    $rawToken = bin2hex(random_bytes(32));
    $tokenHash = hash('sha256', $rawToken);
    $csrfToken = bin2hex(random_bytes(32));
    $expiresAt = $now + $sessionTtl;
    $ua = substr(preg_replace('/[\r\n\t]+/', ' ', (string) ($_SERVER['HTTP_USER_AGENT'] ?? 'unknown')), 0, 155);

    $pdo->prepare(
        'INSERT INTO ob_sessions (token_hash, user_id, csrf_token, ip_masked, ua_summary, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )->execute([$tokenHash, $userId, $csrfToken, maskIp(getClientIp()), $ua, $now, $now, $expiresAt]);

    setCookieSafe($cookieName, $rawToken, $expiresAt, 'Lax');
    return ['csrfToken' => $csrfToken, 'sessionHash' => $tokenHash];
}

/**
 * 0: normal user, 1: admin (made one in the panel), 2: head admin (the owner account, or an address in
 * admin_emails of config.php). An address counts only on a Google-linked account, because e-mail sign-up
 * does not prove who owns it.
 */
function adminLevel(array $user, array $config): int
{
    if (($user['id'] ?? '') === 'owner') return 2;
    if (empty($user['google_sub'])) return 0;
    $heads = array_map(fn($e) => strtolower(trim((string) $e)), (array) ($config['admin_emails'] ?? []));
    if (in_array(strtolower((string) $user['email']), array_filter($heads), true)) return 2;
    return ($user['role'] ?? '') === 'admin' ? 1 : 0;
}

/** Site-wide settings that head admins change in the panel. */
function loadAppSettings(PDO $pdo): array
{
    $raw = $pdo->query("SELECT meta_value FROM ob_sync_meta WHERE meta_key = 'app:settings'")->fetchColumn();
    $saved = $raw ? json_decode((string) $raw, true) : null;
    return array_merge(['registrationOpen' => true, 'announcement' => ''], is_array($saved) ? $saved : []);
}

/** Notes that the account is in use, at most once every five minutes. */
function touchLastActive(PDO $pdo, array $user): void
{
    if ((int) $user['last_active_at'] > time() - 300) return;
    $pdo->prepare('UPDATE ob_users SET last_active_at = ? WHERE id = ?')->execute([time(), $user['id']]);
}

function getAuthContext(PDO $pdo, string $cookieName): array
{
    $suspended = ['authenticated' => false, 'suspended' => true, 'mode' => 'none', 'user' => null, 'csrfToken' => null, 'sessionHash' => null];

    // 1. Per-user Bearer sync token (Local OmniBase desktop sync)
    $bearer = getBearerToken();
    if ($bearer !== '' && strlen($bearer) >= 16 && !isExampleSecret($bearer)) {
        $stmt = $pdo->prepare('SELECT id, email, name, avatar_url, sync_token, role, google_sub, status, last_active_at FROM ob_users WHERE sync_token = ? LIMIT 1');
        $stmt->execute([$bearer]);
        $user = $stmt->fetch();
        if ($user) {
            if ($user['status'] === 'suspended') return $suspended;
            touchLastActive($pdo, $user);
            return ['authenticated' => true, 'mode' => 'bearer', 'user' => $user, 'csrfToken' => null, 'sessionHash' => null];
        }
    }

    // 2. Server-side revocable session cookie
    $cookie = (string) ($_COOKIE[$cookieName] ?? '');
    if ($cookie !== '' && strlen($cookie) >= 32) {
        $tokenHash = hash('sha256', $cookie);
        $stmt = $pdo->prepare(
            'SELECT s.token_hash, s.csrf_token, s.expires_at, u.id, u.email, u.name, u.avatar_url, u.sync_token, u.role, u.google_sub, u.status, u.last_active_at
             FROM ob_sessions s
             INNER JOIN ob_users u ON u.id = s.user_id
             WHERE s.token_hash = ? LIMIT 1'
        );
        $stmt->execute([$tokenHash]);
        $row = $stmt->fetch();
        if ($row && (int) $row['expires_at'] > time()) {
            if ($row['status'] === 'suspended') return $suspended;
            touchLastActive($pdo, $row);
            $pdo->prepare('UPDATE ob_sessions SET last_seen_at = ? WHERE token_hash = ?')->execute([time(), $tokenHash]);
            return [
                'authenticated' => true,
                'mode' => 'cookie',
                'user' => [
                    'id' => $row['id'],
                    'email' => $row['email'],
                    'name' => $row['name'],
                    'avatar_url' => $row['avatar_url'],
                    'sync_token' => $row['sync_token'],
                    'role' => $row['role'],
                    'google_sub' => $row['google_sub'],
                ],
                'csrfToken' => (string) $row['csrf_token'],
                'sessionHash' => $tokenHash,
            ];
        }
    }

    return ['authenticated' => false, 'mode' => 'none', 'user' => null, 'csrfToken' => null, 'sessionHash' => null];
}

function enforceCsrfIfCookie(array $auth, string $hostHeader): void
{
    if ($auth['mode'] !== 'cookie') return;
    $origin = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
    if ($origin !== '') {
        $originHost = (string) (parse_url($origin, PHP_URL_HOST) ?: '');
        if ($originHost === '' || strcasecmp($originHost, $hostHeader) !== 0) {
            sendJson(403, ['ok' => false, 'error' => 'CSRF koruma engeli']);
        }
    }
    $clientCsrf = (string) ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? '');
    $expectedCsrf = (string) ($auth['csrfToken'] ?? '');
    if ($clientCsrf === '' || $expectedCsrf === '' || !hash_equals($expectedCsrf, $clientCsrf)) {
        sendJson(403, ['ok' => false, 'error' => 'Geçersiz CSRF anahtarı, sayfayı yenileyin']);
    }
}

function httpPostForm(string $url, array $fields): array
{
    $body = http_build_query($fields);
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $body,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 12,
            CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded'],
        ]);
        $resp = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        return ['status' => $code, 'data' => json_decode((string) $resp, true) ?: []];
    }
    $ctx = stream_context_create([
        'http' => [
            'method' => 'POST',
            'header' => "Content-Type: application/x-www-form-urlencoded\r\n",
            'content' => $body,
            'timeout' => 12,
            'ignore_errors' => true,
        ],
    ]);
    $resp = @file_get_contents($url, false, $ctx);
    return ['status' => $resp !== false ? 200 : 500, 'data' => json_decode((string) $resp, true) ?: []];
}

function httpGetJson(string $url, array $headers = []): array
{
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 12,
            CURLOPT_HTTPHEADER => $headers,
        ]);
        $resp = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        return ['status' => $code, 'data' => json_decode((string) $resp, true) ?: []];
    }
    $ctx = stream_context_create([
        'http' => [
            'method' => 'GET',
            'header' => implode("\r\n", $headers) . "\r\n",
            'timeout' => 12,
            'ignore_errors' => true,
        ],
    ]);
    $resp = @file_get_contents($url, false, $ctx);
    return ['status' => $resp !== false ? 200 : 500, 'data' => json_decode((string) $resp, true) ?: []];
}

try {
    $pdo = connectDb($config['db'] ?? [], $config);
    $pdo->prepare('DELETE FROM ob_sessions WHERE expires_at < ?')->execute([time()]);

    $googleClientId = trim((string) ($config['google_client_id'] ?? ''));
    $googleClientSecret = trim((string) ($config['google_client_secret'] ?? ''));
    $googleEnabled = ($googleClientId !== '' && $googleClientSecret !== '');

    if ($route === 'health' && $method === 'GET') {
        $pdo->query('SELECT 1');
        sendJson(200, [
            'ok' => true,
            'name' => 'OmniBase Cloud',
            'dbConnected' => true,
            'authRequired' => true,
            'googleEnabled' => $googleEnabled,
        ]);
    }

    $auth = getAuthContext($pdo, $cookieName);

    if ($route === 'auth/status' && $method === 'GET') {
        $userSafe = $auth['user'] ? [
            'id' => $auth['user']['id'],
            'email' => $auth['user']['email'],
            'name' => $auth['user']['name'],
            'avatar_url' => $auth['user']['avatar_url'],
            'role' => $auth['user']['role'],
            // Lets the desktop app show whether the account is linked to Google
            'provider' => !empty($auth['user']['google_sub']) ? 'google' : 'email',
            'isAdmin' => $auth['mode'] === 'cookie' && adminLevel($auth['user'], $config) > 0,
            // The Google head admins of config.php only manage the site; the web vault sends them to /admin
            'adminOnly' => $auth['mode'] === 'cookie' && $auth['user']['id'] !== 'owner' && adminLevel($auth['user'], $config) === 2,
        ] : null;
        $appSettings = loadAppSettings($pdo);
        sendJson(200, [
            'ok' => true,
            'authRequired' => true,
            'authenticated' => $auth['authenticated'],
            'googleEnabled' => $googleEnabled,
            'csrfToken' => $auth['authenticated'] ? $auth['csrfToken'] : null,
            'user' => $userSafe,
            'registrationOpen' => $appSettings['registrationOpen'],
            'announcement' => $auth['authenticated'] ? $appSettings['announcement'] : '',
            'domain' => $config['domain'] ?? 'omnibase.com.tr',
        ]);
    }

    // -------------------------------------------------------------------------
    // DESKTOP 1-CLICK GOOGLE PAIRING (Localhost Callback — strictly 127.0.0.1)
    // -------------------------------------------------------------------------
    if ($route === 'auth/desktop-pair' && $method === 'GET') {
        $port = (int) ($_GET['port'] ?? 3847);
        $nonce = preg_replace('/[^a-fA-F0-9]/', '', (string) ($_GET['nonce'] ?? ''));
        if ($port < 1024 || $port > 65535 || strlen($nonce) < 16 || strlen($nonce) > 64) {
            sendJson(400, ['ok' => false, 'error' => 'Geçersiz masaüstü eşleştirme isteği']);
        }

        // If already signed in on omnibase.com.tr, redirect straight back to local app with personal token.
        // "Change Account" (switch=1) must ask first, or the same account would come back every time.
        $switchAccount = ($_GET['switch'] ?? '') === '1' && $googleEnabled;
        if (!$switchAccount && $auth['authenticated'] && $auth['user']) {
            $u = $auth['user'];
            $qs = http_build_query([
                'nonce' => $nonce,
                'token' => (string) $u['sync_token'],
                'email' => (string) $u['email'],
                'name' => (string) $u['name'],
            ]);
            logAudit($pdo, (string) $u['id'], 'desktop_paired', 'Yerel masaüstü uygulaması eşleştirildi');
            redirectTo("http://127.0.0.1:{$port}/api/cloud-sync/oauth-callback?{$qs}");
        }

        // Not signed in yet: save pairing context in HttpOnly cookie and send straight to Google OAuth
        $pairPayload = base64_encode(json_encode(['port' => $port, 'nonce' => $nonce]));
        setCookieSafe($pairCtxCookie, $pairPayload, time() + 600, 'Lax');
        if ($googleEnabled) {
            redirectTo($baseUrl . '/api.php?route=auth/google-start');
        }
        redirectTo($baseUrl . '/?pair=1');
    }

    // -------------------------------------------------------------------------
    // GOOGLE OAUTH 2.0 LOGIN FLOW
    // -------------------------------------------------------------------------
    if ($route === 'auth/google-start' && $method === 'GET') {
        if (!$googleEnabled) {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Google ile Giriş henüz sunucuda yapılandırılmadı. E-posta ile giriş yapabilirsiniz.'));
        }
        $state = bin2hex(random_bytes(24));
        setCookieSafe($oauthStateCookie, $state, time() + 600, 'Lax');
        $redirectUri = $baseUrl . '/api.php?route=auth/google-callback';
        $params = http_build_query([
            'client_id' => $googleClientId,
            'redirect_uri' => $redirectUri,
            'response_type' => 'code',
            'scope' => 'openid email profile',
            'state' => $state,
            'prompt' => 'select_account',
        ]);
        redirectTo('https://accounts.google.com/o/oauth2/v2/auth?' . $params);
    }

    if ($route === 'auth/google-callback' && $method === 'GET') {
        if (!$googleEnabled) {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Google OAuth kapalı'));
        }
        $expectedState = (string) ($_COOKIE[$oauthStateCookie] ?? '');
        $returnedState = (string) ($_GET['state'] ?? '');
        setCookieSafe($oauthStateCookie, '', time() - 3600, 'Lax');
        if ($expectedState === '' || $returnedState === '' || !hash_equals($expectedState, $returnedState)) {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Güvenlik doğrulaması başarısız (OAuth state)'));
        }
        $code = trim((string) ($_GET['code'] ?? ''));
        if ($code === '') {
            // Started from the desktop app: go back there instead of leaving the user on the website
            $pairCtx = json_decode((string) base64_decode((string) ($_COOKIE[$pairCtxCookie] ?? ''), true), true);
            $pairPort = (int) ($pairCtx['port'] ?? 0);
            $pairNonce = preg_replace('/[^a-fA-F0-9]/', '', (string) ($pairCtx['nonce'] ?? ''));
            if ($pairPort >= 1024 && $pairPort <= 65535 && strlen($pairNonce) >= 16) {
                setCookieSafe($pairCtxCookie, '', time() - 3600, 'Lax');
                redirectTo("http://127.0.0.1:{$pairPort}/api/cloud-sync/oauth-callback?" . http_build_query(['nonce' => $pairNonce, 'cancelled' => '1']));
            }
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Google girişi iptal edildi'));
        }

        $redirectUri = $baseUrl . '/api.php?route=auth/google-callback';
        $tokenResp = httpPostForm('https://oauth2.googleapis.com/token', [
            'code' => $code,
            'client_id' => $googleClientId,
            'client_secret' => $googleClientSecret,
            'redirect_uri' => $redirectUri,
            'grant_type' => 'authorization_code',
        ]);
        $accessToken = (string) ($tokenResp['data']['access_token'] ?? '');
        if ($accessToken === '') {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Google token alınamadı'));
        }

        $profileResp = httpGetJson('https://openidconnect.googleapis.com/v1/userinfo', [
            'Authorization: Bearer ' . $accessToken,
        ]);
        $profile = $profileResp['data'];
        $googleSub = (string) ($profile['sub'] ?? '');
        $email = strtolower(trim((string) ($profile['email'] ?? '')));
        $emailVerified = !empty($profile['email_verified']);
        $name = trim((string) ($profile['name'] ?? explode('@', $email)[0]));
        $avatar = (string) ($profile['picture'] ?? '');

        if ($googleSub === '' || $email === '' || !$emailVerified) {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Doğrulanmış Google e-posta hesabı alınamadı'));
        }

        // Find by Google account id, then by verified email, or create a brand-new isolated user account
        $stmt = $pdo->prepare('SELECT id, google_sub, status FROM ob_users WHERE google_sub = ? LIMIT 1');
        $stmt->execute([$googleSub]);
        $existing = $stmt->fetch();
        if (!$existing) {
            $stmt = $pdo->prepare('SELECT id, google_sub, status FROM ob_users WHERE email = ? LIMIT 1');
            $stmt->execute([$email]);
            $existing = $stmt->fetch();
            if ($existing && !empty($existing['google_sub'])) {
                redirectTo($baseUrl . '/?auth_error=' . urlencode('Bu e-posta başka bir Google hesabına bağlı'));
            }
        }
        $nowIso = gmdate('Y-m-d\TH:i:s\Z');
        if ($existing && $existing['status'] === 'suspended') {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Hesabın askıya alındı. Destek: destek@omnibase.com.tr'));
        }
        if (!$existing && !loadAppSettings($pdo)['registrationOpen']) {
            redirectTo($baseUrl . '/?auth_error=' . urlencode('Yeni kayıtlar şu an kapalı'));
        }

        if ($existing) {
            $userId = (string) $existing['id'];
            if (empty($existing['google_sub']) && $userId !== 'owner') {
                // Sign-up does not verify e-mail addresses, so someone else may have opened this account
                // first. Google has now proven who owns the address: lock out every earlier credential.
                $pdo->prepare('UPDATE ob_users SET password_hash = NULL, sync_token = ? WHERE id = ?')
                    ->execute(['ob_sync_' . bin2hex(random_bytes(20)), $userId]);
                $pdo->prepare('DELETE FROM ob_sessions WHERE user_id = ?')->execute([$userId]);
                logAudit($pdo, $userId, 'google_linked', 'Google bağlandı; eski şifre, sync token ve oturumlar iptal edildi');
            }
            $pdo->prepare('UPDATE ob_users SET google_sub = ?, name = ?, avatar_url = ?, updated_at = ? WHERE id = ?')
                ->execute([$googleSub, $name, $avatar ?: null, $nowIso, $userId]);
        } else {
            $userId = 'usr_' . bin2hex(random_bytes(10));
            $syncToken = 'ob_sync_' . bin2hex(random_bytes(20));
            $pdo->prepare(
                "INSERT INTO ob_users (id, email, name, avatar_url, password_hash, google_sub, sync_token, role, created_at, updated_at)
                 VALUES (?, ?, ?, ?, NULL, ?, ?, 'user', ?, ?)"
            )->execute([$userId, $email, $name, $avatar ?: null, $googleSub, $syncToken, $nowIso, $nowIso]);
        }

        createUserSession($pdo, $userId, $cookieName, $sessionTtl);
        logAudit($pdo, $userId, 'google_login', 'Google OAuth ile giriş yapıldı');

        // Complete pending Desktop 1-Click Pairing if initiated from local OmniBase
        $pairRaw = (string) ($_COOKIE[$pairCtxCookie] ?? '');
        if ($pairRaw !== '') {
            setCookieSafe($pairCtxCookie, '', time() - 3600, 'Lax');
            $pairCtx = json_decode((string) base64_decode($pairRaw, true), true);
            $pairPort = (int) ($pairCtx['port'] ?? 0);
            $pairNonce = preg_replace('/[^a-fA-F0-9]/', '', (string) ($pairCtx['nonce'] ?? ''));
            if ($pairPort >= 1024 && $pairPort <= 65535 && strlen($pairNonce) >= 16) {
                $tokRow = $pdo->prepare('SELECT sync_token, email, name FROM ob_users WHERE id = ? LIMIT 1');
                $tokRow->execute([$userId]);
                $u = $tokRow->fetch();
                if ($u) {
                    $qs = http_build_query([
                        'nonce' => $pairNonce,
                        'token' => (string) $u['sync_token'],
                        'email' => (string) $u['email'],
                        'name' => (string) $u['name'],
                    ]);
                    logAudit($pdo, $userId, 'desktop_paired', 'Google girişi sonrası masaüstü eşleştirildi');
                    redirectTo("http://127.0.0.1:{$pairPort}/api/cloud-sync/oauth-callback?{$qs}");
                }
            }
        }

        $aStmt = $pdo->prepare('SELECT id, email, google_sub, role FROM ob_users WHERE id = ?');
        $aStmt->execute([$userId]);
        redirectTo($baseUrl . (adminLevel($aStmt->fetch(), $config) > 0 ? '/admin' : '/app.html'));
    }

    // -------------------------------------------------------------------------
    // EMAIL + PASSWORD REGISTER & LOGIN (Rate-Limited)
    // -------------------------------------------------------------------------
    if ($route === 'auth/register' && $method === 'POST') {
        $now = time();
        $regHash = hashSecret('register:' . getClientIp(), $config);
        $pdo->prepare(
            'INSERT INTO ob_auth_attempts (ip_hash, fail_count, first_fail_at, locked_until) VALUES (?, 1, ?, 0)
             ON DUPLICATE KEY UPDATE
               fail_count = IF(first_fail_at < ?, 1, fail_count + 1),
               first_fail_at = IF(first_fail_at < ?, VALUES(first_fail_at), first_fail_at)'
        )->execute([$regHash, $now, $now - $lockoutSeconds, $now - $lockoutSeconds]);
        $regStmt = $pdo->prepare('SELECT fail_count FROM ob_auth_attempts WHERE ip_hash = ?');
        $regStmt->execute([$regHash]);
        if ((int) $regStmt->fetchColumn() > $maxRegistrations) {
            header('Retry-After: ' . $lockoutSeconds);
            sendJson(429, ['ok' => false, 'error' => 'Çok fazla kayıt denemesi. 15 dakika sonra tekrar deneyin.']);
        }

        if (!loadAppSettings($pdo)['registrationOpen']) {
            sendJson(403, ['ok' => false, 'error' => 'Yeni kayıtlar şu an kapalı', 'code' => 'registration-closed']);
        }

        $body = readJsonBody();
        $name = trim((string) ($body['name'] ?? ''));
        $email = strtolower(trim((string) ($body['email'] ?? '')));
        $password = (string) ($body['password'] ?? '');

        if ($name === '' || strlen($name) < 2 || strlen($name) > 100) {
            sendJson(400, ['ok' => false, 'error' => 'Ad Soyad en az 2 karakter olmalıdır']);
        }
        if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
            sendJson(400, ['ok' => false, 'error' => 'Geçerli bir e-posta adresi girin']);
        }
        if (strlen($password) < 8) {
            sendJson(400, ['ok' => false, 'error' => 'Şifre en az 8 karakter olmalıdır']);
        }

        $exists = $pdo->prepare('SELECT id FROM ob_users WHERE email = ? LIMIT 1');
        $exists->execute([$email]);
        if ($exists->fetch()) {
            sendJson(409, ['ok' => false, 'error' => 'Bu e-posta adresi zaten kayıtlı']);
        }

        $userId = 'usr_' . bin2hex(random_bytes(10));
        $syncToken = 'ob_sync_' . bin2hex(random_bytes(20));
        $pwHash = password_hash($password, PASSWORD_BCRYPT);
        $nowIso = gmdate('Y-m-d\TH:i:s\Z');

        $pdo->prepare(
            "INSERT INTO ob_users (id, email, name, password_hash, sync_token, role, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'user', ?, ?)"
        )->execute([$userId, $email, $name, $pwHash, $syncToken, $nowIso, $nowIso]);

        $sess = createUserSession($pdo, $userId, $cookieName, $sessionTtl);
        logAudit($pdo, $userId, 'register', 'Yeni OmniBase hesabı oluşturuldu');
        sendJson(200, ['ok' => true, 'authenticated' => true, 'csrfToken' => $sess['csrfToken']]);
    }

    if ($route === 'auth/login' && $method === 'POST') {
        $ipHash = hashSecret(getClientIp(), $config);
        $now = time();

        $attStmt = $pdo->prepare('SELECT fail_count, first_fail_at, locked_until FROM ob_auth_attempts WHERE ip_hash = ?');
        $attStmt->execute([$ipHash]);
        $att = $attStmt->fetch();
        if ($att && (int) $att['locked_until'] > $now) {
            $retryAfter = (int) $att['locked_until'] - $now;
            header('Retry-After: ' . $retryAfter);
            sendJson(429, ['ok' => false, 'error' => sprintf('Çok fazla hatalı deneme. %d dakika sonra tekrar deneyin.', (int) ceil($retryAfter / 60))]);
        }

        $body = readJsonBody();
        $email = strtolower(trim((string) ($body['email'] ?? '')));
        $pw = (string) ($body['password'] ?? '');

        $user = null;
        if ($email !== '') {
            $uStmt = $pdo->prepare('SELECT id, password_hash, status FROM ob_users WHERE email = ? LIMIT 1');
            $uStmt->execute([$email]);
            $user = $uStmt->fetch();
        } else {
            // Legacy single-password owner login fallback
            $user = $pdo->query("SELECT id, password_hash, status FROM ob_users WHERE id = 'owner' LIMIT 1")->fetch();
        }

        // Always spend the time of one check, so the answer time does not tell which addresses have an account
        $storedHash = $user && !empty($user['password_hash']) ? (string) $user['password_hash'] : '';
        $verified = password_verify($pw, $storedHash !== '' ? $storedHash : '$2y$10$usesomesillystringfore7hnbRJHxXVLeakoG8K30oukPsA.ztMG');
        $pwOk = $storedHash !== '' && $verified;
        if (!$pwOk) {
            usleep(350000);
            $failCount = ($att && ($now - (int) $att['first_fail_at']) < $lockoutSeconds) ? ((int) $att['fail_count'] + 1) : 1;
            $firstFail = ($att && ($now - (int) $att['first_fail_at']) < $lockoutSeconds) ? (int) $att['first_fail_at'] : $now;
            $lockedUntil = ($failCount >= $maxAttempts) ? ($now + $lockoutSeconds) : 0;

            $pdo->prepare(
                'INSERT INTO ob_auth_attempts (ip_hash, fail_count, first_fail_at, locked_until)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE fail_count = VALUES(fail_count), first_fail_at = VALUES(first_fail_at), locked_until = VALUES(locked_until)'
            )->execute([$ipHash, $failCount, $firstFail, $lockedUntil]);

            logAudit($pdo, $user ? (string) $user['id'] : 'owner', $lockedUntil > 0 ? 'login_lockout' : 'login_failed', 'Hatalı giriş denemesi');
            if ($lockedUntil > 0) {
                header('Retry-After: ' . $lockoutSeconds);
                sendJson(429, ['ok' => false, 'error' => '5 hatalı deneme nedeniyle IP 15 dakika kilitlendi.']);
            }
            sendJson(401, ['ok' => false, 'error' => 'E-posta veya şifre hatalı (Kalan deneme: ' . ($maxAttempts - $failCount) . ')']);
        }

        $pdo->prepare('DELETE FROM ob_auth_attempts WHERE ip_hash = ?')->execute([$ipHash]);
        $userId = (string) $user['id'];
        if ($user['status'] === 'suspended') {
            sendJson(403, ['ok' => false, 'error' => 'Hesabın askıya alındı. Destek: destek@omnibase.com.tr', 'code' => 'account-suspended']);
        }
        $sess = createUserSession($pdo, $userId, $cookieName, $sessionTtl);
        logAudit($pdo, $userId, 'login_success', 'E-posta/şifre ile oturum açıldı');
        sendJson(200, ['ok' => true, 'authenticated' => true, 'csrfToken' => $sess['csrfToken']]);
    }

    if ($route === 'auth/logout' && $method === 'POST') {
        if ($auth['authenticated'] && $auth['sessionHash']) {
            enforceCsrfIfCookie($auth, $hostHeader);
            $pdo->prepare('DELETE FROM ob_sessions WHERE token_hash = ?')->execute([$auth['sessionHash']]);
            logAudit($pdo, (string) $auth['user']['id'], 'logout', 'Oturum kapatıldı');
        }
        setCookieSafe($cookieName, '', time() - 3600, 'Lax');
        sendJson(200, ['ok' => true]);
    }

    // -------------------------------------------------------------------------
    // AUTHENTICATED TENANT-ISOLATED ROUTES
    // -------------------------------------------------------------------------
    if (!empty($auth['suspended'])) {
        sendJson(403, ['ok' => false, 'error' => 'Hesabın askıya alındı. Destek: destek@omnibase.com.tr', 'code' => 'account-suspended']);
    }
    if (!$auth['authenticated']) {
        sendJson(401, ['ok' => false, 'error' => 'Oturum gerekli', 'authRequired' => true]);
    }
    if (in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true)) {
        enforceCsrfIfCookie($auth, $hostHeader);
    }

    $userId = (string) $auth['user']['id'];
    $nowIso = gmdate('Y-m-d\TH:i:s\Z');
    // -------------------------------------------------------------------------
    // ADMIN PANEL (/admin): counts and account management. Never returns notes, chats or facts.
    // -------------------------------------------------------------------------
    if (strncmp($route, 'admin/', 6) === 0) {
        // A sync token lies on disk on every paired computer, so it is not enough here.
        $myLevel = $auth['mode'] === 'cookie' ? adminLevel($auth['user'], $config) : 0;
        if ($myLevel < 1) {
            sendJson(403, ['ok' => false, 'error' => 'Bu sayfa yalnızca yöneticiler içindir', 'code' => 'admin-only']);
        }
        $daysAgo = fn(int $days): string => gmdate('Y-m-d\TH:i:s\Z', time() - $days * 86400);

        $isoAt = fn($unix): ?string => (int) $unix > 0 ? gmdate('Y-m-d\TH:i:s\Z', (int) $unix) : null;
        $days = in_array((int) ($_GET['days'] ?? 30), [7, 30, 90], true) ? (int) ($_GET['days'] ?? 30) : 30;

        // [{day, count}] for every day of the period, days without rows included
        $countPerDay = function (string $table, string $column, int $days, string $where = '', array $args = []) use ($pdo): array {
            $stmt = $pdo->prepare(
                "SELECT LEFT($column, 10) AS day, COUNT(*) AS n FROM $table WHERE $column >= ?" . ($where !== '' ? " AND $where" : '') . " GROUP BY LEFT($column, 10)"
            );
            $stmt->execute([gmdate('Y-m-d', time() - ($days - 1) * 86400), ...$args]);
            $found = [];
            foreach ($stmt->fetchAll() as $row) $found[$row['day']] = (int) $row['n'];
            $series = [];
            for ($i = $days - 1; $i >= 0; $i--) {
                $day = gmdate('Y-m-d', time() - $i * 86400);
                $series[] = ['day' => $day, 'count' => $found[$day] ?? 0];
            }
            return $series;
        };
        $loginEvents = "event_type IN ('login_success', 'google_login')";

        // What each account stores, as counts and bytes. The content itself is never selected.
        $contentTables = [
            'notes' => ['ob_notes', 'LENGTH(content)'],
            'conversations' => ['ob_conversations', 'LENGTH(messages_json)'],
            'facts' => ['ob_facts', 'LENGTH(value)'],
            'projects' => ['ob_projects', "LENGTH(COALESCE(description, ''))"],
            'codeDecisions' => ['ob_code_decisions', 'LENGTH(rationale)'],
            'codeCheckpoints' => ['ob_code_checkpoints', 'LENGTH(summary)'],
        ];
        $describeUsers = function (array $rows) use ($pdo, $config, $contentTables, $myLevel, $userId, $isoAt): array {
            if (!$rows) return [];
            $ids = array_column($rows, 'id');
            $marks = implode(',', array_fill(0, count($ids), '?'));
            $usage = [];
            foreach ($contentTables as $key => [$table, $size]) {
                $gStmt = $pdo->prepare("SELECT user_id, COUNT(*) AS n, COALESCE(SUM($size), 0) AS bytes FROM $table WHERE user_id IN ($marks) GROUP BY user_id");
                $gStmt->execute($ids);
                foreach ($gStmt->fetchAll() as $g) $usage[$g['user_id']][$key] = ['count' => (int) $g['n'], 'bytes' => (int) $g['bytes']];
            }
            $mStmt = $pdo->prepare("SELECT meta_key, meta_value FROM ob_sync_meta WHERE meta_key IN ($marks, $marks)");
            $mStmt->execute([...array_map(fn($id) => 'e2e:' . $id, $ids), ...array_map(fn($id) => 'last_push_at:' . $id, $ids)]);
            $meta = $mStmt->fetchAll(PDO::FETCH_KEY_PAIR);
            return array_map(function ($u) use ($config, $contentTables, $usage, $meta, $myLevel, $userId, $isoAt) {
                $level = adminLevel($u, $config);
                $content = [];
                foreach ($contentTables as $key => $_) $content[$key] = $usage[$u['id']][$key] ?? ['count' => 0, 'bytes' => 0];
                return [
                    'id' => $u['id'],
                    'email' => $u['email'],
                    'name' => $u['name'],
                    'provider' => !empty($u['google_sub']) ? 'google' : 'email',
                    'level' => $level,
                    'status' => $u['status'],
                    'createdAt' => $u['created_at'],
                    'lastActiveAt' => $isoAt($u['last_active_at']),
                    'lastBackupAt' => $meta['last_push_at:' . $u['id']] ?? null,
                    'encrypted' => isset($meta['e2e:' . $u['id']]),
                    'content' => $content,
                    'bytes' => array_sum(array_column($content, 'bytes')),
                    'isMe' => $u['id'] === $userId,
                    'canManage' => $u['id'] !== $userId && $level < $myLevel,
                ];
            }, $rows);
        };
        $userColumns = 'id, email, name, google_sub, role, status, created_at, last_active_at';
        $sizeSql = '((SELECT COALESCE(SUM(LENGTH(content)), 0) FROM ob_notes WHERE user_id = ob_users.id)
                   + (SELECT COALESCE(SUM(LENGTH(messages_json)), 0) FROM ob_conversations WHERE user_id = ob_users.id))';

        if ($route === 'admin/overview' && $method === 'GET') {
            $uStmt = $pdo->prepare(
                "SELECT COUNT(*) AS total,
                        COALESCE(SUM(created_at >= ?), 0) AS newInPeriod,
                        COALESCE(SUM(created_at >= ? AND created_at < ?), 0) AS newBefore,
                        COALESCE(SUM(last_active_at >= ?), 0) AS active1,
                        COALESCE(SUM(last_active_at >= ?), 0) AS active7,
                        COALESCE(SUM(last_active_at >= ?), 0) AS active30,
                        COALESCE(SUM(last_active_at = 0), 0) AS neverActive,
                        COALESCE(SUM(google_sub IS NOT NULL), 0) AS google,
                        COALESCE(SUM(status = 'suspended'), 0) AS suspended
                 FROM ob_users"
            );
            $uStmt->execute([$daysAgo($days), $daysAgo(2 * $days), $daysAgo($days), time() - 86400, time() - 7 * 86400, time() - 30 * 86400]);
            $users = array_map('intval', $uStmt->fetch());
            $users['encrypted'] = (int) $pdo->query("SELECT COUNT(*) FROM ob_sync_meta WHERE meta_key LIKE 'e2e:%'")->fetchColumn();
            $users['backingUp'] = (int) $pdo->query("SELECT COUNT(*) FROM ob_sync_meta WHERE meta_key LIKE 'last\\_push\\_at:%'")->fetchColumn();

            $content = [];
            foreach ($contentTables as $key => [$table]) $content[$key] = (int) $pdo->query("SELECT COUNT(*) FROM $table")->fetchColumn();

            $fStmt = $pdo->prepare("SELECT COUNT(*) FROM ob_audit_log WHERE created_at >= ? AND event_type IN ('login_failed', 'login_lockout')");
            $fStmt->execute([$daysAgo(1)]);
            $lStmt = $pdo->prepare('SELECT COUNT(*) FROM ob_auth_attempts WHERE locked_until > ?');
            $lStmt->execute([time()]);
            $sStmt = $pdo->prepare('SELECT COUNT(*) FROM ob_sessions WHERE expires_at > ?');
            $sStmt->execute([time()]);

            sendJson(200, [
                'ok' => true,
                'level' => $myLevel,
                'days' => $days,
                'users' => $users,
                'content' => $content,
                'signups' => $countPerDay('ob_users', 'created_at', $days),
                'logins' => $countPerDay('ob_audit_log', 'created_at', $days, $loginEvents),
                'backups' => $countPerDay('ob_audit_log', 'created_at', $days, "event_type = 'sync_push'"),
                'newest' => $describeUsers($pdo->query("SELECT $userColumns FROM ob_users ORDER BY created_at DESC, id ASC LIMIT 5")->fetchAll()),
                'security' => [
                    'failedLogins24h' => (int) $fStmt->fetchColumn(),
                    'lockedNow' => (int) $lStmt->fetchColumn(),
                    'openSessions' => (int) $sStmt->fetchColumn(),
                ],
            ]);
        }

        if ($route === 'admin/data' && $method === 'GET') {
            $content = [];
            foreach ($contentTables as $key => [$table, $size]) {
                $row = $pdo->query("SELECT COUNT(*) AS n, COALESCE(SUM($size), 0) AS bytes, COUNT(DISTINCT user_id) AS users FROM $table")->fetch();
                $content[$key] = ['count' => (int) $row['n'], 'bytes' => (int) $row['bytes'], 'users' => (int) $row['users']];
            }
            $sources = array_map(
                fn($r) => ['source' => (string) $r['source_ai'], 'count' => (int) $r['n'], 'users' => (int) $r['users']],
                $pdo->query('SELECT source_ai, COUNT(*) AS n, COUNT(DISTINCT user_id) AS users FROM ob_conversations GROUP BY source_ai ORDER BY n DESC LIMIT 8')->fetchAll()
            );
            $release = json_decode((string) @file_get_contents(__DIR__ . '/downloads/manifest.json'), true);
            sendJson(200, [
                'ok' => true,
                'days' => $days,
                'content' => $content,
                'newChats' => $countPerDay('ob_conversations', 'created_at', $days),
                'changedNotes' => $countPerDay('ob_notes', 'updated_at', $days),
                'newFacts' => $countPerDay('ob_facts', 'created_at', $days),
                'sources' => $sources,
                'largest' => $describeUsers($pdo->query("SELECT $userColumns FROM ob_users ORDER BY $sizeSql DESC, id ASC LIMIT 8")->fetchAll()),
                'system' => [
                    'databaseBytes' => (int) $pdo->query('SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()')->fetchColumn(),
                    'php' => PHP_VERSION,
                    'database' => (string) $pdo->query('SELECT VERSION()')->fetchColumn(),
                    'uploadLimit' => (string) ini_get('post_max_size'),
                    'appVersion' => is_array($release) ? ($release['version'] ?? null) : null,
                    'appBuiltAt' => is_array($release) ? ($release['builtAt'] ?? null) : null,
                    'googleEnabled' => $googleEnabled,
                ],
            ]);
        }

        if ($route === 'admin/users' && $method === 'GET') {
            $perPage = 25;
            $page = max(1, min(100000, (int) ($_GET['page'] ?? 1)));
            $orders = ['newest' => 'created_at DESC', 'active' => 'last_active_at DESC', 'email' => 'email ASC', 'size' => "$sizeSql DESC"];
            $order = $orders[(string) ($_GET['sort'] ?? '')] ?? $orders['newest'];
            $where = [];
            $args = [];
            $q = trim((string) ($_GET['q'] ?? ''));
            if ($q !== '') {
                $like = '%' . addcslashes($q, '\\%_') . '%';
                $where[] = '(email LIKE ? OR name LIKE ?)';
                array_push($args, $like, $like);
            }
            $filters = [
                'suspended' => "status = 'suspended'",
                'google' => 'google_sub IS NOT NULL',
                'email' => 'google_sub IS NULL',
                'inactive' => 'last_active_at < ' . (time() - 30 * 86400),
            ];
            $filter = (string) ($_GET['filter'] ?? '');
            if (isset($filters[$filter])) $where[] = $filters[$filter];
            $whereSql = $where ? 'WHERE ' . implode(' AND ', $where) : '';

            $cStmt = $pdo->prepare("SELECT COUNT(*) FROM ob_users $whereSql");
            $cStmt->execute($args);
            $total = (int) $cStmt->fetchColumn();
            $offset = ($page - 1) * $perPage;
            $uStmt = $pdo->prepare("SELECT $userColumns FROM ob_users $whereSql ORDER BY $order, id ASC LIMIT $perPage OFFSET $offset");
            $uStmt->execute($args);
            sendJson(200, [
                'ok' => true,
                'level' => $myLevel,
                'total' => $total,
                'page' => $page,
                'pages' => max(1, (int) ceil($total / $perPage)),
                'users' => $describeUsers($uStmt->fetchAll()),
            ]);
        }

        if ($route === 'admin/user' && $method === 'GET') {
            $id = (string) ($_GET['id'] ?? '');
            $uStmt = $pdo->prepare("SELECT $userColumns FROM ob_users WHERE id = ?");
            $uStmt->execute([$id]);
            $user = $describeUsers($uStmt->fetchAll())[0] ?? null;
            if (!$user) sendJson(404, ['ok' => false, 'error' => 'Kullanıcı bulunamadı']);

            $cStmt = $pdo->prepare('SELECT source_ai, COUNT(*) AS n FROM ob_conversations WHERE user_id = ? GROUP BY source_ai ORDER BY n DESC LIMIT 8');
            $cStmt->execute([$id]);
            $sStmt = $pdo->prepare('SELECT ip_masked, ua_summary, created_at, last_seen_at FROM ob_sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC LIMIT 20');
            $sStmt->execute([$id, time()]);
            $eStmt = $pdo->prepare('SELECT event_type, ip_masked, ua_summary, detail, created_at FROM ob_audit_log WHERE user_id = ? ORDER BY id DESC LIMIT 30');
            $eStmt->execute([$id]);
            sendJson(200, [
                'ok' => true,
                'level' => $myLevel,
                'days' => $days,
                'user' => $user,
                'sources' => array_map(fn($r) => ['source' => (string) $r['source_ai'], 'count' => (int) $r['n']], $cStmt->fetchAll()),
                'sessions' => array_map(fn($s) => [
                    'ip' => $s['ip_masked'],
                    'ua' => $s['ua_summary'],
                    'createdAt' => $isoAt($s['created_at']),
                    'lastSeenAt' => $isoAt($s['last_seen_at']),
                ], $sStmt->fetchAll()),
                'logins' => $countPerDay('ob_audit_log', 'created_at', $days, "user_id = ? AND $loginEvents", [$id]),
                'backups' => $countPerDay('ob_audit_log', 'created_at', $days, "user_id = ? AND event_type = 'sync_push'", [$id]),
                'events' => $eStmt->fetchAll(),
            ]);
        }

        if ($route === 'admin/user-action' && $method === 'POST') {
            $body = readJsonBody();
            $action = (string) ($body['action'] ?? '');
            $tStmt = $pdo->prepare('SELECT id, email, google_sub, role FROM ob_users WHERE id = ?');
            $tStmt->execute([(string) ($body['id'] ?? '')]);
            $target = $tStmt->fetch();
            if (!$target) sendJson(404, ['ok' => false, 'error' => 'Kullanıcı bulunamadı']);
            $targetId = (string) $target['id'];
            // Nobody can lock themselves out, and an admin cannot act against an equal or higher one
            if ($targetId === $userId || adminLevel($target, $config) >= $myLevel) {
                sendJson(403, ['ok' => false, 'error' => 'Bu hesap üzerinde işlem yetkin yok']);
            }
            if (in_array($action, ['make-admin', 'remove-admin'], true) && $myLevel < 2) {
                sendJson(403, ['ok' => false, 'error' => 'Yönetici yetkisini yalnızca baş yönetici değiştirebilir']);
            }

            // Ends every web session and unpairs every computer
            $revokeAccess = function () use ($pdo, $targetId, $nowIso): void {
                $pdo->prepare('DELETE FROM ob_sessions WHERE user_id = ?')->execute([$targetId]);
                $pdo->prepare('UPDATE ob_users SET sync_token = ?, updated_at = ? WHERE id = ?')
                    ->execute(['ob_sync_' . bin2hex(random_bytes(20)), $nowIso, $targetId]);
            };

            if ($action === 'suspend') {
                $pdo->prepare("UPDATE ob_users SET status = 'suspended', updated_at = ? WHERE id = ?")->execute([$nowIso, $targetId]);
                $pdo->prepare('DELETE FROM ob_sessions WHERE user_id = ?')->execute([$targetId]);
            } elseif ($action === 'activate') {
                $pdo->prepare("UPDATE ob_users SET status = 'active', updated_at = ? WHERE id = ?")->execute([$nowIso, $targetId]);
            } elseif ($action === 'sign-out') {
                $revokeAccess();
            } elseif ($action === 'make-admin') {
                if (empty($target['google_sub'])) {
                    sendJson(400, ['ok' => false, 'error' => 'Yalnızca Google ile giriş yapan hesaplar yönetici olabilir (e-posta doğrulanmış olmalı)']);
                }
                $pdo->prepare("UPDATE ob_users SET role = 'admin', updated_at = ? WHERE id = ?")->execute([$nowIso, $targetId]);
            } elseif ($action === 'remove-admin') {
                $pdo->prepare("UPDATE ob_users SET role = 'user', updated_at = ? WHERE id = ?")->execute([$nowIso, $targetId]);
            } elseif ($action === 'delete') {
                if (strcasecmp(trim((string) ($body['confirm'] ?? '')), (string) $target['email']) !== 0) {
                    sendJson(400, ['ok' => false, 'error' => 'Silmek için hesabın e-posta adresini aynen yaz']);
                }
                $pdo->beginTransaction();
                try {
                    foreach (['ob_projects', 'ob_notes', 'ob_facts', 'ob_conversations', 'ob_code_decisions', 'ob_code_checkpoints',
                              'ob_deletions', 'ob_sessions', 'ob_audit_log'] as $table) {
                        $pdo->prepare("DELETE FROM $table WHERE user_id = ?")->execute([$targetId]);
                    }
                    $pdo->prepare('DELETE FROM ob_sync_meta WHERE meta_key IN (?, ?)')->execute(['last_push_at:' . $targetId, 'e2e:' . $targetId]);
                    $pdo->prepare('DELETE FROM ob_users WHERE id = ?')->execute([$targetId]);
                    $pdo->commit();
                } catch (Throwable $e) {
                    $pdo->rollBack();
                    throw $e;
                }
            } else {
                sendJson(400, ['ok' => false, 'error' => 'Bilinmeyen işlem']);
            }
            logAudit($pdo, $userId, 'admin_' . str_replace('-', '_', $action), 'Hesap: ' . $targetId);
            sendJson(200, ['ok' => true]);
        }

        if ($route === 'admin/audit' && $method === 'GET') {
            $where = ['a.id < ?'];
            $args = [max(1, (int) ($_GET['before'] ?? PHP_INT_MAX))];
            $groups = [
                'security' => ['login_failed', 'login_lockout', 'token_rotated', 'logout_all', 'google_linked'],
                'accounts' => ['register', 'google_login', 'login_success', 'desktop_paired'],
            ];
            $group = (string) ($_GET['group'] ?? '');
            if (isset($groups[$group])) {
                $where[] = 'a.event_type IN (' . implode(',', array_fill(0, count($groups[$group]), '?')) . ')';
                array_push($args, ...$groups[$group]);
            } elseif ($group === 'admin') {
                $where[] = "a.event_type LIKE 'admin\\_%'";
            } else {
                $where[] = "a.event_type <> 'sync_push'"; // one per backup, would bury everything else
            }
            $aStmt = $pdo->prepare(
                'SELECT a.id, a.event_type, a.ip_masked, a.detail, a.created_at, u.email
                 FROM ob_audit_log a LEFT JOIN ob_users u ON u.id = a.user_id
                 WHERE ' . implode(' AND ', $where) . ' ORDER BY a.id DESC LIMIT 51'
            );
            $aStmt->execute($args);
            $events = $aStmt->fetchAll();
            sendJson(200, ['ok' => true, 'events' => array_slice($events, 0, 50), 'hasMore' => count($events) > 50]);
        }

        if ($route === 'admin/settings' && $method === 'GET') {
            sendJson(200, ['ok' => true, 'level' => $myLevel, 'settings' => loadAppSettings($pdo)]);
        }

        if ($route === 'admin/settings' && $method === 'POST') {
            if ($myLevel < 2) sendJson(403, ['ok' => false, 'error' => 'Ayarları yalnızca baş yönetici değiştirebilir']);
            $body = readJsonBody();
            $settings = loadAppSettings($pdo);
            if (is_bool($body['registrationOpen'] ?? null)) $settings['registrationOpen'] = $body['registrationOpen'];
            if (is_string($body['announcement'] ?? null)) {
                $text = trim($body['announcement']);
                if (strlen($text) > 600) sendJson(400, ['ok' => false, 'error' => 'Duyuru çok uzun']);
                $settings['announcement'] = $text;
            }
            $pdo->prepare(
                "INSERT INTO ob_sync_meta (meta_key, meta_value, updated_at) VALUES ('app:settings', ?, ?)
                 ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value), updated_at = VALUES(updated_at)"
            )->execute([json_encode($settings, JSON_UNESCAPED_UNICODE), $nowIso]);
            logAudit($pdo, $userId, 'admin_settings', 'Kayıtlar ' . ($settings['registrationOpen'] ? 'açık' : 'kapalı') . ', duyuru ' . ($settings['announcement'] === '' ? 'yok' : 'var'));
            sendJson(200, ['ok' => true, 'settings' => $settings]);
        }

        sendJson(404, ['ok' => false, 'error' => 'Endpoint bulunamadı']);
    }

    $syncMetaKey = 'last_push_at:' . $userId;
    $e2eMetaKey = 'e2e:' . $userId;

    // End-to-end encryption settings (salt + check value). The server never sees the passphrase or the key.
    $loadE2eMeta = function () use ($pdo, $e2eMetaKey) {
        $stmt = $pdo->prepare('SELECT meta_value FROM ob_sync_meta WHERE meta_key = ?');
        $stmt->execute([$e2eMetaKey]);
        $row = $stmt->fetch();
        if (!$row) return null;
        $meta = json_decode((string) $row['meta_value'], true);
        return is_array($meta) ? $meta : null;
    };
    $isEncryptedValue = function ($value): bool {
        return is_string($value) && strncmp($value, 'obenc:v1:', 9) === 0;
    };

    if ($route === 'sync/e2e' && $method === 'GET') {
        sendJson(200, ['ok' => true, 'e2e' => $loadE2eMeta()]);
    }

    if ($route === 'sync/e2e' && $method === 'POST') {
        $body = readJsonBody();
        $salt = (string) ($body['salt'] ?? '');
        $iterations = (int) ($body['iterations'] ?? 0);
        $check = (string) ($body['check'] ?? '');
        $saltBytes = base64_decode($salt, true);
        if ($saltBytes === false || strlen($saltBytes) < 16 || $iterations < 100000 || $iterations > 5000000
            || !$isEncryptedValue($check) || strlen($check) > 512) {
            sendJson(400, ['ok' => false, 'error' => 'Geçersiz şifreleme ayarı', 'code' => 'e2e-invalid']);
        }
        if ($loadE2eMeta() !== null) {
            sendJson(409, ['ok' => false, 'error' => 'Bu kasa zaten şifreli', 'code' => 'e2e-exists']);
        }
        $meta = ['v' => 1, 'kdf' => 'pbkdf2-sha256', 'iterations' => $iterations, 'salt' => $salt, 'check' => $check, 'created_at' => $nowIso];
        $pdo->prepare('INSERT INTO ob_sync_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?)')
            ->execute([$e2eMetaKey, json_encode($meta), $nowIso]);
        logAudit($pdo, $userId, 'e2e_enabled', 'Uçtan uca şifreleme açıldı');
        sendJson(200, ['ok' => true, 'e2e' => $meta]);
    }

    if ($route === 'sync/e2e' && $method === 'DELETE') {
        $pdo->prepare('DELETE FROM ob_sync_meta WHERE meta_key = ?')->execute([$e2eMetaKey]);
        logAudit($pdo, $userId, 'e2e_disabled', 'Uçtan uca şifreleme kapatıldı');
        sendJson(200, ['ok' => true]);
    }

    if ($route === 'auth/logout-all' && $method === 'POST') {
        $pdo->prepare('DELETE FROM ob_sessions WHERE user_id = ?')->execute([$userId]);
        logAudit($pdo, $userId, 'logout_all', 'Tüm cihazlardaki oturumlar sonlandırıldı');
        setCookieSafe($cookieName, '', time() - 3600, 'Lax');
        sendJson(200, ['ok' => true]);
    }

    if ($route === 'auth/rotate-token' && $method === 'POST') {
        $newToken = 'ob_sync_' . bin2hex(random_bytes(20));
        $pdo->prepare('UPDATE ob_users SET sync_token = ?, updated_at = ? WHERE id = ?')->execute([$newToken, $nowIso, $userId]);
        logAudit($pdo, $userId, 'token_rotated', 'Masaüstü Sync Token yenilendi');
        sendJson(200, ['ok' => true, 'syncToken' => $newToken]);
    }

    if ($route === 'security/overview' && $method === 'GET') {
        $sStmt = $pdo->prepare('SELECT token_hash, ip_masked, ua_summary, created_at, last_seen_at FROM ob_sessions WHERE user_id = ? ORDER BY last_seen_at DESC');
        $sStmt->execute([$userId]);
        $safeSessions = array_map(function ($s) use ($auth) {
            return [
                'id' => substr((string) $s['token_hash'], 0, 12),
                'current' => $auth['sessionHash'] && hash_equals((string) $s['token_hash'], (string) $auth['sessionHash']),
                'ip' => $s['ip_masked'],
                'ua' => $s['ua_summary'],
                'createdAt' => gmdate('Y-m-d\TH:i:s\Z', (int) $s['created_at']),
                'lastSeenAt' => gmdate('Y-m-d\TH:i:s\Z', (int) $s['last_seen_at']),
            ];
        }, $sStmt->fetchAll());

        $lStmt = $pdo->prepare('SELECT event_type, ip_masked, ua_summary, detail, created_at FROM ob_audit_log WHERE user_id = ? ORDER BY id DESC LIMIT 40');
        $lStmt->execute([$userId]);

        sendJson(200, [
            'ok' => true,
            'googleEnabled' => $googleEnabled,
            'passwordHashed' => true,
            'syncToken' => $auth['user']['sync_token'],
            'syncUrl' => $baseUrl . '/api.php',
            'sessions' => $safeSessions,
            'auditLogs' => $lStmt->fetchAll(),
        ]);
    }

    // -------------------------------------------------------------------------
    // PER-USER SYNC PUSH & PULL (Local Desktop <-> Cloud Account)
    // -------------------------------------------------------------------------
    if ($route === 'sync/push' && $method === 'POST') {
        $body = readJsonBody();
        $e2eMeta = $loadE2eMeta();
        $bodyEncrypted = ($body['e2e'] ?? false) === true;
        if ($e2eMeta !== null && !$bodyEncrypted) {
            sendJson(409, ['ok' => false, 'error' => 'Bulut kasası şifreli; şifrelenmemiş yedek kabul edilmez. Uygulamada şifreleme parolasıyla kilidi aç.', 'code' => 'e2e-locked']);
        }
        if ($e2eMeta === null && $bodyEncrypted) {
            sendJson(409, ['ok' => false, 'error' => 'Bu kasada şifreleme kurulu değil', 'code' => 'e2e-mismatch']);
        }
        // Turning encryption on or off: replace every row from this snapshot whatever its date,
        // then remove rows still in the old form that the snapshot did not cover.
        $rewrite = ($body['rewrite'] ?? false) === true;
        $newer = $rewrite ? '1' : 'VALUES(updated_at) >= updated_at';
        $kept = ['ob_notes' => [], 'ob_facts' => [], 'ob_conversations' => [], 'ob_code_decisions' => [], 'ob_code_checkpoints' => []];
        $counts = ['projects' => 0, 'notes' => 0, 'facts' => 0, 'conversations' => 0, 'codeDecisions' => 0, 'codeCheckpoints' => 0, 'deleted' => 0];

        $pdo->beginTransaction();
        try {
            // Deletions first. A copy that was changed after the deletion wins and stays.
            $deletionTables = [
                'note' => ['ob_notes', 'rel_path', 'updated_at'],
                'fact' => ['ob_facts', 'id', 'updated_at'],
                'codeDecision' => ['ob_code_decisions', 'id', 'updated_at'],
                'codeCheckpoint' => ['ob_code_checkpoints', 'id', 'created_at'],
            ];
            foreach (($body['deletions'] ?? []) as $d) {
                $kind = (string) ($d['kind'] ?? '');
                $rawId = (string) ($d['id'] ?? '');
                $deletedAt = min(isoToSeconds((string) ($d['deleted_at'] ?? '')), microtime(true));
                if (!isset($deletionTables[$kind]) || $rawId === '' || strlen($rawId) > 512 || $deletedAt <= 0) continue;
                [$table, $keyCol, $timeCol] = $deletionTables[$kind];
                $itemId = $kind === 'note' ? normalizeRelPath($rawId) : scopedId($userId, $rawId);
                $rowStmt = $pdo->prepare("SELECT $timeCol FROM $table WHERE user_id = ? AND $keyCol = ?");
                $rowStmt->execute([$userId, $itemId]);
                $rowUpdatedAt = $rowStmt->fetchColumn();
                if ($rowUpdatedAt !== false) {
                    if (isoToSeconds((string) $rowUpdatedAt) > $deletedAt) continue;
                    $pdo->prepare("DELETE FROM $table WHERE user_id = ? AND $keyCol = ?")->execute([$userId, $itemId]);
                    $counts['deleted']++;
                }
                $deletedIso = DateTimeImmutable::createFromFormat('U.u', sprintf('%.6F', $deletedAt))->format('Y-m-d\TH:i:s.v\Z');
                rememberDeletion($pdo, $userId, $kind, $itemId, $deletedIso);
            }
            $delStmt = $pdo->prepare('SELECT kind, item_id, deleted_at FROM ob_deletions WHERE user_id = ?');
            $delStmt->execute([$userId]);
            $deletedItems = [];
            foreach ($delStmt->fetchAll() as $row) {
                $deletedItems[$row['kind'] . ':' . $row['item_id']] = isoToSeconds((string) $row['deleted_at']);
            }
            // True when this version is older than its deletion; a newer version cancels the deletion.
            $isDeleted = function (string $kind, string $itemId, string $updatedAt) use ($pdo, $userId, $deletedItems): bool {
                $key = $kind . ':' . $itemId;
                if (!isset($deletedItems[$key])) return false;
                if (isoToSeconds($updatedAt) <= $deletedItems[$key]) return true;
                forgetDeletion($pdo, $userId, $kind, $itemId);
                return false;
            };

            $stmtProj = $pdo->prepare(
                "INSERT INTO ob_projects (user_id, slug, name, description, keywords_json, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   name = IF($newer, VALUES(name), name),
                   description = IF($newer, VALUES(description), description),
                   keywords_json = IF($newer, VALUES(keywords_json), keywords_json),
                   status = IF($newer, VALUES(status), status),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['projects'] ?? []) as $p) {
                if (empty($p['slug']) || empty($p['name'])) continue;
                $stmtProj->execute([
                    $userId, (string) $p['slug'], (string) $p['name'], (string) ($p['description'] ?? ''),
                    (string) ($p['keywords_json'] ?? '[]'), (string) ($p['status'] ?? 'active'),
                    (string) ($p['created_at'] ?? $nowIso), (string) ($p['updated_at'] ?? $nowIso),
                ]);
                $counts['projects']++;
            }

            $stmtNote = $pdo->prepare(
                "INSERT INTO ob_notes (user_id, rel_path, title, project_slug, content, updated_at, content_hash)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   title = IF($newer, VALUES(title), title),
                   project_slug = IF($newer, VALUES(project_slug), project_slug),
                   content = IF($newer, VALUES(content), content),
                   content_hash = IF($newer, VALUES(content_hash), content_hash),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['notes'] ?? []) as $n) {
                $relPath = (string) ($n['rel_path'] ?? $n['path'] ?? '');
                if ($relPath === '') continue;
                $relPath = normalizeRelPath($relPath);
                if ($isDeleted('note', $relPath, (string) ($n['updated_at'] ?? $nowIso))) continue;
                $kept['ob_notes'][$relPath] = true;
                $content = (string) ($n['content'] ?? '');
                $stmtNote->execute([
                    $userId, $relPath, (string) ($n['title'] ?? basename($relPath)),
                    isset($n['project_slug']) && $n['project_slug'] !== '' ? (string) $n['project_slug'] : null,
                    $content, (string) ($n['updated_at'] ?? $nowIso),
                    (string) ($n['content_hash'] ?? hash('sha256', $content)),
                ]);
                $counts['notes']++;
            }

            $stmtFact = $pdo->prepare(
                "INSERT INTO ob_facts (id, user_id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   category = IF(user_id = VALUES(user_id) AND $newer, VALUES(category), category),
                   fact_key = IF(user_id = VALUES(user_id) AND $newer, VALUES(fact_key), fact_key),
                   value = IF(user_id = VALUES(user_id) AND $newer, VALUES(value), value),
                   project_slug = IF(user_id = VALUES(user_id) AND $newer, VALUES(project_slug), project_slug),
                   status = IF(user_id = VALUES(user_id) AND $newer, VALUES(status), status),
                   updated_at = IF(user_id = VALUES(user_id), GREATEST(updated_at, VALUES(updated_at)), updated_at)"
            );
            foreach (($body['facts'] ?? []) as $f) {
                if (empty($f['id']) || empty($f['fact_key'])) continue;
                $fid = scopedId($userId, (string) $f['id']);
                if ($isDeleted('fact', $fid, (string) ($f['updated_at'] ?? $nowIso))) continue;
                $kept['ob_facts'][$fid] = true;
                $stmtFact->execute([
                    $fid, $userId, (string) ($f['category'] ?? 'genel'), (string) $f['fact_key'],
                    (string) ($f['value'] ?? ''), isset($f['project_slug']) && $f['project_slug'] !== '' ? (string) $f['project_slug'] : null,
                    (string) ($f['source_ai'] ?? 'manual'), (float) ($f['confidence'] ?? 0.85),
                    (string) ($f['status'] ?? 'active'), (string) ($f['created_at'] ?? $nowIso), (string) ($f['updated_at'] ?? $nowIso),
                ]);
                $counts['facts']++;
            }

            $stmtConv = $pdo->prepare(
                "INSERT INTO ob_conversations (id, user_id, external_id, source_ai, title, project_slug, summary, messages_json, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   title = IF(user_id = VALUES(user_id) AND $newer, VALUES(title), title),
                   project_slug = IF(user_id = VALUES(user_id) AND $newer, VALUES(project_slug), project_slug),
                   summary = IF(user_id = VALUES(user_id) AND $newer, VALUES(summary), summary),
                   messages_json = IF(user_id = VALUES(user_id) AND $newer, VALUES(messages_json), messages_json),
                   updated_at = IF(user_id = VALUES(user_id), GREATEST(updated_at, VALUES(updated_at)), updated_at)"
            );
            foreach (($body['conversations'] ?? []) as $c) {
                if (empty($c['id'])) continue;
                $cid = scopedId($userId, (string) $c['id']);
                $kept['ob_conversations'][$cid] = true;
                $msgs = is_array($c['messages'] ?? null) ? json_encode($c['messages'], JSON_UNESCAPED_UNICODE) : (string) ($c['messages_json'] ?? '[]');
                $stmtConv->execute([
                    $cid, $userId, isset($c['external_id']) ? (string) $c['external_id'] : null,
                    (string) ($c['source_ai'] ?? 'manual'), (string) ($c['title'] ?? 'Sohbet'),
                    isset($c['project_slug']) && $c['project_slug'] !== '' ? (string) $c['project_slug'] : null,
                    (string) ($c['summary'] ?? ''), $msgs,
                    (string) ($c['created_at'] ?? $nowIso), (string) ($c['updated_at'] ?? $nowIso),
                ]);
                $counts['conversations']++;
            }

            $stmtDec = $pdo->prepare(
                "INSERT INTO ob_code_decisions (id, user_id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   title = IF(user_id = VALUES(user_id) AND $newer, VALUES(title), title),
                   rationale = IF(user_id = VALUES(user_id) AND $newer, VALUES(rationale), rationale),
                   files_json = IF(user_id = VALUES(user_id) AND $newer, VALUES(files_json), files_json),
                   status = IF(user_id = VALUES(user_id) AND $newer, VALUES(status), status),
                   updated_at = IF(user_id = VALUES(user_id), GREATEST(updated_at, VALUES(updated_at)), updated_at)"
            );
            foreach (($body['codeDecisions'] ?? []) as $d) {
                if (empty($d['id']) || empty($d['project_slug'])) continue;
                $did = scopedId($userId, (string) $d['id']);
                if ($isDeleted('codeDecision', $did, (string) ($d['updated_at'] ?? $nowIso))) continue;
                $kept['ob_code_decisions'][$did] = true;
                $stmtDec->execute([
                    $did, $userId, (string) $d['project_slug'], (string) ($d['kind'] ?? 'karar'),
                    (string) ($d['title'] ?? 'Karar'), (string) ($d['rationale'] ?? ''),
                    (string) ($d['files_json'] ?? '[]'), (string) ($d['source_tool'] ?? 'manual'),
                    (string) ($d['status'] ?? 'active'), (string) ($d['created_at'] ?? $nowIso), (string) ($d['updated_at'] ?? $nowIso),
                ]);
                $counts['codeDecisions']++;
            }

            $stmtCp = $pdo->prepare(
                "INSERT INTO ob_code_checkpoints (id, user_id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   summary = IF(user_id = VALUES(user_id), VALUES(summary), summary),
                   completed_json = IF(user_id = VALUES(user_id), VALUES(completed_json), completed_json),
                   next_steps_json = IF(user_id = VALUES(user_id), VALUES(next_steps_json), next_steps_json),
                   changed_files_json = IF(user_id = VALUES(user_id), VALUES(changed_files_json), changed_files_json),
                   open_blockers_json = IF(user_id = VALUES(user_id), VALUES(open_blockers_json), open_blockers_json)"
            );
            foreach (($body['codeCheckpoints'] ?? []) as $cp) {
                if (empty($cp['id']) || empty($cp['project_slug'])) continue;
                $cpid = scopedId($userId, (string) $cp['id']);
                if ($isDeleted('codeCheckpoint', $cpid, (string) ($cp['created_at'] ?? $nowIso))) continue;
                $kept['ob_code_checkpoints'][$cpid] = true;
                $stmtCp->execute([
                    $cpid, $userId, (string) $cp['project_slug'], (string) ($cp['summary'] ?? ''),
                    (string) ($cp['completed_json'] ?? '[]'), (string) ($cp['next_steps_json'] ?? '[]'),
                    (string) ($cp['changed_files_json'] ?? '[]'), (string) ($cp['open_blockers_json'] ?? '[]'),
                    (string) ($cp['source_tool'] ?? 'manual'), (string) ($cp['trigger_kind'] ?? 'manual'),
                    (string) ($cp['created_at'] ?? $nowIso),
                ]);
                $counts['codeCheckpoints']++;
            }

            if ($rewrite) {
                // Table => [key column, column whose form (encrypted or not) is checked]
                $leftoverChecks = [
                    'ob_notes' => ['rel_path', 'content'],
                    'ob_facts' => ['id', 'value'],
                    'ob_conversations' => ['id', 'messages_json'],
                    'ob_code_decisions' => ['id', 'rationale'],
                    'ob_code_checkpoints' => ['id', 'summary'],
                ];
                $counts['removed'] = 0;
                foreach ($leftoverChecks as $table => [$keyCol, $textCol]) {
                    // messages_json is a JSON array, so its encrypted form contains the marker rather than starting with it.
                    $pattern = $textCol === 'messages_json' ? '%obenc:v1:%' : 'obenc:v1:%';
                    $op = $bodyEncrypted ? 'NOT LIKE' : 'LIKE';
                    $sel = $pdo->prepare("SELECT $keyCol AS k FROM $table WHERE user_id = ? AND $textCol $op ? AND $textCol <> '' AND $textCol <> '[]'");
                    $sel->execute([$userId, $pattern]);
                    $del = $pdo->prepare("DELETE FROM $table WHERE user_id = ? AND $keyCol = ?");
                    foreach ($sel->fetchAll() as $r) {
                        if (!isset($kept[$table][(string) $r['k']])) {
                            $del->execute([$userId, (string) $r['k']]);
                            $counts['removed']++;
                        }
                    }
                }
            }

            $pdo->prepare(
                'INSERT INTO ob_sync_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value), updated_at = VALUES(updated_at)'
            )->execute([$syncMetaKey, $nowIso, $nowIso]);

            $pdo->commit();
        } catch (Throwable $e) {
            $pdo->rollBack();
            throw $e;
        }

        logAudit($pdo, $userId, 'sync_push', sprintf('%d not, %d hafıza, %d sohbet', $counts['notes'], $counts['facts'], $counts['conversations']));
        sendJson(200, ['ok' => true, 'counts' => $counts, 'syncedAt' => $nowIso]);
    }

    if ($route === 'sync/pull' && $method === 'GET') {
        $pStmt = $pdo->prepare('SELECT slug, name, description, keywords_json, status, created_at, updated_at FROM ob_projects WHERE user_id = ? ORDER BY name ASC');
        $pStmt->execute([$userId]);
        $nStmt = $pdo->prepare('SELECT rel_path, title, project_slug, content, updated_at, content_hash FROM ob_notes WHERE user_id = ? ORDER BY updated_at DESC');
        $nStmt->execute([$userId]);
        $fStmt = $pdo->prepare('SELECT id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at FROM ob_facts WHERE user_id = ? ORDER BY updated_at DESC');
        $fStmt->execute([$userId]);
        $facts = [];
        $seenFacts = [];
        foreach ($fStmt->fetchAll() as $f) {
            $cleanId = preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', (string) $f['id']);
            if (isset($seenFacts[$cleanId])) continue;
            $seenFacts[$cleanId] = true;
            $f['id'] = $cleanId;
            $facts[] = $f;
        }
        $cStmt = $pdo->prepare('SELECT id, external_id, source_ai, title, project_slug, summary, messages_json, created_at, updated_at FROM ob_conversations WHERE user_id = ? ORDER BY updated_at DESC');
        $cStmt->execute([$userId]);
        $conversations = [];
        $seenConvs = [];
        foreach ($cStmt->fetchAll() as $c) {
            $cleanId = preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', (string) $c['id']);
            if (isset($seenConvs[$cleanId])) continue;
            $seenConvs[$cleanId] = true;
            $c['id'] = $cleanId;
            $msgs = json_decode((string) ($c['messages_json'] ?? '[]'), true);
            $c['messages'] = is_array($msgs) ? $msgs : [];
            unset($c['messages_json']);
            $conversations[] = $c;
        }
        $dStmt = $pdo->prepare('SELECT id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at FROM ob_code_decisions WHERE user_id = ? ORDER BY updated_at DESC');
        $dStmt->execute([$userId]);
        $decisions = [];
        $seenDecs = [];
        foreach ($dStmt->fetchAll() as $d) {
            $cleanId = preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', (string) $d['id']);
            if (isset($seenDecs[$cleanId])) continue;
            $seenDecs[$cleanId] = true;
            $d['id'] = $cleanId;
            $decisions[] = $d;
        }
        $cpStmt = $pdo->prepare('SELECT id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at FROM ob_code_checkpoints WHERE user_id = ? ORDER BY created_at DESC');
        $cpStmt->execute([$userId]);
        $checkpoints = [];
        $seenCps = [];
        foreach ($cpStmt->fetchAll() as $cp) {
            $cleanId = preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', (string) $cp['id']);
            if (isset($seenCps[$cleanId])) continue;
            $seenCps[$cleanId] = true;
            $cp['id'] = $cleanId;
            $checkpoints[] = $cp;
        }
        $mStmt = $pdo->prepare('SELECT meta_value FROM ob_sync_meta WHERE meta_key = ?');
        $mStmt->execute([$syncMetaKey]);
        $metaRow = $mStmt->fetch();
        $xStmt = $pdo->prepare('SELECT kind, item_id, deleted_at FROM ob_deletions WHERE user_id = ?');
        $xStmt->execute([$userId]);
        $deletions = array_map(function ($d) {
            $id = (string) $d['item_id'];
            if ($d['kind'] !== 'note') $id = (string) preg_replace('/^(?:usr_[a-f0-9]+:)+/i', '', $id);
            return ['kind' => $d['kind'], 'id' => $id, 'deleted_at' => $d['deleted_at']];
        }, $xStmt->fetchAll());

        sendJson(200, [
            'ok' => true,
            'deletions' => $deletions,
            'e2e' => $loadE2eMeta(),
            'lastSyncAt' => $metaRow ? $metaRow['meta_value'] : null,
            'projects' => $pStmt->fetchAll(),
            'notes' => $nStmt->fetchAll(),
            'facts' => $facts,
            'conversations' => $conversations,
            'codeDecisions' => $decisions,
            'codeCheckpoints' => $checkpoints,
        ]);
    }

    // -------------------------------------------------------------------------
    // WORKSPACE BOOTSTRAP & CRUD (Strictly Isolated Per User)
    // -------------------------------------------------------------------------
    if ($route === 'bootstrap' && $method === 'GET') {
        $pStmt = $pdo->prepare('SELECT slug, name, description, status FROM ob_projects WHERE user_id = ? ORDER BY name ASC');
        $pStmt->execute([$userId]);
        $nStmt = $pdo->prepare('SELECT rel_path, title, project_slug, updated_at FROM ob_notes WHERE user_id = ? ORDER BY updated_at DESC');
        $nStmt->execute([$userId]);
        $fStmt = $pdo->prepare("SELECT id, category, fact_key, value, project_slug, source_ai, updated_at FROM ob_facts WHERE user_id = ? AND status = 'active' ORDER BY updated_at DESC");
        $fStmt->execute([$userId]);
        $cStmt = $pdo->prepare('SELECT id, source_ai, title, project_slug, summary, updated_at FROM ob_conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 250');
        $cStmt->execute([$userId]);
        $dStmt = $pdo->prepare("SELECT id, project_slug, kind, title, rationale, source_tool, updated_at FROM ob_code_decisions WHERE user_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 150");
        $dStmt->execute([$userId]);
        $cpStmt = $pdo->prepare('SELECT id, project_slug, summary, next_steps_json, source_tool, created_at FROM ob_code_checkpoints WHERE user_id = ? ORDER BY created_at DESC LIMIT 80');
        $cpStmt->execute([$userId]);
        $mStmt = $pdo->prepare('SELECT meta_value FROM ob_sync_meta WHERE meta_key = ?');
        $mStmt->execute([$syncMetaKey]);
        $metaRow = $mStmt->fetch();

        sendJson(200, [
            'ok' => true,
            'user' => [
                'id' => $auth['user']['id'],
                'email' => $auth['user']['email'],
                'name' => $auth['user']['name'],
                'avatar_url' => $auth['user']['avatar_url'],
            ],
            'e2e' => $loadE2eMeta(),
            'lastSyncAt' => $metaRow ? $metaRow['meta_value'] : null,
            'projects' => $pStmt->fetchAll(),
            'notes' => $nStmt->fetchAll(),
            'facts' => uniqueByCleanId($fStmt->fetchAll()),
            'conversations' => uniqueByCleanId($cStmt->fetchAll()),
            'codeDecisions' => $dStmt->fetchAll(),
            'codeCheckpoints' => $cpStmt->fetchAll(),
        ]);
    }

    if ($route === 'note' && $method === 'GET') {
        $relPath = normalizeRelPath((string) ($_GET['path'] ?? ''));
        $stmt = $pdo->prepare('SELECT rel_path, title, project_slug, content, updated_at FROM ob_notes WHERE user_id = ? AND rel_path = ?');
        $stmt->execute([$userId, $relPath]);
        $row = $stmt->fetch();
        if (!$row) sendJson(404, ['ok' => false, 'error' => 'Not bulunamadı']);
        sendJson(200, ['ok' => true, 'note' => $row]);
    }

    if ($route === 'note' && $method === 'POST') {
        $body = readJsonBody();
        $title = trim((string) ($body['title'] ?? ''));
        $content = (string) ($body['content'] ?? '');
        $projectSlug = trim((string) ($body['project_slug'] ?? ''));
        $rawPath = trim((string) ($body['rel_path'] ?? ''));
        if ($rawPath === '') {
            $slugTitle = trim((string) preg_replace('/[^a-zA-Z0-9_-]+/', '-', $title ?: 'not'), '-') ?: ('not-' . time());
            $relPath = '04-Bilgi-Bankasi/' . $slugTitle . '.md';
        } else {
            $relPath = normalizeRelPath($rawPath);
        }
        if ($title === '') $title = basename($relPath, '.md');
        if ($loadE2eMeta() !== null && (!$isEncryptedValue($content) || !$isEncryptedValue($title))) {
            sendJson(409, ['ok' => false, 'error' => 'Kasa şifreli; not şifrelenmeden kaydedilemez. Sayfayı yenileyip kilidi aç.', 'code' => 'e2e-locked']);
        }
        // A new note never replaces another one that happens to have the same file name
        if ($rawPath === '' || ($body['is_new'] ?? false) === true) {
            $taken = $pdo->prepare('SELECT 1 FROM ob_notes WHERE user_id = ? AND rel_path = ?');
            $base = (string) preg_replace('/\.md$/i', '', $relPath);
            for ($i = 2; $i < 1000; $i++) {
                $taken->execute([$userId, $relPath]);
                if (!$taken->fetchColumn()) break;
                $relPath = $base . '-' . $i . '.md';
            }
        }
        forgetDeletion($pdo, $userId, 'note', $relPath);
        $hash = hash('sha256', $content);
        $pdo->prepare(
            "INSERT INTO ob_notes (user_id, rel_path, title, project_slug, content, updated_at, content_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               title = VALUES(title), project_slug = VALUES(project_slug),
               content = VALUES(content), updated_at = VALUES(updated_at), content_hash = VALUES(content_hash)"
        )->execute([$userId, $relPath, $title, $projectSlug !== '' ? $projectSlug : null, $content, $nowIso, $hash]);
        sendJson(200, ['ok' => true, 'rel_path' => $relPath, 'updated_at' => $nowIso]);
    }

    if ($route === 'note' && $method === 'DELETE') {
        $relPath = normalizeRelPath((string) ($_GET['path'] ?? ''));
        $pdo->prepare('DELETE FROM ob_notes WHERE user_id = ? AND rel_path = ?')->execute([$userId, $relPath]);
        rememberDeletion($pdo, $userId, 'note', $relPath, $nowIso);
        sendJson(200, ['ok' => true]);
    }

    if ($route === 'fact' && $method === 'POST') {
        $body = readJsonBody();
        $value = trim((string) ($body['value'] ?? ''));
        if ($value === '') sendJson(400, ['ok' => false, 'error' => 'Bilgi içeriği boş olamaz']);
        if ($loadE2eMeta() !== null && !$isEncryptedValue($value)) {
            sendJson(409, ['ok' => false, 'error' => 'Kasa şifreli; bilgi şifrelenmeden kaydedilemez. Sayfayı yenileyip kilidi aç.', 'code' => 'e2e-locked']);
        }
        $category = trim((string) ($body['category'] ?? 'genel')) ?: 'genel';
        $projectSlug = trim((string) ($body['project_slug'] ?? ''));
        $factKey = trim((string) ($body['fact_key'] ?? '')) ?: ('web-' . substr(hash('sha256', $value . $nowIso), 0, 12));
        $id = scopedId($userId, 'fact_web_' . bin2hex(random_bytes(8)));
        $pdo->prepare(
            "INSERT INTO ob_facts (id, user_id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'manual', 0.95, 'active', ?, ?)"
        )->execute([$id, $userId, $category, $factKey, $value, $projectSlug !== '' ? $projectSlug : null, $nowIso, $nowIso]);
        sendJson(200, ['ok' => true, 'id' => $id, 'updated_at' => $nowIso]);
    }

    if ($route === 'conversation' && $method === 'GET') {
        $id = trim((string) ($_GET['id'] ?? ''));
        if ($id === '') sendJson(400, ['ok' => false, 'error' => 'id gerekli']);
        $stmt = $pdo->prepare('SELECT * FROM ob_conversations WHERE user_id = ? AND id = ?');
        $stmt->execute([$userId, $id]);
        $row = $stmt->fetch();
        if (!$row) sendJson(404, ['ok' => false, 'error' => 'Sohbet bulunamadı']);
        $msgs = json_decode((string) ($row['messages_json'] ?? '[]'), true);
        $row['messages'] = is_array($msgs) ? $msgs : [];
        unset($row['messages_json']);
        sendJson(200, ['ok' => true, 'conversation' => $row]);
    }

    sendJson(404, ['ok' => false, 'error' => 'Endpoint bulunamadı']);
} catch (Throwable $e) {
    sendJson(500, ['ok' => false, 'error' => 'Sunucu işlem hatası']);
}
