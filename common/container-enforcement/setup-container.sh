#!/bin/bash
# setup-container.sh — configure inductive security enforcement in a Safebox container.
#
# Called during container image build. Sets up:
#   1. Two UIDs: safecloud (900) and app (1000)
#   2. Package manager wrappers in PATH, real binaries hidden
#   3. Filesystem layout with noexec on data/tmp
#   4. UID-based network isolation
#   5. Runtime enforcement hooks
#
# The container image becomes read-only after this script runs.
# Dev mode is set at build time via SAFEBOX_MODE=dev.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${SAFEBOX_MODE:-strict}"

log(){ echo "[setup-container] $*"; }

# ── 1. Users ─────────────────────────────────────────────────────────────────
log "creating safecloud and app users"
groupadd -g 900 safecloud 2>/dev/null || true
useradd -u 900 -g safecloud -r -s /usr/sbin/nologin safecloud 2>/dev/null || true
groupadd -g 1000 app 2>/dev/null || true
useradd -u 1000 -g app -r -s /usr/sbin/nologin app 2>/dev/null || true

# ── 2. Package manager wrappers ──────────────────────────────────────────────
log "installing package manager wrappers"
mkdir -p /usr/local/lib/safecloud/real

# Move real binaries out of PATH.
# node is handled separately in §4c (node-safe wrapper).
for bin in npm composer pip pip3 git; do
    REAL=$(which "$bin" 2>/dev/null || true)
    if [ -n "$REAL" ] && [ -f "$REAL" ] && [ ! -L "$REAL" ]; then
        mv "$REAL" "/usr/local/lib/safecloud/real/$bin"
        log "  moved $REAL → /usr/local/lib/safecloud/real/$bin"
    elif [ -L "$REAL" ]; then
        # Follow symlink to find real binary
        TARGET=$(readlink -f "$REAL")
        cp "$TARGET" "/usr/local/lib/safecloud/real/$bin"
        rm "$REAL"
        log "  copied $TARGET → /usr/local/lib/safecloud/real/$bin (was symlink)"
    fi
done

# Install wrappers
for wrapper in npm composer pip git; do
    if [ -f "$SCRIPT_DIR/wrappers/$wrapper" ]; then
        cp "$SCRIPT_DIR/wrappers/$wrapper" "/usr/local/bin/$wrapper"
        chmod 755 "/usr/local/bin/$wrapper"
        log "  installed wrapper: /usr/local/bin/$wrapper"
    fi
done

# pip3 → pip wrapper
if [ -f /usr/local/bin/pip ]; then
    ln -sf /usr/local/bin/pip /usr/local/bin/pip3
fi

# ── 3. Filesystem layout ────────────────────────────────────────────────────
log "setting up filesystem layout"
mkdir -p /app /data /var/safecloud/packages /tmp

# /var/safecloud/packages/ owned by safecloud, readable by app
chown -R safecloud:safecloud /var/safecloud/packages
chmod 755 /var/safecloud/packages

# /app/ owned by root (read-only in production, writable in dev)
chown -R root:root /app
if [ "$MODE" = "strict" ]; then
    chmod -R 755 /app
fi

# /data/ and /tmp/ will be mounted with noexec at runtime (see docker-compose)
chown -R app:app /data
chmod 1777 /tmp

# ── 4. Runtime hooks ────────────────────────────────────────────────────────
log "installing runtime enforcement hooks"
mkdir -p /usr/local/lib/safecloud
cp "$SCRIPT_DIR/runtime/node-require-hook.js" /usr/local/lib/safecloud/
chmod 644 /usr/local/lib/safecloud/node-require-hook.js
cp "$SCRIPT_DIR/runtime/node-exec-hook.js" /usr/local/lib/safecloud/
chmod 644 /usr/local/lib/safecloud/node-exec-hook.js

# ── 4b. Exec policy (binary whitelist) ──────────────────────────────────────
log "installing exec policy"
mkdir -p /etc/safebox
cp "$SCRIPT_DIR/exec-policy.json" /etc/safebox/exec-policy.json
chmod 644 /etc/safebox/exec-policy.json
# This file is on the read-only root — app code (UID app) cannot modify it.
# The system service (UID safecloud) manages it at build/deploy time.

# ── 4c. Node.js wrapper — inject both hooks via --require ───────────────────
# The container entrypoint should use this wrapper instead of calling node
# directly, so both hooks are always active for application code.
cat > /usr/local/lib/safecloud/node-safe <<'WRAPPER'
#!/bin/sh
# node-safe: Node.js with Safebox enforcement hooks.
# Injects require hook (code loading whitelist) and exec hook (binary whitelist).
exec /usr/local/lib/safecloud/real/node \
  --require /usr/local/lib/safecloud/node-require-hook.js \
  --require /usr/local/lib/safecloud/node-exec-hook.js \
  "$@"
WRAPPER
chmod 755 /usr/local/lib/safecloud/node-safe
# Symlink so 'node' in PATH runs the safe wrapper for UID app.
# The real node binary is at /usr/local/lib/safecloud/real/node.
if [ -f /usr/local/bin/node ] && [ ! -L /usr/local/bin/node ]; then
    mv /usr/local/bin/node /usr/local/lib/safecloud/real/node
    log "  moved /usr/local/bin/node → /usr/local/lib/safecloud/real/node"
elif [ -L /usr/local/bin/node ]; then
    TARGET=$(readlink -f /usr/local/bin/node)
    cp "$TARGET" /usr/local/lib/safecloud/real/node
    rm /usr/local/bin/node
    log "  copied $TARGET → /usr/local/lib/safecloud/real/node (was symlink)"
fi
ln -sf /usr/local/lib/safecloud/node-safe /usr/local/bin/node
log "  /usr/local/bin/node → node-safe wrapper (hooks injected automatically)"

# ── 5. UID-based network isolation ──────────────────────────────────────────
log "installing iptables UID isolation script"
cp "$SCRIPT_DIR/iptables-uid-isolation.sh" /usr/local/lib/safecloud/
chmod 755 /usr/local/lib/safecloud/iptables-uid-isolation.sh

# The iptables rules are applied at container startup, not build time,
# because iptables needs NET_ADMIN capability which is only available
# to the entrypoint process.

# ── 6. Write enforcement mode marker ────────────────────────────────────────
echo "$MODE" > /etc/safebox/enforcement-mode
log "enforcement mode: $MODE"

log "container enforcement setup complete"
