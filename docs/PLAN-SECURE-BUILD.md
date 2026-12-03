# Plan: Secure Build for Both Paths

This plan closes every identified security gap in both the NixOS and Ubuntu build paths, so that a Safebox AMI (or equivalent image on GCP/Azure/OCI) can be built with no opportunity for an attacker to inject anything — from silicon through boot to running process.

## Current state

Two build paths exist. They share `common/image/build-verity-root.sh`, `attestation/image-seal/seal-image.sh`, and the Terraform modules, but diverge on everything else.

**Ubuntu path (Path 1)** — mature, all four clouds:
- dm-verity: YES (4-partition GPT, root hash in kernel cmdline, measured into PCR 8)
- Sealed initrd: YES (dracut 90safebox module, emergency shell masked, `rd.shell=0 rd.emergency=reboot`)
- cloud-init removed: YES (FORBIDDEN list in install-base.sh, build fails if present)
- Package pinning: YES (47 FORBIDDEN packages, version-pinned apt, sha256 for OpenSSL/Node tarballs)
- Two-image workflow: YES (audit AMI with SSH → seal → production AMI without SSH)
- GRUB: still present (password-protected but not removed)

**NixOS path (Path 2)** — has modules but no dm-verity:
- dm-verity: NO (flake outputs via nixos-generators produce standard ext4 root images)
- Measured boot: YES (Lanzaboote UKI + TPM2)
- Kernel cmdline hardening: NO (no `roothash=`, no `systemd.volatile=overlay`, no `lockdown=integrity`)
- cloud-init: not explicitly FORBIDDEN (not in closure by default, but no build assertion)
- GRUB: should be absent (Lanzaboote replaces systemd-boot) but nixos-generators' Amazon format may include it
- Seal: YES (shared seal-image.sh)

## Changes by component

### 1. NixOS dm-verity integration

**Problem:** `nixos-generators` produces standard cloud images without dm-verity. The `build-verity-root.sh` script exists but is only called by the Ubuntu build flow.

**Solution:** Add a post-processing step to the NixOS build that takes the nixos-generators output, extracts the rootfs, and rewrites it as a verity disk using the shared `build-verity-root.sh`.

New script: `nixos/scripts/build-verity-image.sh`
```
1. nix build .#ami-raw   (standard nixos-generators image, ext4 root)
2. Mount the raw image, extract rootfs to a staging directory
3. Call common/image/build-verity-root.sh with the staging directory as input
4. Output: 4-partition GPT disk with verity, same format as Ubuntu path
5. Register as AMI / GCE image / Azure VHD / OCI qcow2
```

The flake gains new outputs: `.#ami` (the verity image, production), `.#ami-raw` (the standard image, for debugging only). Same for all clouds.

**Files to create:**
- `nixos/scripts/build-verity-image.sh` — orchestrates the nix build → verity rewrite → image capture pipeline

**Files to modify:**
- `nixos/flake.nix` — add `-raw` outputs for each cloud, add post-build hook documentation

### 2. NixOS kernel cmdline hardening

**Problem:** `measured-boot.nix` doesn't set the security-critical kernel parameters that the Ubuntu path's `grub.cfg.tmpl` has.

**Solution:** Add kernel parameters to `measured-boot.nix`. These get embedded in the Lanzaboote UKI and measured into PCRs.

**Add to `nixos/modules/measured-boot.nix`:**
```nix
boot.kernelParams = [
  "roothash=FILLED_BY_BUILD"     # replaced by build-verity-image.sh after verity hash is computed
  "systemd.volatile=overlay"      # read-only root with tmpfs writes
  "lockdown=integrity"            # prevent root from accessing /dev/mem, kexec, raw I/O
  "rd.shell=0"                    # no rescue shell in initrd
  "rd.emergency=reboot"           # reboot on initrd failure, don't drop to shell
];
```

The `roothash=FILLED_BY_BUILD` placeholder is replaced by `build-verity-image.sh` after computing the verity hash — it patches the UKI's embedded cmdline and re-signs with Lanzaboote.

### 3. NixOS initrd minimization

**Problem:** NixOS's default initrd includes systemd and potentially unnecessary modules. No explicit FORBIDDEN list for the initrd contents.

**Solution:** Create a `nixos/modules/minimal-initrd.nix` module:

```nix
# Only the kernel modules needed for block I/O + dm-verity
boot.initrd.availableKernelModules = [ "nvme" "virtio_blk" "virtio_scsi" "dm_verity" "dm_mod" ];
boot.initrd.kernelModules = [ "dm_verity" ];

# No network in initrd
boot.initrd.network.enable = false;

# No emergency shell
systemd.enableEmergencyMode = false;
boot.initrd.systemd.emergencyAccess = false;

# Assertions: fail the build if these are in the closure
assertions = [
  { assertion = !config.services.cloud-init.enable;
    message = "cloud-init must not be in the Safebox closure"; }
  { assertion = !config.services.openssh.enable;
    message = "SSH must not be in the production Safebox closure"; }
  { assertion = config.boot.loader.grub.enable == false;
    message = "GRUB must not be in the Safebox closure — use Lanzaboote UKI"; }
];
```

