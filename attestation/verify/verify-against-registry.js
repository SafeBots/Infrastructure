#!/usr/bin/env node
/**
 * verify-against-registry.js — verify a Safebox image manifest against the
 * Safecloud Package Hash Registry.
 *
 * Takes an image-manifest.json (produced by generate-manifest.sh at seal time)
 * and calls the registry's /Safecloud/registry/verify endpoint. Reports how
 * many binaries matched, how many are unknown, and flags any mismatches.
 *
 * The registry uses OCP claims with Ed25519 signatures. Each entry can be
 * co-signed by M-of-N auditors. The report includes signature status:
 *   - verified:  hash matched AND entry has >= signatureThreshold co-signs
 *   - signed:    hash matched but below the signature threshold
 *   - unknown:   hash not in the registry at all
 *   - mismatched: hash in registry under a different name/version (ALERT)
 *
 * Usage:
 *   node verify-against-registry.js /opt/safebox/manifests/image-manifest.json
 *   node verify-against-registry.js --registry https://registry.safebots.ai manifest.json
 *   node verify-against-registry.js --hash sha256:a1b2c3...   # single hash lookup
 *
 * Exit codes:
 *   0 — all binaries verified or signed (some may be unknown, but none mismatched)
 *   1 — at least one mismatch (a binary's hash doesn't match the registry)
 *   2 — usage error or network failure
 */
'use strict';

const fs = require('fs');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const DEFAULT_REGISTRY = process.env.SAFECLOUD_REGISTRY || 'https://registry.safebots.ai';

function usage() {
    console.error('Usage:');
    console.error('  verify-against-registry.js [--registry URL] <manifest.json>');
    console.error('  verify-against-registry.js [--registry URL] --hash <sha256>');
    process.exit(2);
}

function parseArgs(argv) {
    const args = { registry: DEFAULT_REGISTRY, manifest: null, hash: null };
    const positional = [];
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--registry' && i + 1 < argv.length) {
            args.registry = argv[++i];
        } else if (argv[i] === '--hash' && i + 1 < argv.length) {
            args.hash = argv[++i];
        } else if (argv[i].startsWith('--')) {
            console.error(`Unknown flag: ${argv[i]}`);
            usage();
        } else {
            positional.push(argv[i]);
        }
    }
    if (!args.hash && positional.length !== 1) usage();
    if (!args.hash) args.manifest = positional[0];
    return args;
}

function httpRequest(registryUrl, method, path, body) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(path, registryUrl);
        const lib = parsed.protocol === 'https:' ? https : http;
        const options = { method, headers: {} };
        let payload;
        if (body) {
            payload = JSON.stringify(body);
            options.headers['Content-Type'] = 'application/json';
            options.headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = lib.request(parsed, options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode >= 400) {
                    reject(new Error(`Registry returned ${res.statusCode}: ${data}`));
                    return;
                }
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(new Error(`Invalid JSON from registry: ${data.slice(0, 200)}`)); }
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

// ── Single hash lookup ──────────────────────────────────────────────────────

async function lookupHash(args) {
    const hash = args.hash.replace(/^sha256:/, '');
    console.log(`Looking up hash: ${hash}`);
    console.log(`Registry: ${args.registry}`);
    console.log('');

    let result;
    try {
        result = await httpRequest(args.registry, 'GET',
            `/Safecloud/registry/hash/${encodeURIComponent(hash)}`);
    } catch (e) {
        console.error(`Lookup failed: ${e.message}`);
        process.exit(2);
    }

    if (!result || !result.package) {
        console.log('UNKNOWN — this hash is not in the registry.');
        process.exit(0);
    }

    console.log(`Package:    ${result.package.name} ${result.package.version}`);
    console.log(`Source:     ${result.package.source.type} — ${result.package.source.repo || result.package.source.image || '(pre-built)'}`);
    if (result.package.source.commit) {
        console.log(`Commit:     ${result.package.source.commit}`);
    }
    console.log(`Signatures: ${result.signatureCount || 0} of ${result.threshold || '?'}`);
    console.log(`Verified:   ${result.verified ? 'YES' : 'NO (below threshold)'}`);
    if (result.signers && result.signers.length > 0) {
        console.log(`Signers:`);
        for (const s of result.signers) {
            console.log(`  ${s.slice(0, 16)}...`);
        }
    }
    if (result.rootCid) {
        console.log(`Registry root: ${result.rootCid}`);
    }
}

