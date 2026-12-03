// /opt/safebox/system/credentialSplit.js
//
// Two-party credential decryption. The Executor cannot decrypt credentials
// alone — it needs the org share from the Org Safebox per-request.
//
// Key derivation:
//   executorShare = HKDF(masterSeed, "safebox-org-<orgId>-executor-v1")
//   orgShare      = HKDF(orgSeed,    "safebox-org-<orgId>-share-v1")
//   credentialKey  = HKDF(executorShare || orgShare, "safebox-credential-key-v1")
//
// The combined credentialKey exists in memory for microseconds — one HKDF
// derivation + one AES-256-GCM decryption. It is wiped after each use.
//
// The org share travels over the existing HMAC-authenticated private link
// between the Executor and the Org Safebox. No new interception layer is
// needed — the auth-rewriting proxy is already in the path for every
// outbound call.

'use strict';

const crypto = require('crypto');
const fs = require('fs');

const EXECUTOR_INFO_PREFIX = 'safebox-org-';
const EXECUTOR_INFO_SUFFIX = '-executor-v1';
const ORG_INFO_PREFIX = 'safebox-org-';
const ORG_INFO_SUFFIX = '-share-v1';
const CREDENTIAL_KEY_INFO = Buffer.from('safebox-credential-key-v1', 'utf8');

// ── Share derivation ─────────────────────────────────────────────────────

/**
 * Derive the executor's share for an org from the master seed.
 * Called on the Executor.
 *
 * @param {Buffer} masterSeed  32-byte TPM-sealed master seed
 * @param {string} orgId       Organization identifier
 * @returns {Buffer}           32-byte executor share
 */
function deriveExecutorShare(masterSeed, orgId) {
    const info = Buffer.from(EXECUTOR_INFO_PREFIX + orgId + EXECUTOR_INFO_SUFFIX, 'utf8');
    return hkdfDerive(masterSeed, info);
}

/**
 * Derive the org's share from its own TPM-sealed seed.
 * Called on the Org Safebox.
 *
 * @param {Buffer} orgSeed  32-byte TPM-sealed org seed
 * @param {string} orgId    Organization identifier
 * @returns {Buffer}        32-byte org share
 */
function deriveOrgShare(orgSeed, orgId) {
    const info = Buffer.from(ORG_INFO_PREFIX + orgId + ORG_INFO_SUFFIX, 'utf8');
    return hkdfDerive(orgSeed, info);
}

/**
 * Combine both shares to produce the credential key. The result exists
 * in memory for microseconds — wipe it immediately after use.
 *
 * @param {Buffer} executorShare  32-byte executor share
 * @param {Buffer} orgShare       32-byte org share
 * @returns {Buffer}              32-byte credential key (WIPE AFTER USE)
 */
function combineShares(executorShare, orgShare) {
    const combined = Buffer.concat([executorShare, orgShare]);
    const key = hkdfDerive(combined, CREDENTIAL_KEY_INFO);
    combined.fill(0); // wipe intermediate
    return key;
}

// ── Credential encryption/decryption ─────────────────────────────────────

/**
 * Encrypt a credential value with the combined key.
 * Returns iv (12) + tag (16) + ciphertext.
 *
 * @param {Buffer} credentialKey  32-byte key from combineShares()
 * @param {string|Buffer} value  Credential plaintext
 * @returns {Buffer}             Encrypted blob
 */
function encryptCredential(credentialKey, value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', credentialKey, iv);
    const plaintext = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]);
}

/**
 * Decrypt a credential with the combined key. Wipes the credential key
 * from memory before returning.
 *
 * @param {Buffer} credentialKey  32-byte key from combineShares() — WIPED after call
 * @param {Buffer} blob           iv (12) + tag (16) + ciphertext
 * @returns {Buffer}              Decrypted plaintext
 */
function decryptCredential(credentialKey, blob) {
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(12, 28);
    const ciphertext = blob.subarray(28);

    const decipher = crypto.createDecipheriv('aes-256-gcm', credentialKey, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    // Wipe the credential key — caller must not use it again
    credentialKey.fill(0);

    return plaintext;
}

/**
 * Full per-request credential decryption flow:
 * derive executor share + combine with org share + decrypt + wipe.
 *
 * @param {Buffer} masterSeed  Executor's TPM-sealed master seed
 * @param {string} orgId       Organization identifier
 * @param {Buffer} orgShare    32-byte share from the Org Safebox (via private link)
 * @param {Buffer} blob        Encrypted credential blob (.enc file contents)
 * @returns {Buffer}           Decrypted credential plaintext
 */
function decryptWithSplit(masterSeed, orgId, orgShare, blob) {
    const executorShare = deriveExecutorShare(masterSeed, orgId);
    const credentialKey = combineShares(executorShare, orgShare);
    executorShare.fill(0); // wipe executor share

    const plaintext = decryptCredential(credentialKey, blob);
    // credentialKey already wiped by decryptCredential

    orgShare.fill(0); // wipe received org share

    return plaintext;
}

// ── Rekey: migrate from single-party to split ────────────────────────────

/**
 * Re-encrypt a credential from single-party (old org key) to split
 * (new combined key). Used during the credential_rekey governance
 * migration.
 *
 * @param {Buffer} oldKey       The old single-party org key
 * @param {Buffer} oldBlob      The old .enc file contents
 * @param {Buffer} newCredKey   The new split-derived credential key
 * @returns {Buffer}            New .enc blob encrypted with split key
 */
function rekeyCredential(oldKey, oldBlob, newCredKey) {
    // Decrypt with old key
    const iv = oldBlob.subarray(0, 12);
    const tag = oldBlob.subarray(12, 28);
    const ciphertext = oldBlob.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', oldKey, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    // Re-encrypt with new split key
    const newBlob = encryptCredential(newCredKey, plaintext);

    // Wipe plaintext
    plaintext.fill(0);

    return newBlob;
}

// ── HMAC key derivation (single-party, for socket auth) ──────────────────

/**
 * Derive HMAC keys for socket authentication. These use the executor
 * share alone — they authenticate requests, not credentials, so
 * single-party is acceptable.
 *
 * @param {Buffer} masterSeed  Executor's TPM-sealed master seed
 * @param {string} orgId       Organization identifier
 * @param {string} purpose     'console' or 'protocol'
 * @returns {Buffer}           32-byte HMAC key
 */
function deriveHmacKey(masterSeed, orgId, purpose) {
    const info = Buffer.from(`hmac-${purpose}-${orgId}-v1`, 'utf8');
    return hkdfDerive(masterSeed, info);
}

// ── HKDF helper ──────────────────────────────────────────────────────────

function hkdfDerive(ikm, info) {
    // HKDF-SHA256 with zero salt (the IKM is already high-entropy)
    const salt = Buffer.alloc(32);
    return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));
}

module.exports = {
    deriveExecutorShare,
    deriveOrgShare,
    combineShares,
    encryptCredential,
    decryptCredential,
    decryptWithSplit,
    rekeyCredential,
    deriveHmacKey,
};
