// /opt/safebox/system/opsManifest.js
//
// WAICT (Web Application Integrity, Consistency, and Transparency)
// manifest generation, signing, and transparency log.
//
// Two modes:
//
//   Mode 1 — automatic: on deploy, the executor generates the manifest,
//   the Software Signer co-signs it, and it goes live immediately.
//   Config: { "manifestMode": "automatic" }
//
//   Mode 2 — governed: on deploy, the executor generates the manifest and
//   holds it. M-of-N org key holders sign via the Panel. The manifest goes
//   live only after the threshold is met. Config: { "manifestMode": "governed" }
//
// Endpoints (on the operator control socket):
//
//   POST /manifests/generate      Generate a manifest for a vhost
//   POST /manifests/sign          Add a signature to a pending manifest
//   POST /manifests/publish       Publish a manifest (automatic mode, or after M-of-N)
//   GET  /manifests/pending       List pending manifests awaiting signatures
//   GET  /manifests/history       List published manifests for a vhost
//   GET  /manifests/current/:host Get the current live manifest for a vhost
//   GET  /manifests/log           Transparency log entries
//
// The manifest covers static assets served under a vhost:
//   .js, .mjs, .css, .wasm, .html, .htm, .svg, .json
// Dynamic content (API responses, SSR) is excluded.
//
// The transparency log is append-only, Merkle-chained, and stored on disk
// at /var/lib/safebox/manifests/transparency.ndjson.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Configuration ───────────────────────────────────────────────────────────

const MANIFESTS_DIR = process.env.SAFEBOX_MANIFESTS_DIR || '/var/lib/safebox/manifests';
const VHOSTS_DIR = process.env.SAFEBOX_VHOSTS_DIR || '/var/lib/safebox/nginx/vhosts';
const TRANSPARENCY_LOG = path.join(MANIFESTS_DIR, 'transparency.ndjson');
const SIGNER_SOCKET = process.env.SAFEBOX_SIGNER_SOCKET || '/run/safebox/signer.sock';

// File extensions to include in the integrity manifest
const MANIFEST_EXTENSIONS = new Set([
    '.js', '.mjs', '.cjs', '.css', '.wasm', '.html', '.htm',
    '.svg', '.json', '.map', '.webmanifest'
]);

// Max file size to hash (skip enormous bundles that would slow deploys)
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB

// ── Helpers ─────────────────────────────────────────────────────────────────

function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('base64');
}

function sha256hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

class BadRequest extends Error {
    constructor(message, code) {
        super(message);
        this.code = code || 'BAD_REQUEST';
    }
}

// ── Transparency log ────────────────────────────────────────────────────────
//
// Each entry is a JSON line:
//   { seq, timestamp, action, host, manifestDigest, signatures, prevHash }
//
// prevHash chains each entry to the previous one (Merkle chain).
// The first entry has prevHash = "0".

let _logSeq = 0;
let _prevHash = '0';

function initLog() {
    ensureDir(MANIFESTS_DIR);
    if (!fs.existsSync(TRANSPARENCY_LOG)) return;
    const lines = fs.readFileSync(TRANSPARENCY_LOG, 'utf8')
        .split('\n').filter(Boolean);
    if (lines.length === 0) return;
    const last = JSON.parse(lines[lines.length - 1]);
    _logSeq = last.seq;
    _prevHash = sha256hex(Buffer.from(lines[lines.length - 1]));
}

function appendLog(entry) {
    _logSeq++;
    entry.seq = _logSeq;
    entry.timestamp = new Date().toISOString();
    entry.prevHash = _prevHash;
    const line = JSON.stringify(entry);
    _prevHash = sha256hex(Buffer.from(line));
    fs.appendFileSync(TRANSPARENCY_LOG, line + '\n', { mode: 0o640 });
    return entry;
}

// ── Asset scanning ──────────────────────────────────────────────────────────

function scanAssets(webRoot) {
    const hashes = {};
    const errors = [];

    function walk(dir, prefix) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch (e) { errors.push({ path: dir, error: e.message }); return; }

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            const relPath = prefix + '/' + entry.name;

            if (entry.isDirectory()) {
                // Skip hidden dirs, node_modules, vendor
                if (entry.name.startsWith('.') ||
                    entry.name === 'node_modules' ||
                    entry.name === 'vendor') continue;
                walk(fullPath, relPath);
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (!MANIFEST_EXTENSIONS.has(ext)) continue;

                try {
                    const stat = fs.statSync(fullPath);
                    if (stat.size > MAX_FILE_SIZE) {
                        errors.push({ path: relPath, error: 'exceeds max size' });
                        continue;
                    }
                    const content = fs.readFileSync(fullPath);
                    hashes[relPath] = 'sha256-' + sha256(content);
                } catch (e) {
                    errors.push({ path: relPath, error: e.message });
                }
            }
        }
    }

    walk(webRoot, '');
    return { hashes, errors };
}

