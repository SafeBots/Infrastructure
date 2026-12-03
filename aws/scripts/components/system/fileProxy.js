// /opt/safebox/system/fileProxy.js
//
// File proxy on the Executor. Intercepts every file read/write from the
// Org Safebox. Enforces read velocity limits, file type restrictions,
// path prefix ACLs, and anomaly detection.
//
// The Org Safebox's file access is served via NFS or a bind mount that
// goes through this proxy. The app reads and writes to what looks like
// a local filesystem; the proxy monitors and enforces.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Rate limiter ─────────────────────────────────────────────────────────

class FileRateLimiter {
    constructor(options) {
        const opts = options || {};
        this.maxReadsPerSecond = opts.maxReadsPerSecond || 50;
        this.maxWritesPerSecond = opts.maxWritesPerSecond || 20;
        this.maxBytesPerSecond = opts.maxBytesPerSecond || 50 * 1024 * 1024; // 50 MB/s
        this.windows = new Map();
        this.windowMs = 1000;
    }

    check(operation, orgId, bytes) {
        const now = Date.now();
        const key = `${orgId}:${operation}`;
        let window = this.windows.get(key);

        if (!window || now - window.start > this.windowMs) {
            window = { start: now, count: 0, bytes: 0 };
            this.windows.set(key, window);
        }

        window.count++;
        window.bytes += bytes || 0;

        const limit = operation === 'read' ? this.maxReadsPerSecond : this.maxWritesPerSecond;
        if (window.count > limit) {
            return { ok: false, reason: `${operation} rate exceeded: ${window.count}/${limit} per second` };
        }

        if (window.bytes > this.maxBytesPerSecond) {
            return { ok: false, reason: `bandwidth exceeded: ${window.bytes}/${this.maxBytesPerSecond} bytes per second` };
        }

        return { ok: true };
    }
}

// ── File type restrictions ───────────────────────────────────────────────

const BLOCKED_EXTENSIONS = new Set([
    '.php', '.phtml', '.php3', '.php4', '.php5', '.php7', '.phps',
    '.rb', '.erb', '.py', '.pyc', '.pyo',
    '.js', '.mjs', '.cjs', '.ts',
    '.sh', '.bash', '.zsh', '.csh',
    '.pl', '.pm', '.cgi',
    '.exe', '.dll', '.so', '.dylib',
    '.bat', '.cmd', '.ps1', '.vbs',
    '.jar', '.class', '.war',
    '.env', '.key', '.pem', '.cert', '.crt',
    '.sql', '.dump',
]);

const BLOCKED_FILENAMES = new Set([
    '.htaccess', '.htpasswd', '.env', '.env.local', '.env.production',
    'wp-config.php', 'config.php', 'database.yml', 'secrets.yml',
    'credentials.yml.enc', 'master.key',
    'id_rsa', 'id_ed25519', 'authorized_keys',
]);

function isBlockedFileType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) return { blocked: true, reason: `blocked extension: ${ext}` };

    const basename = path.basename(filePath);
    if (BLOCKED_FILENAMES.has(basename)) return { blocked: true, reason: `blocked filename: ${basename}` };

    return { blocked: false };
}

// ── Path prefix ACLs ────────────────────────────────────────────────────

class PathACL {
    constructor(requireACL = false) {
        this.requireACL = requireACL;
        // { orgId: { allowedPrefixes: ['/uploads/', '/data/'], deniedPrefixes: ['/etc/', '/var/lib/mysql/'] } }
        this.acls = new Map();
    }

    setACL(orgId, allowed, denied) {
        this.acls.set(orgId, {
            allowedPrefixes: allowed || [],
            deniedPrefixes: denied || ['/etc/', '/var/lib/mysql/', '/var/lib/postgresql/', '/run/', '/proc/', '/sys/'],
        });
    }

    check(orgId, filePath) {
        if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0') || path.normalize(filePath) !== filePath)
            return { ok: false, reason: 'non-canonical path' };
        const matches = prefix => filePath === path.resolve(prefix) || filePath.startsWith(path.resolve(prefix).replace(/\/$/, '') + '/');
        const acl = this.acls.get(orgId);
        if (!acl) return this.requireACL ? { ok: false, reason: 'ACL required' } : { ok: true };

        // Check denied first
        for (const prefix of acl.deniedPrefixes) {
            if (matches(prefix)) {
                return { ok: false, reason: `path denied: ${prefix}` };
            }
        }

        // If allowed list exists, path must match one
        if (acl.allowedPrefixes.length > 0) {
            const allowed = acl.allowedPrefixes.some(matches);
            if (!allowed) {
                return { ok: false, reason: `path not in allowed prefixes` };
            }
        }

        return { ok: true };
    }
}

// ── File proxy engine ────────────────────────────────────────────────────

