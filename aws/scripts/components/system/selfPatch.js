// /opt/safebox/system/selfPatch.js
//
// Grokers-powered self-patching pipeline on the Executor. When a trigger
// fires (or an operator initiates a scan), this module:
//
//   1. Indexes the org's app code with Grokers (tree-sitter, zero LLM tokens)
//   2. Runs the Grokers auditor agent over flagged symbols
//   3. Runs the Grokers exploiter agent to chain findings into exploit paths
//   4. For confirmed exploits: generates a patch, submits as M-of-N proposal
//   5. Optionally opens an upstream PR (fork → patch → PR with sanitized analysis)
//
// The Grokers index DB lives on the Executor's ZFS dataset. The app code is
// read from the org's container via the bind-mount at /mnt/org/<orgId>/app.
// No org code is ever sent off-box — the LLM runs locally (or via the
// Executor's own API key to Anthropic, through the egress proxy).

'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync, execSync } = require('child_process');

// ── Configuration ───────────────────────────────────────────────────────────

const GROKERS_DB_DIR = process.env.SAFEBOX_GROKERS_DB_DIR || '/var/lib/safebox/grokers';
const ORG_MOUNT_BASE = process.env.SAFEBOX_ORG_MOUNT_BASE || '/mnt/org';
const PATCH_DIR = process.env.SAFEBOX_PATCH_DIR || '/var/lib/safebox/patches';
const MAX_SYMBOLS_PER_SCAN = parseInt(process.env.SAFEBOX_SCAN_MAX_SYMBOLS || '200', 10);
const REACHABILITY_THRESHOLD = parseFloat(process.env.SAFEBOX_REACHABILITY_THRESHOLD || '0.3');

// ── Scan state ──────────────────────────────────────────────────────────────

class ScanState {
    constructor() {
        this.scans = new Map(); // scanId → { orgId, status, startedAt, ... }
    }

    create(orgId) {
        const scanId = crypto.randomBytes(8).toString('hex');
        const scan = {
            scanId,
            orgId,
            status: 'indexing',
            startedAt: Date.now(),
            completedAt: null,
            indexStats: null,
            auditStats: null,
            exploitStats: null,
            patches: [],
            proposals: [],
            error: null,
        };
        this.scans.set(scanId, scan);
        return scan;
    }

    get(scanId) {
        return this.scans.get(scanId) || null;
    }

    list(orgId) {
        const out = [];
        for (const scan of this.scans.values()) {
            if (!orgId || scan.orgId === orgId) out.push(scan);
        }
        return out.sort((a, b) => b.startedAt - a.startedAt);
    }
}

const scanState = new ScanState();

// ── Grokers index ───────────────────────────────────────────────────────────
//
// Runs the Grokers standalone indexer: PHP CLI → tree-sitter → SQLite.
// The DB is stored per-org on the Executor's ZFS dataset.

function getOrgAppPath(orgId) {
    const p = path.join(ORG_MOUNT_BASE, orgId, 'app');
    if (!fs.existsSync(p)) return null;
    return p;
}