// ── Manifest structure ──────────────────────────────────────────────────────

function buildManifest(host, hashes) {
    const manifest = {
        version: 1,
        host: host,
        generatedAt: new Date().toISOString(),
        'integrity-policy': {
            'enforced-types': ['script', 'style', 'worker', 'wasm'],
        },
        hashes: hashes,
        assetCount: Object.keys(hashes).length,
        signatures: [],
    };
    // The manifest digest is computed over the canonical content
    // (without signatures or timestamps, so the same assets always
    // produce the same digest regardless of when they are scanned)
    const canonical = JSON.stringify({
        version: manifest.version,
        host: manifest.host,
        hashes: manifest.hashes,
    });
    manifest.digest = 'sha256:' + sha256hex(Buffer.from(canonical));
    return manifest;
}

// ── Software Signer integration ─────────────────────────────────────────────
// The Software Signer runs on the outer Safebox and co-signs via a Unix socket.
// It verifies that the manifest matches the files on disk before signing.

function requestSignerSignature(manifest) {
    return new Promise(function (resolve, reject) {
        const net = require('net');
        const client = net.createConnection(SIGNER_SOCKET, function () {
            const payload = JSON.stringify({
                action: 'sign-manifest',
                digest: manifest.digest,
                host: manifest.host,
                assetCount: manifest.assetCount,
            });
            client.write(payload + '\n');
        });
        let data = '';
        client.on('data', function (chunk) { data += chunk.toString(); });
        client.on('end', function () {
            try {
                const result = JSON.parse(data);
                if (result.error) return reject(new Error(result.error));
                resolve({
                    signer: 'software-signer',
                    keyId: result.keyId,
                    algorithm: result.algorithm || 'ed25519',
                    signature: result.signature,
                    signedAt: new Date().toISOString(),
                });
            } catch (e) {
                reject(new Error('signer response parse error: ' + e.message));
            }
        });
        client.on('error', function (err) {
            reject(new Error('signer socket error: ' + err.message));
        });
        client.setTimeout(10000, function () {
            client.destroy();
            reject(new Error('signer timeout'));
        });
    });
}

// ── Manifest storage ────────────────────────────────────────────────────────

function manifestDir(host) {
    const safe = host.replace(/[^a-zA-Z0-9.-]/g, '_');
    return path.join(MANIFESTS_DIR, 'hosts', safe);
}

function savePending(host, manifest) {
    const dir = manifestDir(host);
    ensureDir(dir);
    const p = path.join(dir, 'pending.json');
    const tmp = p + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o640 });
    fs.renameSync(tmp, p);
}

function loadPending(host) {
    const p = path.join(manifestDir(host), 'pending.json');
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch { return null; }
}

function removePending(host) {
    const p = path.join(manifestDir(host), 'pending.json');
    try { fs.unlinkSync(p); } catch {}
}

function publishManifest(host, manifest) {
    const dir = manifestDir(host);
    ensureDir(dir);

    // Save as current
    const currentPath = path.join(dir, 'current.json');
    const tmp = currentPath + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o640 });
    fs.renameSync(tmp, currentPath);

    // Append to history
    const historyPath = path.join(dir, 'history.ndjson');
    fs.appendFileSync(historyPath, JSON.stringify({
        digest: manifest.digest,
        publishedAt: new Date().toISOString(),
        assetCount: manifest.assetCount,
        signatureCount: manifest.signatures.length,
        signers: manifest.signatures.map(s => s.signer || s.signedBy),
    }) + '\n', { mode: 0o640 });

    removePending(host);
}

// ── Handlers ────────────────────────────────────────────────────────────────

