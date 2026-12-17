<?php
declare(strict_types=1);

/**
 * OmniBase Cloud — Hardened PHP 8 + PDO MySQL Sync & Full Web/PWA API
 *
 * Security controls:
 *  - Server-side revocable sessions in MySQL (ob_sessions, 256-bit random token stored as SHA-256)
 *  - HttpOnly + Secure + SameSite=Strict session cookie
 *  - Per-session CSRF token validation (X-CSRF-Token) + Same-Origin check on all mutating calls
 *  - Password hashing (password_verify supporting Argon2id/bcrypt) + timing-safe fallback
 *  - Optional RFC 6238 TOTP 2FA support (Google Authenticator / Authy)
 *  - IP-based brute-force rate limiting & 15-minute lockout (ob_auth_attempts)
 *  - Security audit log (ob_audit_log) + "Logout All Devices" revocation
 *  - Path traversal guard, PDO prepared statements (emulation disabled), strict no-store API headers
 */

header_remove('X-Powered-By');
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate, private');
header('Pragma: no-cache');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: strict-origin-when-cross-origin');

$configFile = __DIR__ . '/config.php';
if (!is_file($configFile)) {
    http_response_code(503);
    echo json_encode(['ok' => false, 'error' => 'Sunucu yapılandırması eksik']);
    exit;
}

$config = require $configFile;
$cookieName = 'omnibase_cloud_session';
$sessionTtl = 60 * 60 * 24 * 14; // 14 days sliding session
$maxAttempts = 5;
$lockoutSeconds = 15 * 60; // 15 minutes

// CORS: allow ONLY own domain or local OmniBase desktop app (for Bearer sync)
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
        http_response_code(403);
        echo json_encode(['ok' => false, 'error' => 'İzin verilmeyen Origin']);
        exit;
    }
}
header('Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type, Authorization, X-CSRF-Token');

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function sendJson(int $status, array $payload): void
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function readJsonBody(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') {
        return [];
    }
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
        $parts = explode(':', $ip);
        return implode(':', array_slice($parts, 0, 3)) . ':****';
    }
    $parts = explode('.', $ip);
    if (count($parts) === 4) {
        return $parts[0] . '.' . $parts[1] . '.*.*';
    }
    return 'masked';
}

function hashSecret(string $value, array $config): string
{
    $pepper = (string) ($config['session_secret'] ?? $config['sync_token'] ?? 'omnibase');
    return hash_hmac('sha256', $value, $pepper);
}

function getBearerToken(): string
{
    $hdr = $_SERVER['HTTP_AUTHORIZATION']
        ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION']
        ?? '';
    if ($hdr === '' && function_exists('apache_request_headers')) {
        $headers = apache_request_headers();
        foreach ($headers as $k => $v) {
            if (strtolower($k) === 'authorization') {
                $hdr = (string) $v;
                break;
            }
        }
    }
    if (stripos($hdr, 'Bearer ') === 0) {
        return trim(substr($hdr, 7));
    }
    return '';
}

function verifyPassword(string $candidate, array $config): bool
{
    if ($candidate === '') return false;
    $hash = (string) ($config['auth_password_hash'] ?? '');
    if ($hash !== '') {
        return password_verify($candidate, $hash);
    }
    $plain = (string) ($config['auth_password'] ?? '');
    return $plain !== '' && hash_equals($plain, $candidate);
}

function verifyTotp(string $base32Secret, string $code): bool
{
    $cleanCode = preg_replace('/\s+/', '', $code);
    if (!preg_match('/^\d{6}$/', $cleanCode)) return false;

    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    $secret = strtoupper(preg_replace('/[^A-Z2-7]/i', '', $base32Secret));
    if ($secret === '') return false;

    $bits = '';
    for ($i = 0, $len = strlen($secret); $i < $len; $i++) {
        $val = strpos($alphabet, $secret[$i]);
        if ($val === false) return false;
        $bits .= str_pad(decbin($val), 5, '0', STR_PAD_LEFT);
    }
    $key = '';
    for ($i = 0; $i + 8 <= strlen($bits); $i += 8) {
        $key .= chr(bindec(substr($bits, $i, 8)));
    }

    $timeSlice = (int) floor(time() / 30);
    for ($drift = -1; $drift <= 1; $drift++) {
        $counter = pack('N*', 0) . pack('N*', $timeSlice + $drift);
        $hmac = hash_hmac('sha1', $counter, $key, true);
        $offset = ord(substr($hmac, -1)) & 0x0F;
        $bin = (
            ((ord($hmac[$offset]) & 0x7F) << 24) |
            ((ord($hmac[$offset + 1]) & 0xFF) << 16) |
            ((ord($hmac[$offset + 2]) & 0xFF) << 8) |
            (ord($hmac[$offset + 3]) & 0xFF)
        );
        $otp = str_pad((string) ($bin % 1000000), 6, '0', STR_PAD_LEFT);
        if (hash_equals($otp, $cleanCode)) {
            return true;
        }
    }
    return false;
}

