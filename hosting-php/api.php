<?php
declare(strict_types=1);

/**
 * OmniBase Cloud — Zero-Dependency PHP 8 + PDO MySQL Sync & Mobile PWA API
 * Works on standard cPanel shared hosting without Node.js.
 */

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

$configFile = __DIR__ . '/config.php';
if (!is_file($configFile)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'config.php bulunamadı. config.example.php dosyasını config.php olarak kopyalayın.']);
    exit;
}

$config = require $configFile;
$cookieName = 'omnibase_cloud_session';
$sessionTtl = 60 * 60 * 24 * 30; // 30 days

// CORS for local OmniBase desktop app (127.0.0.1 / localhost) & own domain
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($origin !== '') {
    $host = $_SERVER['HTTP_HOST'] ?? '';
    $isLocal = (bool) preg_match('/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i', $origin);
    $originHost = parse_url($origin, PHP_URL_HOST) ?: '';
    $isSameDomain = $originHost !== '' && strcasecmp($originHost, preg_replace('/:\d+$/', '', $host)) === 0;
    if ($isLocal || $isSameDomain) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Access-Control-Allow-Credentials: true');
        header('Vary: Origin');
    }
}
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type, Authorization');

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
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : [];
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

function createSessionToken(string $secret, int $ttl): string
{
    $exp = time() + $ttl;
    $nonce = bin2hex(random_bytes(12));
    $payload = $exp . '.' . $nonce;
    $sig = hash_hmac('sha256', $payload, $secret);
    return $payload . '.' . $sig;
}

function verifySessionToken(string $token, string $secret): bool
{
    $parts = explode('.', $token);
    if (count($parts) !== 3) {
        return false;
    }
    [$expStr, $nonce, $sig] = $parts;
    if (!ctype_digit($expStr) || (int) $expStr < time()) {
        return false;
    }
    $expected = hash_hmac('sha256', $expStr . '.' . $nonce, $secret);
    return hash_equals($expected, $sig);
}

function isAuthenticated(array $config, string $cookieName): bool
{
    $bearer = getBearerToken();
    $syncToken = (string) ($config['sync_token'] ?? '');
    if ($bearer !== '' && $syncToken !== '' && hash_equals($syncToken, $bearer)) {
        return true;
    }
    $cookie = (string) ($_COOKIE[$cookieName] ?? '');
    $secret = (string) ($config['session_secret'] ?? $syncToken);
    if ($cookie !== '' && $secret !== '' && verifySessionToken($cookie, $secret)) {
        return true;
    }
    return false;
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
    ];
    foreach ($ddls as $sql) {
        $pdo->exec($sql);
    }
}

$route = trim((string) ($_GET['route'] ?? 'health'), '/');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

