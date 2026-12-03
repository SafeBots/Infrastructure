// /opt/safebox/system/memberCapture.js
//
// Member data capture / ingress service on the Safebox Executor. Captures
// user-provided data BEFORE the app processes it, so that even if malicious
// code tampers with the database, the user's original content is preserved
// in their encrypted Safecloud folder.
//
// Architecture:
//   1. HTTP middleware sits between the reverse proxy and the app container.
//      Every write request (POST/PUT/PATCH) is inspected.
//   2. If the request can be attributed to exactly one user (logged-in session
//      or signed content), the payload is captured.
//   3. Captured items are encrypted to the user's Safecloud key and stored
//      in their personal folder.
//   4. Apps can also contribute derived data (reports, AI outputs) through
//      the Protocol.Safecloud adapter — these carry a 'contributed' provenance
//      label vs 'captured' for ingress data.
//
// GDPR notes:
//   - The org is the controller, Safebots is the processor.
//   - Article 20 (portability): covers user-provided data, not derived data.
//   - Article 15 (access): broader, includes derived data.
//   - We do NOT export after an incident — the DB may be tampered.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── Configuration ───────────────────────────────────────────────────────────

const CAPTURE_DIR = process.env.SAFEBOX_CAPTURE_DIR || '/var/lib/safebox/capture';
const MAX_PAYLOAD_BYTES = parseInt(process.env.SAFEBOX_CAPTURE_MAX_PAYLOAD || String(10 * 1024 * 1024), 10); // 10MB
const RETENTION_DAYS = parseInt(process.env.SAFEBOX_CAPTURE_RETENTION_DAYS || '365', 10);

// ── Provenance labels ───────────────────────────────────────────────────────

const PROVENANCE = {
    CAPTURED: 'captured',       // Ingress capture — user-provided, pre-app
    CONTRIBUTED: 'contributed',  // App-contributed — derived, post-app
};

// ── User attribution ────────────────────────────────────────────────────────
//
// Determines whether a request can be attributed to exactly one user.
// Returns { userId, method } or null if attribution fails.

function attributeRequest(request) {
    if (!request) return null;

    // Method 1: Session cookie → logged-in user
    // The session-to-user mapping comes from the Streams session table,
    // queried via the query proxy (which the capture service sits in front of).
    if (typeof request.sessionUserId === 'string' && request.sessionUserId) {
        return { userId: request.sessionUserId, method: 'session' };
    }

    // Raw request headers are NOT proof of identity. The trusted ingress adapter
    // must verify the signature and resolve the session before calling evaluate.
    // Cannot attribute to exactly one user
    return null;
}

// ── Capture item ────────────────────────────────────────────────────────────

class CaptureItem {
    constructor(opts) {
        this.id = crypto.randomBytes(12).toString('hex');
        this.userId = opts.userId;
        this.orgId = opts.orgId;
        this.provenance = opts.provenance || PROVENANCE.CAPTURED;
        this.capturedAt = Date.now();
        this.contentType = opts.contentType || 'application/octet-stream';
        this.requestPath = opts.requestPath || null;
        this.streamName = opts.streamName || null;
        this.attribution = opts.attribution || null;
        this.size = opts.size || 0;
        this.checksum = opts.checksum || null;
        // The encrypted payload is stored separately
    }

    toMetadata() {
        return {
            id: this.id,
            userId: this.userId,
            orgId: this.orgId,
            provenance: this.provenance,
            capturedAt: this.capturedAt,
            contentType: this.contentType,
            requestPath: this.requestPath,
            streamName: this.streamName,
            attribution: this.attribution,
            size: this.size,
            checksum: this.checksum,
        };
    }
}

// ── Encryption ──────────────────────────────────────────────────────────────
//
// Each capture item is encrypted to the user's Safecloud public key.
// The key is an X25519 public key bound to the user's OCP identity.
//
// For the Executor-side implementation, we use AES-256-GCM with an
// ephemeral ECDH key exchange. The user's Safecloud client can decrypt
// with their private key.

