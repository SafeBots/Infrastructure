#!/usr/bin/env node
'use strict';

/**
 * WAICT end-to-end test — exercises both modes (automatic and governed)
 * of the manifest generator without needing a running Safebox or signer.
 *
 * Run: node tests/waict-e2e.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const assert = require('assert');

// Use a temp dir for all test state
const TMP = path.join(os.tmpdir(), 'waict-test-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });

// Set env vars before requiring opsManifest
process.env.SAFEBOX_MANIFESTS_DIR = path.join(TMP, 'manifests');
process.env.SAFEBOX_VHOSTS_DIR = path.join(TMP, 'vhosts');

// Create a fake Software Signer socket that signs everything
const SIGNER_SOCK = path.join(TMP, 'signer.sock');
process.env.SAFEBOX_SIGNER_SOCKET = SIGNER_SOCK;

const signerKey = crypto.generateKeyPairSync('ed25519');
let signerServer;

function startSignerMock() {
    return new Promise((resolve) => {
        signerServer = net.createServer((conn) => {
            let data = '';
            conn.on('data', (chunk) => {
                data += chunk.toString();
                // Check if we have a complete line (newline-terminated)
                if (data.includes('\n')) {
                    try {
                        const req = JSON.parse(data.trim());
                        if (req.action === 'sign-manifest') {
                            const sig = crypto.sign(null, Buffer.from(req.digest), signerKey.privateKey);
                            conn.end(JSON.stringify({
                                keyId: 'test-signer-001',
                                algorithm: 'ed25519',
                                signature: sig.toString('base64'),
                            }));
                        } else {
                            conn.end(JSON.stringify({ error: 'unknown action' }));
                        }
                    } catch (e) {
                        conn.end(JSON.stringify({ error: e.message }));
                    }
                }
            });
            conn.on('error', () => {}); // suppress ECONNRESET
        });
        signerServer.listen(SIGNER_SOCK, resolve);
    });
}

// Create test web assets
function createTestAssets(host) {
    const webRoot = path.join(TMP, 'tenants', host, 'web');
    fs.mkdirSync(webRoot, { recursive: true });
    fs.mkdirSync(path.join(webRoot, 'js'), { recursive: true });
    fs.mkdirSync(path.join(webRoot, 'css'), { recursive: true });

    fs.writeFileSync(path.join(webRoot, 'index.html'),
        '<!DOCTYPE html><html><head><title>Test</title></head><body>Hello</body></html>');
    fs.writeFileSync(path.join(webRoot, 'js', 'app.js'),
        'console.log("hello world");');
    fs.writeFileSync(path.join(webRoot, 'js', 'vendor.js'),
        'var React = {version: "18.3.1"};');
    fs.writeFileSync(path.join(webRoot, 'css', 'style.css'),
        'body { margin: 0; }');
    fs.writeFileSync(path.join(webRoot, 'worker.wasm'),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])); // minimal wasm magic

    // Should be excluded
    fs.writeFileSync(path.join(webRoot, 'photo.png'), 'not-a-real-png');
    fs.writeFileSync(path.join(webRoot, 'data.csv'), 'a,b,c');

    return webRoot;
}

let opsManifest;
let passed = 0;
let failed = 0;

function test(name, fn) {
    return fn().then(() => {
        passed++;
        console.log('  ✓ ' + name);
    }).catch((e) => {
        failed++;
        console.log('  ✗ ' + name);
        console.log('    ' + e.message);
        if (e.stack) console.log('    ' + e.stack.split('\n').slice(1, 3).join('\n    '));
    });
}

async function runTests() {
    console.log('WAICT End-to-End Tests');
    console.log('======================\n');

    await startSignerMock();
    opsManifest = require('../aws/scripts/components/system/opsManifest');

    const HOST = 'test.example.com';
    const webRoot = createTestAssets(HOST);

    // ── Test 1: Asset scanning ──────────────────────────────────────────

    console.log('Asset scanning:');

    await test('scans static assets and skips non-manifest files', async () => {
        const { hashes, errors } = opsManifest.scanAssets(webRoot);
        const paths = Object.keys(hashes);

        assert(paths.includes('/index.html'), 'should include index.html');
        assert(paths.includes('/js/app.js'), 'should include js/app.js');
        assert(paths.includes('/js/vendor.js'), 'should include js/vendor.js');
        assert(paths.includes('/css/style.css'), 'should include css/style.css');
        assert(paths.includes('/worker.wasm'), 'should include worker.wasm');
        assert(!paths.includes('/photo.png'), 'should exclude png');
        assert(!paths.includes('/data.csv'), 'should exclude csv');
        assert.strictEqual(paths.length, 5);
    });

    await test('hashes are sha256-prefixed base64', async () => {
        const { hashes } = opsManifest.scanAssets(webRoot);
        for (const [p, h] of Object.entries(hashes)) {
            assert(h.startsWith('sha256-'), p + ' hash should start with sha256-');
            const b64 = h.slice('sha256-'.length);
            assert(Buffer.from(b64, 'base64').length === 32, p + ' hash should be 32 bytes');
        }
    });

    // ── Test 2: Manifest building ───────────────────────────────────────

    console.log('\nManifest building:');

    await test('builds manifest with correct structure', async () => {
        const { hashes } = opsManifest.scanAssets(webRoot);
        const manifest = opsManifest.buildManifest(HOST, hashes);

        assert.strictEqual(manifest.version, 1);
        assert.strictEqual(manifest.host, HOST);
        assert(manifest.digest.startsWith('sha256:'));
        assert.strictEqual(manifest.assetCount, 5);
        assert.deepStrictEqual(manifest['integrity-policy']['enforced-types'],
            ['script', 'style', 'worker', 'wasm']);
        assert(Array.isArray(manifest.signatures));
        assert.strictEqual(manifest.signatures.length, 0);
    });

    await test('manifest digest is deterministic', async () => {
        const { hashes } = opsManifest.scanAssets(webRoot);
        const m1 = opsManifest.buildManifest(HOST, hashes);
        const m2 = opsManifest.buildManifest(HOST, hashes);
        assert.strictEqual(m1.digest, m2.digest);
    });

    // ── Test 3: Mode 1 — Automatic ──────────────────────────────────────

    console.log('\nMode 1 — Automatic:');

    await test('generates, signs, and publishes in one step', async () => {
        const result = await opsManifest.handle('POST', '/manifests/generate', {
            host: HOST,
            webRoot: webRoot,
        }, 'automatic');

        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.data.mode, 'automatic');
        assert.strictEqual(result.data.published, true);
        assert.strictEqual(result.data.assetCount, 5);
        assert(result.data.digest.startsWith('sha256:'));
    });

    await test('current manifest is available after automatic publish', async () => {
        const result = opsManifest.handle('GET', '/manifests/current/' + HOST, {});
        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.data.host, HOST);
        assert.strictEqual(result.data.assetCount, 5);
        assert(result.data.signatures.length >= 1);
        assert.strictEqual(result.data.signatures[0].signer, 'software-signer');
    });

    await test('transparency log records the publish', async () => {
        const result = opsManifest.handle('GET', '/manifests/log', { offset: 0, limit: 10 });
        assert.strictEqual(result.status, 'ok');
        assert(result.data.entries.length >= 1);
        const publishEntry = result.data.entries.find(e => e.action === 'manifest-published');
        assert(publishEntry, 'should have a manifest-published entry');
        assert.strictEqual(publishEntry.host, HOST);
        assert.strictEqual(publishEntry.mode, 'automatic');
    });

    await test('history records the publish', async () => {
        const result = opsManifest.handle('GET', '/manifests/history/' + HOST, {});
        assert.strictEqual(result.status, 'ok');
        assert(result.data.entries.length >= 1);
    });

    // ── Test 4: Mode 2 — Governed ───────────────────────────────────────

    console.log('\nMode 2 — Governed (M-of-N):');

    const GOV_HOST = 'governed.example.com';
    const govWebRoot = createTestAssets(GOV_HOST);

    await test('generates manifest and holds for M-of-N', async () => {
        const result = await opsManifest.handle('POST', '/manifests/generate', {
            host: GOV_HOST,
            webRoot: govWebRoot,
            requiredSignatures: 3,
        }, 'governed');

        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.data.mode, 'governed');
        assert.strictEqual(result.data.published, false);
        assert.strictEqual(result.data.requiredSignatures, 3);
        assert.strictEqual(result.data.currentSignatures, 1); // Software Signer
    });

    await test('pending list shows the governed manifest', async () => {
        const result = opsManifest.handle('GET', '/manifests/pending', {});
        assert.strictEqual(result.status, 'ok');
        const p = result.data.pending.find(m => m.host === GOV_HOST);
        assert(p, 'governed manifest should be in pending list');
        assert.strictEqual(p.requiredSignatures, 3);
        assert.strictEqual(p.signatureCount, 1);
    });

    let govDigest;
    await test('first org signer adds signature (2/3)', async () => {
        const pending = opsManifest.handle('GET', '/manifests/pending', {});
        govDigest = pending.data.pending.find(m => m.host === GOV_HOST).digest;

        const result = await opsManifest.handle('POST', '/manifests/sign', {
            host: GOV_HOST,
            digest: govDigest,
            signedBy: 'alice@example.com',
            keyId: 'alice-key-001',
            signature: 'fake-sig-alice',
        });

        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.data.published, false);
        assert.strictEqual(result.data.signatureCount, 2);
        assert.strictEqual(result.data.remaining, 1);
    });

    await test('rejects duplicate signature from same signer', async () => {
        const result = await opsManifest.handle('POST', '/manifests/sign', {
            host: GOV_HOST,
            digest: govDigest,
            signedBy: 'alice@example.com',
            signature: 'fake-sig-alice-2',
        });
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'ALREADY_SIGNED');
    });

    await test('third signature meets threshold and auto-publishes (3/3)', async () => {
        const result = await opsManifest.handle('POST', '/manifests/sign', {
            host: GOV_HOST,
            digest: govDigest,
            signedBy: 'bob@example.com',
            keyId: 'bob-key-001',
            signature: 'fake-sig-bob',
        });

        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.data.published, true);
        assert.strictEqual(result.data.signatureCount, 3);
    });

    await test('governed manifest is now live (no longer pending)', async () => {
        const pending = opsManifest.handle('GET', '/manifests/pending', {});
        const stillPending = pending.data.pending.find(m => m.host === GOV_HOST);
        assert(!stillPending, 'should no longer be in pending list');

        const current = opsManifest.handle('GET', '/manifests/current/' + GOV_HOST, {});
        assert.strictEqual(current.status, 'ok');
        assert.strictEqual(current.data.host, GOV_HOST);
        assert.strictEqual(current.data.signatures.length, 3);
    });

    // ── Test 5: Transparency log integrity ──────────────────────────────

    console.log('\nTransparency log:');

    await test('log entries are Merkle-chained', async () => {
        const result = opsManifest.handle('GET', '/manifests/log', { offset: 0, limit: 100 });
        const entries = result.data.entries;
        assert(entries.length >= 4, 'should have at least 4 log entries');

        // Verify chain
        for (let i = 1; i < entries.length; i++) {
            // Read the raw log to verify prevHash
            const logLines = fs.readFileSync(
                path.join(process.env.SAFEBOX_MANIFESTS_DIR, 'transparency.ndjson'), 'utf8'
            ).split('\n').filter(Boolean);

            const prevLineHash = crypto.createHash('sha256')
                .update(Buffer.from(logLines[i - 1]))
                .digest('hex');
            assert.strictEqual(entries[i].prevHash, prevLineHash,
                'entry ' + i + ' prevHash should match hash of entry ' + (i - 1));
        }
    });

    await test('first entry has prevHash = "0"', async () => {
        const result = opsManifest.handle('GET', '/manifests/log', { offset: 0, limit: 1 });
        assert.strictEqual(result.data.entries[0].prevHash, '0');
    });

    // ── Test 6: Edge cases ──────────────────────────────────────────────

    console.log('\nEdge cases:');

    await test('rejects invalid host', async () => {
        try {
            await opsManifest.handle('POST', '/manifests/generate', {
                host: '../../../etc/passwd',
            }, 'automatic');
            assert.fail('should throw');
        } catch (e) {
            assert(e.message.includes('valid domain'), e.message);
        }
    });

    await test('returns error for nonexistent web root', async () => {
        const result = await opsManifest.handle('POST', '/manifests/generate', {
            host: 'missing.example.com',
            webRoot: '/nonexistent/path',
        }, 'automatic');
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'WEB_ROOT_NOT_FOUND');
    });

    await test('current returns error for unpublished host', async () => {
        const result = opsManifest.handle('GET', '/manifests/current/never-published.example.com', {});
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'NO_MANIFEST');
    });

    await test('sign returns error when no pending manifest', async () => {
        const result = await opsManifest.handle('POST', '/manifests/sign', {
            host: 'no-pending.example.com',
            signedBy: 'alice',
            signature: 'x',
        });
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'NO_PENDING');
    });

    await test('sign rejects wrong digest', async () => {
        // Generate a new governed manifest
        const newHost = 'digest-test.example.com';
        createTestAssets(newHost);
        await opsManifest.handle('POST', '/manifests/generate', {
            host: newHost,
            webRoot: path.join(TMP, 'tenants', newHost, 'web'),
            requiredSignatures: 2,
        }, 'governed');

        const result = await opsManifest.handle('POST', '/manifests/sign', {
            host: newHost,
            digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
            signedBy: 'alice',
            signature: 'x',
        });
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'DIGEST_MISMATCH');
    });

    // ── Test 7: Asset change detection ──────────────────────────────────

    console.log('\nAsset change detection:');

    await test('manifest digest changes when an asset changes', async () => {
        const changeHost = 'change.example.com';
        const wr = createTestAssets(changeHost);

        const r1 = await opsManifest.handle('POST', '/manifests/generate', {
            host: changeHost, webRoot: wr,
        }, 'automatic');
        const digest1 = r1.data.digest;

        // Modify an asset
        fs.writeFileSync(path.join(wr, 'js', 'app.js'), 'console.log("updated!");');

        const r2 = await opsManifest.handle('POST', '/manifests/generate', {
            host: changeHost, webRoot: wr,
        }, 'automatic');
        const digest2 = r2.data.digest;

        assert.notStrictEqual(digest1, digest2, 'digest should change when asset changes');
    });

    await test('history accumulates across deploys', async () => {
        const result = opsManifest.handle('GET', '/manifests/history/change.example.com', {});
        assert.strictEqual(result.data.entries.length, 2, 'should have 2 history entries');
    });

    // ── Cleanup ─────────────────────────────────────────────────────────

    signerServer.close();
    fs.rmSync(TMP, { recursive: true, force: true });

    console.log('\n' + '='.repeat(40));
    console.log('Results: ' + passed + ' passed, ' + failed + ' failed');
    console.log('='.repeat(40));

    if (failed > 0) process.exit(1);
}

runTests().catch((e) => {
    console.error('Test runner error:', e);
    if (signerServer) signerServer.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
});
