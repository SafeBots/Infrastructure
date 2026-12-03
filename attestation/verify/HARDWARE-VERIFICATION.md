# Integrated relying-party attestation verifier

This is a **release candidate for hardware testing**, not a production security
certification. No raw quote is replaced by a guest-supplied JSON success flag.
`verify-attestation.py` validates raw evidence, compares its authenticated
measurement to an auditor-signed approved entry, checks revocation feeds and
consumes the challenge in one process. `hardware/validate-quote.py` is a
standalone diagnostic only; its output cannot be supplied as evidence.

## Dependencies and trusted configuration

Run on the relying party, not in the untrusted guest. Use a locked, audited
Python environment with `cryptography` (tested 46.0.4) and `pyOpenSSL` (tested
25.3.0), and protect its executable, imports, native dependencies, policy,
state directory and vendor collateral from guest writes. The existing blessing
and feed publishers additionally require PyNaCl. The verifier accepts their
existing Ed25519 signature format.

Use an independent fresh 32-byte random nonce for each verification. Obtain
the intended identity/recipient's DER SubjectPublicKeyInfo through a trusted
channel or authenticate proof of possession. The guest must generate its
identity key inside the approved environment; it must not accept arbitrary
externally supplied recipient keys for attestation. SNP/TDX REPORT_DATA is:

```
SHA512(b"Safebox attestation v1\x00" || nonce_bytes || public_key_spki_der)
```

AWS uses the exact nonce and public key as the signed `nonce` and `public_key`
fields. A valid report does not itself prove the transport peer possesses the
private key; authenticate the channel or use a fresh signature before release.

Trusted policy JSON contains `m`, `auditors` (auditor ID -> base64 raw Ed25519
key), optional `max_revocation_age_seconds` (default 21600, max 86400), and
`hardware`. Example AWS `hardware`:

```
{"cloud":"aws","tech":"nitrotpm","root_pem":"/trusted/aws-nitro-root.pem"}
```

The verifier pins the commercial AWS root by SHA-256 of the DER certificate,
checks PKIX chain/time, strict definite-length CBOR and ES384 COSE_Sign1, nonce,
key and document time. It requires the signed `nitrotpm_pcrs` tuple
PCR4/PCR7/PCR12, in a consistent bank, and refuses enclave-style `pcrs` evidence.
Obtain the exact AWS Attestable AMI reference tuple from the trusted registration
pipeline as `aws-reference-pcrs.json`. Do not derive a purported UEFI PCR from
an arbitrary list of component hashes. Bless the tuple using the existing
measurement signing tools. NitroTPM is measured boot evidence, not proof of
SNP/TDX encrypted RAM.

For TDX, select `cloud` (`gcp` or `azure`), `tech: "tdx"`, and `qvl_library`
(the absolute path to the relying-party-installed Intel DCAP QVL library).
The library and its PCS/PCCS collateral source must be independently trusted and
configured; QVL verifies Intel's certificate/collateral chain. Only quote v4
with ECDSA P-256, TDX type, debug off, the expected report binding, QVL return
0, collateral expiration 0 and quote result 0 is accepted. The approved tuple
contains MRTD, MRCONFIGID, MROWNER, MROWNERCONFIG, RTMR0–3, TDATTRIBUTES and XFAM.
Quote v5 and Intel Trust Authority token verification are not implemented.

For SNP select `tech: "sev-snp"`, a supported cloud, `cpu_family` (Milan or
Genoa), `cert_dir` (absolute directory containing trusted `ark.pem`, `ask.pem`,
chip-specific `vcek.pem`, and AMD KDS ARK-signed `ark.crl`), `ark_sha256` (DER
fingerprint independently pinned for that product), `snpguest` (absolute
trusted binary), `guest_policy` (exact approved numeric SNP POLICY),
`minimum_guest_svn`, `minimum_tcb` (explicit product-appropriate integer floors
for bootloader, tee, snp and microcode) and `allow_launch_measurement_only: true`.
The latter is a deliberate acknowledgment: the v2 SNP launch digest alone is
not proof of the mounted disk, runtime boot measurements or cloud provider.
A production Safebox policy needs audited boot enforcement linking the launch
measurement to dm-verity, or separately bound measured-boot evidence. The
verifier checks the pinned chain, ASK revocation, VCEK chip ID, snpguest report
signature and TCB match, and the configured TCB floors. VLEK and later report
versions/TCB layouts are not implemented. AMD product/root association must
be established by the operator. No generic cloud-identity inference is made.

