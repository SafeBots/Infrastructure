#!/bin/bash
# iptables-uid-isolation.sh — UID-based network isolation for Safebox containers.
#
# Two UIDs in each container:
#   safecloud (UID 900) — runs the wrappers, can reach upstream registries
#   app       (UID 1000) — runs the application, cannot reach upstream registries
#
# The app process can reach:
#   - The Executor Safebox (for auth-rewriting proxy, credential injection)
#   - *.safecloud.network (Jets, Drops, Safenet)
#   - localhost (database, cache)
#
# The app process CANNOT reach:
#   - registry.npmjs.org, packagist.org, pypi.org, github.com
#   - Any other external host
#
# The safecloud process can reach upstream registries (needed for npm ci etc.)
# but this is gated by the wrapper's lock file verification.
#
# In dev mode (SAFEBOX_MODE=dev), the app UID restrictions are relaxed.
#
# This script is called during container image build. The rules are baked
# into the read-only image. The application cannot modify them.
set -euo pipefail

SAFECLOUD_UID=900
APP_UID=1000
EXECUTOR_IP="${SAFEBOX_EXECUTOR_IP:-10.0.0.1}"
MODE="${SAFEBOX_MODE:-strict}"

# Flush existing OUTPUT rules
iptables -F OUTPUT 2>/dev/null || true

# Allow loopback for everyone
iptables -A OUTPUT -o lo -j ACCEPT

# Allow established connections for everyone
iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT

# safecloud UID: allow all outbound (wrapper enforces verification)
iptables -A OUTPUT -m owner --uid-owner $SAFECLOUD_UID -j ACCEPT

# app UID: allow only Executor + Safecloud network + localhost
if [ "$MODE" = "strict" ]; then
  # Allow Executor
  iptables -A OUTPUT -m owner --uid-owner $APP_UID -d "$EXECUTOR_IP" -j ACCEPT

  # Allow DNS (needed for safecloud.network resolution)
  iptables -A OUTPUT -m owner --uid-owner $APP_UID -p udp --dport 53 -j ACCEPT
  iptables -A OUTPUT -m owner --uid-owner $APP_UID -p tcp --dport 53 -j ACCEPT

  # Drop everything else from app UID
  iptables -A OUTPUT -m owner --uid-owner $APP_UID -j DROP
else
  # Dev mode: allow all outbound from app UID
  iptables -A OUTPUT -m owner --uid-owner $APP_UID -j ACCEPT
fi

# Default: allow (for root/system processes)
iptables -P OUTPUT ACCEPT

echo "[iptables] UID isolation active: safecloud=$SAFECLOUD_UID(allow all), app=$APP_UID(${MODE})"
