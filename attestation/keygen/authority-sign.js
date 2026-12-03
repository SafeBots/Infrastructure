#!/usr/bin/env node
// attestation/keygen/authority-sign.js
//
// Single-shot signing with a TPM-sealed authority key. Reads a canonical
// JSON OCP claim from stdin, signs it with the specified authority key,
// writes the Ed25519 signature to stdout (base64), and exits.
//
// The private key exists in process memory only for the duration of the
// sign operation. The script does not hold keys between invocations and
// does not listen on a network port.
//
// Usage:
//   echo '{"ocp":1,...}' | node authority-sign.js --key 1 [--keys-dir DIR]
//
// Options:
//   --key N       Authority key index (1-based, matches authority-N.sealed)
//   --keys-dir    Directory containing sealed keys (default: /var/lib/safenet/authority-keys/)
//
// For production use, wrap in an HTTP endpoint behind the Panel's
// authenticated API: POST /authority/sign with the claim body.
// Rate-limit and log every signing request.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── CLI args ──────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let keyIndex = null;
let keysDir = '/var/lib/safenet/authority-keys/';

for (let i = 0; i < args.length; i++) {
    if (args[i] === '--key' && args[i + 1]) {
        keyIndex = parseInt(args[i + 1], 10);
        if (!Number.isInteger(keyIndex) || keyIndex < 1) {
            console.error('--key must be a positive integer');
            process.exit(1);
        }
        i++;
    } else if (args[i] === '--keys-dir' && args[i + 1]) {
        keysDir = args[i + 1];
        i++;
    } else {
        console.error('Usage: authority-sign.js --key N [--keys-dir DIR] < claim.json');
        process.exit(1);
    }
}

if (keyIndex === null) {
    console.error('Usage: authority-sign.js --key N [--keys-dir DIR] < claim.json');
    process.exit(1);
}

// ── Read claim from stdin ─────────────────────────────────────────────────

const chunks = [];
process.stdin.setEncoding('utf8');

process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
    const input = chunks.join('');
    if (!input.trim()) {
        console.error('No input on stdin. Pipe a JSON OCP claim.');
        process.exit(1);
    }

    let claim;
    try {
        claim = JSON.parse(input);
    } catch (e) {
        console.error(`Invalid JSON on stdin: ${e.message}`);
        process.exit(1);
    }

    sign(claim).then(() => process.exit(0)).catch((e) => {
        console.error(`Signing failed: ${e.message}`);
        process.exit(1);
    });
});

process.stdin.resume();

// ── Unseal and sign ───────────────────────────────────────────────────────

async function sign(claim) {
    const sealedPath = path.join(keysDir, `authority-${keyIndex}.sealed`);
    if (!fs.existsSync(sealedPath)) {
        throw new Error(`Sealed key not found: ${sealedPath}`);
    }

    // Unseal the private key
    let privRaw;
    const unsealScript = path.resolve(__dirname, '..', 'seal', 'unseal-key.sh');

    if (fs.existsSync(unsealScript)) {
        // Production: unseal from TPM
        const tmpPath = `/dev/shm/sign-priv-${keyIndex}-${process.pid}`;
        try {
            execFileSync(unsealScript, [sealedPath, tmpPath], {
                stdio: ['pipe', 'pipe', 'pipe'],
                timeout: 30000,
            });
            privRaw = fs.readFileSync(tmpPath);
        } finally {
            if (fs.existsSync(tmpPath)) {
                fs.writeFileSync(tmpPath, Buffer.alloc(32));
                fs.unlinkSync(tmpPath);
            }
        }
    } else {
        // Dev fallback: decrypt with machine-id-derived key
        const sealed = fs.readFileSync(sealedPath);
        const machineId = fs.existsSync('/etc/machine-id')
            ? fs.readFileSync('/etc/machine-id', 'utf8').trim()
            : 'dev-fallback';
        const derivedKey = crypto.createHash('sha256').update(machineId).digest();
        const iv = sealed.subarray(0, 12);
        const tag = sealed.subarray(12, 28);
        const encrypted = sealed.subarray(28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv);
        decipher.setAuthTag(tag);
        privRaw = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    }

    // Canonicalize the claim (strip sig, sort keys)
    const { sig, ...rest } = claim;
    if (Array.isArray(rest.key)) {
        rest.key = [...rest.key].sort();
    }
    const canonical = canonicalize(rest);
    const canonicalBytes = Buffer.from(canonical, 'utf8');

    // Build the Ed25519 private key object
    // Ed25519 PKCS8 DER prefix for a 32-byte seed
    const pkcs8Prefix = Buffer.from(
        '302e020100300506032b657004220420',
        'hex'
    );
    const pkcs8Der = Buffer.concat([pkcs8Prefix, privRaw]);
    const privateKey = crypto.createPrivateKey({
        key: pkcs8Der,
        format: 'der',
        type: 'pkcs8',
    });

    // Sign
    const signature = crypto.sign(null, canonicalBytes, privateKey);

    // Wipe the private key from memory
    privRaw.fill(0);
    pkcs8Der.fill(0);

    // Write signature to stdout (base64)
    process.stdout.write(signature.toString('base64') + '\n');

    // Log to stderr for audit
    const payloadHash = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
    console.error(JSON.stringify({
        event: 'authority-sign',
        keyIndex,
        payloadHash,
        timestamp: new Date().toISOString(),
    }));
}

// ── RFC 8785 canonicalization (same as ocpVerify.js) ──────────────────────

function canonicalize(value) {
    if (value === null) return 'null';
    if (value === true) return 'true';
    if (value === false) return 'false';
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error('canonicalize: non-finite numbers not representable');
        }
        return String(value);
    }
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) {
        return '[' + value.map(canonicalize).join(',') + ']';
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
    }
    throw new Error(`canonicalize: unsupported type: ${typeof value}`);
}
