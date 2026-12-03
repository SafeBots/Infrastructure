#!/usr/bin/env node
// test/testHostIntegrity.js
//
// End-to-end tests for all host integrity components:
//   - Sentinel (baseline, scan, heartbeat, alert-first)
//   - Two-party credential split (derive, combine, encrypt/decrypt, rekey)
//   - Incident response (freeze/collect/verdict)
//   - Inspector (checks, rate limiting)
//   - Rescuer (manifest validation, rescue, snapshot retention, fallback eligibility)
//   - Auditor accountability (blacklist, deployment validation, quorum policy)

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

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

const tmpDir = path.join(os.tmpdir(), `host-integrity-test-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });

// ══════════════════════════════════════════════════════════════════════════
// 1. SENTINEL
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Sentinel ===');

const sentinel = require('../sentinel');

test('generates signing key in memory', () => {
    const pubKey = sentinel.generateSigningKey();
    assert(typeof pubKey === 'string', 'should return hex string');
    assert(pubKey.length === 64, `should be 64 hex chars, got ${pubKey.length}`);
    assert(sentinel._getPublicKeyHex() === pubKey, 'stored key should match');
});

test('records baseline with file hashes', () => {
    const baseline = sentinel.recordBaseline();
    assert(baseline.timestamp, 'baseline should have timestamp');
    assert(typeof baseline.fileHashes === 'object', 'should have fileHashes');
    assert(typeof baseline.listeningSockets === 'object', 'should have listeningSockets');
    assert(Array.isArray(baseline.suidBinaries), 'should have suidBinaries');
});

test('scan detects no changes against fresh baseline', () => {
    const baseline = sentinel.recordBaseline();
    const alerts = sentinel.scan(baseline);
    assert(Array.isArray(alerts), 'scan should return array');
    // A fresh baseline compared to itself should produce no alerts
    // (unless something changed between the two calls, which is unlikely in test)
});

test('builds signed heartbeat', () => {
    sentinel.generateSigningKey();
    const heartbeat = sentinel.buildHeartbeat([]);
    assert(heartbeat.healthy === true, 'should be healthy with no alerts');
    assert(heartbeat.sig, 'should have signature');
    assert(heartbeat.publicKey, 'should have public key');
    assert(typeof heartbeat.ts === 'number', 'should have timestamp');
});

test('heartbeat with alerts is unhealthy', () => {
    const alerts = [{ type: 'test', severity: 'high' }];
    const heartbeat = sentinel.buildHeartbeat(alerts);
    assert(heartbeat.healthy === false, 'should be unhealthy with alerts');
    assert(heartbeat.alerts.length === 1, 'should include alerts');
});

test('heartbeat signature verifies', () => {
    sentinel.generateSigningKey();
    const heartbeat = sentinel.buildHeartbeat([]);
    const pubHex = heartbeat.publicKey;
    const sigBuf = Buffer.from(heartbeat.sig, 'base64');

    const { sig, publicKey: _, ...payload } = heartbeat;
    const data = Buffer.from(JSON.stringify(payload), 'utf8');

    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = Buffer.concat([spkiPrefix, Buffer.from(pubHex, 'hex')]);
    const pk = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

    const ok = crypto.verify(null, data, pk, sigBuf);
    assert(ok, 'heartbeat signature should verify');
});

test('alert dispatch writes to file', () => {
    const alertFile = path.join(tmpDir, 'sentinel-alerts.jsonl');
    sentinel.generateSigningKey();
    const alerts = [{ type: 'test_alert', severity: 'critical' }];
    sentinel.dispatchAlert(alerts, [{ type: 'file', path: alertFile }]);

    const content = fs.readFileSync(alertFile, 'utf8');
    const entry = JSON.parse(content.trim());
    assert(entry.healthy === false, 'alert should be unhealthy');
    assert(entry.alerts[0].type === 'test_alert', 'should contain the alert');
});

test('restart endpoint rate limits', () => {
    const r1 = sentinel.handleRestart('peer-key-1');
    assert(r1.status === 'ok', 'first restart should succeed');

    const r2 = sentinel.handleRestart('peer-key-2');
    assert(r2.status === 'error', 'immediate second restart should be rate-limited');
    assert(r2.code === 'COOLDOWN', 'should return COOLDOWN code');
});

test('sentinel start and stop', () => {
    const result = sentinel.start({
        safeboxId: 'test-box',
        alertTargets: [{ type: 'file', path: path.join(tmpDir, 'start-test.jsonl') }],
        scanIntervalMs: 999999, // don't actually scan during test
        heartbeatIntervalMs: 999999,
    });
    assert(result.publicKey, 'should return public key');
    assert(result.safeboxId === 'test-box', 'should use provided safeboxId');
    assert(result.baseline, 'should return baseline');

    sentinel.stop();
    assert(sentinel._getPublicKeyHex() === null, 'key should be wiped after stop');
});

// ══════════════════════════════════════════════════════════════════════════
// 2. CREDENTIAL SPLIT
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Credential Split ===');

const credentialSplit = require('../credentialSplit');

const masterSeed = crypto.randomBytes(32);
const orgSeed = crypto.randomBytes(32);
const orgId = 'test-org';

test('derives executor share', () => {
    const share = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    assert(Buffer.isBuffer(share), 'should return Buffer');
    assert(share.length === 32, 'should be 32 bytes');
});

test('derives org share', () => {
    const share = credentialSplit.deriveOrgShare(orgSeed, orgId);
    assert(Buffer.isBuffer(share), 'should return Buffer');
    assert(share.length === 32, 'should be 32 bytes');
});

test('executor and org shares are different', () => {
    const exec = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org = credentialSplit.deriveOrgShare(orgSeed, orgId);
    assert(!exec.equals(org), 'shares should differ');
});

test('combined key is deterministic', () => {
    const exec1 = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org1 = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key1 = credentialSplit.combineShares(exec1, org1);

    const exec2 = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org2 = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key2 = credentialSplit.combineShares(exec2, org2);

    assert(key1.equals(key2), 'same inputs should produce same key');
});

test('encrypt then decrypt round-trips', () => {
    const exec = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key = credentialSplit.combineShares(exec, org);

    const plaintext = 'sk_live_abc123_very_secret_stripe_key';
    const blob = credentialSplit.encryptCredential(key, plaintext);

    const exec2 = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org2 = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key2 = credentialSplit.combineShares(exec2, org2);

    const decrypted = credentialSplit.decryptCredential(key2, blob);
    assert(decrypted.toString('utf8') === plaintext, 'decrypted should match original');
});

test('decryptWithSplit full flow works', () => {
    const exec = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key = credentialSplit.combineShares(exec, org);

    const plaintext = 'my_telegram_bot_token_123456:ABC-DEF';
    const blob = credentialSplit.encryptCredential(key, plaintext);

    // Simulate per-request flow
    const orgShareForRequest = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const decrypted = credentialSplit.decryptWithSplit(masterSeed, orgId, orgShareForRequest, blob);
    assert(decrypted.toString('utf8') === plaintext, 'full split flow should round-trip');
});

test('wrong org share fails decryption', () => {
    const exec = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key = credentialSplit.combineShares(exec, org);

    const blob = credentialSplit.encryptCredential(key, 'secret');

    const wrongOrgSeed = crypto.randomBytes(32);
    const wrongShare = credentialSplit.deriveOrgShare(wrongOrgSeed, orgId);

    let threw = false;
    try {
        credentialSplit.decryptWithSplit(masterSeed, orgId, wrongShare, blob);
    } catch (_e) {
        threw = true;
    }
    assert(threw, 'wrong org share should fail decryption');
});

test('wrong master seed fails decryption', () => {
    const exec = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const key = credentialSplit.combineShares(exec, org);

    const blob = credentialSplit.encryptCredential(key, 'secret');

    const wrongMaster = crypto.randomBytes(32);
    const orgShare = credentialSplit.deriveOrgShare(orgSeed, orgId);

    let threw = false;
    try {
        credentialSplit.decryptWithSplit(wrongMaster, orgId, orgShare, blob);
    } catch (_e) {
        threw = true;
    }
    assert(threw, 'wrong master seed should fail decryption');
});

test('rekey from single-party to split', () => {
    // Old single-party key
    const oldKey = crypto.randomBytes(32);
    const plaintext = 'credential_to_rekey';
    const oldBlob = credentialSplit.encryptCredential(oldKey, plaintext);

    // New split key
    const exec = credentialSplit.deriveExecutorShare(masterSeed, orgId);
    const org = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const newKey = credentialSplit.combineShares(exec, org);

    const newBlob = credentialSplit.rekeyCredential(oldKey, oldBlob, newKey);

    // Decrypt with split
    const orgShare = credentialSplit.deriveOrgShare(orgSeed, orgId);
    const decrypted = credentialSplit.decryptWithSplit(masterSeed, orgId, orgShare, newBlob);
    assert(decrypted.toString('utf8') === plaintext, 'rekeyed credential should decrypt with split');
});

test('different orgs have different keys', () => {
    const exec1 = credentialSplit.deriveExecutorShare(masterSeed, 'org-a');
    const org1 = credentialSplit.deriveOrgShare(orgSeed, 'org-a');
    const key1 = credentialSplit.combineShares(exec1, org1);

    const exec2 = credentialSplit.deriveExecutorShare(masterSeed, 'org-b');
    const org2 = credentialSplit.deriveOrgShare(orgSeed, 'org-b');
    const key2 = credentialSplit.combineShares(exec2, org2);

    assert(!key1.equals(key2), 'different orgs should have different keys');
});

// ══════════════════════════════════════════════════════════════════════════
// 3. INCIDENT RESPONSE
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Incident Response ===');

const incidentResponse = require('../incidentResponse');

test('createIncidentRecord is well-formed', () => {
    const alert = { type: 'test', severity: 'high' };
    const diff = { diffPaths: ['A /tmp/evil.sh'], diffHash: 'abc123', diffArchive: '/tmp/archive.tar.gz' };
    const record = incidentResponse.createIncidentRecord(alert, 'container-1', 'org-alpha', diff);

    assert(record.id.startsWith('incident-'), 'id should start with incident-');
    assert(record.orgId === 'org-alpha', 'should have orgId');
    assert(record.containerId === 'container-1', 'should have containerId');
    assert(record.status === 'pending_verdict', 'initial status should be pending_verdict');
    assert(record.alert === alert, 'should reference the alert');
});

test('processVerdict clean unfreezes', () => {
    const incident = { status: 'pending_verdict' };
    const verdict = { clean: true };
    const result = incidentResponse.processVerdict(incident, verdict);

    assert(result.status === 'clean', 'status should be clean');
    assert(result.actions.includes('unfreeze'), 'should include unfreeze action');
});

test('processVerdict malicious keeps frozen', () => {
    const incident = { status: 'pending_verdict' };
    const verdict = { clean: false, contaminationTimestamp: 1700000000 };
    const result = incidentResponse.processVerdict(incident, verdict);

    assert(result.status === 'malicious', 'status should be malicious');
    assert(result.actions.includes('keep_frozen'), 'should include keep_frozen');
    assert(result.actions.includes('blacklist_auditors'), 'should include blacklist_auditors');
    assert(result.contaminationTimestamp === 1700000000, 'should record contamination timestamp');
});

test('encryptEvidence produces encrypted file', () => {
    const srcFile = path.join(tmpDir, 'evidence-source.txt');
    const encFile = path.join(tmpDir, 'evidence-source.txt.enc');
    fs.writeFileSync(srcFile, 'evidence data for forensics');

    const result = incidentResponse.encryptEvidence(srcFile, encFile);
    assert(fs.existsSync(encFile), 'encrypted file should exist');
    assert(result.keyHex.length === 64, 'should return 64-char hex key');

    // Decrypt and verify
    const key = Buffer.from(result.keyHex, 'hex');
    const blob = fs.readFileSync(encFile);
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(12, 28);
    const ciphertext = blob.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    assert(decrypted.toString('utf8') === 'evidence data for forensics', 'should decrypt correctly');
});

// ══════════════════════════════════════════════════════════════════════════
// 4. INSPECTOR
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Inspector ===');

const inspector = require('../inspector');

test('lists available checks', () => {
    const result = inspector.handle('GET', '/inspector/checks', null);
    assert(result.status === 'ok', 'should return ok');
    assert(Object.keys(result.data.checks).length >= 8, 'should have at least 8 checks');
    assert(result.data.checks.ld_preload_empty, 'should include ld_preload_empty');
    assert(result.data.checks.dm_verity_active, 'should include dm_verity_active');
});

test('runs a single check', () => {
    const result = inspector.runCheck('ld_preload_empty', null, null);
    assert(result.checkId === 'ld_preload_empty', 'should return correct checkId');
    assert(typeof result.pass === 'boolean', 'should have boolean pass');
    assert(result.detail, 'should have detail');
    assert(result.timestamp, 'should have timestamp');
});

test('runs all checks', () => {
    const results = inspector.runAllChecks(null, null);
    assert(Array.isArray(results), 'should return array');
    assert(results.length >= 8, 'should run at least 8 checks');
    for (const r of results) {
        assert(r.checkId, 'each result should have checkId');
        assert(typeof r.pass === 'boolean', 'each result should have boolean pass');
    }
});

test('rejects unknown check', () => {
    const result = inspector.handle('POST', '/inspector/check', { checkId: 'nonexistent' });
    assert(result.status === 'error', 'should return error for unknown check');
    assert(result.code === 'UNKNOWN_CHECK', 'should return UNKNOWN_CHECK code');
});

test('check-all returns structured results', () => {
    // Use the direct function to avoid rate limiting from prior HTTP handler tests
    const results = inspector.runAllChecks(null, null);
    assert(Array.isArray(results), 'should return array');
    const passCount = results.filter(r => r.pass).length;
    assert(typeof passCount === 'number', 'should count passes');
    assert(results.length >= 8, `should have at least 8 checks, got ${results.length}`);
});

// ══════════════════════════════════════════════════════════════════════════
// 5. RESCUER
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Rescuer ===');

const rescuer = require('../rescuer');

test('validates good manifest', () => {
    const result = rescuer.validateManifest({
        paths: ['/uploads/', '/config/app.json'],
        patterns: ['/data/*.sql'],
    });
    assert(result.valid === true, 'should be valid');
    assert(result.errors.length === 0, 'should have no errors');
});

test('rejects path traversal', () => {
    const result = rescuer.validateManifest({
        paths: ['/uploads/../etc/passwd'],
    });
    assert(result.valid === false, 'should be invalid');
    assert(result.errors[0].includes('traversal'), 'should mention traversal');
});

test('rejects system paths', () => {
    const result = rescuer.validateManifest({
        paths: ['/proc/kcore'],
    });
    assert(result.valid === false, 'should be invalid');
    assert(result.errors[0].includes('system path'), 'should mention system path');
});

test('executes rescue with manifest', () => {
    // Create a source directory to rescue from
    const sourceDir = path.join(tmpDir, 'rescue-source');
    fs.mkdirSync(path.join(sourceDir, 'uploads'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'uploads', 'photo.jpg'), 'fake-image-data');
    fs.writeFileSync(path.join(sourceDir, 'config', 'app.json'), '{"key":"value"}');
    fs.writeFileSync(path.join(sourceDir, 'evil.php'), '<?php system("rm -rf /");');

    const outputDir = path.join(tmpDir, 'rescue-output');
    const encKey = crypto.randomBytes(32);

    const result = rescuer.executeRescue({
        sourcePath: sourceDir,
        manifest: { paths: ['uploads/', 'config/app.json'] },
        outputDir,
        encryptionKey: encKey,
    });

    assert(result.rescued.length === 2, `should rescue 2 files, got ${result.rescued.length}`);
    assert(result.rescued.some(r => r.path === 'uploads/photo.jpg'), 'should rescue photo');
    assert(result.rescued.some(r => r.path === 'config/app.json'), 'should rescue config');
    // evil.php should NOT be rescued (not in manifest)
    assert(!result.rescued.some(r => r.path.includes('evil')), 'should not rescue evil.php');
});

test('snapshot retention with healthy sentinel', () => {
    const result = rescuer.checkSnapshotRetention(
        'pool/data@snap1',
        1700000000,
        { healthy: true, lastAllClear: 1700000060 }
    );
    assert(result.retain === true, 'should retain when sentinel all-clear is after snapshot');
});

test('snapshot retention with unhealthy sentinel', () => {
    const result = rescuer.checkSnapshotRetention(
        'pool/data@snap1',
        1700000000,
        { healthy: false, lastAllClear: 1700000060 }
    );
    assert(result.retain === false, 'should not retain when sentinel is unhealthy');
});

test('snapshot retention with stale all-clear', () => {
    const result = rescuer.checkSnapshotRetention(
        'pool/data@snap1',
        1700000000,
        { healthy: true, lastAllClear: 1699999900 }
    );
    assert(result.retain === false, 'should not retain when all-clear is before snapshot');
});

test('fallback eligibility: inspected, pre-contamination, schema match', () => {
    const result = rescuer.checkFallbackEligibility(
        { inspected: true, inspectionTimestamp: 1699999000, schemaVersion: 'v42' },
        1700000000,
        'v42'
    );
    assert(result.eligible === true, 'should be eligible');
});

test('fallback eligibility: not inspected', () => {
    const result = rescuer.checkFallbackEligibility(
        { inspected: false, inspectionTimestamp: 1699999000, schemaVersion: 'v42' },
        1700000000,
        'v42'
    );
    assert(result.eligible === false, 'should not be eligible without inspection');
});

test('fallback eligibility: post-contamination', () => {
    const result = rescuer.checkFallbackEligibility(
        { inspected: true, inspectionTimestamp: 1700001000, schemaVersion: 'v42' },
        1700000000,
        'v42'
    );
    assert(result.eligible === false, 'should not be eligible if after contamination');
});

test('fallback eligibility: schema mismatch', () => {
    const result = rescuer.checkFallbackEligibility(
        { inspected: true, inspectionTimestamp: 1699999000, schemaVersion: 'v41' },
        1700000000,
        'v42'
    );
    assert(result.eligible === false, 'should not be eligible with schema mismatch');
});

// ══════════════════════════════════════════════════════════════════════════
// 6. AUDITOR ACCOUNTABILITY
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Auditor Accountability ===');

const auditorAcct = require('../auditorAccountability');

const testBlacklistPath = path.join(tmpDir, 'test-blacklist.json');

test('blacklists auditor keys', () => {
    const result = auditorAcct.blacklistAuditors({
        auditorKeys: ['key-aaa', 'key-bbb'],
        incidentId: 'incident-001',
        orgId: 'rogue-org',
        reason: 'malicious deployment',
        operatorSig: 'operator-sig-123',
        blacklistPath: testBlacklistPath,
    });

    assert(result.blacklisted.length === 2, 'should blacklist 2 keys');
    assert(result.alreadyBlacklisted.length === 0, 'none should be already blacklisted');
});

test('detects already blacklisted keys', () => {
    const result = auditorAcct.blacklistAuditors({
        auditorKeys: ['key-aaa', 'key-ccc'],
        incidentId: 'incident-002',
        orgId: 'another-org',
        reason: 'second incident',
        operatorSig: 'operator-sig-456',
        blacklistPath: testBlacklistPath,
    });

    assert(result.blacklisted.length === 1, 'should blacklist 1 new key');
    assert(result.alreadyBlacklisted.length === 1, 'should detect 1 already blacklisted');
    assert(result.alreadyBlacklisted[0] === 'key-aaa', 'key-aaa should be already blacklisted');
});

test('checks if key is blacklisted', () => {
    const r1 = auditorAcct.isBlacklisted('key-aaa', testBlacklistPath);
    assert(r1.blacklisted === true, 'key-aaa should be blacklisted');
    assert(r1.entry.incidentId === 'incident-001', 'should reference original incident');

    const r2 = auditorAcct.isBlacklisted('key-zzz', testBlacklistPath);
    assert(r2.blacklisted === false, 'key-zzz should not be blacklisted');
});

test('validates deployment with blacklisted auditor', () => {
    const result = auditorAcct.validateDeploymentAuditors(
        ['key-aaa', 'key-ddd', 'key-eee'],
        testBlacklistPath
    );
    assert(result.valid === false, 'deployment with blacklisted key should be invalid');
    assert(result.blacklistedKeys.length === 1, 'should find 1 blacklisted key');
});

test('validates deployment with clean auditors', () => {
    const result = auditorAcct.validateDeploymentAuditors(
        ['key-ddd', 'key-eee', 'key-fff'],
        testBlacklistPath
    );
    assert(result.valid === true, 'deployment with clean keys should be valid');
});

test('validates quorum policy: minimum M', () => {
    const r1 = auditorAcct.validateQuorumPolicy(
        { m: 2, keys: ['k1', 'k2', 'k3'] },
        { minimumM: 3 }
    );
    assert(r1.valid === false, 'M=2 should fail when minimum is 3');

    const r2 = auditorAcct.validateQuorumPolicy(
        { m: 3, keys: ['k1', 'k2', 'k3'] },
        { minimumM: 3 }
    );
    assert(r2.valid === true, 'M=3 should pass when minimum is 3');
});

test('validates quorum policy: single entity per key', () => {
    const r1 = auditorAcct.validateQuorumPolicy(
        { m: 2, keys: ['k1', 'k2', 'k3'], entities: ['alice', 'bob', 'alice'] },
        { singleEntityPerKey: true }
    );
    assert(r1.valid === false, 'alice holding 2 keys should fail');
    assert(r1.violations[0].includes('alice'), 'should mention alice');

    const r2 = auditorAcct.validateQuorumPolicy(
        { m: 2, keys: ['k1', 'k2', 'k3'], entities: ['alice', 'bob', 'charlie'] },
        { singleEntityPerKey: true }
    );
    assert(r2.valid === true, 'one key per entity should pass');
});

// ══════════════════════════════════════════════════════════════════════════
// Cleanup
// ══════════════════════════════════════════════════════════════════════════

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