function encryptForUser(plaintext, userPublicKey) {
    if (!userPublicKey || userPublicKey.type !== 'public' || userPublicKey.asymmetricKeyType !== 'x25519')
        throw new Error('trusted X25519 public key required');
    // Generate ephemeral key pair
    const ephemeral = crypto.generateKeyPairSync('x25519');
    const sharedSecret = crypto.diffieHellman({
        privateKey: ephemeral.privateKey,
        publicKey: userPublicKey,
    });

    // Derive encryption key via HKDF
    const salt = crypto.randomBytes(16);
    const info = Buffer.from('safebox-capture-v1', 'utf8');
    const derivedKey = crypto.hkdfSync('sha256', sharedSecret, salt, info, 32);

    // Encrypt with AES-256-GCM
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(derivedKey), iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // Package: ephemeralPub || salt || iv || authTag || ciphertext
    const ephemeralPub = ephemeral.publicKey.export({ type: 'spki', format: 'der' });

    return {
        envelope: Buffer.concat([
            Buffer.from([ephemeralPub.length]),  // 1 byte length prefix
            ephemeralPub,
            salt,
            iv,
            authTag,
            encrypted,
        ]),
        size: encrypted.length,
    };
}

/**
 * Encrypt with a symmetric key (for testing or when user key isn't available).
 * Uses AES-256-GCM with a random IV.
 */
function encryptSymmetric(plaintext, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
        envelope: Buffer.concat([iv, authTag, encrypted]),
        size: encrypted.length,
    };
}

