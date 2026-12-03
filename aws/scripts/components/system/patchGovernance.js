// Durable unsigned patch proposals. Only a verified governance claim may approve.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ocp = require('./ocpVerify');
const registry = require('./governanceKeys');
const DIR = process.env.SAFEBOX_PATCH_PROPOSALS_DIR || '/var/lib/safebox/governance/patch-proposals';
const ID = /^[a-f0-9]{64}$/;
function digest(value) { return crypto.createHash('sha256').update(ocp.canonicalize(value)).digest('hex'); }
function filename(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('invalid proposal ID');
    return path.join(DIR, id + '.json');
}
function save(record, exclusive) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const dest = filename(record.id);
    const tmp = dest + '.' + crypto.randomBytes(12).toString('hex');
    try {
        fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
        if (exclusive) fs.linkSync(tmp, dest); else fs.renameSync(tmp, dest);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function read(id) {
    try { return JSON.parse(fs.readFileSync(filename(id), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function submit(type, payload) {
    if (type !== 'patch_deploy' || !payload || !payload.orgId || !payload.patchId)
        throw new Error('invalid patch proposal');
    // Findings without an actual diff may be reviewed, but never approved for deployment.
    const id = digest({ type, payload });
    const record = { id, type, payload, status: 'pending', createdAt: Date.now() };
    try { save(record, true); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    return id;
}
async function approve(id, claim) {
    const record = read(id);
    if (!record || record.status !== 'pending') throw new Error('proposal not pending');
    if (typeof record.payload.diff !== 'string' || !record.payload.diff.trim())
        throw new Error('no actual patch diff to approve');
    const expected = { type: 'patch_deploy', proposalId: id, payloadHash: digest(record.payload) };
    if (!claim || !claim.stm || ocp.canonicalize(claim.stm) !== ocp.canonicalize(expected))
        throw new Error('claim does not bind this proposal and payload');
    if (!Number.isSafeInteger(claim.exp) || claim.exp <= Math.floor(Date.now()/1000))
        throw new Error('claim requires a future expiration');
    const result = await ocp.verifyThreshold(claim, registry.getThreshold('patch_deploy').m,
        registry.getTrustedKeys(), registry.getIdentityMap(), { hybrid: true });
    if (!result.ok) throw new Error(result.message || result.code);
    // Re-read after asynchronous signature checks; never silently overwrite an approval.
    const current = read(id);
    if (!current || current.status !== 'pending' || digest(current.payload) !== expected.payloadHash)
        throw new Error('proposal changed during verification');
    const approved = { ...current, status: 'approved', approvedAt: Date.now(), claim };
    save(approved, false);
    return approved;
}
async function handle(method, pathname, body) {
    if (method === 'GET' && pathname === '/selfpatch/proposals') {
        if (!fs.existsSync(DIR)) return { status: 'ok', data: [] };
        const ids = fs.readdirSync(DIR).filter(f => ID.test(f.slice(0,-5)) && f.endsWith('.json'));
        return { status: 'ok', data: ids.map(f => read(f.slice(0,-5))).filter(Boolean) };
    }
    if (method === 'POST' && pathname === '/selfpatch/proposals/approve') {
        try { return { status: 'ok', data: await approve(body && body.proposalId, body && body.ocpClaim) }; }
        catch (e) { return { status: 'error', code: 'PROPOSAL_REJECTED', message: e.message, _http: 403 }; }
    }
    return null;
}
module.exports = { submit, approve, read, handle, digest };