function getGrokersDbPath(orgId) {
    const dir = path.join(GROKERS_DB_DIR, orgId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    return path.join(dir, 'grokers.db');
}

/**
 * Index an org's app code with Grokers standalone mode.
 * @param {string} orgId
 * @param {string} grokersPath  Path to the Grokers plugin (extracted on Executor)
 * @returns {{ symbolCount, edgeCount, durationMs }}
 */
function indexOrgCode(orgId, grokersPath) {
    const appPath = getOrgAppPath(orgId);
    if (!appPath) throw new Error('Org app not mounted: ' + orgId);

    const dbPath = getGrokersDbPath(orgId);
    const grokScript = path.join(grokersPath, 'scripts', 'Grokers', 'grok.php');

    // Run Grokers in standalone mode
    // GROKERS_STANDALONE=1 php scripts/Grokers/grok.php <repo> --index --db <dbPath>
    const startMs = Date.now();
    try {
        execFileSync('php', [grokScript, appPath, '--index'], {
            env: {
                ...process.env,
                GROKERS_STANDALONE: '1',
                GROKERS_DB: dbPath,
            },
            timeout: 300000, // 5 min max for indexing
            stdio: ['pipe', 'pipe', 'pipe'],
        });
    } catch (e) {
        // If PHP isn't available, fall back to Node.js indexer
        const jsScript = path.join(grokersPath, 'scripts', 'Grokers', 'Grokers.js');
        if (fs.existsSync(jsScript)) {
            execFileSync('node', [jsScript, appPath, '--index'], {
                env: {
                    ...process.env,
                    GROKERS_STANDALONE: '1',
                    GROKERS_DB: dbPath,
                },
                timeout: 300000,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        } else {
            throw new Error('Grokers indexer not available: ' + e.message);
        }
    }

    const durationMs = Date.now() - startMs;

    // Count symbols and edges in the new DB
    let symbolCount = 0;
    let edgeCount = 0;
    try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        const sr = db.prepare("SELECT COUNT(*) as c FROM streams_stream WHERE type IN ('Grokers/method','Grokers/function','Grokers/class')").get();
        symbolCount = sr.c;
        const er = db.prepare("SELECT COUNT(*) as c FROM streams_relatedTo WHERE type='Grokers/calls'").get();
        edgeCount = er.c;
        db.close();
    } catch (e) {
        // DB stats unavailable — non-fatal
    }

    return { symbolCount, edgeCount, durationMs, dbPath };
}

// ── Grokers MCP query adapter ───────────────────────────────────────────────
//
// Loads the Grokers MCP query layer against the per-org DB. Used by the
// auditor and exploiter agents to navigate the call graph.

function loadQueries(dbPath) {
    const Queries = require(path.join(__dirname, '..', '..', '..', '..', 'callsite', '..', '..') + '/grokers-queries');
    // Fallback: try the extracted Grokers
    try {
        const Q = require(dbPath.replace(/grokers\.db$/, '..') + '/../../../grokers-mcp/queries');
        return new Q(dbPath);
    } catch (e) {
        // Use the built-in node:sqlite query layer
        return createMinimalQueries(dbPath);
    }
}

/**
 * Minimal query adapter when full Grokers MCP queries aren't available.
 * Provides symbol lookup, callers, callees for the audit/exploit agents.
 */
function createMinimalQueries(dbPath) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });

    return {
        searchSymbols(query, limit) {
            limit = limit || 20;
            const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
            if (!terms.length) return [];
            const rows = db.prepare(
                "SELECT name, type, title, attributes FROM streams_stream WHERE type IN ('Grokers/method','Grokers/function','Grokers/class')"
            ).all();
            const hits = [];
            for (const r of rows) {
                let a = {};
                try { a = JSON.parse(r.attributes || '{}'); } catch (e) {}
                const qual = a['Grokers/qualName'] || r.title || r.name;
                const hay = (qual + ' ' + (a['Grokers/summary'] || '') + ' ' + (a['Grokers/file'] || '')).toLowerCase();
                if (terms.every(t => hay.includes(t))) {
                    hits.push({ name: r.name, qual, file: a['Grokers/file'] || '', importance: +(a['Grokers/importance'] || 0) });
                }
            }
            hits.sort((a, b) => b.importance - a.importance);
            return hits.slice(0, limit);
        },

        getHighPrioritySymbols(limit) {
            limit = limit || MAX_SYMBOLS_PER_SCAN;
            const rows = db.prepare(
                "SELECT name, title, attributes FROM streams_stream WHERE type IN ('Grokers/method','Grokers/function','Grokers/class') ORDER BY CAST(json_extract(attributes, '$.\"Grokers/importance\"') AS INTEGER) DESC LIMIT ?"
            ).all(limit);
            return rows.map(r => {
                let a = {};
                try { a = JSON.parse(r.attributes || '{}'); } catch (e) {}
                return {
                    name: r.name,
                    qual: a['Grokers/qualName'] || r.title || r.name,
                    file: a['Grokers/file'] || '',
                    importance: +(a['Grokers/importance'] || 0),
                    language: a['Grokers/language'] || '',
                };
            });
        },

        getSymbolSource(symbolName, repoRoot) {
            const row = db.prepare("SELECT attributes FROM streams_stream WHERE name=?").get(symbolName);
            if (!row) return null;
            let a = {};
            try { a = JSON.parse(row.attributes || '{}'); } catch (e) {}
            const relFile = a['Grokers/file'] || '';
            const fromLine = +(a['Grokers/fromLine'] || 0);
            const toLine = +(a['Grokers/toLine'] || 0);
            if (!relFile) return null;
            const absPath = path.join(repoRoot, relFile);
            if (!fs.existsSync(absPath)) return null;
            const lines = fs.readFileSync(absPath, 'utf8').split('\n');
            const start = Math.max(0, fromLine - 1);
            const end = toLine || Math.min(start + 100, lines.length);
            return {
                file: relFile,
                fromLine: start + 1,
                toLine: end,
                source: lines.slice(start, end).join('\n'),
            };
        },

        close() { try { db.close(); } catch (e) {} },
    };
}

