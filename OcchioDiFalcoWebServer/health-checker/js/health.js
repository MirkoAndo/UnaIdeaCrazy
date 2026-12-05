/**
 * Server Health Checker — Controller Frontend (Default Stack)
 *
 * Gestisce:
 * 1. Polling automatico ogni 4 secondi verso `http://127.0.0.1:5050/api/health`
 *    (definito in `occhio_di_falco/tab_requests.py`), con fallback su `api_health.php`.
 * 2. Aggiornamento reattivo di Card Stack, Progressbar CPU/RAM/Disco, Tabelle Servizi/Porte e Statusbar.
 * 3. Controlli manuali individuali [Avvia] / [Ferma] per Apache e MySQL via `/api/command`.
 * 4. Rilevamento eventi (`INFO`, `WARNING`, `CRITICAL`), persistenza su MySQL e coda Popup (1 alla volta).
 */
(() => {
    "use strict";

    const rawCfg = window.HEALTH_CHECKER_CONFIG || {};
    const CONFIG = {
        apiBaseUrl: rawCfg.apiBaseUrl || "http://127.0.0.1:5050",
        fallbackUrl: rawCfg.fallbackUrl || "api_health.php",
        pollIntervalMs: Number(rawCfg.pollIntervalMs) || 4000,
        popupAutoCloseMs: Number(rawCfg.popupAutoCloseMs) || 60000,
        commandsDisabled: rawCfg.commandsDisabled !== false,
        thresholds: {
            cpuWarning: Number(rawCfg.thresholds?.cpuWarning ?? 90),
            cpuCritical: Number(rawCfg.thresholds?.cpuCritical ?? 98),
            ramWarning: Number(rawCfg.thresholds?.ramWarning ?? 90),
            diskWarning: Number(rawCfg.thresholds?.diskWarning ?? 90),
        },
        initialSnapshot: rawCfg.initialSnapshot || null,
    };

    const PORT_LABELS = {
        "80": "Apache HTTP Server",
        "443": "Apache HTTPS / SSL",
        "3306": "MySQL Server",
        "5050": "OcchioDiFalco Python API",
    };

    const state = {
        isFetching: false,
        autoRefresh: true,
        countdownSec: Math.round(CONFIG.pollIntervalMs / 1000),
        pollTimerId: null,
        countdownTimerId: null,
        latestPayload: CONFIG.initialSnapshot,
        selectedInspectorEndpoint: "/api/health",
        listenerOnline: Boolean(CONFIG.initialSnapshot?.listener_online),
        dbConnected: Boolean(CONFIG.initialSnapshot?.db_connected),
        localEvents: Array.isArray(CONFIG.initialSnapshot?.db_events)
            ? [...CONFIG.initialSnapshot.db_events]
            : [],
        localEventCounter: 0,
        lastEval: null,
        pendingCommandService: null,
        stats: {
            total: 0,
            pythonOk: 0,
            phpFallback: 0,
            errors: 0,
        },
        popupQueue: [],
        activePopup: null,
        popupTimerId: null,
        popupRemainingSec: 0,
    };

    // Riferimenti DOM
    const dom = {
        listenerBadge: document.getElementById("listener-badge"),
        autoRefreshToggle: document.getElementById("auto-refresh-toggle"),
        pollCountdown: document.getElementById("poll-countdown"),
        btnRefreshNow: document.getElementById("btn-refresh-now"),

        badgeApache: document.getElementById("badge-apache"),
        btnToggleApache: document.getElementById("btn-toggle-apache"),
        badgeMysql: document.getElementById("badge-mysql"),
        btnToggleMysql: document.getElementById("btn-toggle-mysql"),
        badgePython: document.getElementById("badge-python"),
        pythonModePill: document.getElementById("python-mode-pill"),
        badgePhp: document.getElementById("badge-php"),

        hostOs: document.getElementById("host-os"),
        hostPid: document.getElementById("host-pid"),
        hostTimestamp: document.getElementById("host-timestamp"),

        valCpu: document.getElementById("val-cpu"),
        barCpu: document.getElementById("bar-cpu"),
        valRam: document.getElementById("val-ram"),
        barRam: document.getElementById("bar-ram"),
        detailRam: document.getElementById("detail-ram"),
        valDisk: document.getElementById("val-disk"),
        barDisk: document.getElementById("bar-disk"),
        detailDisk: document.getElementById("detail-disk"),

        serviceFilterInput: document.getElementById("service-filter-input"),
        servicesTbody: document.getElementById("services-tbody"),
        portsTbody: document.getElementById("ports-tbody"),

        eventsCount: document.getElementById("events-count"),
        dbStatusBadge: document.getElementById("db-status-badge"),
        eventLevelFilter: document.getElementById("event-level-filter"),
        eventsTbody: document.getElementById("events-tbody"),

        pollStats: document.getElementById("poll-stats"),
        consoleAutoscroll: document.getElementById("console-autoscroll"),
        btnClearConsole: document.getElementById("btn-clear-console"),
        apiConsole: document.getElementById("api-console"),

        payloadMeta: document.getElementById("payload-meta"),
        jsonInspector: document.getElementById("json-inspector"),

        statusbarLeft: document.getElementById("statusbar-left"),
        statusbarRight: document.getElementById("statusbar-right"),

        alertPopup: document.getElementById("alert-popup"),
        popupTitle: document.getElementById("popup-title"),
        popupQueueBadge: document.getElementById("popup-queue-badge"),
        popupMessage: document.getElementById("popup-message"),
        popupTimer: document.getElementById("popup-timer"),
        btnClosePopup: document.getElementById("btn-close-popup"),
    };

    // =========================================================================
    // UTILITY
    // =========================================================================
    function escapeHtml(value) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function nowTimeStr() {
        const d = new Date();
        const hh = String(d.getHours()).padStart(2, "0");
        const mm = String(d.getMinutes()).padStart(2, "0");
        const ss = String(d.getSeconds()).padStart(2, "0");
        const ms = String(d.getMilliseconds()).padStart(3, "0");
        return `${hh}:${mm}:${ss}.${ms}`;
    }

    function nowDateTimeStr() {
        const d = new Date();
        const yyyy = d.getFullYear();
        const mo = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const hh = String(d.getHours()).padStart(2, "0");
        const mm = String(d.getMinutes()).padStart(2, "0");
        const ss = String(d.getSeconds()).padStart(2, "0");
        return `${yyyy}-${mo}-${dd} ${hh}:${mm}:${ss}`;
    }

    function isOnlineStatus(statusStr) {
        return String(statusStr || "").toUpperCase().includes("ONLINE");
    }

    function appendConsoleLog(message, level = "INFO") {
        if (!dom.apiConsole) return;

        const line = document.createElement("div");
        line.className = `log-line ${level}`;
        line.textContent = `[${nowTimeStr()}] ${message}`;
        dom.apiConsole.appendChild(line);

        // Mantiene la console snella (max 250 righe)
        while (dom.apiConsole.children.length > 250) {
            dom.apiConsole.removeChild(dom.apiConsole.firstElementChild);
        }

        if (dom.consoleAutoscroll && dom.consoleAutoscroll.checked) {
            dom.apiConsole.scrollTop = dom.apiConsole.scrollHeight;
        }
    }

    function updatePollStatsUi() {
        if (!dom.pollStats) return;
        dom.pollStats.textContent =
            `Richieste 4s: ${state.stats.total} · Successi (:5050): ${state.stats.pythonOk} · Fallback PHP: ${state.stats.phpFallback} · Errori: ${state.stats.errors}`;
    }

    async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 2400) {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                cache: "no-store",
                ...options,
                signal: controller.signal,
            });
            const rawText = await response.text();
            let parsed = null;
            try {
                parsed = JSON.parse(rawText);
            } catch (_err) {
                parsed = null;
            }
            return {
                ok: response.ok,
                status: response.status,
                bytes: rawText.length,
                data: parsed,
                rawText,
            };
        } finally {
            window.clearTimeout(timer);
        }
    }

    // =========================================================================
    // POLLING AUTOMATICO OGNI 4 SECONDI + FALLBACK PHP
    // =========================================================================
    async function refreshHealthData(manual = false) {
        if (state.isFetching) {
            return;
        }
        state.isFetching = true;
        if (dom.btnRefreshNow) {
            dom.btnRefreshNow.disabled = true;
        }

        const primaryUrl = `${CONFIG.apiBaseUrl}/api/health`;
        const t0 = performance.now();
        state.stats.total += 1;

        appendConsoleLog(
            `[REQ >>] ${manual ? "MANUALE" : "AUTO 4s"} GET ${primaryUrl}`,
            "LISTEN"
        );

        let payload = null;
        try {
            const res = await fetchJsonWithTimeout(primaryUrl, { method: "GET" }, 2400);
            const elapsedMs = Math.round(performance.now() - t0);

            if (res.ok && res.data && res.data.ok) {
                state.stats.pythonOk += 1;
                payload = {
                    ...res.data,
                    listener_online: true,
                    source: "python_listener",
                };
                appendConsoleLog(
                    `[RES <<] HTTP ${res.status} da Python Listener (${elapsedMs} ms, ${res.bytes} B)`,
                    "RES_OUT"
                );
            } else {
                throw new Error(`HTTP ${res.status}`);
            }
        } catch (err) {
            const reason = err?.name === "AbortError" ? "timeout" : (err?.message || "connessione rifiutata");
            appendConsoleLog(
                `[WARN] Listener :5050 non raggiungibile (${reason}) → attivo Fallback PHP (${CONFIG.fallbackUrl})`,
                "WARN"
            );

            try {
                const fbRes = await fetchJsonWithTimeout(
                    `${CONFIG.fallbackUrl}?action=status&mode=fallback`,
                    { method: "GET" },
                    2500
                );
                const fbMs = Math.round(performance.now() - t0);

                if (fbRes.ok && fbRes.data) {
                    state.stats.phpFallback += 1;
                    payload = fbRes.data;
                    state.dbConnected = Boolean(fbRes.data.db_connected);
                    if (Array.isArray(fbRes.data.db_events) && fbRes.data.db_events.length > 0) {
                        mergeDbEvents(fbRes.data.db_events);
                    }
                    appendConsoleLog(
                        `[RES <<] Fallback PHP OK (${fbMs} ms, ${fbRes.bytes} B)`,
                        "REQ_IN"
                    );
                } else {
                    throw new Error(`Fallback HTTP ${fbRes.status}`);
                }
            } catch (fbErr) {
                state.stats.errors += 1;
                appendConsoleLog(
                    `[ERROR] Python :5050 e Fallback PHP entrambi non raggiungibili (${fbErr?.message || "offline"})`,
                    "ERROR"
                );
                payload = buildTotalOfflineSnapshot();
            }
        } finally {
            state.isFetching = false;
            if (dom.btnRefreshNow) {
                dom.btnRefreshNow.disabled = false;
            }
            updatePollStatsUi();
            state.countdownSec = Math.round(CONFIG.pollIntervalMs / 1000);
            updateCountdownUi();
        }

        if (payload) {
            const prevMysqlOnline = state.lastEval ? state.lastEval.mysqlOnline : false;
            state.latestPayload = payload;
            state.listenerOnline = Boolean(payload.listener_online);

            renderDashboard(payload);
            await evaluateEvents(payload);

            // Se MySQL torna online mentre siamo in Modalità Primaria :5050, sincronizziamo la tabella eventi dal DB
            const currMysqlOnline = isOnlineStatus(payload.services?.MYSQL?.status);
            if (currMysqlOnline && (!prevMysqlOnline || !state.dbConnected)) {
                await syncDbEvents();
            }
        }
    }

    function buildTotalOfflineSnapshot() {
        return {
            ok: false,
            listener_online: false,
            source: "offline",
            server: "Nessun backend raggiungibile",
            endpoint: "/api/health",
            timestamp: nowDateTimeStr(),
            host: {
                os: dom.hostOs?.textContent || "Windows",
                listener_pid: null,
                cpu_percent: null,
                ram_used_mb: null,
                ram_total_mb: null,
                ram_free_mb: null,
                ram_percent: null,
                disk_used_gb: 0,
                disk_total_gb: 0,
                disk_free_gb: 0,
                disk_percent: 0,
            },
            services: {
                occhio_di_falco: {
                    status: "OFFLINE",
                    pid: null,
                    process: "python.exe",
                    position: "localset",
                    role: "Orchestratore Python & GUI OcchioDiFalco",
                },
                APACHE: {
                    status: "OFFLINE",
                    pid: null,
                    process: "httpd.exe",
                    position: "../Servizi_UnaIdeaCrazy/Apache24",
                    role: "Apache HTTP Server 2.4",
                },
                MYSQL: {
                    status: "OFFLINE",
                    pid: null,
                    process: "mysqld.exe",
                    position: "../Servizi_UnaIdeaCrazy/mysql-26.10.0",
                    role: "MySQL Server 26.10.0",
                },
                PHP: {
                    status: "OFFLINE",
                    pid: null,
                    process: "php8apache2_4.dll",
                    position: "../Servizi_UnaIdeaCrazy/php-8.5.12x64",
                    role: "PHP Modulo DSO (dipende da Apache)",
                },
            },
            ports: {
                "80": { open: false, latency_ms: 0, detail: "Apache non raggiungibile" },
                "443": { open: false, latency_ms: 0, detail: "Porta HTTPS chiusa" },
                "3306": { open: false, latency_ms: 0, detail: "Stato sconosciuto (backend offline)" },
                "5050": { open: false, latency_ms: 0, detail: "Listener Python non raggiungibile" },
            },
        };
    }

    function startPollingTimers() {
        stopPollingTimers();
        if (!state.autoRefresh) {
            updateCountdownUi();
            return;
        }

        state.countdownSec = Math.round(CONFIG.pollIntervalMs / 1000);
        updateCountdownUi();

        state.countdownTimerId = window.setInterval(() => {
            if (!state.autoRefresh) return;
            state.countdownSec = Math.max(0, state.countdownSec - 1);
            updateCountdownUi();
        }, 1000);

        state.pollTimerId = window.setInterval(() => {
            if (state.autoRefresh) {
                refreshHealthData(false);
            }
        }, CONFIG.pollIntervalMs);
    }

    function stopPollingTimers() {
        if (state.pollTimerId !== null) {
            window.clearInterval(state.pollTimerId);
            state.pollTimerId = null;
        }
        if (state.countdownTimerId !== null) {
            window.clearInterval(state.countdownTimerId);
            state.countdownTimerId = null;
        }
    }

    function updateCountdownUi() {
        if (!dom.pollCountdown) return;
        if (!state.autoRefresh) {
            dom.pollCountdown.textContent = "PAUSA";
            return;
        }
        dom.pollCountdown.textContent = state.isFetching ? "..." : `${state.countdownSec}s`;
    }

    // =========================================================================
    // RENDERING INTERFACCIA DEFAULT STACK
    // =========================================================================
    function renderDashboard(payload) {
        const services = payload.services || {};
        const host = payload.host || {};
        const ports = payload.ports || {};
        const listenerOnline = Boolean(payload.listener_online);

        const ap = services.APACHE || {};
        const my = services.MYSQL || {};
        const odf = services.occhio_di_falco || {};
        const php = services.PHP || {};

        const apOnline = isOnlineStatus(ap.status);
        const myOnline = isOnlineStatus(my.status);
        const odfOnline = isOnlineStatus(odf.status);

        // Badge Listener Topbar
        if (dom.listenerBadge) {
            dom.listenerBadge.className = `status-badge ${listenerOnline ? "badge-online" : "badge-offline"}`;
            dom.listenerBadge.textContent = listenerOnline
                ? `●  API :5050 ONLINE  ·  PID ${host.listener_pid ?? odf.pid ?? "—"}`
                : "●  API :5050 OFFLINE  ·  FALLBACK PHP";
        }

        // Card Apache
        if (dom.badgeApache) {
            dom.badgeApache.className = `status-badge ${apOnline ? "badge-online" : "badge-offline"}`;
            dom.badgeApache.textContent = apOnline
                ? `●  ONLINE  ·  PID ${ap.pid ?? "—"}`
                : "●  OFFLINE  ·  PID —";
        }
        if (dom.btnToggleApache && state.pendingCommandService !== "APACHE") {
            dom.btnToggleApache.className = `btn ${apOnline ? "btn-danger" : "btn-success"}`;
            dom.btnToggleApache.dataset.cmd = apOnline ? "stop apache" : "sv apache";
            dom.btnToggleApache.textContent = apOnline ? "⏹ Ferma" : "▶ Avvia";
            if (CONFIG.commandsDisabled) {
                dom.btnToggleApache.disabled = true;
                dom.btnToggleApache.setAttribute("aria-disabled", "true");
                dom.btnToggleApache.title = "Disabilitato per motivi di sicurezza";
            } else {
                dom.btnToggleApache.disabled = !listenerOnline;
                dom.btnToggleApache.removeAttribute("aria-disabled");
                dom.btnToggleApache.title = listenerOnline
                    ? (apOnline ? "Invia stop apache a OcchioDiFalco :5050" : "Invia sv apache a OcchioDiFalco :5050")
                    : "Richiede Listener Python :5050 attivo";
            }
        }

        // Card MySQL
        if (dom.badgeMysql) {
            dom.badgeMysql.className = `status-badge ${myOnline ? "badge-online" : "badge-offline"}`;
            dom.badgeMysql.textContent = myOnline
                ? `●  ONLINE  ·  PID ${my.pid ?? "—"}`
                : "●  OFFLINE  ·  PID —";
        }
        if (dom.btnToggleMysql && state.pendingCommandService !== "MYSQL") {
            dom.btnToggleMysql.className = `btn ${myOnline ? "btn-danger" : "btn-success"}`;
            dom.btnToggleMysql.dataset.cmd = myOnline ? "stop mysql" : "sv mysql";
            dom.btnToggleMysql.textContent = myOnline ? "⏹ Ferma" : "▶ Avvia";
            if (CONFIG.commandsDisabled) {
                dom.btnToggleMysql.disabled = true;
                dom.btnToggleMysql.setAttribute("aria-disabled", "true");
                dom.btnToggleMysql.title = "Disabilitato per motivi di sicurezza";
            } else {
                dom.btnToggleMysql.disabled = !listenerOnline;
                dom.btnToggleMysql.removeAttribute("aria-disabled");
                dom.btnToggleMysql.title = listenerOnline
                    ? (myOnline ? "Invia stop mysql a OcchioDiFalco :5050" : "Invia sv mysql a OcchioDiFalco :5050")
                    : "Richiede Listener Python :5050 attivo";
            }
        }

        // Card Python API
        if (dom.badgePython) {
            dom.badgePython.className = `status-badge ${odfOnline ? "badge-online" : "badge-offline"}`;
            dom.badgePython.textContent = odfOnline
                ? `●  ONLINE  ·  PID ${odf.pid ?? host.listener_pid ?? "—"}`
                : "●  OFFLINE  ·  PID —";
        }
        if (dom.pythonModePill) {
            dom.pythonModePill.className = `mode-pill ${listenerOnline ? "mode-primary" : "mode-fallback"}`;
            dom.pythonModePill.textContent = listenerOnline
                ? "Modalità Primaria (Bridge WMI/Socket)"
                : "Modalità Fallback PHP Attiva";
        }

        // Card PHP
        if (dom.badgePhp) {
            const phpStat = String(php.status || "MODULO").toUpperCase();
            dom.badgePhp.className = `status-badge ${phpStat === "OFFLINE" ? "badge-offline" : "badge-module"}`;
            dom.badgePhp.textContent = phpStat === "OFFLINE" ? "●  OFFLINE" : `●  ${phpStat}`;
        }

        // Telemetria Hardware
        if (dom.hostOs) dom.hostOs.textContent = host.os || "Windows";
        if (dom.hostPid) dom.hostPid.textContent = host.listener_pid ?? "—";
        if (dom.hostTimestamp) dom.hostTimestamp.textContent = payload.timestamp || nowDateTimeStr();

        updateMetricBar(
            dom.barCpu,
            dom.valCpu,
            host.cpu_percent,
            host.cpu_percent !== null && host.cpu_percent !== undefined ? `${Number(host.cpu_percent).toFixed(1)} %` : "N/D (Richiede :5050)",
            CONFIG.thresholds.cpuWarning,
            CONFIG.thresholds.cpuCritical
        );

        const ramPct = host.ram_percent;
        const ramLabel =
            ramPct !== null && ramPct !== undefined && host.ram_used_mb !== null && host.ram_total_mb !== null
                ? `${(Number(host.ram_used_mb) / 1024).toFixed(2)} / ${(Number(host.ram_total_mb) / 1024).toFixed(1)} GB (${Math.round(Number(ramPct))}%)`
                : "N/D (Richiede :5050)";
        updateMetricBar(
            dom.barRam,
            dom.valRam,
            ramPct,
            ramLabel,
            CONFIG.thresholds.ramWarning,
            98
        );
        if (dom.detailRam) {
            dom.detailRam.textContent =
                host.ram_free_mb !== null && host.ram_free_mb !== undefined
                    ? `Memoria libera: ${Math.round(Number(host.ram_free_mb)).toLocaleString("it-IT")} MB (Soglia WARNING > ${CONFIG.thresholds.ramWarning}%)`
                    : "Telemetria Win32/WMI disponibile con Listener Python attivo";
        }

        const diskPct = Number(host.disk_percent ?? 0);
        updateMetricBar(
            dom.barDisk,
            dom.valDisk,
            diskPct,
            `${Number(host.disk_used_gb ?? 0).toFixed(2)} / ${Number(host.disk_total_gb ?? 0).toFixed(2)} GB (${diskPct.toFixed(1)}%)`,
            CONFIG.thresholds.diskWarning,
            98
        );
        if (dom.detailDisk) {
            dom.detailDisk.textContent =
                `Spazio disponibile: ${Number(host.disk_free_gb ?? 0).toFixed(2)} GB (Soglia WARNING > ${CONFIG.thresholds.diskWarning}%)`;
        }

        // Tabelle Servizi & Porte
        renderServicesTable(services);
        renderPortsTable(ports);

        // Ispettore JSON (aggiorna in automatico se siamo sulla vista Live /api/health)
        if (state.selectedInspectorEndpoint === "/api/health" && dom.jsonInspector) {
            dom.jsonInspector.textContent = JSON.stringify(payload, null, 2);
            if (dom.payloadMeta) {
                dom.payloadMeta.textContent = `Endpoint: /api/health (${listenerOnline ? "Python :5050" : payload.source})`;
            }
        }

        // Statusbar Inferiore
        const cpuShort = host.cpu_percent !== null && host.cpu_percent !== undefined
            ? `${Math.round(Number(host.cpu_percent))}%`
            : "N/D";
        const ramShort = host.ram_used_mb !== null && host.ram_used_mb !== undefined
            ? `${(Number(host.ram_used_mb) / 1024).toFixed(2)} GB`
            : "N/D";
        const timeShort = (payload.timestamp || nowDateTimeStr()).slice(-8);

        if (dom.statusbarLeft) {
            dom.statusbarLeft.textContent = listenerOnline
                ? `Modalità Primaria: Python Listener ${CONFIG.apiBaseUrl}/api/health (Polling ${Math.round(CONFIG.pollIntervalMs / 1000)}s)`
                : (payload.source === "php_fallback"
                    ? "Modalità Fallback PHP: Listener Python :5050 offline"
                    : "Errore Connessione: Apache e Python :5050 non raggiungibili");
        }
        if (dom.statusbarRight) {
            dom.statusbarRight.textContent =
                `APACHE: ${apOnline ? "ONLINE" : "OFFLINE"} | MYSQL: ${myOnline ? "ONLINE" : "OFFLINE"} | CPU: ${cpuShort} | RAM: ${ramShort} | Aggiornato: ${timeShort}`;
        }
    }

    function updateMetricBar(barEl, valEl, pctValue, labelText, warnAt, critAt) {
        if (valEl) {
            valEl.textContent = labelText;
        }
        if (!barEl) return;

        const pct = pctValue !== null && pctValue !== undefined && !Number.isNaN(Number(pctValue))
            ? Math.min(100, Math.max(0, Number(pctValue)))
            : 0;
        barEl.style.width = `${pct}%`;
        barEl.classList.remove("level-warn", "level-crit");
        if (pct > critAt) {
            barEl.classList.add("level-crit");
        } else if (pct > warnAt) {
            barEl.classList.add("level-warn");
        }
        if (barEl.parentElement) {
            barEl.parentElement.setAttribute("aria-valuenow", String(Math.round(pct)));
        }
    }

    function renderServicesTable(services) {
        if (!dom.servicesTbody) return;
        const query = (dom.serviceFilterInput?.value || "").trim().toLowerCase();
        const rows = [];

        for (const [key, info] of Object.entries(services)) {
            const st = String(info?.status || "MODULO").toUpperCase();
            const pid = info?.pid !== null && info?.pid !== undefined ? String(info.pid) : "—";
            const proc = String(info?.process || "-");
            const pos = String(info?.position || "-");
            const role = String(info?.role || "-");

            const searchable = `${key} ${st} ${pid} ${proc} ${pos} ${role}`.toLowerCase();
            if (query && !searchable.includes(query)) continue;

            const rowClass = st.includes("ONLINE")
                ? "row-ok"
                : (st.includes("MODULO") ? "row-mod" : "row-err");

            rows.push(
                `<tr class="${rowClass}">
                    <td class="mono bold">${escapeHtml(key)}</td>
                    <td class="col-center status-cell">${escapeHtml(st)}</td>
                    <td class="col-center mono">${escapeHtml(pid)}</td>
                    <td class="mono">${escapeHtml(proc)}</td>
                    <td class="mono text-muted">${escapeHtml(pos)}</td>
                    <td>${escapeHtml(role)}</td>
                </tr>`
            );
        }

        dom.servicesTbody.innerHTML = rows.length > 0
            ? rows.join("")
            : `<tr><td colspan="6" class="col-center text-muted">Nessun servizio corrisponde al filtro.</td></tr>`;
    }

    function renderPortsTable(ports) {
        if (!dom.portsTbody) return;
        const rows = [];
        for (const [portNum, pInfo] of Object.entries(ports)) {
            const isOpen = Boolean(pInfo?.open);
            const rowClass = isOpen ? "row-ok" : "row-err";
            const statusTxt = isOpen ? "🟢 APERTA" : "🔴 CHIUSA";
            const latency = pInfo?.latency_ms !== undefined ? `${pInfo.latency_ms} ms` : "—";
            const detail = pInfo?.detail || "-";
            const label = PORT_LABELS[String(portNum)] || "Servizio Locale";

            rows.push(
                `<tr class="${rowClass}">
                    <td class="mono bold">127.0.0.1:${escapeHtml(portNum)}</td>
                    <td>${escapeHtml(label)}</td>
                    <td class="col-center status-cell">${statusTxt}</td>
                    <td class="col-center mono">${escapeHtml(latency)}</td>
                    <td class="text-muted">${escapeHtml(detail)}</td>
                </tr>`
            );
        }
        dom.portsTbody.innerHTML = rows.join("");
    }

    // =========================================================================
    // CONTROLLO MANUALE SERVIZI (/api/command)
    // =========================================================================
    async function executeServiceCommand(buttonEl) {
        const cmd = buttonEl?.dataset?.cmd;
        const service = buttonEl?.dataset?.service;
        if (!cmd || !service) return;

        if (CONFIG.commandsDisabled) {
            appendConsoleLog(
                `[WARN] Comando '${cmd}' bloccato: controllo servizi disabilitato dal web per motivi di sicurezza.`,
                "WARN"
            );
            return;
        }

        if (!state.listenerOnline) {
            appendConsoleLog(
                `[ERROR] Comando '${cmd}' annullato: Listener Python :5050 offline.`,
                "ERROR"
            );
            enqueuePopup({
                event_level: "CRITICAL",
                event_type: "PYTHON_API_OFFLINE",
                message: "Impossibile eseguire comandi start/stop: avviare prima OcchioDiFalco (main.pyw).",
            });
            return;
        }

        state.pendingCommandService = service;
        const prevText = buttonEl.textContent;
        buttonEl.disabled = true;
        buttonEl.textContent = "⏳ Attendi...";

        const cmdUrl = `${CONFIG.apiBaseUrl}/api/command?cmd=${encodeURIComponent(cmd)}`;
        appendConsoleLog(`[CMD >>] GET ${cmdUrl}`, "LISTEN");

        try {
            const res = await fetchJsonWithTimeout(cmdUrl, { method: "GET" }, 3000);
            if (res.ok && res.data?.ok) {
                appendConsoleLog(
                    `[RES <<] ${res.data.message || "Comando avviato"} — verifica processo PID in corso...`,
                    "RES_OUT"
                );
                // Attende l'esecuzione del .bat e verifica lo stato reale dal prossimo poll
                window.setTimeout(async () => {
                    state.pendingCommandService = null;
                    await refreshHealthData(true);
                }, 1150);
            } else {
                throw new Error(res.data?.error || `HTTP ${res.status}`);
            }
        } catch (err) {
            state.pendingCommandService = null;
            buttonEl.disabled = false;
            buttonEl.textContent = prevText;
            appendConsoleLog(`[ERROR] Errore comando '${cmd}': ${err?.message || err}`, "ERROR");
        }
    }

    // =========================================================================
    // SISTEMA EVENTI, PERSISTENZA MYSQL & CODA POPUP
    // =========================================================================
    async function evaluateEvents(payload) {
        const services = payload.services || {};
        const host = payload.host || {};

        const curr = {
            listenerOnline: Boolean(payload.listener_online),
            apacheOnline: isOnlineStatus(services.APACHE?.status),
            mysqlOnline: isOnlineStatus(services.MYSQL?.status),
            cpuLevel: getResourceLevel(host.cpu_percent, CONFIG.thresholds.cpuWarning, CONFIG.thresholds.cpuCritical),
            ramLevel: getResourceLevel(host.ram_percent, CONFIG.thresholds.ramWarning, 999),
            diskLevel: getResourceLevel(host.disk_percent, CONFIG.thresholds.diskWarning, 999),
        };

        const generated = [];
        const prev = state.lastEval;

        if (!prev) {
            // Primo ciclo: segnala eventuali criticità già presenti all'apertura
            if (!curr.listenerOnline) {
                generated.push({
                    event_level: "CRITICAL",
                    event_type: "PYTHON_API_OFFLINE",
                    message: "Listener Python OcchioDiFalco (:5050) non raggiungibile — attivo Fallback PHP.",
                });
            }
            if (!curr.apacheOnline) {
                generated.push({
                    event_level: "CRITICAL",
                    event_type: "APACHE_OFFLINE",
                    message: "Apache HTTP Server (httpd.exe) risulta OFFLINE.",
                });
            }
            if (!curr.mysqlOnline) {
                generated.push({
                    event_level: "CRITICAL",
                    event_type: "MYSQL_OFFLINE",
                    message: "Database MySQL (:3306) risulta OFFLINE.",
                });
            }
            if (curr.cpuLevel === "CRITICAL") {
                generated.push({
                    event_level: "CRITICAL",
                    event_type: "CPU_CRITICAL",
                    message: `CPU USAGE > ${CONFIG.thresholds.cpuCritical}% (${Number(host.cpu_percent).toFixed(1)}%)`,
                });
            } else if (curr.cpuLevel === "WARNING") {
                generated.push({
                    event_level: "WARNING",
                    event_type: "CPU_HIGH",
                    message: `CPU USAGE > ${CONFIG.thresholds.cpuWarning}% (${Number(host.cpu_percent).toFixed(1)}%)`,
                });
            }
            if (curr.ramLevel === "WARNING") {
                generated.push({
                    event_level: "WARNING",
                    event_type: "RAM_HIGH",
                    message: `RAM USAGE > ${CONFIG.thresholds.ramWarning}% (${Number(host.ram_percent).toFixed(1)}%)`,
                });
            }
            if (curr.diskLevel === "WARNING") {
                generated.push({
                    event_level: "WARNING",
                    event_type: "DISK_HIGH",
                    message: `DISK USAGE > ${CONFIG.thresholds.diskWarning}% (${Number(host.disk_percent).toFixed(1)}%)`,
                });
            }
        } else {
            // Transizioni di stato tra un poll di 4s e il successivo
            if (prev.listenerOnline !== curr.listenerOnline) {
                generated.push(curr.listenerOnline
                    ? { event_level: "INFO", event_type: "PYTHON_API_ONLINE", message: "Listener Python OcchioDiFalco (:5050) tornato ONLINE." }
                    : { event_level: "CRITICAL", event_type: "PYTHON_API_OFFLINE", message: "Listener Python OcchioDiFalco (:5050) OFFLINE — attivo Fallback PHP." }
                );
            }
            if (prev.apacheOnline !== curr.apacheOnline) {
                generated.push(curr.apacheOnline
                    ? { event_level: "INFO", event_type: "APACHE_ONLINE", message: "Apache HTTP Server tornato ONLINE." }
                    : { event_level: "CRITICAL", event_type: "APACHE_OFFLINE", message: "Apache HTTP Server è andato OFFLINE." }
                );
            }
            if (prev.mysqlOnline !== curr.mysqlOnline) {
                generated.push(curr.mysqlOnline
                    ? { event_level: "INFO", event_type: "MYSQL_ONLINE", message: "Database MySQL (:3306) tornato ONLINE." }
                    : { event_level: "CRITICAL", event_type: "MYSQL_OFFLINE", message: "Database MySQL (:3306) è andato OFFLINE." }
                );
            }
            if (prev.cpuLevel !== curr.cpuLevel && curr.cpuLevel !== "UNKNOWN") {
                if (curr.cpuLevel === "CRITICAL") {
                    generated.push({ event_level: "CRITICAL", event_type: "CPU_CRITICAL", message: `CPU USAGE > ${CONFIG.thresholds.cpuCritical}% (${Number(host.cpu_percent).toFixed(1)}%)` });
                } else if (curr.cpuLevel === "WARNING") {
                    generated.push({ event_level: "WARNING", event_type: "CPU_HIGH", message: `CPU USAGE > ${CONFIG.thresholds.cpuWarning}% (${Number(host.cpu_percent).toFixed(1)}%)` });
                } else if (prev.cpuLevel !== "NORMAL" && prev.cpuLevel !== "UNKNOWN") {
                    generated.push({ event_level: "INFO", event_type: "CPU_NORMAL", message: `CPU rientrata nella norma (${Number(host.cpu_percent).toFixed(1)}%)` });
                }
            }
            if (prev.ramLevel !== curr.ramLevel && curr.ramLevel !== "UNKNOWN") {
                if (curr.ramLevel === "WARNING") {
                    generated.push({ event_level: "WARNING", event_type: "RAM_HIGH", message: `RAM USAGE > ${CONFIG.thresholds.ramWarning}% (${Number(host.ram_percent).toFixed(1)}%)` });
                } else if (prev.ramLevel === "WARNING") {
                    generated.push({ event_level: "INFO", event_type: "RAM_NORMAL", message: `RAM rientrata nella norma (${Number(host.ram_percent).toFixed(1)}%)` });
                }
            }
            if (prev.diskLevel !== curr.diskLevel && curr.diskLevel !== "UNKNOWN") {
                if (curr.diskLevel === "WARNING") {
                    generated.push({ event_level: "WARNING", event_type: "DISK_HIGH", message: `DISK USAGE > ${CONFIG.thresholds.diskWarning}% (${Number(host.disk_percent).toFixed(1)}%)` });
                } else if (prev.diskLevel === "WARNING") {
                    generated.push({ event_level: "INFO", event_type: "DISK_NORMAL", message: `Spazio disco rientrato nella norma (${Number(host.disk_percent).toFixed(1)}%)` });
                }
            }
        }

        state.lastEval = curr;

        for (const ev of generated) {
            await recordEvent(ev, curr.mysqlOnline && curr.apacheOnline);
        }
    }

    function getResourceLevel(value, warnThreshold, critThreshold) {
        if (value === null || value === undefined || Number.isNaN(Number(value))) {
            return "UNKNOWN";
        }
        const n = Number(value);
        if (n > critThreshold) return "CRITICAL";
        if (n > warnThreshold) return "WARNING";
        return "NORMAL";
    }

    async function recordEvent(ev, canPersistToDb) {
        const localRecord = {
            id: `L${++state.localEventCounter}`,
            event_level: ev.event_level,
            event_type: ev.event_type,
            message: ev.message,
            created_at: nowDateTimeStr(),
        };

        if (canPersistToDb) {
            try {
                const res = await fetchJsonWithTimeout(
                    `${CONFIG.fallbackUrl}?action=log_event`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(ev),
                    },
                    1800
                );
                if (res.ok && res.data?.ok && res.data.event) {
                    state.dbConnected = true;
                    state.localEvents.unshift(res.data.event);
                } else {
                    state.dbConnected = Boolean(res.data?.db_connected);
                    state.localEvents.unshift(localRecord);
                }
            } catch (_err) {
                state.dbConnected = false;
                state.localEvents.unshift(localRecord);
            }
        } else {
            state.dbConnected = false;
            state.localEvents.unshift(localRecord);
        }

        if (state.localEvents.length > 100) {
            state.localEvents.length = 100;
        }

        renderEventsTable();

        if (ev.event_level === "WARNING" || ev.event_level === "CRITICAL") {
            enqueuePopup(ev);
        }
    }

    async function syncDbEvents() {
        try {
            const res = await fetchJsonWithTimeout(`${CONFIG.fallbackUrl}?action=events&limit=50`, { method: "GET" }, 1800);
            if (res.ok && res.data) {
                state.dbConnected = Boolean(res.data.db_connected);
                if (Array.isArray(res.data.events)) {
                    mergeDbEvents(res.data.events);
                }
                renderEventsTable();
            }
        } catch (_err) {
            state.dbConnected = false;
            renderEventsTable();
        }
    }

    function mergeDbEvents(dbRows) {
        const seenKeys = new Set(
            dbRows.map((r) => `${r.id}|${r.event_type}|${r.created_at}`)
        );
        const sessionOnly = state.localEvents.filter(
            (ev) => String(ev.id).startsWith("L") && !seenKeys.has(`${ev.id}|${ev.event_type}|${ev.created_at}`)
        );
        state.localEvents = [...dbRows, ...sessionOnly].slice(0, 100);
    }

    function renderEventsTable() {
        if (dom.dbStatusBadge) {
            dom.dbStatusBadge.className = `mode-pill ${state.dbConnected ? "mode-primary" : "mode-fallback"}`;
            dom.dbStatusBadge.textContent = state.dbConnected
                ? "🗄️ MySQL Event Log: ATTIVO (unaideacrazy_db.events)"
                : "⚠️ MySQL Offline: Log in Sessione Locale";
        }

        const filterLvl = dom.eventLevelFilter?.value || "ALL";
        const filtered = filterLvl === "ALL"
            ? state.localEvents
            : state.localEvents.filter((e) => e.event_level === filterLvl);

        if (dom.eventsCount) {
            dom.eventsCount.textContent = String(state.localEvents.length);
        }

        if (!dom.eventsTbody) return;

        if (filtered.length === 0) {
            dom.eventsTbody.innerHTML =
                `<tr><td colspan="5" class="col-center text-muted">Nessun evento per il filtro selezionato.</td></tr>`;
            return;
        }

        dom.eventsTbody.innerHTML = filtered.map((ev) => {
            const lvl = String(ev.event_level || "INFO").toUpperCase();
            const rowClass = lvl === "CRITICAL" ? "row-err" : (lvl === "WARNING" ? "row-warn" : "row-ok");
            return `<tr class="${rowClass}">
                <td class="col-center mono">${escapeHtml(ev.id)}</td>
                <td class="mono">${escapeHtml(ev.created_at)}</td>
                <td class="col-center status-cell">${escapeHtml(lvl)}</td>
                <td class="mono">${escapeHtml(ev.event_type)}</td>
                <td>${escapeHtml(ev.message)}</td>
            </tr>`;
        }).join("");
    }

    // =========================================================================
    // CODA POPUP (1 evento alla volta, consolidato per `event_type`, auto-close 60s)
    // =========================================================================
    function enqueuePopup(ev) {
        const alreadyActive = state.activePopup && state.activePopup.event_type === ev.event_type;
        const alreadyQueued = state.popupQueue.some((item) => item.event_type === ev.event_type);
        if (alreadyActive || alreadyQueued) {
            return;
        }

        state.popupQueue.push({
            event_level: ev.event_level,
            event_type: ev.event_type,
            message: ev.message,
        });

        if (!state.activePopup) {
            showNextPopup();
        } else {
            updatePopupQueueBadge();
        }
    }

    function showNextPopup() {
        if (state.popupTimerId !== null) {
            window.clearInterval(state.popupTimerId);
            state.popupTimerId = null;
        }

        if (state.popupQueue.length === 0) {
            state.activePopup = null;
            if (dom.alertPopup) {
                dom.alertPopup.classList.add("hidden");
            }
            return;
        }

        const next = state.popupQueue.shift();
        state.activePopup = next;
        state.popupRemainingSec = Math.round(CONFIG.popupAutoCloseMs / 1000);

        if (dom.alertPopup) {
            dom.alertPopup.classList.remove("hidden", "level-critical");
            if (next.event_level === "CRITICAL") {
                dom.alertPopup.classList.add("level-critical");
            }
        }
        if (dom.popupTitle) {
            dom.popupTitle.textContent = next.event_level === "CRITICAL"
                ? `🚨 CRITICAL · ${next.event_type}`
                : `⚠ WARNING · ${next.event_type}`;
        }
        if (dom.popupMessage) {
            dom.popupMessage.textContent = next.message;
        }

        updatePopupQueueBadge();
        updatePopupTimerUi();

        state.popupTimerId = window.setInterval(() => {
            state.popupRemainingSec -= 1;
            if (state.popupRemainingSec <= 0) {
                showNextPopup();
            } else {
                updatePopupTimerUi();
            }
        }, 1000);
    }

    function updatePopupQueueBadge() {
        if (!dom.popupQueueBadge) return;
        const remainingInQueue = state.popupQueue.length;
        dom.popupQueueBadge.textContent = `1 / ${1 + remainingInQueue}`;
    }

    function updatePopupTimerUi() {
        if (dom.popupTimer) {
            dom.popupTimer.textContent = `Auto-chiusura: ${state.popupRemainingSec}s`;
        }
    }

    // =========================================================================
    // NOTEBOOK & ISPETTORE ENDPOINT (`tab_requests.py`)
    // =========================================================================
    function initNotebookTabs() {
        const tabs = document.querySelectorAll(".notebook-tab");
        const panels = document.querySelectorAll(".tab-panel");

        tabs.forEach((tab) => {
            tab.addEventListener("click", () => {
                const target = tab.dataset.tab;
                tabs.forEach((t) => {
                    t.classList.toggle("active", t === tab);
                    t.setAttribute("aria-selected", t === tab ? "true" : "false");
                });
                panels.forEach((p) => {
                    p.classList.toggle("active", p.id === `panel-${target}`);
                });
            });
        });
    }

    function initEndpointInspector() {
        const epBtns = document.querySelectorAll(".endpoint-btn");
        epBtns.forEach((btn) => {
            btn.addEventListener("click", async () => {
                const endpoint = btn.dataset.endpoint || "/api/health";
                if (CONFIG.commandsDisabled && endpoint.startsWith("/api/command")) {
                    appendConsoleLog(
                        "[WARN] Test comando bloccato: esecuzione comandi dal web disabilitata per motivi di sicurezza.",
                        "WARN"
                    );
                    if (dom.jsonInspector) {
                        dom.jsonInspector.textContent = JSON.stringify({
                            ok: false,
                            blocked: true,
                            endpoint,
                            error: "Sezione disabilitata per motivi di sicurezza.",
                        }, null, 2);
                    }
                    return;
                }
                state.selectedInspectorEndpoint = endpoint;

                epBtns.forEach((b) => {
                    const isActive = b === btn;
                    b.classList.toggle("active", isActive);
                    b.classList.toggle("btn-primary", isActive);
                    b.classList.toggle("btn-default", !isActive);
                });

                if (endpoint === "/api/health" && state.latestPayload) {
                    if (dom.jsonInspector) {
                        dom.jsonInspector.textContent = JSON.stringify(state.latestPayload, null, 2);
                    }
                    if (dom.payloadMeta) {
                        dom.payloadMeta.textContent = "Endpoint: /api/health (Aggiornato ogni 4s)";
                    }
                    return;
                }

                const url = `${CONFIG.apiBaseUrl}${endpoint}`;
                appendConsoleLog(`[REQ >>] TEST GET ${url}`, "LISTEN");
                if (dom.payloadMeta) {
                    dom.payloadMeta.textContent = `Interrogazione ${endpoint}...`;
                }

                try {
                    const res = await fetchJsonWithTimeout(url, { method: "GET" }, 2500);
                    appendConsoleLog(`[RES <<] HTTP ${res.status} per ${endpoint} (${res.bytes} B)`, "RES_OUT");
                    if (dom.jsonInspector) {
                        dom.jsonInspector.textContent = res.data
                            ? JSON.stringify(res.data, null, 2)
                            : res.rawText;
                    }
                    if (dom.payloadMeta) {
                        dom.payloadMeta.textContent = `Endpoint: ${endpoint} · HTTP ${res.status}`;
                    }
                } catch (err) {
                    appendConsoleLog(`[ERROR] Test ${endpoint} fallito: ${err?.message || err}`, "ERROR");
                    if (dom.jsonInspector) {
                        dom.jsonInspector.textContent = JSON.stringify({
                            ok: false,
                            endpoint,
                            error: "Listener Python OcchioDiFalco (:5050) non raggiungibile.",
                        }, null, 2);
                    }
                    if (dom.payloadMeta) {
                        dom.payloadMeta.textContent = `Endpoint: ${endpoint} · OFFLINE`;
                    }
                }
            });
        });
    }

    // =========================================================================
    // INIZIALIZZAZIONE
    // =========================================================================
    function init() {
        initNotebookTabs();
        initEndpointInspector();

        if (dom.autoRefreshToggle) {
            state.autoRefresh = dom.autoRefreshToggle.checked;
            dom.autoRefreshToggle.addEventListener("change", () => {
                state.autoRefresh = dom.autoRefreshToggle.checked;
                appendConsoleLog(
                    state.autoRefresh
                        ? "[INFO] Auto-Refresh ogni 4 secondi riattivato."
                        : "[WARN] Auto-Refresh ogni 4 secondi messo in pausa.",
                    state.autoRefresh ? "LISTEN" : "WARN"
                );
                startPollingTimers();
            });
        }

        if (dom.btnRefreshNow) {
            dom.btnRefreshNow.addEventListener("click", () => refreshHealthData(true));
        }

        if (dom.btnToggleApache) {
            dom.btnToggleApache.addEventListener("click", () => executeServiceCommand(dom.btnToggleApache));
        }

        if (dom.btnToggleMysql) {
            dom.btnToggleMysql.addEventListener("click", () => executeServiceCommand(dom.btnToggleMysql));
        }

        if (dom.serviceFilterInput) {
            dom.serviceFilterInput.addEventListener("input", () => {
                if (state.latestPayload?.services) {
                    renderServicesTable(state.latestPayload.services);
                }
            });
        }

        if (dom.eventLevelFilter) {
            dom.eventLevelFilter.addEventListener("change", renderEventsTable);
        }

        if (dom.btnClearConsole) {
            dom.btnClearConsole.addEventListener("click", () => {
                if (dom.apiConsole) dom.apiConsole.innerHTML = "";
                appendConsoleLog("Console polling ripulita.", "INFO");
            });
        }

        if (dom.btnClosePopup) {
            dom.btnClosePopup.addEventListener("click", showNextPopup);
        }

        appendConsoleLog(
            `[LISTEN] Health Checker pronto — Polling configurato ogni ${Math.round(CONFIG.pollIntervalMs / 1000)}s verso ${CONFIG.apiBaseUrl}/api/health`,
            "LISTEN"
        );

        renderEventsTable();
        startPollingTimers();

        // Primo refresh client immediato per registrare subito il browser su Tab 4 di OcchioDiFalco
        refreshHealthData(false);
    }

    document.addEventListener("DOMContentLoaded", init);
})();
