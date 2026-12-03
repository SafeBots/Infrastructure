# Attested Key Generation Ceremony

Generate Ed25519 root authority keypairs inside a TEE with cryptographic proof that no human ever held the private keys.

## The problem

Any root-of-trust key generated on a general-purpose computer is suspect. The person who ran the generation could have kept a copy. The private key bytes existed in user-accessible memory, and there is no way to prove they were not read.

## The solution

Generate the keys inside a Safebox TEE (AWS Nitro Enclave). The attestation document proves which code ran. The code is open and auditable. The enclave has no path to export private key bytes. The keys are sealed to the TPM and can only be used for signing within the attested environment.

## Files

| File | Runs in TEE? | What it does |
|---|---|---|
| `attested-keygen.js` | Yes | Generates N Ed25519 keypairs, seals private keys to TPM, writes public keys + ceremony.json + attestation document |
| `authority-sign.js` | Yes | Unseals one private key, signs a claim from stdin, writes signature to stdout, wipes key from memory |
| `verify-ceremony.js` | No | Standalone verification: checks ceremony.json, public key hashes, attestation document, PCR values |
| `test-keygen.js` | No | 15-case test suite (runs without TPM or Nitro) |

## Running the ceremony

```bash
# Inside the Safebox TEE (blessed image, Nitro Enclave)
node attestation/keygen/attested-keygen.js --count 3

# Output at /var/lib/safenet/authority-keys/:
#   authority-1.pub.hex    64 hex chars (32-byte Ed25519 public key)
#   authority-2.pub.hex
#   authority-3.pub.hex
#   authority-1.sealed     TPM-sealed private key
#   authority-2.sealed
#   authority-3.sealed
#   attestation.cbor       Nitro attestation document (COSE Sign1)
#   ceremony.json          Metadata: keys, hashes, PCRs, image hash
```

## Signing with an authority key

```bash
# Single-shot signing — key exists in memory only during the sign operation
echo '{"ocp":1,"iss":"...","sub":"...","stm":{...},"key":[],"nbf":...,"exp":...}' \
  | node attestation/keygen/authority-sign.js --key 1

# Output: base64 Ed25519 signature on stdout
# Audit log entry on stderr: { event, keyIndex, payloadHash, timestamp }
```

In production, the System Component exposes these endpoints on the control socket (operator instance only, HMAC-authenticated):

### HTTP API

| Method | Path | Body | Returns |
|---|---|---|---|
| `POST` | `/authority/ceremony` | `{ "count": 3 }` | Runs the key generation ceremony. Refuses if keys already exist (use rotation). Returns ceremony.json contents. |
| `POST` | `/authority/sign` | `{ "claim": {ocp claim}, "keyIndex": 1 }` | Signs the claim with the specified authority key. Returns `{ signature, publicKey, keyUri, payloadHash, timestamp }`. Rate-limited: 1/sec, 60/hour. |
| `GET` | `/authority/keys` | — | Lists authority public keys with their `data:key/ed25519;base64,...` URIs. |
| `GET` | `/authority/ceremony` | — | Returns the ceremony record (ceremony.json). |

The Panel calls these endpoints through `Panel_SystemClient`. From the Panel UI (Signers tab), an operator can run the ceremony and sign governance claims. From PHP:

```php
// Run ceremony (once, on first setup)
$result = Panel_SystemClient::post('/authority/ceremony', array(
    'count' => 3
));

// Sign an OCP claim
$result = Panel_SystemClient::post('/authority/sign', array(
    'claim' => $claim,
    'keyIndex' => 1
));
// $result['signature'] — base64 Ed25519 signature
// $result['keyUri'] — data:key/ed25519;base64,... for the key[] array

// List keys
$keys = Panel_SystemClient::get('/authority/keys');

// Get ceremony record
$ceremony = Panel_SystemClient::get('/authority/ceremony');
```

From any app inside a Safebox container, the signing endpoint is reachable through the container's system socket at `/run/safebox/system.sock` — but only if the container's `managed-containers.json` entry includes `authority/sign` in its `allowedActions`. By default, containers cannot sign with authority keys; only the operator (control socket) can.

## Verifying a ceremony

```bash
# Anyone can verify — this runs outside the TEE
node attestation/keygen/verify-ceremony.js ceremony.json

# Checks: schema, key format, hash match, attestation user_data, PCRs, image hash
# Full verification: follow ../verify/HARDWARE-VERIFICATION.md (raw quote, local policy, challenge/key, signed feeds and state).
```

## Key rotation

1. Boot a fresh Safebox with the blessed image
2. Run `attested-keygen.js` to generate new keys (new attestation document)
3. On the OLD Safebox, sign a `SafecloudKeyRotation` OCP claim with `authority-sign.js`
4. Publish the rotation claim and both ceremony records
5. Clients add new keys and drop old keys after `retireOldAt`

The old Safebox is decommissioned. The old TPM-sealed keys become inaccessible once the hardware is destroyed.

## Tests

```bash
node attestation/keygen/test-keygen.js
# 15 tests: key generation, signing, verification, rotation, tamper rejection
# Runs without TPM or Nitro (dev fallback: AES-GCM with machine-id-derived key)
```

## Integration

Builds on existing attestation infrastructure:

- `attestation/seal/seal-key-to-policy.sh` — TPM key sealing
- `attestation/bless/bless-measurement.py` — image blessing
- `attestation/verify/verify-attestation.py` — attestation verification
- `attestation/bless/transparency-log.py` — append-only ceremony log

The keygen scripts go into the Nix closure alongside these tools. Adding them changes PCR measurements, so a new image blessing is required.
