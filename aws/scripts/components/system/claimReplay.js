// Persistent, exclusive one-time authorization consumption. Fail closed.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ocp = require('./ocpVerify');
const tenant = process.env.SAFEBOX_TENANT;
if (tenant && !/^[a-zA-Z0-9_-]+$/.test(tenant)) throw new Error('invalid tenant identity');
const DIR = process.env.SAFEBOX_CLAIM_REPLAY_DIR || (tenant
    ? path.join('/var/lib/safebox/tenants', tenant, 'used-claims')
    : '/var/lib/safebox/governance/used-claims');
function consume(claim) {
    const { sig, ...unsigned } = claim;
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(claim.exp) || claim.exp <= now || claim.exp > now + 86400)
        throw new Error('authorization must expire within 24 hours');
    const hash = crypto.createHash('sha256').update(ocp.canonicalize({ ...unsigned, key: [...claim.key].sort() })).digest('hex');
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    // Keep a full week of expired records as a clock-rollback safety margin.
    // If persistent state fills up, refuse new authorizations, not old records.
    const records = fs.readdirSync(DIR);
    let retained = 0;
    for (const name of records) {
        const match = /^(\d+)-[0-9a-f]{64}$/.exec(name);
        if (match && Number(match[1]) < now - 7 * 86400) {
            try { fs.unlinkSync(path.join(DIR, name)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        } else retained++;
    }
    if (retained >= 100000) throw Error('authorization replay store full');
    const filename = path.join(DIR, `${claim.exp}-${hash}`);
    const fd = fs.openSync(filename, 'wx', 0o600);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const dirFd = fs.openSync(DIR, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}
module.exports = { consume };
