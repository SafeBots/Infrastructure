'use strict';
/**
 * PQClaim — ML-DSA-65 post-quantum scanner-authorization claims for Safecloud.
 *
 * A PQClaim is a self-contained JSON object that a policy issuer signs with
 * their ML-DSA-65 (FIPS 204) private key to authorize a specific scannerCID.
 * AttestationPolicy can require a valid PQClaim alongside a TEE attestation
 * result, giving quantum-resistant scanner authorization on top of the
 * classical ES256/ES384 signatures that TEE hardware providers issue.
 *
 * Claim schema
 * ------------
 *   {
 *     "v":          1,
 *     "action":     "approve-scanner",
 *     "scannerCID": "<CID string>",
 *     "issued":     "<ISO 8601 UTC>",
 *     "expires":    "<ISO 8601 UTC>",
 *     "pqPublicKey":"data:key/ml-dsa-65;base64,<1952-byte raw public key>",
 *     "pqSig":      "<base64url ML-DSA-65 signature over canonical bytes>"
 *   }
 *
 * Canonical bytes = UTF-8 encoding of a JSON object containing every field
 * EXCEPT pqSig, with keys sorted lexicographically and no extra whitespace.
 *
 * Key URI format matches Qbix platform Q.Crypto convention:
 *   data:key/ml-dsa-65;base64,<raw 1952-byte public key as standard base64>
 *
 * Why post-quantum?  ECDSA (ES256, used by all six TEE providers) is broken
 * by Shor's algorithm on a quantum computer.  HKDF and AES-256 are unaffected
 * (Grover gives only a √ speedup, leaving 128-bit effective security).
 *
 * Two PQ signature algorithms are supported:
 *
 *   ML-DSA-65 (CRYSTALS-Dilithium, FIPS 204) — lattice-based, 3309-byte sigs,
 *   1952-byte public keys. Fast signing and verification. Default.
 *
 *   SLH-DSA-SHAKE-256f (SPHINCS+, FIPS 205) — hash-based, ~49856-byte sigs,
 *   64-byte public keys. Highest confidence: breaks only if SHAKE breaks.
 *   Opt-in via pqAlgorithm: 'slh-dsa-shake-256f' in sign() options.
 *
 * The algorithm field in the claim and key URI identifies which was used.
 * Hybrid attestation carries both the hardware ES256/ES384 attestation
 * and a PQClaim so the authorization chain remains valid when quantum
 * computers become capable of breaking elliptic-curve discrete log.
 *
 * @module Attestation/PQClaim
 */

// Algorithm registry — maps algorithm name to key URI prefix, key size, sig size
var ALGORITHMS = {
    'ml-dsa-65': {
        prefix: 'data:key/ml-dsa-65;base64,',
        pkSize: 1952,
        sigSize: 3309,
        loader: function() { return import('@noble/post-quantum/ml-dsa.js').then(function(m) { return m.ml_dsa65; }); }
    },
    'slh-dsa-shake-256f': {
        prefix: 'data:key/slh-dsa-shake-256f;base64,',
        pkSize: 64,
        sigSize: 49856,
        loader: function() { return import('@noble/post-quantum/slh-dsa.js').then(function(m) { return m.slh_dsa_shake_256f; }); }
    }
};

// Default algorithm
var DEFAULT_ALG = 'ml-dsa-65';

// Legacy constants for backward compatibility
var PK_PREFIX  = ALGORITHMS[DEFAULT_ALG].prefix;
var PK_SIZE    = ALGORITHMS[DEFAULT_ALG].pkSize;
var SIG_SIZE   = ALGORITHMS[DEFAULT_ALG].sigSize;

// Lazy-cached PQ modules (one per algorithm)
var _pqCache = {};
function _getPqAlg(algName) {
    if (!_pqCache[algName]) {
        var alg = ALGORITHMS[algName];
        if (!alg) throw new Error('PQClaim: unsupported algorithm: ' + algName);
        _pqCache[algName] = alg.loader();
    }
    return _pqCache[algName];
}

/**
 * Parse a public key URI into a Buffer and detect which algorithm it belongs to.
 * @param {string} keyString  "data:key/<algorithm>;base64,<b64>"
 * @returns {{ bytes: Buffer, algorithm: string }}
 */
function _parsePublicKey(keyString) {
    if (typeof keyString !== 'string') {
        throw new Error('PQClaim: pqPublicKey must be a string');
    }
    var algNames = Object.keys(ALGORITHMS);
    for (var i = 0; i < algNames.length; i++) {
        var alg = ALGORITHMS[algNames[i]];
        if (keyString.startsWith(alg.prefix)) {
            var buf = Buffer.from(keyString.slice(alg.prefix.length), 'base64');
            if (buf.length !== alg.pkSize) {
                throw new Error('PQClaim: ' + algNames[i] + ' public key must be ' + alg.pkSize + ' bytes, got ' + buf.length);
            }
            return { bytes: buf, algorithm: algNames[i] };
        }
    }
    throw new Error('PQClaim: pqPublicKey must start with a supported data:key/ prefix');
}

/**
 * Produce the canonical bytes that are signed / verified.
 * All fields except pqSig, keys sorted, no whitespace.
 * @param {Object} claim
 * @returns {Uint8Array}
 */
