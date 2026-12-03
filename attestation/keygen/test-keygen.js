#!/usr/bin/env node
// attestation/keygen/test-keygen.js
//
// Tests for the attested keygen ceremony (runs without TPM or Nitro).

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const tmpDir = `/tmp/keygen-test-${process.pid}`;
let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`  PASS  ${name}`);
        passed++;
    } catch (e) {
        console.log(`  FAIL  ${name}: ${e.message}`);
        failed++;
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

// ── Setup ─────────────────────────────────────────────────────────────────

fs.mkdirSync(tmpDir, { recursive: true });
console.log(`Test directory: ${tmpDir}\n`);

// ── Test 1: Key generation ────────────────────────────────────────────────

console.log('=== Key Generation ===');

execFileSync(process.execPath, [
    path.join(__dirname, 'attested-keygen.js'),
    '--count', '3',
    '--output', tmpDir
], { stdio: 'pipe' });

test('generates 3 public key files', () => {
    for (let i = 1; i <= 3; i++) {
        assert(fs.existsSync(path.join(tmpDir, `authority-${i}.pub.hex`)),
            `authority-${i}.pub.hex missing`);
    }
});

test('generates 3 sealed key files', () => {
    for (let i = 1; i <= 3; i++) {
        assert(fs.existsSync(path.join(tmpDir, `authority-${i}.sealed`)),
            `authority-${i}.sealed missing`);
    }
});

test('generates ceremony.json', () => {
    assert(fs.existsSync(path.join(tmpDir, 'ceremony.json')));
});

test('generates attestation file', () => {
    assert(fs.existsSync(path.join(tmpDir, 'attestation.cbor')));
});

test('public keys are valid 64-char hex', () => {
    for (let i = 1; i <= 3; i++) {
        const hex = fs.readFileSync(path.join(tmpDir, `authority-${i}.pub.hex`), 'utf8').trim();
        assert(/^[0-9a-f]{64}$/.test(hex), `authority-${i} invalid hex: ${hex}`);
    }
});

test('public keys are valid Ed25519 keys', () => {
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    for (let i = 1; i <= 3; i++) {
        const hex = fs.readFileSync(path.join(tmpDir, `authority-${i}.pub.hex`), 'utf8').trim();
        const spki = Buffer.concat([spkiPrefix, Buffer.from(hex, 'hex')]);
        crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    }
});

test('ceremony.json publicKeysHash matches', () => {
    const ceremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    const concatenated = ceremony.publicKeys.join('');
    const computed = crypto.createHash('sha256').update(concatenated, 'utf8').digest('hex');
    assert(computed === ceremony.publicKeysHash,
        `hash mismatch: ${computed} !== ${ceremony.publicKeysHash}`);
});

test('ceremony.json publicKeys match files', () => {
    const ceremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    for (let i = 0; i < 3; i++) {
        const fileHex = fs.readFileSync(path.join(tmpDir, `authority-${i + 1}.pub.hex`), 'utf8').trim();
        assert(fileHex === ceremony.publicKeys[i],
            `key ${i + 1} mismatch: file=${fileHex}, ceremony=${ceremony.publicKeys[i]}`);
    }
});

// ── Test 2: Signing ───────────────────────────────────────────────────────

console.log('\n=== Signing ===');

const testClaim = {
    ocp: 1,
    iss: 'test',
    sub: 'test',
    stm: { action: 'test', value: 42 },
    key: [],
    nbf: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
};

test('signs a claim with authority-1', () => {
    const sig = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '1',
        '--keys-dir', tmpDir
    ], {
        input: JSON.stringify(testClaim),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();

    assert(sig.length > 0, 'empty signature');
    // Verify it's valid base64
    const sigBuf = Buffer.from(sig, 'base64');
    assert(sigBuf.length === 64, `Ed25519 sig should be 64 bytes, got ${sigBuf.length}`);
});

test('signature verifies against public key', () => {
    const sig = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '1',
        '--keys-dir', tmpDir
    ], {
        input: JSON.stringify(testClaim),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();

    const sigBuf = Buffer.from(sig, 'base64');
    const pubHex = fs.readFileSync(path.join(tmpDir, 'authority-1.pub.hex'), 'utf8').trim();
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = Buffer.concat([spkiPrefix, Buffer.from(pubHex, 'hex')]);
    const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

    // Canonicalize the claim (same as authority-sign.js)
    const { sig: _, ...rest } = testClaim;
    if (Array.isArray(rest.key)) rest.key = [...rest.key].sort();
    const canonical = canonicalize(rest);
    const canonicalBytes = Buffer.from(canonical, 'utf8');

    const ok = crypto.verify(null, canonicalBytes, publicKey, sigBuf);
    assert(ok, 'signature verification failed');
});

test('different keys produce different signatures', () => {
    const sig1 = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '1', '--keys-dir', tmpDir
    ], { input: JSON.stringify(testClaim), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

    const sig2 = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '2', '--keys-dir', tmpDir
    ], { input: JSON.stringify(testClaim), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

    assert(sig1 !== sig2, 'signatures from different keys should differ');
});

// ── Test 3: Verification ──────────────────────────────────────────────────

console.log('\n=== Verification ===');

test('verify-ceremony.js validates ceremony (only PCR/image fail in dev)', () => {
    let output;
    try {
        output = execFileSync(process.execPath, [
            path.join(__dirname, 'verify-ceremony.js'),
            path.join(tmpDir, 'ceremony.json')
        ], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
        output = (e.stdout || '') + (e.stderr || '');
        // In dev (no TPM, no dm-verity), pcrValues and imageHash fail.
        // All other checks must pass.
        const lines = output.split('\n');
        const failures = lines.filter(l => l.includes('[FAIL]'));
        const allowedFailures = failures.every(l =>
            l.includes('pcrValues') || l.includes('imageHash'));
        assert(allowedFailures,
            'unexpected failures: ' + failures.filter(l =>
                !l.includes('pcrValues') && !l.includes('imageHash')).join('; '));
    }
});

test('verify-ceremony.js rejects tampered hash', () => {
    const ceremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    ceremony.publicKeysHash = 'a'.repeat(64);
    const tamperedPath = path.join(tmpDir, 'tampered-ceremony.json');
    fs.writeFileSync(tamperedPath, JSON.stringify(ceremony));

    let exitCode = 0;
    try {
        execFileSync(process.execPath, [
            path.join(__dirname, 'verify-ceremony.js'), tamperedPath
        ], { stdio: 'pipe' });
    } catch (e) {
        exitCode = e.status;
    }
    assert(exitCode !== 0, 'should have rejected tampered hash');
});

test('verify-ceremony.js rejects tampered key', () => {
    const ceremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    ceremony.publicKeys[0] = 'b'.repeat(64);
    const tamperedPath = path.join(tmpDir, 'tampered-key-ceremony.json');
    fs.writeFileSync(tamperedPath, JSON.stringify(ceremony));

    let exitCode = 0;
    try {
        execFileSync(process.execPath, [
            path.join(__dirname, 'verify-ceremony.js'), tamperedPath
        ], { stdio: 'pipe' });
    } catch (e) {
        exitCode = e.status;
    }
    assert(exitCode !== 0, 'should have rejected tampered key');
});

// ── Test 4: Rotation claim ────────────────────────────────────────────────

console.log('\n=== Rotation Claim ===');

test('rotation claim signs and verifies', () => {
    const ceremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));

    const rotationClaim = {
        ocp: 1,
        type: 'SafecloudKeyRotation',
        iss: ceremony.publicKeys[0],
        sub: 'safecloud:authority',
        stm: {
            action: 'rotate',
            oldKeys: ceremony.publicKeys,
            newKeys: ['c'.repeat(64), 'd'.repeat(64), 'e'.repeat(64)],
            effectiveAt: Math.floor(Date.now() / 1000),
            retireOldAt: Math.floor(Date.now() / 1000) + 86400 * 30,
            reason: 'test rotation',
        },
        key: [],
        nbf: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
    };

    const sig = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '1', '--keys-dir', tmpDir
    ], { input: JSON.stringify(rotationClaim), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

    const sigBuf = Buffer.from(sig, 'base64');
    assert(sigBuf.length === 64, 'rotation signature should be 64 bytes');

    // Verify
    const pubHex = ceremony.publicKeys[0];
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = Buffer.concat([spkiPrefix, Buffer.from(pubHex, 'hex')]);
    const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

    const { sig: _, ...rest } = rotationClaim;
    if (Array.isArray(rest.key)) rest.key = [...rest.key].sort();
    const canonical = canonicalize(rest);
    const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKey, sigBuf);
    assert(ok, 'rotation claim signature verification failed');
});

