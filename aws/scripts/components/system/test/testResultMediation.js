'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { QueryProxyEngine } = require('../queryProxy');
const { AnomalyEngine } = require('../anomalyEngine');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safebox-result-'));
const sql = '/* _sb:0 */ SELECT id FROM users WHERE id = 1';
const map = { '0': { table: 'users', type: 'SELECT', columns: ['id'] } };
let n = 0;
async function test(name, fn) { await fn(); console.log('PASS', name); n++; }
(async () => {
    const anomaly = new AnomalyEngine();
    anomaly.thresholds.coveragePercent = 5;
    anomaly.thresholds.breadthDepthRatio = 100;
    const file = path.join(dir, 'policy.json');
    const engine = new QueryProxyEngine({ anomalyEngine: anomaly, requireOrgMap: true, suspendOnAnomaly: true, stateFile: file });
    await test('unknown tenant denied before reader runs', async () => {
        let called = false;
        const r = await engine.executeRead(sql, 'other', 's', async () => { called = true; });
        assert.equal(r.allow, false); assert.equal(called, false);
    });
    await test('tenant maps persist and are isolated', async () => {
        engine.loadCallSiteMap(map, 'a');
        const restored = new QueryProxyEngine({ requireOrgMap: true, stateFile: file });
        assert.equal(restored.evaluate(sql, 'a', 's').allow, true);
        assert.equal(restored.evaluate(sql, 'other', 's').allow, false);
        assert.throws(() => engine.loadCallSiteMap({ '01': map['0'] }, 'a'), /invalid/);
    });
    await test('no results released without valid telemetry', async () => {
        const r = await engine.executeRead(sql, 'a', 's', async () => ({ rows: [{id:1}], rowIds: [], columns:['id'], tableRows:100 }));
        assert.equal(r.reason, 'INVALID_RESULT_TELEMETRY'); assert.equal(r.rows, undefined);
    });
    await test('valid small result is released', async () => {
        const r = await engine.executeRead(sql, 'a', 's', async () => ({ rows:[{id:1}], rowIds:[1], columns:['id'], tableRows:100 }));
        assert.deepEqual(r, {allow:true, rows:[{id:1}]});
    });
    await test('coverage violation withholds results and persists suspension', async () => {
        const r = await engine.executeRead(sql, 'a', 's', async () => ({ rows:[2,3,4,5,6].map(id=>({id})), rowIds:[2,3,4,5,6], columns:['id'], tableRows:100 }));
        assert.equal(r.allow, false); assert.match(r.detail, /COVERAGE_DETECTION/); assert.equal(r.rows, undefined);
        const restored = new QueryProxyEngine({ requireOrgMap: true, stateFile: file });
        assert.equal(restored.evaluate(sql, 'a', 's').reason, 'SUSPENDED');
        restored.resume('a');
        assert.equal(new QueryProxyEngine({ requireOrgMap: true, stateFile: file }).evaluate(sql, 'a', 's').allow, true);
    });
    await test('training cannot release buffered results', async () => {
        const e = new QueryProxyEngine({anomalyEngine:new AnomalyEngine({training:true})});
        const r = await e.executeRead(sql, 'a', 's', async () => { throw Error('must not run'); });
        assert.equal(r.reason,'TRUSTED_READER_REQUIRED');
    });
    console.log(`${n}/${n} passed`);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
