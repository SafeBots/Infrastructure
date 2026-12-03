'use strict';

// Node relying-party adapter for the Infrastructure raw-evidence CLI.
// Configuration, expected key and challenge come from trusted local code.
// This adapter accepts ES256 identity claims only. Unsigned relay announcements
// remain discovery hints, never evidence for credential release.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const Verify = require('./Verify');

function keyDER(value) {
  if (typeof value !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(value)) throw Error('canonical hex SPKI required');
  const key = crypto.createPublicKey({ key: Buffer.from(value, 'hex'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw Error('P-256 required');
  return key.export({ format: 'der', type: 'spki' });
}
function hash(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function absolute(p) { if (typeof p !== 'string' || !path.isAbsolute(p)) throw Error('absolute trusted path required'); return p; }

/**
 * Create a one-challenge adapter. `expectedPublicKey` is the locally selected
 * recipient/identity SPKI; `imageHash` and `measurementId` are the relying
 * party's audited association between the image and its approved entry.
 * The caller must generate a new 32-byte challenge, obtain raw evidence, and
 * pass the same challenge to Verify.boxAttestation. Never use a guest-supplied
 * policy, executable, expected image mapping or challenge.
 */
function createHardwareVerifier(options) {
  const python = absolute(options.python);
  const script = absolute(options.script);
  const policy = absolute(options.trustPolicy);
  const entry = absolute(options.approvedEntry);
  const state = absolute(options.state);
  if (!Array.isArray(options.revocationFeeds) || !options.revocationFeeds.length) throw Error('revocation feeds required');
  const feeds = options.revocationFeeds.map(absolute);
  const challenge = options.challenge;
  if (typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge) || /^0+$/.test(challenge)) throw Error('fresh challenge required');
  const expectedKey = keyDER(options.expectedPublicKey);
  const imageHash = options.imageHash;
  const measurementId = options.measurementId;
  if (typeof imageHash !== 'string' || !/^[0-9a-f]{64}$/.test(imageHash) || typeof measurementId !== 'string' || !/^[0-9a-f]{32}$/.test(measurementId)) throw Error('audited image mapping required');
  if (!Buffer.isBuffer(options.quote) || !options.quote.length || options.quote.length > 128*1024) throw Error('bounded raw hardware quote required');
  const quote = Buffer.from(options.quote);
  let consumed = false;
  return async function verifyHardware(claim, suppliedChallenge) {
    if (consumed || suppliedChallenge !== challenge) return {ok:false};
    consumed = true;
    let dir;
    try {
      if (claim?.stm?.type !== 'safebox_identity' || claim.iss !== claim.sub || !claim.keys?.length) return {ok:false};
      const signingKey = keyDER(claim.keys[0].publicKey);
      if (!signingKey.equals(expectedKey)) return {ok:false};
      if (claim.iss !== 'safebox://' + hash(expectedKey)) return {ok:false};
      if (claim.stm.boxPubkey && !keyDER(claim.stm.boxPubkey).equals(expectedKey)) return {ok:false};
      // No second, unbound recipient/identity or image value may be used.
      if (claim.stm.attestationChallenge !== challenge || claim.stm.attestationQuoteSha256 !== hash(quote)) return {ok:false};
      if (claim.stm.imageHash !== imageHash || (claim.stm.imageRootHash && claim.stm.imageRootHash !== imageHash)) return {ok:false};
      if (claim.stm.safeboxId && claim.stm.safeboxId !== claim.iss) return {ok:false};
      const sig = await Verify.claim(claim,{expectedType:'safebox_identity',maxAgeSec:300});
      if (!sig.valid) return {ok:false};
      dir = await fs.mkdtemp(path.join(os.tmpdir(),'safebox-verify-'));
      const quotePath = path.join(dir,'quote.bin'); const keyPath = path.join(dir,'key.der');
      await fs.writeFile(quotePath,quote,{mode:0o600}); await fs.writeFile(keyPath,expectedKey,{mode:0o600});
      const args = [script,'--attestation',quotePath,'--approved-entry',entry,'--trust-policy',policy,'--state',state,'--nonce',challenge,'--public-key',keyPath];
      for (const f of feeds) args.push('--revocation-feed',f);
      const {stdout} = await execute(python,args,{timeout:90000,maxBuffer:128*1024,windowsHide:true});
      const result = JSON.parse(stdout);
      if (result.ok !== true || result.public_key_sha256 !== hash(expectedKey) || result.quote_sha256 !== hash(quote) || result.measurement_id !== measurementId || !['nitrotpm','sev-snp','tdx'].includes(result.root)) return {ok:false};
      if (claim.stm.cloud && claim.stm.cloud !== result.cloud) return {ok:false};
      // NitroTPM measured boot alone is not evidence of SNP/TDX encrypted memory.
      return {ok:true,imageHash,measurementId,root:result.root,cloud:result.cloud,confidential:result.root==='sev-snp'||result.root==='tdx',publicKeySha256:result.public_key_sha256};
    } catch (_) { return {ok:false}; }
    finally { if (dir) await fs.rm(dir,{recursive:true,force:true}).catch(()=>{}); }
  };
}
module.exports = {createHardwareVerifier};
