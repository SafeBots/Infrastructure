#!/bin/bash
set -euo pipefail

# Backup PostgreSQL-backed app using ZFS snapshots
# Flushes WAL to disk before snapshotting for a consistent on-disk state.
#
# Usage: ./backup-postgres.sh <app-name> [--replicate-to <peer-url>]

APP_NAME="$1"
REPLICATE_TO="${3:-}"
POOL="${ZFS_POOL:-zpool}"
PG_CONTAINER="safebox-postgres"
TIMESTAMP=$(date +%Y%m%d-%H%M%S)
SNAPSHOT_NAME="backup-${TIMESTAMP}"

if [ -z "$APP_NAME" ]; then
    echo "Usage: $0 <app-name> [--replicate-to <peer-url>]"
    echo ""
    echo "Examples:"
    echo "  $0 discourse-forum"
    echo "  $0 mastodon-prod --replicate-to backup@peer.safebox.com"
    exit 1
fi

log() {
    echo "[$(date +'%Y-%m-%d %H:%M:%S')] $*"
}

error() {
    log "ERROR: $*" >&2
    exit 1
}

if [ "$EUID" -ne 0 ]; then
    error "This script must be run as root"
fi

APP_DATA_DATASET="$POOL/app-data/$APP_NAME"
PG_DATA_DATASET="$POOL/pg-data"
DB_NAME=$(echo "$APP_NAME" | tr '-' '_')

log "=== Backing Up App: $APP_NAME (PostgreSQL) ==="
log "App data dataset: $APP_DATA_DATASET"
log "PostgreSQL dataset: $PG_DATA_DATASET"
log "Database: $DB_NAME"

if ! zfs list "$APP_DATA_DATASET" &>/dev/null; then
    error "App data dataset not found: $APP_DATA_DATASET"
fi

if ! zfs list "$PG_DATA_DATASET" &>/dev/null; then
    error "PostgreSQL data dataset not found: $PG_DATA_DATASET"
fi

# Step 1: Issue CHECKPOINT to flush WAL to disk
# PostgreSQL's CHECKPOINT forces all dirty buffers to disk and advances
# the WAL redo pointer. Unlike MySQL's FTWRL, it does NOT block writes —
# it just guarantees that the on-disk state is crash-consistent.
# ZFS's atomic snapshot then captures that state.

log "Issuing PostgreSQL CHECKPOINT..."

CHECKPOINT_RESULT=$(docker exec "$PG_CONTAINER" psql -U postgres -tAc "CHECKPOINT;" 2>&1)
if [ $? -ne 0 ]; then
    error "PostgreSQL CHECKPOINT failed: $CHECKPOINT_RESULT"
fi
log "✓ CHECKPOINT complete"

# Step 2: Create ZFS snapshots (immediately after CHECKPOINT)
# The window between CHECKPOINT and snapshot is tiny — any writes that
# land in between are covered by WAL replay on recovery.
log "Creating ZFS snapshots..."

APP_SNAPSHOT="$APP_DATA_DATASET@$SNAPSHOT_NAME"
if zfs snapshot "$APP_SNAPSHOT"; then
    log "✓ App data snapshot: $APP_SNAPSHOT"
else
    error "Failed to create app data snapshot"
fi

PG_SNAPSHOT="$PG_DATA_DATASET@$SNAPSHOT_NAME"
if zfs snapshot "$PG_SNAPSHOT"; then
    log "✓ PostgreSQL snapshot: $PG_SNAPSHOT"
else
    error "Failed to create PostgreSQL snapshot"
fi

log "✓ Backup snapshots created"

# Step 3: Replicate to peer (if specified)
if [ -n "$REPLICATE_TO" ]; then
    log "Replicating to peer: $REPLICATE_TO"

    PEER_HOST=$(echo "$REPLICATE_TO" | cut -d':' -f1)
    PEER_BASE_PATH=$(echo "$REPLICATE_TO" | cut -d':' -f2)
    SSH_KEY="/etc/safebox/backup.key"

    for DATASET_SNAPSHOT in "$APP_SNAPSHOT" "$PG_SNAPSHOT"; do
        DATASET=$(echo "$DATASET_SNAPSHOT" | cut -d'@' -f1)
        DEST_NAME=$(basename "$DATASET")

        # Find previous snapshot for incremental send
        PREV_SNAPSHOT=$(zfs list -t snapshot -o name -s creation "$DATASET" \
            | grep "@backup-" | tail -2 | head -1 || echo "")

        if [ -n "$PREV_SNAPSHOT" ] && [ "$PREV_SNAPSHOT" != "$DATASET_SNAPSHOT" ]; then
            log "Incremental send: $DATASET_SNAPSHOT (from $PREV_SNAPSHOT)"
            zfs send -i "$PREV_SNAPSHOT" "$DATASET_SNAPSHOT" | \
                ssh -i "$SSH_KEY" "$PEER_HOST" "zfs recv -F $PEER_BASE_PATH/$DEST_NAME"
        else
            log "Full send: $DATASET_SNAPSHOT"
            zfs send "$DATASET_SNAPSHOT" | \
                ssh -i "$SSH_KEY" "$PEER_HOST" "zfs recv -F $PEER_BASE_PATH/$DEST_NAME"
        fi
        log "✓ Replicated $DEST_NAME"
    done
fi

# Summary
log "=== Backup Complete ==="
log "App snapshot:  $APP_SNAPSHOT"
log "PG snapshot:   $PG_SNAPSHOT"
echo ""
echo "Restore:  zfs rollback $APP_SNAPSHOT && zfs rollback $PG_SNAPSHOT"
echo "Clone:    zfs clone $PG_SNAPSHOT $POOL/pg-data-clone-$TIMESTAMP"