**Files to create:**
- `nixos/modules/minimal-initrd.nix`

**Files to modify:**
- `nixos/flake.nix` — import the new module in `nixosConfigurations.safebox`

### 4. Remove GRUB from both paths

**Problem:** Both paths still include GRUB. The Ubuntu path uses it password-protected; the NixOS path should use Lanzaboote UKI-only boot. GRUB is an unnecessary attack surface — it has its own shell, config parser, and module loader.

**Solution — NixOS path:** Lanzaboote already replaces systemd-boot with direct UKI boot. Add the build assertion (above) that fails if GRUB is in the closure. Ensure nixos-generators doesn't pull GRUB in for the Amazon image format — if it does, use the `raw` format and handle partitioning in `build-verity-image.sh` instead.

**Solution — Ubuntu path:** Replace GRUB with `systemd-boot` or direct UKI boot via `dracut --uefi`. The dracut 90safebox module already exists. The change:
1. Build the UKI with dracut: `dracut --uefi --kernel-cmdline="roothash=... systemd.volatile=overlay lockdown=integrity rd.shell=0 rd.emergency=reboot"`
2. Install the signed UKI directly to the EFI System Partition as `\EFI\BOOT\BOOTX64.EFI`
3. Remove `grub-efi-amd64-signed` and `shim-signed` from the package list
4. Add `grub-efi-amd64-signed` and `shim-signed` to the FORBIDDEN list in `install-base.sh`

This is a significant change to the Ubuntu path. If GRUB removal creates compatibility issues with certain cloud image formats (some clouds expect GRUB in the EFI partition), the fallback is to keep GRUB but make it a minimal stub that chainloads the UKI with no interactive mode — `grub.cfg` reduced to a single `chainloader` command, no GRUB modules loaded, no shell available.

**Files to modify:**
- `common/image/grub.cfg.tmpl` — replace with UKI direct boot, or reduce to chainloader stub
- `common/base/install-base.sh` — remove GRUB packages or add to FORBIDDEN
- `aws/scripts/build-image.sh`, `gcp/scripts/build-image.sh`, `oci/scripts/build-image.sh` — update EFI partition setup

### 5. Terraform: SEV-SNP as default, correct instance types

**Problem:** AWS defaults to `m5.xlarge` (no SEV-SNP). OCI defaults to E4 (SEV, not SEV-SNP). AWS has `tpm_support` commented out.

**Changes:**

