// /opt/safebox/system/rescuer.js
//
// Recovery primitive for compromised boxes/containers. Mounts the
// filesystem read-only inside an attested environment, extracts only
// files matching the rescue manifest, and writes them to Safecloud
// encrypted. Org code is never restored from org backups.
//
// Also handles sentinel-conditioned backup retention: a ZFS snapshot
// is retained only if the sentinel reported all-clear with a timestamp
// later than the snapshot's start.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Sentinel-conditioned backups ─────────────────────────────────────────

/**
 * Check whether a ZFS snapshot should be retained based on sentinel health.
 *
 * @param {string} snapshotName     ZFS snapshot name (e.g. "safebox-pool/data@snap-20261201")
 * @param {number} snapshotStartTs  Unix timestamp when the snapshot started
 * @param {object} sentinelState    { lastAllClear: unix_ts, healthy: boolean }
 * @returns {{ retain: boolean, reason: string }}
 */
function checkSnapshotRetention(snapshotName, snapshotStartTs, sentinelState) {
    if (!sentinelState) {
        return { retain: false, reason: 'no sentinel state available' };
    }

    if (!sentinelState.healthy) {
        return { retain: false, reason: 'sentinel reports unhealthy' };
    }

    if (!sentinelState.lastAllClear || sentinelState.lastAllClear < snapshotStartTs) {
        return {
            retain: false,
            reason: `sentinel last all-clear (${sentinelState.lastAllClear}) is before snapshot start (${snapshotStartTs})`,
        };
    }

    return { retain: true, reason: 'sentinel all-clear after snapshot start' };
}

/**
 * Manage snapshot retention for an org's dataset.
 *
 * @param {string} dataset         ZFS dataset name
 * @param {object} sentinelState   Current sentinel state
 * @param {object} options         { maxSnapshots, dryRun }
 * @returns {{ retained: string[], destroyed: string[], errors: string[] }}
 */
function manageSnapshots(dataset, sentinelState, options) {
    const opts = options || {};
    const maxSnapshots = opts.maxSnapshots || 100;
    const retained = [];
    const destroyed = [];
    const errors = [];

    // List snapshots
    let snapshots;
    try {
        const out = execFileSync('zfs', ['list', '-t', 'snapshot', '-Hp', '-o', 'name,creation', '-s', 'creation', dataset], {
            encoding: 'utf8',
            timeout: 10000,
        });
        snapshots = out.trim().split('\n').filter(Boolean).map(line => {
            const [name, creation] = line.split('\t');
            return { name, creation: parseInt(creation, 10) };
        });
    } catch (e) {
        return { retained: [], destroyed: [], errors: [`list failed: ${e.message}`] };
    }

    for (const snap of snapshots) {
        const check = checkSnapshotRetention(snap.name, snap.creation, sentinelState);

        if (check.retain && retained.length < maxSnapshots) {
            retained.push(snap.name);
        } else {
            if (!opts.dryRun) {
                try {
                    execFileSync('zfs', ['destroy', snap.name], { stdio: 'pipe', timeout: 30000 });
                    destroyed.push(snap.name);
                } catch (e) {
                    errors.push(`destroy ${snap.name}: ${e.message}`);
                }
            } else {
                destroyed.push(snap.name + ' (dry run)');
            }
        }
    }

    return { retained, destroyed, errors };
}

// ── Rescue manifest ──────────────────────────────────────────────────────

/**
 * Validate a rescue manifest. The manifest specifies what to rescue by
 * path or glob pattern. Anything outside the manifest is refused.
 *
 * @param {object} manifest  { paths: string[], patterns: string[] }
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateManifest(manifest) {
    const errors = [];

    if (!manifest || typeof manifest !== 'object') {
        return { valid: false, errors: ['manifest must be an object'] };
    }

    if (!Array.isArray(manifest.paths) && !Array.isArray(manifest.patterns)) {
        return { valid: false, errors: ['manifest must have paths or patterns array'] };
    }

    // Reject path traversal attempts
    const allPaths = (manifest.paths || []).concat(manifest.patterns || []);
    for (const p of allPaths) {
        if (typeof p !== 'string') {
            errors.push(`invalid path type: ${typeof p}`);
            continue;
        }
        if (p.includes('..')) {
            errors.push(`path traversal rejected: ${p}`);
        }
        if (p.startsWith('/proc') || p.startsWith('/sys') || p.startsWith('/dev')) {
            errors.push(`system path rejected: ${p}`);
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * Execute a rescue: mount read-only, extract files matching the manifest,
 * encrypt and write to output directory.
 *
 * @param {object} options
 * @param {string} options.sourcePath     Root of the filesystem to rescue from (read-only mount)
 * @param {object} options.manifest       { paths: string[], patterns: string[] }
 * @param {string} options.outputDir      Where to write rescued artifacts
 * @param {Buffer} options.encryptionKey  32-byte key for encrypting rescued data
 * @returns {{ rescued: object[], skipped: string[], errors: string[] }}
 */
