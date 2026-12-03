// callsite/node/safebox-callsite-injector.js
//
// Loaded via --require on the read-only dm-verity root.
// Hooks node-mysql2, node-postgres (pg), knex, and sequelize to prepend
// /* _sb:INDEX */ to every SQL query.
//
// Usage:
//   node --require /etc/safebox/safebox-callsite-injector.js app.js
//   Or in the container's CMD: node --require /etc/safebox/safebox-callsite-injector.js server.js

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

// ── Load the call-site map ───────────────────────────────────────────────

const MAP_PATH = process.env.SAFEBOX_CALLSITE_MAP || '/etc/safebox/callsite-map.json';
const APP_ROOT = process.env.SAFEBOX_APP_ROOT || process.cwd();

let callsiteMap = null;

function loadMap() {
    if (callsiteMap !== null) return;
    try {
        if (fs.existsSync(MAP_PATH)) {
            const raw = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'));
            callsiteMap = {};
            for (const [index, entry] of Object.entries(raw)) {
                const key = `${entry.file}:${entry.line}`;
                callsiteMap[key] = parseInt(index, 10);
            }
        } else {
            callsiteMap = {};
        }
    } catch (e) {
        process.stderr.write(`[safebox] failed to load callsite map: ${e.message}\n`);
        callsiteMap = {};
    }
}

// ── Look up the call-site index ──────────────────────────────────────────

function getCallSiteIndex() {
    loadMap();
    if (Object.keys(callsiteMap).length === 0) return -2; // no map

    // Parse Error().stack for caller frames
    const stack = new Error().stack;
    const lines = stack.split('\n').slice(2); // skip "Error" and this function

    for (const line of lines) {
        // Parse "    at functionName (file:line:col)" or "    at file:line:col"
        const match = line.match(/at\s+(?:.*?\s+)?\(?(.+?):(\d+):\d+\)?/);
        if (!match) continue;

        let filePath = match[1];
        const lineNum = parseInt(match[2], 10);

        // Skip internal frames
        if (filePath.includes('safebox-callsite-injector')) continue;
        if (filePath.includes('node_modules')) continue;
        if (filePath.startsWith('node:')) continue;

        // Normalize path
        if (filePath.startsWith(APP_ROOT)) {
            filePath = filePath.substring(APP_ROOT.length + 1);
        }

        const key = `${filePath}:${lineNum}`;
        if (callsiteMap[key] !== undefined) {
            return callsiteMap[key];
        }

        // Try nearby lines (+/- 2)
        for (let offset = -2; offset <= 2; offset++) {
            if (offset === 0) continue;
            const altKey = `${filePath}:${lineNum + offset}`;
            if (callsiteMap[altKey] !== undefined) {
                return callsiteMap[altKey];
            }
        }
    }

    return -1; // unknown call site
}

function tagSql(sql) {
    const index = getCallSiteIndex();
    return `/* _sb:${index} */ ${sql}`;
}

// ── Hook module loading ──────────────────────────────────────────────────

const originalResolve = Module._resolveFilename;

// We intercept require() for specific database modules and patch them
// after they're loaded.

const patchedModules = new Set();

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    const mod = originalLoad.call(this, request, parent, isMain);

    if (patchedModules.has(request)) return mod;

    // ── Patch mysql2 ─────────────────────────────────────────────────
    if (request === 'mysql2' || request === 'mysql2/promise') {
        patchedModules.add(request);
        patchMysql2(mod);
    }

    // ── Patch pg (node-postgres) ─────────────────────────────────────
    if (request === 'pg') {
        patchedModules.add(request);
        patchPg(mod);
    }

    return mod;
};

// ── mysql2 patching ──────────────────────────────────────────────────────

function patchMysql2(mysql2) {
    try {
        const Connection = mysql2.Connection || (mysql2.createConnection && mysql2.createConnection.constructor);
        if (!Connection || !Connection.prototype) return;

        const origQuery = Connection.prototype.query;
        if (origQuery && !origQuery.__safebox_patched) {
            Connection.prototype.query = function(sql, values, cb) {
                if (typeof sql === 'string') {
                    return origQuery.call(this, tagSql(sql), values, cb);
                }
                if (sql && typeof sql === 'object' && sql.sql) {
                    sql.sql = tagSql(sql.sql);
                    return origQuery.call(this, sql, values, cb);
                }
                return origQuery.call(this, sql, values, cb);
            };
            Connection.prototype.query.__safebox_patched = true;
        }

        const origExecute = Connection.prototype.execute;
        if (origExecute && !origExecute.__safebox_patched) {
            Connection.prototype.execute = function(sql, values, cb) {
                if (typeof sql === 'string') {
                    return origExecute.call(this, tagSql(sql), values, cb);
                }
                if (sql && typeof sql === 'object' && sql.sql) {
                    sql.sql = tagSql(sql.sql);
                    return origExecute.call(this, sql, values, cb);
                }
                return origExecute.call(this, sql, values, cb);
            };
            Connection.prototype.execute.__safebox_patched = true;
        }
    } catch (e) {
        process.stderr.write(`[safebox] mysql2 patch failed: ${e.message}\n`);
    }
}

// ── pg (node-postgres) patching ──────────────────────────────────────────

function patchPg(pg) {
    try {
        const Client = pg.Client;
        if (!Client || !Client.prototype) return;

        const origQuery = Client.prototype.query;
        if (origQuery && !origQuery.__safebox_patched) {
            Client.prototype.query = function(config, values, callback) {
                if (typeof config === 'string') {
                    return origQuery.call(this, tagSql(config), values, callback);
                }
                if (config && typeof config === 'object' && config.text) {
                    config.text = tagSql(config.text);
                    return origQuery.call(this, config, values, callback);
                }
                return origQuery.call(this, config, values, callback);
            };
            Client.prototype.query.__safebox_patched = true;
        }
    } catch (e) {
        process.stderr.write(`[safebox] pg patch failed: ${e.message}\n`);
    }
}

// ── Export for testing ───────────────────────────────────────────────────

module.exports = { loadMap, getCallSiteIndex, tagSql };
