#!/usr/bin/env node
/**
 * generate-keypair.js — generate an Ed25519 keypair for the Safecloud
 * Package Hash Registry.
 *
 * Two roles use keypairs:
 *   - Build pipeline: signs `registry:publish` OCP claims when publishing
 *     new package entries. Its public key goes in the registry's
 *     `publisherKeys` config.
 *   - Auditor workstations: sign `registry:sign` OCP claims when co-signing
 *     entries after review. Each auditor's public key goes in the registry's
 *     `auditorKeys` config.
 *
 * The key format matches Safecloud's OCP claims: 32-byte Ed25519 keys,
 * hex-encoded. Same format as Delegation.js uses.
 *
 * Usage:
 *   node generate-keypair.js --role pipeline --output /etc/safebox/keys/
 *   node generate-keypair.js --role auditor --name alice --output ./keys/
 *
 * Output:
 *   <output>/<role>-private.hex   — 64 hex chars (32 bytes), chmod 0400
 *   <output>/<role>-public.hex    — 64 hex chars (32 bytes), safe to share
 *
 * The private key file must be kept secret. The public key is added to the
 * registry's config (publisherKeys or auditorKeys).
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function usage() {
    console.error('Usage: generate-keypair.js --role <pipeline|auditor> [--name NAME] [--output DIR]');
    console.error('');
    console.error('  --role pipeline    Build pipeline signing key (registry:publish)');
    console.error('  --role auditor     Auditor co-signing key (registry:sign)');
    console.error('  --name NAME        Label for the key (default: role name)');
    console.error('  --output DIR       Output directory (default: current dir)');
    process.exit(2);
}

function parseArgs(argv) {
    const args = { role: null, name: null, output: '.' };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--role' && i + 1 < argv.length) {
            args.role = argv[++i];
        } else if (argv[i] === '--name' && i + 1 < argv.length) {
            args.name = argv[++i];
        } else if (argv[i] === '--output' && i + 1 < argv.length) {
            args.output = argv[++i];
        } else {
            console.error(`Unknown arg: ${argv[i]}`);
            usage();
        }
    }
    if (!args.role || !['pipeline', 'auditor'].includes(args.role)) usage();
    if (!args.name) args.name = args.role;
    return args;
}

function main() {
    const args = parseArgs(process.argv);

    // Generate Ed25519 keypair
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

    // Export as raw 32-byte buffers, hex-encoded
    // Node's Ed25519 keys are in PKCS8/SPKI format; extract the raw bytes
    const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });
    const pubDer = publicKey.export({ type: 'spki', format: 'der' });

    // Ed25519 PKCS8 DER: the raw 32-byte private key starts at byte 16
    // Ed25519 SPKI DER: the raw 32-byte public key starts at byte 12
    const privRaw = privDer.subarray(16, 48);
    const pubRaw = pubDer.subarray(12, 44);

    const privHex = privRaw.toString('hex');
    const pubHex = pubRaw.toString('hex');

    // Write files
    if (!fs.existsSync(args.output)) {
        fs.mkdirSync(args.output, { recursive: true });
    }

    const prefix = args.name;
    const privPath = path.join(args.output, `${prefix}-private.hex`);
    const pubPath = path.join(args.output, `${prefix}-public.hex`);

    fs.writeFileSync(privPath, privHex + '\n', { mode: 0o400 });
    fs.writeFileSync(pubPath, pubHex + '\n', { mode: 0o644 });

    console.log(`Ed25519 keypair generated for ${args.role}: ${args.name}`);
    console.log('');
    console.log(`  Private key: ${privPath}  (keep secret, chmod 0400)`);
    console.log(`  Public key:  ${pubPath}   (safe to share)`);
    console.log('');
    console.log(`  Public key (hex): ${pubHex}`);
    console.log('');

    if (args.role === 'pipeline') {
        console.log('Add this public key to the registry config:');
        console.log(`  Safecloud.registry.publisherKeys: ["${pubHex}"]`);
        console.log('');
        console.log('The build pipeline uses the private key to sign registry:publish OCP claims.');
        console.log('Store it at /etc/safebox/keys/pipeline-private.hex on the build machine.');
    } else {
        console.log('Add this public key to the registry config:');
        console.log(`  Safecloud.registry.auditorKeys: [..., "${pubHex}"]`);
        console.log('');
        console.log(`Auditor "${args.name}" uses the private key to co-sign entries after review.`);
        console.log('Store it securely on the auditor\'s workstation.');
    }
}

main();