function decryptSymmetric(envelope, key) {
    const iv = envelope.slice(0, 12);
    const authTag = envelope.slice(12, 28);
    const ciphertext = envelope.slice(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// ── Storage ─────────────────────────────────────────────────────────────────
//
// Per-user folder structure:
//   /var/lib/safebox/capture/<orgId>/<userId>/
//     metadata/   — JSON metadata files
//     data/       — encrypted payload files
//     index.json  — item listing for fast queries

function checkedId(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('invalid capture identity');
    return id;
}

class CaptureStore {
    constructor(baseDir) {
        this.baseDir = baseDir || CAPTURE_DIR;
    }

    _userDir(orgId, userId) {
        // Sanitize to prevent path traversal
        const safeOrg = checkedId(orgId);
        const safeUser = checkedId(userId);
        return path.join(this.baseDir, safeOrg, safeUser);
    }

    _ensureDirs(orgId, userId) {
        const dir = this._userDir(orgId, userId);
        const metaDir = path.join(dir, 'metadata');
        const dataDir = path.join(dir, 'data');
        if (!fs.existsSync(metaDir)) fs.mkdirSync(metaDir, { recursive: true, mode: 0o750 });
        if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true, mode: 0o750 });
        return { dir, metaDir, dataDir };
    }

    /**
     * Store a captured item.
     * @param {CaptureItem} item
     * @param {Buffer} encryptedPayload
     */
    store(item, encryptedPayload) {
        const { metaDir, dataDir } = this._ensureDirs(item.orgId, item.userId);

        // Write metadata
        fs.writeFileSync(
            path.join(metaDir, item.id + '.json'),
            JSON.stringify(item.toMetadata(), null, 2),
            { mode: 0o640 }
        );

        // Write encrypted payload
        fs.writeFileSync(
            path.join(dataDir, item.id + '.enc'),
            encryptedPayload,
            { mode: 0o640 }
        );

        // Update index
        this._appendIndex(item.orgId, item.userId, item.toMetadata());
    }

    /**
     * List captured items for a user.
     * @param {string} orgId
     * @param {string} userId
     * @param {object} opts  { provenance, since, limit }
     */
    list(orgId, userId, opts) {
        opts = opts || {};
        const metaDir = path.join(this._userDir(orgId, userId), 'metadata');
        if (!fs.existsSync(metaDir)) return [];

        const files = fs.readdirSync(metaDir).filter(f => f.endsWith('.json'));
        let items = files.map(f => {
            try { return JSON.parse(fs.readFileSync(path.join(metaDir, f), 'utf8')); }
            catch (e) { return null; }
        }).filter(Boolean);

        // Apply filters
        if (opts.provenance) {
            items = items.filter(i => i.provenance === opts.provenance);
        }
        if (opts.since) {
            items = items.filter(i => i.capturedAt >= opts.since);
        }

        // Sort newest first
        items.sort((a, b) => b.capturedAt - a.capturedAt);

        if (opts.limit) {
            items = items.slice(0, opts.limit);
        }

        return items;
    }

    /**
     * Get a specific item's encrypted payload.
     */
    getPayload(orgId, userId, itemId) {
        if (typeof itemId !== 'string' || !/^[a-f0-9]{24}$/.test(itemId)) throw new Error('invalid capture item ID');
        const dataDir = path.join(this._userDir(orgId, userId), 'data');
        const dataFile = path.join(dataDir, itemId + '.enc');
        if (!fs.existsSync(dataFile)) return null;
        return fs.readFileSync(dataFile);
    }

    /**
     * Delete items older than retention period.
     */
    enforceRetention(orgId) {
        const orgDir = path.join(this.baseDir, checkedId(orgId));
        if (!fs.existsSync(orgDir)) return { deleted: 0 };

        const cutoff = Date.now() - (RETENTION_DAYS * 86400000);
        let deleted = 0;

        const userDirs = fs.readdirSync(orgDir);
        for (const userDir of userDirs) {
            const metaDir = path.join(orgDir, userDir, 'metadata');
            const dataDir = path.join(orgDir, userDir, 'data');
            if (!fs.existsSync(metaDir)) continue;

            const files = fs.readdirSync(metaDir).filter(f => f.endsWith('.json'));
            for (const f of files) {
                try {
                    const meta = JSON.parse(fs.readFileSync(path.join(metaDir, f), 'utf8'));
                    if (meta.capturedAt < cutoff) {
                        fs.unlinkSync(path.join(metaDir, f));
                        const dataFile = path.join(dataDir, f.replace('.json', '.enc'));
                        if (fs.existsSync(dataFile)) fs.unlinkSync(dataFile);
                        deleted++;
                    }
                } catch (e) { /* skip corrupted entries */ }
            }
        }

        return { deleted, cutoff };
    }

    /**
     * Get aggregate stats for an org.
     */
    stats(orgId) {
        const orgDir = path.join(this.baseDir, checkedId(orgId));
        if (!fs.existsSync(orgDir)) return { users: 0, totalItems: 0, totalBytes: 0 };

        let users = 0;
        let totalItems = 0;
        let totalBytes = 0;
        let byCaptured = 0;
        let byContributed = 0;

        const userDirs = fs.readdirSync(orgDir);
        for (const userDir of userDirs) {
            const metaDir = path.join(orgDir, userDir, 'metadata');
            if (!fs.existsSync(metaDir)) continue;
            users++;

            const files = fs.readdirSync(metaDir).filter(f => f.endsWith('.json'));
            for (const f of files) {
                try {
                    const meta = JSON.parse(fs.readFileSync(path.join(metaDir, f), 'utf8'));
                    totalItems++;
                    totalBytes += meta.size || 0;
                    if (meta.provenance === PROVENANCE.CAPTURED) byCaptured++;
                    else if (meta.provenance === PROVENANCE.CONTRIBUTED) byContributed++;
                } catch (e) {}
            }
        }

        return { users, totalItems, totalBytes, byCaptured, byContributed };
    }

    // ── Internal ─────────────────────────────────────────────────────────────

    _appendIndex(orgId, userId, metadata) {
        const dir = this._userDir(orgId, userId);
        const indexFile = path.join(dir, 'index.json');

        let index = [];
        if (fs.existsSync(indexFile)) {
            try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch (e) {}
        }

        index.push({
            id: metadata.id,
            provenance: metadata.provenance,
            capturedAt: metadata.capturedAt,
            contentType: metadata.contentType,
            size: metadata.size,
        });

        fs.writeFileSync(indexFile, JSON.stringify(index, null, 2), { mode: 0o640 });
    }
}

