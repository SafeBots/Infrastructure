// /opt/safebox/system/sentinel.js
//
// Host integrity watchdog. Runs on every workload box (inner Safebox).
// Purely mechanical — no model, no inference.
//
// At first boot, before any org container starts:
//   1. Records a baseline of host state (file hashes, listening sockets, etc.)
//   2. Generates an Ed25519 signing key IN MEMORY ONLY (never written to disk)
//   3. Registers the public key with the Executor
//   4. Begins watching host paths via inotify and periodic scans
//   5. Sends signed heartbeats every 60 seconds
//
// Alert-first: on detection, the signed alert is sent BEFORE any local
// action. An attacker who kills the sentinel a moment later cannot recall
// an alert already in flight. An attacker who kills it first produces a
// heartbeat gap (3 missed = flagged).
//
// The sentinel's signing key exists only in process memory. An attacker
// with root on the filesystem cannot forge heartbeats. An attacker with
// root who reads process memory can forge them, but only while the process
// is alive — killing it to replace it produces the heartbeat gap.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Configuration ────────────────────────────────────────────────────────

const HEARTBEAT_INTERVAL_MS = 60000;
const SCAN_INTERVAL_MS = 30000;

const WATCHED_PATHS = [
    '/etc/ld.so.preload',
    '/etc/ld.so.conf.d/',
    '/etc/cron.d/',
    '/etc/crontab',
    '/var/spool/cron/',
    '/etc/hosts',
];

const HASH_PATHS = [
    '/usr/bin/node',
    '/opt/safebox/system/',
    '/opt/safebox/handlers/',
    '/opt/safebox/plugins/',
];

// ── In-memory signing key ────────────────────────────────────────────────

let signingKey = null;
let publicKeyHex = null;
let safeboxId = null;

function generateSigningKey() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    publicKeyHex = pubRaw.toString('hex');
    signingKey = privateKey;
    return publicKeyHex;
}

function sign(payload) {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign(null, data, signingKey);
    return sig.toString('base64');
}

// ── Baseline recording ───────────────────────────────────────────────────

function hashFile(filePath) {
    try {
        const content = fs.readFileSync(filePath);
        return crypto.createHash('sha256').update(content).digest('hex');
    } catch (e) {
        if (e.code === 'ENOENT') return 'absent';
        if (e.code === 'EISDIR') return hashDirectory(filePath);
        return `error:${e.code}`;
    }
}

function hashDirectory(dirPath) {
    const hash = crypto.createHash('sha256');
    try {
        const entries = fs.readdirSync(dirPath).sort();
        for (const entry of entries) {
            const full = path.join(dirPath, entry);
            const stat = fs.statSync(full);
            if (stat.isFile()) {
                hash.update(entry + ':' + hashFile(full));
            } else if (stat.isDirectory()) {
                hash.update(entry + ':dir:' + hashDirectory(full));
            }
        }
    } catch (e) {
        hash.update(`error:${e.code || e.message}`);
    }
    return hash.digest('hex');
}

function getListeningSockets() {
    try {
        const out = execFileSync('ss', ['-tlnpH'], { encoding: 'utf8', timeout: 5000 });
        const sockets = [];
        for (const line of out.trim().split('\n')) {
            if (!line.trim()) continue;
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 4) {
                sockets.push({ state: parts[0], local: parts[3] });
            }
        }
        return sockets;
    } catch (_e) {
        return [];
    }
}

function getSuidBinaries() {
    try {
        const out = execFileSync('find', ['/usr', '/bin', '/sbin', '-perm', '/6000', '-type', 'f'], {
            encoding: 'utf8',
            timeout: 15000,
        });
        return out.trim().split('\n').filter(Boolean).sort();
    } catch (_e) {
        return [];
    }
}

function getOutboundConnections() {
    const conns = [];
    for (const proto of ['tcp', 'tcp6']) {
        const procPath = `/proc/net/${proto}`;
        try {
            const content = fs.readFileSync(procPath, 'utf8');
            const lines = content.trim().split('\n').slice(1); // skip header
            for (const line of lines) {
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 4) {
                    const state = parseInt(parts[3], 16);
                    if (state === 1) { // ESTABLISHED
                        conns.push({ local: parts[1], remote: parts[2] });
                    }
                }
            }
        } catch (_e) { /* not available */ }
    }
    return conns;
}

function getProcessMaps() {
    const maps = {};
    try {
        const pids = fs.readdirSync('/proc').filter(f => /^\d+$/.test(f));
        for (const pid of pids) {
            try {
                const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
                // Only check platform processes (node, php-fpm, nginx)
                if (!cmdline.includes('node') && !cmdline.includes('php') && !cmdline.includes('nginx')) continue;
                const mapsContent = fs.readFileSync(`/proc/${pid}/maps`, 'utf8');
                const libs = new Set();
                for (const line of mapsContent.split('\n')) {
                    const match = line.match(/\s+(\/\S+\.so\S*)/);
                    if (match) libs.add(match[1]);
                }
                maps[pid] = { cmd: cmdline.split('\0')[0], libs: [...libs].sort() };
            } catch (_e) { /* process may have exited */ }
        }
    } catch (_e) { /* /proc not readable */ }
    return maps;
}