function _canonicalBytes(claim) {
    var obj = {
        action:     claim.action,
        expires:    claim.expires,
        issued:     claim.issued,
        pqPublicKey: claim.pqPublicKey,
        scannerCID: claim.scannerCID,
        v:          claim.v
    };
    // Keys are already sorted in the literal above; JSON.stringify preserves
    // insertion order in every conforming ES2015+ engine.
    return new TextEncoder().encode(JSON.stringify(obj));
}

/**
 * Create a signed PQClaim.
 *
 * @param {Object} opts
 * @param {string}   opts.scannerCID    The CID being authorized.
 * @param {string}   opts.pqPublicKey   The issuer's public key URI.
 * @param {Buffer|Uint8Array} opts.pqSecretKey  The issuer's secret key.
 * @param {number}   [opts.ttlSeconds]  Validity window in seconds (default: 30 days).
 * @param {string}   [opts.pqAlgorithm] PQ algorithm: 'ml-dsa-65' (default) or 'slh-dsa-shake-256f'.
 * @returns {Promise<Object>} Signed claim object ready to be serialized.
 */
PQClaim.sign = async function (opts) {
    if (!opts || !opts.scannerCID)  throw new Error('PQClaim.sign: scannerCID required');
    if (!opts.pqPublicKey)          throw new Error('PQClaim.sign: pqPublicKey required');
    if (!opts.pqSecretKey)          throw new Error('PQClaim.sign: pqSecretKey required');

    var algName = opts.pqAlgorithm || DEFAULT_ALG;
    if (!ALGORITHMS[algName]) {
        throw new Error('PQClaim.sign: unsupported algorithm: ' + algName);
    }

    var ttl     = (opts.ttlSeconds != null ? opts.ttlSeconds : 30 * 24 * 3600);
    var now     = new Date();
    var expires = new Date(now.getTime() + ttl * 1000);

    var claim = {
        v:          1,
        action:     'approve-scanner',
        scannerCID: opts.scannerCID,
        issued:     now.toISOString(),
        expires:    expires.toISOString(),
        pqAlgorithm: algName,
        pqPublicKey: opts.pqPublicKey
    };

    var canonBytes = _canonicalBytes(claim);
    var mod = await _getPqAlg(algName);
    var sigBytes = mod.sign(canonBytes, opts.pqSecretKey);

    claim.pqSig = Buffer.from(sigBytes).toString('base64');
    return claim;
};

/**
 * Verify a PQClaim.
 *
 * Checks:
 *   1. Schema (v, action, fields present)
 *   2. Not expired
 *   3. scannerCID matches the expected value
 *   4. ML-DSA-65 signature over canonical bytes
 *   5. Public key matches the trusted issuer key (when provided)
 *
 * @param {Object} claim  The claim object (parsed JSON).
 * @param {Object} opts
 * @param {string}   opts.scannerCID       Expected scanner CID.
 * @param {string}   [opts.trustedKey]     If provided, pqPublicKey must equal this.
 * @param {Date}     [opts.now]            Override current time (for tests).
 * @returns {Promise<{ valid: boolean, error?: string }>}
 */
PQClaim.verify = async function (claim, opts) {
    opts = opts || {};
    try {
        // 1. Schema
        if (!claim || claim.v !== 1 || claim.action !== 'approve-scanner') {
            return { valid: false, error: 'PQClaim: invalid schema (v or action)' };
        }
        if (!claim.scannerCID || !claim.pqPublicKey || !claim.pqSig
                || !claim.issued || !claim.expires) {
            return { valid: false, error: 'PQClaim: missing required field' };
        }

        // 2. Expiry
        var now = opts.now || new Date();
        if (now > new Date(claim.expires)) {
            return { valid: false, error: 'PQClaim: claim expired at ' + claim.expires };
        }
        if (now < new Date(claim.issued)) {
            return { valid: false, error: 'PQClaim: claim issued in the future' };
        }

        // 3. scannerCID match
        if (claim.scannerCID !== opts.scannerCID) {
            return {
                valid: false,
                error: 'PQClaim: scannerCID mismatch: expected "'
                     + opts.scannerCID + '", got "' + claim.scannerCID + '"'
            };
        }

        // 4. Trusted key check (optional)
        if (opts.trustedKey && claim.pqPublicKey !== opts.trustedKey) {
            return { valid: false, error: 'PQClaim: pqPublicKey does not match trusted issuer key' };
        }

        // 5. PQ signature (auto-detect algorithm from key URI)
        var parsed   = _parsePublicKey(claim.pqPublicKey);
        var algInfo  = ALGORITHMS[parsed.algorithm];
        var sigBytes = Buffer.from(claim.pqSig, 'base64');
        if (sigBytes.length !== algInfo.sigSize) {
            return { valid: false, error: 'PQClaim: pqSig must be ' + algInfo.sigSize + ' bytes for ' + parsed.algorithm + ', got ' + sigBytes.length };
        }
        var canonBytes = _canonicalBytes(claim);
        var mod    = await _getPqAlg(parsed.algorithm);
        var ok     = mod.verify(sigBytes, canonBytes, parsed.bytes);

        if (!ok) {
            return { valid: false, error: 'PQClaim: ML-DSA-65 signature verification failed' };
        }

        return { valid: true };

    } catch (e) {
        return { valid: false, error: 'PQClaim: unexpected error: ' + e.message };
    }
};

/**
 * @class PQClaim
 * Namespace object — all methods are static; this constructor is not used.
 */
function PQClaim() {}

module.exports = PQClaim;