// ── Ingress capture middleware ───────────────────────────────────────────────
//
// This is the actual capture function called by the reverse proxy pipeline.
// It inspects the request, attributes it, captures the payload, and passes
// through to the app.

class IngressCapture {
    constructor(opts) {
        const options = opts || {};
        this.store = options.store || new CaptureStore();
        this.orgId = options.orgId;
        this.getUserKey = options.getUserKey || null; // async (userId, orgId) -> trusted key
        this.resolveIdentity = options.resolveIdentity || null;
        this.allowTestSymmetric = options.allowTestSymmetric === true;
        this.encryptionKey = options.allowTestSymmetric === true ? options.encryptionKey || null : null; // Buffer — fallback symmetric key
        this.enabled = options.enabled !== false;

        // Capture rules
        this.capturedMethods = new Set(options.capturedMethods || ['POST', 'PUT', 'PATCH']);
        this.excludePaths = options.excludePaths || [
            /^\/healthz$/,
            /^\/action\.php\?.*Streams\/keepalive/,
            /^\/action\.php\?.*Q\/nonce/,
        ];
        this.maxPayloadBytes = options.maxPayloadBytes || MAX_PAYLOAD_BYTES;

        this.stats = {
            total: 0,
            captured: 0,
            skippedMethod: 0,
            skippedPath: 0,
            skippedAttribution: 0,
            skippedSize: 0,
            errors: 0,
        };
    }

    /**
     * Evaluate a request for capture.
     * @param {object} request  { method, path, headers, body, sessionUserId, streamPublisherId }
     * @returns {{ captured, item?, reason? }}
     */
    async evaluate(request) {
        this.stats.total++;

        if (!this.enabled) return { captured: false, reason: 'disabled' };

        // Check method
        if (!this.capturedMethods.has(request.method)) {
            this.stats.skippedMethod++;
            return { captured: false, reason: 'method_excluded' };
        }

        // Check path exclusions
        for (const exclude of this.excludePaths) {
            if (exclude instanceof RegExp ? exclude.test(request.path) : request.path === exclude) {
                this.stats.skippedPath++;
                return { captured: false, reason: 'path_excluded' };
            }
        }

        // Attribute to a user
        // In production the reverse proxy must resolve the authenticated session
        // or verify the OCP claim, not pass through a caller-supplied user ID.
        let attribution = null;
        if (this.resolveIdentity) {
            attribution = await this.resolveIdentity(request, this.orgId);
        } else if (this.allowTestSymmetric) {
            attribution = attributeRequest(request);
        }
        if (attribution && (typeof attribution.userId !== 'string'
            || !/^[a-zA-Z0-9_-]+$/.test(attribution.userId))) attribution = null;
        if (!attribution) {
            this.stats.skippedAttribution++;
            return { captured: false, reason: 'no_attribution' };
        }

        // Check payload size
        const bodyBuf = Buffer.isBuffer(request.body) ? request.body : Buffer.from(request.body || '');
        if (bodyBuf.length > this.maxPayloadBytes) {
            this.stats.skippedSize++;
            return { captured: false, reason: 'payload_too_large' };
        }

        if (bodyBuf.length === 0) {
            return { captured: false, reason: 'empty_body' };
        }

        // Create capture item
        const checksum = crypto.createHash('sha256').update(bodyBuf).digest('hex');
        const item = new CaptureItem({
            userId: attribution.userId,
            orgId: this.orgId,
            provenance: PROVENANCE.CAPTURED,
            contentType: (request.headers || {})['content-type'] || 'application/octet-stream',
            requestPath: request.path,
            streamName: request.streamName || null,
            attribution: attribution.method,
            size: bodyBuf.length,
            checksum,
        });

        // Encrypt
        try {
            let encrypted;
            if (this.getUserKey) {
                const userKey = await this.getUserKey(attribution.userId, this.orgId);
                if (userKey) {
                    encrypted = encryptForUser(bodyBuf, userKey);
                }
            }
            if (!encrypted && this.encryptionKey) {
                encrypted = encryptSymmetric(bodyBuf, this.encryptionKey);
            }
            if (!encrypted) {
                return { captured: false, reason: 'no_encryption_key' };
            }

            // Store
            this.store.store(item, encrypted.envelope);
            this.stats.captured++;
            return { captured: true, item: item.toMetadata() };

        } catch (e) {
            this.stats.errors++;
            return { captured: false, reason: 'encryption_error', error: e.message };
        }
    }

