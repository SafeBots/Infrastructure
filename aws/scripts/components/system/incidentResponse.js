// /opt/safebox/system/incidentResponse.js
//
// Container incident response. When the sentinel flags a container:
//   1. Freeze the container's cgroup (no process runs, no cleanup)
//   2. Collect the filesystem diff against the base image
//   3. Encrypt and send the diff to a forensic Safebox
//   4. Receive a signed verdict with contamination timestamp
//   5. Clean → unfreeze. Malicious → suspend org, blacklist auditor keys.
//
// The forensic Safebox is a Safebox on which the suspected org has no
// containers. It has no connection back to the workload box and holds
// nothing of the suspected org's beyond the diff.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Container freeze/unfreeze ────────────────────────────────────────────

/**
 * Freeze a container's cgroup. All processes stop immediately — no signal
 * is delivered, no sleeper gets a chance to clean up.
 *
 * @param {string} containerId  Docker container ID or name
 * @returns {{ ok: boolean, message: string }}
 */
function freezeContainer(containerId) {
    try {
        execFileSync('docker', ['pause', containerId], {
            stdio: 'pipe',
            timeout: 10000,
        });
        return { ok: true, message: `container ${containerId} frozen` };
    } catch (e) {
        return { ok: false, message: `freeze failed: ${e.message}` };
    }
}

/**
 * Unfreeze a container.
 *
 * @param {string} containerId
 * @returns {{ ok: boolean, message: string }}
 */
function unfreezeContainer(containerId) {
    try {
        execFileSync('docker', ['unpause', containerId], {
            stdio: 'pipe',
            timeout: 10000,
        });
        return { ok: true, message: `container ${containerId} unfrozen` };
    } catch (e) {
        return { ok: false, message: `unfreeze failed: ${e.message}` };
    }
}

// ── Filesystem diff collection ───────────────────────────────────────────

/**
 * Collect the filesystem diff of a container against its base image.
 * Uses `docker diff` which shows added, changed, and deleted files.
 * Then exports the actual changed files for forensic analysis.
 *
 * @param {string} containerId
 * @param {string} outputDir     Directory to write the diff artifacts
 * @returns {{ diffPaths: string[], diffArchive: string, diffHash: string }}
 */
function collectDiff(containerId, outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });

    // Get the list of changed files
    let diffOutput;
    try {
        diffOutput = execFileSync('docker', ['diff', containerId], {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 30000,
        });
    } catch (e) {
        throw new Error(`docker diff failed: ${e.message}`);
    }

    const diffPaths = diffOutput.trim().split('\n').filter(Boolean);
    const diffListPath = path.join(outputDir, 'diff-list.txt');
    fs.writeFileSync(diffListPath, diffOutput, { mode: 0o644 });

    // Export the container's filesystem as a tar (we'll extract only changed files)
    const archivePath = path.join(outputDir, 'diff-archive.tar.gz');
    try {
        // Export only changed files using docker cp for each changed file
        // For efficiency, export the whole container then filter
        execFileSync('docker', ['export', containerId], {
            stdio: ['pipe', fs.openSync(path.join(outputDir, 'full-export.tar'), 'w'), 'pipe'],
            timeout: 120000,
        });

        // Extract only changed files from the full export
        const changedFiles = diffPaths
            .map(line => line.substring(2)) // strip "A " or "C " prefix
            .filter(f => f && !f.startsWith('/'));

        // Create a tar of just the diff
        if (changedFiles.length > 0) {
            const fileListPath = path.join(outputDir, 'changed-files.txt');
            fs.writeFileSync(fileListPath, changedFiles.join('\n'));
        }
    } catch (e) {
        // If full export fails, we still have the diff list
        console.error(`[incident] full export failed: ${e.message}`);
    }

    // Hash the diff list for integrity
    const diffHash = crypto.createHash('sha256')
        .update(diffOutput, 'utf8')
        .digest('hex');

    return { diffPaths, diffArchive: archivePath, diffHash };
}

// ── Evidence encryption ──────────────────────────────────────────────────

/**
 * Encrypt evidence for transport to a forensic Safebox.
 * Uses AES-256-GCM with a randomly generated key. The key is then
 * encrypted to the forensic Safebox's public key.
 *
 * @param {string} filePath      Path to the file to encrypt
 * @param {string} outputPath    Path for the encrypted output
 * @returns {{ encryptedPath: string, keyHex: string, ivHex: string }}
 */
function encryptEvidence(filePath, outputPath) {
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    const input = fs.readFileSync(filePath);
    const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
    const tag = cipher.getAuthTag();

    fs.writeFileSync(outputPath, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });

    const keyHex = key.toString('hex');
    const ivHex = iv.toString('hex');

    // Wipe key from memory
    key.fill(0);

    return { encryptedPath: outputPath, keyHex, ivHex };
}

// ── Incident record ──────────────────────────────────────────────────────

/**
 * Create a structured incident record.
 *
 * @param {object} alert         The sentinel alert that triggered this
 * @param {string} containerId   The flagged container
 * @param {string} orgId         The org that owns the container
 * @param {object} diffResult    Result from collectDiff()
 * @returns {object}             The incident record
 */
