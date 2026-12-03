// /opt/safebox/system/egressProxy.js
//
// Governed egress proxy with auth-rewriting. Sits on the Executor, filters
// all outbound HTTP/SMTP/API calls against the M-of-N governed domain
// allowlist, and swaps bearer tokens for real credentials using the
// two-party credential split.
//
// The app's config has bearer tokens (e.g., TELEGRAM_TOKEN=sb_bearer_xyz).
// The auth-rewriting proxy looks up the bearer→credential mapping, requests
// the org share from the Org Safebox, decrypts the real API key, makes the
// outbound call with the real key, and wipes the key from memory.

'use strict';

const http = require('http');
const https = require('https');
const url = require('url');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Domain allowlist ─────────────────────────────────────────────────────

class DomainAllowlist {
    constructor() {
        this.domains = new Map(); // domain → { policies }
        this.defaultPolicy = { rateLimit: 60, maxPayloadBytes: 1048576, allowedMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] };
    }

    load(allowlistPath) {
        if (!fs.existsSync(allowlistPath)) return;
        const raw = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
        for (const [domain, policy] of Object.entries(raw)) {
            this.domains.set(domain, { ...this.defaultPolicy, ...policy });
        }
    }

    loadFromObject(obj) {
        for (const [domain, policy] of Object.entries(obj)) {
            this.domains.set(domain, { ...this.defaultPolicy, ...policy });
        }
    }

    isAllowed(hostname) {
        // Exact match
        if (this.domains.has(hostname)) return { allowed: true, policy: this.domains.get(hostname) };

        // Wildcard: *.example.com matches sub.example.com
        const parts = hostname.split('.');
        for (let i = 1; i < parts.length; i++) {
            const wildcard = '*.' + parts.slice(i).join('.');
            if (this.domains.has(wildcard)) return { allowed: true, policy: this.domains.get(wildcard) };
        }

        return { allowed: false };
    }

    addDomain(domain, policy) {
        this.domains.set(domain, { ...this.defaultPolicy, ...policy });
    }

    removeDomain(domain) {
        this.domains.delete(domain);
    }

    list() {
        const result = {};
        for (const [domain, policy] of this.domains) {
            result[domain] = policy;
        }
        return result;
    }
}

// ── Bearer token mapping ─────────────────────────────────────────────────

class BearerMap {
    constructor() {
        // bearerToken → { credentialName, orgId, service, headerName }
        this.mappings = new Map();
    }

    load(mapPath) {
        if (!fs.existsSync(mapPath)) return;
        const raw = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        for (const [bearer, entry] of Object.entries(raw)) {
            this.mappings.set(bearer, entry);
        }
    }

    loadFromObject(obj) {
        for (const [bearer, entry] of Object.entries(obj)) {
            this.mappings.set(bearer, entry);
        }
    }

    lookup(bearerToken) {
        return this.mappings.get(bearerToken) || null;
    }

    add(bearerToken, entry) {
        this.mappings.set(bearerToken, entry);
    }
}

// ── Rate limiter per domain ──────────────────────────────────────────────

class EgressRateLimiter {
    constructor() {
        this.windows = new Map(); // "orgId:domain" → { count, windowStart }
        this.windowMs = 60000;
    }

    check(orgId, domain, limit) {
        const key = `${orgId}:${domain}`;
        const now = Date.now();
        let window = this.windows.get(key);

        if (!window || now - window.windowStart > this.windowMs) {
            window = { count: 0, windowStart: now };
            this.windows.set(key, window);
        }

        window.count++;
        if (window.count > limit) {
            return { ok: false, count: window.count, limit };
        }
        return { ok: true, count: window.count, limit };
    }
}

// ── Egress proxy engine ──────────────────────────────────────────────────

class EgressProxyEngine {
    constructor(options) {
        const opts = options || {};
        this.allowlist = new DomainAllowlist();
        this.bearerMap = new BearerMap();
        this.rateLimiter = new EgressRateLimiter();
        this.credentialSplit = opts.credentialSplit || null; // the credentialSplit module
        this.requestOrgShare = opts.requestOrgShare || null; // async function(orgId) → Buffer

        this.stats = {
            total: 0,
            allowed: 0,
            domainBlocked: 0,
            rateLimited: 0,
            methodBlocked: 0,
            payloadTooLarge: 0,
            authRewritten: 0,
        };

        // Egress anomaly: track new endpoints
        this.knownEndpoints = new Map(); // "orgId:domain:path" → count
        this.baselineEndpoints = new Set();
        this.training = opts.training === true;
        this.trainingStart = Date.now();
        this.trainingDurationMs = (opts.trainingDays || 5) * 86400000;
    }

