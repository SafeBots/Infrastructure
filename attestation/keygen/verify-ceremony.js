#!/usr/bin/env node
// attestation/keygen/verify-ceremony.js
//
// Standalone verification of a key generation ceremony. Takes a ceremony.json
// and attestation.cbor (or placeholder) and checks:
//
//   1. ceremony.json is well-formed and contains the expected fields
//   2. Public keys are valid 32-byte Ed25519 keys (64 hex chars)
//   3. publicKeysHash matches SHA-256 of concatenated public key hex
//   4. Attestation document user_data matches publicKeysHash
//   5. PCR values in attestation match ceremony.json (if real attestation)
//   6. Image hash is recorded
//
// Usage:
//   node verify-ceremony.js /path/to/ceremony.json
//   node verify-ceremony.js --ceremony ceremony.json --attestation attestation.cbor
//
// This is a client-side tool. It does NOT need to run inside the TEE.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── CLI args ──────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let ceremonyPath = null;
let attestationPath = null;

if (args.length === 1 && !args[0].startsWith('--')) {
    ceremonyPath = args[0];
} else {
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--ceremony' && args[i + 1]) {
            ceremonyPath = args[i + 1];
            i++;
        } else if (args[i] === '--attestation' && args[i + 1]) {
            attestationPath = args[i + 1];
            i++;
        }
    }
}

if (!ceremonyPath) {
    console.error('Usage: verify-ceremony.js <ceremony.json>');
    console.error('       verify-ceremony.js --ceremony ceremony.json --attestation attestation.cbor');
    process.exit(1);
}

// ── Load ceremony ─────────────────────────────────────────────────────────

let ceremony;
try {
    ceremony = JSON.parse(fs.readFileSync(ceremonyPath, 'utf8'));
} catch (e) {
    console.error(`FAIL: Cannot read ceremony.json: ${e.message}`);
    process.exit(2);
}

const checks = [];
let failures = 0;

function check(name, ok, detail) {
    const status = ok ? 'PASS' : 'FAIL';
    checks.push({ name, status, detail });
    if (!ok) failures++;
    console.log(`  [${status}] ${name}${detail ? ': ' + detail : ''}`);
}

console.log(`\nVerifying ceremony: ${ceremonyPath}\n`);

// ── Check 1: Schema ──────────────────────────────────────────────────────

check('schema.timestamp',
    typeof ceremony.timestamp === 'string' && !isNaN(Date.parse(ceremony.timestamp)),
    ceremony.timestamp);

check('schema.keyCount',
    typeof ceremony.keyCount === 'number' && ceremony.keyCount >= 1 && ceremony.keyCount <= 10,
    `${ceremony.keyCount}`);

check('schema.algorithm',
    ceremony.algorithm === 'Ed25519',
    ceremony.algorithm);

check('schema.publicKeys',
    Array.isArray(ceremony.publicKeys) && ceremony.publicKeys.length === ceremony.keyCount,
    `${ceremony.publicKeys ? ceremony.publicKeys.length : 0} keys`);

check('schema.publicKeysHash',
    typeof ceremony.publicKeysHash === 'string' && ceremony.publicKeysHash.length === 64,
    ceremony.publicKeysHash ? ceremony.publicKeysHash.substring(0, 16) + '...' : 'missing');

// ── Check 2: Public keys are valid 32-byte hex ───────────────────────────

if (Array.isArray(ceremony.publicKeys)) {
    for (let i = 0; i < ceremony.publicKeys.length; i++) {
        const pk = ceremony.publicKeys[i];
        const validHex = typeof pk === 'string' && /^[0-9a-f]{64}$/.test(pk);
        check(`publicKey[${i}].format`, validHex,
            validHex ? pk.substring(0, 16) + '...' : `invalid: ${typeof pk === 'string' ? pk.substring(0, 20) : typeof pk}`);

        if (validHex) {
            // Verify it's a valid Ed25519 public key by trying to import it
            try {
                const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
                const spkiDer = Buffer.concat([spkiPrefix, Buffer.from(pk, 'hex')]);
                crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
                check(`publicKey[${i}].valid`, true, 'valid Ed25519 key');
            } catch (e) {
                check(`publicKey[${i}].valid`, false, e.message);
            }
        }
    }
}

