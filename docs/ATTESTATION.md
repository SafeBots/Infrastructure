# Attestation

This document specifies the full attestation chain for a Safebox instance. It defines what a valid attestation proves, what each link in the chain covers, and what breaks if any link is compromised. It applies to all four supported clouds (AWS, GCP, Azure, OCI).

## Goal

A remote verifier — a customer, a Safenet peer, an auditor, or an automated system — can confirm that a specific Safebox instance is running the exact blessed software on confidential hardware with encrypted memory, and that nothing was substituted, injected, or modified at any point from silicon to running process.

## The chain

The attestation chain has five links. Each link's integrity depends on the link below it. A verifier checks all five; a failure at any link invalidates the entire attestation.

### Link 1: Hardware root of trust (silicon → attestation report)

The cloud provider's hardware produces a signed attestation report. The signing key is embedded in the silicon and inaccessible to the cloud operator, the Safebox operator, and any software on the machine.

**Primary path — AMD SEV-SNP** (AWS m6a/c6a/r6a, GCP C3D/N4A/C4A, Azure DCasv5/ECasv5, OCI E5/E6):

The AMD Secure Processor produces an SNP attestation report containing a 384-bit launch measurement — a hash of the initial firmware, vCPU state, and memory pages loaded before the VM began executing. The report is signed with VCEK (Versioned Chip Endorsement Key), a per-chip key whose certificate chains to AMD's public root: VCEK → ASK (AMD SEV Intermediate Key) → ARK (AMD Root Key). The ARK certificate is published by AMD and pinned in `attestation/verify/hardware/trust-roots/amd-root.der`.

The SNP report inherently proves memory encryption is active. The AMD Secure Processor only produces an SNP report when SEV-SNP is enabled — the measurement registers don't exist otherwise. A verifier that validates an SNP report signed by a valid VCEK has hardware-level proof that the VM's memory is encrypted and integrity-protected.

VCEK certificates are fetched from AMD's Key Distribution Service at `https://kdsintf.amd.com/vcek/v1/{product_name}/{hwid}`. The verifier checks the full chain: VCEK signed by ASK, ASK signed by ARK, ARK matches the pinned root.

**Secondary path — AWS NitroTPM** (all Nitro instance types):

For AWS instances that don't support SEV-SNP (m6i, g5, etc.), the Nitro hypervisor produces a COSE_Sign1 attestation document signed with ES384. The signing certificate chains to AWS's Nitro root CA, pinned at `attestation/verify/hardware/trust-roots/nitro-root.der` (fingerprint `64:1A:03:21:...BB:5B`). The document contains PCR registers measured by the hypervisor and vTPM.

Memory encryption on Nitro is automatic for supported hardware (EPYC Milan, Graviton2, Ice Lake) but is NOT explicitly attested in the quote. The verifier infers it from the instance type being Nitro-based. This is weaker than SEV-SNP's explicit proof. For high-assurance deployments, use the SEV-SNP path (AWS m6a instances).

**Intel TDX** (GCP C3/N4, Azure DCesv5/ECesv5):

Intel TDX produces a TD Quote containing MRTD (measurement at build time), four RTMRs (runtime measurement registers: RTMR[0] = config, RTMR[1] = loader, RTMR[2] = kernel+cmdline, RTMR[3] = user-defined), and the TEE's SVN. The signing key (PCK) chains to Intel's root via the Provisioning Certificate Service. Trust root pinned at `attestation/verify/hardware/trust-roots/intel-root.der`.

**What this link proves:** The attestation report was produced by genuine cloud hardware, not by software. The signing key is in the silicon — no one can forge a report.

**What breaks it:** A compromised AMD/Intel fab producing chips with extractable keys. A stolen VCEK private key. These are nation-state-level attacks against the silicon vendor.

### Link 2: Launch measurement (attestation report → boot image)

The hardware measurement covers the initial state of the VM before it began executing. This ties the attestation report to a specific disk image.

**SEV-SNP launch measurement:** SHA-384 of OVMF firmware + initial vCPU state + memory pages (kernel + initrd + kernel command line). Computed by `attestation/measure/precompute-measurement.py` from build artifacts and compared against the value in the SNP report.

**NitroTPM PCRs:**
- PCR 0, 1: Core firmware (constant per AWS firmware version — does not change per AMI)
- PCR 4: Boot manager code (hashes of UEFI-executed binaries, including the UKI)
- PCR 5: Boot manager config + GPT partition table
- PCR 7: Secure Boot policy
- PCR 8: GRUB commands and kernel command line (includes the dm-verity root hash)
- PCR 9: Files loaded by GRUB (kernel + initrd)
- PCR 12: Additional kernel command line parameters

