#!/usr/bin/env node
// attestation/keygen/authority-rotate.js
//
// Key rotation with fresh TEE attestation. Each rotation is a mini-ceremony:
// the new keys are generated inside the TEE and attested independently,
// so verifiers trust them directly from the attestation document — no need
// to walk a chain of old-key signatures back to the original ceremony.
//
// The old key's signature on the rotation record is kept as an audit link
// (proving the same environment authorized the transition), but the trust
// anchor for the new keys is the fresh attestation, not the chain.
//
// Usage:
//   node authority-rotate.js [--keys-dir DIR] [--reason TEXT]
//                            [--grace-days N] [--algorithm ed25519|ml-dsa-65|slh-dsa-shake-256f]
//
// Options:
//   --keys-dir     Directory containing current sealed keys (default: /var/lib/safenet/authority-keys/)
//   --reason       Reason for rotation (default: 'scheduled')
//   --grace-days   Days old keys remain valid after rotation (default: 30)
//   --algorithm    Signature algorithm for the rotation OCP claim (default: ed25519)
//
// Output:
//   - New keypairs generated and sealed (authority-N.pub.hex, authority-N.sealed)
//   - Fresh Nitro attestation binding the new public keys
//   - Old keys archived to <keys-dir>/archive/<timestamp>/
//   - rotation-<timestamp>.json — rotation record with attestation + old-key audit signature
//   - ceremony.json updated with new keys, fresh PCRs, fresh image hash

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── CLI args ──────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let keysDir = '/var/lib/safenet/authority-keys/';
let reason = 'scheduled';
let graceDays = 30;
let algorithm = 'ed25519';

for (let i = 0; i < args.length; i++) {
    if (args[i] === '--keys-dir' && args[i + 1]) {
        keysDir = args[i + 1];
        i++;
    } else if (args[i] === '--reason' && args[i + 1]) {
        reason = args[i + 1];
        i++;
    } else if (args[i] === '--grace-days' && args[i + 1]) {
        graceDays = parseInt(args[i + 1], 10);
        if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 365) {
            console.error('--grace-days must be an integer between 0 and 365');
            process.exit(1);
        }
        i++;
    } else if (args[i] === '--algorithm' && args[i + 1]) {
        algorithm = args[i + 1];
        const allowed = ['ed25519', 'ml-dsa-65', 'slh-dsa-shake-256f'];
        if (!allowed.includes(algorithm)) {
            console.error(`--algorithm must be one of: ${allowed.join(', ')}`);
            process.exit(1);
        }
        i++;
    } else {
        console.error('Usage: authority-rotate.js [--keys-dir DIR] [--reason TEXT] [--grace-days N] [--algorithm ALG]');
        process.exit(1);
    }
}

// ── Validate current ceremony exists ─────────────────────────────────────

const ceremonyPath = path.join(keysDir, 'ceremony.json');
if (!fs.existsSync(ceremonyPath)) {
    console.error('No ceremony.json found — run attested-keygen.js first');
    process.exit(1);
}

const oldCeremony = JSON.parse(fs.readFileSync(ceremonyPath, 'utf8'));
const oldKeys = oldCeremony.publicKeys;
const keyCount = oldCeremony.keyCount;

console.log(`Rotating ${keyCount} authority keys (algorithm: ${algorithm})`);
console.log(`Reason: ${reason}`);
console.log(`Grace period: ${graceDays} days`);

// ── Generate new keypairs ────────────────────────────────────────────────

console.log('\nGenerating new keypairs...');

const newKeypairs = [];
const newPublicKeysHex = [];

for (let i = 0; i < keyCount; i++) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    const privRaw = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
    const pubHex = pubRaw.toString('hex');
    newPublicKeysHex.push(pubHex);
    newKeypairs.push({ index: i + 1, pubHex, pubRaw, privRaw });
}

const newPublicKeysHash = crypto.createHash('sha256')
    .update(newPublicKeysHex.join(''), 'utf8').digest('hex');

console.log(`New public keys hash: ${newPublicKeysHash}`);

// ── Archive old keys ─────────────────────────────────────────────────────

const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const archiveDir = path.join(keysDir, 'archive', timestamp);
fs.mkdirSync(archiveDir, { recursive: true });

console.log(`\nArchiving old keys to ${archiveDir}`);

for (let i = 1; i <= keyCount; i++) {
    const pubSrc = path.join(keysDir, `authority-${i}.pub.hex`);
    const sealedSrc = path.join(keysDir, `authority-${i}.sealed`);

    if (fs.existsSync(pubSrc)) {
        fs.copyFileSync(pubSrc, path.join(archiveDir, `authority-${i}.pub.hex`));
    }
    if (fs.existsSync(sealedSrc)) {
        fs.copyFileSync(sealedSrc, path.join(archiveDir, `authority-${i}.sealed`));
    }
}

// Archive old ceremony.json and attestation
fs.copyFileSync(ceremonyPath, path.join(archiveDir, 'ceremony.json'));
const oldAttestationPath = path.join(keysDir, 'attestation.cbor');
if (fs.existsSync(oldAttestationPath)) {
    fs.copyFileSync(oldAttestationPath, path.join(archiveDir, 'attestation.cbor'));
}

