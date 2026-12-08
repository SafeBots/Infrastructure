#!/usr/bin/env bash
# generate-manifest.sh — produce a complete binary manifest at seal time.
#
# Outputs /opt/safebox/manifests/image-manifest.json: a JSON document listing
# every installed package, every Qbix-built binary, every systemd service,
# and every Docker image digest on the sealed image. Each entry includes a
# SHA-256 hash, its provenance (apt repo + version, git commit, or Docker
# digest), and the verification method an auditor should use.
#
# This manifest is part of the sealed image and therefore covered by the
# dm-verity root hash and the attestation quote. An auditor can:
#   1. Verify the attestation quote (hardware-signed, proves the image hash)
#   2. Read this manifest from the verified image
#   3. Cross-reference every entry against its provenance source
#
# Run this BEFORE seal-image.sh (which removes SSH and normalizes timestamps).
# The manifest captures the state of the image as the auditors see it on the
# audit AMI.
#
# Usage:
#   generate-manifest.sh                   # live system, output to stdout
#   generate-manifest.sh --rootfs DIR      # offline: scan a mounted image
#   generate-manifest.sh --output FILE     # write to file instead of stdout
set -euo pipefail

R=""
OUTPUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rootfs) R="${2:?--rootfs needs a dir}"; shift 2;;
    --output) OUTPUT="${2:?--output needs a file}"; shift 2;;
    *) echo "unknown arg: $1" >&2; exit 2;;
  esac
done
R="${R%/}"
p(){ printf '%s%s' "$R" "$1"; }

MANIFEST_VERSION="1.0.0"
GENERATED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
HOSTNAME=$(cat "$(p /etc/hostname)" 2>/dev/null || hostname)

# ── Helper: SHA-256 of a file ───────────────────────────────────────────────
filehash(){ sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }

# ── 1. APT packages ─────────────────────────────────────────────────────────
# Every installed .deb with its exact version, architecture, and the hash of
# its principal binary (the first file in /usr/bin or /usr/sbin).
apt_packages(){
  if [ -n "$R" ]; then
    # Offline: parse dpkg status file
    local status="$(p /var/lib/dpkg/status)"
    [ -f "$status" ] || { echo '  "apt_packages": [],'; return 0; }
  fi

  local dpkg_query="dpkg-query"
  [ -n "$R" ] && dpkg_query="dpkg-query --admindir=$(p /var/lib/dpkg)"

  echo '  "apt_packages": ['
  local first=1
  $dpkg_query -W -f='${Package}\t${Version}\t${Architecture}\t${Status}\n' 2>/dev/null | \
    grep "install ok installed" | \
    while IFS=$'\t' read -r pkg ver arch status; do
      # Find the principal binary for this package
      local bin_path=""
      local bin_hash=""
      for candidate in "$(p /usr/bin/$pkg)" "$(p /usr/sbin/$pkg)" "$(p /usr/lib/$pkg)"; do
        if [ -f "$candidate" ] && [ -x "$candidate" ]; then
          bin_path="${candidate#$R}"
          bin_hash=$(filehash "$candidate")
          break
        fi
      done

      [ $first -eq 1 ] && first=0 || printf ',\n'
      printf '    {"package":"%s","version":"%s","arch":"%s"' "$pkg" "$ver" "$arch"
      if [ -n "$bin_hash" ]; then
        printf ',"binary":"%s","sha256":"%s"' "$bin_path" "$bin_hash"
      fi
      printf ',"provenance":"apt","verification":"debsums + Ubuntu archive Release.gpg"}'
    done
  echo ''
  echo '  ]'
}

# ── 2. Qbix-built binaries ──────────────────────────────────────────────────
# Our code: SNI proxy, webserver, proxy. Each gets its hash and git commit.
qbix_binaries(){
  echo '  "qbix_binaries": ['
  local first=1
  for bin_info in \
    "/opt/safebox/bin/sni-proxy:vendor/qbix-proxy:SNI TCP multiplexer" \
    "/opt/safebox/bin/qbixproxy:vendor/qbix-proxy:HTTP sanitizing proxy" \
    "/opt/safebox/bin/qbixserver:Qbix/webserver:PHP webserver"; do

    local bin_path="${bin_info%%:*}"
    local remainder="${bin_info#*:}"
    local repo="${remainder%%:*}"
    local desc="${remainder#*:}"
    local full_path="$(p $bin_path)"

    [ $first -eq 1 ] && first=0 || printf ',\n'
    if [ -f "$full_path" ]; then
      local hash=$(filehash "$full_path")
      local size=$(stat -c%s "$full_path" 2>/dev/null || echo "0")
      # Try to read git commit from .build-info if we embedded it
      local commit=""
      if [ -f "$(p ${bin_path}.build-info)" ]; then
        commit=$(cat "$(p ${bin_path}.build-info)" 2>/dev/null || echo "")
      fi
      printf '    {"path":"%s","sha256":"%s","size":%s,"repo":"%s","description":"%s"' \
        "$bin_path" "$hash" "$size" "$repo" "$desc"
      [ -n "$commit" ] && printf ',"git_commit":"%s"' "$commit"
      printf ',"provenance":"source","verification":"source audit or reproducible rebuild"}'
    else
      printf '    {"path":"%s","status":"not_found","repo":"%s","description":"%s"}' \
        "$bin_path" "$repo" "$desc"
    fi
  done
  echo ''
  echo '  ]'
}