function executeRescue(options) {
    const { sourcePath, manifest, outputDir, encryptionKey } = options;

    // Validate manifest
    const validation = validateManifest(manifest);
    if (!validation.valid) {
        return { rescued: [], skipped: [], errors: validation.errors };
    }

    fs.mkdirSync(outputDir, { recursive: true });

    const rescued = [];
    const skipped = [];
    const errors = [];

    // Process explicit paths
    for (const relPath of (manifest.paths || [])) {
        const fullPath = path.join(sourcePath, relPath);

        try {
            const stat = fs.statSync(fullPath);

            if (stat.isFile()) {
                const result = rescueFile(fullPath, relPath, outputDir, encryptionKey);
                rescued.push(result);
            } else if (stat.isDirectory()) {
                const dirResults = rescueDirectory(fullPath, relPath, outputDir, encryptionKey);
                rescued.push(...dirResults);
            }
        } catch (e) {
            if (e.code === 'ENOENT') {
                skipped.push(`${relPath}: not found`);
            } else {
                errors.push(`${relPath}: ${e.message}`);
            }
        }
    }

    // Process glob patterns
    for (const pattern of (manifest.patterns || [])) {
        try {
            const matched = execFileSync('find', [sourcePath, '-path', path.join(sourcePath, pattern), '-type', 'f'], {
                encoding: 'utf8',
                timeout: 30000,
            }).trim().split('\n').filter(Boolean);

            for (const fullPath of matched) {
                const relPath = path.relative(sourcePath, fullPath);
                try {
                    const result = rescueFile(fullPath, relPath, outputDir, encryptionKey);
                    rescued.push(result);
                } catch (e) {
                    errors.push(`${relPath}: ${e.message}`);
                }
            }
        } catch (e) {
            errors.push(`pattern ${pattern}: ${e.message}`);
        }
    }

    return { rescued, skipped, errors };
}

function rescueFile(fullPath, relPath, outputDir, encryptionKey) {
    const content = fs.readFileSync(fullPath);
    const contentHash = crypto.createHash('sha256').update(content).digest('hex');

    // Encrypt
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(content), cipher.final()]);
    const tag = cipher.getAuthTag();

    // Write encrypted file
    const outPath = path.join(outputDir, relPath + '.enc');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });

    return {
        path: relPath,
        size: content.length,
        hash: contentHash,
        encryptedPath: outPath,
        encryptedSize: iv.length + tag.length + encrypted.length,
    };
}

function rescueDirectory(dirPath, relDir, outputDir, encryptionKey) {
    const results = [];
    const entries = fs.readdirSync(dirPath);

    for (const entry of entries) {
        const fullPath = path.join(dirPath, entry);
        const relPath = path.join(relDir, entry);

        try {
            const stat = fs.statSync(fullPath);
            if (stat.isFile()) {
                results.push(rescueFile(fullPath, relPath, outputDir, encryptionKey));
            } else if (stat.isDirectory()) {
                results.push(...rescueDirectory(fullPath, relPath, outputDir, encryptionKey));
            }
        } catch (_e) { /* skip unreadable entries */ }
    }

    return results;
}

// ── Fallback eligibility ─────────────────────────────────────────────────

/**
 * Check whether a backup is eligible as a fallback during forensics.
 *
 * @param {object} backup  { snapshotName, inspected, inspectionTimestamp, schemaVersion }
 * @param {number} contaminationTs  Contamination timestamp from forensic verdict
 * @param {string} currentSchemaVersion  Current database schema version
 * @returns {{ eligible: boolean, reason: string }}
 */
function checkFallbackEligibility(backup, contaminationTs, currentSchemaVersion) {
    if (!backup.inspected) {
        return { eligible: false, reason: 'backup not inspected — pay for per-backup inspection' };
    }

    if (backup.inspectionTimestamp >= contaminationTs) {
        return { eligible: false, reason: 'backup taken after contamination timestamp' };
    }

    if (backup.schemaVersion !== currentSchemaVersion) {
        return {
            eligible: false,
            reason: `schema version mismatch: backup=${backup.schemaVersion}, current=${currentSchemaVersion}`,
        };
    }

    return { eligible: true, reason: 'inspected, pre-contamination, schema matches' };
}

// ── HTTP handler ─────────────────────────────────────────────────────────

function handle(method, pathname, body) {
    if (method === 'POST' && pathname === '/rescuer/validate-manifest') {
        if (!body || !body.manifest) {
            return { status: 'error', code: 'MISSING_MANIFEST', message: 'manifest required', _http: 400 };
        }
        const result = validateManifest(body.manifest);
        return { status: 'ok', data: result };
    }

    if (method === 'POST' && pathname === '/rescuer/execute') {
        if (!body || !body.sourcePath || !body.manifest || !body.outputDir) {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'sourcePath, manifest, outputDir required', _http: 400 };
        }
        const encryptionKey = body.encryptionKeyHex
            ? Buffer.from(body.encryptionKeyHex, 'hex')
            : crypto.randomBytes(32);
        const result = executeRescue({
            sourcePath: body.sourcePath,
            manifest: body.manifest,
            outputDir: body.outputDir,
            encryptionKey,
        });
        return { status: 'ok', data: result };
    }

    if (method === 'POST' && pathname === '/rescuer/check-fallback') {
        if (!body || !body.backup || typeof body.contaminationTs !== 'number') {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'backup, contaminationTs required', _http: 400 };
        }
        const result = checkFallbackEligibility(
            body.backup,
            body.contaminationTs,
            body.currentSchemaVersion || null
        );
        return { status: 'ok', data: result };
    }

    if (method === 'POST' && pathname === '/rescuer/manage-snapshots') {
        if (!body || !body.dataset || !body.sentinelState) {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'dataset, sentinelState required', _http: 400 };
        }
        const result = manageSnapshots(body.dataset, body.sentinelState, body.options);
        return { status: 'ok', data: result };
    }

    return null;
}

module.exports = {
    checkSnapshotRetention,
    manageSnapshots,
    validateManifest,
    executeRescue,
    checkFallbackEligibility,
    handle,
};
