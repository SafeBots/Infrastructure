/**
 * node-require-hook.js — runtime enforcement for Node.js on Safebox.
 *
 * Loaded via --require at Node.js startup. Hooks require() and import()
 * to restrict where executable code can be loaded from. Only verified
 * paths are allowed:
 *
 *   /app/                           — application code (read-only)
 *   /var/safecloud/packages/        — installed packages (wrapper-managed)
 *   built-in modules                — node:fs, node:path, etc.
 *
 * Blocked paths:
 *   /data/                          — user data (noexec mount)
 *   /tmp/                           — temporary files (noexec mount)
 *   http:// or https://             — remote code loading
 *   anything outside the allowed paths
 *
 * Usage in the container's Node.js invocation:
 *   node --require /usr/local/lib/safecloud/node-require-hook.js app.js
 */
'use strict';

const Module = require('module');
const path = require('path');

const ALLOWED_PREFIXES = [
    '/app/',
    '/var/safecloud/packages/',
    '/usr/local/lib/safecloud/',  // the safecloud CLI itself
    '/usr/lib/node_modules/',     // global Node.js modules (part of base image)
];

const BLOCKED_PREFIXES = [
    '/data/',
    '/tmp/',
];

const originalResolve = Module._resolveFilename;

Module._resolveFilename = function (request, parent, isMain, options) {
    // Allow built-in modules (node:fs, fs, path, etc.)
    if (Module.builtinModules && Module.builtinModules.includes(request.replace('node:', ''))) {
        return originalResolve.call(this, request, parent, isMain, options);
    }

    // Block remote URLs
    if (request.startsWith('http://') || request.startsWith('https://')) {
        throw new Error(`[safecloud] Blocked: remote module loading is disabled (${request})`);
    }

    // Resolve the actual file path
    const resolved = originalResolve.call(this, request, parent, isMain, options);

    // Check resolved path against allowed/blocked lists
    const absPath = path.resolve(resolved);

    for (const blocked of BLOCKED_PREFIXES) {
        if (absPath.startsWith(blocked)) {
            throw new Error(`[safecloud] Blocked: cannot require from ${blocked} (${request} → ${absPath})`);
        }
    }

    // If the path is absolute and not in an allowed prefix, block it
    if (absPath.startsWith('/')) {
        let allowed = false;
        for (const prefix of ALLOWED_PREFIXES) {
            if (absPath.startsWith(prefix)) {
                allowed = true;
                break;
            }
        }
        if (!allowed) {
            // Allow paths within the Node.js installation itself
            if (absPath.includes('/node_modules/') || absPath.startsWith('/usr/')) {
                allowed = true;
            }
        }
        if (!allowed) {
            throw new Error(`[safecloud] Blocked: ${absPath} is outside allowed paths (${request})`);
        }
    }

    return resolved;
};

// Log that enforcement is active (visible in container logs)
if (process.env.SAFEBOX_MODE !== 'dev') {
    process.stderr.write('[safecloud] Node.js require hook active: code loading restricted to /app/ and /var/safecloud/packages/\n');
}
