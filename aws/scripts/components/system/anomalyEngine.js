// /opt/safebox/system/anomalyEngine.js
//
// Behavioral anomaly detection engine. Five detection algorithms:
//   1. Lindy heuristic (cold-data access)
//   2. Coverage detection (fraction of table read per session)
//   3. Sequential scan detection (monotonic offsets/IDs)
//   4. Access breadth-vs-depth ratio
//   5. Relation-unlinked access (Streams-aware, optional)
//
// Each algorithm has:
//   - A baseline learned during a training period
//   - A threshold multiplier k drawn uniformly from [k_min, k_max] at startup
//   - k lives only in memory, never on disk, never logged
//
// The engine is attached to the QueryProxyEngine and called on every query.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── Randomized threshold ─────────────────────────────────────────────────

function randomInRange(min, max) {
    // Cryptographically random float in [min, max]
    const bytes = crypto.randomBytes(4);
    const fraction = bytes.readUInt32BE(0) / 0xFFFFFFFF;
    return min + fraction * (max - min);
}

// ── Per-table state ──────────────────────────────────────────────────────

class TableState {
    constructor(tableName) {
        this.name = tableName;
        this.rowRangeAccess = new Map(); // bucket → lastAccessTs
        this.sessionCoverage = new Map(); // sessionId → Set of row IDs/ranges seen
        this.sessionSequence = new Map(); // sessionId → [last offset/ID values]
        this.sessionColumnCounts = new Map(); // sessionId → { totalColumns, totalRows }
        this.queryCount = 0;
        this.baselineQueryRate = null; // learned during training
    }
}

// ── Anomaly engine ───────────────────────────────────────────────────────

class AnomalyEngine {
    constructor(options) {
        const opts = options || {};

        // Threshold ranges (the actual k is drawn at startup and held in memory)
        this.kMin = opts.kMin || 2;
        this.kMax = opts.kMax || 8;

        // Randomized thresholds — drawn once, held in memory, never persisted
        this.thresholds = {
            lindyColdDays: randomInRange(30, 120),   // days since last access to flag as "cold"
            coveragePercent: randomInRange(1, 5),     // % of table read per session before flagging
            sequentialRunLength: randomInRange(5, 20), // consecutive sequential IDs/offsets before flagging
            breadthDepthRatio: randomInRange(5, 50),  // rows-per-column ratio before flagging
            unlinkTolerance: randomInRange(2, 10),    // unlinked reads before flagging
            rowVelocityK: randomInRange(this.kMin, this.kMax),
        };

        // Per-table state
        this.tables = new Map();

        // Training mode: during training, we learn baselines, don't trigger
        this.training = opts.training === true; // explicit offline training only
        this.trainingStart = Date.now();
        this.trainingDurationMs = (opts.trainingDays || 5) * 86400000;

        // Baselines (learned during training)
        this.baselines = {
            queryRates: new Map(),         // table → queries/min
            columnPatterns: new Map(),     // "table:callSiteIndex" → Set of columns
            rowRangeHeatMap: new Map(),    // "table:bucket" → accessCount
        };

        // Relation graph (optional, for Streams-aware detection)
        this.relationGraph = opts.relationGraph || null;

        // Trigger callback
        this.onTrigger = opts.onTrigger || null;
        // Only trusted startup code may inject detectors. Never load code from
        // request bodies, app-controlled paths or dynamic tenant configuration.
        const defaults = ['checkLindy', 'checkCoverage', 'checkSequential', 'checkBreadthDepth', 'checkRelationUnlinked'];
        this.detectors = Object.freeze(opts.detectors ? [...opts.detectors] : defaults.map(name => {
            const resultOnly = name === 'checkCoverage' || name === 'checkBreadthDepth';
            return (state, query) => {
                if (query.phase === 'request' && resultOnly || query.phase === 'result' && !resultOnly) return null;
                return this[name](state, query);
            };
        }));
        if (!this.detectors.length || this.detectors.some(d => typeof d !== 'function')) throw new Error('invalid anomaly detectors');
        this.maxTables = opts.maxTables || 4096;
        this.maxSessions = opts.maxSessions || 1024;
        this.maxBuckets = opts.maxBuckets || 8192;
        this.telemetry = { queries: 0, rowObservations: 0, coverageObservations: 0, relationProvider: !!this.relationGraph };
        this.stateFile = opts.stateFile || null;
        this.lastCheckpoint = 0;
        if (this.stateFile) this.restore();
    }

