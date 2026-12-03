// /opt/safebox/system/opsAuthority.js
//
// Authority key operations for the System Component. Exposes the attested
// key ceremony, signing service, and key rotation through the control socket.
//
// Endpoints:
//   POST /authority/sign     Sign an OCP claim with an authority key
//   POST /authority/ceremony Run a key generation ceremony (generates + seals keys)
//   POST /authority/rotate   Rotate authority keys (generates new, signs chain, archives old)
//   GET  /authority/keys     List authority public keys
//   GET  /authority/ceremony Get the ceremony record (ceremony.json)
//   GET  /authority/rotations List rotation history
//
// All endpoints are control-socket only (operator instance). The authority
// keys live on the host, sealed to the TPM. The sign endpoint unseals the
// key, signs, wipes, and returns — the private key exists in memory only
// for the duration of the sign call.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const KEYGEN_DIR = path.resolve(__dirname, '../../..', 'attestation/keygen');
const DEFAULT_KEYS_DIR = '/var/lib/safenet/authority-keys/';

// Rate limiting: max 1 sign per second, max 60 per hour
const signTimestamps = [];
const MAX_SIGNS_PER_HOUR = 60;
const MIN_SIGN_INTERVAL_MS = 1000;

function rateLimitCheck() {
    const now = Date.now();

    // Min interval
    if (signTimestamps.length > 0 && now - signTimestamps[signTimestamps.length - 1] < MIN_SIGN_INTERVAL_MS) {
        return { ok: false, message: 'rate limit: minimum 1 second between sign requests' };
    }

    // Hourly cap
    const hourAgo = now - 3600000;
    while (signTimestamps.length > 0 && signTimestamps[0] < hourAgo) {
        signTimestamps.shift();
    }
    if (signTimestamps.length >= MAX_SIGNS_PER_HOUR) {
        return { ok: false, message: `rate limit: maximum ${MAX_SIGNS_PER_HOUR} signs per hour` };
    }

    signTimestamps.push(now);
    return { ok: true };
}

/**
 * Handle authority requests.
 * @param {string} method  HTTP method
 * @param {string} pathname  Request path (starts with /authority)
 * @param {object} body  Parsed JSON body
 * @returns {object|null} Response object, or null if no match
 */
async function handle(method, pathname, body) {

    // POST /authority/sign — sign an OCP claim
    if (method === 'POST' && pathname === '/authority/sign') {
        return await handleSign(body);
    }

    // POST /authority/ceremony — run a key generation ceremony
    if (method === 'POST' && pathname === '/authority/ceremony') {
        return handleCeremony(body);
    }

    // GET /authority/keys — list public keys
    if (method === 'GET' && pathname === '/authority/keys') {
        return handleListKeys();
    }

    // POST /authority/rotate — rotate authority keys
    if (method === 'POST' && pathname === '/authority/rotate') {
        return await handleRotate(body);
    }

    // GET /authority/ceremony — get ceremony record
    if (method === 'GET' && pathname === '/authority/ceremony') {
        return handleGetCeremony();
    }

    // GET /authority/rotations — list rotation history
    if (method === 'GET' && pathname === '/authority/rotations') {
        return handleListRotations();
    }

    return null;
}

// ── POST /authority/sign ──────────────────────────────────────────────────