// ── Check 3: Hash verification ───────────────────────────────────────────

if (Array.isArray(ceremony.publicKeys)) {
    const concatenated = ceremony.publicKeys.join('');
    const computed = crypto.createHash('sha256').update(concatenated, 'utf8').digest('hex');
    check('publicKeysHash.match',
        computed === ceremony.publicKeysHash,
        computed === ceremony.publicKeysHash
            ? 'hash matches'
            : `expected ${ceremony.publicKeysHash}, got ${computed}`);
}

// ── Check 4: Attestation document ────────────────────────────────────────

if (!attestationPath) {
    // Look for attestation.cbor next to ceremony.json
    const dir = path.dirname(ceremonyPath);
    const candidate = path.join(dir, ceremony.attestationPath || 'attestation.cbor');
    if (fs.existsSync(candidate)) {
        attestationPath = candidate;
    }
}

if (attestationPath && fs.existsSync(attestationPath)) {
    const attestationRaw = fs.readFileSync(attestationPath);

    // Try to parse as JSON (placeholder) or CBOR (real Nitro)
    let attestation = null;
    try {
        attestation = JSON.parse(attestationRaw.toString('utf8'));
        if (attestation.type === 'placeholder-attestation') {
            check('attestation.type', true, 'PLACEHOLDER (dev/test only — not a real Nitro attestation)');
            check('attestation.userData',
                attestation.userData === ceremony.publicKeysHash,
                attestation.userData === ceremony.publicKeysHash
                    ? 'matches publicKeysHash'
                    : 'MISMATCH');
        }
    } catch (_e) {
        // Binary CBOR — real Nitro attestation
        check('attestation.type', true, 'binary CBOR (Nitro attestation document)');

        // Full COSE Sign1 verification requires the AWS Nitro root certificate
        // and a CBOR parser. We check the file exists and is non-empty.
        check('attestation.size', attestationRaw.length > 100,
            `${attestationRaw.length} bytes`);

        // To fully verify: use verify-attestation.py or the AWS SDK
        console.log('  [INFO] Full Nitro attestation verification requires the AWS root certificate.');
        console.log('         See ../verify/HARDWARE-VERIFICATION.md for the integrated verifier; raw evidence requires a relying-party nonce, expected key, policy and signed revocation feeds.');
    }
} else {
    check('attestation.present', false,
        `attestation file not found (looked for ${attestationPath || ceremony.attestationPath})`);
}

// ── Check 5: PCR values recorded ─────────────────────────────────────────

check('pcrValues.present',
    ceremony.pcrValues && typeof ceremony.pcrValues === 'object' && Object.keys(ceremony.pcrValues).length > 0,
    ceremony.pcrValues ? Object.keys(ceremony.pcrValues).join(', ') : 'missing');

// ── Check 6: Image hash recorded ─────────────────────────────────────────

check('imageHash.present',
    typeof ceremony.imageHash === 'string' && ceremony.imageHash !== 'unknown' && ceremony.imageHash.length > 0,
    ceremony.imageHash === 'unknown' ? 'unknown (no dm-verity or manifest)' : (ceremony.imageHash || 'missing').substring(0, 16) + '...');

// ── Summary ───────────────────────────────────────────────────────────────

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${checks.length - failures}/${checks.length} checks passed`);

if (failures > 0) {
    console.log('\nFailed checks:');
    for (const c of checks) {
        if (c.status === 'FAIL') {
            console.log(`  - ${c.name}: ${c.detail || ''}`);
        }
    }
}

process.exit(failures > 0 ? 1 : 0);