function normalizeRelPath(string $relPath): string
{
    $cleaned = str_replace('\\', '/', trim($relPath));
    $cleaned = ltrim($cleaned, '/');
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

function connectDb(array $dbConfig): PDO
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
    ensureSchema($pdo);
    return $pdo;
}

function ensureSchema(PDO $pdo): void
{
    $ddls = [
        "CREATE TABLE IF NOT EXISTS ob_projects (
            slug VARCHAR(191) NOT NULL PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            description TEXT NULL,
            keywords_json TEXT NULL,
            status VARCHAR(64) NOT NULL DEFAULT 'active',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_notes (
            rel_path VARCHAR(512) NOT NULL PRIMARY KEY,
            title VARCHAR(512) NOT NULL,
            project_slug VARCHAR(191) NULL,
            content LONGTEXT NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            content_hash VARCHAR(64) NOT NULL,
            INDEX idx_ob_notes_project (project_slug),
            INDEX idx_ob_notes_updated (updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_facts (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            category VARCHAR(128) NOT NULL,
            fact_key VARCHAR(255) NOT NULL,
            value TEXT NOT NULL,
            project_slug VARCHAR(191) NULL,
            source_ai VARCHAR(64) NOT NULL,
            confidence DOUBLE NOT NULL DEFAULT 0.85,
            status VARCHAR(32) NOT NULL DEFAULT 'active',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_facts_status (status),
            INDEX idx_ob_facts_project (project_slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_conversations (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            external_id VARCHAR(255) NULL,
            source_ai VARCHAR(64) NOT NULL,
            title VARCHAR(512) NOT NULL,
            project_slug VARCHAR(191) NULL,
            summary TEXT NULL,
            messages_json LONGTEXT NOT NULL,
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_conv_project (project_slug),
            INDEX idx_ob_conv_updated (updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_code_decisions (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            project_slug VARCHAR(191) NOT NULL,
            kind VARCHAR(64) NOT NULL,
            title VARCHAR(512) NOT NULL,
            rationale TEXT NOT NULL,
            files_json TEXT NULL,
            source_tool VARCHAR(64) NULL,
            status VARCHAR(32) NOT NULL DEFAULT 'active',
            created_at VARCHAR(64) NOT NULL,
            updated_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_cd_proj (project_slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_code_checkpoints (
            id VARCHAR(191) NOT NULL PRIMARY KEY,
            project_slug VARCHAR(191) NOT NULL,
            summary TEXT NOT NULL,
            completed_json TEXT NULL,
            next_steps_json TEXT NULL,
            changed_files_json TEXT NULL,
            open_blockers_json TEXT NULL,
            source_tool VARCHAR(64) NULL,
            trigger_kind VARCHAR(64) NULL,
            created_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_cc_proj (project_slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_sync_meta (
            meta_key VARCHAR(128) NOT NULL PRIMARY KEY,
            meta_value TEXT NOT NULL,
            updated_at VARCHAR(64) NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",

        "CREATE TABLE IF NOT EXISTS ob_sessions (
            token_hash CHAR(64) NOT NULL PRIMARY KEY,
            csrf_token CHAR(64) NOT NULL,
            ip_masked VARCHAR(64) NOT NULL,
            ua_summary VARCHAR(160) NOT NULL,
            created_at INT NOT NULL,
            last_seen_at INT NOT NULL,
            expires_at INT NOT NULL,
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
            event_type VARCHAR(64) NOT NULL,
            ip_masked VARCHAR(64) NOT NULL,
            ua_summary VARCHAR(160) NOT NULL,
            detail VARCHAR(255) NULL,
            created_at VARCHAR(64) NOT NULL,
            INDEX idx_ob_audit_time (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    ];
    foreach ($ddls as $sql) {
        $pdo->exec($sql);
    }
}

function logAudit(PDO $pdo, string $eventType, string $detail = ''): void
{
    $ipMasked = maskIp(getClientIp());
    $ua = substr(preg_replace('/[\r\n\t]+/', ' ', (string) ($_SERVER['HTTP_USER_AGENT'] ?? 'unknown')), 0, 155);
    $stmt = $pdo->prepare('INSERT INTO ob_audit_log (event_type, ip_masked, ua_summary, detail, created_at) VALUES (?, ?, ?, ?, ?)');
    $stmt->execute([$eventType, $ipMasked, $ua, substr($detail, 0, 250), gmdate('Y-m-d\TH:i:s\Z')]);
    // Keep last 200 entries
    $pdo->exec('DELETE FROM ob_audit_log WHERE id NOT IN (SELECT id FROM (SELECT id FROM ob_audit_log ORDER BY id DESC LIMIT 200) t)');
}

function getAuthContext(PDO $pdo, array $config, string $cookieName): array
{
    // 1. Bearer sync token (Local OmniBase desktop sync)
    $bearer = getBearerToken();
    $syncToken = (string) ($config['sync_token'] ?? '');
    if ($bearer !== '' && $syncToken !== '' && hash_equals($syncToken, $bearer)) {
        return ['authenticated' => true, 'mode' => 'bearer', 'csrfToken' => null, 'sessionHash' => null];
    }

    // 2. Server-side revocable session cookie (Web / Mobile PWA)
    $cookie = (string) ($_COOKIE[$cookieName] ?? '');
    if ($cookie !== '' && strlen($cookie) >= 32) {
        $tokenHash = hash('sha256', $cookie);
        $stmt = $pdo->prepare('SELECT token_hash, csrf_token, expires_at FROM ob_sessions WHERE token_hash = ? LIMIT 1');
        $stmt->execute([$tokenHash]);
        $row = $stmt->fetch();
        if ($row && (int) $row['expires_at'] > time()) {
            $pdo->prepare('UPDATE ob_sessions SET last_seen_at = ? WHERE token_hash = ?')->execute([time(), $tokenHash]);
            return [
                'authenticated' => true,
                'mode' => 'cookie',
                'csrfToken' => (string) $row['csrf_token'],
                'sessionHash' => $tokenHash,
            ];
        }
    }

    return ['authenticated' => false, 'mode' => 'none', 'csrfToken' => null, 'sessionHash' => null];
}

function enforceCsrfIfCookie(array $auth, string $hostHeader): void
{
    if ($auth['mode'] !== 'cookie') {
        return; // Bearer API calls are not vulnerable to cookie CSRF
    }
    $origin = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
    if ($origin !== '') {
        $originHost = (string) (parse_url($origin, PHP_URL_HOST) ?: '');
        if ($originHost === '' || strcasecmp($originHost, $hostHeader) !== 0) {
            sendJson(403, ['ok' => false, 'error' => 'CSRF koruma engeli (Origin uyuşmuyor)']);
        }
    }
    $clientCsrf = (string) ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? '');
    $expectedCsrf = (string) ($auth['csrfToken'] ?? '');
    if ($clientCsrf === '' || $expectedCsrf === '' || !hash_equals($expectedCsrf, $clientCsrf)) {
        sendJson(403, ['ok' => false, 'error' => 'Geçersiz CSRF anahtarı, sayfayı yenileyin']);
    }
}

function setSessionCookie(string $cookieName, string $value, int $expires): void
{
    $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
    setcookie($cookieName, $value, [
        'expires' => $expires,
        'path' => '/',
        'secure' => $isHttps,
        'httponly' => true,
        'samesite' => 'Strict',
    ]);
}

$route = trim((string) ($_GET['route'] ?? 'health'), '/');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

try {
    $pdo = connectDb($config['db'] ?? []);
    // Prune expired sessions occasionally
    $pdo->prepare('DELETE FROM ob_sessions WHERE expires_at < ?')->execute([time()]);

    // Minimal public health endpoint (never exposes DB errors or internals)
    if ($route === 'health' && $method === 'GET') {
        $pdo->query('SELECT 1');
        sendJson(200, [
            'ok' => true,
            'name' => 'OmniBase Cloud',
            'dbConnected' => true,
            'authRequired' => true,
        ]);
    }

    $auth = getAuthContext($pdo, $config, $cookieName);
    $totpEnabled = trim((string) ($config['totp_secret'] ?? '')) !== '';

    if ($route === 'auth/status' && $method === 'GET') {
        sendJson(200, [
            'ok' => true,
            'authRequired' => true,
            'authenticated' => $auth['authenticated'],
            'totpRequired' => $totpEnabled,
            'csrfToken' => $auth['authenticated'] ? $auth['csrfToken'] : null,
            'domain' => $config['domain'] ?? 'omnibase.com.tr',
        ]);
    }

    if ($route === 'auth/login' && $method === 'POST') {
        $ipHash = hashSecret(getClientIp(), $config);
        $now = time();

        // Check brute-force lockout
        $attStmt = $pdo->prepare('SELECT fail_count, first_fail_at, locked_until FROM ob_auth_attempts WHERE ip_hash = ?');
        $attStmt->execute([$ipHash]);
        $att = $attStmt->fetch();
        if ($att && (int) $att['locked_until'] > $now) {
            $retryAfter = (int) $att['locked_until'] - $now;
            header('Retry-After: ' . $retryAfter);
            sendJson(429, [
                'ok' => false,
                'error' => sprintf('Çok fazla hatalı deneme. %d dakika sonra tekrar deneyin.', (int) ceil($retryAfter / 60)),
                'retryAfter' => $retryAfter,
            ]);
        }

        $body = readJsonBody();
        $pw = (string) ($body['password'] ?? '');
        $totpCode = trim((string) ($body['totp'] ?? ''));

        $pwOk = verifyPassword($pw, $config);
        $totpOk = !$totpEnabled || verifyTotp((string) $config['totp_secret'], $totpCode);

        if (!$pwOk || !$totpOk) {
            usleep(350000); // 350ms anti-brute-force delay
            $failCount = ($att && ($now - (int) $att['first_fail_at']) < $lockoutSeconds)
                ? ((int) $att['fail_count'] + 1)
                : 1;
            $firstFail = ($att && ($now - (int) $att['first_fail_at']) < $lockoutSeconds)
                ? (int) $att['first_fail_at']
                : $now;
            $lockedUntil = ($failCount >= $maxAttempts) ? ($now + $lockoutSeconds) : 0;

            $pdo->prepare(
                'INSERT INTO ob_auth_attempts (ip_hash, fail_count, first_fail_at, locked_until)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE fail_count = VALUES(fail_count), first_fail_at = VALUES(first_fail_at), locked_until = VALUES(locked_until)'
            )->execute([$ipHash, $failCount, $firstFail, $lockedUntil]);

            logAudit($pdo, $lockedUntil > 0 ? 'login_lockout' : 'login_failed', !$pwOk ? 'Hatalı şifre' : 'Hatalı 2FA kodu');

            if ($lockedUntil > 0) {
                header('Retry-After: ' . $lockoutSeconds);
                sendJson(429, ['ok' => false, 'error' => '5 hatalı deneme nedeniyle IP 15 dakika kilitlendi.']);
            }
            $remaining = $maxAttempts - $failCount;
            sendJson(401, [
                'ok' => false,
                'error' => (!$pwOk ? 'Hatalı şifre' : 'Hatalı 2FA doğrulama kodu') . " (Kalan deneme: {$remaining})",
            ]);
        }

        // Reset failed attempts & issue fresh revocable session
        $pdo->prepare('DELETE FROM ob_auth_attempts WHERE ip_hash = ?')->execute([$ipHash]);

        $rawToken = bin2hex(random_bytes(32));
        $tokenHash = hash('sha256', $rawToken);
        $csrfToken = bin2hex(random_bytes(32));
        $expiresAt = $now + $sessionTtl;
        $ua = substr(preg_replace('/[\r\n\t]+/', ' ', (string) ($_SERVER['HTTP_USER_AGENT'] ?? 'unknown')), 0, 155);

        $pdo->prepare(
            'INSERT INTO ob_sessions (token_hash, csrf_token, ip_masked, ua_summary, created_at, last_seen_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)'
        )->execute([$tokenHash, $csrfToken, maskIp(getClientIp()), $ua, $now, $now, $expiresAt]);

        setSessionCookie($cookieName, $rawToken, $expiresAt);
        logAudit($pdo, 'login_success', 'Web/PWA oturumu açıldı');

        sendJson(200, [
            'ok' => true,
            'authenticated' => true,
            'csrfToken' => $csrfToken,
        ]);
    }

    if ($route === 'auth/logout' && $method === 'POST') {
        if ($auth['authenticated'] && $auth['sessionHash']) {
            enforceCsrfIfCookie($auth, $hostHeader);
            $pdo->prepare('DELETE FROM ob_sessions WHERE token_hash = ?')->execute([$auth['sessionHash']]);
            logAudit($pdo, 'logout', 'Oturum kapatıldı');
        }
        setSessionCookie($cookieName, '', time() - 3600);
        sendJson(200, ['ok' => true]);
    }

    // -------------------------------------------------------------------------
    // ALL ROUTES BELOW REQUIRE AUTHENTICATION
    // -------------------------------------------------------------------------
    if (!$auth['authenticated']) {
        sendJson(401, ['ok' => false, 'error' => 'Oturum gerekli', 'authRequired' => true]);
    }

    if (in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true)) {
        enforceCsrfIfCookie($auth, $hostHeader);
    }

    $nowIso = gmdate('Y-m-d\TH:i:s\Z');

    if ($route === 'auth/logout-all' && $method === 'POST') {
        $pdo->exec('DELETE FROM ob_sessions');
        logAudit($pdo, 'logout_all', 'Tüm cihazlardaki oturumlar sonlandırıldı');
        setSessionCookie($cookieName, '', time() - 3600);
        sendJson(200, ['ok' => true]);
    }

    if ($route === 'security/overview' && $method === 'GET') {
        $sessions = $pdo->query('SELECT token_hash, ip_masked, ua_summary, created_at, last_seen_at, expires_at FROM ob_sessions ORDER BY last_seen_at DESC')->fetchAll();
        $safeSessions = array_map(function ($s) use ($auth) {
            return [
                'id' => substr((string) $s['token_hash'], 0, 12),
                'current' => $auth['sessionHash'] && hash_equals((string) $s['token_hash'], (string) $auth['sessionHash']),
                'ip' => $s['ip_masked'],
                'ua' => $s['ua_summary'],
                'createdAt' => gmdate('Y-m-d\TH:i:s\Z', (int) $s['created_at']),
                'lastSeenAt' => gmdate('Y-m-d\TH:i:s\Z', (int) $s['last_seen_at']),
            ];
        }, $sessions);
        $logs = $pdo->query('SELECT event_type, ip_masked, ua_summary, detail, created_at FROM ob_audit_log ORDER BY id DESC LIMIT 40')->fetchAll();
        sendJson(200, [
            'ok' => true,
            'totpEnabled' => $totpEnabled,
            'passwordHashed' => trim((string) ($config['auth_password_hash'] ?? '')) !== '',
            'sessions' => $safeSessions,
            'auditLogs' => $logs,
        ]);
    }

    // -------------------------------------------------------------------------
    // SYNC PUSH (Local OmniBase -> MySQL Cloud Backup)
    // -------------------------------------------------------------------------
    if ($route === 'sync/push' && $method === 'POST') {
        $body = readJsonBody();
        $counts = ['projects' => 0, 'notes' => 0, 'facts' => 0, 'conversations' => 0, 'codeDecisions' => 0, 'codeCheckpoints' => 0];

        $pdo->beginTransaction();
        try {
            $stmtProj = $pdo->prepare(
                "INSERT INTO ob_projects (slug, name, description, keywords_json, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   name = IF(VALUES(updated_at) >= updated_at, VALUES(name), name),
                   description = IF(VALUES(updated_at) >= updated_at, VALUES(description), description),
                   keywords_json = IF(VALUES(updated_at) >= updated_at, VALUES(keywords_json), keywords_json),
                   status = IF(VALUES(updated_at) >= updated_at, VALUES(status), status),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['projects'] ?? []) as $p) {
                if (empty($p['slug']) || empty($p['name'])) continue;
                $stmtProj->execute([
                    (string) $p['slug'],
                    (string) $p['name'],
                    (string) ($p['description'] ?? ''),
                    (string) ($p['keywords_json'] ?? '[]'),
                    (string) ($p['status'] ?? 'active'),
                    (string) ($p['created_at'] ?? $nowIso),
                    (string) ($p['updated_at'] ?? $nowIso),
                ]);
                $counts['projects']++;
            }

            $stmtNote = $pdo->prepare(
                "INSERT INTO ob_notes (rel_path, title, project_slug, content, updated_at, content_hash)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   title = IF(VALUES(updated_at) >= updated_at, VALUES(title), title),
                   project_slug = IF(VALUES(updated_at) >= updated_at, VALUES(project_slug), project_slug),
                   content = IF(VALUES(updated_at) >= updated_at, VALUES(content), content),
                   content_hash = IF(VALUES(updated_at) >= updated_at, VALUES(content_hash), content_hash),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['notes'] ?? []) as $n) {
                $relPath = (string) ($n['rel_path'] ?? $n['path'] ?? '');
                if ($relPath === '') continue;
                $relPath = normalizeRelPath($relPath);
                $content = (string) ($n['content'] ?? '');
                $stmtNote->execute([
                    $relPath,
                    (string) ($n['title'] ?? basename($relPath)),
                    isset($n['project_slug']) && $n['project_slug'] !== '' ? (string) $n['project_slug'] : null,
                    $content,
                    (string) ($n['updated_at'] ?? $nowIso),
                    (string) ($n['content_hash'] ?? hash('sha256', $content)),
                ]);
                $counts['notes']++;
            }

            $stmtFact = $pdo->prepare(
                "INSERT INTO ob_facts (id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   category = IF(VALUES(updated_at) >= updated_at, VALUES(category), category),
                   fact_key = IF(VALUES(updated_at) >= updated_at, VALUES(fact_key), fact_key),
                   value = IF(VALUES(updated_at) >= updated_at, VALUES(value), value),
                   project_slug = IF(VALUES(updated_at) >= updated_at, VALUES(project_slug), project_slug),
                   status = IF(VALUES(updated_at) >= updated_at, VALUES(status), status),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['facts'] ?? []) as $f) {
                if (empty($f['id']) || empty($f['fact_key'])) continue;
                $stmtFact->execute([
                    (string) $f['id'],
                    (string) ($f['category'] ?? 'genel'),
                    (string) $f['fact_key'],
                    (string) ($f['value'] ?? ''),
                    isset($f['project_slug']) && $f['project_slug'] !== '' ? (string) $f['project_slug'] : null,
                    (string) ($f['source_ai'] ?? 'manual'),
                    (float) ($f['confidence'] ?? 0.85),
                    (string) ($f['status'] ?? 'active'),
                    (string) ($f['created_at'] ?? $nowIso),
                    (string) ($f['updated_at'] ?? $nowIso),
                ]);
                $counts['facts']++;
            }

            $stmtConv = $pdo->prepare(
                "INSERT INTO ob_conversations (id, external_id, source_ai, title, project_slug, summary, messages_json, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   title = VALUES(title), project_slug = VALUES(project_slug),
                   summary = VALUES(summary), messages_json = VALUES(messages_json),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['conversations'] ?? []) as $c) {
                if (empty($c['id'])) continue;
                $msgs = is_array($c['messages'] ?? null)
                    ? json_encode($c['messages'], JSON_UNESCAPED_UNICODE)
                    : (string) ($c['messages_json'] ?? '[]');
                $stmtConv->execute([
                    (string) $c['id'],
                    isset($c['external_id']) ? (string) $c['external_id'] : null,
                    (string) ($c['source_ai'] ?? 'manual'),
                    (string) ($c['title'] ?? 'Sohbet'),
                    isset($c['project_slug']) && $c['project_slug'] !== '' ? (string) $c['project_slug'] : null,
                    (string) ($c['summary'] ?? ''),
                    $msgs,
                    (string) ($c['created_at'] ?? $nowIso),
                    (string) ($c['updated_at'] ?? $nowIso),
                ]);
                $counts['conversations']++;
            }

            $stmtDec = $pdo->prepare(
                "INSERT INTO ob_code_decisions (id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   kind = VALUES(kind), title = VALUES(title), rationale = VALUES(rationale),
                   files_json = VALUES(files_json), status = VALUES(status),
                   updated_at = GREATEST(updated_at, VALUES(updated_at))"
            );
            foreach (($body['codeDecisions'] ?? []) as $d) {
                if (empty($d['id']) || empty($d['project_slug'])) continue;
                $stmtDec->execute([
                    (string) $d['id'],
                    (string) $d['project_slug'],
                    (string) ($d['kind'] ?? 'karar'),
                    (string) ($d['title'] ?? 'Karar'),
                    (string) ($d['rationale'] ?? ''),
                    (string) ($d['files_json'] ?? '[]'),
                    (string) ($d['source_tool'] ?? 'manual'),
                    (string) ($d['status'] ?? 'active'),
                    (string) ($d['created_at'] ?? $nowIso),
                    (string) ($d['updated_at'] ?? $nowIso),
                ]);
                $counts['codeDecisions']++;
            }

            $stmtCp = $pdo->prepare(
                "INSERT INTO ob_code_checkpoints (id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   summary = VALUES(summary), completed_json = VALUES(completed_json),
                   next_steps_json = VALUES(next_steps_json), changed_files_json = VALUES(changed_files_json),
                   open_blockers_json = VALUES(open_blockers_json)"
            );
            foreach (($body['codeCheckpoints'] ?? []) as $cp) {
                if (empty($cp['id']) || empty($cp['project_slug'])) continue;
                $stmtCp->execute([
                    (string) $cp['id'],
                    (string) $cp['project_slug'],
                    (string) ($cp['summary'] ?? ''),
                    (string) ($cp['completed_json'] ?? '[]'),
                    (string) ($cp['next_steps_json'] ?? '[]'),
                    (string) ($cp['changed_files_json'] ?? '[]'),
                    (string) ($cp['open_blockers_json'] ?? '[]'),
                    (string) ($cp['source_tool'] ?? 'manual'),
                    (string) ($cp['trigger_kind'] ?? 'manual'),
                    (string) ($cp['created_at'] ?? $nowIso),
                ]);
                $counts['codeCheckpoints']++;
            }

            $pdo->prepare(
                "INSERT INTO ob_sync_meta (meta_key, meta_value, updated_at)
                 VALUES ('last_push_at', ?, ?)
                 ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value), updated_at = VALUES(updated_at)"
            )->execute([$nowIso, $nowIso]);

            $pdo->commit();
        } catch (Throwable $e) {
            $pdo->rollBack();
            throw $e;
        }

        logAudit($pdo, 'sync_push', sprintf('%d not, %d hafıza, %d sohbet', $counts['notes'], $counts['facts'], $counts['conversations']));
        sendJson(200, ['ok' => true, 'counts' => $counts, 'syncedAt' => $nowIso]);
    }

    // -------------------------------------------------------------------------
    // SYNC PULL (MySQL Cloud Backup -> Local OmniBase)
    // -------------------------------------------------------------------------
    if ($route === 'sync/pull' && $method === 'GET') {
        $projects = $pdo->query('SELECT * FROM ob_projects ORDER BY name ASC')->fetchAll();
        $notes = $pdo->query('SELECT * FROM ob_notes ORDER BY updated_at DESC')->fetchAll();
        $facts = $pdo->query('SELECT * FROM ob_facts ORDER BY updated_at DESC')->fetchAll();
        $convsRaw = $pdo->query('SELECT * FROM ob_conversations ORDER BY updated_at DESC')->fetchAll();
        $conversations = [];
        foreach ($convsRaw as $c) {
            $msgs = json_decode((string) ($c['messages_json'] ?? '[]'), true);
            $c['messages'] = is_array($msgs) ? $msgs : [];
            unset($c['messages_json']);
            $conversations[] = $c;
        }
        $codeDecisions = $pdo->query('SELECT * FROM ob_code_decisions ORDER BY updated_at DESC')->fetchAll();
        $codeCheckpoints = $pdo->query('SELECT * FROM ob_code_checkpoints ORDER BY created_at DESC')->fetchAll();
        $metaRow = $pdo->query("SELECT meta_value FROM ob_sync_meta WHERE meta_key = 'last_push_at'")->fetch();

        sendJson(200, [
            'ok' => true,
            'lastSyncAt' => $metaRow ? $metaRow['meta_value'] : null,
            'projects' => $projects,
            'notes' => $notes,
            'facts' => $facts,
            'conversations' => $conversations,
            'codeDecisions' => $codeDecisions,
            'codeCheckpoints' => $codeCheckpoints,
        ]);
    }

    // -------------------------------------------------------------------------
    // FULL WEB / MOBILE PWA ENDPOINTS
    // -------------------------------------------------------------------------
    if ($route === 'bootstrap' && $method === 'GET') {
        $projects = $pdo->query('SELECT slug, name, description, status FROM ob_projects ORDER BY name ASC')->fetchAll();
        $notes = $pdo->query('SELECT rel_path, title, project_slug, updated_at FROM ob_notes ORDER BY updated_at DESC')->fetchAll();
        $facts = $pdo->query("SELECT id, category, fact_key, value, project_slug, source_ai, updated_at FROM ob_facts WHERE status = 'active' ORDER BY updated_at DESC")->fetchAll();
        $conversations = $pdo->query('SELECT id, source_ai, title, project_slug, summary, updated_at FROM ob_conversations ORDER BY updated_at DESC LIMIT 250')->fetchAll();
        $codeDecisions = $pdo->query("SELECT id, project_slug, kind, title, rationale, source_tool, updated_at FROM ob_code_decisions WHERE status = 'active' ORDER BY updated_at DESC LIMIT 150")->fetchAll();
        $codeCheckpoints = $pdo->query('SELECT id, project_slug, summary, next_steps_json, source_tool, created_at FROM ob_code_checkpoints ORDER BY created_at DESC LIMIT 80')->fetchAll();
        $metaRow = $pdo->query("SELECT meta_value FROM ob_sync_meta WHERE meta_key = 'last_push_at'")->fetch();

        sendJson(200, [
            'ok' => true,
            'lastSyncAt' => $metaRow ? $metaRow['meta_value'] : null,
            'projects' => $projects,
            'notes' => $notes,
            'facts' => $facts,
            'conversations' => $conversations,
            'codeDecisions' => $codeDecisions,
            'codeCheckpoints' => $codeCheckpoints,
        ]);
    }

    if ($route === 'note' && $method === 'GET') {
        $relPath = normalizeRelPath((string) ($_GET['path'] ?? ''));
        $stmt = $pdo->prepare('SELECT * FROM ob_notes WHERE rel_path = ?');
        $stmt->execute([$relPath]);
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
            $slugTitle = preg_replace('/[^a-zA-Z0-9_-]+/', '-', $title ?: 'not');
            $slugTitle = trim((string) $slugTitle, '-') ?: ('not-' . time());
            $relPath = '04-Bilgi-Bankasi/' . $slugTitle . '.md';
        } else {
            $relPath = normalizeRelPath($rawPath);
        }
        if ($title === '') {
            $title = basename($relPath, '.md');
        }
        $hash = hash('sha256', $content);
        $stmt = $pdo->prepare(
            "INSERT INTO ob_notes (rel_path, title, project_slug, content, updated_at, content_hash)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               title = VALUES(title), project_slug = VALUES(project_slug),
               content = VALUES(content), updated_at = VALUES(updated_at), content_hash = VALUES(content_hash)"
        );
        $stmt->execute([$relPath, $title, $projectSlug !== '' ? $projectSlug : null, $content, $nowIso, $hash]);
        sendJson(200, ['ok' => true, 'rel_path' => $relPath, 'updated_at' => $nowIso]);
    }

    if ($route === 'note' && $method === 'DELETE') {
        $relPath = normalizeRelPath((string) ($_GET['path'] ?? ''));
        $pdo->prepare('DELETE FROM ob_notes WHERE rel_path = ?')->execute([$relPath]);
        sendJson(200, ['ok' => true]);
    }

    if ($route === 'fact' && $method === 'POST') {
        $body = readJsonBody();
        $value = trim((string) ($body['value'] ?? ''));
        if ($value === '') sendJson(400, ['ok' => false, 'error' => 'Bilgi içeriği boş olamaz']);
        $category = trim((string) ($body['category'] ?? 'genel')) ?: 'genel';
        $projectSlug = trim((string) ($body['project_slug'] ?? ''));
        $factKey = trim((string) ($body['fact_key'] ?? ''));
        if ($factKey === '') {
            $factKey = 'web-' . substr(hash('sha256', $value . $nowIso), 0, 12);
        }
        $id = 'fact_web_' . bin2hex(random_bytes(8));
        $stmt = $pdo->prepare(
            "INSERT INTO ob_facts (id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'manual', 0.95, 'active', ?, ?)"
        );
        $stmt->execute([$id, $category, $factKey, $value, $projectSlug !== '' ? $projectSlug : null, $nowIso, $nowIso]);
        sendJson(200, ['ok' => true, 'id' => $id, 'updated_at' => $nowIso]);
    }

    if ($route === 'conversation' && $method === 'GET') {
        $id = trim((string) ($_GET['id'] ?? ''));
        if ($id === '') sendJson(400, ['ok' => false, 'error' => 'id gerekli']);
        $stmt = $pdo->prepare('SELECT * FROM ob_conversations WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        if (!$row) sendJson(404, ['ok' => false, 'error' => 'Sohbet bulunamadı']);
        $msgs = json_decode((string) ($row['messages_json'] ?? '[]'), true);
        $row['messages'] = is_array($msgs) ? $msgs : [];
        unset($row['messages_json']);
        sendJson(200, ['ok' => true, 'conversation' => $row]);
    }

    sendJson(404, ['ok' => false, 'error' => 'Endpoint bulunamadı']);
} catch (Throwable $e) {
    // Never leak internal stack traces or DB credentials to public clients
    sendJson(500, ['ok' => false, 'error' => 'Sunucu işlem hatası']);
}