**`aws/terraform/main.tf`:**
- Default instance type: `m6a.xlarge` (supports SEV-SNP)
- Uncomment `tpm_support = "v2.0"`
- Add variable validation: if `skip_confidential_compute` is false, instance type must be in the SEV-SNP family (m6a, c6a, r6a)
- Root EBS: `encrypted = false` for the public AMI build variant (new variable `public_ami = false`; when true, root EBS is unencrypted for marketplace distribution)
- Data EBS: always `encrypted = true`, KMS key from variable (customer's key)

**`aws/terraform-console/main.tf`:**
- Same instance type and tpm changes for both console and inner instances

**`terraform/modules/aws/main.tf`:**
- Uncomment `tpm_support = "v2.0"` (line 29)
- Default instance type to `m6a.xlarge`

**`terraform/modules/oci/main.tf`:**
- Default shape: `VM.Standard.E5.Flex` (SEV-SNP, not E4 which is SEV only)

**`terraform/modules/gcp/main.tf`:**
- Instance type: `c3d-standard-4` (current SEV-SNP family, replaces older `n2d-standard-4`)

**All modules:**
- Add firewall/security group rules where missing (GCP, Azure, OCI) — HTTPS 443, challenge 8443, nothing else inbound

### 6. Pin Docker image digests

**Problem:** `docker-compose.yml` uses mutable tags.

**Solution:** Run `resolve-digests.sh` (already exists in repo root) to resolve every image tag to `@sha256:...`. Commit the results.

**Files to modify:**
- `docker-compose.yml` — replace all tag references with digest pins
- `resolve-digests.sh` — verify it handles all images in the compose file

### 7. Fill model weight hashes

**Problem:** Most model manifests have placeholder hashes.

**Solution:** For each model at a pinned HuggingFace revision:
1. Download all shards
2. Compute per-shard SHA-256
3. Fill the manifest
4. Have M-of-N auditors sign the manifest hash
5. Commit

This is a production pipeline task. The code is ready (`safebox-models` CLI has the verify logic). The manifests need real values.

**Files to modify:**
- `model-runners/vllm/manifests/*.json` — fill sha256 fields
- `model-runners/whisper/manifests/*.json` — add per-file sha256 (currently absent)
- `model-runners/*/manifests/*.json` — all remaining manifests

### 8. Fix validate-quote.py

**Status:** An integrated raw-quote verifier is now implemented; live hardware
validation is still required. See `attestation/verify/HARDWARE-VERIFICATION.md`.
TDX v4 uses body MRTD offset 136, report-data offset 520; SNP uses its actual
policy, VMPL and TCB fields. NitroTPM uses signed COSE evidence, not instance-type
inference. Do not treat a diagnostic JSON file as verified evidence.

**Whether to port to Node:** The attestation tooling (17 Python files) could be Node. The heavy lifting is shelling out to `snpguest` (Rust binary) and `tpm2-tools` (C) regardless. The crypto (COSE, Ed25519, cert chain validation) has Node equivalents. This is a separate effort — the security fixes above are independent of language. Port later when model runners move to U and Python can leave the image.

### 9. Remove bootstrap-safebox.sh or gate it

**Problem:** `aws/scripts/bootstrap-safebox.sh` is an easy onboarding path with no security hardening — no dm-verity, no Secure Boot, no FORBIDDEN list, no sealed image.

**Solution:** Either:
- (a) Remove it entirely and point users to `build-image.sh`
- (b) Keep it but add a prominent `⚠️ DEVELOPMENT ONLY` banner and a build-time check that refuses to register it as a production AMI (no attestation blessing possible)
- (c) Make it call the same hardening pipeline as `build-image.sh` but on a running instance (effectively the same amount of work)

Option (b) is pragmatic — it's useful for getting a dev box running quickly. Add a `SAFEBOX_DEV_MODE=1` marker file that the attestation verifier checks and rejects.

**Files to modify:**
- `aws/scripts/bootstrap-safebox.sh` — add dev-mode marker, warning banner

### 10. Update ATTESTATION.md with the fixes

After implementing the above, update `docs/ATTESTATION.md` to:
- Remove the gaps that have been closed
- Document the final boot chain for both paths (NixOS and Ubuntu)
- Add the specific PCR values expected for a blessed build
- Add the verification commands a customer would run

## Implementation order

The changes have dependencies. This is the order:

**Phase A — Foundation (no security changes, enables the rest):**
1. Pin nixpkgs in `nixos/flake.nix` (required for any NixOS build)
2. Run `resolve-digests.sh` to pin Docker image digests
3. Fix TDX offset in `validate-quote.py`
4. Add SEV-SNP POLICY check in `validate-quote.py`
5. Gate `bootstrap-safebox.sh` as dev-only

**Phase B — NixOS dm-verity (closes the biggest gap):**
6. Create `nixos/modules/minimal-initrd.nix` with build assertions
7. Add kernel cmdline hardening to `measured-boot.nix`
8. Create `nixos/scripts/build-verity-image.sh`
9. Update `nixos/flake.nix` with new outputs and module imports
10. Test: `nix build .#ami` → boot → verify dm-verity active, PCRs match

**Phase C — Terraform hardening:**
11. AWS: default to `m6a.xlarge`, uncomment tpm_support, add public_ami variant
12. OCI: default to E5.Flex
13. GCP: update to c3d-standard-4
14. All clouds: add firewall/security group rules where missing
15. Azure: change encryption type to `DiskWithVMGuestState`

**Phase D — GRUB removal:**
16. Ubuntu path: build UKI with dracut, remove GRUB from package list
17. Test on all four clouds (EFI boot without GRUB may need cloud-specific handling)
18. NixOS path: add GRUB assertion (should already be absent via Lanzaboote)
19. Fallback if direct UKI boot fails on a cloud: GRUB stub with chainloader only

**Phase E — Model manifests (production pipeline):**
20. Download each model at pinned revision
21. Compute per-shard SHA-256
22. Fill manifests, sign with M-of-N
23. Commit

**Phase F — Documentation:**
24. Update ATTESTATION.md
25. Update BUILD.md
26. Update PRE-AMI-RUNBOOK.md
27. Update per-cloud INSTRUCTIONS.md

## What I cannot do from this container

Some of these changes require real hardware or cloud access that isn't available here:

- **Pin nixpkgs:** I can set it to `nixos-25.05` or `nixos-26.05` but can't verify the specific commit SHA is correct without `nix flake lock` running against the real registry.
- **Resolve Docker digests:** Requires pulling images from Docker Hub, which needs network access to `registry-1.docker.io` (blocked by this container's allowlist).
- **Fill model weight hashes:** Requires downloading multi-GB model files from HuggingFace.
- **Test the NixOS build:** Requires a Nix evaluator with cache access.
- **Test GRUB removal:** Requires booting on real cloud instances to verify EFI direct boot works per cloud.
- **Test SEV-SNP attestation:** Requires an SEV-SNP instance to get a real hardware quote.
- **Verify PCR values:** Requires booting the sealed image and reading TPM PCRs.

Everything else — the NixOS modules, the scripts, the Terraform changes, the assertions, the `validate-quote.py` fixes, the documentation — I can write and commit from here. The result will be code that is structurally correct and ready for hardware testing.