// ── Test 5: End-to-end key rotation ──────────────────────────────────────

console.log('\n=== End-to-End Key Rotation ===');

// Save old keys for comparison
const preRotationCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
const oldPublicKeys = preRotationCeremony.publicKeys.slice();
const oldPublicKeysHash = preRotationCeremony.publicKeysHash;

test('authority-rotate.js runs successfully', () => {
    execFileSync(process.execPath, [
        path.join(__dirname, 'authority-rotate.js'),
        '--keys-dir', tmpDir,
        '--reason', 'test_rotation',
        '--grace-days', '7',
    ], { stdio: 'pipe' });
});

test('new ceremony.json has different keys', () => {
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    assert(newCeremony.publicKeysHash !== oldPublicKeysHash,
        'publicKeysHash should change after rotation');
    for (let i = 0; i < 3; i++) {
        assert(newCeremony.publicKeys[i] !== oldPublicKeys[i],
            `key ${i} should be different after rotation`);
    }
});

test('new ceremony.json records rotatedFrom', () => {
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    assert(newCeremony.rotatedFrom, 'rotatedFrom field missing');
    assert(newCeremony.rotatedFrom.publicKeysHash === oldPublicKeysHash,
        'rotatedFrom.publicKeysHash should match old hash');
    assert(newCeremony.rotatedFrom.archivePath, 'rotatedFrom.archivePath missing');
});

