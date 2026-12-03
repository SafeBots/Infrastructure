#!/usr/bin/env node
// test/testProxyAndCallsite.js
//
// End-to-end tests for:
//   - Query proxy engine (call-site enforcement, DDL blocking, rate limiting, shape validation)
//   - Anomaly engine (5 detection algorithms, training, thresholds)
//   - File proxy (rate limiting, type blocking, path ACLs, anomaly detection)
//   - Egress proxy (domain allowlist, auth-rewriting, rate limiting)
//   - Call-site injectors (PHP, Node.js — Ruby requires Ruby runtime)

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

const tmpDir = path.join(os.tmpdir(), `proxy-test-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });

// ══════════════════════════════════════════════════════════════════════════
// 1. QUERY PROXY ENGINE
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Query Proxy Engine ===');

const { QueryProxyEngine, extractCallSiteIndex, classifyQuery, CallSiteMap } = require('../queryProxy');

test('extractCallSiteIndex: extracts index from SQL comment', () => {
    const result = extractCallSiteIndex('/* _sb:42 */ SELECT id FROM users');
    assert(result.index === 42, `expected 42, got ${result.index}`);
    assert(result.sql === 'SELECT id FROM users', `sql mismatch: ${result.sql}`);
});

test('extractCallSiteIndex: returns null for no comment', () => {
    const result = extractCallSiteIndex('SELECT id FROM users');
    assert(result.index === null, 'should return null');
});

test('extractCallSiteIndex: handles index -1 (unknown)', () => {
    const result = extractCallSiteIndex('/* _sb:-1 */ SELECT * FROM users');
    assert(result.index === -1, `expected -1, got ${result.index}`);
});

test('classifyQuery: SELECT with table', () => {
    const result = classifyQuery('SELECT id, name FROM users WHERE id = 1');
    assert(result.type === 'SELECT', `type: ${result.type}`);
    assert(result.table === 'users', `table: ${result.table}`);
    assert(result.isDDL === false, 'should not be DDL');
});

test('classifyQuery: INSERT', () => {
    const result = classifyQuery('INSERT INTO users (name) VALUES ("test")');
    assert(result.type === 'INSERT', `type: ${result.type}`);
    assert(result.table === 'users', `table: ${result.table}`);
});

test('classifyQuery: DDL blocked', () => {
    const result = classifyQuery('DROP TABLE users');
    assert(result.isDDL === true, 'should be DDL');
    assert(result.type === 'DDL', `type: ${result.type}`);
});

test('classifyQuery: transaction passthrough', () => {
    const result = classifyQuery('BEGIN');
    assert(result.isTransaction === true, 'should be transaction');
});

const engine = new QueryProxyEngine({ requireCallSiteIndex: true, blockDDL: true, defaultRateLimit: 100 });

engine.loadCallSiteMap({
    '0': { file: 'Users/handler.php', line: 42, table: 'users', columns: ['id', 'name', 'email'], type: 'SELECT' },
    '1': { file: 'Users/handler.php', line: 87, table: 'users', columns: ['name'], type: 'UPDATE' },
    '2': { file: 'Streams/fetch.php', line: 118, table: 'streams', type: 'SELECT' },
});

test('allows valid call-site with correct shape', () => {
    const result = engine.evaluate('/* _sb:0 */ SELECT id, name FROM users WHERE id = 1', 'org-alpha', 'sess-1');
    assert(result.allow === true, `should allow, got: ${result.reason}`);
});

test('blocks DDL', () => {
    const result = engine.evaluate('/* _sb:0 */ DROP TABLE users', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block DDL');
    assert(result.reason === 'DDL_BLOCKED', `reason: ${result.reason}`);
});

test('blocks missing call-site index', () => {
    const result = engine.evaluate('SELECT * FROM users', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block');
    assert(result.reason === 'NO_INDEX', `reason: ${result.reason}`);
});

test('blocks unknown call-site (index -1)', () => {
    const result = engine.evaluate('/* _sb:-1 */ SELECT * FROM users', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block');
    assert(result.reason === 'UNKNOWN_CALLSITE', `reason: ${result.reason}`);
});

test('blocks invalid index (out of range)', () => {
    const result = engine.evaluate('/* _sb:999 */ SELECT * FROM users', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block');
    assert(result.reason === 'INVALID_INDEX', `reason: ${result.reason}`);
});

test('blocks table mismatch', () => {
    const result = engine.evaluate('/* _sb:0 */ SELECT id FROM sessions WHERE id = 1', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block');
    assert(result.reason === 'SHAPE_MISMATCH', `reason: ${result.reason}`);
});

test('blocks type mismatch', () => {
    const result = engine.evaluate('/* _sb:0 */ DELETE FROM users WHERE id = 1', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block');
    assert(result.reason === 'SHAPE_MISMATCH', `reason: ${result.reason}`);
});

test('blocks extra columns', () => {
    const result = engine.evaluate('/* _sb:0 */ SELECT id, name, email, password_hash FROM users WHERE id = 1', 'org-alpha', 'sess-1');
    assert(result.allow === false, 'should block');
    assert(result.reason === 'SHAPE_MISMATCH', `reason: ${result.reason}`);
    assert(result.detail.includes('password_hash'), `detail should mention password_hash: ${result.detail}`);
});

test('allows transaction control', () => {
    const result = engine.evaluate('BEGIN', 'org-alpha', 'sess-1');
    assert(result.allow === true, 'should allow BEGIN');
});

test('suspend and resume org', () => {
    engine.suspend('org-beta');
    const r1 = engine.evaluate('/* _sb:0 */ SELECT id FROM users', 'org-beta', 'sess-1');
    assert(r1.allow === false, 'should block suspended org');
    assert(r1.reason === 'SUSPENDED', `reason: ${r1.reason}`);

    engine.resume('org-beta');
    const r2 = engine.evaluate('/* _sb:0 */ SELECT id, name FROM users WHERE id = 1', 'org-beta', 'sess-1');
    assert(r2.allow === true, 'should allow after resume');
});

test('stats are tracked', () => {
    const stats = engine.getStats();
    assert(stats.total > 0, 'should have total');
    assert(stats.ddlBlocked > 0, 'should have ddlBlocked');
    assert(stats.noIndex > 0, 'should have noIndex');
});

// ══════════════════════════════════════════════════════════════════════════
// 2. ANOMALY ENGINE
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Anomaly Engine ===');

const { AnomalyEngine } = require('../anomalyEngine');

test('thresholds are randomized within ranges', () => {
    const e1 = new AnomalyEngine({ training: false, kMin: 2, kMax: 8 });
    const e2 = new AnomalyEngine({ training: false, kMin: 2, kMax: 8 });
    // Thresholds should be in range
    assert(e1.thresholds.lindyColdDays >= 30 && e1.thresholds.lindyColdDays <= 120, 'lindyColdDays in range');
    assert(e1.thresholds.coveragePercent >= 1 && e1.thresholds.coveragePercent <= 5, 'coveragePercent in range');
    // Two instances should (almost certainly) have different values
    const same = e1.thresholds.lindyColdDays === e2.thresholds.lindyColdDays &&
                 e1.thresholds.coveragePercent === e2.thresholds.coveragePercent;
    // This can theoretically fail but is astronomically unlikely with crypto random
    assert(!same, 'two engines should have different randomized thresholds');
});

test('training mode does not trigger', () => {
    const ae = new AnomalyEngine({ training: true });
    const result = ae.check({
        table: 'users',
        type: 'SELECT',
        columns: ['id'],
        callSiteIndex: 0,
        orgId: 'org-a',
        sessionId: 'sess-1',
        sql: 'SELECT id FROM users WHERE id = 99999999',
    });
    assert(result.ok === true, 'training mode should not trigger');
});

test('getThresholdInfo returns ranges not values', () => {
    const ae = new AnomalyEngine({ training: false });
    const info = ae.getThresholdInfo();
    assert(info.lindyColdDays.min === 30, 'should show min');
    assert(info.lindyColdDays.max === 120, 'should show max');
    assert(info.lindyColdDays.note, 'should have note about memory-only');
});

test('sequential scan detection catches monotonic offsets', () => {
    const ae = new AnomalyEngine({ training: false });
    // Force a low threshold for testing
    ae.thresholds.sequentialRunLength = 3;

    let triggered = false;
    for (let i = 0; i < 10; i++) {
        const result = ae.check({
            table: 'users',
            type: 'SELECT',
            callSiteIndex: 0,
            orgId: 'org-a',
            sessionId: 'seq-test',
            sql: `SELECT * FROM users LIMIT 100 OFFSET ${i * 100}`,
        });
        if (!result.ok && result.trigger.includes('SEQUENTIAL_SCAN')) {
            triggered = true;
            break;
        }
    }
    assert(triggered, 'should detect sequential scan pattern');
});

// ══════════════════════════════════════════════════════════════════════════
// 3. FILE PROXY
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== File Proxy ===');

const { FileProxyEngine, isBlockedFileType } = require('../fileProxy');

test('blocks .php extension', () => {
    const result = isBlockedFileType('/uploads/evil.php');
    assert(result.blocked === true, 'should block .php');
});

test('blocks .env filename', () => {
    const result = isBlockedFileType('/config/.env');
    assert(result.blocked === true, 'should block .env');
});

test('allows .jpg extension', () => {
    const result = isBlockedFileType('/uploads/photo.jpg');
    assert(result.blocked === false, 'should allow .jpg');
});

const fileEngine = new FileProxyEngine({ training: false, rateLimits: { maxReadsPerSecond: 10 } });
fileEngine.pathACL.setACL('org-alpha', ['/uploads/', '/data/'], ['/etc/', '/var/lib/mysql/']);

test('allows read from allowed path', () => {
    const result = fileEngine.evaluate('read', '/uploads/photo.jpg', 'org-alpha', 1024);
    assert(result.allow === true, `should allow, got: ${result.reason}`);
});

test('blocks read from denied path', () => {
    const result = fileEngine.evaluate('read', '/etc/passwd', 'org-alpha', 100);
    assert(result.allow === false, 'should block /etc/');
    assert(result.reason === 'ACL_DENIED', `reason: ${result.reason}`);
});

test('blocks read from path not in allowed list', () => {
    const result = fileEngine.evaluate('read', '/var/www/secret.txt', 'org-alpha', 100);
    assert(result.allow === false, 'should block');
    assert(result.reason === 'ACL_DENIED', `reason: ${result.reason}`);
});

test('rate limits rapid reads', () => {
    const fe = new FileProxyEngine({ training: false, rateLimits: { maxReadsPerSecond: 3 } });
    for (let i = 0; i < 3; i++) {
        fe.evaluate('read', `/uploads/file${i}.jpg`, 'org-rate', 1024);
    }
    const result = fe.evaluate('read', '/uploads/file4.jpg', 'org-rate', 1024);
    assert(result.allow === false, 'should rate limit');
    assert(result.reason === 'RATE_LIMITED', `reason: ${result.reason}`);
});

test('blocks large file reads', () => {
    const fe = new FileProxyEngine({ training: false, rateLimits: { maxReadsPerSecond: 999, maxBytesPerSecond: 999999999 } });
    const result = fe.evaluate('read', '/uploads/huge.bin', 'org-large', 200 * 1024 * 1024);
    assert(result.allow === false, 'should block 200MB read');
    assert(result.reason === 'ANOMALY_LARGE_READ', `reason: ${result.reason}`);
});

// ══════════════════════════════════════════════════════════════════════════
// 4. EGRESS PROXY
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Egress Proxy ===');

const { EgressProxyEngine } = require('../egressProxy');

const egressEngine = new EgressProxyEngine({ training: false });
egressEngine.allowlist.loadFromObject({
    'api.telegram.org': { rateLimit: 30 },
    'api.stripe.com': { rateLimit: 60, allowedMethods: ['POST'] },
    '*.sendgrid.net': { rateLimit: 100 },
});
egressEngine.bearerMap.loadFromObject({
    'sb_bearer_telegram_123': { credentialName: 'telegram-bot', orgId: 'org-alpha', hostname: 'api.telegram.org', service: 'telegram' },
    'sb_bearer_stripe_456': { credentialName: 'stripe-secret', orgId: 'org-alpha', hostname: 'api.stripe.com', service: 'stripe' },
});

test('allows request to allowlisted domain', () => {
    const result = egressEngine.evaluate({
        method: 'POST',
        hostname: 'api.telegram.org',
        pathname: '/bot123/sendMessage',
        orgId: 'org-alpha', bodySize: 0,
    });
    assert(result.allow === true, `should allow, got: ${result.reason}`);
});

test('blocks request to non-allowlisted domain', () => {
    const result = egressEngine.evaluate({
        method: 'GET',
        hostname: 'evil.com',
        pathname: '/exfiltrate',
        orgId: 'org-alpha', bodySize: 0,
    });
    assert(result.allow === false, 'should block');
    assert(result.reason === 'DOMAIN_BLOCKED', `reason: ${result.reason}`);
});

test('blocks disallowed method', () => {
    const result = egressEngine.evaluate({
        method: 'GET',
        hostname: 'api.stripe.com',
        pathname: '/v1/charges',
        orgId: 'org-alpha', bodySize: 0,
    });
    assert(result.allow === false, 'should block GET to stripe');
    assert(result.reason === 'METHOD_BLOCKED', `reason: ${result.reason}`);
});

test('allows wildcard domain match', () => {
    const result = egressEngine.evaluate({
        method: 'POST',
        hostname: 'api.sendgrid.net',
        pathname: '/v3/mail/send',
        orgId: 'org-alpha', bodySize: 0,
    });
    assert(result.allow === true, `should allow wildcard, got: ${result.reason}`);
});

test('rewrites bearer token to credential mapping', () => {
    const result = egressEngine.evaluate({
        method: 'POST',
        hostname: 'api.telegram.org',
        pathname: '/bot/sendMessage',
        headers: { authorization: 'Bearer sb_bearer_telegram_123' },
        orgId: 'org-alpha', bodySize: 0,
    });
    assert(result.allow === true, 'should allow');
    assert(result.rewrittenAuth, 'should have rewrittenAuth');
    assert(result.rewrittenAuth.credentialName === 'telegram-bot', `credential: ${result.rewrittenAuth.credentialName}`);
    assert(result.rewrittenAuth.service === 'telegram', `service: ${result.rewrittenAuth.service}`);
});

test('no rewrite for unknown bearer', () => {
    const result = egressEngine.evaluate({
        method: 'POST',
        hostname: 'api.telegram.org',
        pathname: '/bot/sendMessage',
        headers: { authorization: 'Bearer unknown_token' },
        orgId: 'org-alpha', bodySize: 0,
    });
    assert(result.allow === true, 'should allow');
    assert(!result.rewrittenAuth, 'should not rewrite unknown bearer');
});

test('rate limits per domain per org', () => {
    const re = new EgressProxyEngine({ training: false });
    re.allowlist.addDomain('api.test.com', { rateLimit: 3 });

    for (let i = 0; i < 3; i++) {
        re.evaluate({ method: 'GET', hostname: 'api.test.com', pathname: '/', orgId: 'org-rl', bodySize: 0 });
    }
    const result = re.evaluate({ method: 'GET', hostname: 'api.test.com', pathname: '/', orgId: 'org-rl', bodySize: 0 });
    assert(result.allow === false, 'should rate limit');
    assert(result.reason === 'RATE_LIMITED', `reason: ${result.reason}`);
});

test('egress stats tracked', () => {
    const stats = egressEngine.getStats();
    assert(stats.total > 0, 'should have total');
    assert(stats.allowed > 0, 'should have allowed');
    assert(stats.authRewritten > 0, 'should have authRewritten');
});

// ══════════════════════════════════════════════════════════════════════════
// 5. NODE.JS CALL-SITE INJECTOR
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Node.js Call-Site Injector ===');

const nodeInjectorPath = path.resolve(__dirname, '..', '..', '..', '..', '..', 'callsite', 'node', 'safebox-callsite-injector');
const nodeInjector = require(nodeInjectorPath);

test('tagSql prepends call-site comment', () => {
    const tagged = nodeInjector.tagSql('SELECT * FROM users');
    assert(tagged.startsWith('/* _sb:'), `should start with comment: ${tagged}`);
    assert(tagged.includes('SELECT * FROM users'), 'should contain original SQL');
});

test('index is -2 when no map loaded', () => {
    const index = nodeInjector.getCallSiteIndex();
    assert(index === -2, `should be -2 (no map), got ${index}`);
});

// ══════════════════════════════════════════════════════════════════════════
// 6. PHP CALL-SITE ANALYZER
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== PHP Call-Site Analyzer ===');

// Create a test PHP directory
const phpTestDir = path.join(tmpDir, 'php-app');
fs.mkdirSync(path.join(phpTestDir, 'handlers'), { recursive: true });

fs.writeFileSync(path.join(phpTestDir, 'handlers', 'users.php'), `<?php
$pdo = new PDO("mysql:host=localhost");
$stmt = $pdo->prepare("SELECT id, name, email FROM users WHERE id = ?");
$stmt->execute([$userId]);

$pdo->query("INSERT INTO audit_log (action, user_id) VALUES ('login', 1)");

$result = $pdo->exec("UPDATE users SET last_login = NOW() WHERE id = 1");
`);

fs.writeFileSync(path.join(phpTestDir, 'handlers', 'streams.php'), `<?php
$db = Db::connect();
$rows = $db->select("*", "streams")->where("publisherId = ?", $pubId)->execute();
`);

test('PHP analyzer finds call sites', () => {
    const { execFileSync } = require('child_process');
    const mapPath = path.join(tmpDir, 'php-callsite-map.json');

    execFileSync(process.execPath, [
        path.resolve(__dirname, '..', '..', '..', '..', '..', 'callsite', 'php', 'analyze-callsites.js'),
        phpTestDir,
        '--output', mapPath
    ], { stdio: 'pipe' });

    assert(fs.existsSync(mapPath), 'map should be created');
    const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const entries = Object.keys(map).length;
    assert(entries >= 3, `should find at least 3 call sites, got ${entries}`);

    // Check that at least one entry has table and type
    const hasTable = Object.values(map).some(e => e.table);
    assert(hasTable, 'at least one entry should have a table name');
});

// ══════════════════════════════════════════════════════════════════════════
// 7. RUBY CALL-SITE ANALYZER
// ══════════════════════════════════════════════════════════════════════════

console.log('\n=== Ruby Call-Site Analyzer ===');

const rubyTestDir = path.join(tmpDir, 'ruby-app');
fs.mkdirSync(path.join(rubyTestDir, 'app', 'models'), { recursive: true });
fs.mkdirSync(path.join(rubyTestDir, 'app', 'controllers'), { recursive: true });

fs.writeFileSync(path.join(rubyTestDir, 'app', 'models', 'user.rb'), `
class User < ApplicationRecord
  has_many :posts

  def self.active_users
    where(active: true).order(:name)
  end

  def recent_posts
    posts.where("created_at > ?", 1.week.ago).pluck(:title, :created_at)
  end
end
`);

fs.writeFileSync(path.join(rubyTestDir, 'app', 'controllers', 'users_controller.rb'), `
class UsersController < ApplicationController
  def index
    @users = User.where(active: true).limit(50)
  end

  def show
    @user = User.find(params[:id])
    @posts = @user.posts.includes(:comments)
  end

  def destroy
    User.find(params[:id]).destroy
    ActiveRecord::Base.connection.execute("DELETE FROM sessions WHERE user_id = \#{params[:id]}")
  end
end
`);

test('Ruby analyzer finds call sites', () => {
    const { execFileSync } = require('child_process');
    const mapPath = path.join(tmpDir, 'ruby-callsite-map.json');

    execFileSync(process.execPath, [
        path.resolve(__dirname, '..', '..', '..', '..', '..', 'callsite', 'ruby', 'analyze-callsites.js'),
        rubyTestDir,
        '--output', mapPath
    ], { stdio: 'pipe' });

    assert(fs.existsSync(mapPath), 'map should be created');
    const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const entries = Object.keys(map).length;
    assert(entries >= 5, `should find at least 5 Ruby call sites, got ${entries}`);

    // Check that model-derived table names work
    const userEntries = Object.values(map).filter(e => e.table === 'users');
    assert(userEntries.length >= 1, 'should infer "users" table from User model');
});

// ══════════════════════════════════════════════════════════════════════════
// Cleanup
// ══════════════════════════════════════════════════════════════════════════

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
