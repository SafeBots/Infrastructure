'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AnomalyEngine } = require('../anomalyEngine');
const { FileProxyEngine } = require('../fileProxy');
const { EgressProxyEngine } = require('../egressProxy');
const { startTCPProxy, QueryProxyEngine } = require('../queryProxy');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hardening-'));
let n = 0;
function test(name, fn) { fn(); ++n; console.log('PASS', name); }
const query = { orgId: 'a', sessionId: 's', table: 'users', sql: 'SELECT id FROM users WHERE id = 42', type: 'SELECT', columns: ['id'] };
try {
    test('default mode does not silently train', () => assert.equal(new AnomalyEngine().training, false));
    test('trusted pluggable detector', () => {
        const e = new AnomalyEngine({ detectors: [() => ({ type: 'CUSTOM', severity: 'high' })] });
        assert.equal(e.check(query).trigger, 'CUSTOM');
    });
    test('detector failure fails closed', () => {
        const e = new AnomalyEngine({ detectors: [() => { throw Error('bad plugin'); }] });
        assert.equal(e.check(query).trigger, 'DETECTOR_FAILURE');
    });
    test('table state isolated by organization', () => {
        const e = new AnomalyEngine(); e.check(query); e.check({ ...query, orgId: 'b' });
        assert.notEqual(e.getTable('users', 'a'), e.getTable('users', 'b'));
    });
    test('cold-data timestamps survive restart without persisting thresholds', () => {
        const stateFile = path.join(dir, 'baseline.json');
        const e = new AnomalyEngine({ stateFile }); e.check(query); e.checkpoint();
        const restored = new AnomalyEngine({ stateFile });
        assert.ok(restored.getTable('users', 'a').rowRangeAccess.has(0));
        assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('threshold'));
    });
    test('coverage uses unique observed rows rather than query count', () => {
        const e = new AnomalyEngine(); e.thresholds.coveragePercent = 5;
        for (let i=0;i<20;i++) assert.equal(e.check({ ...query, rowIds: [1], tableRows: 100 }).ok, true);
        assert.equal(e.check({ ...query, rowIds: [2,3,4,5,6], tableRows: 100 }).trigger, 'COVERAGE_DETECTION');
    });
    test('missing row telemetry is disclosed', () => {
        const e = new AnomalyEngine(); e.check(query); assert.equal(e.getThresholdInfo().telemetry.coverageObservations, 0);
    });
    test('legacy MySQL transport disabled by default', () => assert.throws(() => startTCPProxy({}), /experimental/));
    test('explicit query columns required', () => {
        const e = new QueryProxyEngine(); e.loadCallSiteMap({ '0': { table: 'users', type: 'SELECT', columns: ['id'] } });
        assert.equal(e.evaluate('/* _sb:0 */ SELECT * FROM users', 'a','s').allow, false);
    });
    test('file ACL denies missing policy, noncanonical paths and prefix collisions', () => {
        const e = new FileProxyEngine({ requireACL: true });
        assert.equal(e.evaluate('read', '/data/a.jpg', 'a', 1).allow, false);
        e.pathACL.setACL('a', ['/data'], []);
        assert.equal(e.evaluate('read', '/data/a.jpg', 'a', 1).allow, true);
        assert.equal(e.evaluate('read', '/data/../etc/passwd', 'a', 1).allow, false);
        assert.equal(e.evaluate('read', '/data-other/a.jpg', 'a', 1).allow, false);
    });
    test('egress bearer must belong to requesting org', () => {
        const e = new EgressProxyEngine(); e.allowlist.addDomain('example.org', {});
        e.bearerMap.add('sb_bearer_x', { orgId: 'a', hostname: 'example.org' });
        assert.equal(e.evaluate({ orgId: 'b', hostname: 'example.org', method: 'GET', bodySize: 0, headers: {authorization:'Bearer sb_bearer_x'} }).reason, 'BEARER_SCOPE_DENIED');
    });
    test('signed authorization cannot be reused after first consumption', () => {
        process.env.SAFEBOX_CLAIM_REPLAY_DIR = path.join(dir, 'replay');
        const replay = require('../claimReplay');
        const claim = { ocp:1, exp: Math.floor(Date.now()/1000)+60, key:['a'], sig:['b'], stm:{ operation:'test' } };
        replay.consume(claim); assert.throws(() => replay.consume({...claim, sig:['c']}), /EEXIST/);
    });
    console.log(`${n}/${n} passed`);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