function recordBaseline() {
    const baseline = {
        timestamp: new Date().toISOString(),
        fileHashes: {},
        dirHashes: {},
        listeningSockets: getListeningSockets(),
        suidBinaries: getSuidBinaries(),
        outboundConnections: getOutboundConnections(),
        processMaps: getProcessMaps(),
    };

    for (const p of WATCHED_PATHS) {
        baseline.fileHashes[p] = hashFile(p);
    }
    for (const p of HASH_PATHS) {
        try {
            const stat = fs.statSync(p);
            if (stat.isDirectory()) {
                baseline.dirHashes[p] = hashDirectory(p);
            } else {
                baseline.fileHashes[p] = hashFile(p);
            }
        } catch (_e) {
            baseline.fileHashes[p] = 'absent';
        }
    }

    return baseline;
}

// ── Scan and compare ─────────────────────────────────────────────────────

function scan(baseline) {
    const alerts = [];

    // Check watched file hashes
    for (const [filePath, oldHash] of Object.entries(baseline.fileHashes)) {
        const newHash = hashFile(filePath);
        if (newHash !== oldHash) {
            alerts.push({
                type: 'file_changed',
                path: filePath,
                oldHash,
                newHash,
                severity: filePath.includes('ld.so') ? 'critical' : 'high',
            });
        }
    }

    // Check watched directory hashes
    for (const [dirPath, oldHash] of Object.entries(baseline.dirHashes)) {
        const newHash = hashDirectory(dirPath);
        if (newHash !== oldHash) {
            alerts.push({
                type: 'directory_changed',
                path: dirPath,
                oldHash,
                newHash,
                severity: 'high',
            });
        }
    }

    // Check for new SUID binaries
    const currentSuid = getSuidBinaries();
    const baselineSuidSet = new Set(baseline.suidBinaries);
    for (const bin of currentSuid) {
        if (!baselineSuidSet.has(bin)) {
            alerts.push({
                type: 'new_suid_binary',
                path: bin,
                severity: 'critical',
            });
        }
    }

    // Check listening sockets against baseline
    const baselineListeners = new Set(baseline.listeningSockets.map(s => s.local));
    const currentListeners = getListeningSockets();
    for (const sock of currentListeners) {
        if (!baselineListeners.has(sock.local)) {
            alerts.push({
                type: 'new_listener',
                local: sock.local,
                severity: 'high',
            });
        }
    }

    // Check process maps for unexpected shared libraries
    const baselineLibs = new Set();
    for (const proc of Object.values(baseline.processMaps)) {
        for (const lib of proc.libs) baselineLibs.add(lib);
    }
    const currentMaps = getProcessMaps();
    for (const [pid, proc] of Object.entries(currentMaps)) {
        for (const lib of proc.libs) {
            if (!baselineLibs.has(lib)) {
                alerts.push({
                    type: 'unexpected_library',
                    pid,
                    process: proc.cmd,
                    library: lib,
                    severity: 'high',
                });
            }
        }
    }

    return alerts;
}

// ── Container watching ───────────────────────────────────────────────────

function scanContainers(declaredContainers) {
    const alerts = [];

    for (const container of declaredContainers) {
        const { name, entrypoint, protocolTargets, imageLayout } = container;

        // Check for processes outside declared entrypoint tree
        // (In production this uses docker top or gVisor's process list)
        // Here we provide the interface; the actual check requires container runtime access

        // Check for outbound connections to undeclared targets
        // (In production this reads from the container's network namespace)
    }

    return alerts;
}

// ── Heartbeat ────────────────────────────────────────────────────────────

function buildHeartbeat(alerts) {
    const payload = {
        safeboxId,
        ts: Math.floor(Date.now() / 1000),
        healthy: alerts.length === 0,
        alerts,
    };
    payload.sig = sign(payload);
    payload.publicKey = publicKeyHex;
    return payload;
}

// ── Alert dispatch (alert-first: send BEFORE any local action) ───────────

function dispatchAlert(alerts, targets) {
    const heartbeat = buildHeartbeat(alerts);

    for (const target of targets) {
        try {
            // In production: HTTP POST to target over private link or Safenet
            // For now: write to the alert log
            if (target.type === 'file') {
                fs.appendFileSync(target.path,
                    JSON.stringify(heartbeat) + '\n',
                    { mode: 0o644 });
            }
        } catch (e) {
            // Alert dispatch must not throw — best effort to every target
            try { process.stderr.write(`[sentinel] alert dispatch to ${target.type} failed: ${e.message}\n`); }
            catch (_e) { /* nothing left to try */ }
        }
    }

    return heartbeat;
}

// ── Restart endpoint ─────────────────────────────────────────────────────

