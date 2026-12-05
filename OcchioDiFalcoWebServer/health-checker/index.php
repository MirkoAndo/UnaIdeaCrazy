<?php
declare(strict_types=1);

/**
 * Server Health Checker — Pagina Default Stack (/health-checker/)
 *
 * Interfaccia web di monitoraggio in tempo reale dello stack locale
 * (Apache, MySQL, OcchioDiFalco Python API Listener :5050, PHP DSO, Risorse Host & Porte TCP).
 * - Stile allineato a `occhio_di_falco/styles.py` (ThemeColors Dark/Slate).
 * - Refresh automatico ogni 4 secondi tramite API in `occhio_di_falco/tab_requests.py`,
 *   con fallback automatico su `api_health.php` se il listener Python è fermo.
 */

define('HEALTH_LIB_ONLY', true);
require_once __DIR__ . '/api_health.php';

$cfg         = loadHealthConfig();
$snapshot    = getInitialHealthSnapshot($cfg);
$pmaExists   = is_dir(dirname(__DIR__) . DIRECTORY_SEPARATOR . 'phpmyadmin');
$cloudExists = is_dir(dirname(__DIR__) . DIRECTORY_SEPARATOR . 'my-cloud');
$discExists  = is_dir(dirname(__DIR__) . DIRECTORY_SEPARATOR . 'discovery-server');

$hostInfo    = $snapshot['host'] ?? [];
$services    = $snapshot['services'] ?? [];
$ports       = $snapshot['ports'] ?? [];
$isListener  = !empty($snapshot['listener_online']);
$dbConnected = !empty($snapshot['db_connected']);
$dbEvents    = $snapshot['db_events'] ?? [];

$apInfo  = $services['APACHE'] ?? ['status' => 'OFFLINE', 'pid' => null];
$myInfo  = $services['MYSQL'] ?? ['status' => 'OFFLINE', 'pid' => null];
$odfInfo = $services['occhio_di_falco'] ?? ['status' => 'OFFLINE', 'pid' => null];
$phpInfo = $services['PHP'] ?? ['status' => 'MODULO', 'pid' => null];

$apOnline  = str_contains(strtoupper((string) ($apInfo['status'] ?? '')), 'ONLINE');
$myOnline  = str_contains(strtoupper((string) ($myInfo['status'] ?? '')), 'ONLINE');
$odfOnline = str_contains(strtoupper((string) ($odfInfo['status'] ?? '')), 'ONLINE');

$cpuPct  = $hostInfo['cpu_percent'] ?? null;
$ramPct  = $hostInfo['ram_percent'] ?? null;
$ramUsed = $hostInfo['ram_used_mb'] ?? null;
$ramTot  = $hostInfo['ram_total_mb'] ?? null;
$diskPct = $hostInfo['disk_percent'] ?? 0;

$clientConfig = [
    'apiHost'           => (string) $cfg['API_HOST'],
    'apiPort'           => (int) $cfg['API_PORT'],
    'apiBaseUrl'        => 'http://' . $cfg['API_HOST'] . ':' . $cfg['API_PORT'],
    'fallbackUrl'       => 'api_health.php',
    'pollIntervalMs'    => (int) $cfg['POLL_INTERVAL_MS'],
    'popupAutoCloseMs'  => (int) $cfg['POPUP_AUTOCLOSE_MS'],
    'commandsDisabled'  => (bool) $cfg['COMMANDS_DISABLED'],
    'thresholds'        => [
        'cpuWarning'  => (int) $cfg['CPU_WARN_THRESHOLD'],
        'cpuCritical' => (int) $cfg['CPU_CRIT_THRESHOLD'],
        'ramWarning'  => (int) $cfg['RAM_WARN_THRESHOLD'],
        'diskWarning' => (int) $cfg['DISK_WARN_THRESHOLD'],
    ],
    'initialSnapshot'   => $snapshot,
];
?>
<!DOCTYPE html>
<html lang="it">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Server Health Checker — Default Stack · UnaIdeaCrazy</title>
    <link rel="stylesheet" href="style/health.css">