// ── Sign audit link with old key (secondary — the attestation is primary) ─

const now = Math.floor(Date.now() / 1000);

function keyUri(pubHex) {
    return `data:key/ed25519;base64,${Buffer.from(pubHex, 'hex').toString('base64')}`;
}

const rotationClaim = {
    ocp: 1,
    type: 'key_rotation',
    iss: keyUri(oldKeys[0]),
    sub: oldCeremony.orgId || 'safecloud:authority',
    stm: {
        action: 'rotate',
        oldKeys: oldKeys,
        oldKeysHash: oldCeremony.publicKeysHash,
        newKeys: newPublicKeysHex,
        newKeysHash: newPublicKeysHash,
        effectiveAt: now,
        retireOldAt: now + (graceDays * 86400),
        reason: reason,
        algorithm: algorithm,
        previousCeremony: oldCeremony.timestamp,
    },
    key: [],
    nbf: now,
    exp: now + (graceDays * 86400) + 86400,
};

console.log('Signing audit link with old authority-1...');

let auditSignature;
try {
    auditSignature = execFileSync(process.execPath, [
        path.join(__dirname, 'authority-sign.js'),
        '--key', '1',
        '--keys-dir', keysDir
    ], {
        input: JSON.stringify(rotationClaim),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30000,
    }).trim();
} catch (e) {
    console.error(`Failed to sign audit link: ${e.stderr || e.message}`);
    process.exit(1);
}

console.log(`  Audit signature: ${auditSignature.substring(0, 32)}...`);

// ── Write new public keys ────────────────────────────────────────────────

console.log('\nWriting new public keys...');

for (const kp of newKeypairs) {
    const pubPath = path.join(keysDir, `authority-${kp.index}.pub.hex`);
    fs.writeFileSync(pubPath, kp.pubHex + '\n', { mode: 0o644 });
    console.log(`  ${pubPath}: ${kp.pubHex}`);
}

// ── Seal new private keys ────────────────────────────────────────────────

console.log('Sealing new private keys...');

const sealScript = path.resolve(__dirname, '..', 'seal', 'seal-key-to-policy.sh');

for (const kp of newKeypairs) {
    const sealedPath = path.join(keysDir, `authority-${kp.index}.sealed`);
    const tmpPath = `/dev/shm/rotate-priv-${kp.index}-${process.pid}`;

    try {
        fs.writeFileSync(tmpPath, kp.privRaw, { mode: 0o600 });

        let sealedWithTpm = false;
        if (fs.existsSync(sealScript)) {
            try {
                execFileSync(sealScript, [tmpPath, sealedPath], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    timeout: 30000,
                });
                sealedWithTpm = true;
                console.log(`  Sealed authority-${kp.index} to TPM`);
            } catch (_e) {
                // fall through to dev fallback
            }
        }
        if (!sealedWithTpm) {
            console.warn(`  WARNING: No TPM — using dev fallback encryption for authority-${kp.index}`);
            const machineId = fs.existsSync('/etc/machine-id')
                ? fs.readFileSync('/etc/machine-id', 'utf8').trim()
                : 'dev-fallback-' + crypto.randomBytes(16).toString('hex');
            const derivedKey = crypto.createHash('sha256').update(machineId).digest();
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);
            const encrypted = Buffer.concat([cipher.update(kp.privRaw), cipher.final()]);
            const tag = cipher.getAuthTag();
            fs.writeFileSync(sealedPath, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
        }
    } finally {
        if (fs.existsSync(tmpPath)) {
            fs.writeFileSync(tmpPath, Buffer.alloc(kp.privRaw.length));
            fs.unlinkSync(tmpPath);
        }
    }

    // Wipe private key from memory
    kp.privRaw.fill(0);
    delete kp.privRaw;
}

// ── Fresh TEE attestation for new keys (the primary trust anchor) ────────
//
// This is the same attestation flow as the original ceremony. The new keys
// are bound to the measured environment via the attestation document's
// user_data field (= SHA-256 of concatenated public key hex). Any verifier
// who trusts the TEE can verify the new keys directly — no chain needed.

function requestAttestation(userData) {
    const attestationFilePath = path.join(keysDir, 'attestation.cbor');

    if (fs.existsSync('/dev/nsm')) {
        try {
            const userDataBuf = Buffer.from(userData, 'hex');
            const result = execFileSync('nsm-cli', ['attest', '--user-data', userDataBuf.toString('base64')], {
                encoding: null,
                timeout: 30000,
            });
            fs.writeFileSync(attestationFilePath, result, { mode: 0o644 });
            console.log(`  Fresh Nitro attestation: ${attestationFilePath}`);
            return attestationFilePath;
        } catch (e) {
            console.warn(`  WARNING: NSM attestation failed: ${e.message}`);
        }
    }

    // Dev placeholder
    console.warn('  WARNING: /dev/nsm not available. Generating PLACEHOLDER attestation.');
    const placeholder = {
        type: 'placeholder-attestation',
        warning: 'NOT a real Nitro attestation document. Dev/test only.',
        timestamp: new Date().toISOString(),
        userData: userData,
        isRotation: true,
        previousKeysHash: oldCeremony.publicKeysHash,
    };
    fs.writeFileSync(attestationFilePath, JSON.stringify(placeholder, null, 2), { mode: 0o644 });
    return attestationFilePath;
}

