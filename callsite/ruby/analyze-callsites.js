#!/usr/bin/env node
// callsite/ruby/analyze-callsites.js
//
// Static analyzer for Ruby/Rails codebases. Walks the source tree, finds
// every ActiveRecord call site, and generates a call-site map.
//
// ActiveRecord patterns detected:
//   - Model.where(...), Model.find(...), Model.pluck(...)
//   - Model.select(...).from(...), Model.joins(...)
//   - connection.execute(...), connection.select_all(...)
//   - Arel::Table, arel_table
//   - Raw SQL via ActiveRecord::Base.connection.execute
//
// Usage:
//   node analyze-callsites.js /var/www/discourse [--output /etc/safebox/callsite-map.json]

'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
let sourceDir = null;
let outputPath = '/etc/safebox/callsite-map.json';

for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output' && args[i + 1]) {
        outputPath = args[i + 1];
        i++;
    } else if (!sourceDir) {
        sourceDir = args[i];
    }
}

if (!sourceDir) {
    console.error('Usage: analyze-callsites.js <source-dir> [--output <path>]');
    process.exit(1);
}

// ── Patterns ─────────────────────────────────────────────────────────────

const AR_QUERY_PATTERNS = [
    // ActiveRecord query methods
    /\.where\s*\(/,
    /\.find\s*\(/,
    /\.find_by\s*\(/,
    /\.find_each\s*[\(\{]/,
    /\.find_in_batches\s*[\(\{]/,
    /\.pluck\s*\(/,
    /\.select\s*\(/,
    /\.joins\s*\(/,
    /\.includes\s*\(/,
    /\.eager_load\s*\(/,
    /\.preload\s*\(/,
    /\.create\s*[\(\{!]/,
    /\.update\s*[\(\{!]/,
    /\.update_all\s*\(/,
    /\.destroy\s*[\(\{!]/,
    /\.destroy_all\s*[\(\{]/,
    /\.delete\s*[\(\{!]/,
    /\.delete_all\s*[\(\{]/,
    /\.count\s*[\(\s]/,
    /\.sum\s*\(/,
    /\.average\s*\(/,
    /\.minimum\s*\(/,
    /\.maximum\s*\(/,
    /\.exists\?\s*[\(\s]/,
    /\.first\s*[\(\s!]/,
    /\.last\s*[\(\s!]/,
    /\.take\s*[\(\s!]/,
];

const RAW_SQL_PATTERNS = [
    /connection\.execute\s*\(/,
    /connection\.select_all\s*\(/,
    /connection\.select_one\s*\(/,
    /connection\.select_value\s*\(/,
    /connection\.select_rows\s*\(/,
    /connection\.exec_query\s*\(/,
    /ActiveRecord::Base\.connection\./,
    /\.exec_sql\s*\(/,
    /\.find_by_sql\s*\(/,
    /Arel/,
];

const ALL_PATTERNS = [...AR_QUERY_PATTERNS, ...RAW_SQL_PATTERNS];

// SQL extraction from string literals
const SQL_STRING_RE = /['"](\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE)\s+.+?)['"]/i;

const TABLE_FROM_SQL = {
    SELECT: /\bFROM\s+`?['"]?(\w+)['"]?`?/i,
    INSERT: /\bINTO\s+`?['"]?(\w+)['"]?`?/i,
    UPDATE: /\bUPDATE\s+`?['"]?(\w+)['"]?`?/i,
    DELETE: /\bFROM\s+`?['"]?(\w+)['"]?`?/i,
};

// Model name → table name inference (Rails convention: User → users)
const MODEL_TABLE_RE = /^\s*class\s+(\w+)\s*<\s*(?:ActiveRecord::Base|ApplicationRecord)/;

function walkDir(dir) {
    const results = [];
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_e) {
        return results;
    }

    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (['vendor', 'node_modules', '.git', 'tmp', 'log', 'public', 'coverage'].includes(entry.name)) continue;
            results.push(...walkDir(full));
        } else if (entry.isFile() && entry.name.endsWith('.rb')) {
            results.push(full);
        }
    }

    return results;
}

function pluralize(name) {
    // Simplified Rails-style pluralization
    if (name.endsWith('y')) return name.slice(0, -1) + 'ies';
    if (name.endsWith('s') || name.endsWith('x') || name.endsWith('z')) return name + 'es';
    if (name.endsWith('sh') || name.endsWith('ch')) return name + 'es';
    return name + 's';
}

function analyzeFile(filePath, relativeRoot) {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    const relPath = path.relative(relativeRoot, filePath);
    const callSites = [];

    // Detect model class → table name
    let currentModelTable = null;
    for (const line of lines) {
        const modelMatch = line.match(MODEL_TABLE_RE);
        if (modelMatch) {
            // CamelCase → snake_case → plural
            const className = modelMatch[1];
            const snake = className.replace(/([A-Z])/g, '_$1').toLowerCase().replace(/^_/, '');
            currentModelTable = pluralize(snake);
            break;
        }
    }

    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];

        for (const pattern of ALL_PATTERNS) {
            if (pattern.test(line)) {
                const callSite = {
                    file: relPath,
                    line: lineNum + 1,
                    type: null,
                    table: currentModelTable,
                    columns: null,
                };

                // Try to determine query type from context
                if (/\.(?:where|find|find_by|pluck|select|first|last|take|count|sum|average|minimum|maximum|exists\?|find_each|find_in_batches|includes|eager_load|preload|joins)/.test(line)) {
                    callSite.type = 'SELECT';
                } else if (/\.(?:create|save|insert)/.test(line)) {
                    callSite.type = 'INSERT';
                } else if (/\.(?:update|update_all)/.test(line)) {
                    callSite.type = 'UPDATE';
                } else if (/\.(?:destroy|delete|destroy_all|delete_all)/.test(line)) {
                    callSite.type = 'DELETE';
                }

                // Try to extract SQL from raw queries
                const context = lines.slice(lineNum, Math.min(lineNum + 6, lines.length)).join(' ');
                const sqlMatch = context.match(SQL_STRING_RE);
                if (sqlMatch) {
                    const sql = sqlMatch[1].trim();
                    const typeMatch = sql.match(/^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i);
                    if (typeMatch) {
                        callSite.type = typeMatch[1].toUpperCase();
                        const tableRe = TABLE_FROM_SQL[callSite.type];
                        if (tableRe) {
                            const tableMatch = sql.match(tableRe);
                            if (tableMatch) callSite.table = tableMatch[1];
                        }
                    }
                }

                // Extract plucked columns
                const pluckMatch = line.match(/\.pluck\s*\(\s*:(\w+)(?:\s*,\s*:(\w+))*/);
                if (pluckMatch) {
                    callSite.columns = [pluckMatch[1]];
                    if (pluckMatch[2]) callSite.columns.push(pluckMatch[2]);
                }

                callSites.push(callSite);
                break;
            }
        }
    }

    return callSites;
}

// ── Main ─────────────────────────────────────────────────────────────────

console.log(`Analyzing Ruby call sites in ${sourceDir}...`);

const rubyFiles = walkDir(sourceDir);
console.log(`Found ${rubyFiles.length} Ruby files`);

const allCallSites = [];

for (const file of rubyFiles) {
    const sites = analyzeFile(file, sourceDir);
    allCallSites.push(...sites);
}

console.log(`Found ${allCallSites.length} database call sites`);

const callSiteMap = {};
for (let i = 0; i < allCallSites.length; i++) {
    callSiteMap[i] = allCallSites[i];
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(callSiteMap, null, 2) + '\n', { mode: 0o644 });

console.log(`Call-site map written to ${outputPath}`);
console.log(`${Object.keys(callSiteMap).length} entries`);

const byType = {};
for (const entry of allCallSites) {
    const t = entry.type || 'unknown';
    byType[t] = (byType[t] || 0) + 1;
}
console.log('By type:', JSON.stringify(byType));