class FileProxyEngine {
    constructor(options) {
        const opts = options || {};
        this.rateLimiter = new FileRateLimiter(opts.rateLimits);
        this.pathACL = new PathACL(opts.requireACL === true);
        this.checkFileTypes = opts.checkFileTypes !== false;
        this.anomalyEngine = opts.anomalyEngine || null;

        this.stats = {
            reads: 0,
            writes: 0,
            blocked: 0,
            rateLimited: 0,
            typeBlocked: 0,
            aclBlocked: 0,
        };

        // Anomaly: track write patterns per org
        this.writeHistory = new Map(); // orgId → [{ path, ts }]
        this.baselineWritePaths = new Map(); // orgId → Set of path prefixes
        this.training = opts.training === true;
        this.trainingStart = Date.now();
        this.trainingDurationMs = (opts.trainingDays || 5) * 86400000;
    }

    /**
     * Evaluate a file operation.
     * @param {string} operation  'read' or 'write'
     * @param {string} filePath   Absolute path
     * @param {string} orgId
     * @param {number} bytes      File size in bytes
     * @returns {{ allow: boolean, reason: string }}
     */
    evaluate(operation, filePath, orgId, bytes) {
        if (!['read', 'write'].includes(operation) || typeof orgId !== 'string' || !orgId || !Number.isSafeInteger(bytes) || bytes < 0)
            return { allow: false, reason: 'INVALID_TELEMETRY' };
        // Rate limiting
        const rl = this.rateLimiter.check(operation, orgId, bytes);
        if (!rl.ok) {
            this.stats.rateLimited++;
            this.stats.blocked++;
            return { allow: false, reason: 'RATE_LIMITED', detail: rl.reason };
        }

        // Path ACL
        const acl = this.pathACL.check(orgId, filePath);
        if (!acl.ok) {
            this.stats.aclBlocked++;
            this.stats.blocked++;
            return { allow: false, reason: 'ACL_DENIED', detail: acl.reason };
        }

        // File type check (reads from uploads directory)
        if (this.checkFileTypes && operation === 'read') {
            const typeCheck = isBlockedFileType(filePath);
            if (typeCheck.blocked) {
                this.stats.typeBlocked++;
                this.stats.blocked++;
                return { allow: false, reason: 'FILE_TYPE_BLOCKED', detail: typeCheck.reason };
            }
        }

        // Anomaly: write to unexpected path
        if (operation === 'write' && !this.training) {
            const baselines = this.baselineWritePaths.get(orgId);
            if (baselines && baselines.size > 0) {
                const pathPrefix = path.dirname(filePath);
                const known = [...baselines].some(bp => pathPrefix === bp || pathPrefix.startsWith(bp.replace(/\/$/, '') + '/'));
                if (!known) {
                    return {
                        allow: false,
                        reason: 'ANOMALY_WRITE_PATH',
                        detail: `write to unexpected path: ${pathPrefix} (not in baseline)`,
                    };
                }
            }
        }

        // Anomaly: large file read
        if (operation === 'read' && bytes && bytes > 100 * 1024 * 1024 && !this.training) {
            return {
                allow: false,
                reason: 'ANOMALY_LARGE_READ',
                detail: `${(bytes / 1024 / 1024).toFixed(1)} MB read (threshold: 100 MB)`,
            };
        }

        // Training: learn write paths
        if (this.training) {
            if (Date.now() - this.trainingStart > this.trainingDurationMs) {
                this.training = false;
                this.finalizeBaselines();
            } else if (operation === 'write') {
                let paths = this.baselineWritePaths.get(orgId);
                if (!paths) {
                    paths = new Set();
                    this.baselineWritePaths.set(orgId, paths);
                }
                paths.add(path.dirname(filePath));
            }
        }

        if (operation === 'read') this.stats.reads++;
        else this.stats.writes++;

        return { allow: true, reason: 'ALLOWED' };
    }

    finalizeBaselines() {
        for (const [orgId, paths] of this.baselineWritePaths) {
            console.log(`[fileProxy] baseline for ${orgId}: ${paths.size} write paths`);
        }
    }

    getStats() {
        return { ...this.stats };
    }
}

// ── HTTP handler ─────────────────────────────────────────────────────────

function createHandler(engine) {
    return function handle(method, pathname, body) {
        if (method === 'GET' && pathname === '/fileproxy/stats') {
            return { status: 'ok', data: engine.getStats() };
        }

        if (method === 'POST' && pathname === '/fileproxy/check') {
            if (!body || !body.operation || !body.path || !body.orgId) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'operation, path, orgId required', _http: 400 };
            }
            return { status: 'ok', data: engine.evaluate(body.operation, body.path, body.orgId, body.bytes) };
        }

        if (method === 'POST' && pathname === '/fileproxy/set-acl') {
            if (!body || !body.orgId) {
                return { status: 'error', code: 'MISSING_ORG', message: 'orgId required', _http: 400 };
            }
            engine.pathACL.setACL(body.orgId, body.allowedPrefixes, body.deniedPrefixes);
            return { status: 'ok', data: { orgId: body.orgId, set: true } };
        }

        return null;
    };
}

module.exports = {
    FileRateLimiter,
    PathACL,
    FileProxyEngine,
    isBlockedFileType,
    createHandler,
};