    getTable(tableName, orgId = '') {
        const key = JSON.stringify([orgId, tableName]);
        let state = this.tables.get(key);
        if (!state) {
            state = new TableState(tableName);
            if (this.tables.size >= this.maxTables) throw new Error("anomaly table capacity exceeded");
            this.tables.set(key, state);
        }
        return state;
    }

    /**
     * Check a query for anomalies. Called by QueryProxyEngine.evaluate().
     * Returns { ok: true } or { ok: false, trigger: string, detail: object }
     */
    check(query) {
        const { table, type, columns, callSiteIndex, orgId, sessionId, sql } = query;
        if (!table) return { ok: true };

        if (typeof orgId !== 'string' || !orgId || typeof sessionId !== 'string' || !sessionId || typeof sql !== 'string')
            return { ok: false, trigger: 'INVALID_TELEMETRY' };
        query = { ...query, sessionId: JSON.stringify([orgId, sessionId]) };
        let state;
        try { state = this.getTable(table, orgId); }
        catch (_) { return { ok: false, trigger: 'DETECTOR_CAPACITY' }; }
        const session = query.sessionId;
        if (!this.sessionLastSeen) this.sessionLastSeen = new Map();
        const now = Date.now();
        if (this.sessionLastSeen.size >= this.maxSessions && !this.sessionLastSeen.has(session)) {
            for (const [id, timestamp] of this.sessionLastSeen) {
                if (now - timestamp < 3600000) continue;
                for (const tableState of this.tables.values()) {
                    tableState.sessionCoverage.delete(id);
                    tableState.sessionSequence.delete(id);
                    tableState.sessionColumnCounts.delete(id);
                }
                this._sessionStreams.delete(id);
                this._sessionCounters.delete(`lindy:${id}`);
                this._sessionCounters.delete(`unlinked:${id}`);
                this.sessionLastSeen.delete(id);
            }
            if (this.sessionLastSeen.size >= this.maxSessions) return { ok: false, trigger: 'DETECTOR_CAPACITY' };
        }
        this.sessionLastSeen.set(session, now);
        for (const map of [state.sessionCoverage, state.sessionSequence, state.sessionColumnCounts]) {
            if (map.size >= this.maxSessions && !map.has(query.sessionId))
                return { ok: false, trigger: 'DETECTOR_CAPACITY' };
        }
        if (query.phase !== 'result') { state.queryCount++; this.telemetry.queries++; }
        if (Number.isSafeInteger(query.rowsReturned)) this.telemetry.rowObservations++;
        if (Array.isArray(query.rowIds) && Number.isSafeInteger(query.tableRows)) this.telemetry.coverageObservations++;

        // During training: learn baselines, don't trigger
        if (this.training) {
            if (Date.now() - this.trainingStart > this.trainingDurationMs) {
                this.training = false;
                this.finalizeBaselines();
            } else {
                if (query.phase !== 'result') { this.learnBaseline(query, state); this.updateState(state, query); }
                if (this.stateFile && Date.now() - this.lastCheckpoint > 60000) this.checkpoint();
                return { ok: true };
            }
        }

        // Run all five detection algorithms
        const triggers = [];

        for (const detector of this.detectors) {
            try {
                const finding = detector(state, Object.freeze({ ...query }));
                if (finding != null) {
                    if (typeof finding.type !== 'string' || typeof finding.severity !== 'string') throw new Error('invalid detector output');
                    triggers.push(finding);
                }
            } catch (_) { triggers.push({ type: 'DETECTOR_FAILURE', severity: 'high' }); }
        }

        if (triggers.length > 0) {
            const result = {
                ok: false,
                trigger: triggers.map(t => t.type).join('+'),
                detail: triggers,
                orgId,
                sessionId,
                table,
            };
            if (this.onTrigger) {
                this.onTrigger(result);
            }
            return result;
        }

        // Update state for future checks
        if (query.phase !== 'result') this.updateState(state, query);
        if (this.stateFile && Date.now() - this.lastCheckpoint > 60000) {
            try { this.checkpoint(); } catch (_) { return { ok: false, trigger: 'BASELINE_WRITE_FAILED' }; }
        }

        return { ok: true };
    }

    // ── 1. Lindy heuristic (cold-data access) ───────────────────────────