test('old keys archived in archive/ directory', () => {
    const archiveDirs = fs.readdirSync(path.join(tmpDir, 'archive'));
    assert(archiveDirs.length >= 1, 'no archive directory created');

    const archiveDir = path.join(tmpDir, 'archive', archiveDirs[0]);
    for (let i = 1; i <= 3; i++) {
        assert(fs.existsSync(path.join(archiveDir, `authority-${i}.pub.hex`)),
            `archived authority-${i}.pub.hex missing`);
        assert(fs.existsSync(path.join(archiveDir, `authority-${i}.sealed`)),
            `archived authority-${i}.sealed missing`);
    }
    assert(fs.existsSync(path.join(archiveDir, 'ceremony.json')),
        'archived ceremony.json missing');
});

test('archived keys match pre-rotation keys', () => {
    const archiveDirs = fs.readdirSync(path.join(tmpDir, 'archive'));
    const archiveDir = path.join(tmpDir, 'archive', archiveDirs[0]);
    const archivedCeremony = JSON.parse(fs.readFileSync(path.join(archiveDir, 'ceremony.json'), 'utf8'));
    assert(archivedCeremony.publicKeysHash === oldPublicKeysHash,
        'archived ceremony hash should match pre-rotation');
});

test('rotation record exists and is well-formed', () => {
    const rotationFiles = fs.readdirSync(tmpDir)
        .filter(f => f.startsWith('rotation-') && f.endsWith('.json'));
    assert(rotationFiles.length >= 1, 'no rotation record file');

    const record = JSON.parse(fs.readFileSync(path.join(tmpDir, rotationFiles[0]), 'utf8'));
    assert(record.reason === 'test_rotation', `reason should be test_rotation, got ${record.reason}`);
    assert(record.graceDays === 7, `graceDays should be 7, got ${record.graceDays}`);
    assert(record.oldKeysHash === oldPublicKeysHash, 'oldKeysHash mismatch');
    assert(record.auditClaim && record.auditClaim.ocp === 1, 'OCP audit claim missing');
    assert(record.auditClaim.type === 'key_rotation', 'audit claim type should be key_rotation');
    assert(record.auditSignature, 'audit signature missing');
});

