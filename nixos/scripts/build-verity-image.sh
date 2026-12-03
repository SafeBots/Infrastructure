#!/usr/bin/env bash
# nixos/scripts/build-verity-image.sh
#
# Bridges the NixOS build path with the shared dm-verity pipeline.
#
# 1. Builds the raw NixOS image via nixos-generators
# 2. Extracts the rootfs into a staging directory
# 3. Calls common/image/build-verity-root.sh to create a 4-partition GPT
#    disk with dm-verity (same format as the Ubuntu path)
# 4. Patches the UKI kernel cmdline with the computed verity root hash
# 5. Re-signs the UKI with Lanzaboote
# 6. Outputs the final image ready for AMI/GCE/Azure/OCI registration
#
# Usage:
#   ./build-verity-image.sh <cloud> [signing-key-dir]
#
# Where <cloud> is: aws | gcp | azure | oci | ibm | alibaba
#
# Prerequisites:
#   - Nix 2.18+ with flakes
#   - nixpkgs pinned in flake.nix (not PIN_ME_TO_A_COMMIT_SHA)
#   - Secure Boot signing keys in <signing-key-dir>
#   - cryptsetup (for veritysetup)
#   - sbsign (for UKI re-signing)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
FLAKE_DIR="$SCRIPT_DIR/.."

CLOUD="${1:?Usage: build-verity-image.sh <cloud> [signing-key-dir]}"
SIGNING_KEY_DIR="${2:-/var/lib/safebox/secureboot}"

# Map cloud name to nixos-generators format and flake output
case "$CLOUD" in
  aws)     FORMAT="amazon"; FLAKE_ATTR="ami-raw" ;;
  gcp)     FORMAT="gce";    FLAKE_ATTR="gce-raw" ;;
  azure)   FORMAT="azure";  FLAKE_ATTR="azure-raw" ;;
  oci)     FORMAT="raw";    FLAKE_ATTR="oci-raw" ;;
  ibm)     FORMAT="raw";    FLAKE_ATTR="ibm-raw" ;;
  alibaba) FORMAT="raw";    FLAKE_ATTR="alibaba-raw" ;;
  *) echo "Unknown cloud: $CLOUD"; exit 1 ;;
esac

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "=== Phase 1: Build raw NixOS image ==="
nix build "$FLAKE_DIR#$FLAKE_ATTR" --out-link "$WORK_DIR/raw-image"

RAW_IMAGE="$(readlink -f "$WORK_DIR/raw-image")"
echo "Raw image: $RAW_IMAGE"

echo "=== Phase 2: Extract rootfs ==="
STAGING="$WORK_DIR/rootfs"
mkdir -p "$STAGING"

# Mount the raw image and copy rootfs contents.
# NixOS images have a single ext4 partition or a simple GPT.
LOOP_DEV="$(losetup --find --show --partscan "$RAW_IMAGE")"
trap 'losetup -d "$LOOP_DEV" 2>/dev/null; rm -rf "$WORK_DIR"' EXIT

# Find the root partition (largest ext4)
ROOT_PART=""
for part in "${LOOP_DEV}p"*; do
  if blkid -o value -s TYPE "$part" 2>/dev/null | grep -q ext4; then
    ROOT_PART="$part"
  fi
done

if [ -z "$ROOT_PART" ]; then
  # Single partition image
  ROOT_PART="$LOOP_DEV"
fi

mount -o ro "$ROOT_PART" "$WORK_DIR/mnt"
cp -a "$WORK_DIR/mnt/." "$STAGING/"
umount "$WORK_DIR/mnt"
losetup -d "$LOOP_DEV"

echo "Rootfs extracted: $(du -sh "$STAGING" | cut -f1)"

echo "=== Phase 3: Build verity disk ==="
# build-verity-root.sh creates a 4-partition GPT:
#   1. EFI System Partition
#   2. Root (ext4, read-only, verity-protected)
#   3. Verity hash partition
#   4. Data (empty, for ZFS — created separately at first boot)
#
# It outputs:
#   manifests/verity.json — {rootHash, rootPartUUID, hashPartUUID, ...}
#   <output-image>.raw — the final disk image