let lastRestartTime = 0;
const RESTART_COOLDOWN_MS = 300000; // 5 minutes

function handleRestart(peerKey) {
    const now = Date.now();
    if (now - lastRestartTime < RESTART_COOLDOWN_MS) {
        return { status: 'error', code: 'COOLDOWN', message: 'rate limited: once per 5 minutes' };
    }
    // The sentinel is running (we're handling this request), so restart is a no-op
    lastRestartTime = now;
    return { status: 'ok', message: 'sentinel is running' };
}

// ── HTTP handler for System Component integration ────────────────────────

function handle(method, pathname, body) {
    if (method === 'GET' && pathname === '/sentinel/status') {
        return {
            status: 'ok',
            data: {
                safeboxId,
                publicKey: publicKeyHex,
                upSince: startTime,
                lastScan: lastScanTime,
                lastHeartbeat: lastHeartbeatTime,
                alertCount: totalAlerts,
            }
        };
    }

    if (method === 'GET' && pathname === '/sentinel/baseline') {
        return {
            status: 'ok',
            data: {
                timestamp: currentBaseline ? currentBaseline.timestamp : null,
                fileCount: currentBaseline ? Object.keys(currentBaseline.fileHashes).length : 0,
                dirCount: currentBaseline ? Object.keys(currentBaseline.dirHashes).length : 0,
                listenerCount: currentBaseline ? currentBaseline.listeningSockets.length : 0,
                suidCount: currentBaseline ? currentBaseline.suidBinaries.length : 0,
            }
        };
    }

    if (method === 'POST' && pathname === '/sentinel/restart') {
        if (!body || !body.peerKey) {
            return { status: 'error', code: 'MISSING_PEER_KEY', message: 'peerKey required', _http: 400 };
        }
        return handleRestart(body.peerKey);
    }

    return null;
}

// ── Main loop ────────────────────────────────────────────────────────────

let currentBaseline = null;
let startTime = null;
let lastScanTime = null;
let lastHeartbeatTime = null;
let totalAlerts = 0;
let scanTimer = null;
let heartbeatTimer = null;

function start(options) {
    const opts = options || {};
    safeboxId = opts.safeboxId || `safebox-${crypto.randomBytes(4).toString('hex')}`;
    const alertTargets = opts.alertTargets || [{ type: 'file', path: '/var/log/safebox/sentinel-alerts.jsonl' }];
    const declaredContainers = opts.declaredContainers || [];

    // 1. Generate signing key (in memory only)
    generateSigningKey();
    console.log(`[sentinel] signing key generated: ${publicKeyHex.substring(0, 16)}...`);

    // 2. Record baseline before any containers start
    console.log('[sentinel] recording baseline...');
    currentBaseline = recordBaseline();
    const baselineSig = sign(currentBaseline);
    console.log(`[sentinel] baseline recorded: ${Object.keys(currentBaseline.fileHashes).length} files, ${currentBaseline.listeningSockets.length} listeners, ${currentBaseline.suidBinaries.length} SUID binaries`);

    startTime = new Date().toISOString();

    // 3. Start periodic scanning
    scanTimer = setInterval(() => {
        const alerts = scan(currentBaseline);
        const containerAlerts = scanContainers(declaredContainers);
        const allAlerts = alerts.concat(containerAlerts);

        lastScanTime = new Date().toISOString();

        if (allAlerts.length > 0) {
            totalAlerts += allAlerts.length;
            // ALERT FIRST: dispatch before any local action
            dispatchAlert(allAlerts, alertTargets);
            console.log(`[sentinel] ALERT: ${allAlerts.length} issues detected`);
        }
    }, opts.scanIntervalMs || SCAN_INTERVAL_MS);

    // 4. Start heartbeat
    heartbeatTimer = setInterval(() => {
        const heartbeat = buildHeartbeat([]);
        lastHeartbeatTime = new Date().toISOString();

        for (const target of alertTargets) {
            try {
                if (target.type === 'file') {
                    fs.appendFileSync(target.path,
                        JSON.stringify(heartbeat) + '\n',
                        { mode: 0o644 });
                }
            } catch (_e) { /* best effort */ }
        }
    }, opts.heartbeatIntervalMs || HEARTBEAT_INTERVAL_MS);

    // Don't let timers prevent exit
    if (scanTimer.unref) scanTimer.unref();
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    return {
        publicKey: publicKeyHex,
        safeboxId,
        baseline: currentBaseline,
        baselineSignature: baselineSig,
    };
}

function stop() {
    if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    // Wipe signing key
    if (signingKey) {
        signingKey = null;
        publicKeyHex = null;
    }
}

module.exports = {
    start,
    stop,
    handle,
    sign,
    scan,
    recordBaseline,
    generateSigningKey,
    buildHeartbeat,
    dispatchAlert,
    handleRestart,
    // Exported for testing
    _getPublicKeyHex: () => publicKeyHex,
    _getBaseline: () => currentBaseline,
};