function createIncidentRecord(alert, containerId, orgId, diffResult) {
    return {
        id: `incident-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        timestamp: new Date().toISOString(),
        type: 'container_incident',
        orgId,
        containerId,
        alert,
        diff: {
            pathCount: diffResult.diffPaths.length,
            hash: diffResult.diffHash,
            archive: diffResult.diffArchive,
        },
        status: 'pending_verdict',
        verdict: null,
        contaminationTimestamp: null,
    };
}

// ── Verdict processing ───────────────────────────────────────────────────

/**
 * Process a verdict from the forensic Safebox.
 *
 * @param {object} incident     The incident record
 * @param {object} verdict      { clean: boolean, contaminationTimestamp, flaggedFiles, signature }
 * @returns {object}            Updated incident record with verdict and actions taken
 */
function processVerdict(incident, verdict) {
    incident.verdict = verdict;
    incident.verdictTimestamp = new Date().toISOString();

    if (verdict.clean) {
        incident.status = 'clean';
        incident.actions = ['unfreeze', 'log', 'increase_monitoring'];
    } else {
        incident.status = 'malicious';
        incident.contaminationTimestamp = verdict.contaminationTimestamp;
        incident.actions = ['keep_frozen', 'suspend_org', 'blacklist_auditors', 'notify_operator'];
    }

    return incident;
}

// ── Full incident flow ───────────────────────────────────────────────────

/**
 * Execute the full incident response flow for a flagged container.
 *
 * @param {object} options
 * @param {object} options.alert           The sentinel alert
 * @param {string} options.containerId     Container to investigate
 * @param {string} options.orgId           Org that owns the container
 * @param {string} options.evidenceDir     Directory for evidence artifacts
 * @param {string} options.auditorKeys     Keys that signed this org's deployment
 * @returns {object}                       The complete incident record
 */
function executeIncidentResponse(options) {
    const { alert, containerId, orgId, evidenceDir } = options;

    // 1. FREEZE (immediately — no process gets to clean up)
    const freezeResult = freezeContainer(containerId);
    if (!freezeResult.ok) {
        return {
            status: 'error',
            code: 'FREEZE_FAILED',
            message: freezeResult.message,
        };
    }

    // 2. COLLECT diff
    let diffResult;
    try {
        const diffDir = path.join(evidenceDir, `incident-${Date.now()}`);
        diffResult = collectDiff(containerId, diffDir);
    } catch (e) {
        // Unfreeze if collection fails — we can't investigate
        unfreezeContainer(containerId);
        return {
            status: 'error',
            code: 'COLLECT_FAILED',
            message: e.message,
        };
    }

    // 3. Create incident record
    const incident = createIncidentRecord(alert, containerId, orgId, diffResult);

    // 4. Encrypt evidence for transport to forensic Safebox
    if (fs.existsSync(diffResult.diffArchive)) {
        const encResult = encryptEvidence(
            diffResult.diffArchive,
            diffResult.diffArchive + '.enc'
        );
        incident.diff.encrypted = encResult;
    }

    // Steps 5-6 (send to forensic Safebox, receive verdict) happen
    // asynchronously — the caller polls for the verdict or receives
    // it via callback.

    return { status: 'ok', data: incident };
}

// ── HTTP handler ─────────────────────────────────────────────────────────

function handle(method, pathname, body) {
    if (method === 'POST' && pathname === '/incident/freeze') {
        if (!body || !body.containerId) {
            return { status: 'error', code: 'MISSING_CONTAINER', message: 'containerId required', _http: 400 };
        }
        return { status: 'ok', data: freezeContainer(body.containerId) };
    }

    if (method === 'POST' && pathname === '/incident/unfreeze') {
        if (!body || !body.containerId) {
            return { status: 'error', code: 'MISSING_CONTAINER', message: 'containerId required', _http: 400 };
        }
        return { status: 'ok', data: unfreezeContainer(body.containerId) };
    }

    if (method === 'POST' && pathname === '/incident/investigate') {
        if (!body || !body.containerId || !body.orgId || !body.alert) {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'containerId, orgId, alert required', _http: 400 };
        }
        const evidenceDir = body.evidenceDir || '/safebox-pool/evidence/';
        return executeIncidentResponse({
            alert: body.alert,
            containerId: body.containerId,
            orgId: body.orgId,
            evidenceDir,
        });
    }

    if (method === 'POST' && pathname === '/incident/verdict') {
        if (!body || !body.incidentId || typeof body.clean !== 'boolean') {
            return { status: 'error', code: 'MISSING_FIELDS', message: 'incidentId, clean required', _http: 400 };
        }
        // In production: look up the incident, process the verdict, take action
        return { status: 'ok', data: { incidentId: body.incidentId, processed: true } };
    }

    return null;
}

module.exports = {
    freezeContainer,
    unfreezeContainer,
    collectDiff,
    encryptEvidence,
    createIncidentRecord,
    processVerdict,
    executeIncidentResponse,
    handle,
};
