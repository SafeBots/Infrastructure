// /opt/safebox/system/auditorAccountability.js
//
// Network-wide auditor blacklisting after a malicious forensic verdict.
// Every deployment record carries the signatures of the auditors who
// approved it. When a forensic verdict is malicious, those auditor keys
// are blacklisted on every org across the network.
//
// A rogue auditor group gets one chance. The platform enforces a minimum
// M and requires that no single entity holds more than one key in a quorum.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_BLACKLIST_PATH = '/var/lib/safenet/auditor-blacklist.json';

// ── Blacklist management ─────────────────────────────────────────────────

/**
 * Load the current blacklist from disk.
 *
 * @param {string} blacklistPath
 * @returns {{ keys: object[], lastUpdated: string }}
 */
function loadBlacklist(blacklistPath) {
    const p = blacklistPath || DEFAULT_BLACKLIST_PATH;
    try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        if (e.code === 'ENOENT') {
            return { keys: [], lastUpdated: null };
        }
        throw e;
    }
}

/**
 * Save the blacklist to disk.
 *
 * @param {object} blacklist
 * @param {string} blacklistPath
 */
function saveBlacklist(blacklist, blacklistPath) {
    const p = blacklistPath || DEFAULT_BLACKLIST_PATH;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    blacklist.lastUpdated = new Date().toISOString();
    fs.writeFileSync(p, JSON.stringify(blacklist, null, 2) + '\n', { mode: 0o644 });
}

/**
 * Blacklist auditor keys after a malicious verdict. The blacklisting
 * is network-wide — it applies to every org, not just the offending one.
 *
 * @param {object} options
 * @param {string[]} options.auditorKeys     Key URIs or hex public keys of the auditors who signed the deployment
 * @param {string}   options.incidentId      The incident that triggered the blacklisting
 * @param {string}   options.orgId           The org whose deployment was malicious
 * @param {string}   options.reason          Human-readable reason
 * @param {string}   options.operatorSig     Operator M-of-N signature authorizing the blacklisting
 * @param {string}   options.blacklistPath   Path to the blacklist file (default: /var/lib/safenet/auditor-blacklist.json)
 * @returns {{ blacklisted: string[], alreadyBlacklisted: string[] }}
 */
function blacklistAuditors(options) {
    const { auditorKeys, incidentId, orgId, reason, operatorSig, blacklistPath } = options;

    if (!Array.isArray(auditorKeys) || auditorKeys.length === 0) {
        throw new Error('auditorKeys must be a non-empty array');
    }
    if (!incidentId) throw new Error('incidentId required');
    if (!operatorSig) throw new Error('operatorSig required (operator M-of-N authorization)');

    const blacklist = loadBlacklist(blacklistPath);
    const existingKeys = new Set(blacklist.keys.map(k => k.key));

    const blacklisted = [];
    const alreadyBlacklisted = [];

    for (const key of auditorKeys) {
        if (existingKeys.has(key)) {
            alreadyBlacklisted.push(key);
            continue;
        }

        blacklist.keys.push({
            key,
            incidentId,
            orgId,
            reason,
            blacklistedAt: new Date().toISOString(),
            operatorSig,
        });
        blacklisted.push(key);
    }

    if (blacklisted.length > 0) {
        saveBlacklist(blacklist, blacklistPath);
    }

    return { blacklisted, alreadyBlacklisted };
}

/**
 * Check whether an auditor key is blacklisted.
 *
 * @param {string} key            Key URI or hex public key
 * @param {string} blacklistPath
 * @returns {{ blacklisted: boolean, entry: object|null }}
 */
function isBlacklisted(key, blacklistPath) {
    const blacklist = loadBlacklist(blacklistPath);
    const entry = blacklist.keys.find(k => k.key === key);
    return { blacklisted: !!entry, entry: entry || null };
}

/**
 * Validate a deployment's auditor signatures against the blacklist.
 * Rejects the deployment if any signing auditor is blacklisted.
 *
 * @param {string[]} auditorKeys   Keys that signed the deployment
 * @param {string}   blacklistPath
 * @returns {{ valid: boolean, blacklistedKeys: object[] }}
 */
function validateDeploymentAuditors(auditorKeys, blacklistPath) {
    const blacklist = loadBlacklist(blacklistPath);
    const blacklistedSet = new Map(blacklist.keys.map(k => [k.key, k]));

    const blacklistedKeys = [];
    for (const key of auditorKeys) {
        const entry = blacklistedSet.get(key);
        if (entry) {
            blacklistedKeys.push(entry);
        }
    }

    return {
        valid: blacklistedKeys.length === 0,
        blacklistedKeys,
    };
}

// ── Quorum policy enforcement ────────────────────────────────────────────

/**
 * Validate quorum policy: minimum M and single-entity-per-key.
 *
 * @param {object} quorum  { m: number, keys: string[], entities: string[] }
 * @param {object} policy  { minimumM: number, singleEntityPerKey: boolean }
 * @returns {{ valid: boolean, violations: string[] }}
 */
function validateQuorumPolicy(quorum, policy) {
    const violations = [];

    if (policy.minimumM && quorum.m < policy.minimumM) {
        violations.push(`M (${quorum.m}) is below the minimum (${policy.minimumM})`);
    }

    if (policy.singleEntityPerKey && quorum.entities) {
        const entityCounts = {};
        for (const entity of quorum.entities) {
            entityCounts[entity] = (entityCounts[entity] || 0) + 1;
        }
        for (const [entity, count] of Object.entries(entityCounts)) {
            if (count > 1) {
                violations.push(`entity "${entity}" holds ${count} keys (max 1)`);
            }
        }
    }

    return { valid: violations.length === 0, violations };
}

// ── HTTP handler ─────────────────────────────────────────────────────────

function handle(method, pathname, body) {
    if (method === 'POST' && pathname === '/auditors/blacklist') {
        if (!body || !body.auditorKeys || !body.incidentId || !body.operatorSig) {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'auditorKeys, incidentId, operatorSig required', _http: 400 };
        }
        try {
            const result = blacklistAuditors(body);
            return { status: 'ok', data: result };
        } catch (e) {
            return { status: 'error', code: 'BLACKLIST_FAILED', message: e.message, _http: 500 };
        }
    }

    if (method === 'POST' && pathname === '/auditors/check') {
        if (!body || !body.key) {
            return { status: 'error', code: 'MISSING_KEY', message: 'key required', _http: 400 };
        }
        return { status: 'ok', data: isBlacklisted(body.key, body.blacklistPath) };
    }

    if (method === 'POST' && pathname === '/auditors/validate-deployment') {
        if (!body || !Array.isArray(body.auditorKeys)) {
            return { status: 'error', code: 'MISSING_KEYS', message: 'auditorKeys array required', _http: 400 };
        }
        return { status: 'ok', data: validateDeploymentAuditors(body.auditorKeys, body.blacklistPath) };
    }

    if (method === 'POST' && pathname === '/auditors/validate-quorum') {
        if (!body || !body.quorum || !body.policy) {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'quorum, policy required', _http: 400 };
        }
        return { status: 'ok', data: validateQuorumPolicy(body.quorum, body.policy) };
    }

    if (method === 'GET' && pathname === '/auditors/blacklist') {
        return { status: 'ok', data: loadBlacklist(body && body.blacklistPath) };
    }

    return null;
}

module.exports = {
    loadBlacklist,
    saveBlacklist,
    blacklistAuditors,
    isBlacklisted,
    validateDeploymentAuditors,
    validateQuorumPolicy,
    handle,
};