try {
    // Public routes
    if ($route === 'auth/status' && $method === 'GET') {
        sendJson(200, [
            'ok' => true,
            'authRequired' => true,
            'authenticated' => isAuthenticated($config, $cookieName),
            'domain' => $config['domain'] ?? 'omnibase.com.tr',
        ]);
    }

    if ($route === 'auth/login' && $method === 'POST') {
        $body = readJsonBody();
        $pw = trim((string) ($body['password'] ?? ''));
        $expectedPw = (string) ($config['auth_password'] ?? '');
        $syncToken = (string) ($config['sync_token'] ?? '');
        $valid = ($expectedPw !== '' && hash_equals($expectedPw, $pw))
            || ($syncToken !== '' && hash_equals($syncToken, $pw));
        if (!$valid) {
            sendJson(401, ['ok' => false, 'error' => 'Hatalı şifre']);
        }
        $secret = (string) ($config['session_secret'] ?? $syncToken);
        $token = createSessionToken($secret, $sessionTtl);
        $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
            || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
        setcookie($cookieName, $token, [
            'expires' => time() + $sessionTtl,
            'path' => '/',
            'secure' => $isHttps,
            'httponly' => true,
            'samesite' => 'Lax',
        ]);
        sendJson(200, ['ok' => true, 'authenticated' => true]);
    }

    if ($route === 'auth/logout' && $method === 'POST') {
        setcookie($cookieName, '', ['expires' => time() - 3600, 'path' => '/', 'httponly' => true, 'samesite' => 'Lax']);
        sendJson(200, ['ok' => true]);
    }

    if ($route === 'health' && $method === 'GET') {
        $dbOk = false;
        $dbErr = null;
        try {
            $pdo = connectDb($config['db'] ?? []);
            $pdo->query('SELECT 1');
            $dbOk = true;
        } catch (Throwable $e) {
            $dbErr = $e->getMessage();
        }
        sendJson(200, [
            'ok' => $dbOk,
            'name' => 'OmniBase Cloud',
            'domain' => $config['domain'] ?? 'omnibase.com.tr',
            'storage' => 'mysql',
            'dbConnected' => $dbOk,
            'dbError' => $dbErr,
            'authRequired' => true,
        ]);
    }

    // All remaining routes require authentication (session cookie or Bearer sync_token)
    if (!isAuthenticated($config, $cookieName)) {
        sendJson(401, ['ok' => false, 'error' => 'Oturum gerekli', 'authRequired' => true]);
    }

    $pdo = connectDb($config['db'] ?? []);
    $nowIso = gmdate('Y-m-d\TH:i:s\Z');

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
                   title = VALUES(title),
                   project_slug = VALUES(project_slug),
                   summary = VALUES(summary),
                   messages_json = VALUES(messages_json),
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

            $stmtMeta = $pdo->prepare(
                "INSERT INTO ob_sync_meta (meta_key, meta_value, updated_at)
                 VALUES ('last_push_at', ?, ?)
                 ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value), updated_at = VALUES(updated_at)"
            );
            $stmtMeta->execute([$nowIso, $nowIso]);

            $pdo->commit();
        } catch (Throwable $e) {
            $pdo->rollBack();
            throw $e;
        }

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
    // MOBILE PWA ENDPOINTS
    // -------------------------------------------------------------------------
    if ($route === 'bootstrap' && $method === 'GET') {
        $projects = $pdo->query('SELECT slug, name, description, status FROM ob_projects ORDER BY name ASC')->fetchAll();
        $notes = $pdo->query('SELECT rel_path, title, project_slug, updated_at FROM ob_notes ORDER BY updated_at DESC')->fetchAll();
        $facts = $pdo->query("SELECT id, category, fact_key, value, project_slug, source_ai, updated_at FROM ob_facts WHERE status = 'active' ORDER BY updated_at DESC")->fetchAll();
        $conversations = $pdo->query('SELECT id, source_ai, title, project_slug, summary, updated_at FROM ob_conversations ORDER BY updated_at DESC LIMIT 200')->fetchAll();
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
        $relPath = (string) ($_GET['path'] ?? '');
        if ($relPath === '') sendJson(400, ['ok' => false, 'error' => 'path gerekli']);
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
        $relPath = trim((string) ($body['rel_path'] ?? ''));
        if ($relPath === '') {
            $slugTitle = preg_replace('/[^a-zA-Z0-9_-]+/', '-', $title ?: 'mobil-not');
            $slugTitle = trim((string) $slugTitle, '-') ?: ('not-' . time());
            $relPath = '04-Bilgi-Bankasi/' . $slugTitle . '.md';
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

    if ($route === 'fact' && $method === 'POST') {
        $body = readJsonBody();
        $value = trim((string) ($body['value'] ?? ''));
        if ($value === '') sendJson(400, ['ok' => false, 'error' => 'Bilgi içeriği boş olamaz']);
        $category = trim((string) ($body['category'] ?? 'genel')) ?: 'genel';
        $projectSlug = trim((string) ($body['project_slug'] ?? ''));
        $factKey = trim((string) ($body['fact_key'] ?? ''));
        if ($factKey === '') {
            $factKey = 'mobil-' . substr(hash('sha256', $value . $nowIso), 0, 12);
        }
        $id = 'fact_mob_' . bin2hex(random_bytes(8));
        $stmt = $pdo->prepare(
            "INSERT INTO ob_facts (id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'manual', 0.95, 'active', ?, ?)"
        );
        $stmt->execute([$id, $category, $factKey, $value, $projectSlug !== '' ? $projectSlug : null, $nowIso, $nowIso]);
        sendJson(200, ['ok' => true, 'id' => $id, 'updated_at' => $nowIso]);
    }

    if ($route === 'conversation' && $method === 'GET') {
        $id = (string) ($_GET['id'] ?? '');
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

    sendJson(404, ['ok' => false, 'error' => 'Endpoint bulunamadı: ' . $route]);
} catch (Throwable $e) {
    sendJson(500, ['ok' => false, 'error' => $e->getMessage()]);
}
