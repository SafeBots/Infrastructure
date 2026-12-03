#!/usr/bin/env node
'use strict';

/**
 * Tests for selfPatch.js and memberCapture.js
 *
 * Run: node test/testSelfPatchAndCapture.js
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

// ── Test harness ────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function assert(condition, message) {
    if (condition) {
        passed++;
        process.stdout.write('  ✓ ' + message + '\n');
    } else {
        failed++;
        process.stdout.write('  ✗ ' + message + '\n');
    }
}

function assertEqual(actual, expected, message) {
    if (actual === expected) {
        passed++;
        process.stdout.write('  ✓ ' + message + '\n');
    } else {
        failed++;
        process.stdout.write('  ✗ ' + message + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual) + '\n');
    }
}

function assertIncludes(str, substr, message) {
    if (String(str).includes(substr)) {
        passed++;
        process.stdout.write('  ✓ ' + message + '\n');
    } else {
        failed++;
        process.stdout.write('  ✗ ' + message + ': "' + str + '" does not include "' + substr + '"\n');
    }
}

// ── Load modules (placeholder — moved after env setup) ──────────────────────
// See below: require() calls happen after env vars are set

// Wrap in async IIFE for top-level await
(async function main() {

// ── Temp directories ────────────────────────────────────────────────────────

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'safebox-test-'));
const tmpOrgApp = path.join(tmpBase, 'org', 'test-org', 'app');
const tmpPatches = path.join(tmpBase, 'patches');
const tmpCapture = path.join(tmpBase, 'capture');
const tmpGrokersDb = path.join(tmpBase, 'grokers-db');

fs.mkdirSync(tmpOrgApp, { recursive: true });
fs.mkdirSync(tmpPatches, { recursive: true });
fs.mkdirSync(tmpCapture, { recursive: true });
fs.mkdirSync(tmpGrokersDb, { recursive: true });

// Set env vars for the modules BEFORE they are loaded
process.env.SAFEBOX_ORG_MOUNT_BASE = path.join(tmpBase, 'org');
process.env.SAFEBOX_PATCH_DIR = tmpPatches;
process.env.SAFEBOX_CAPTURE_DIR = tmpCapture;
process.env.SAFEBOX_GROKERS_DB_DIR = tmpGrokersDb;

// ── Load modules (after env is set) ─────────────────────────────────────────

const selfPatch = require(path.resolve(__dirname, '..', 'selfPatch'));
const memberCapture = require(path.resolve(__dirname, '..', 'memberCapture'));

console.log('\n── selfPatch.js ──────────────────────────────────────────\n');

// ── ScanState ───────────────────────────────────────────────────────────────

console.log('ScanState:');
{
    const state = new selfPatch.ScanState();
    const scan = state.create('org-1');
    assert(scan.scanId.length === 16, 'creates scan with 16-char hex ID');
    assertEqual(scan.orgId, 'org-1', 'scan has correct orgId');
    assertEqual(scan.status, 'indexing', 'scan starts in indexing status');
    assert(scan.startedAt > 0, 'scan has startedAt timestamp');
    assertEqual(scan.completedAt, null, 'scan has no completedAt');

    const fetched = state.get(scan.scanId);
    assertEqual(fetched.scanId, scan.scanId, 'get() retrieves by scanId');

    state.create('org-1');
    state.create('org-2');
    const all = state.list();
    assertEqual(all.length, 3, 'list() returns all scans');
    const org1 = state.list('org-1');
    assertEqual(org1.length, 2, 'list(orgId) filters by org');

    assertEqual(state.get('nonexistent'), null, 'get() returns null for missing scan');
}

// ── Static vulnerability checks ─────────────────────────────────────────────

console.log('\nrunStaticChecks:');
{
    // SQL injection — PHP
    const sqlInjSymbol = { qual: 'UserHandler::search', language: 'php' };
    const sqlInjSource = {
        file: 'handlers/User/search.php',
        source: 'function search($query) { $result = $db->query("SELECT * FROM users WHERE name = \'" . $_GET["q"] . "\'"); }',
    };
    const findings = selfPatch.runStaticChecks(sqlInjSymbol, sqlInjSource);
    assert(findings.length >= 1, 'detects SQL injection in PHP');
    assertEqual(findings[0].category, 'sql-injection', 'categorizes as sql-injection');
    assertEqual(findings[0].blastRadius, 'data-corruption', 'SQL injection blast radius is data-corruption');

    // Command injection — PHP
    const cmdInjSymbol = { qual: 'Tools::resize', language: 'php' };
    const cmdInjSource = {
        file: 'classes/Tools.php',
        source: 'function resize($file) { exec("convert " . $file . " output.png"); }',
    };
    const cmdFindings = selfPatch.runStaticChecks(cmdInjSymbol, cmdInjSource);
    assert(cmdFindings.length >= 1, 'detects command injection in PHP');
    assertEqual(cmdFindings[0].blastRadius, 'rce', 'command injection blast radius is rce');

    // Path traversal — PHP
    const pathSymbol = { qual: 'FileHandler::read', language: 'php' };
    const pathSource = {
        file: 'handlers/File/read.php',
        source: 'function read() { $data = file_get_contents($_GET["path"]); }',
    };
    const pathFindings = selfPatch.runStaticChecks(pathSymbol, pathSource);
    assert(pathFindings.length >= 1, 'detects path traversal in PHP');
    assertEqual(pathFindings[0].category, 'path-traversal', 'categorizes as path-traversal');

    // Unsafe deserialization — PHP
    const deserSymbol = { qual: 'Cache::restore', language: 'php' };
    const deserSource = {
        file: 'classes/Cache.php',
        source: 'function restore() { $obj = unserialize($_POST["data"]); }',
    };
    const deserFindings = selfPatch.runStaticChecks(deserSymbol, deserSource);
    assert(deserFindings.length >= 1, 'detects unsafe deserialization');
    assertEqual(deserFindings[0].blastRadius, 'rce', 'deserialization blast radius is rce');

    // Clean code — no findings
    const cleanSymbol = { qual: 'User::getName', language: 'php' };
    const cleanSource = {
        file: 'classes/User.php',
        source: 'function getName() { return $this->name; }',
    };
    const cleanFindings = selfPatch.runStaticChecks(cleanSymbol, cleanSource);
    assertEqual(cleanFindings.length, 0, 'no findings for clean code');

    // Missing auth — PHP handler
    const authSymbol = { qual: 'Admin_post_handler', language: 'php' };
    const authSource = {
        file: 'handlers/Admin/post.php',
        source: 'function Admin_post_handler() { $db->prepare("INSERT INTO settings VALUES (?)")->execute([$_POST["val"]]); }',
    };
    const authFindings = selfPatch.runStaticChecks(authSymbol, authSource);
    assert(authFindings.length >= 1, 'detects missing auth check in POST handler');
    assertEqual(authFindings[0].category, 'missing-auth', 'categorizes as missing-auth');
}

// ── Patch record creation ───────────────────────────────────────────────────

console.log('\ncreatePatchRecord:');
{
    const record = selfPatch.createPatchRecord('org-1', 'scan-123', {
        id: 'finding-1',
        blastRadius: 'rce',
        narrative: 'Command injection via exec() in Tools::resize',
        files: ['classes/Tools.php'],
        diff: '--- a/classes/Tools.php\n+++ b/classes/Tools.php\n-exec("convert " . $file)\n+exec("convert " . escapeshellarg($file))',
    });
    assert(record.patchId.length === 16, 'patch has 16-char hex ID');
    assertEqual(record.orgId, 'org-1', 'patch has correct orgId');
    assertEqual(record.status, 'pending', 'patch starts as pending');
    assert(record.diff !== null, 'patch has diff');

    // Verify file was written
    const patchFile = path.join(tmpPatches, 'org-1', record.patchId + '.json');
    assert(fs.existsSync(patchFile), 'patch file written to disk');
    const loaded = JSON.parse(fs.readFileSync(patchFile, 'utf8'));
    assertEqual(loaded.patchId, record.patchId, 'stored patch matches returned patch');
}

// ── Narrative sanitization ──────────────────────────────────────────────────

console.log('\nsanitizeNarrative:');
{
    const raw = 'Finding F01 in Grokers/audit/finding/abc123 — stream: Grokers/method/xyz found SQL injection via Grokers/extern/db_users';
    const sanitized = selfPatch.sanitizeNarrative(raw);
    assert(!sanitized.includes('Grokers/audit'), 'removes Grokers stream names');
    assert(!sanitized.includes('F01'), 'removes finding IDs');
    assertIncludes(sanitized, '[internal-ref]', 'replaces with [internal-ref]');
    assertIncludes(sanitized, '[finding]', 'replaces finding IDs with [finding]');

    assertEqual(selfPatch.sanitizeNarrative(''), '', 'handles empty string');
    assertEqual(selfPatch.sanitizeNarrative(null), '', 'handles null');
}

// ── PR request building ─────────────────────────────────────────────────────

console.log('\nbuildPrRequest:');
{
    const record = {
        patchId: 'abc12345deadbeef',
        orgId: 'org-1',
        finding: {
            blastRadius: 'rce',
            narrative: 'Command injection in exec()',
            files: ['classes/Tools.php'],
        },
        diff: '--- a\n+++ b\n-exec($file)\n+exec(escapeshellarg($file))',
    };
    const pr = selfPatch.buildPrRequest(record, 'org/app-repo');
    assertEqual(pr.repo, 'org/app-repo', 'PR targets correct repo');
    assertIncludes(pr.branch, 'safebots/patch-', 'PR branch has safebots prefix');
    assertIncludes(pr.title, 'RCE', 'PR title includes severity');
    assertIncludes(pr.body, 'Security Patch', 'PR body has security heading');
    assertIncludes(pr.body, 'classes/Tools.php', 'PR body lists changed files');
    assert(!pr.body.includes('Grokers'), 'PR body does not expose Grokers internals');
}

// ── HTTP handler ────────────────────────────────────────────────────────────

console.log('\ncreateHandler:');
{
    const handler = selfPatch.createHandler('/opt/grokers', async () => 'prop-1');

    // GET /selfpatch/stats
    const stats = handler('GET', '/selfpatch/stats', {});
    assertEqual(stats.status, 'ok', 'stats endpoint returns ok');
    assert(stats.data.totalScans >= 0, 'stats has totalScans');

    // GET /selfpatch/scans
    const scans = handler('GET', '/selfpatch/scans', {});
    assertEqual(scans.status, 'ok', 'scans endpoint returns ok');

    // POST /selfpatch/scan — missing orgId
    const badScan = handler('POST', '/selfpatch/scan', {});
    assertEqual(badScan.status, 'error', 'rejects scan without orgId');

    // POST /selfpatch/pr — missing fields
    const badPr = handler('POST', '/selfpatch/pr', {});
    assertEqual(badPr.status, 'error', 'rejects PR without required fields');

    // Unknown endpoint
    const notFound = handler('GET', '/selfpatch/unknown', {});
    assertEqual(notFound, null, 'returns null for unknown endpoint');
}

// ═══════════════════════════════════════════════════════════════════════════
// Member Capture Tests
// ═══════════════════════════════════════════════════════════════════════════

console.log('\n── memberCapture.js ──────────────────────────────────────\n');

// ── CaptureItem ─────────────────────────────────────────────────────────────

console.log('CaptureItem:');
{
    const item = new memberCapture.CaptureItem({
        userId: 'user-1',
        orgId: 'org-1',
        provenance: memberCapture.PROVENANCE.CAPTURED,
        contentType: 'application/json',
        requestPath: '/action.php',
        streamName: 'Streams/message/abc',
        attribution: 'session',
        size: 256,
        checksum: 'abc123',
    });
    assertEqual(item.userId, 'user-1', 'item has userId');
    assertEqual(item.orgId, 'org-1', 'item has orgId');
    assertEqual(item.provenance, 'captured', 'item has captured provenance');
    assert(item.id.length === 24, 'item has 24-char hex ID');
    assert(item.capturedAt > 0, 'item has capturedAt');

    const meta = item.toMetadata();
    assertEqual(meta.userId, 'user-1', 'metadata has userId');
    assertEqual(meta.checksum, 'abc123', 'metadata has checksum');
    assert(!meta.payload, 'metadata does not include payload');
}

// ── Symmetric encryption/decryption ─────────────────────────────────────────

console.log('\nencryptSymmetric / decryptSymmetric:');
{
    const key = crypto.randomBytes(32);
    const plaintext = Buffer.from('Hello, Safecloud member data!');
    const { envelope, size } = memberCapture.encryptSymmetric(plaintext, key);
    assert(Buffer.isBuffer(envelope), 'envelope is a Buffer');
    assert(size > 0, 'encrypted size > 0');
    assert(envelope.length > plaintext.length, 'envelope is larger than plaintext (IV + tag)');

    const decrypted = memberCapture.decryptSymmetric(envelope, key);
    assertEqual(decrypted.toString(), 'Hello, Safecloud member data!', 'round-trip encryption works');

    // Wrong key fails
    const wrongKey = crypto.randomBytes(32);
    let threw = false;
    try { memberCapture.decryptSymmetric(envelope, wrongKey); } catch (e) { threw = true; }
    assert(threw, 'decryption with wrong key throws');
}

// ── CaptureStore ────────────────────────────────────────────────────────────

console.log('\nCaptureStore:');
{
    const store = new memberCapture.CaptureStore(tmpCapture);

    // Store an item
    const item = new memberCapture.CaptureItem({
        userId: 'user-1',
        orgId: 'org-1',
        provenance: memberCapture.PROVENANCE.CAPTURED,
        contentType: 'application/json',
        size: 42,
        checksum: 'deadbeef',
    });
    const encPayload = Buffer.from('encrypted-data-here');
    store.store(item, encPayload);

    // List items
    const items = store.list('org-1', 'user-1');
    assertEqual(items.length, 1, 'list() returns stored item');
    assertEqual(items[0].id, item.id, 'listed item has correct ID');
    assertEqual(items[0].provenance, 'captured', 'listed item has correct provenance');

    // Get payload
    const payload = store.getPayload('org-1', 'user-1', item.id);
    assertEqual(payload.toString(), 'encrypted-data-here', 'getPayload returns stored data');

    // Store a contributed item
    const contrib = new memberCapture.CaptureItem({
        userId: 'user-1',
        orgId: 'org-1',
        provenance: memberCapture.PROVENANCE.CONTRIBUTED,
        contentType: 'application/pdf',
        size: 1024,
        checksum: 'cafebabe',
    });
    store.store(contrib, Buffer.from('encrypted-pdf'));

    // Filter by provenance
    const captured = store.list('org-1', 'user-1', { provenance: 'captured' });
    assertEqual(captured.length, 1, 'provenance filter returns only captured items');

    const contributed = store.list('org-1', 'user-1', { provenance: 'contributed' });
    assertEqual(contributed.length, 1, 'provenance filter returns only contributed items');

    // Stats
    const stats = store.stats('org-1');
    assertEqual(stats.users, 1, 'stats shows 1 user');
    assertEqual(stats.totalItems, 2, 'stats shows 2 total items');
    assertEqual(stats.byCaptured, 1, 'stats shows 1 captured');
    assertEqual(stats.byContributed, 1, 'stats shows 1 contributed');

    // Missing user
    const empty = store.list('org-1', 'nonexistent');
    assertEqual(empty.length, 0, 'list() returns empty for missing user');

    // Missing payload
    const nope = store.getPayload('org-1', 'user-1', '000000000000000000000000');
    assertEqual(nope, null, 'getPayload returns null for missing item');
}

// ── IngressCapture ──────────────────────────────────────────────────────────

console.log('\nIngressCapture:');
{
    const encKey = crypto.randomBytes(32);
    const store = new memberCapture.CaptureStore(fs.mkdtempSync(path.join(tmpBase, 'ingress-')));
    const ingress = new memberCapture.IngressCapture({
        store,
        orgId: 'org-1',
        encryptionKey: encKey,
        allowTestSymmetric: true,
    });

    // Capture a POST request with session user
    const result = await ingress.evaluate({
        method: 'POST',
        path: '/action.php?module=Streams/message/post',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'Hello world', streamName: 'Streams/msg/123' }),
        sessionUserId: 'user-1',
    });
    assert(result.captured, 'captures POST request with session user');
    assertEqual(result.item.provenance, 'captured', 'captured item has captured provenance');
    assertEqual(result.item.userId, 'user-1', 'captured item attributed to correct user');
    assert(result.item.checksum.length === 64, 'item has SHA-256 checksum');

    // Verify stored data can be decrypted
    const storedPayload = store.getPayload('org-1', 'user-1', result.item.id);
    const decrypted = memberCapture.decryptSymmetric(storedPayload, encKey);
    const parsed = JSON.parse(decrypted.toString());
    assertEqual(parsed.content, 'Hello world', 'decrypted payload matches original');

    // Skip GET request
    const getResult = await ingress.evaluate({
        method: 'GET',
        path: '/action.php?module=Streams/stream',
        headers: {},
        body: '',
        sessionUserId: 'user-1',
    });
    assert(!getResult.captured, 'skips GET request');
    assertEqual(getResult.reason, 'method_excluded', 'reason is method_excluded');

    // Skip excluded path (keepalive)
    const keepalive = await ingress.evaluate({
        method: 'POST',
        path: '/action.php?module=Streams/keepalive',
        headers: {},
        body: '{}',
        sessionUserId: 'user-1',
    });
    assert(!keepalive.captured, 'skips keepalive path');

    // Skip request without user attribution
    const noUser = await ingress.evaluate({
        method: 'POST',
        path: '/action.php',
        headers: {},
        body: '{"data": "test"}',
    });
    assert(!noUser.captured, 'skips request without user attribution');
    assertEqual(noUser.reason, 'no_attribution', 'reason is no_attribution');

    // Skip empty body
    const emptyBody = await ingress.evaluate({
        method: 'POST',
        path: '/action.php',
        headers: {},
        body: '',
        sessionUserId: 'user-1',
    });
    assert(!emptyBody.captured, 'skips empty body');

    // Stats
    const stats = ingress.getStats();
    assertEqual(stats.captured, 1, 'stats shows 1 captured');
    assertEqual(stats.skippedMethod, 1, 'stats shows 1 method skip');
    assertEqual(stats.skippedAttribution, 1, 'stats shows 1 attribution skip');
    assert(stats.total >= 4, 'stats shows total evaluations');
}

// ── ContributedDataAdapter ──────────────────────────────────────────────────

console.log('\nContributedDataAdapter:');
{
    const encKey = crypto.randomBytes(32);
    const store = new memberCapture.CaptureStore(fs.mkdtempSync(path.join(tmpBase, 'contrib-')));
    const adapter = new memberCapture.ContributedDataAdapter({
        store,
        orgId: 'org-1',
        encryptionKey: encKey,
        allowTestSymmetric: true,
    });

    const result = await adapter.contribute('user-1', {
        contentType: 'application/pdf',
        label: 'Monthly report',
        streamName: 'Reports/monthly/dec-2026',
        payload: Buffer.from('PDF content here'),
    });
    assert(result.stored, 'contributed data stored');
    assertEqual(result.item.provenance, 'contributed', 'has contributed provenance');

    // Verify in store
    const items = store.list('org-1', 'user-1', { provenance: 'contributed' });
    assertEqual(items.length, 1, 'contributed item in store');

    // No payload
    const noPayload = await adapter.contribute('user-1', {});
    assert(!noPayload.stored, 'rejects empty payload');
}

// Production capture must resolve identity and use the verified recipient key.
{
    const keys = crypto.generateKeyPairSync('x25519');
    const store = new memberCapture.CaptureStore(tmpCapture);
    const request = { method: 'POST', path: '/submit', body: Buffer.from('private'),
        headers: {}, sessionUserId: 'forged' };
    const missingResolver = new memberCapture.IngressCapture({ store, orgId: 'org-prod', getUserKey: async () => keys.publicKey });
    assert(!(await missingResolver.evaluate(request)).captured, 'production capture requires a trusted identity resolver');
    const capture = new memberCapture.IngressCapture({ store, orgId: 'org-prod',
        resolveIdentity: async () => ({ userId: 'real-user', method: 'session' }),
        getUserKey: async (userId, orgId) => userId === 'real-user' && orgId === 'org-prod' ? keys.publicKey : null });
    const result = await capture.evaluate(request);
    assert(result.captured && result.item.userId === 'real-user', 'production capture uses resolved identity');
    const envelope = store.getPayload('org-prod', 'real-user', result.item.id);
    const n = envelope[0];
    const peer = crypto.createPublicKey({ key: envelope.subarray(1, 1+n), type: 'spki', format: 'der' });
    const secret = crypto.diffieHellman({ privateKey: keys.privateKey, publicKey: peer });
    const offset = n + 1;
    const key = crypto.hkdfSync('sha256', secret, envelope.subarray(offset, offset+16), Buffer.from('safebox-capture-v1'), 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, envelope.subarray(offset+16, offset+28));
    decipher.setAuthTag(envelope.subarray(offset+28, offset+44));
    assertEqual(Buffer.concat([decipher.update(envelope.subarray(offset+44)), decipher.final()]).toString(), 'private', 'recipient decrypts real X25519 capture');
    const contributed = new memberCapture.ContributedDataAdapter({ store, orgId: 'org-prod', getUserKey: async () => keys.publicKey });
    assert(!(await contributed.contribute('real-user', { payload: 'unapproved' })).stored, 'production contributions require authorization');
}

// ── CollaborativeFolder ─────────────────────────────────────────────────────

console.log('\nCollaborativeFolder:');
{
    const collab = new memberCapture.CollaborativeFolder({
        orgId: 'org-1',
        baseDir: fs.mkdtempSync(path.join(tmpBase, 'collab-')),
    });

    const folder = collab.create('project-alpha', ['user-1', 'user-2', 'user-3']);
    assertEqual(folder.participants, 3, 'folder has 3 participants');

    const participants = collab.getParticipants('project-alpha');
    assertEqual(participants.length, 3, 'getParticipants returns 3');
    assert(participants.includes('user-1'), 'includes user-1');

    collab.removeParticipant('project-alpha', 'user-2');
    const after = collab.getParticipants('project-alpha');
    assertEqual(after.length, 2, 'removeParticipant reduces count');
    assert(!after.includes('user-2'), 'user-2 removed');

    const notFound = collab.removeParticipant('nonexistent', 'user-1');
    assert(!notFound.removed, 'removeParticipant returns false for missing folder');
}

// ── HTTP handler ────────────────────────────────────────────────────────────

console.log('\ncreateHandler:');
{
    const store = new memberCapture.CaptureStore(tmpCapture);
    const handler = memberCapture.createHandler(store, null, null);

    // GET /capture/stats
    const stats = handler('GET', '/capture/stats', { orgId: 'org-1' });
    assertEqual(stats.status, 'ok', 'stats endpoint returns ok');

    // GET /capture/list
    const list = handler('GET', '/capture/list', { orgId: 'org-1', userId: 'user-1' });
    assertEqual(list.status, 'ok', 'list endpoint returns ok');

    // GET /capture/ingress-stats
    const iStats = handler('GET', '/capture/ingress-stats', {});
    assertEqual(iStats.status, 'ok', 'ingress-stats endpoint returns ok');

    // Missing fields
    const badList = handler('GET', '/capture/list', {});
    assertEqual(badList.status, 'error', 'rejects list without required fields');

    assertEqual(memberCapture.attributeRequest({ headers: { 'x-ocp-signature': 'forged', 'x-ocp-user-id': 'victim' } }), null, 'rejects unverified signature headers');
    assertEqual(handler('POST', '/capture/evaluate', { method: 'POST', path: '/test', sessionUserId: 'victim' })._http, 503, 'rejects untrusted ingress API');
    assertEqual(handler('GET', '/capture/ingress-stats', {}).data.configured, false, 'reports unconfigured capture');
    let badIdentity = false;
    try { store.list('org-1', '../victim'); } catch (_) { badIdentity = true; }
    assert(badIdentity, 'rejects noncanonical identity instead of aliasing');
    let badItem = false;
    try { store.getPayload('org-1', 'user-1', '../x'); } catch (_) { badItem = true; }
    assert(badItem, 'rejects invalid item ID');

    // Unknown endpoint
    const notFound = handler('GET', '/capture/unknown', {});
    assertEqual(notFound, null, 'returns null for unknown endpoint');
}

// ═══════════════════════════════════════════════════════════════════════════
// Cleanup
// ═══════════════════════════════════════════════════════════════════════════

fs.rmSync(tmpBase, { recursive: true, force: true });

// ── Summary ─────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════════════');
console.log(`  ${passed + failed} tests: ${passed} passed, ${failed} failed`);
console.log('══════════════════════════════════════════════════════════\n');

process.exit(failed > 0 ? 1 : 0);

})().catch(e => {
    console.error('Test runner error:', e);
    process.exit(2);
});