test('audit signature verifies against OLD key', () => {
    const rotationFiles = fs.readdirSync(tmpDir)
        .filter(f => f.startsWith('rotation-') && f.endsWith('.json'));
    const record = JSON.parse(fs.readFileSync(path.join(tmpDir, rotationFiles[0]), 'utf8'));

    const sigBuf = Buffer.from(record.auditSignature, 'base64');
    assert(sigBuf.length === 64, `signature should be 64 bytes, got ${sigBuf.length}`);

    // Verify against the OLD public key (from archive)
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = Buffer.concat([spkiPrefix, Buffer.from(oldPublicKeys[0], 'hex')]);
    const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

    const { sig: _, ...rest } = record.auditClaim;
    if (Array.isArray(rest.key)) rest.key = [...rest.key].sort();
    const canonical = canonicalize(rest);
    const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKey, sigBuf);
    assert(ok, 'audit signature should verify against OLD public key');
});

test('rotation claim contains correct old and new key sets', () => {
    const rotationFiles = fs.readdirSync(tmpDir)
        .filter(f => f.startsWith('rotation-') && f.endsWith('.json'));
    const record = JSON.parse(fs.readFileSync(path.join(tmpDir, rotationFiles[0]), 'utf8'));

    // Old keys in audit claim should match pre-rotation keys
    for (let i = 0; i < 3; i++) {
        assert(record.auditClaim.stm.oldKeys[i] === oldPublicKeys[i],
            `claim oldKeys[${i}] mismatch`);
    }

    // New keys in audit claim should match current keys
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    for (let i = 0; i < 3; i++) {
        assert(record.auditClaim.stm.newKeys[i] === newCeremony.publicKeys[i],
            `claim newKeys[${i}] should match current ceremony`);
    }
});

test('post-rotation ceremony has fresh attestation (trust anchor)', () => {
    // The rotated ceremony.json should have the same structure as the original
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    assert(newCeremony.attestationPath === 'attestation.cbor', 'should have attestationPath');
    // Fresh attestation file should exist and reference new keys hash
    const attestation = JSON.parse(fs.readFileSync(path.join(tmpDir, 'attestation.cbor'), 'utf8'));
    assert(attestation.userData === newCeremony.publicKeysHash,
        'attestation userData should match new publicKeysHash');
});

test('new keys can sign claims', () => {
    const sig = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '1', '--keys-dir', tmpDir
    ], {
        input: JSON.stringify(testClaim),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();

    const sigBuf = Buffer.from(sig, 'base64');
    assert(sigBuf.length === 64, 'new key signature should be 64 bytes');

    // Verify against new public key
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = Buffer.concat([spkiPrefix, Buffer.from(newCeremony.publicKeys[0], 'hex')]);
    const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

    const { sig: _, ...rest } = testClaim;
    if (Array.isArray(rest.key)) rest.key = [...rest.key].sort();
    const canonical = canonicalize(rest);
    const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKey, sigBuf);
    assert(ok, 'signature with new key should verify');
});

test('old key signatures no longer verify against new keys', () => {
    // Sign with the archived old key would need the sealed file from archive;
    // instead, verify that the new ceremony public keys are truly different
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    for (let i = 0; i < 3; i++) {
        assert(newCeremony.publicKeys[i] !== oldPublicKeys[i],
            `new key ${i} must differ from old key`);
    }
});

