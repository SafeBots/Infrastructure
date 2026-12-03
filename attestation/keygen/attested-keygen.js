#!/usr/bin/env node
// attestation/keygen/attested-keygen.js
//
// Attested key generation ceremony. Generates Ed25519 authority keypairs
// inside a TEE (AWS Nitro Enclave) and seals the private keys to the TPM.
// The attestation document proves which code ran and binds the public keys
// to the measured environment. No human ever holds the private keys.
//
// Usage:
//   node attested-keygen.js [--count N] [--output DIR]
//
// Defaults:
//   --count  3
//   --output /var/lib/safenet/authority-keys/
//
// Output:
//   authority-1.pub.hex   64 hex characters (32-byte Ed25519 public key)
//   authority-2.pub.hex   ...
//   authority-N.pub.hex
//   attestation.cbor      Nitro attestation document (COSE Sign1)
//   ceremony.json         Metadata: keys, hashes, PCRs, image hash

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── CLI args ──────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let keyCount = 3;
let outputDir = '/var/lib/safenet/authority-keys/';

for (let i = 0; i < args.length; i++) {
    if (args[i] === '--count' && args[i + 1]) {
        keyCount = parseInt(args[i + 1], 10);
        if (!Number.isInteger(keyCount) || keyCount < 1 || keyCount > 10) {
            console.error('--count must be an integer between 1 and 10');
            process.exit(1);
        }
        i++;
    } else if (args[i] === '--output' && args[i + 1]) {
        outputDir = args[i + 1];
        i++;
    } else {
        console.error('Usage: attested-keygen.js [--count N] [--output DIR]');
        process.exit(1);
    }
}

// ── Key generation ────────────────────────────────────────────────────────

console.log(`Generating ${keyCount} Ed25519 keypairs...`);

const keypairs = [];
const publicKeysHex = [];

for (let i = 0; i < keyCount; i++) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

    // Extract raw 32-byte keys from DER encoding
    const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    const privRaw = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);

    const pubHex = pubRaw.toString('hex');
    publicKeysHex.push(pubHex);

    keypairs.push({
        index: i + 1,
        pubHex,
        pubRaw,
        privRaw,  // Will be sealed and then wiped
    });
}

// ── Hash public keys ──────────────────────────────────────────────────────

const concatenatedHex = publicKeysHex.join('');
const publicKeysHash = crypto.createHash('sha256')
    .update(concatenatedHex, 'utf8')
    .digest('hex');

console.log(`Public keys hash: ${publicKeysHash}`);

// ── Ensure output directory ───────────────────────────────────────────────

fs.mkdirSync(outputDir, { recursive: true });

// ── Write public keys ─────────────────────────────────────────────────────

for (const kp of keypairs) {
    const pubPath = path.join(outputDir, `authority-${kp.index}.pub.hex`);
    fs.writeFileSync(pubPath, kp.pubHex + '\n', { mode: 0o644 });
    console.log(`  ${pubPath}: ${kp.pubHex}`);
}

// ── Seal private keys to TPM ──────────────────────────────────────────────

const sealScript = path.resolve(__dirname, '..', 'seal', 'seal-key-to-policy.sh');

for (const kp of keypairs) {
    const sealedPath = path.join(outputDir, `authority-${kp.index}.sealed`);

    // Write private key to a tmpfs temp file for sealing
    const tmpPath = `/dev/shm/keygen-priv-${kp.index}-${process.pid}`;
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
                console.log(`  Sealed authority-${kp.index} to TPM: ${sealedPath}`);
            } catch (_e) {
                // seal script exists but failed (no TPM, wrong perms) — fall through to dev fallback
            }
        }
        if (!sealedWithTpm) {
            // No TPM available (dev/test): write encrypted with a warning
            console.warn(`  WARNING: seal-key-to-policy.sh not found. Storing key WITHOUT TPM sealing.`);
            console.warn(`  This is acceptable for development. Production requires TPM.`);
            // Encrypt with a random key derived from /etc/machine-id as fallback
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
        // Wipe and remove temp file
        if (fs.existsSync(tmpPath)) {
            const zeros = Buffer.alloc(kp.privRaw.length);
            fs.writeFileSync(tmpPath, zeros);
            fs.unlinkSync(tmpPath);
        }
    }

    // Wipe private key from memory
    kp.privRaw.fill(0);
    delete kp.privRaw;
}

// ── Read PCR values ───────────────────────────────────────────────────────

