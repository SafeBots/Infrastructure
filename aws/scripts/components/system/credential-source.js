// /opt/safebox/system/credential-source.js
//
// Pluggable credential backend. The system component's secret.js reads keys
// through this interface instead of going to the filesystem directly. In dev
// and on-prem the backend is the filesystem (FileCredentialSource — the
// default). On cloud deployments it is the platform's secrets manager.
//
// Supported backends:
//
//   file   — reads from a local path (keyd-managed tmpfs or flat file).
//            Default; no extra dependencies.
//
//   aws    — AWS Secrets Manager via the instance's IAM role.
//            Requires the @aws-sdk/client-secrets-manager package.
//            Bootstrap: EC2 instance role / ECS task role / Lambda role.
//
//   gcp    — GCP Secret Manager via the metadata-server identity.
//            Uses HTTPS calls to the metadata server — no SDK dependency.
//            Bootstrap: attached service account on the VM / Cloud Run.
//
//   vault  — HashiCorp Vault via AppRole or Kubernetes auth.
//            HTTPS calls to the Vault address — no SDK dependency.
//            Bootstrap: VAULT_ROLE_ID + one-time VAULT_SECRET_ID,
//            or Kubernetes service-account JWT.
//
// Selection: SAFEBOX_CREDENTIAL_BACKEND env var ('file', 'aws', 'gcp',
// 'vault'). If unset, auto-detected from instanceIdentity.detectEnvironment()
// — cloud deployments get the matching backend; everything else gets 'file'.
//
// Caching: every backend caches the fetched value in-process with a
// configurable TTL (SAFEBOX_CREDENTIAL_TTL_SEC, default 300). On cache miss
// the backend fetches; on fetch failure the stale cached value is returned
// if one exists (graceful degradation). Refresh is synchronous on first load
// and async-background thereafter.
//
// Interface: each source exposes:
//   async fetch(name)   → Buffer (the raw secret bytes)
//   async close()       → void (cleanup, token revocation)
//
// The module exports a singleton `source` — the resolved backend — and a
// `get(name)` that goes through the cache.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

const KEY_BYTES = 32;
const IS_TEST = process.env.NODE_ENV === 'test';

// ── Configuration ────────────────────────────────────────────────────────────

const BACKEND = process.env.SAFEBOX_CREDENTIAL_BACKEND || null;   // auto-detect if null
const TTL_SEC = parseInt(process.env.SAFEBOX_CREDENTIAL_TTL_SEC || '300', 10);

// AWS
const AWS_SECRET_PREFIX = process.env.SAFEBOX_AWS_SECRET_PREFIX || 'safebox/';
const AWS_REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || null;

// GCP
const GCP_PROJECT = process.env.SAFEBOX_GCP_PROJECT || null;

// Vault
const VAULT_ADDR = process.env.VAULT_ADDR || 'https://127.0.0.1:8200';
const VAULT_ROLE_ID = process.env.VAULT_ROLE_ID || null;
const VAULT_SECRET_ID = process.env.VAULT_SECRET_ID || null;
const VAULT_K8S_ROLE = process.env.VAULT_K8S_ROLE || null;
const VAULT_SECRET_PATH_PREFIX = process.env.VAULT_SECRET_PATH_PREFIX || 'secret/data/safebox/';
const VAULT_NAMESPACE = process.env.VAULT_NAMESPACE || null;

// ── Cache ────────────────────────────────────────────────────────────────────

const cache = new Map();  // name → { value: Buffer, fetchedAt: number }
let refreshTimers = new Map();

function getCached(name) {
    const entry = cache.get(name);
    if (!entry) return null;
    if ((Date.now() - entry.fetchedAt) / 1000 < TTL_SEC) return entry.value;
    // Stale but present — return it (caller should trigger async refresh)
    return entry.value;
}

function isFresh(name) {
    const entry = cache.get(name);
    if (!entry) return false;
    return (Date.now() - entry.fetchedAt) / 1000 < TTL_SEC;
}

function putCache(name, value) {
    cache.set(name, { value: value, fetchedAt: Date.now() });
}

// ── HTTP helpers (no SDK dependencies) ───────────────────────────────────────

function httpRequest(url, options) {
    return new Promise(function (resolve, reject) {
        var parsedUrl = new URL(url);
        var mod = parsedUrl.protocol === 'https:' ? https : http;
        var reqOpts = Object.assign({
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: options.method || 'GET',
            headers: options.headers || {},
            timeout: options.timeout || 10000,
        }, options.tls || {});
        var req = mod.request(reqOpts, function (res) {
            var chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                var body = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, body: body, headers: res.headers });
            });
        });
        req.on('error', reject);
        req.on('timeout', function () { req.destroy(new Error('timeout')); });
        if (options.body) req.write(options.body);
        req.end();
    });
}

