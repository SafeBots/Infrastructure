#!/usr/bin/env node
/**
 * sign-manifest-entries.js — produce registry:publish OCP claims from an
 * image-manifest.json, signed with the build pipeline's Ed25519 key.
 *
 * Reads the manifest, converts each binary into a PackageEntry, wraps it
 * in an OCP claim, signs with Ed25519, and writes the signed claims to a
 * JSON file. The Safecloud team's seed-registry.js (or the registry's
 * POST /Safecloud/registry/publish endpoint) consumes these claims.
 *
 * Usage:
 *   node sign-manifest-entries.js \
 *     --manifest /opt/safebox/manifests/image-manifest.json \
 *     --key /etc/safebox/keys/pipeline-private.hex \
 *     --output signed-claims.json
 *
 * The output file contains an array of OCP claims, each signed with the
 * build pipeline's private key. Each claim has:
 *   { ocp: 1, iss: "data:key/ed25519;hex,<pubkey>", act: "registry:publish",
 *     stm: <PackageEntry>, sig: "<ed25519 signature>" }
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');

function usage() {
    console.error('Usage: sign-manifest-entries.js --manifest FILE --key FILE [--output FILE]');
    process.exit(2);
}

function parseArgs(argv) {
    const args = { manifest: null, key: null, output: null };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--manifest' && i + 1 < argv.length) args.manifest = argv[++i];
        else if (argv[i] === '--key' && i + 1 < argv.length) args.key = argv[++i];
        else if (argv[i] === '--output' && i + 1 < argv.length) args.output = argv[++i];
        else { console.error(`Unknown arg: ${argv[i]}`); usage(); }
    }
    if (!args.manifest || !args.key) usage();
    return args;
}

// Canonical JSON: sort keys at every depth, then stringify
function canonicalJson(obj) {
    return JSON.stringify(obj, function (key, value) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            const sorted = {};
            for (const k of Object.keys(value).sort()) sorted[k] = value[k];
            return sorted;
        }
        return value;
    });
}

function signClaim(claim, privKeyBuf) {
    // Build the signing payload: canonical JSON of claim without sig
    const toSign = Object.assign({}, claim);
    delete toSign.sig;
    const payload = canonicalJson(toSign);

    // Import the raw 32-byte Ed25519 private key
    const privKey = crypto.createPrivateKey({
        key: Buffer.concat([
            // PKCS8 DER prefix for Ed25519 (16 bytes) + 32-byte raw key
            Buffer.from('302e020100300506032b657004220420', 'hex'),
            privKeyBuf
        ]),
        format: 'der',
        type: 'pkcs8'
    });

    const sig = crypto.sign(null, Buffer.from(payload), privKey);
    return sig.toString('hex');
}

function derivePublicKey(privKeyBuf) {
    const privKey = crypto.createPrivateKey({
        key: Buffer.concat([
            Buffer.from('302e020100300506032b657004220420', 'hex'),
            privKeyBuf
        ]),
        format: 'der',
        type: 'pkcs8'
    });
    const pubDer = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'der' });
    return pubDer.subarray(12, 44).toString('hex');
}

function aptEntryToClaim(pkg, pubHex) {
    const entry = {
        registry_version: '1.0.0',
        package: {
            name: pkg.package,
            version: pkg.version,
            source: {
                type: 'apt',
                verification: pkg.verification || 'debsums + Ubuntu archive Release.gpg'
            }
        },
        artifacts: []
    };
    if (pkg.sha256 && pkg.binary) {
        entry.artifacts.push({
            target: pkg.arch ? `linux-${pkg.arch}-deb` : 'linux-amd64-deb',
            filename: pkg.package,
            sha256: pkg.sha256
        });
        entry.principal_binaries = [{ path: pkg.binary, sha256: pkg.sha256 }];
    }
    return {
        ocp: 1,
        iss: `data:key/ed25519;hex,${pubHex}`,
        act: 'registry:publish',
        stm: entry
    };
}

function qbixEntryToClaim(bin, pubHex) {
    const entry = {
        registry_version: '1.0.0',
        package: {
            name: bin.path.split('/').pop(),
            version: bin.git_commit || 'unknown',
            source: {
                type: 'git',
                repo: `https://github.com/${bin.repo}`,
                commit: bin.git_commit || null
            }
        },
        artifacts: [{
            target: 'linux-x86_64-static',
            filename: bin.path.split('/').pop(),
            sha256: bin.sha256,
            size: bin.size || 0
        }],
        principal_binaries: [{ path: bin.path, sha256: bin.sha256 }]
    };
    return {
        ocp: 1,
        iss: `data:key/ed25519;hex,${pubHex}`,
        act: 'registry:publish',
        stm: entry
    };
}

function dockerEntryToClaim(img, pubHex) {
    const entry = {
        registry_version: '1.0.0',
        package: {
            name: img.image.split(':')[0],
            version: img.image.split(':')[1] || 'latest',
            source: {
                type: 'docker',
                registry: 'docker.io',
                image: img.image,
                digest: img.digest
            }
        },
        artifacts: [{
            target: 'docker',
            filename: img.image,
            sha256: img.id || img.digest
        }]
    };
    return {
        ocp: 1,
        iss: `data:key/ed25519;hex,${pubHex}`,
        act: 'registry:publish',
        stm: entry
    };
}

function main() {
    const args = parseArgs(process.argv);

    // Read private key
    const keyHex = fs.readFileSync(args.key, 'utf8').trim();
    if (keyHex.length !== 64) {
        console.error(`Key file must contain 64 hex chars (32 bytes), got ${keyHex.length}`);
        process.exit(2);
    }
    const privKeyBuf = Buffer.from(keyHex, 'hex');
    const pubHex = derivePublicKey(privKeyBuf);

    // Read manifest
    const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));

    const claims = [];

    // apt packages
    for (const pkg of (manifest.apt_packages || [])) {
        if (!pkg.sha256) continue; // skip packages without a hashed binary
        const claim = aptEntryToClaim(pkg, pubHex);
        claim.sig = signClaim(claim, privKeyBuf);
        claims.push(claim);
    }

    // Qbix binaries
    for (const bin of (manifest.qbix_binaries || [])) {
        if (!bin.sha256 || bin.status === 'not_found') continue;
        const claim = qbixEntryToClaim(bin, pubHex);
        claim.sig = signClaim(claim, privKeyBuf);
        claims.push(claim);
    }

    // Docker images
    for (const img of (manifest.docker_images || [])) {
        const claim = dockerEntryToClaim(img, pubHex);
        claim.sig = signClaim(claim, privKeyBuf);
        claims.push(claim);
    }

    console.log(`Signed ${claims.length} registry:publish claims with key ${pubHex.slice(0, 16)}...`);

    if (args.output) {
        fs.writeFileSync(args.output, JSON.stringify(claims, null, 2) + '\n');
        console.log(`Written to ${args.output}`);
    } else {
        process.stdout.write(JSON.stringify(claims, null, 2) + '\n');
    }
}

main();
