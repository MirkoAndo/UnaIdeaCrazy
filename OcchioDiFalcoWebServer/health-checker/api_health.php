<?php
declare(strict_types=1);

/**
 * Server Health Checker — Backend API Proxy, PHP Fallback & MySQL Event Logger
 *
 * Ruoli principali:
 * 1. Interrogazione primaria (SSR / proxy) del listener Python OcchioDiFalco (127.0.0.1:5050).
 * 2. Modalità Fallback PHP quando il listener Python :5050 non è in ascolto.
 * 3. Persistenza append-only degli eventi (INFO, WARNING, CRITICAL) su MySQL (:3306).
 */

/**
 * Carica le configurazioni locali dal file `.env` alla radice del repository (se presente),
 * restituendo valori predefiniti sicuri per l'ambiente locale portabile.
 */
function loadHealthConfig(): array
{
    $defaults = [
        'API_HOST'             => '127.0.0.1',
        'API_PORT'             => 5050,
        'POLL_INTERVAL_MS'     => 4000,
        'POPUP_AUTOCLOSE_MS'   => 60000,
        'COMMANDS_DISABLED'    => true,
        'CPU_WARN_THRESHOLD'   => 90,
        'CPU_CRIT_THRESHOLD'   => 98,
        'RAM_WARN_THRESHOLD'   => 90,
        'DISK_WARN_THRESHOLD'  => 90,
        'DB_HOST'              => '127.0.0.1',
        'DB_PORT'              => 3306,
        'DB_USER'              => 'root',
        'DB_PASS'              => '',
        'DB_NAME'              => 'unaideacrazy_db',
    ];

    $envPath = dirname(__DIR__, 2) . DIRECTORY_SEPARATOR . '.env';
    if (is_file($envPath) && is_readable($envPath)) {
        $lines = @file($envPath, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        if (is_array($lines)) {
            foreach ($lines as $line) {
                $trimmed = trim($line);
                if ($trimmed === '' || str_starts_with($trimmed, '#') || !str_contains($trimmed, '=')) {
                    continue;
                }
                [$key, $val] = explode('=', $trimmed, 2);
                $key = trim($key);
                $val = trim(trim($val), "\"'");
                if (array_key_exists($key, $defaults)) {
                    if (is_bool($defaults[$key])) {
                        $parsedBool = filter_var($val, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE);
                        $defaults[$key] = $parsedBool ?? $defaults[$key];
                    } elseif (is_int($defaults[$key]) && is_numeric($val)) {
                        $defaults[$key] = (int) $val;
                    } else {
                        $defaults[$key] = $val;
                    }
                }
            }
        }
    }

    return $defaults;
}

/**
 * Verifica l'apertura di una porta TCP locale misurando la latenza in millisecondi.
 */
function checkLocalTcpPort(string $host, int $port, float $timeout = 0.12): array
{
    $t0 = microtime(true);
    $errno = 0;
    $errstr = '';
    $conn = @fsockopen($host, $port, $errno, $errstr, $timeout);
    $latencyMs = round((microtime(true) - $t0) * 1000, 1);

    if (is_resource($conn)) {
        fclose($conn);
        return [
            'open'       => true,
            'latency_ms' => $latencyMs,
            'detail'     => "Connessione riuscita su {$host}:{$port} (PHP socket)",
        ];
    }

    return [
        'open'       => false,
        'latency_ms' => $latencyMs,
        'detail'     => "Porta chiusa / nessun listener su {$host}:{$port} (codice {$errno})",
    ];
}

/**
 * Tenta di rilevare il PID di un processo Windows tramite `tasklist` (solo fallback PHP).
 */
function detectWindowsProcessPid(string $imageName): ?int
{
    if (PHP_OS_FAMILY !== 'Windows' || !function_exists('exec')) {
        return null;
    }

    $safeImage = preg_replace('/[^a-zA-Z0-9._-]/', '', $imageName);
    if ($safeImage === '') {
        return null;
    }

    $output = [];
    $exitCode = 1;
    @exec("tasklist /FI \"IMAGENAME eq {$safeImage}\" /FO CSV /NH 2>NUL", $output, $exitCode);
    if ($exitCode !== 0 || empty($output)) {
        return null;
    }

    $firstLine = trim((string) $output[0]);
    if ($firstLine === '' || str_starts_with($firstLine, 'INFO:')) {
        return null;
    }

    $cols = str_getcsv($firstLine, ',', '"', '');
    if (isset($cols[1]) && ctype_digit((string) $cols[1])) {
        return (int) $cols[1];
    }

    return null;
}

/**
 * Interroga il listener Python OcchioDiFalco (127.0.0.1:5050/api/health).
 * Verifica prima il socket TCP per evitare attese su porta chiusa su Windows.
 */
function fetchPythonHealthPayload(array $cfg): ?array
{
    $host = (string) $cfg['API_HOST'];
    $port = (int) $cfg['API_PORT'];

    $portProbe = checkLocalTcpPort($host, $port, 0.12);
    if (!$portProbe['open']) {
        return null;
    }

    $url = "http://{$host}:{$port}/api/health";
    $ctx = stream_context_create([
        'http' => [
            'method'  => 'GET',
            'timeout' => 1.2,
            'header'  => "Accept: application/json\r\n"
                       . "Referer: http://127.0.0.1/health-checker/\r\n"
                       . "X-Client-Service: Server-Health-Checker (PHP)\r\n",
        ],
    ]);

    $raw = @file_get_contents($url, false, $ctx);
    if ($raw === false || $raw === '') {
        return null;
    }

    $decoded = json_decode($raw, true);
    if (!is_array($decoded) || empty($decoded['ok'])) {
        return null;
    }

    $decoded['source'] = 'python_listener';
    $decoded['listener_online'] = true;
    return $decoded;
}

/**
 * Costruisce il payload di telemetria in Modalità Fallback PHP
 * mantenendo lo stesso schema JSON esposto da `occhio_di_falco/tab_requests.py`.
 */
function buildPhpFallbackPayload(array $cfg): array
{
    $docRoot = dirname(__DIR__);
    $diskTotal = @disk_total_space($docRoot);
    $diskFree  = @disk_free_space($docRoot);
    $diskTotal = is_numeric($diskTotal) ? (float) $diskTotal : 0.0;
    $diskFree  = is_numeric($diskFree) ? (float) $diskFree : 0.0;
    $diskUsed  = max(0.0, $diskTotal - $diskFree);
    $diskPct   = $diskTotal > 0 ? round(($diskUsed / $diskTotal) * 100.0, 1) : 0.0;

    $ports = [
        '80'                    => checkLocalTcpPort('127.0.0.1', 80, 0.10),
        '443'                   => checkLocalTcpPort('127.0.0.1', 443, 0.10),
        '3306'                  => checkLocalTcpPort('127.0.0.1', (int) $cfg['DB_PORT'], 0.12),
        (string) $cfg['API_PORT'] => checkLocalTcpPort((string) $cfg['API_HOST'], (int) $cfg['API_PORT'], 0.10),
    ];

    $apachePid = detectWindowsProcessPid('httpd.exe');
    $mysqlPid  = detectWindowsProcessPid('mysqld.exe');
    $mysqlOpen = (bool) ($ports['3306']['open'] ?? false);
    $apacheOpen = (bool) ($ports['80']['open'] ?? true);

    return [
        'ok'              => true,
        'listener_online' => false,
        'source'          => 'php_fallback',
        'server'          => 'PHP Fallback Backend (Listener Python :5050 Offline)',
        'endpoint'        => '/health-checker/api_health.php',
        'query'           => ['mode' => 'fallback'],
        'timestamp'       => date('Y-m-d H:i:s'),
        'host'            => [
            'os'            => php_uname('s') . ' ' . php_uname('r'),
            'listener_pid'  => null,
            'cpu_percent'   => null,
            'ram_used_mb'   => null,
            'ram_total_mb'  => null,
            'ram_free_mb'   => null,
            'ram_percent'   => null,
            'disk_used_gb'  => round($diskUsed / (1024 ** 3), 2),
            'disk_total_gb' => round($diskTotal / (1024 ** 3), 2),
            'disk_free_gb'  => round($diskFree / (1024 ** 3), 2),
            'disk_percent'  => $diskPct,
        ],
        'services'        => [
            'occhio_di_falco' => [
                'status'   => 'OFFLINE',
                'pid'      => null,
                'process'  => 'python.exe',
                'position' => 'localset',
                'link'     => '',
                'role'     => 'Orchestratore Python & GUI OcchioDiFalco',
            ],
            'APACHE' => [
                'status'   => $apacheOpen ? 'ONLINE' : 'OFFLINE',
                'pid'      => $apachePid,
                'process'  => 'httpd.exe',
                'position' => '../Servizi_UnaIdeaCrazy/Apache24',
                'link'     => 'http://127.0.0.1/',
                'role'     => 'Apache HTTP Server 2.4 (DocumentRoot: OcchioDiFalcoWebServer)',
            ],
            'MYSQL' => [
                'status'   => ($mysqlOpen || $mysqlPid !== null) ? 'ONLINE' : 'OFFLINE',
                'pid'      => $mysqlPid,
                'process'  => 'mysqld.exe',
                'position' => '../Servizi_UnaIdeaCrazy/mysql-26.10.0',
                'link'     => 'http://127.0.0.1/phpmyadmin',
                'role'     => 'MySQL Server 26.10.0 (Gestito via phpMyAdmin 5.2.3)',
            ],
            'PHP' => [
                'status'   => 'MODULO',
                'pid'      => null,
                'process'  => 'php8apache2_4.dll',
                'position' => '../Servizi_UnaIdeaCrazy/php-8.5.12x64',
                'link'     => '',
                'role'     => 'PHP ' . PHP_VERSION . ' (' . PHP_SAPI . ' — Modulo DSO integrato in Apache)',
            ],
        ],
        'ports' => $ports,
    ];
}

/**
 * Apre una connessione MySQLi verso `unaideacrazy_db` garantendo la creazione automatica
 * del database e della tabella `events` (append-only). Restituisce `null` se MySQL è offline.
 */
function openEventsDatabase(array $cfg): ?mysqli
{
    if (!class_exists('mysqli')) {
        return null;
    }

    $portProbe = checkLocalTcpPort((string) $cfg['DB_HOST'], (int) $cfg['DB_PORT'], 0.12);
    if (!$portProbe['open']) {
        return null;
    }

    mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
    try {
        $conn = new mysqli(
            (string) $cfg['DB_HOST'],
            (string) $cfg['DB_USER'],
            (string) $cfg['DB_PASS'],
            '',
            (int) $cfg['DB_PORT']
        );
        $conn->set_charset('utf8mb4');

        $dbName = preg_replace('/[^a-zA-Z0-9_]/', '', (string) $cfg['DB_NAME']) ?: 'unaideacrazy_db';
        $conn->query("CREATE DATABASE IF NOT EXISTS `{$dbName}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
        $conn->select_db($dbName);

        $conn->query(
            "CREATE TABLE IF NOT EXISTS `events` (
                `id` INT AUTO_INCREMENT PRIMARY KEY,
                `event_level` ENUM('INFO', 'WARNING', 'CRITICAL') NOT NULL,
                `event_type` VARCHAR(64) NOT NULL,
                `message` VARCHAR(255) NOT NULL,
                `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX `idx_created_at` (`created_at`),
                INDEX `idx_level` (`event_level`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        );

        return $conn;
    } catch (\Throwable $e) {
        return null;
    }
}

/**
 * Legge gli eventi più recenti dalla tabella `events` (se MySQL è raggiungibile).
 */
function fetchDbEvents(array $cfg, string $level = 'ALL', int $limit = 60): array
{
    $conn = openEventsDatabase($cfg);
    if ($conn === null) {
        return ['db_connected' => false, 'events' => []];
    }

    $limit = max(1, min($limit, 200));
    $allowedLevels = ['INFO', 'WARNING', 'CRITICAL'];
    $events = [];

    try {
        if (in_array($level, $allowedLevels, true)) {
            $stmt = $conn->prepare(
                "SELECT `id`, `event_level`, `event_type`, `message`, `created_at`
                 FROM `events`
                 WHERE `event_level` = ?
                 ORDER BY `id` DESC
                 LIMIT ?"
            );
            $stmt->bind_param('si', $level, $limit);
            $stmt->execute();
            $res = $stmt->get_result();
        } else {
            $stmt = $conn->prepare(
                "SELECT `id`, `event_level`, `event_type`, `message`, `created_at`
                 FROM `events`
                 ORDER BY `id` DESC
                 LIMIT ?"
            );
            $stmt->bind_param('i', $limit);
            $stmt->execute();
            $res = $stmt->get_result();
        }

        while ($row = $res->fetch_assoc()) {
            $events[] = [
                'id'          => (int) $row['id'],
                'event_level' => (string) $row['event_level'],
                'event_type'  => (string) $row['event_type'],
                'message'     => (string) $row['message'],
                'created_at'  => (string) $row['created_at'],
            ];
        }
        $stmt->close();
        $conn->close();
    } catch (\Throwable $e) {
        @$conn->close();
        return ['db_connected' => false, 'events' => []];
    }

    return ['db_connected' => true, 'events' => $events];
}

/**
 * Inserisce un nuovo evento append-only nella tabella MySQL `events`.
 */
function insertDbEvent(array $cfg, string $level, string $type, string $message): array
{
    $allowedLevels = ['INFO', 'WARNING', 'CRITICAL'];
    $cleanLevel = strtoupper(trim($level));
    if (!in_array($cleanLevel, $allowedLevels, true)) {
        return ['ok' => false, 'db_connected' => false, 'error' => 'Livello evento non valido'];
    }

    $cleanType = substr(preg_replace('/[^A-Z0-9_]/', '_', strtoupper(trim($type))), 0, 64) ?: 'SYSTEM_EVENT';
    $cleanMsg  = substr(trim($message), 0, 255);
    if ($cleanMsg === '') {
        return ['ok' => false, 'db_connected' => false, 'error' => 'Messaggio vuoto'];
    }

    $conn = openEventsDatabase($cfg);
    if ($conn === null) {
        return ['ok' => false, 'db_connected' => false, 'error' => 'Database MySQL non raggiungibile'];
    }

    try {
        $stmt = $conn->prepare(
            "INSERT INTO `events` (`event_level`, `event_type`, `message`) VALUES (?, ?, ?)"
        );
        $stmt->bind_param('sss', $cleanLevel, $cleanType, $cleanMsg);
        $stmt->execute();
        $insertId = (int) $stmt->insert_id;
        $stmt->close();
        $conn->close();

        return [
            'ok'           => true,
            'db_connected' => true,
            'event'        => [
                'id'          => $insertId,
                'event_level' => $cleanLevel,
                'event_type'  => $cleanType,
                'message'     => $cleanMsg,
                'created_at'  => date('Y-m-d H:i:s'),
            ],
        ];
    } catch (\Throwable $e) {
        @$conn->close();
        return ['ok' => false, 'db_connected' => false, 'error' => 'Errore salvataggio evento'];
    }
}

/**
 * Restituisce lo snapshot iniziale completo per il rendering SSR della pagina `index.php`.
 */
function getInitialHealthSnapshot(array $cfg): array
{
    $payload = fetchPythonHealthPayload($cfg);
    if ($payload === null) {
        $payload = buildPhpFallbackPayload($cfg);
    }

    $dbState = fetchDbEvents($cfg, 'ALL', 50);
    $payload['db_connected'] = $dbState['db_connected'];
    $payload['db_events']    = $dbState['events'];

    return $payload;
}

// =========================================================================
// ENDPOINT HTTP JSON (quando `api_health.php` è invocato direttamente)
// =========================================================================
$isDirectCall = !defined('HEALTH_LIB_ONLY')
    && realpath((string) ($_SERVER['SCRIPT_FILENAME'] ?? '')) === __FILE__;

if ($isDirectCall) {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');

    $cfg    = loadHealthConfig();
    $action = (string) ($_GET['action'] ?? 'status');
    $method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));

    if ($action === 'events' && $method === 'GET') {
        $level = strtoupper((string) ($_GET['level'] ?? 'ALL'));
        $limit = (int) ($_GET['limit'] ?? 60);
        $res   = fetchDbEvents($cfg, $level, $limit);
        echo json_encode(['ok' => true] + $res, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
        exit;
    }

    if ($action === 'log_event' && $method === 'POST') {
        $rawBody = file_get_contents('php://input');
        $body    = json_decode((string) $rawBody, true);
        if (!is_array($body)) {
            http_response_code(400);
            echo json_encode(['ok' => false, 'error' => 'Payload JSON non valido'], JSON_UNESCAPED_UNICODE);
            exit;
        }

        $res = insertDbEvent(
            $cfg,
            (string) ($body['event_level'] ?? 'INFO'),
            (string) ($body['event_type'] ?? 'SYSTEM_EVENT'),
            (string) ($body['message'] ?? '')
        );
        echo json_encode($res, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
        exit;
    }

    // Default (`action=status`): restituisce dati dal Python Listener oppure Fallback PHP
    $forceFallback = (($_GET['mode'] ?? '') === 'fallback');
    $payload = $forceFallback ? null : fetchPythonHealthPayload($cfg);
    if ($payload === null) {
        $payload = buildPhpFallbackPayload($cfg);
    }

    $dbState = fetchDbEvents($cfg, 'ALL', 50);
    $payload['db_connected'] = $dbState['db_connected'];
    $payload['db_events']    = $dbState['events'];

    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
    exit;
}