    checkLindy(state, query) {
        if (query.type !== 'SELECT') return null;

        // Extract row range from SQL (simplified: look for WHERE id = N or WHERE id IN (...))
        const idMatch = query.sql.match(/WHERE\s+.*?(?:id|ID)\s*=\s*(\d+)/i);
        if (!idMatch) return null;

        const rowId = parseInt(idMatch[1], 10);
        const bucket = Math.floor(rowId / 1000); // bucket per 1000 IDs

        const lastAccess = state.rowRangeAccess.get(bucket);
        const now = Date.now();

        if (lastAccess) {
            const daysSinceAccess = (now - lastAccess) / 86400000;
            if (daysSinceAccess > this.thresholds.lindyColdDays) {
                // Cold data accessed — count how many cold reads this session has
                const sessionKey = `lindy:${query.sessionId}`;
                const coldCount = (this._sessionCounters.get(sessionKey) || 0) + 1;
                this._sessionCounters.set(sessionKey, coldCount);

                if (coldCount > 3) { // a few cold reads are normal; a sweep is not
                    return {
                        type: 'LINDY_COLD_DATA',
                        detail: `${coldCount} cold-range reads in session (bucket ${bucket}, ${Math.round(daysSinceAccess)} days cold)`,
                        severity: 'high',
                    };
                }
            }
        }

        if (state.rowRangeAccess.size < this.maxBuckets || state.rowRangeAccess.has(bucket)) state.rowRangeAccess.set(bucket, now);
        return null;
    }

    // ── 2. Coverage detection ────────────────────────────────────────────

    checkCoverage(state, query) {
        if (query.type !== 'SELECT') return null;

        // Actual row identities and cardinality must come from trusted DB
        // telemetry, not guesses from SQL or tenant-provided counters.
        if (!Array.isArray(query.rowIds) || !Number.isSafeInteger(query.tableRows) || query.tableRows <= 0) return null;
        if (query.rowIds.some(id => !(typeof id === 'string' && id.length > 0 && id.length <= 256) && !Number.isSafeInteger(id))) return { type: 'INVALID_ROW_ID', severity: 'high' };
        let coverage = state.sessionCoverage.get(query.sessionId);
        if (!coverage) { coverage = new Set(); state.sessionCoverage.set(query.sessionId, coverage); }
        for (const id of query.rowIds) {
            if (coverage.size >= this.maxBuckets && !coverage.has(id)) return { type: 'COVERAGE_CAPACITY', severity: 'high' };
            coverage.add(id);
        }
        const coveragePercent = coverage.size / query.tableRows * 100;

        if (coveragePercent > this.thresholds.coveragePercent) {
            return {
                type: 'COVERAGE_DETECTION',
                detail: `session ${query.sessionId} has read ~${coveragePercent.toFixed(1)}% of table "${state.name}"`,
                severity: 'high',
            };
        }

        return null;
    }

    // ── 3. Sequential scan detection ─────────────────────────────────────

    checkSequential(state, query) {
        if (query.type !== 'SELECT') return null;

        // Look for OFFSET or LIMIT patterns
        const offsetMatch = query.sql.match(/OFFSET\s+(\d+)/i) || query.sql.match(/LIMIT\s+(\d+)\s*,\s*\d+/i);
        if (!offsetMatch) return null;

        const offset = parseInt(offsetMatch[1], 10);

        let seq = state.sessionSequence.get(query.sessionId);
        if (!seq) {
            seq = [];
            state.sessionSequence.set(query.sessionId, seq);
        }

        seq.push(offset);
        if (seq.length > 32) seq.shift();

        // Check for monotonically increasing offsets
        if (seq.length >= this.thresholds.sequentialRunLength) {
            const recent = seq.slice(-Math.ceil(this.thresholds.sequentialRunLength));
            let isSequential = true;
            for (let i = 1; i < recent.length; i++) {
                if (recent[i] <= recent[i - 1]) {
                    isSequential = false;
                    break;
                }
            }

            if (isSequential) {
                return {
                    type: 'SEQUENTIAL_SCAN',
                    detail: `session ${query.sessionId}: ${recent.length} sequential offsets on "${state.name}" (${recent[0]}→${recent[recent.length - 1]})`,
                    severity: 'high',
                };
            }
        }

        return null;
    }

    // ── 4. Access breadth-vs-depth ratio ─────────────────────────────────

