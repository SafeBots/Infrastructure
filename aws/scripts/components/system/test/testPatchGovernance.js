'use strict';
// Run in the full system component after npm ci.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safebox-proposals-'));
    process.env.SAFEBOX_PATCH_PROPOSALS_DIR = path.join(dir, 'proposals');
    process.env.SAFEBOX_GOVERNANCE_KEYS = path.join(dir, 'keys.json');
    try {
        const ocp = require('../ocpVerify');
        const registry = require('../governanceKeys');
        const queue = require('../patchGovernance');
        const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
        const es = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const pq = ml_dsa65.keygen(crypto.randomBytes(32));
        const esUri = 'data:key/es256;base64,' + es.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        const pqUri = 'data:key/ml-dsa-65;base64,' + Buffer.from(pq.publicKey).toString('base64');
        const entry = publicKey => ({ publicKey, identity: 'signer-1', roles: ['admin'], addedBy: 'genesis', addedAt: new Date().toISOString() });
        fs.writeFileSync(process.env.SAFEBOX_GOVERNANCE_KEYS, JSON.stringify({ version: 2, keys: { es: entry(esUri), pq: entry(pqUri) }, thresholds: { system: { m: 1, n: 1 } } }));
        registry.load();
        const payload = { orgId: 'org-1', patchId: 'p1', diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n' };
        const id = await queue.submit('patch_deploy', payload);
        assert.equal(await queue.submit('patch_deploy', payload), id);
        assert.equal(queue.read(id).status, 'pending');
        const sign = (keys, stm) => {
            const claim = { ocp: 1, iss: 'test', sub: id, stm, key: keys.sort(), exp: Math.floor(Date.now()/1000)+60 };
            const bytes = Buffer.from(ocp.canonicalize(claim));
            claim.sig = claim.key.map(k => k === esUri
                ? crypto.sign('sha256', bytes, { key: es.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64')
                : Buffer.from(ml_dsa65.sign(bytes, pq.secretKey)).toString('base64'));
            return claim;
        };
        const stm = { type: 'patch_deploy', proposalId: id, payloadHash: queue.digest(payload) };
        const classicalOnly = sign([esUri], stm);
        assert.equal((await ocp.verifyThreshold(classicalOnly, 1, registry.getTrustedKeys(), registry.getIdentityMap(), { hybrid: true })).ok, false);
        await assert.rejects(queue.approve(id, classicalOnly));
        await assert.rejects(queue.approve(id, sign([esUri, pqUri], { ...stm, payloadHash: 'wrong' })));
        const both = sign([esUri, pqUri], stm);
        assert.equal((await ocp.verifyThreshold(both, 2, registry.getTrustedKeys(), registry.getIdentityMap(), { hybrid: true })).ok, false);
        assert.equal((await queue.approve(id, both)).status, 'approved');
        await assert.rejects(queue.approve(id, both));
        const noDiff = await queue.submit('patch_deploy', { ...payload, patchId: 'p2', diff: null });
        await assert.rejects(queue.approve(noDiff, both));
        console.log('Patch governance and hybrid quorum regression checks passed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