// ── Full manifest verification ──────────────────────────────────────────────

async function verifyManifest(args) {
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));
    } catch (e) {
        console.error(`Cannot read manifest: ${e.message}`);
        process.exit(2);
    }

    console.log(`Manifest:  ${args.manifest}`);
    console.log(`Registry:  ${args.registry}`);
    console.log(`Generated: ${manifest.generated_at || 'unknown'}`);
    console.log('');

    const aptCount = (manifest.apt_packages || []).length;
    const qbixCount = (manifest.qbix_binaries || []).length;
    const dockerCount = (manifest.docker_images || []).length;
    const configCount = (manifest.config_files || []).length;
    const serviceCount = (manifest.systemd_services || []).length;
    console.log(`Entries: ${aptCount} apt, ${qbixCount} Qbix, ${dockerCount} Docker, ${serviceCount} services, ${configCount} configs`);

    let report;
    try {
        report = await httpRequest(args.registry, 'POST',
            '/Safecloud/registry/verify', manifest);
    } catch (e) {
        console.error(`Registry verification failed: ${e.message}`);
        console.error('');
        console.error('The registry may not be deployed yet. Manual verification:');
        console.error('  apt packages:    debsums -c (on the audit AMI)');
        console.error('  Qbix binaries:   rebuild from the git commit in the manifest');
        console.error('  Docker images:   docker pull and compare digest');
        console.error('  Single hash:     node verify-against-registry.js --hash <sha256>');
        process.exit(2);
    }

    // Report
    console.log('');
    console.log('=== Verification Report ===');
    console.log(`Verified:   ${report.verified}  (hash matched, ${report.threshold || '?'}+ signatures)`);
    console.log(`Signed:     ${report.signed || 0}  (hash matched, below signature threshold)`);
    console.log(`Unknown:    ${report.unknown}  (hash not in registry)`);
    console.log(`Mismatched: ${report.mismatched}  (hash conflicts with a different entry)`);
    if (report.rootCid) {
        console.log(`Registry root CID: ${report.rootCid}`);
    }
    console.log('');

    // Mismatches — the only hard failure
    if (report.mismatched > 0) {
        console.error('ALERT: Hash mismatches detected!');
        console.error('A binary on this image has a different hash than the registry entry');
        console.error('for the same package name and version. This could mean the binary');
        console.error('was tampered with or built from different source.');
        console.error('');
        if (report.entries) {
            for (const entry of report.entries) {
                if (entry.status === 'mismatched') {
                    console.error(`  MISMATCH: ${entry.path || entry.package}`);
                    console.error(`    image hash:    ${entry.actual}`);
                    console.error(`    registry hash: ${entry.expected}`);
                    console.error('');
                }
            }
        }
        process.exit(1);
    }

    // Unknown — not a failure, but needs auditor attention
    if (report.unknown > 0) {
        console.log('Note: some binaries are not in the registry.');
        console.log('These require manual verification by an auditor.');
        if (report.entries) {
            for (const entry of report.entries) {
                if (entry.status === 'unknown') {
                    console.log(`  UNKNOWN: ${entry.path || entry.package} (${entry.sha256 || 'no hash'})`);
                }
            }
        }
        console.log('');
    }

    // Signed but below threshold — informational
    if (report.signed > 0) {
        console.log(`Note: ${report.signed} entries matched but have fewer than ${report.threshold || '?'} auditor signatures.`);
        console.log('These are probably fine but have not yet been fully co-signed.');
        console.log('');
    }

    console.log(report.mismatched === 0 ? 'PASS' : 'FAIL');
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
    const args = parseArgs(process.argv);
    if (args.hash) {
        await lookupHash(args);
    } else {
        await verifyManifest(args);
    }
}

main().catch(e => {
    console.error(`Fatal: ${e.message}`);
    process.exit(2);
});