OUTPUT_IMAGE="$WORK_DIR/safebox-${CLOUD}.raw"
MANIFEST_DIR="$WORK_DIR/manifests"
mkdir -p "$MANIFEST_DIR"

"$REPO_ROOT/common/image/build-verity-root.sh" \
  --source-dir "$STAGING" \
  --output "$OUTPUT_IMAGE" \
  --manifest-dir "$MANIFEST_DIR" \
  --cloud "$CLOUD"

ROOT_HASH="$(jq -r '.rootHash' "$MANIFEST_DIR/verity.json")"
echo "dm-verity root hash: $ROOT_HASH"

echo "=== Phase 4: Patch UKI with verity root hash ==="
# The NixOS UKI was built with roothash=FILLED_BY_BUILD in the cmdline.
# We need to:
#   1. Extract the UKI from the EFI partition
#   2. Replace FILLED_BY_BUILD with the actual root hash
#   3. Re-sign with the Secure Boot key
#
# The EFI partition is partition 1 of the output image.

EFI_MOUNT="$WORK_DIR/efi"
mkdir -p "$EFI_MOUNT"

LOOP_OUT="$(losetup --find --show --partscan "$OUTPUT_IMAGE")"
trap 'losetup -d "$LOOP_OUT" 2>/dev/null; rm -rf "$WORK_DIR"' EXIT

mount "${LOOP_OUT}p1" "$EFI_MOUNT"

# Find the UKI (Lanzaboote puts it in EFI/Linux/)
UKI_PATH="$(find "$EFI_MOUNT" -name '*.efi' -path '*/Linux/*' | head -1)"
if [ -z "$UKI_PATH" ]; then
  UKI_PATH="$(find "$EFI_MOUNT" -name 'BOOTX64.EFI' | head -1)"
fi

if [ -z "$UKI_PATH" ]; then
  echo "ERROR: No UKI found in EFI partition"
  exit 1
fi

echo "Found UKI: $UKI_PATH"

# Extract the .cmdline section, patch it, replace it, re-sign.
objcopy --dump-section .cmdline="$WORK_DIR/cmdline.txt" "$UKI_PATH"
sed -i "s/roothash=FILLED_BY_BUILD/roothash=$ROOT_HASH/" "$WORK_DIR/cmdline.txt"

# Verify the patch took
if ! grep -q "roothash=$ROOT_HASH" "$WORK_DIR/cmdline.txt"; then
  echo "ERROR: Failed to patch roothash into UKI cmdline"
  exit 1
fi

# Replace the .cmdline section
objcopy --update-section .cmdline="$WORK_DIR/cmdline.txt" "$UKI_PATH"

# Re-sign with Secure Boot key
if [ -f "$SIGNING_KEY_DIR/db.key" ] && [ -f "$SIGNING_KEY_DIR/db.crt" ]; then
  sbsign --key "$SIGNING_KEY_DIR/db.key" \
         --cert "$SIGNING_KEY_DIR/db.crt" \
         --output "$UKI_PATH" \
         "$UKI_PATH"
  echo "UKI re-signed with Secure Boot key"
else
  echo "WARNING: No signing keys at $SIGNING_KEY_DIR — UKI not signed"
  echo "         (acceptable for development; production requires signing)"
fi

umount "$EFI_MOUNT"
losetup -d "$LOOP_OUT"

echo "=== Phase 5: Compute expected PCRs ==="
"$REPO_ROOT/common/image/compute-expected-pcrs.sh" \
  --image "$OUTPUT_IMAGE" \
  --manifest-dir "$MANIFEST_DIR"

echo "=== Done ==="
echo "Output image: $OUTPUT_IMAGE"
echo "Verity manifest: $MANIFEST_DIR/verity.json"
echo "Root hash: $ROOT_HASH"
echo ""
echo "Next steps:"
echo "  1. Boot the image on a real instance"
echo "  2. Verify dm-verity: dmsetup status (should show verity target)"
echo "  3. Read TPM PCRs: tpm2_pcrread sha256:4,7,8,9,12"
echo "  4. Compare against $MANIFEST_DIR/expected-pcrs.json"
echo "  5. Seal: attestation/image-seal/seal-image.sh"
echo "  6. Register as $CLOUD image"