    getStats() {
        return { ...this.stats };
    }
}

// ── App-contributed data adapter ────────────────────────────────────────────
//
// Apps call this via Protocol.Safecloud to contribute derived data to a
// user's folder. These carry the 'contributed' provenance label.

class ContributedDataAdapter {
    constructor(opts) {
        const options = opts || {};
        this.store = options.store || new CaptureStore();
        this.orgId = options.orgId;
        this.encryptionKey = options.allowTestSymmetric === true ? options.encryptionKey || null : null;
        this.getUserKey = options.getUserKey || null;
        this.authorizeContribution = options.authorizeContribution || null;
        this.allowTestSymmetric = options.allowTestSymmetric === true;
    }

    /**
     * Store app-contributed data for a user.
     * @param {string} userId
     * @param {object} data  { contentType, label, streamName, payload }
     */
    async contribute(userId, data) {
        if (!data || !data.payload) {
            return { stored: false, reason: 'no_payload' };
        }

        if (!this.allowTestSymmetric && (!this.authorizeContribution
            || !await this.authorizeContribution(userId, this.orgId, data))) {
            return { stored: false, reason: 'not_authorized' };
        }
        const bodyBuf = Buffer.isBuffer(data.payload) ? data.payload : Buffer.from(data.payload);
        if (bodyBuf.length > MAX_PAYLOAD_BYTES) return { stored: false, reason: 'payload_too_large' };
        const checksum = crypto.createHash('sha256').update(bodyBuf).digest('hex');

        const item = new CaptureItem({
            userId,
            orgId: this.orgId,
            provenance: PROVENANCE.CONTRIBUTED,
            contentType: data.contentType || 'application/json',
            requestPath: null,
            streamName: data.streamName || null,
            attribution: 'app-contributed',
            size: bodyBuf.length,
            checksum,
        });

        let encrypted;
        if (this.getUserKey) {
            const userKey = await this.getUserKey(userId, this.orgId);
            if (userKey) encrypted = encryptForUser(bodyBuf, userKey);
        }
        if (!encrypted && this.encryptionKey) {
            encrypted = encryptSymmetric(bodyBuf, this.encryptionKey);
        }
        if (!encrypted) {
            return { stored: false, reason: 'no_encryption_key' };
        }

        this.store.store(item, encrypted.envelope);
        return { stored: true, item: item.toMetadata() };
    }
}

// ── Collaborative folder management ─────────────────────────────────────────
//
// Data generated for a group goes to a Safecloud collaborative folder whose
// grants match the stream's participants' public keys. When someone leaves,
// they receive no new items; what they already synced stays with them.

class CollaborativeFolder {
    constructor(opts) {
        const options = opts || {};
        this.orgId = options.orgId;
        this.baseDir = options.baseDir || path.join(CAPTURE_DIR, options.orgId || '_shared', '_collab');
        this.participantKeys = new Map(); // folderId → Set<userId>
    }