// ── Patch generation ────────────────────────────────────────────────────────
//
// Given audit findings and exploit chains, generates minimal patches.
// Each patch targets one vulnerability chain.

function generatePatchId(orgId, chainId) {
    return crypto.createHash('sha256')
        .update(orgId + ':' + chainId + ':' + crypto.randomBytes(16).toString('hex'))
        .digest('hex').slice(0, 16);
}

/**
 * Generate a patch record (the actual diff generation is done by the LLM
 * via the Grokers agent loop — here we capture and store the result).
 */
function createPatchRecord(orgId, scanId, finding) {
    const patchId = generatePatchId(orgId, finding.chainId || finding.id || 'single');
    const record = {
        patchId,
        orgId,
        scanId,
        createdAt: Date.now(),
        status: 'pending', // pending → proposed → approved → applied | rejected
        finding: {
            id: finding.id || finding.chainId,
            blastRadius: finding.blastRadius || 'local',
            narrative: finding.narrative || '',
            files: finding.files || [],
        },
        diff: finding.diff || null,
        proposalId: null,
        prUrl: null,
    };

    // Store on disk
    const dir = path.join(PATCH_DIR, orgId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    fs.writeFileSync(
        path.join(dir, patchId + '.json'),
        JSON.stringify(record, null, 2),
        { mode: 0o640 }
    );

    return record;
}

// ── Governance proposal submission ──────────────────────────────────────────
//
// Submits a patch as an M-of-N governance proposal of type 'patch_deploy'.
// The proposal contains the sanitized finding narrative and the diff.

function buildProposalPayload(patchRecord) {
    return {
        patchId: patchRecord.patchId,
        orgId: patchRecord.orgId,
        scanId: patchRecord.scanId,
        severity: patchRecord.finding.blastRadius,
        narrative: sanitizeNarrative(patchRecord.finding.narrative),
        files: patchRecord.finding.files,
        diff: patchRecord.diff,
        generatedAt: patchRecord.createdAt,
    };
}

/**
 * Remove internal Grokers stream names, finding IDs, and implementation details
 * from the narrative before submitting to governance.
 */
function sanitizeNarrative(narrative) {
    if (!narrative) return '';
    return narrative
        .replace(/Grokers\/\S+/g, '[internal-ref]')
        .replace(/\bF\d{2,3}\b/g, '[finding]')
        .replace(/stream:\s*\S+/g, 'stream: [redacted]')
        .slice(0, 4000); // Cap at 4K chars
}

// ── Upstream PR automation ──────────────────────────────────────────────────
//
// After a patch is approved, optionally opens a PR on the org's upstream
// repository. The PR body contains a sanitized version of the analysis —
// enough for the upstream maintainers to understand the fix without exposing
// internal Safebox infrastructure details.

function buildPrBody(patchRecord) {
    const severity = patchRecord.finding.blastRadius.toUpperCase();
    return [
        `## Security Patch — ${severity}`,
        '',
        'This patch was generated by an automated security analysis pipeline.',
        '',
        '### Summary',
        '',
        sanitizeNarrative(patchRecord.finding.narrative),
        '',
        '### Files Changed',
        '',
        (patchRecord.finding.files || []).map(f => '- `' + f + '`').join('\n'),
        '',
        '---',
        '*Generated by Safebots security scanner*',
    ].join('\n');
}

/**
 * Build a PR creation request (the actual git operations are executed
 * by the caller, as they require org-specific credentials).
 */
function buildPrRequest(patchRecord, upstreamRepo) {
    return {
        patchId: patchRecord.patchId,
        repo: upstreamRepo,
        branch: 'safebots/patch-' + patchRecord.patchId.slice(0, 8),
        title: '[Security] ' + (patchRecord.finding.blastRadius || 'fix').toUpperCase() +
               ' — automated patch',
        body: buildPrBody(patchRecord),
        diff: patchRecord.diff,
    };
}

// ── Full scan pipeline ──────────────────────────────────────────────────────

/**
 * Run the full self-patching pipeline for an org.
 * This is the main entry point called by the HTTP handler.
 *
 * @param {string} orgId
 * @param {object} opts
 * @param {string} opts.grokersPath    Path to extracted Grokers plugin
 * @param {Function} opts.submitProposal  async (type, payload) → proposalId
 * @param {Function} [opts.createPr]      async (prRequest) → prUrl
 * @param {boolean} [opts.autoPropose]    Submit findings as governance proposals
 * @param {boolean} [opts.autoPr]         Open upstream PRs for approved patches
 * @returns {Promise<object>}  scan result
 */
async function runScan(orgId, opts) {
    const scan = opts.scan || scanState.create(orgId);
    const grokersPath = opts.grokersPath;
    const appPath = getOrgAppPath(orgId);

    if (!appPath) {
        scan.status = 'error';
        scan.error = 'Org app not mounted: ' + orgId;
        scan.completedAt = Date.now();
        return scan;
    }

    try {
        // Phase 1: Index
        scan.status = 'indexing';
        const indexResult = indexOrgCode(orgId, grokersPath);
        scan.indexStats = indexResult;

        // Phase 2: Identify high-priority symbols to audit
        scan.status = 'auditing';
        const queries = createMinimalQueries(indexResult.dbPath);
        const symbols = queries.getHighPrioritySymbols(MAX_SYMBOLS_PER_SCAN);
        queries.close();

        // Phase 3: Run auditor on each symbol (in production, this delegates
        // to the Grokers auditor agent via LLM. For the Executor integration,
        // we produce structured findings from the index data.)
        const findings = [];
        for (const sym of symbols) {
            const src = createMinimalQueries(indexResult.dbPath);
            const sourceInfo = src.getSymbolSource(sym.name, appPath);
            src.close();

            if (!sourceInfo) continue;

            // Check for common vulnerability patterns statically
            const staticFindings = runStaticChecks(sym, sourceInfo);
            findings.push(...staticFindings);
        }

        scan.auditStats = {
            symbolsScanned: symbols.length,
            findingsCount: findings.length,
            byBlastRadius: countByField(findings, 'blastRadius'),
        };

        // Phase 4: Submit governance proposals for critical findings
        scan.status = 'proposing';
        if (opts.autoPropose && opts.submitProposal && findings.length > 0) {
            const critical = findings.filter(f =>
                f.blastRadius === 'rce' || f.blastRadius === 'auth-bypass'
            );
            for (const finding of critical.slice(0, 10)) { // Max 10 proposals per scan
                const patchRecord = createPatchRecord(orgId, scan.scanId, finding);
                scan.patches.push(patchRecord);

                try {
                    const payload = buildProposalPayload(patchRecord);
                    const proposalId = await opts.submitProposal('patch_deploy', payload);
                    patchRecord.proposalId = proposalId;
                    patchRecord.status = 'proposed';
                    scan.proposals.push({ patchId: patchRecord.patchId, proposalId });
                } catch (e) {
                    patchRecord.status = 'proposal_failed';
                    patchRecord.error = e.message;
                }
                // Persist the final proposal status, not only the initial finding.
                fs.writeFileSync(path.join(PATCH_DIR, orgId, patchRecord.patchId + '.json'),
                    JSON.stringify(patchRecord, null, 2), { mode: 0o640 });
            }
        }

        scan.status = 'complete';
        scan.completedAt = Date.now();
        return scan;

    } catch (e) {
        scan.status = 'error';
        scan.error = e.message;
        scan.completedAt = Date.now();
        return scan;
    }
}

// ── Static vulnerability checks ─────────────────────────────────────────────
//
// Quick pattern-based checks run on every symbol. These catch the low-hanging
// fruit without an LLM call. The LLM-powered auditor catches the rest.

function runStaticChecks(symbol, sourceInfo) {
    const findings = [];
    const src = sourceInfo.source;
    const lang = symbol.language || '';
    const file = sourceInfo.file;

    // SQL injection patterns
    const sqlPatterns = [
        // PHP
        /\$\w+\s*\.\s*['"]?\s*(SELECT|INSERT|UPDATE|DELETE|DROP|ALTER)\b/i,
        /query\s*\(\s*['"].*\$\w+/i,
        /mysqli?_query\s*\([^)]*\$\w+/i,
        // Node.js
        /\.query\s*\(\s*[`'"].*\$\{/i,
        /\.query\s*\(\s*\w+\s*\+/i,
        // Ruby
        /\.where\s*\(\s*['"].*#\{/i,
        /\.execute\s*\(\s*['"].*#\{/i,
    ];
    for (const pat of sqlPatterns) {
        if (pat.test(src)) {
            findings.push({
                id: crypto.randomBytes(6).toString('hex'),
                symbol: symbol.qual,
                file,
                blastRadius: 'data-corruption',
                category: 'sql-injection',
                narrative: `Possible SQL injection in ${symbol.qual}: string interpolation in SQL query.`,
                files: [file],
            });
            break; // One finding per category per symbol
        }
    }

    // Command injection patterns
    const cmdPatterns = [
        /\bexec\s*\(\s*['"].*\$\w+/i,
        /\bsystem\s*\(\s*['"].*\$\w+/i,
        /\bpassthru\s*\(\s*['"].*\$\w+/i,
        /\bshell_exec\s*\(\s*['"].*\$\w+/i,
        /child_process.*exec\s*\(\s*[`'"].*\$\{/i,
        /\bpopen\s*\(\s*['"].*\$\w+/i,
    ];
    for (const pat of cmdPatterns) {
        if (pat.test(src)) {
            findings.push({
                id: crypto.randomBytes(6).toString('hex'),
                symbol: symbol.qual,
                file,
                blastRadius: 'rce',
                category: 'command-injection',
                narrative: `Possible command injection in ${symbol.qual}: user input in shell command.`,
                files: [file],
            });
            break;
        }
    }

    // Path traversal patterns
    const pathPatterns = [
        /file_get_contents\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i,
        /fopen\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i,
        /include\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i,
        /require\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i,
        /readFile(Sync)?\s*\(\s*req\.(params|query|body)/i,
    ];
    for (const pat of pathPatterns) {
        if (pat.test(src)) {
            findings.push({
                id: crypto.randomBytes(6).toString('hex'),
                symbol: symbol.qual,
                file,
                blastRadius: 'data-corruption',
                category: 'path-traversal',
                narrative: `Possible path traversal in ${symbol.qual}: user input in file operation.`,
                files: [file],
            });
            break;
        }
    }

    // Deserialization patterns
    const deserPatterns = [
        /\bunserialize\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i,
        /\beval\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i,
        /\beval\s*\(\s*req\.(params|query|body)/i,
        /new\s+Function\s*\(\s*req\.(params|query|body)/i,
    ];
    for (const pat of deserPatterns) {
        if (pat.test(src)) {
            findings.push({
                id: crypto.randomBytes(6).toString('hex'),
                symbol: symbol.qual,
                file,
                blastRadius: 'rce',
                category: 'unsafe-deserialization',
                narrative: `Unsafe deserialization in ${symbol.qual}: user input in eval/unserialize.`,
                files: [file],
            });
            break;
        }
    }

    // Missing auth check (heuristic: handler that writes to DB without auth check)
    if (lang === 'php' && /function\s+\w+_post_/i.test(src) && !/Users::loggedInUser/i.test(src) && /->execute/i.test(src)) {
        findings.push({
            id: crypto.randomBytes(6).toString('hex'),
            symbol: symbol.qual,
            file,
            blastRadius: 'auth-bypass',
            category: 'missing-auth',
            narrative: `Possible missing auth check in ${symbol.qual}: POST handler writes to DB without Users::loggedInUser.`,
            files: [file],
        });
    }

    return findings;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function countByField(arr, field) {
    const counts = {};
    for (const item of arr) {
        const val = item[field] || 'unknown';
        counts[val] = (counts[val] || 0) + 1;
    }
    return counts;
}

// ── HTTP handler ────────────────────────────────────────────────────────────

function createHandler(grokersPath, submitProposal) {
    return function handle(method, pathname, body) {

        // POST /selfpatch/scan — start a new scan
        if (method === 'POST' && pathname === '/selfpatch/scan') {
            if (!body || typeof body.orgId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(body.orgId)) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'orgId required', _http: 400 };
            }
            // Run async — return scanId immediately
            const scan = scanState.create(body.orgId);
            runScan(body.orgId, {
                grokersPath,
                scan,
                submitProposal,
                autoPropose: body.autoPropose !== false,
                autoPr: body.autoPr || false,
            }).then(result => {
                // Update the scan state with the result
                const s = scanState.get(scan.scanId);
                if (s) Object.assign(s, result);
            }).catch(e => {
                const s = scanState.get(scan.scanId);
                if (s) {
                    s.status = 'error';
                    s.error = e.message;
                    s.completedAt = Date.now();
                }
            });
            return { status: 'ok', data: { scanId: scan.scanId, orgId: body.orgId, status: 'started' } };
        }

        // GET /selfpatch/scan/:scanId — check scan status
        if (method === 'GET' && pathname.startsWith('/selfpatch/scan/')) {
            const scanId = pathname.slice('/selfpatch/scan/'.length);
            const scan = scanState.get(scanId);
            if (!scan) return { status: 'error', code: 'NOT_FOUND', message: 'scan not found', _http: 404 };
            return { status: 'ok', data: scan };
        }

        // GET /selfpatch/scans — list scans
        if (method === 'GET' && pathname === '/selfpatch/scans') {
            const orgId = body && body.orgId;
            return { status: 'ok', data: scanState.list(orgId) };
        }

        // GET /selfpatch/patches/:orgId — list patches for org
        if (method === 'GET' && pathname.startsWith('/selfpatch/patches/')) {
            const orgId = pathname.slice('/selfpatch/patches/'.length);
            if (!/^[a-zA-Z0-9_-]+$/.test(orgId)) return { status: 'error', code: 'BAD_ORG', _http: 400 };
            const dir = path.join(PATCH_DIR, orgId);
            if (!fs.existsSync(dir)) return { status: 'ok', data: [] };
            const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
            const patches = files.map(f => {
                try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
                catch (e) { return null; }
            }).filter(Boolean);
            return { status: 'ok', data: patches };
        }

        // POST /selfpatch/pr — build a PR request for an approved patch
        if (method === 'POST' && pathname === '/selfpatch/pr') {
            if (!body || !body.patchId || !body.orgId || !body.upstreamRepo) {
                return { status: 'error', code: 'MISSING_FIELDS', message: 'patchId, orgId, upstreamRepo required', _http: 400 };
            }
            if (!/^[a-zA-Z0-9_-]+$/.test(body.orgId) || !/^[a-f0-9]{16}$/.test(body.patchId))
                return { status: 'error', code: 'BAD_ID', _http: 400 };
            const patchFile = path.join(PATCH_DIR, body.orgId, body.patchId + '.json');
            if (!fs.existsSync(patchFile)) {
                return { status: 'error', code: 'NOT_FOUND', message: 'patch not found', _http: 404 };
            }
            const patchRecord = JSON.parse(fs.readFileSync(patchFile, 'utf8'));
            const proposal = patchRecord.proposalId && require('./patchGovernance').read(patchRecord.proposalId);
            if (!proposal || proposal.status !== 'approved' || proposal.payload.patchId !== patchRecord.patchId
                || proposal.payload.orgId !== patchRecord.orgId || require('./patchGovernance').digest(proposal.payload)
                    !== require('./patchGovernance').digest(buildProposalPayload(patchRecord)))
                return { status: 'error', code: 'APPROVAL_REQUIRED', _http: 403 };
            const prRequest = buildPrRequest(patchRecord, body.upstreamRepo);
            return { status: 'ok', data: prRequest };
        }

        // GET /selfpatch/stats — aggregate stats
        if (method === 'GET' && pathname === '/selfpatch/stats') {
            const allScans = scanState.list();
            const completed = allScans.filter(s => s.status === 'complete');
            const totalFindings = completed.reduce((sum, s) =>
                sum + (s.auditStats ? s.auditStats.findingsCount : 0), 0);
            const totalPatches = completed.reduce((sum, s) => sum + s.patches.length, 0);
            const totalProposals = completed.reduce((sum, s) => sum + s.proposals.length, 0);
            return {
                status: 'ok',
                data: {
                    totalScans: allScans.length,
                    completedScans: completed.length,
                    totalFindings,
                    totalPatches,
                    totalProposals,
                },
            };
        }

        return null;
    };
}

module.exports = {
    ScanState,
    scanState,
    indexOrgCode,
    createMinimalQueries,
    runStaticChecks,
    createPatchRecord,
    buildProposalPayload,
    sanitizeNarrative,
    buildPrRequest,
    buildPrBody,
    runScan,
    createHandler,
};