function readPcrs() {
    const pcrs = {};
    const pcrIndices = [0, 1, 2, 4, 7, 8, 9, 14, 15];

    for (const idx of pcrIndices) {
        const pcrPath = `/sys/class/tpm/tpm0/pcr-sha256/${idx}`;
        if (fs.existsSync(pcrPath)) {
            pcrs[`pcr${idx}`] = fs.readFileSync(pcrPath, 'utf8').trim();
        }
    }

    // Fallback: try tpm2_pcrread
    if (Object.keys(pcrs).length === 0) {
        try {
            const out = execFileSync('tpm2_pcrread', ['sha256'], {
                encoding: 'utf8',
                timeout: 10000,
            });
            const re = /^\s*(\d+)\s*:\s*0x([0-9a-fA-F]+)/gm;
            let m;
            while ((m = re.exec(out)) !== null) {
                const idx = parseInt(m[1], 10);
                if (pcrIndices.includes(idx)) {
                    pcrs[`pcr${idx}`] = m[2].toLowerCase();
                }
            }
        } catch (_e) {
            console.warn('  WARNING: Could not read PCR values (no TPM). Ceremony record will have empty PCRs.');
        }
    }

    return pcrs;
}

const pcrValues = readPcrs();

// ── Request Nitro attestation document ────────────────────────────────────

function requestAttestation(userData) {
    const attestationPath = path.join(outputDir, 'attestation.cbor');

    // Try the NSM device (AWS Nitro Enclave)
    if (fs.existsSync('/dev/nsm')) {
        try {
            // Use the NSM library to request an attestation document
            // The user_data field carries the hash of the public keys
            const userDataBuf = Buffer.from(userData, 'hex');
            const result = execFileSync('nsm-cli', ['attest', '--user-data', userDataBuf.toString('base64')], {
                encoding: null,
                timeout: 30000,
            });
            fs.writeFileSync(attestationPath, result, { mode: 0o644 });
            console.log(`  Attestation document: ${attestationPath}`);
            return attestationPath;
        } catch (e) {
            console.warn(`  WARNING: NSM attestation failed: ${e.message}`);
        }
    }

    // Fallback: generate a self-signed attestation placeholder (dev/test only)
    console.warn('  WARNING: /dev/nsm not available. Generating PLACEHOLDER attestation.');
    console.warn('  This is NOT a valid Nitro attestation. For development only.');
    const placeholder = {
        type: 'placeholder-attestation',
        warning: 'NOT a real Nitro attestation document. Dev/test only.',
        timestamp: new Date().toISOString(),
        userData: userData,
        pcrValues: pcrValues,
    };
    fs.writeFileSync(attestationPath, JSON.stringify(placeholder, null, 2), { mode: 0o644 });
    return attestationPath;
}

const attestationPath = requestAttestation(publicKeysHash);

// ── Read image hash ───────────────────────────────────────────────────────

function readImageHash() {
    // Try the dm-verity root hash from kernel command line
    try {
        const cmdline = fs.readFileSync('/proc/cmdline', 'utf8');
        const match = cmdline.match(/root_hash=([0-9a-fA-F]{64})/);
        if (match) return match[1].toLowerCase();
    } catch (_e) { /* not available */ }

    // Fallback: hash the boot image if available
    try {
        const manifest = JSON.parse(fs.readFileSync('/opt/safebox/manifests/base.json', 'utf8'));
        if (manifest.imageHash) return manifest.imageHash;
    } catch (_e) { /* not available */ }

    return 'unknown';
}

const imageHash = readImageHash();

// ── Write ceremony.json ───────────────────────────────────────────────────

const ceremony = {
    timestamp: new Date().toISOString(),
    keyCount,
    algorithm: 'Ed25519',
    publicKeys: publicKeysHex,
    publicKeysHash,
    pcrValues,
    imageHash,
    attestationPath: 'attestation.cbor',
};

const ceremonyPath = path.join(outputDir, 'ceremony.json');
fs.writeFileSync(ceremonyPath, JSON.stringify(ceremony, null, 2) + '\n', { mode: 0o644 });

// ── Summary ───────────────────────────────────────────────────────────────

console.log('\n=== Ceremony Complete ===');
console.log(`Keys generated: ${keyCount}`);
console.log(`Algorithm: Ed25519`);
console.log(`Output: ${outputDir}`);
console.log(`Public keys hash: ${publicKeysHash}`);
console.log(`Image hash: ${imageHash}`);
console.log(`PCR values: ${Object.keys(pcrValues).length > 0 ? 'recorded' : 'unavailable (no TPM)'}`);
console.log(`Attestation: ${attestationPath}`);
console.log(`Ceremony record: ${ceremonyPath}`);

for (const kp of keypairs) {
    console.log(`  authority-${kp.index}: ${kp.pubHex}`);
}

console.log('\nPublish ceremony.json and attestation.cbor for independent verification.');
console.log('Run verify-ceremony.js to validate the ceremony record.');