async function handleSign(body) {
    if (!body || typeof body !== 'object') {
        return { status: 'error', code: 'INVALID_BODY', message: 'body must be a JSON object', _http: 400 };
    }

    const { claim, keyIndex } = body;

    if (!claim || typeof claim !== 'object') {
        return { status: 'error', code: 'MISSING_CLAIM', message: 'body.claim must be an OCP claim object', _http: 400 };
    }
    if (typeof keyIndex !== 'number' || keyIndex < 1 || !Number.isInteger(keyIndex)) {
        return { status: 'error', code: 'MISSING_KEY_INDEX', message: 'body.keyIndex must be a positive integer', _http: 400 };
    }

    // Rate limit
    const rl = rateLimitCheck();
    if (!rl.ok) {
        return { status: 'error', code: 'RATE_LIMITED', message: rl.message, _http: 429 };
    }

    // Check key exists
    const keysDir = DEFAULT_KEYS_DIR;
    const sealedPath = path.join(keysDir, `authority-${keyIndex}.sealed`);
    if (!fs.existsSync(sealedPath)) {
        return { status: 'error', code: 'KEY_NOT_FOUND', message: `authority-${keyIndex}.sealed not found`, _http: 404 };
    }

    try {
        // Shell out to authority-sign.js — it handles unseal, sign, wipe
        const claimJson = JSON.stringify(claim);
        const result = execFileSync(process.execPath, [
            path.join(KEYGEN_DIR, 'authority-sign.js'),
            '--key', String(keyIndex),
            '--keys-dir', keysDir
        ], {
            input: claimJson,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 30000,
        });

        const signature = result.trim();

        // Read the public key for the response
        const pubHex = fs.readFileSync(
            path.join(keysDir, `authority-${keyIndex}.pub.hex`), 'utf8'
        ).trim();

        // Compute payload hash for audit
        const payloadHash = crypto.createHash('sha256')
            .update(claimJson, 'utf8').digest('hex');

        return {
            status: 'ok',
            data: {
                signature,
                keyIndex,
                publicKey: pubHex,
                keyUri: `data:key/ed25519;base64,${Buffer.from(pubHex, 'hex').toString('base64')}`,
                payloadHash,
                timestamp: new Date().toISOString(),
            }
        };
    } catch (e) {
        return { status: 'error', code: 'SIGN_FAILED', message: e.message, _http: 500 };
    }
}

// ── POST /authority/ceremony ──────────────────────────────────────────────

function handleCeremony(body) {
    const count = (body && typeof body.count === 'number') ? body.count : 3;
    if (!Number.isInteger(count) || count < 1 || count > 10) {
        return { status: 'error', code: 'INVALID_COUNT', message: 'count must be 1-10', _http: 400 };
    }

    const outputDir = DEFAULT_KEYS_DIR;

    // Refuse if keys already exist (ceremony is a one-time event; use rotation for updates)
    if (fs.existsSync(path.join(outputDir, 'ceremony.json'))) {
        return {
            status: 'error',
            code: 'CEREMONY_EXISTS',
            message: 'authority keys already exist. Use key rotation to replace them.',
            _http: 409
        };
    }

    try {
        const output = execFileSync(process.execPath, [
            path.join(KEYGEN_DIR, 'attested-keygen.js'),
            '--count', String(count),
            '--output', outputDir
        ], {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 60000,
        });

        const ceremony = JSON.parse(fs.readFileSync(
            path.join(outputDir, 'ceremony.json'), 'utf8'
        ));

        return { status: 'ok', data: ceremony };
    } catch (e) {
        return { status: 'error', code: 'CEREMONY_FAILED', message: e.message, _http: 500 };
    }
}

// ── GET /authority/keys ───────────────────────────────────────────────────

function handleListKeys() {
    const keysDir = DEFAULT_KEYS_DIR;
    const keys = [];

    try {
        const files = fs.readdirSync(keysDir).filter(f => f.endsWith('.pub.hex')).sort();
        for (const f of files) {
            const hex = fs.readFileSync(path.join(keysDir, f), 'utf8').trim();
            const index = parseInt(f.match(/authority-(\d+)/)?.[1] || '0', 10);
            keys.push({
                index,
                file: f,
                publicKey: hex,
                keyUri: `data:key/ed25519;base64,${Buffer.from(hex, 'hex').toString('base64')}`,
            });
        }
    } catch (e) {
        if (e.code === 'ENOENT') {
            return { status: 'ok', data: { keys: [], message: 'no authority keys generated yet' } };
        }
        return { status: 'error', code: 'READ_FAILED', message: e.message, _http: 500 };
    }

    return { status: 'ok', data: { keys } };
}

// ── GET /authority/ceremony ───────────────────────────────────────────────

function handleGetCeremony() {
    const ceremonyPath = path.join(DEFAULT_KEYS_DIR, 'ceremony.json');
    if (!fs.existsSync(ceremonyPath)) {
        return { status: 'error', code: 'NO_CEREMONY', message: 'no ceremony record found', _http: 404 };
    }

    try {
        const ceremony = JSON.parse(fs.readFileSync(ceremonyPath, 'utf8'));
        return { status: 'ok', data: ceremony };
    } catch (e) {
        return { status: 'error', code: 'READ_FAILED', message: e.message, _http: 500 };
    }
}