    create(folderId, participantUserIds) {
        if (!fs.existsSync(this.baseDir)) fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o750 });
        const folderDir = path.join(this.baseDir, folderId.replace(/[^a-zA-Z0-9_-]/g, '_'));
        if (!fs.existsSync(folderDir)) fs.mkdirSync(folderDir, { recursive: true, mode: 0o750 });
        this.participantKeys.set(folderId, new Set(participantUserIds));

        fs.writeFileSync(
            path.join(folderDir, 'manifest.json'),
            JSON.stringify({
                folderId,
                orgId: this.orgId,
                createdAt: Date.now(),
                participants: participantUserIds,
            }, null, 2),
            { mode: 0o640 }
        );

        return { folderId, participants: participantUserIds.length };
    }

    removeParticipant(folderId, userId) {
        const participants = this.participantKeys.get(folderId);
        if (participants) {
            participants.delete(userId);
            // Update manifest
            const folderDir = path.join(this.baseDir, folderId.replace(/[^a-zA-Z0-9_-]/g, '_'));
            const manifestFile = path.join(folderDir, 'manifest.json');
            if (fs.existsSync(manifestFile)) {
                const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
                manifest.participants = manifest.participants.filter(p => p !== userId);
                manifest.removedAt = manifest.removedAt || {};
                manifest.removedAt[userId] = Date.now();
                fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o640 });
            }
            return { removed: true };
        }
        return { removed: false, reason: 'folder_not_found' };
    }

    getParticipants(folderId) {
        return Array.from(this.participantKeys.get(folderId) || []);
    }
}

// ── HTTP handler ────────────────────────────────────────────────────────────

function createHandler(captureStore, ingressCapture, contributedAdapter) {
    return function handle(method, pathname, body) {

        // POST /capture/evaluate — evaluate a request for capture
        if (method === 'POST' && pathname === '/capture/evaluate') {
            if (!body || !body.method || !body.path) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'method, path required', _http: 400 };
            }
            // Never accept caller-asserted user identity over the control API.
            return { status: 'error', code: 'TRUSTED_INGRESS_REQUIRED', _http: 503 };
        }

        // GET /capture/list — list captured items for a user
        if (method === 'GET' && pathname === '/capture/list') {
            if (!body || !body.orgId || !body.userId) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'orgId, userId required', _http: 400 };
            }
            const items = captureStore.list(body.orgId, body.userId, {
                provenance: body.provenance,
                since: body.since,
                limit: body.limit || 100,
            });
            return { status: 'ok', data: items };
        }

        // GET /capture/stats — aggregate stats for an org
        if (method === 'GET' && pathname === '/capture/stats') {
            if (!body || !body.orgId) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'orgId required', _http: 400 };
            }
            return { status: 'ok', data: captureStore.stats(body.orgId) };
        }

        // GET /capture/ingress-stats — ingress capture pipeline stats
        if (method === 'GET' && pathname === '/capture/ingress-stats') {
            return { status: 'ok', data: ingressCapture ? ingressCapture.getStats() : { configured: false } };
        }

        // POST /capture/contribute — app-contributed data
        if (method === 'POST' && pathname === '/capture/contribute') {
            if (!body || !body.userId || !body.payload) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'userId, payload required', _http: 400 };
            }
            if (!contributedAdapter) {
                return { status: 'error', code: 'NOT_CONFIGURED', message: 'contributed data adapter not initialized', _http: 503 };
            }
            return { status: 'error', code: 'TRUSTED_CONTRIBUTION_REQUIRED', _http: 503 };
        }

        // POST /capture/retention — enforce retention policy
        if (method === 'POST' && pathname === '/capture/retention') {
            if (!body || !body.orgId) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'orgId required', _http: 400 };
            }
            const result = captureStore.enforceRetention(body.orgId);
            return { status: 'ok', data: result };
        }

        return null;
    };
}

module.exports = {
    PROVENANCE,
    CaptureItem,
    CaptureStore,
    IngressCapture,
    ContributedDataAdapter,
    CollaborativeFolder,
    attributeRequest,
    encryptSymmetric,
    decryptSymmetric,
    createHandler,
};
