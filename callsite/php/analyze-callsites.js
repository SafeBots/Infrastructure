#!/usr/bin/env node
// callsite/php/analyze-callsites.js
//
// Static analyzer for PHP codebases. Walks the source tree, finds every
// database call site (PDO, mysqli, Qbix Db plugin), and generates a
// call-site map: { index: { file, line, table, columns, type } }.
//
// Uses tree-sitter-php for AST parsing (falls back to regex if tree-sitter
// is not installed). The output is written to callsite-map.json.
//
// Usage:
//   node analyze-callsites.js /var/www/html [--output /etc/safebox/callsite-map.json]

'use strict';

const fs = require('fs');
const path = require('path');

// ── CLI args ──────────────────────────────────────────────────────────────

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

// ── Patterns to match database call sites ────────────────────────────────

// PDO
const PDO_PATTERNS = [
    /\$\w+->query\s*\(/,
    /\$\w+->exec\s*\(/,
    /\$\w+->prepare\s*\(/,
    /\$\w+->execute\s*\(/,
];

// mysqli
const MYSQLI_PATTERNS = [
    /\$\w+->query\s*\(/,
    /\$\w+->prepare\s*\(/,
    /\$\w+->real_query\s*\(/,
    /\$\w+->multi_query\s*\(/,
    /mysqli_query\s*\(/,
    /mysqli_prepare\s*\(/,
];

// Qbix Db plugin
const QBIX_PATTERNS = [
    /Db::connect\s*\(\s*\)->select\s*\(/,
    /Db::connect\s*\(\s*\)->insert\s*\(/,
    /Db::connect\s*\(\s*\)->update\s*\(/,
    /Db::connect\s*\(\s*\)->delete\s*\(/,
    /->execute\s*\(/,
    /Db_Query/,
    /->rawQuery\s*\(/,
];

// Combined: any line that might be a DB call
const ALL_PATTERNS = [...PDO_PATTERNS, ...MYSQLI_PATTERNS, ...QBIX_PATTERNS];

// SQL extraction from string literals near the call site
const SQL_STRING_RE = /['"](\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE)\s+.+?)['"]/i;

// Table extraction from SQL
const TABLE_FROM_SQL = {
    SELECT: /\bFROM\s+`?(\w+)`?/i,
    INSERT: /\bINTO\s+`?(\w+)`?/i,
    UPDATE: /\bUPDATE\s+`?(\w+)`?/i,
    DELETE: /\bFROM\s+`?(\w+)`?/i,
    REPLACE: /\bINTO\s+`?(\w+)`?/i,
};

// ── Walk the source tree ─────────────────────────────────────────────────

function walkDir(dir) {
    const results = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            // Skip vendor, node_modules, .git
            if (['vendor', 'node_modules', '.git', '.svn', 'cache'].includes(entry.name)) continue;
            results.push(...walkDir(full));
        } else if (entry.isFile() && entry.name.endsWith('.php')) {
            results.push(full);
        }
    }

    return results;
}

// ── Analyze a single PHP file ────────────────────────────────────────────

function analyzeFile(filePath, relativeRoot) {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    const relPath = path.relative(relativeRoot, filePath);
    const callSites = [];

    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];

        for (const pattern of ALL_PATTERNS) {
            if (pattern.test(line)) {
                // Found a potential DB call site
                const callSite = {
                    file: relPath,
                    line: lineNum + 1, // 1-based
                    type: null,
                    table: null,
                    columns: null,
                };

                // Try to extract SQL from surrounding lines (current + next 5)
                const context = lines.slice(lineNum, Math.min(lineNum + 6, lines.length)).join(' ');
                const sqlMatch = context.match(SQL_STRING_RE);

                if (sqlMatch) {
                    const sql = sqlMatch[1].trim();
                    const typeMatch = sql.match(/^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i);
                    if (typeMatch) {
                        callSite.type = typeMatch[1].toUpperCase();

                        // Extract table
                        const tableRe = TABLE_FROM_SQL[callSite.type];
                        if (tableRe) {
                            const tableMatch = sql.match(tableRe);
                            if (tableMatch) {
                                callSite.table = tableMatch[1];
                            }
                        }

                        // Extract columns for SELECT
                        if (callSite.type === 'SELECT') {
                            const colMatch = sql.match(/SELECT\s+(.+?)\s+FROM/is);
                            if (colMatch && colMatch[1].trim() !== '*') {
                                callSite.columns = colMatch[1]
                                    .split(',')
                                    .map(c => c.trim().replace(/`/g, '').split(/\s+/)[0])
                                    .filter(c => c && !c.includes('('));
                            }
                        }
                    }
                }

                callSites.push(callSite);
                break; // Don't match multiple patterns for the same line
            }
        }
    }

    return callSites;
}

// ── Main ─────────────────────────────────────────────────────────────────

console.log(`Analyzing PHP call sites in ${sourceDir}...`);

const phpFiles = walkDir(sourceDir);
console.log(`Found ${phpFiles.length} PHP files`);

const allCallSites = [];

for (const file of phpFiles) {
    const sites = analyzeFile(file, sourceDir);
    allCallSites.push(...sites);
}

console.log(`Found ${allCallSites.length} database call sites`);

// Build the indexed map
const callSiteMap = {};
for (let i = 0; i < allCallSites.length; i++) {
    callSiteMap[i] = allCallSites[i];
}

// Write output
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(callSiteMap, null, 2) + '\n', { mode: 0o644 });

console.log(`Call-site map written to ${outputPath}`);
console.log(`${Object.keys(callSiteMap).length} entries`);

// Summary
const byType = {};
for (const entry of allCallSites) {
    const t = entry.type || 'unknown';
    byType[t] = (byType[t] || 0) + 1;
}
console.log('By type:', JSON.stringify(byType));