console.log('\nRequesting fresh attestation for new keys...');
requestAttestation(newPublicKeysHash);

// ── Read PCR values and image hash ───────────────────────────────────────

function readPcrs() {
    const pcrs = {};
    const pcrIndices = [0, 1, 2, 4, 7, 8, 9, 14, 15];
    for (const idx of pcrIndices) {
        const pcrPath = `/sys/class/tpm/tpm0/pcr-sha256/${idx}`;
        if (fs.existsSync(pcrPath)) {
            pcrs[`pcr${idx}`] = fs.readFileSync(pcrPath, 'utf8').trim();
        }
    }
    if (Object.keys(pcrs).length === 0) {
        try {
            const out = execFileSync('tpm2_pcrread', ['sha256'], { encoding: 'utf8', timeout: 10000 });
            const re = /^\s*(\d+)\s*:\s*0x([0-9a-fA-F]+)/gm;
            let m;
            while ((m = re.exec(out)) !== null) {
                const idx = parseInt(m[1], 10);
                if (pcrIndices.includes(idx)) pcrs[`pcr${idx}`] = m[2].toLowerCase();
            }
        } catch (_e) { /* no TPM */ }
    }
    return pcrs;
}

function readImageHash() {
    try {
        const cmdline = fs.readFileSync('/proc/cmdline', 'utf8');
        const match = cmdline.match(/root_hash=([0-9a-fA-F]{64})/);
        if (match) return match[1].toLowerCase();
    } catch (_e) { /* not available */ }
    try {
        const manifest = JSON.parse(fs.readFileSync('/opt/safebox/manifests/base.json', 'utf8'));
        if (manifest.imageHash) return manifest.imageHash;
    } catch (_e) { /* not available */ }
    return 'unknown';
}

// ── Update ceremony.json ─────────────────────────────────────────────────
//
// The rotated ceremony.json has the same structure as the original: fresh
// keys, fresh attestation, fresh PCRs. Each set of keys stands on its own
// attestation. The rotatedFrom field is an audit link, not a trust link.

const newCeremony = {
    timestamp: new Date().toISOString(),
    keyCount,
    algorithm: 'Ed25519',
    publicKeys: newPublicKeysHex,
    publicKeysHash: newPublicKeysHash,
    pcrValues: readPcrs(),
    imageHash: readImageHash(),
    attestationPath: 'attestation.cbor',
    rotatedFrom: {
        timestamp: oldCeremony.timestamp,
        publicKeysHash: oldCeremony.publicKeysHash,
        archivePath: `archive/${timestamp}/`,
    },
};

fs.writeFileSync(ceremonyPath, JSON.stringify(newCeremony, null, 2) + '\n', { mode: 0o644 });

// ── Write rotation record ────────────────────────────────────────────────

const rotationRecord = {
    timestamp: new Date().toISOString(),
    reason,
    graceDays,
    algorithm,
    oldKeys,
    oldKeysHash: oldCeremony.publicKeysHash,
    newKeys: newPublicKeysHex,
    newKeysHash: newPublicKeysHash,
    // The old-key signature is an audit link proving the previous key holder
    // authorized the rotation. The primary trust anchor is the fresh
    // attestation document (attestation.cbor), not this signature.
    auditClaim: rotationClaim,
    auditSignature,
    auditSignerKeyUri: keyUri(oldKeys[0]),
    archivePath: `archive/${timestamp}/`,
};

const rotationRecordPath = path.join(keysDir, `rotation-${timestamp}.json`);
fs.writeFileSync(rotationRecordPath, JSON.stringify(rotationRecord, null, 2) + '\n', { mode: 0o644 });

// Also keep rotation records in archive
fs.copyFileSync(rotationRecordPath, path.join(archiveDir, `rotation.json`));

// ── Summary ──────────────────────────────────────────────────────────────

console.log('\n=== Rotation Complete ===');
console.log(`Old keys hash: ${oldCeremony.publicKeysHash}`);
console.log(`New keys hash: ${newPublicKeysHash}`);
console.log(`Trust anchor: fresh TEE attestation (attestation.cbor)`);
console.log(`Audit link: old authority-1 signature on rotation claim`);
console.log(`Grace period: ${graceDays} days (old keys valid until ${new Date((now + graceDays * 86400) * 1000).toISOString()})`);
console.log(`Archive: ${archiveDir}`);
console.log(`Rotation record: ${rotationRecordPath}`);

for (let i = 0; i < keyCount; i++) {
    console.log(`  authority-${i + 1}: ${oldKeys[i].substring(0, 16)}... → ${newPublicKeysHex[i].substring(0, 16)}...`);
}

console.log('\nVerifiers trust the new keys from the attestation document directly.');
console.log('The old-key signature is an audit trail, not required for verification.');