// ── FileCredentialSource ─────────────────────────────────────────────────────
// The existing behavior: read a key from a local file path.

// Adapter pattern: Safebox.CredentialSource.<Provider>
// PHP equivalent: Safebox_CredentialSource_File, etc.
var Safebox = { CredentialSource: {} };

Safebox.CredentialSource.File = class {
    constructor() {
        this.name = 'file';
        this.keysDir = process.env.SAFEBOX_SYSTEM_KEYS_DIR ||
            path.join(process.env.SAFEBOX_SYSTEM_SOCKET_DIR || '/run/safebox', 'keys');
    }

    async fetch(name) {
        // Map logical names to file paths
        var p = this._resolve(name);
        var buf = fs.readFileSync(p);
        if (buf.length !== KEY_BYTES) {
            throw new Error('[credential-source/file] ' + name + ': expected ' + KEY_BYTES + ' bytes, got ' + buf.length);
        }
        return buf;
    }

    _resolve(name) {
        // Logical names: 'operator', 'tenant/<name>', 'seed'
        if (name === 'operator') return path.join(this.keysDir, '_operator', 'control.hmac');
        if (name === 'seed') return process.env.SAFEBOX_SYSTEM_SECRET || '/run/safebox/hmac-seed';
        if (name.startsWith('tenant/')) {
            var tenant = name.slice(7);
            return path.join(this.keysDir, tenant, 'instance.hmac');
        }
        // Model-runner key
        if (name === 'model-api') return process.env.HMAC_KEY_PATH || '/etc/safebox/model-api.key';
        throw new Error('[credential-source/file] unknown credential name: ' + name);
    }

    async close() { /* nothing to clean up */ }
}

// ── AwsCredentialSource ──────────────────────────────────────────────────────
// Uses the instance's IAM role — no credentials on disk.
// Talks to AWS Secrets Manager via HTTPS (uses the AWS SDK if available,
// falls back to direct SigV4 if not).

Safebox.CredentialSource.Aws = class {
    constructor() {
        this.name = 'aws';
        this.region = AWS_REGION;
        this._client = null;
    }

    async _ensureClient() {
        if (this._client) return;
        try {
            // Try the v3 SDK if installed
            var mod = require('@aws-sdk/client-secrets-manager');
            this._client = new mod.SecretsManagerClient({ region: this.region });
            this._sdk = mod;
            console.log('[credential-source/aws] using @aws-sdk/client-secrets-manager');
        } catch (_e) {
            // Fall back to IMDSv2 + SigV4 manual calls — not implemented in
            // this first version. The SDK is a hard requirement for now.
            throw new Error(
                '[credential-source/aws] @aws-sdk/client-secrets-manager is required. ' +
                'Add it to package.json or switch to SAFEBOX_CREDENTIAL_BACKEND=file.'
            );
        }
    }

    async fetch(name) {
        await this._ensureClient();
        var secretId = AWS_SECRET_PREFIX + name;
        var cmd = new this._sdk.GetSecretValueCommand({ SecretId: secretId });
        var resp = await this._client.send(cmd);
        if (resp.SecretBinary) return Buffer.from(resp.SecretBinary);
        if (resp.SecretString) return Buffer.from(resp.SecretString, 'base64');
        throw new Error('[credential-source/aws] ' + secretId + ': no SecretBinary or SecretString');
    }

    async close() {
        if (this._client && typeof this._client.destroy === 'function') {
            this._client.destroy();
        }
    }
}

// ── GcpCredentialSource ──────────────────────────────────────────────────────
// Uses the metadata server for identity — zero SDK dependencies.
// Talks to Secret Manager API over HTTPS with an access token from IMDS.