// ── POST /authority/rotate ────────────────────────────────────────────────

async function handleRotate(body) {
    if (!body || typeof body !== 'object') {
        return { status: 'error', code: 'INVALID_BODY', message: 'body must be a JSON object', _http: 400 };
    }

    const reason = typeof body.reason === 'string' ? body.reason : 'api_request';
    const graceDays = typeof body.graceDays === 'number' ? body.graceDays : 30;
    const algorithm = typeof body.algorithm === 'string' ? body.algorithm : 'ed25519';

    if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 365) {
        return { status: 'error', code: 'INVALID_GRACE', message: 'graceDays must be 0-365', _http: 400 };
    }

    const allowedAlgorithms = ['ed25519', 'ml-dsa-65', 'slh-dsa-shake-256f'];
    if (!allowedAlgorithms.includes(algorithm)) {
        return { status: 'error', code: 'INVALID_ALGORITHM', message: `algorithm must be one of: ${allowedAlgorithms.join(', ')}`, _http: 400 };
    }

    // Rate limit rotations more strictly: max 1 per hour
    const rl = rateLimitCheck();
    if (!rl.ok) {
        return { status: 'error', code: 'RATE_LIMITED', message: rl.message, _http: 429 };
    }

    // Check ceremony exists
    const keysDir = DEFAULT_KEYS_DIR;
    if (!fs.existsSync(path.join(keysDir, 'ceremony.json'))) {
        return {
            status: 'error',
            code: 'NO_CEREMONY',
            message: 'no authority keys to rotate — run ceremony first',
            _http: 404
        };
    }

    try {
        const rotateArgs = [
            path.join(KEYGEN_DIR, 'authority-rotate.js'),
            '--keys-dir', keysDir,
            '--reason', reason,
            '--grace-days', String(graceDays),
            '--algorithm', algorithm,
        ];

        const output = execFileSync(process.execPath, rotateArgs, {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 60000,
        });

        // Read the updated ceremony and find the rotation record
        const ceremony = JSON.parse(fs.readFileSync(path.join(keysDir, 'ceremony.json'), 'utf8'));

        // Find the most recent rotation record
        const rotationFiles = fs.readdirSync(keysDir)
            .filter(f => f.startsWith('rotation-') && f.endsWith('.json'))
            .sort()
            .reverse();

        let rotationRecord = null;
        if (rotationFiles.length > 0) {
            rotationRecord = JSON.parse(fs.readFileSync(path.join(keysDir, rotationFiles[0]), 'utf8'));
        }

        return {
            status: 'ok',
            data: {
                ceremony,
                rotation: rotationRecord,
                message: `keys rotated successfully — old keys valid for ${graceDays} more days`,
            }
        };
    } catch (e) {
        const stderr = e.stderr ? e.stderr.toString() : '';
        return { status: 'error', code: 'ROTATE_FAILED', message: stderr || e.message, _http: 500 };
    }
}

// ── GET /authority/rotations ─────────────────────────────────────────────

function handleListRotations() {
    const keysDir = DEFAULT_KEYS_DIR;
    const rotations = [];

    try {
        const files = fs.readdirSync(keysDir)
            .filter(f => f.startsWith('rotation-') && f.endsWith('.json'))
            .sort()
            .reverse();

        for (const f of files) {
            try {
                const record = JSON.parse(fs.readFileSync(path.join(keysDir, f), 'utf8'));
                rotations.push({
                    file: f,
                    timestamp: record.timestamp,
                    reason: record.reason,
                    oldKeysHash: record.oldKeysHash,
                    newKeysHash: record.newKeysHash,
                    graceDays: record.graceDays,
                    algorithm: record.algorithm,
                });
            } catch (_e) {
                // skip malformed rotation records
            }
        }
    } catch (e) {
        if (e.code === 'ENOENT') {
            return { status: 'ok', data: { rotations: [], message: 'no rotation history' } };
        }
        return { status: 'error', code: 'READ_FAILED', message: e.message, _http: 500 };
    }

    return { status: 'ok', data: { rotations } };
}

module.exports = { handle };