# ── 3. Systemd services ─────────────────────────────────────────────────────
# Every enabled service with its ExecStart binary and that binary's hash.
systemd_services(){
  echo '  "systemd_services": ['
  local first=1
  local unit_dir="$(p /etc/systemd/system)"
  local lib_dir="$(p /lib/systemd/system)"

  for dir in "$unit_dir" "$lib_dir"; do
    [ -d "$dir" ] || continue
    find "$dir" -maxdepth 1 -name '*.service' -type f 2>/dev/null | sort | while read -r svc; do
      local name=$(basename "$svc" .service)
      local exec_start=$(grep -m1 '^ExecStart=' "$svc" 2>/dev/null | sed 's/^ExecStart=//' | awk '{print $1}')
      [ -z "$exec_start" ] && continue

      # Resolve the binary path (strip any prefix like - or +)
      exec_start="${exec_start#-}"
      exec_start="${exec_start#+}"
      local full_exec="$(p $exec_start)"

      [ $first -eq 1 ] && first=0 || printf ',\n'
      printf '    {"service":"%s","exec_start":"%s"' "$name" "$exec_start"
      if [ -f "$full_exec" ]; then
        printf ',"sha256":"%s"' "$(filehash "$full_exec")"
      fi
      printf '}'
    done
  done
  echo ''
  echo '  ]'
}

# ── 4. Docker images ────────────────────────────────────────────────────────
# Every pulled Docker image with its digest (the content-addressable ID).
docker_images(){
  echo '  "docker_images": ['
  if command -v docker &>/dev/null && docker info &>/dev/null 2>&1; then
    local first=1
    docker images --digests --format '{{.Repository}}\t{{.Tag}}\t{{.Digest}}\t{{.ID}}\t{{.Size}}' 2>/dev/null | \
      while IFS=$'\t' read -r repo tag digest id size; do
        [ "$repo" = "<none>" ] && continue
        [ $first -eq 1 ] && first=0 || printf ',\n'
        printf '    {"image":"%s:%s","digest":"%s","id":"%s","size":"%s"}' \
          "$repo" "$tag" "$digest" "$id" "$size"
      done
  fi
  echo ''
  echo '  ]'
}

# ── 5. Key config files ─────────────────────────────────────────────────────
# Hashes of security-critical config files so auditors can verify they haven't
# been tampered with.
config_files(){
  echo '  "config_files": ['
  local first=1
  for cfg in \
    /etc/sni-proxy/routes.json \
    /etc/docker/daemon.json \
    /etc/safebox/manifests/base.json \
    /etc/sysctl.d/99-safebox.conf \
    /etc/apparmor.d/safebox-runner; do

    local full_cfg="$(p $cfg)"
    [ -f "$full_cfg" ] || continue
    [ $first -eq 1 ] && first=0 || printf ',\n'
    printf '    {"path":"%s","sha256":"%s","size":%s}' \
      "$cfg" "$(filehash "$full_cfg")" "$(stat -c%s "$full_cfg" 2>/dev/null || echo 0)"
  done
  echo ''
  echo '  ]'
}

# ── 6. Forbidden packages check ─────────────────────────────────────────────
forbidden_check(){
  echo '  "forbidden_packages_absent": true'
  local dpkg_query="dpkg-query"
  [ -n "$R" ] && dpkg_query="dpkg-query --admindir=$(p /var/lib/dpkg)"

  for bad in openssh-server telnetd amazon-ssm-agent google-guest-agent \
             walinuxagent ec2-instance-connect cloud-init; do
    if $dpkg_query -s "$bad" &>/dev/null 2>&1; then
      echo '  "forbidden_packages_absent": false'
      return
    fi
  done
}

# ── Assemble the manifest ───────────────────────────────────────────────────
emit(){
  cat <<HEADER
{
  "manifest_version": "$MANIFEST_VERSION",
  "generated_at": "$GENERATED_AT",
  "hostname": "$HOSTNAME",
  "purpose": "Complete binary inventory of a sealed Safebox image. Every entry includes a SHA-256 hash and its provenance. Covered by the dm-verity root hash and the hardware attestation quote.",
HEADER

  apt_packages
  echo ','
  qbix_binaries
  echo ','
  systemd_services
  echo ','
  docker_images
  echo ','
  config_files
  echo ','
  forbidden_check
  echo '}'
}

if [ -n "$OUTPUT" ]; then
  emit > "$OUTPUT"
  echo "[manifest] wrote $OUTPUT" >&2
else
  emit
fi