    checkBreadthDepth(state, query) {
        if (query.type !== 'SELECT' || !query.columns || !Number.isSafeInteger(query.rowsReturned) || query.rowsReturned < 0) return null;

        let counts = state.sessionColumnCounts.get(query.sessionId);
        if (!counts) {
            counts = { totalColumns: 0, totalRows: 0, queries: 0 };
            state.sessionColumnCounts.set(query.sessionId, counts);
        }

        counts.totalColumns += query.columns.length;
        counts.queries++;
        // Count actual observed rows; never estimate from query counts.
        counts.totalRows += query.rowsReturned;

        if (counts.queries >= 10) { // enough samples
            const avgColumnsPerQuery = counts.totalColumns / counts.queries;
            const avgRowsPerQuery = counts.totalRows / counts.queries;

            // High rows-per-column = "few columns, many rows" = exfiltration pattern
            if (avgColumnsPerQuery > 0 && avgColumnsPerQuery <= 3) {
                const ratio = avgRowsPerQuery / avgColumnsPerQuery;
                if (ratio > this.thresholds.breadthDepthRatio) {
                    return {
                        type: 'BREADTH_DEPTH',
                        detail: `session ${query.sessionId}: avg ${avgColumnsPerQuery.toFixed(1)} cols × ${avgRowsPerQuery.toFixed(0)} rows on "${state.name}"`,
                        severity: 'medium',
                    };
                }
            }
        }

        return null;
    }

    // ── 5. Relation-unlinked access (Streams-aware) ──────────────────────