Safebox.CredentialSource.Gcp = class {
    constructor() {
        this.name = 'gcp';
        this.project = GCP_PROJECT;
        this._token = null;
        this._tokenExpiry = 0;
    }

    async _getToken() {
        if (this._token && Date.now() < this._tokenExpiry) return this._token;
        var resp = await httpRequest(
            'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
            { headers: { 'Metadata-Flavor': 'Google' } }
        );
        if (resp.status !== 200) {
            throw new Error('[credential-source/gcp] metadata token fetch failed: ' + resp.status);
        }
        var data = JSON.parse(resp.body);
        this._token = data.access_token;
        this._tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
        return this._token;
    }

    async _getProject() {
        if (this.project) return this.project;
        var resp = await httpRequest(
            'http://metadata.google.internal/computeMetadata/v1/project/project-id',
            { headers: { 'Metadata-Flavor': 'Google' } }
        );
        if (resp.status !== 200) {
            throw new Error('[credential-source/gcp] could not detect project from metadata');
        }
        this.project = resp.body.trim();
        return this.project;
    }

    async fetch(name) {
        var token = await this._getToken();
        var project = await this._getProject();
        var secretName = 'safebox-' + name.replace(/\//g, '-');
        var url = 'https://secretmanager.googleapis.com/v1/projects/' + project +
            '/secrets/' + secretName + '/versions/latest:access';
        var resp = await httpRequest(url, {
            headers: { Authorization: 'Bearer ' + token }
        });
        if (resp.status !== 200) {
            throw new Error('[credential-source/gcp] fetch ' + secretName + ' failed: ' + resp.status + ' ' + resp.body);
        }
        var data = JSON.parse(resp.body);
        return Buffer.from(data.payload.data, 'base64');
    }

    async close() { /* nothing to clean up */ }
}

// ── VaultCredentialSource ────────────────────────────────────────────────────
// AppRole or Kubernetes auth. Talks to Vault over HTTPS — no SDK.

Safebox.CredentialSource.Vault = class {
    constructor() {
        this.name = 'vault';
        this.addr = VAULT_ADDR;
        this._token = null;
        this._tokenExpiry = 0;
        this._tokenRenewable = false;
        this._renewTimer = null;
    }

    async _authenticate() {
        if (this._token && Date.now() < this._tokenExpiry) return this._token;

        var headers = {};
        if (VAULT_NAMESPACE) headers['X-Vault-Namespace'] = VAULT_NAMESPACE;

        // Try AppRole first
        if (VAULT_ROLE_ID && VAULT_SECRET_ID) {
            var resp = await httpRequest(this.addr + '/v1/auth/approle/login', {
                method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
                body: JSON.stringify({ role_id: VAULT_ROLE_ID, secret_id: VAULT_SECRET_ID })
            });
            if (resp.status !== 200) {
                throw new Error('[credential-source/vault] AppRole login failed: ' + resp.status + ' ' + resp.body);
            }
            return this._handleAuthResponse(JSON.parse(resp.body));
        }

        // Try Kubernetes auth
        if (VAULT_K8S_ROLE) {
            var jwt;
            try {
                jwt = fs.readFileSync('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8').trim();
            } catch (e) {
                throw new Error('[credential-source/vault] K8s JWT not found: ' + e.message);
            }
            var resp2 = await httpRequest(this.addr + '/v1/auth/kubernetes/login', {
                method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
                body: JSON.stringify({ role: VAULT_K8S_ROLE, jwt: jwt })
            });
            if (resp2.status !== 200) {
                throw new Error('[credential-source/vault] K8s login failed: ' + resp2.status + ' ' + resp2.body);
            }
            return this._handleAuthResponse(JSON.parse(resp2.body));
        }

        // Try VAULT_TOKEN env
        if (process.env.VAULT_TOKEN) {
            this._token = process.env.VAULT_TOKEN;
            this._tokenExpiry = Date.now() + 3600 * 1000; // assume 1h
            return this._token;
        }

        throw new Error(
            '[credential-source/vault] no auth method available. ' +
            'Set VAULT_ROLE_ID+VAULT_SECRET_ID (AppRole), VAULT_K8S_ROLE (K8s), or VAULT_TOKEN.'
        );
    }

    _handleAuthResponse(data) {
        var auth = data.auth;
        this._token = auth.client_token;
        this._tokenRenewable = auth.renewable;
        this._tokenExpiry = Date.now() + auth.lease_duration * 1000;
        // Schedule renewal at 2/3 of TTL
        if (this._tokenRenewable && auth.lease_duration > 0) {
            var renewIn = Math.floor(auth.lease_duration * 2 / 3) * 1000;
            if (this._renewTimer) clearTimeout(this._renewTimer);
            this._renewTimer = setTimeout(this._renewToken.bind(this), renewIn);
            if (this._renewTimer.unref) this._renewTimer.unref();
        }
        console.log('[credential-source/vault] authenticated, TTL ' + auth.lease_duration + 's');
        return this._token;
    }

    async _renewToken() {
        try {
            var headers = { 'X-Vault-Token': this._token };
            if (VAULT_NAMESPACE) headers['X-Vault-Namespace'] = VAULT_NAMESPACE;
            var resp = await httpRequest(this.addr + '/v1/auth/token/renew-self', {
                method: 'POST',
                headers: headers
            });
            if (resp.status === 200) {
                this._handleAuthResponse(JSON.parse(resp.body));
                console.log('[credential-source/vault] token renewed');
            } else {
                // Renewal failed — re-authenticate
                console.warn('[credential-source/vault] token renewal failed (' + resp.status + '), re-authenticating');
                this._token = null;
                await this._authenticate();
            }
        } catch (e) {
            console.warn('[credential-source/vault] token renewal error: ' + e.message);
        }
    }

    async fetch(name) {
        var token = await this._authenticate();
        var secretPath = VAULT_SECRET_PATH_PREFIX + name;
        var headers = { 'X-Vault-Token': token };
        if (VAULT_NAMESPACE) headers['X-Vault-Namespace'] = VAULT_NAMESPACE;
        var resp = await httpRequest(this.addr + '/v1/' + secretPath, { headers: headers });
        if (resp.status !== 200) {
            throw new Error('[credential-source/vault] fetch ' + secretPath + ' failed: ' + resp.status);
        }
        var data = JSON.parse(resp.body);
        // KV v2: data.data.data.value; KV v1: data.data.value
        var value = (data.data.data && data.data.data.value) || data.data.value;
        if (!value) {
            throw new Error('[credential-source/vault] ' + secretPath + ': no .value field');
        }
        return Buffer.from(value, 'base64');
    }

    async close() {
        if (this._renewTimer) clearTimeout(this._renewTimer);
        // Best-effort token revocation
        if (this._token) {
            try {
                var headers = { 'X-Vault-Token': this._token };
                if (VAULT_NAMESPACE) headers['X-Vault-Namespace'] = VAULT_NAMESPACE;
                await httpRequest(this.addr + '/v1/auth/token/revoke-self', {
                    method: 'POST',
                    headers: headers
                });
            } catch (_e) { /* best effort */ }
            this._token = null;
        }
    }
}

// ── Backend resolution ───────────────────────────────────────────────────────

function resolveBackend() {
    var backend = BACKEND;
    if (!backend) {
        // Auto-detect from instanceIdentity if available
        try {
            var id = require('./instanceIdentity');
            if (typeof id.detectEnvironment === 'function') {
                var env = id.detectEnvironment();
                backend = env.cloud;  // 'aws', 'gcp', 'azure', 'dev'
            }
        } catch (_e) {
            backend = 'file';
        }
        // azure not yet implemented — fall back to file
        if (!backend || backend === 'dev' || backend === 'azure') {
            backend = 'file';
        }
    }
    console.log('[credential-source] backend: ' + backend);
    switch (backend) {
        case 'file': return new Safebox.CredentialSource.File();
        case 'aws': return new Safebox.CredentialSource.Aws();
        case 'gcp': return new Safebox.CredentialSource.Gcp();
        case 'vault': return new Safebox.CredentialSource.Vault();
        default: throw new Error('[credential-source] unknown backend: ' + backend);
    }
}

const source = resolveBackend();

// ── Cached get ───────────────────────────────────────────────────────────────

async function get(name) {
    // Fast path: fresh cache hit
    if (isFresh(name)) return getCached(name);

    // Stale but present — return immediately, refresh in background
    var stale = getCached(name);
    if (stale) {
        scheduleRefresh(name);
        return stale;
    }

    // True miss — must fetch synchronously (first load)
    try {
        var value = await source.fetch(name);
        putCache(name, value);
        return value;
    } catch (e) {
        throw e;
    }
}

// Schedule background refresh for a name (non-blocking)
function scheduleRefresh(name) {
    if (refreshTimers.has(name)) return;
    var timer = setTimeout(async function () {
        refreshTimers.delete(name);
        try {
            var value = await source.fetch(name);
            putCache(name, value);
        } catch (e) {
            console.warn('[credential-source] background refresh failed for ' + name + ': ' + e.message);
        }
    }, 0);
    if (timer.unref) timer.unref();
    refreshTimers.set(name, timer);
}

// ── Exports ──────────────────────────────────────────────────────────────────

// Back-compat aliases
var FileCredentialSource = Safebox.CredentialSource.File;
var AwsCredentialSource = Safebox.CredentialSource.Aws;
var GcpCredentialSource = Safebox.CredentialSource.Gcp;
var VaultCredentialSource = Safebox.CredentialSource.Vault;

module.exports = {
    get,
    source,
    scheduleRefresh,
    Safebox,
    // Back-compat flat names
    FileCredentialSource,
    AwsCredentialSource,
    GcpCredentialSource,
    VaultCredentialSource,
    resolveBackend,
    cache,
    TTL_SEC,
};