</head>
<body>

    <!-- Topbar condivisa + Controlli Polling 4s -->
    <header class="topbar">
        <div class="topbar-left">
            <div class="brand">
                <div class="brand-logo" aria-hidden="true">🩺</div>
                <div class="brand-text">
                    <h1>Server Health Checker <span class="tag-stack">Default Stack</span></h1>
                    <span>Host: <?= htmlspecialchars((string) ($hostInfo['os'] ?? PHP_OS_FAMILY)) ?> · 127.0.0.1</span>
                </div>
            </div>

            <nav class="nav-links" aria-label="Navigazione servizi">
                <a href="/" class="nav-link">🏠 Portale</a>
                <a href="/health-checker/" class="nav-link active" aria-current="page">🩺 Health Checker</a>
                <?php if ($cloudExists): ?>
                    <a href="/my-cloud/" class="nav-link">☁️ My Cloud</a>
                <?php endif; ?>
                <?php if ($discExists): ?>
                    <a href="/discovery-server/" class="nav-link">🧭 Discovery Server</a>
                <?php endif; ?>
                <?php if ($pmaExists): ?>
                    <a href="/phpmyadmin/" class="nav-link" target="_blank" rel="noopener">🗄️ phpMyAdmin</a>
                <?php endif; ?>
            </nav>
        </div>

        <div class="topbar-right">
            <div id="listener-badge" class="status-badge <?= $isListener ? 'badge-online' : 'badge-offline' ?>">
                <?= $isListener
                    ? '●  API :5050 ONLINE  ·  PID ' . htmlspecialchars((string) ($hostInfo['listener_pid'] ?? '—'))
                    : '●  API :5050 OFFLINE  ·  FALLBACK PHP' ?>
            </div>

            <label class="toggle-check" title="Interroga http://127.0.0.1:5050/api/health ogni 4 secondi">
                <input type="checkbox" id="auto-refresh-toggle" checked>
                <span>Auto-Refresh (4s)</span>
                <span id="poll-countdown" class="countdown-pill">4s</span>
            </label>

            <button type="button" id="btn-refresh-now" class="btn btn-primary">
                🔄 Aggiorna Stato
            </button>
        </div>
    </header>

    <!-- Contenuto Principale -->
    <main class="main-shell">

        <!-- Sezione 1: Card Individuali dei Componenti del Default Stack -->
        <section class="stack-cards-grid" aria-label="Servizi Default Stack">

            <!-- Card Apache -->
            <article class="card" id="card-apache">
                <div class="card-header">
                    <h2 class="card-title">🪶 Apache HTTP Server</h2>
                    <span id="badge-apache" class="status-badge <?= $apOnline ? 'badge-online' : 'badge-offline' ?>">
                        <?= $apOnline
                            ? '●  ONLINE  ·  PID ' . htmlspecialchars((string) ($apInfo['pid'] ?? '—'))
                            : '●  OFFLINE  ·  PID —' ?>
                    </span>
                </div>
                <div class="card-meta">
                    <div class="text-muted">Binario: <code>httpd.exe</code> · Porta: <code>127.0.0.1:80</code></div>
                    <div class="text-muted">DocRoot: <code>OcchioDiFalcoWebServer</code> (PHP DSO)</div>
                </div>
                <div class="security-disabled-section" aria-disabled="true" title="Sezione disabilitata per motivi di sicurezza">
                    <div class="card-actions-disabled">
                        <button
                            type="button"
                            id="btn-toggle-apache"
                            class="btn <?= $apOnline ? 'btn-danger' : 'btn-success' ?>"
                            data-service="APACHE"
                            data-cmd="<?= $apOnline ? 'stop apache' : 'sv apache' ?>"
                            disabled
                            aria-disabled="true"
                            title="Disabilitato per motivi di sicurezza"
                        >
                            <?= $apOnline ? '⏹ Ferma' : '▶ Avvia' ?>
                        </button>
                    </div>
                    <p class="security-disabled-text">
                        🔒 Sezione disabilitata per motivi di sicurezza (avvio/arresto solo da OcchioDiFalco desktop).
                    </p>
                </div>
                <div class="card-links">
                    <a href="http://127.0.0.1/" target="_blank" rel="noopener" class="btn btn-default btn-full">
                        🌐 Apri Web
                    </a>
                </div>
            </article>

            <!-- Card MySQL -->
            <article class="card" id="card-mysql">
                <div class="card-header">
                    <h2 class="card-title">🐬 MySQL Database Server</h2>
                    <span id="badge-mysql" class="status-badge <?= $myOnline ? 'badge-online' : 'badge-offline' ?>">
                        <?= $myOnline
                            ? '●  ONLINE  ·  PID ' . htmlspecialchars((string) ($myInfo['pid'] ?? '—'))
                            : '●  OFFLINE  ·  PID —' ?>
                    </span>
                </div>
                <div class="card-meta">
                    <div class="text-muted">Binario: <code>mysqld.exe</code> · Porta: <code>127.0.0.1:3306</code></div>
                    <div class="text-muted">Engine: MySQL 26.10.0 · DB: <code>unaideacrazy_db</code></div>
                </div>
                <div class="security-disabled-section" aria-disabled="true" title="Sezione disabilitata per motivi di sicurezza">
                    <div class="card-actions-disabled">
                        <button
                            type="button"
                            id="btn-toggle-mysql"
                            class="btn <?= $myOnline ? 'btn-danger' : 'btn-success' ?>"
                            data-service="MYSQL"
                            data-cmd="<?= $myOnline ? 'stop mysql' : 'sv mysql' ?>"
                            disabled
                            aria-disabled="true"
                            title="Disabilitato per motivi di sicurezza"
                        >
                            <?= $myOnline ? '⏹ Ferma' : '▶ Avvia' ?>
                        </button>
                    </div>
                    <p class="security-disabled-text">
                        🔒 Sezione disabilitata per motivi di sicurezza (avvio/arresto solo da OcchioDiFalco desktop).
                    </p>
                </div>
                <div class="card-links">
                    <a href="http://127.0.0.1/phpmyadmin" target="_blank" rel="noopener" class="btn btn-default btn-full">
                        🗄️ phpMyAdmin
                    </a>
                </div>
            </article>

            <!-- Card OcchioDiFalco Python API Listener -->
            <article class="card" id="card-python">
                <div class="card-header">
                    <h2 class="card-title">🦅 OcchioDiFalco Python API</h2>
                    <span id="badge-python" class="status-badge <?= $odfOnline ? 'badge-online' : 'badge-offline' ?>">
                        <?= $odfOnline
                            ? '●  ONLINE  ·  PID ' . htmlspecialchars((string) ($odfInfo['pid'] ?? '—'))
                            : '●  OFFLINE  ·  PID —' ?>
                    </span>
                </div>
                <div class="card-meta">
                    <div class="text-muted">Binario: <code>python.exe</code> · Porta: <code>127.0.0.1:5050</code></div>
                    <div class="text-muted">Modulo: <code>occhio_di_falco/tab_requests.py</code></div>
                </div>
                <div class="card-footer-note">
                    <span id="python-mode-pill" class="mode-pill <?= $isListener ? 'mode-primary' : 'mode-fallback' ?>">
                        <?= $isListener ? 'Modalità Primaria (Bridge WMI/Socket)' : 'Modalità Fallback PHP Attiva' ?>
                    </span>
                </div>
            </article>

            <!-- Card PHP Engine -->
            <article class="card" id="card-php">
                <div class="card-header">
                    <h2 class="card-title">🐘 PHP Runtime (DSO)</h2>
                    <span id="badge-php" class="status-badge badge-module">
                        ●  <?= htmlspecialchars((string) ($phpInfo['status'] ?? 'MODULO')) ?>  ·  <?= htmlspecialchars(PHP_VERSION) ?>
                    </span>
                </div>
                <div class="card-meta">
                    <div class="text-muted">Libreria: <code>php8apache2_4.dll</code> · SAPI: <code><?= htmlspecialchars(PHP_SAPI) ?></code></div>
                    <div class="text-muted">Estensione DB: <code>mysqli</code> <?= extension_loaded('mysqli') ? '✔ Caricata' : '✖ Assente' ?></div>
                </div>
                <div class="card-footer-note">
                    <span class="mode-pill mode-module">Eseguito in-process dentro Apache HTTP</span>
                </div>
            </article>

        </section>

        <!-- Sezione 2: Telemetria Risorse & Hardware -->
        <section class="card telemetry-card" aria-label="Risorse e Hardware">
            <div class="card-header telemetry-header">
                <h2 class="card-title">💻 Risorse &amp; Hardware Macchina Ospitante</h2>
                <div class="telemetry-meta-pills">
                    <span class="text-muted">OS: <strong id="host-os"><?= htmlspecialchars((string) ($hostInfo['os'] ?? 'Windows')) ?></strong></span>
                    <span class="sep">·</span>
                    <span class="text-muted">Listener PID: <strong id="host-pid"><?= htmlspecialchars((string) ($hostInfo['listener_pid'] ?? '—')) ?></strong></span>
                    <span class="sep">·</span>
                    <span class="text-muted">Ultimo Snapshot: <strong id="host-timestamp"><?= htmlspecialchars((string) ($snapshot['timestamp'] ?? '—')) ?></strong></span>
                </div>
            </div>

            <div class="metrics-grid">
                <!-- CPU -->
                <div class="metric-item">
                    <div class="metric-label-row">
                        <span class="metric-name">CPU (0 → 100%)</span>
                        <span id="val-cpu" class="metric-value">
                            <?= $cpuPct !== null ? number_format((float) $cpuPct, 1) . ' %' : 'N/D (Richiede :5050)' ?>
                        </span>
                    </div>
                    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="<?= $cpuPct !== null ? (int) round((float) $cpuPct) : 0 ?>">
                        <div id="bar-cpu" class="progress-fill" style="width: <?= $cpuPct !== null ? min(100, max(0, (float) $cpuPct)) : 0 ?>%;"></div>
                    </div>
                    <div class="metric-sub text-muted">
                        Soglie Alert: WARNING &gt; <?= (int) $cfg['CPU_WARN_THRESHOLD'] ?>% · CRITICAL &gt; <?= (int) $cfg['CPU_CRIT_THRESHOLD'] ?>%
                    </div>
                </div>

                <!-- RAM -->
                <div class="metric-item">
                    <div class="metric-label-row">
                        <span class="metric-name">RAM (0 → 100%)</span>
                        <span id="val-ram" class="metric-value">
                            <?php if ($ramPct !== null && $ramUsed !== null && $ramTot !== null): ?>
                                <?= number_format(((float) $ramUsed) / 1024, 2) ?> / <?= number_format(((float) $ramTot) / 1024, 1) ?> GB (<?= number_format((float) $ramPct, 0) ?>%)
                            <?php else: ?>
                                N/D (Richiede :5050)
                            <?php endif; ?>
                        </span>
                    </div>
                    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="<?= $ramPct !== null ? (int) round((float) $ramPct) : 0 ?>">
                        <div id="bar-ram" class="progress-fill" style="width: <?= $ramPct !== null ? min(100, max(0, (float) $ramPct)) : 0 ?>%;"></div>
                    </div>
                    <div id="detail-ram" class="metric-sub text-muted">
                        <?= isset($hostInfo['ram_free_mb']) && $hostInfo['ram_free_mb'] !== null
                            ? 'Memoria libera: ' . number_format((float) $hostInfo['ram_free_mb'], 0, ',', '.') . ' MB (Soglia WARNING > ' . (int) $cfg['RAM_WARN_THRESHOLD'] . '%)'
                            : 'Telemetria Win32/WMI disponibile con Listener Python attivo' ?>
                    </div>
                </div>

                <!-- DISK -->
                <div class="metric-item">
                    <div class="metric-label-row">
                        <span class="metric-name">Spazio Disco (0 → 100%)</span>
                        <span id="val-disk" class="metric-value">
                            <?= number_format((float) ($hostInfo['disk_used_gb'] ?? 0), 2) ?> / <?= number_format((float) ($hostInfo['disk_total_gb'] ?? 0), 2) ?> GB (<?= number_format((float) $diskPct, 1) ?>%)
                        </span>
                    </div>
                    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="<?= (int) round((float) $diskPct) ?>">
                        <div id="bar-disk" class="progress-fill" style="width: <?= min(100, max(0, (float) $diskPct)) ?>%;"></div>
                    </div>
                    <div id="detail-disk" class="metric-sub text-muted">
                        Spazio disponibile: <?= number_format((float) ($hostInfo['disk_free_gb'] ?? 0), 2) ?> GB (Soglia WARNING &gt; <?= (int) $cfg['DISK_WARN_THRESHOLD'] ?>%)
                    </div>
                </div>
            </div>
        </section>

        <!-- Sezione 3: Tabella Servizi Default Stack & Scanner Porte TCP -->
        <section class="tables-grid">
            <!-- Tabella Servizi -->
            <div class="card table-card">
                <div class="card-header">
                    <h2 class="card-title">📊 Tabella Servizi Default Stack (<code>services</code>)</h2>
                    <div class="filter-group">
                        <label for="service-filter-input" class="text-muted">🔍 Filtra:</label>
                        <input type="search" id="service-filter-input" class="odf-input" placeholder="Apache, MySQL, PID...">
                    </div>
                </div>
                <div class="table-wrap">
                    <table class="odf-table" id="services-table">
                        <thead>
                            <tr>
                                <th>Servizio</th>
                                <th class="col-center">Status</th>
                                <th class="col-center">PID</th>
                                <th>Processo / Modulo</th>
                                <th>Posizione</th>
                                <th>Ruolo nello Stack</th>
                            </tr>
                        </thead>
                        <tbody id="services-tbody">
                            <?php foreach ($services as $key => $info):
                                $st = strtoupper((string) ($info['status'] ?? 'MODULO'));
                                $rowClass = str_contains($st, 'ONLINE') ? 'row-ok' : (str_contains($st, 'MODULO') ? 'row-mod' : 'row-err');
                            ?>
                            <tr class="<?= $rowClass ?>">
                                <td class="mono bold"><?= htmlspecialchars((string) $key) ?></td>
                                <td class="col-center status-cell"><?= htmlspecialchars($st) ?></td>
                                <td class="col-center mono"><?= htmlspecialchars((string) ($info['pid'] ?? '—')) ?></td>
                                <td class="mono"><?= htmlspecialchars((string) ($info['process'] ?? '-')) ?></td>
                                <td class="mono text-muted"><?= htmlspecialchars((string) ($info['position'] ?? '-')) ?></td>
                                <td><?= htmlspecialchars((string) ($info['role'] ?? '-')) ?></td>
                            </tr>
                            <?php endforeach; ?>
                        </tbody>
                    </table>
                </div>
            </div>

            <!-- Tabella Porte TCP -->
            <div class="card table-card">
                <div class="card-header">
                    <h2 class="card-title">🔌 Scanner Porte TCP (<code>127.0.0.1</code>)</h2>
                    <span class="text-muted">Porte standard: 80, 443, 3306, 5050</span>
                </div>
                <div class="table-wrap">
                    <table class="odf-table" id="ports-table">
                        <thead>
                            <tr>
                                <th>Endpoint</th>
                                <th>Servizio</th>
                                <th class="col-center">Stato Socket</th>
                                <th class="col-center">Latenza</th>
                                <th>Dettaglio Connessione</th>
                            </tr>
                        </thead>
                        <tbody id="ports-tbody">
                            <?php
                            $portLabels = [
                                '80'   => 'Apache HTTP Server',
                                '443'  => 'Apache HTTPS / SSL',
                                '3306' => 'MySQL Server',
                                '5050' => 'OcchioDiFalco Python API',
                            ];
                            foreach ($ports as $portNum => $pInfo):
                                $isOpen = !empty($pInfo['open']);
                            ?>
                            <tr class="<?= $isOpen ? 'row-ok' : 'row-err' ?>">
                                <td class="mono bold">127.0.0.1:<?= htmlspecialchars((string) $portNum) ?></td>
                                <td><?= htmlspecialchars($portLabels[(string) $portNum] ?? 'Servizio Locale') ?></td>
                                <td class="col-center status-cell"><?= $isOpen ? '🟢 APERTA' : '🔴 CHIUSA' ?></td>
                                <td class="col-center mono"><?= htmlspecialchars((string) ($pInfo['latency_ms'] ?? '0')) ?> ms</td>
                                <td class="text-muted"><?= htmlspecialchars((string) ($pInfo['detail'] ?? '-')) ?></td>
                            </tr>
                            <?php endforeach; ?>
                        </tbody>
                    </table>
                </div>
            </div>
        </section>

        <!-- Sezione 4: Notebook (Event Log / Console Richieste 4s / Payload JSON) -->
        <section class="notebook-section" aria-label="Eventi, Console API e Payload">
            <div class="notebook-tabs" role="tablist">
                <button type="button" class="notebook-tab active" role="tab" aria-selected="true" data-tab="events">
                    🚨 Registro Eventi (<span id="events-count"><?= count($dbEvents) ?></span>)
                </button>
                <button type="button" class="notebook-tab" role="tab" aria-selected="false" data-tab="console">
                    📡 Console Polling API (4s)
                </button>
                <button type="button" class="notebook-tab" role="tab" aria-selected="false" data-tab="payload">
                    📦 Ispettore Payload JSON (<code>tab_requests.py</code>)
                </button>
            </div>

            <div class="notebook-body card">
                <!-- Tab 1: Event Log -->
                <div class="tab-panel active" id="panel-events" role="tabpanel">
                    <div class="panel-toolbar">
                        <div class="toolbar-left">
                            <span id="db-status-badge" class="mode-pill <?= $dbConnected ? 'mode-primary' : 'mode-fallback' ?>">
                                <?= $dbConnected ? '🗄️ MySQL Event Log: ATTIVO (unaideacrazy_db.events)' : '⚠️ MySQL Offline: Log in Sessione Locale' ?>
                            </span>
                        </div>
                        <div class="toolbar-right">
                            <label for="event-level-filter" class="text-muted">Livello:</label>
                            <select id="event-level-filter" class="odf-select">
                                <option value="ALL">TUTTI</option>
                                <option value="INFO">INFO</option>
                                <option value="WARNING">WARNING</option>
                                <option value="CRITICAL">CRITICAL</option>
                            </select>
                        </div>
                    </div>
                    <div class="table-wrap table-scroll">
                        <table class="odf-table" id="events-table">
                            <thead>
                                <tr>
                                    <th class="col-center">#</th>
                                    <th>Timestamp</th>
                                    <th class="col-center">Livello</th>
                                    <th>Tipo Evento</th>
                                    <th>Messaggio</th>
                                </tr>
                            </thead>
                            <tbody id="events-tbody">
                                <?php if (empty($dbEvents)): ?>
                                    <tr>
                                        <td colspan="5" class="col-center text-muted">
                                            Nessun evento registrato finora. Il monitoraggio ogni 4 secondi registrerà automaticamente cambi di stato o anomalie.
                                        </td>
                                    </tr>
                                <?php else: ?>
                                    <?php foreach ($dbEvents as $ev):
                                        $lvl = strtoupper((string) ($ev['event_level'] ?? 'INFO'));
                                        $evClass = $lvl === 'CRITICAL' ? 'row-err' : ($lvl === 'WARNING' ? 'row-warn' : 'row-ok');
                                    ?>
                                    <tr class="<?= $evClass ?>">
                                        <td class="col-center mono"><?= htmlspecialchars((string) ($ev['id'] ?? '-')) ?></td>
                                        <td class="mono"><?= htmlspecialchars((string) ($ev['created_at'] ?? '-')) ?></td>
                                        <td class="col-center status-cell"><?= htmlspecialchars($lvl) ?></td>
                                        <td class="mono"><?= htmlspecialchars((string) ($ev['event_type'] ?? '-')) ?></td>
                                        <td><?= htmlspecialchars((string) ($ev['message'] ?? '-')) ?></td>
                                    </tr>
                                    <?php endforeach; ?>
                                <?php endif; ?>
                            </tbody>
                        </table>
                    </div>
                </div>

                <!-- Tab 2: Console Polling 4s -->
                <div class="tab-panel" id="panel-console" role="tabpanel">
                    <div class="panel-toolbar">
                        <div class="toolbar-left">
                            <span id="poll-stats" class="text-muted mono">
                                Richieste 4s: 0 · Successi (:5050): 0 · Fallback PHP: 0 · Errori: 0
                            </span>
                        </div>
                        <div class="toolbar-right">
                            <label class="toggle-check">
                                <input type="checkbox" id="console-autoscroll" checked>
                                <span>Auto-Scroll</span>
                            </label>
                            <button type="button" id="btn-clear-console" class="btn btn-default">
                                🧹 Pulisci Console
                            </button>
                        </div>
                    </div>
                    <div id="api-console" class="console-box" aria-live="polite"></div>
                </div>

                <!-- Tab 3: Ispettore JSON -->
                <div class="tab-panel" id="panel-payload" role="tabpanel">
                    <div class="panel-toolbar">
                        <div class="toolbar-left endpoint-pills">
                            <button type="button" class="btn btn-primary btn-sm endpoint-btn active" data-endpoint="/api/health">
                                📡 Live /api/health (4s)
                            </button>
                            <button type="button" class="btn btn-default btn-sm endpoint-btn" data-endpoint="/api/services">
                                ⚙️ Test /api/services
                            </button>
                            <button type="button" class="btn btn-default btn-sm endpoint-btn" data-endpoint="/api/ports">
                                🔌 Test /api/ports
                            </button>
                            <button type="button" class="btn btn-default btn-sm endpoint-btn" data-endpoint="/api/ping">
                                🏓 Test /api/ping
                            </button>
                            <span class="security-disabled-inline" aria-disabled="true" title="Test comandi disabilitato per motivi di sicurezza">
                                <button
                                    type="button"
                                    id="btn-test-command"
                                    class="btn btn-default btn-sm endpoint-btn"
                                    data-endpoint="/api/command?cmd=test+command"
                                    disabled
                                    aria-disabled="true"
                                >
                                    🧪 Test Command
                                </button>
                                <span class="security-disabled-badge">🔒 Disabilitato per sicurezza</span>
                            </span>
                        </div>
                        <div class="toolbar-right">
                            <span id="payload-meta" class="text-muted mono">Endpoint: /api/health</span>
                        </div>
                    </div>
                    <pre id="json-inspector" class="json-inspector"><?= htmlspecialchars(json_encode($snapshot, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) ?: '{}') ?></pre>
                </div>
            </div>
        </section>

    </main>

    <!-- Statusbar Inferiore (stile OcchioDiFalcoGUI) -->
    <footer class="statusbar">
        <div id="statusbar-left" class="statusbar-left">
            <?= $isListener
                ? 'Modalità Primaria: Python Listener http://127.0.0.1:5050/api/health (Polling 4s attivo)'
                : 'Modalità Fallback PHP: Python Listener :5050 non raggiungibile' ?>
        </div>
        <div id="statusbar-right" class="statusbar-right mono">
            APACHE: <?= $apOnline ? 'ONLINE' : 'OFFLINE' ?> | MYSQL: <?= $myOnline ? 'ONLINE' : 'OFFLINE' ?> | CPU: <?= $cpuPct !== null ? number_format((float) $cpuPct, 0) . '%' : 'N/D' ?> | RAM: <?= $ramUsed !== null ? number_format(((float) $ramUsed) / 1024, 2) . ' GB' : 'N/D' ?> | Aggiornato: <?= date('H:i:s') ?>
        </div>
    </footer>

    <!-- Popup Coda Alert (1 evento WARNING/CRITICAL alla volta, auto-chiusura 60s) -->
    <aside id="alert-popup" class="alert-popup hidden" role="alertdialog" aria-labelledby="popup-title" aria-describedby="popup-message">
        <div class="popup-header">
            <span id="popup-title" class="popup-title">⚠ WARNING</span>
            <span id="popup-queue-badge" class="popup-queue-badge">1 / 1</span>
        </div>
        <div id="popup-message" class="popup-message"></div>
        <div class="popup-footer">
            <span id="popup-timer" class="text-muted mono">Auto-chiusura: 60s</span>
            <button type="button" id="btn-close-popup" class="btn btn-default btn-sm">CHIUDI</button>
        </div>
    </aside>

    <script>
        window.HEALTH_CHECKER_CONFIG = <?= json_encode($clientConfig, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) ?>;
    </script>
    <script src="js/health.js"></script>
</body>
</html>