    checkRelationUnlinked(state, query) {
        if (query.type !== 'SELECT') return null;
        if (!this.relationGraph) return null;

        // Extract publisherId and streamName from the query
        const pubMatch = query.sql.match(/publisherId\s*=\s*'([^']+)'/i);
        const nameMatch = query.sql.match(/(?:stream)?Name\s*=\s*'([^']+)'/i);
        if (!pubMatch || !nameMatch) return null;

        const streamKey = `${pubMatch[1]}/${nameMatch[1]}`;
        const sessionKey = `unlinked:${query.sessionId}`;

        // Check if this stream is reachable from any previously-accessed stream
        const accessedStreams = this._sessionStreams.get(query.sessionId) || new Set();
        let linked = accessedStreams.size === 0; // first access is always "linked"

        if (!linked) {
            for (const prev of accessedStreams) {
                if (this.relationGraph.areRelated(prev, streamKey)) {
                    linked = true;
                    break;
                }
            }
        }

        if (accessedStreams.size >= this.maxBuckets && !accessedStreams.has(streamKey)) return { type: 'RELATION_CAPACITY', severity: 'high' };
        accessedStreams.add(streamKey);
        this._sessionStreams.set(query.sessionId, accessedStreams);

        if (!linked) {
            const unlinkCount = (this._sessionCounters.get(sessionKey) || 0) + 1;
            this._sessionCounters.set(sessionKey, unlinkCount);

            if (unlinkCount > this.thresholds.unlinkTolerance) {
                return {
                    type: 'RELATION_UNLINKED',
                    detail: `session ${query.sessionId}: ${unlinkCount} unlinked stream reads`,
                    severity: 'medium',
                };
            }
        }

        return null;
    }

    // ── Baseline learning ────────────────────────────────────────────────

    learnBaseline(query, state) {
        // Learn query rate per table
        const rateKey = JSON.stringify([query.orgId, state.name]);
        if (!this.baselines.queryRates.has(rateKey) && this.baselines.queryRates.size >= this.maxTables) throw Error('baseline capacity exceeded');
        this.baselines.queryRates.set(rateKey, (this.baselines.queryRates.get(rateKey) || 0) + 1);

        // Learn column patterns per call-site
        if (query.columns && query.callSiteIndex !== null) {
            const colKey = JSON.stringify([query.orgId, state.name, query.callSiteIndex]);
            let cols = this.baselines.columnPatterns.get(colKey);
            if (!cols) {
                if (this.baselines.columnPatterns.size >= this.maxTables * 16) throw Error('baseline capacity exceeded');
                cols = new Set();
                this.baselines.columnPatterns.set(colKey, cols);
            }
            for (const c of query.columns) {
                if (!cols.has(c) && cols.size >= 256) throw Error('baseline column capacity exceeded');
                cols.add(c);
            }
        }

        // Learn row-range heat map
        const idMatch = query.sql && query.sql.match(/WHERE\s+.*?(?:id|ID)\s*=\s*(\d+)/i);
        if (idMatch) {
            const bucket = Math.floor(parseInt(idMatch[1], 10) / 1000);
            const heatKey = JSON.stringify([query.orgId, state.name, bucket]);
            if (!this.baselines.rowRangeHeatMap.has(heatKey) && this.baselines.rowRangeHeatMap.size >= this.maxTables * 16) throw Error('baseline capacity exceeded');
            this.baselines.rowRangeHeatMap.set(heatKey, (this.baselines.rowRangeHeatMap.get(heatKey) || 0) + 1);
        }
    }

    finalizeBaselines() {
        // Convert raw counts to per-minute rates
        const trainingMinutes = (Date.now() - this.trainingStart) / 60000;
        for (const [table, count] of this.baselines.queryRates) {
            this.baselines.queryRates.set(table, count / Math.max(trainingMinutes, 1));
        }
        console.log(`[anomaly] training complete: ${this.baselines.queryRates.size} tables baselined over ${Math.round(trainingMinutes)} minutes`);
    }

    updateState(state, query) {
        // Update row-range access timestamps for Lindy
        const idMatch = query.sql && query.sql.match(/WHERE\s+.*?(?:id|ID)\s*=\s*(\d+)/i);
        if (idMatch) {
            const bucket = Math.floor(parseInt(idMatch[1], 10) / 1000);
            if (state.rowRangeAccess.size < this.maxBuckets || state.rowRangeAccess.has(bucket)) state.rowRangeAccess.set(bucket, Date.now());
        }
    }

    // ── Internal counters ────────────────────────────────────────────────

    get _sessionCounters() {
        if (!this.__sessionCounters) this.__sessionCounters = new Map();
        return this.__sessionCounters;
    }

    get _sessionStreams() {
        if (!this.__sessionStreams) this.__sessionStreams = new Map();
        return this.__sessionStreams;
    }

    // Persist historical access and completed baseline statistics, never randomized thresholds.
    checkpoint() {
        const tmp = this.stateFile + '.' + crypto.randomBytes(8).toString('hex');
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
        try {
            fs.writeFileSync(tmp, JSON.stringify({ version: 2, tables: [...this.tables].map(([key, state]) => [key, [...state.rowRangeAccess]]), baselines: this.training ? null : { queryRates: [...this.baselines.queryRates], columnPatterns: [...this.baselines.columnPatterns].map(([k,v]) => [k,[...v]]), rowRangeHeatMap: [...this.baselines.rowRangeHeatMap] } }), { mode: 0o600, flag: 'wx' });
            fs.renameSync(tmp, this.stateFile);
            this.lastCheckpoint = Date.now();
        } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
    }
    restore() {
        let raw;
        try { raw = fs.readFileSync(this.stateFile, 'utf8'); }
        catch (e) { if (e.code === 'ENOENT') return; throw e; }
        const data = JSON.parse(raw);
        if (![1,2].includes(data.version) || !Array.isArray(data.tables) || data.tables.length > this.maxTables) throw new Error('invalid anomaly checkpoint');
        for (const [key, buckets] of data.tables) {
            const [org, table] = JSON.parse(key);
            if (typeof org !== 'string' || typeof table !== 'string' || !Array.isArray(buckets) || buckets.length > this.maxBuckets || buckets.some(([b,t]) => !Number.isSafeInteger(b) || !Number.isSafeInteger(t))) throw new Error('invalid anomaly checkpoint entry');
            this.getTable(table, org).rowRangeAccess = new Map(buckets);
        }
        if (data.version === 2 && data.baselines !== null) {
            const b = data.baselines;
            if (!b || !Array.isArray(b.queryRates) || !Array.isArray(b.columnPatterns) || !Array.isArray(b.rowRangeHeatMap)
                || b.queryRates.length > this.maxTables || b.columnPatterns.length > this.maxTables * 16 || b.rowRangeHeatMap.length > this.maxTables * 16) throw Error('invalid baseline checkpoint');
            const numeric = entries => new Map(entries.map(([k,v]) => {
                if (typeof k !== 'string' || !Number.isFinite(v) || v < 0) throw Error('invalid baseline value');
                return [k,v];
            }));
            this.baselines.queryRates = numeric(b.queryRates);
            this.baselines.rowRangeHeatMap = numeric(b.rowRangeHeatMap);
            this.baselines.columnPatterns = new Map(b.columnPatterns.map(([k,v]) => {
                if (typeof k !== 'string' || !Array.isArray(v) || v.length > 256 || v.some(c => typeof c !== 'string')) throw Error('invalid column baseline');
                return [k,new Set(v)];
            }));
        }
    }

    // ── Getters ──────────────────────────────────────────────────────────

    getThresholdInfo() {
        // Returns the threshold RANGES (public), not the actual values (private)
        return {
            lindyColdDays: { min: 30, max: 120, note: 'actual value is in proxy memory only' },
            coveragePercent: { min: 1, max: 5 },
            sequentialRunLength: { min: 5, max: 20 },
            breadthDepthRatio: { min: 5, max: 50 },
            unlinkTolerance: { min: 2, max: 10 },
            rowVelocityK: { min: this.kMin, max: this.kMax },
            training: this.training,
            telemetry: { ...this.telemetry },
            detectorCount: this.detectors.length,
        };
    }
}

module.exports = { AnomalyEngine, randomInRange };