test('post-rotation ceremony.json has same structure as original', () => {
    const newCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    // Rotation is a mini-ceremony — fresh attestation, same structure
    assert(newCeremony.publicKeysHash, 'publicKeysHash missing');
    assert(newCeremony.attestationPath === 'attestation.cbor', 'attestationPath missing');
    assert(typeof newCeremony.pcrValues === 'object', 'pcrValues missing');
    assert(typeof newCeremony.imageHash === 'string', 'imageHash missing');
    // But also has rotatedFrom as audit link
    assert(newCeremony.rotatedFrom, 'rotatedFrom field missing');
    assert(newCeremony.rotatedFrom.publicKeysHash === oldPublicKeysHash,
        'rotatedFrom.publicKeysHash should match old hash');
});

// ── Test 6: Double rotation (chain verification) ─────────────────────────

console.log('\n=== Double Rotation (Chain) ===');

const midCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
const midKeys = midCeremony.publicKeys.slice();

test('second rotation succeeds', () => {
    execFileSync(process.execPath, [
        path.join(__dirname, 'authority-rotate.js'),
        '--keys-dir', tmpDir,
        '--reason', 'second_rotation',
        '--grace-days', '14',
    ], { stdio: 'pipe' });
});

test('second rotation: audit signature signed by mid keys', () => {
    const rotationFiles = fs.readdirSync(tmpDir)
        .filter(f => f.startsWith('rotation-') && f.endsWith('.json'))
        .sort();
    assert(rotationFiles.length >= 2, `expected 2+ rotation files, got ${rotationFiles.length}`);

    const secondRecord = JSON.parse(fs.readFileSync(path.join(tmpDir, rotationFiles[rotationFiles.length - 1]), 'utf8'));
    const sigBuf = Buffer.from(secondRecord.auditSignature, 'base64');

    // Should verify against mid keys (the keys before second rotation)
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = Buffer.concat([spkiPrefix, Buffer.from(midKeys[0], 'hex')]);
    const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

    const { sig: _, ...rest } = secondRecord.auditClaim;
    if (Array.isArray(rest.key)) rest.key = [...rest.key].sort();
    const canonical = canonicalize(rest);
    const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKey, sigBuf);
    assert(ok, 'second rotation audit should be signed by mid keys');
});

test('each rotation stands on its own attestation + audit links match', () => {
    const rotationFiles = fs.readdirSync(tmpDir)
        .filter(f => f.startsWith('rotation-') && f.endsWith('.json'))
        .sort();

    // First rotation: references original keys
    const r1 = JSON.parse(fs.readFileSync(path.join(tmpDir, rotationFiles[0]), 'utf8'));
    assert(r1.oldKeysHash === oldPublicKeysHash, 'r1 should reference original keys');

    // Second rotation: references mid keys
    const r2 = JSON.parse(fs.readFileSync(path.join(tmpDir, rotationFiles[1]), 'utf8'));
    assert(r2.oldKeysHash === midCeremony.publicKeysHash, 'r2 should reference mid keys');

    // Current ceremony has its own attestation (not dependent on chain)
    const currentCeremony = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ceremony.json'), 'utf8'));
    assert(currentCeremony.attestationPath === 'attestation.cbor',
        'current ceremony should have its own attestation');
    assert(currentCeremony.rotatedFrom.publicKeysHash === midCeremony.publicKeysHash,
        'current ceremony should reference mid keys in audit link');

    // Audit chain is continuous: r1.newKeysHash == r2.oldKeysHash
    assert(r1.newKeysHash === r2.oldKeysHash,
        'audit chain should be continuous: r1.newKeysHash == r2.oldKeysHash');

    // But trust doesn't require the chain — each ceremony.json has
    // its own attestation binding new keys to the TEE environment
    assert(currentCeremony.publicKeysHash, 'current ceremony has its own hash');
});

// ── Cleanup ───────────────────────────────────────────────────────────────

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

// ── Helpers ───────────────────────────────────────────────────────────────

function canonicalize(value) {
    if (value === null) return 'null';
    if (value === true) return 'true';
    if (value === false) return 'false';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
    if (typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
    }
    throw new Error(`unsupported type: ${typeof value}`);
}