async function handleGenerate(body, manifestMode) {
    if (!body || typeof body !== 'object') {
        throw new BadRequest('body must be a JSON object');
    }
    const host = body.host;
    if (typeof host !== 'string' || !/^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,253}[a-zA-Z0-9])?$/.test(host)) {
        throw new BadRequest('host must be a valid domain name');
    }

    // Determine web root for this vhost
    const webRoot = body.webRoot || path.join('/srv/safebox/tenants', host, 'web');
    if (!fs.existsSync(webRoot)) {
        return { status: 'error', code: 'WEB_ROOT_NOT_FOUND',
            message: 'web root not found: ' + webRoot };
    }

    // Scan assets
    const { hashes, errors } = scanAssets(webRoot);
    if (Object.keys(hashes).length === 0) {
        return { status: 'error', code: 'NO_ASSETS',
            message: 'no static assets found in ' + webRoot,
            scanErrors: errors };
    }

    // Build manifest
    const manifest = buildManifest(host, hashes);

    if (manifestMode === 'automatic') {
        // Mode 1: sign immediately with Software Signer and publish
        try {
            const sig = await requestSignerSignature(manifest);
            manifest.signatures.push(sig);
        } catch (e) {
            return { status: 'error', code: 'SIGNER_ERROR',
                message: 'Software Signer failed: ' + e.message };
        }

        publishManifest(host, manifest);
        appendLog({
            action: 'manifest-published',
            host: host,
            manifestDigest: manifest.digest,
            mode: 'automatic',
            assetCount: manifest.assetCount,
            signatures: manifest.signatures.map(s => ({
                signer: s.signer || s.signedBy,
                keyId: s.keyId
            })),
        });

        return {
            status: 'ok',
            data: {
                host: host,
                digest: manifest.digest,
                assetCount: manifest.assetCount,
                mode: 'automatic',
                published: true,
                scanErrors: errors.length > 0 ? errors : undefined,
            },
        };
    } else {
        // Mode 2: governed — hold for M-of-N signatures
        // Software Signer still co-signs (required), but doesn't publish yet
        try {
            const sig = await requestSignerSignature(manifest);
            manifest.signatures.push(sig);
        } catch (e) {
            return { status: 'error', code: 'SIGNER_ERROR',
                message: 'Software Signer failed: ' + e.message };
        }

        manifest.pendingSince = new Date().toISOString();
        manifest.requiredSignatures = body.requiredSignatures || 2;
        savePending(host, manifest);

        appendLog({
            action: 'manifest-pending',
            host: host,
            manifestDigest: manifest.digest,
            mode: 'governed',
            assetCount: manifest.assetCount,
            requiredSignatures: manifest.requiredSignatures,
        });

        return {
            status: 'ok',
            data: {
                host: host,
                digest: manifest.digest,
                assetCount: manifest.assetCount,
                mode: 'governed',
                published: false,
                pendingSince: manifest.pendingSince,
                requiredSignatures: manifest.requiredSignatures,
                currentSignatures: manifest.signatures.length,
                scanErrors: errors.length > 0 ? errors : undefined,
            },
        };
    }
}

async function handleSign(body) {
    if (!body || typeof body !== 'object') {
        throw new BadRequest('body must be a JSON object');
    }
    const host = body.host;
    if (typeof host !== 'string') throw new BadRequest('host required');

    const manifest = loadPending(host);
    if (!manifest) {
        return { status: 'error', code: 'NO_PENDING',
            message: 'no pending manifest for ' + host };
    }

    // Verify the caller is signing the right manifest
    if (body.digest && body.digest !== manifest.digest) {
        return { status: 'error', code: 'DIGEST_MISMATCH',
            message: 'digest does not match pending manifest' };
    }

    // Check for duplicate signature from same signer
    const signedBy = body.signedBy;
    if (typeof signedBy !== 'string' || signedBy.length < 1) {
        throw new BadRequest('signedBy required');
    }
    if (manifest.signatures.some(s => (s.signedBy || s.signer) === signedBy)) {
        return { status: 'error', code: 'ALREADY_SIGNED',
            message: signedBy + ' has already signed this manifest' };
    }

    // Add signature
    manifest.signatures.push({
        signedBy: signedBy,
        keyId: body.keyId || null,
        algorithm: body.algorithm || 'ed25519',
        signature: body.signature,
        signedAt: new Date().toISOString(),
    });
    savePending(host, manifest);

    appendLog({
        action: 'manifest-signed',
        host: host,
        manifestDigest: manifest.digest,
        signedBy: signedBy,
        currentSignatures: manifest.signatures.length,
        requiredSignatures: manifest.requiredSignatures,
    });

    // Check if threshold is met — auto-publish
    const required = manifest.requiredSignatures || 2;
    if (manifest.signatures.length >= required) {
        publishManifest(host, manifest);
        appendLog({
            action: 'manifest-published',
            host: host,
            manifestDigest: manifest.digest,
            mode: 'governed',
            assetCount: manifest.assetCount,
            signatureCount: manifest.signatures.length,
            signatures: manifest.signatures.map(s => ({
                signer: s.signedBy || s.signer,
                keyId: s.keyId
            })),
        });

        return {
            status: 'ok',
            data: {
                host: host,
                digest: manifest.digest,
                published: true,
                signatureCount: manifest.signatures.length,
            },
        };
    }

    return {
        status: 'ok',
        data: {
            host: host,
            digest: manifest.digest,
            published: false,
            signatureCount: manifest.signatures.length,
            requiredSignatures: required,
            remaining: required - manifest.signatures.length,
        },
    };
}

