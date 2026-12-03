# Building a Safebox

Two paths. Both produce a sealed, SSH-removed, hardened image with dm-verity, measured boot, and SEV-SNP attestation. Path 1 (Ubuntu) is the primary production path, tested on all four clouds. Path 2 (NixOS) is the secondary path, offering reproducible builds as an optional convenience for auditors who want to rebuild from source rather than inspect the audit image.

The security chain is the same on both paths: dm-verity root filesystem → verity root hash in kernel cmdline → measured into PCRs by the signed bootloader → hardware attestation quote signed by the TEE (SEV-SNP or NitroTPM) → M-of-N blessed measurement. See `docs/ATTESTATION.md` for the full chain.

## Path 1 — Ubuntu 24.04 (primary, all four clouds)

The production path. Builds a dm-verity-protected image on Ubuntu 24.04 LTS with version-pinned packages, 47 FORBIDDEN packages, hardened dracut initrd (no emergency shell, no cloud-init), and a two-image workflow (audit AMI with SSH for inspection → seal → production AMI without SSH). Works on AWS, GCP, Azure, and OCI.

**Prerequisites:** AWS CLI configured, an AWS account with the IAM policy in `aws/scripts/iam-policy-safebox-builder.json`, jq, and a running EC2 instance with an attached ZFS pool (`safebox-pool`) as the build target (or build from a clean Amazon Linux 2023 AMI).

**Build:**

```
# 1. Start from a clean Amazon Linux 2023 instance
# 2. Clone this repo
git clone https://github.com/Safebots/Infrastructure.git
cd Infrastructure

# 3. Install the base (packages, ZFS, Docker, SNI proxy, Qbix webserver, Node, hardening)
sudo bash aws/scripts/components/base/install-base.sh

# 4. Install the system component (the Node.js host service)
sudo bash aws/scripts/components/system/install-system.sh

# 5. Seal (remove SSH, normalize nondeterminism, assert no forbidden agents)
sudo bash attestation/image-seal/seal-image.sh

# 6. Create the AMI from the sealed instance
aws ec2 create-image --instance-id <instance-id> --name "safebox-sealed-$(date +%Y%m%d)"
```

Full detail: [`aws/docs/QUICKSTART.md`](aws/docs/QUICKSTART.md). Build pipeline: [`aws/scripts/build-ami.sh`](aws/scripts/build-ami.sh).

**Verification:** M-of-N auditors SSH into the audit AMI, inspect every binary, config file, and systemd unit. If they find nothing wrong, they sign the dm-verity root hash of the production (sealed) image. That signed measurement is what every verifier checks from then on. The audit + seal + blessing workflow is the verification model — auditors inspect the actual binary, not a source-level reconstruction.

**All four clouds:** The build script exists per cloud (`aws/scripts/build-image.sh`, `gcp/scripts/build-image.sh`, `oci/scripts/build-image.sh`). They share `common/base/install-base.sh` (packages, hardening, FORBIDDEN list) and `common/image/build-verity-root.sh` (dm-verity disk layout). Cloud-specific differences: kernel package (`linux-aws`, `linux-gcp`, `linux-oracle`), image capture format (AMI, GCE image, qcow2), and cloud agent FORBIDDEN entries.

## Path 2 — NixOS (secondary, all six clouds)

The reproducible path. One pinned flake produces sealed images for all clouds. Adds the convenience that an auditor can rebuild from the flake and get the same measurement — but this is optional, not required for security. The Ubuntu path's audit AMI inspection is equally valid for verification.

**Prerequisites:** A machine with Nix 2.18+ installed, flakes enabled, and network access to `cache.nixos.org` and `github.com`. (This cannot run in the CI container — it needs a real Nix evaluator with cache access.)

**Build:**

```
cd nixos

# 1. Pin nixpkgs to NixOS 26.05 (current stable)
#    Edit flake.nix: replace PIN_ME_TO_A_COMMIT_SHA with:
#      nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

# 2. Lock the flake (THIS is the reproducibility guarantee)
nix flake lock
git add flake.lock && git commit -m "pin nixpkgs 26.05"

# 3. Build the sealed image for your cloud
nix build .#ami          # AWS (sealed, no SSH)
nix build .#gce          # GCP
nix build .#azure        # Azure
nix build .#oci          # Oracle
nix build .#ibm          # IBM
nix build .#alibaba      # Alibaba

# Or build the builder (has SSH, for initial setup):
nix build .#ami-builder  # AWS builder (SSH-ingress, disposable)

# 4. Register the image on your cloud
#    AWS:     aws ec2 register-image ...
#    GCP:     gcloud compute images import ...
#    Azure:   upload VHD to Compute Gallery ...
#    OCI:     oci compute image import ...
#    (per-cloud details in Nix.md)

# 5. Launch with confidential compute enabled
#    AWS:     --cpu-options AmdSevSnp=enabled
#    GCP:     --confidential-compute-type=SEV_SNP
#    Azure:   --security-type ConfidentialVM
#    OCI:     Confidential Computing on E5/E6
#    (per-cloud flags in Nix.md and the README)
```

**Status:** the flake, all modules, and all host configs are written and parser-verified. The parity with the dnf base is proven (`nixos/PARITY.md`). What's gated is the first real build — step 1–2 above (~30 min on a Nix machine). See [`nixos/TURN1-RUNBOOK.md`](nixos/TURN1-RUNBOOK.md) for the copy-pasteable steps with every blocker pre-triaged, and [`Nix-turns.md`](Nix-turns.md) for the full 4-turn plan.

**What the NixOS path gives you that the dnf path doesn't:** reproducible measurements (independent verification), all six clouds from one config, the two-image construction (builder → seal → attested image) with deterministic sealing, and the multi-cloud attestation story. This is the production target.

## The two-image construction (both paths)

Both paths produce a sealed image the same way:

1. **Image 1, the builder** — has SSH so you can configure it. Disposable.
2. **The seal** (`attestation/image-seal/seal-image.sh`) — removes SSH, host keys, all cloud agents (SSM, WALinuxAgent, google-guest-agent, EC2 Instance Connect, OS Login, Azure Arc, OCI agent, Alibaba assistant), serial consoles (ttyS0-3, hvc0, ttyAMA0), emergency/rescue shells, logs, caches, machine-id, and normalizes all timestamps to a fixed epoch. Asserts nothing forbidden survived.
3. **Image 2, the attested image** — the snapshot of the sealed builder. This is what the TPM measures. No SSH, no console, no shell, no package manager, no way in.

The attested measurement is of the **actual snapshotted sealed image**, not a theoretical reproducible build. The reproducible NixOS build is for comparison and verification — an independent party rebuilds, seals, and compares. The thing that's attested and running is the actual snapshot.

## The sandbox variant (optional)

For testing untrusted code, a separate build target wraps the sealed Safebox in one more layer (inner NixOS microVM + MITM interceptor). See [`sandbox/BUILD.md`](sandbox/BUILD.md).

```
nix build .#sandbox-outer    # outer host (base + interceptor wrapper)
nix build .#sandbox-inner    # inner microVM (single NIC, CA in trust store)
```

## After building

- **Run the test suite:** `bash tests/run-all.sh` (42 suites, all in-repo)
- **Install models:** use [`cli/safebox-models/`](cli/safebox-models/) to install model weights via the system component's `/models/install` API
- **Per-cloud attestation:** [`attestation/TURN3-ATTESTATION-RUNBOOK.md`](attestation/TURN3-ATTESTATION-RUNBOOK.md)
- **Full reference:** [`Nix.md`](Nix.md), the [README](README.md)