**TDX:**
- MRTD: Firmware measurement at build time
- RTMR[0]: Configuration
- RTMR[1]: Bootloader (GRUB)
- RTMR[2]: Kernel + command line (includes dm-verity root hash)
- RTMR[3]: Available for user-defined measurements (model manifest hash, artifact manifest hash)

The M-of-N signers bless a specific set of measurement values produced by the reproducible build. The verifier compares the values in the hardware report against the blessed set. A match means the VM booted the exact image the auditors reviewed.

**What this link proves:** The VM started from the specific disk image that the M-of-N signers blessed. No AMI swap, no kernel replacement, no modified bootloader.

**What breaks it:** A collision in SHA-384 (computationally infeasible). A bug in the measurement precomputation that produces the wrong expected values (mitigated by `attestation/image-seal/test-determinism.sh`).

### Link 3: Root filesystem integrity (boot image → every byte on disk)

The kernel command line — which IS measured in Link 2 (PCR 8 / RTMR[2] / part of the SEV-SNP launch measurement) — contains the dm-verity root hash. dm-verity is a device-mapper target that maintains a Merkle tree over every 4KB block of the root partition. Any read of a modified block fails with an I/O error.

The build process (`common/image/build-verity-root.sh`) creates a 4-partition GPT disk:
1. EFI System Partition (boot)
2. Root partition (ext4, read-only, populated with `SOURCE_DATE_EPOCH=0` for reproducibility)
3. Verity hash partition (the Merkle tree)
4. Data partition (ZFS, encrypted, for mutable state)

The verity root hash is baked into `grub.cfg` as `roothash=<hash>`, which GRUB measures into PCR 8 before passing it to the kernel. The kernel's dm-verity driver verifies every block at read time against the hash tree.

The system boots with `systemd.volatile=overlay` — runtime writes (logs, tmp, pid files) go to a tmpfs overlay on top of the read-only verity root. The root filesystem itself is immutable.

**What this link proves:** Every byte of the root filesystem matches the build output that the M-of-N signers reviewed. An operator who modifies any file on the root partition — a systemd unit, a config file, a binary — causes dm-verity verification failures and the system won't read the modified blocks.

**What breaks it:** A kernel bug that bypasses dm-verity (mitigated by running a pinned, audited kernel). The overlay tmpfs is writable, but processes dropped into the overlay can't modify the verity-protected lower layer, and the overlay contents are ephemeral (lost on reboot).

### Link 4: Artifact integrity (rootfs → installed software)

The base image is minimal — it contains the OS, the boot chain, and the verification tooling. Models, container images, and application code are installed after boot from signed manifests.

Each artifact type has a manifest containing per-file SHA-256 hashes:
- **Model weights:** Per-shard SHA-256 in `model-runners/*/manifests/*.json`
- **Container images:** Digest-pinned in `docker-compose.yml` (sha256:...)
- **Safecloud archives:** Merkle tree over chunks, verified at download time
- **Application layers:** Per-file SHA-256 in `config/artifacts/*/manifest.json`

The `safebox-models` CLI verifies weight file hashes against the manifest at install time. Container images are pulled by digest, not tag. Safecloud chunks are Merkle-verified against the archive root hash.

Each manifest is signed by M-of-N auditors. The signing process (`attestation/bless/bless-measurement.py`) produces an Ed25519 signature over the canonical JSON hash of the manifest. The transparency log (`attestation/bless/transparency-log.py`) records every blessing with timestamp, signer set, and manifest hash.

**What this link proves:** Every artifact installed on the Safebox matches what the auditors reviewed and signed. A modified model weight, a swapped container image, or a tampered application binary fails hash verification and is rejected.

**What breaks it:** Placeholder hashes that haven't been filled yet (see Gaps below). A compromised auditor key (mitigated by M-of-N threshold and key revocation via `attestation/revoke/revocation-feed.py`).

### Link 5: Runtime confinement (installed software → running processes)

The software is correct, but can it be modified at runtime? This link covers the confinement guarantees:

- **seccomp profiles** (`safebox-runner.json`, `safebox-gpu.json`): Restrict syscalls available to container processes. Measured in the base image (Link 3).
- **AppArmor profiles** (`safebox-runner`): Restrict file access, capability usage, network access. Loaded before containers start. Measured in the base image.
- **No shell access:** SSH disabled, all serial consoles disabled (ttyS0-3, hvc0, ttyAMA0), all cloud agents removed (SSM, guest-agent, WALinuxAgent, ocid), rescue.service and emergency.service disabled. Build-time assertions fail the image if any of these leak in.
- **No cloud-init:** Removed from the image. User-data scripts cannot execute. (On Azure, user-data is hashed into the runtime claims and covered by the attestation; on other clouds, its absence is enforced by not having the agent installed.)
- **Firewall:** Only ports 443 (HTTPS) and 80 (Let's Encrypt) open. All other inbound traffic dropped.
- **Read-only root:** dm-verity + volatile overlay. No persistent writes to the root filesystem.
- **ZFS encryption:** Data partition encrypted with a key sealed to the vTPM (unseals only when PCRs match blessed values). An operator who boots a modified image can't read the data partition.

**What this link proves:** Even with physical access to the machine, an operator cannot inject code, open a shell, modify the running software, or read the encrypted data without producing an attestation failure.

**What breaks it:** A kernel privilege escalation that bypasses seccomp/AppArmor (mitigated by running a minimal, pinned kernel). A container escape from gVisor (defense-in-depth — gVisor + seccomp + AppArmor + read-only root).

## Verification protocol

A remote verifier performs these steps:

1. **Request attestation:** Send a nonce to the Safebox's `/attestation/challenge` endpoint.
2. **Receive report:** Get back the hardware attestation report (SNP report or NitroTPM document) containing the nonce and measurement values.
3. **Validate hardware signature:** Check the report's signature against the pinned root certificate (AMD ARK for SEV-SNP, Nitro CA for NitroTPM, Intel root for TDX). Verify the full certificate chain.
4. **Check nonce:** Confirm the nonce in the report matches the one sent — proves liveness, prevents replay.
5. **Compare measurements:** Compare the measurement values in the report against the M-of-N blessed set published in the transparency log. If any value differs, the box is running different software.
6. **Check revocation:** Verify no auditor key in the blessing signature set has been revoked.
7. **Verdict:** All checks pass → the hardware-authenticated measurement satisfies the relying party's auditor policy. Full image integrity and memory confidentiality depend on the technology and the approved measured-boot chain. Any check fails → reject.

The relying-party CLI (`attestation/verify/verify-attestation.py`) integrates raw hardware and auditor verification. The Safenet Node adapter is available but must be wired to real evidence acquisition and trusted configuration; automatic fleet-wide verification is not established by this change.

## Cross-cloud normalization

The primary attestation path normalizes on AMD SEV-SNP. The SNP attestation report format is cloud-agnostic — same 1184-byte structure, same VCEK→ASK→ARK chain, same AMD root, regardless of whether the box runs on AWS, GCP, Azure, or OCI. The verifier implementation (`attestation/verify/hardware/validate-quote.py`) handles all four clouds with the same AMD chain.

| Cloud | Instance families | TEE | Hardware root | Memory encryption proof |
|-------|------------------|-----|---------------|------------------------|
| AWS | m6a, c6a, r6a | SEV-SNP | AMD VCEK→ASK→ARK | Implicit in SNP report |
| GCP | C3D, N4A, C4A | SEV-SNP | AMD VCEK→ASK→ARK | Implicit in SNP report + PCR 0 `EV_NONHOST_INFO` |
| Azure | DCasv5, ECasv5 | SEV-SNP | AMD VCEK→ASK→ARK | Implicit in SNP report + runtime claims |
| OCI | E5, E6 | SEV-SNP | AMD VCEK→ASK→ARK | Implicit in SNP report + EAR `runtime-opaque` |
| AWS (secondary) | m6i, g5, g6 | NitroTPM | AWS Nitro CA | Inferred from instance type (weaker) |
| GCP (secondary) | C3, N4 | TDX | Intel PCK→root | Implicit in TD Quote |
| Azure (secondary) | DCesv5, ECesv5 | TDX | Intel PCK→root | Implicit in TD Quote |

For GPU workloads on AWS (g5, g6), NitroTPM is currently the only option — these instances don't support SEV-SNP. The NitroTPM path provides boot chain attestation but weaker memory encryption proof. GPU instances with SEV-SNP support would close this gap.

## Known gaps (must be resolved before production)

### Gap 1: NixOS path missing dm-verity

`nixos/modules/measured-boot.nix` configures Lanzaboote UKI + TPM2 for measured boot, but does not wire dm-verity on the root filesystem. The Amazon Linux path (Path 1) has dm-verity via `common/image/build-verity-root.sh`. The NixOS path (Path 2) measures the boot chain (PCR values match) but does not integrity-protect the root filesystem (a modified block could be read without detection).

**Fix:** Add dm-verity to the NixOS image build. Options: (a) NixOS's `boot.initrd.systemd.root` with verity hash, (b) build the NixOS rootfs as a verity disk using the same `build-verity-root.sh` approach, with the root hash embedded in the UKI's command line (measured by Lanzaboote into PCR 11). NixOS doesn't have production dm-verity support yet — the community has boot-time Nix store signature verification (NixOS Discourse #36793) but not block-level verity. The practical path is option (b): build the rootfs outside Nix, apply verity, and use the resulting image with the Nix-built UKI.

### Gap 2: Hardware evidence versus whole-image assurance

The integrated verifier now rejects SNP debug and migration policies, requires
VMPL 0, a configured minimum TCB and guest SVN, pinned AMD ARK, and a matching
challenge/key binding. SNP launch measurement alone does not prove the running
root filesystem or cloud identity. NitroTPM establishes measured boot, not
SNP/TDX memory encryption. See [integrated verifier runbook](../attestation/verify/HARDWARE-VERIFICATION.md).

### Gap 3: Docker image digests not pinned

`docker-compose.yml` uses mutable tags (`mariadb:11.2`, `redis:7.2`, `nginx:1.25`). These can point to different bytes if rebuilt by the upstream maintainer.

**Fix:** Pin every image to `@sha256:...` digest. The `PRE-AMI-RUNBOOK.md` Phase 3 describes this step but it hasn't been done yet.

### Gap 4: Model weight hashes are mostly placeholders

Only `chatterbox-turbo.json` has a real SHA-256. The rest have `PLACEHOLDER` or `CAPTURE_FROM_HF_AT_PINNED_REV`. Without real hashes, the manifest can't verify the model weights.

**Fix:** For each model, download at a pinned HuggingFace revision, compute per-shard SHA-256, fill the manifest, and have M-of-N auditors sign the manifest hash. The `safebox-models` CLI already has the verification logic — it just needs real hashes to verify against.

### Gap 5: TDX live validation

The v4 quote parser extracts MRTD at full-quote byte 184 (body byte 136),
RTMR0–3 and the signed configuration/attribute fields. It checks the report
binding at full-quote byte 568 and accepts only DCAP QVL success with fresh
collateral and result OK. Live vendor quote and collateral tests remain required;
quote v5 is not yet supported.

### Gap 6: cloud-init absence not measured

The seal removes cloud-init from the image, but the measurement doesn't explicitly assert "cloud-init is absent." An operator who re-adds cloud-init would change the dm-verity root hash (caught by Link 3), but only if dm-verity is wired (see Gap 1).

**Fix:** With dm-verity in place, this gap closes automatically — any file addition changes the root hash. As a defense-in-depth measure, add a build-time assertion in `nixos/modules/hardening.nix` (like the existing SSH and SSM assertions) that fails the build if the cloud-init package is in the closure.

## Post-quantum readiness

The current attestation chain uses classical cryptography: ES384/ES256 (hardware quotes), Ed25519 (M-of-N blessings), SHA-256/SHA-384 (hashes). Post-quantum migration is documented in `docs/SECURITY-HARDENING.md`:

- Hardware quotes will transition to PQ signatures as AMD/Intel/AWS add support
- M-of-N blessings will use dual signatures: Ed25519 + ML-DSA-65 (Dilithium)
- TLS attestation channel uses hybrid X25519MLKEM768 (already implemented)
- Hash functions (SHA-256, SHA-384) are quantum-resistant for preimage and collision attacks at current security levels

## Files

| File | Role in the chain |
|------|-------------------|
| `attestation/verify/hardware/validate-quote.py` | Link 1: Validates hardware signature, extracts measurement |
| `attestation/verify/hardware/trust-roots/*.der` | Link 1: Pinned root certificates (AMD, Nitro, Intel) |
| `attestation/measure/precompute-measurement.py` | Link 2: Computes expected measurements from build artifacts |
| `attestation/bless/bless-measurement.py` | Link 2: M-of-N signing of blessed measurements |
| `attestation/bless/transparency-log.py` | Links 2+4: Append-only log of all blessings |
| `common/image/build-verity-root.sh` | Link 3: Builds dm-verity root filesystem |
| `common/image/grub.cfg.tmpl` | Link 3: Embeds verity root hash in kernel cmdline |
| `common/image/compute-expected-pcrs.sh` | Links 2+3: Computes expected PCRs from kernel+initrd+cmdline |
| `attestation/image-seal/seal-image.sh` | Links 2+3: Normalizes nondeterminism for reproducible measurement |
| `attestation/image-seal/nondeterminism-checklist.json` | Link 3: 26+ sources of nondeterminism to normalize |
| `attestation/app-layers/verify-app-layer.py` | Link 4: Verifies per-file SHA-256 in artifact manifests |
| `attestation/storage-mappings/verify-mapping.py` | Link 4: Verifies storage volume → container mappings |
| `nixos/modules/measured-boot.nix` | Link 2: Lanzaboote UKI + TPM2 measured boot |
| `nixos/modules/hardening.nix` | Link 5: Zero shell access, disabled agents, build assertions |
| `nixos/modules/containers.nix` | Link 5: seccomp + AppArmor profiles in measured base |
| `attestation/seal/seal-key-to-policy.sh` | Link 5: TPM-sealed ZFS key with PCR policy |
| `attestation/verify/service.py` | Verification: Safenet attestation verification service |
| `attestation/verify/verify-attestation.py` | Verification: CLI attestation check |
| `attestation/revoke/revocation-feed.py` | Verification: Auditor key revocation |