function handlePending() {
    const hostsDir = path.join(MANIFESTS_DIR, 'hosts');
    if (!fs.existsSync(hostsDir)) return { status: 'ok', data: { pending: [] } };

    const pending = [];
    for (const dir of fs.readdirSync(hostsDir)) {
        const p = path.join(hostsDir, dir, 'pending.json');
        if (fs.existsSync(p)) {
            try {
                const m = JSON.parse(fs.readFileSync(p, 'utf8'));
                pending.push({
                    host: m.host,
                    digest: m.digest,
                    assetCount: m.assetCount,
                    pendingSince: m.pendingSince,
                    signatureCount: m.signatures ? m.signatures.length : 0,
                    requiredSignatures: m.requiredSignatures || 2,
                    signers: m.signatures ? m.signatures.map(s => s.signedBy || s.signer) : [],
                });
            } catch {}
        }
    }
    return { status: 'ok', data: { pending } };
}

function handleCurrent(host) {
    const p = path.join(manifestDir(host), 'current.json');
    try {
        const manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
        return { status: 'ok', data: manifest };
    } catch {
        return { status: 'error', code: 'NO_MANIFEST',
            message: 'no published manifest for ' + host };
    }
}

function handleHistory(host, offset, limit) {
    const p = path.join(manifestDir(host), 'history.ndjson');
    try {
        const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
        const entries = lines.map(l => JSON.parse(l));
        return {
            status: 'ok',
            data: {
                host: host,
                total: entries.length,
                entries: entries.slice(offset || 0, (offset || 0) + (limit || 50)),
            },
        };
    } catch {
        return { status: 'ok', data: { host, total: 0, entries: [] } };
    }
}

function handleLog(offset, limit) {
    try {
        const lines = fs.readFileSync(TRANSPARENCY_LOG, 'utf8').split('\n').filter(Boolean);
        const entries = lines.map(l => JSON.parse(l));
        return {
            status: 'ok',
            data: {
                total: entries.length,
                entries: entries.slice(offset || 0, (offset || 0) + (limit || 50)),
            },
        };
    } catch {
        return { status: 'ok', data: { total: 0, entries: [] } };
    }
}

// ── Route handler ───────────────────────────────────────────────────────────

function handle(method, pathname, body, manifestMode) {
    if (method === 'POST' && pathname === '/manifests/generate') {
        return handleGenerate(body, manifestMode || 'automatic');
    }
    if (method === 'POST' && pathname === '/manifests/sign') {
        return handleSign(body);
    }
    if (method === 'GET' && pathname === '/manifests/pending') {
        return handlePending();
    }
    if (method === 'GET' && pathname.startsWith('/manifests/current/')) {
        const host = pathname.slice('/manifests/current/'.length);
        return handleCurrent(decodeURIComponent(host));
    }
    if (method === 'GET' && pathname.startsWith('/manifests/history/')) {
        const host = pathname.slice('/manifests/history/'.length);
        const q = body || {};
        return handleHistory(decodeURIComponent(host), q.offset, q.limit);
    }
    if (method === 'GET' && pathname === '/manifests/log') {
        const q = body || {};
        return handleLog(q.offset, q.limit);
    }
    return null; // not handled
}

// ── Public well-known endpoint ──────────────────────────────────────────────
// nginx serves /.well-known/waict-manifest from the current.json file.
// This function generates the nginx config snippet for a vhost.

function nginxSnippet(host) {
    const safe = host.replace(/[^a-zA-Z0-9.-]/g, '_');
    return `
    # WAICT integrity manifest (generated by opsManifest.js)
    location = /.well-known/waict-manifest {
        alias /var/lib/safebox/manifests/hosts/${safe}/current.json;
        default_type application/json;
        add_header Cache-Control "public, max-age=60";
        add_header Access-Control-Allow-Origin "*";
    }`;
}

// ── Init ────────────────────────────────────────────────────────────────────

initLog();

module.exports = { handle, nginxSnippet, scanAssets, buildManifest, sha256, sha256hex };