## Invocation

Provision a private persistent state directory once (never reset it to make a
quote pass). Initial JSON: `{"version":1,"feeds":{},"nonces":{}}`. The state
holds per-auditor feed version/digest high-water marks and consumed nonce hashes.
A private lock serializes checks; writes use atomic replacement and fsync.
Protect state against rollback at the storage layer. The CLI refuses after
20,000 consumed challenges; plan trusted ledger rotation before saturation.

```
python3 attestation/verify/verify-attestation.py \
  --attestation quote.bin --approved-entry /trusted/approved.json \
  --trust-policy /trusted/policy.json --nonce "$NONCE_HEX" \
  --public-key expected-key.der --state /trusted/state.json \
  --revocation-feed /trusted/auditor-a-feed.json \
  --revocation-feed /trusted/auditor-b-feed.json
```

Supply one current, signed feed for **every** pinned auditor. Any trusted feed
revoking the measurement vetoes it; missing, expired, forged, rolled-back or
equivocating feeds reject. This intentionally prioritizes safety over
availability. Success is machine-readable JSON bound to the exact quote and
key hashes, measurement ID, root and trusted signers. Never accept output
forwarded by the guest. The separate `--test-fixture` mode prints a prominent
fixture-only diagnostic and is never invoked by the Node adapter.

## Safenet adapter

`require('@safenet/protocol/hardware-verifier').createHardwareVerifier(opts)`
creates a **one-challenge** Node adapter for `Verify.boxAttestation`. Trusted
caller options: absolute `python`, `script`, `trustPolicy`, `approvedEntry`,
`state`, `revocationFeeds` paths; lowercase hex `challenge`; canonical hex
P-256 SPKI `expectedPublicKey`; audited `imageHash` (64 hex) and `measurementId`
(32 hex); and raw evidence `quote` Buffer. The producer must sign a fresh
`safebox_identity` statement containing `attestationChallenge` (nonce hex),
`attestationQuoteSha256` (raw evidence SHA-256), and the approved image hash.
The adapter checks claim signature, identity and recipient key, image mapping,
quote/key hashes and measurement ID. It rejects unsigned announcements and
unbound alternate keys. The Safenet core requires adapters to authenticate the
image mapping and report confidential status explicitly. The local producer and
credential release transport must still be wired to this contract; this patch
does not implement automatic challenge acquisition or bless any live box.

## Verification and remaining release gates

Run `python3 attestation/verify/test-integrated-attestation.py` (20 synthetic
regressions). Synthetic AWS-style ECDSA signatures exercise real crypto, not AWS
hardware. DCAP return-code tests mock the library; SNP negative tests exercise
format/policy. Obtain genuine AWS, AMD and Intel quotes, validate vendor chains
and collateral, test measured-boot and dm-verity linkage, and verify the
credential release path end to end before blessing production images. Audit
other legacy TPM/identity paths independently; the CLI does not automatically
replace all existing key-release, enrollment or discovery integrations.

Primary references:
- https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/nitrotpm-attestation-document-validate.html
- https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/nitrotpm-attestation-document-content.html
- https://github.com/intel/confidential-computing.tee.dcap/blob/main/QuoteVerification/dcap_quoteverify/inc/sgx_dcap_quoteverify.h
- https://github.com/virtee/snpguest
- AMD publications 56860 (SNP Firmware ABI) and 57230 (VCEK/KDS).