    /**
     * Evaluate an egress request.
     * @param {object} request  { method, hostname, port, path, headers, bodySize, orgId }
     * @returns {{ allow, reason, detail, rewrittenAuth? }}
     */
    evaluate(request) {
        this.stats.total++;
        const { method, hostname, pathname, headers, bodySize, orgId } = request;

        if (typeof hostname !== 'string' || !hostname || typeof orgId !== 'string' || !orgId || !Number.isSafeInteger(bodySize) || bodySize < 0)
            return { allow: false, reason: 'INVALID_TELEMETRY' };
        // 1. Domain allowlist
        const domainCheck = this.allowlist.isAllowed(hostname);
        if (!domainCheck.allowed) {
            this.stats.domainBlocked++;
            return { allow: false, reason: 'DOMAIN_BLOCKED', detail: `${hostname} not on allowlist` };
        }

        const policy = domainCheck.policy;

        // 2. Method check
        if (policy.allowedMethods && !policy.allowedMethods.includes(method)) {
            this.stats.methodBlocked++;
            return { allow: false, reason: 'METHOD_BLOCKED', detail: `${method} not allowed for ${hostname}` };
        }

        // 3. Payload size
        if (bodySize && policy.maxPayloadBytes && bodySize > policy.maxPayloadBytes) {
            this.stats.payloadTooLarge++;
            return { allow: false, reason: 'PAYLOAD_TOO_LARGE', detail: `${bodySize} bytes exceeds ${policy.maxPayloadBytes}` };
        }

        // 4. Rate limit
        const rl = this.rateLimiter.check(orgId, hostname, policy.rateLimit || 60);
        if (!rl.ok) {
            this.stats.rateLimited++;
            return { allow: false, reason: 'RATE_LIMITED', detail: `${hostname}: ${rl.count}/${rl.limit} per minute` };
        }

        // 5. New endpoint anomaly
        if (!this.training) {
            const endpointKey = `${orgId}:${hostname}:${pathname}`;
            if (!this.baselineEndpoints.has(endpointKey)) {
                // New endpoint — not necessarily blocked, but flagged
                const count = (this.knownEndpoints.get(endpointKey) || 0) + 1;
                this.knownEndpoints.set(endpointKey, count);
                // Could trigger anomaly if many new endpoints appear in a burst
            }
        } else {
            if (Date.now() - this.trainingStart > this.trainingDurationMs) {
                this.training = false;
                this.baselineEndpoints = new Set(this.knownEndpoints.keys());
            } else {
                const endpointKey = `${orgId}:${hostname}:${pathname}`;
                this.knownEndpoints.set(endpointKey, (this.knownEndpoints.get(endpointKey) || 0) + 1);
            }
        }

        // 6. Auth rewriting — look up bearer token in headers
        let rewrittenAuth = null;
        if (headers && headers.authorization) {
            const authMatch = headers.authorization.match(/^Bearer\s+(sb_bearer_\w+)$/i);
            if (authMatch) {
                const mapping = this.bearerMap.lookup(authMatch[1]);
                if (!mapping || mapping.orgId !== orgId || mapping.hostname !== hostname) {
                    return { allow: false, reason: 'BEARER_SCOPE_DENIED' };
                }
                if (mapping) {
                    // The actual credential decryption happens at call time via
                    // credentialSplit.decryptWithSplit(). The proxy engine returns
                    // the mapping info; the caller does the decryption.
                    rewrittenAuth = {
                        bearerToken: authMatch[1],
                        credentialName: mapping.credentialName,
                        orgId: mapping.orgId || orgId,
                        service: mapping.service,
                        headerName: mapping.headerName || 'Authorization',
                    };
                    this.stats.authRewritten++;
                }
            }
        }

        this.stats.allowed++;
        return {
            allow: true,
            reason: 'ALLOWED',
            hostname,
            policy,
            rewrittenAuth,
        };
    }

    getStats() {
        return { ...this.stats };
    }
}

// ── HTTP handler ─────────────────────────────────────────────────────────

function createHandler(engine) {
    return function handle(method, pathname, body) {
        if (method === 'GET' && pathname === '/egress/stats') {
            return { status: 'ok', data: engine.getStats() };
        }

        if (method === 'GET' && pathname === '/egress/allowlist') {
            return { status: 'ok', data: engine.allowlist.list() };
        }

        if (method === 'POST' && pathname === '/egress/check') {
            if (!body || !body.hostname || !body.orgId) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'hostname, orgId required', _http: 400 };
            }
            return { status: 'ok', data: engine.evaluate(body) };
        }

        if (method === 'POST' && pathname === '/egress/allowlist/add') {
            if (!body || !body.domain) {
                return { status: 'error', code: 'MISSING_DOMAIN', message: 'domain required', _http: 400 };
            }
            engine.allowlist.addDomain(body.domain, body.policy);
            return { status: 'ok', data: { domain: body.domain, added: true } };
        }

        if (method === 'POST' && pathname === '/egress/allowlist/remove') {
            if (!body || !body.domain) {
                return { status: 'error', code: 'MISSING_DOMAIN', message: 'domain required', _http: 400 };
            }
            engine.allowlist.removeDomain(body.domain);
            return { status: 'ok', data: { domain: body.domain, removed: true } };
        }

        if (method === 'POST' && pathname === '/egress/bearer-map/add') {
            if (!body || !body.bearerToken || !body.credentialName || !body.orgId || !body.hostname) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'bearerToken, credentialName, orgId, hostname required', _http: 400 };
            }
            engine.bearerMap.add(body.bearerToken, {
                credentialName: body.credentialName,
                orgId: body.orgId,
                hostname: body.hostname,
                service: body.service,
                headerName: body.headerName,
            });
            return { status: 'ok', data: { bearerToken: body.bearerToken, added: true } };
        }

        return null;
    };
}

module.exports = {
    DomainAllowlist,
    BearerMap,
    EgressRateLimiter,
    EgressProxyEngine,
    createHandler,
};
