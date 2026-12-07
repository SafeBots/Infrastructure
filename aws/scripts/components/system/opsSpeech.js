// /opt/safebox/system/opsSpeech.js
//
// Speech synthesis and real-time voice routing through the system protocol.
// Apps POST to /speech on their per-container system socket. The executor
// routes to whichever TTS runner is loaded. Apps never see runner socket paths.
//
// This is the speech equivalent of opsEmbed.js — a protocol-level service
// that abstracts the runner layer.
//
// Endpoints (on per-container system sockets):
//
//   POST /speech              — text → audio (single-shot or SSE streaming)
//   POST /speech/voices       — list available voices on the loaded runner
//   GET  /speech/capabilities — what the loaded TTS runner supports
//   GET  /speech/models       — which TTS model is loaded
//
// Real-time full-duplex (WebSocket upgrade on the app container):
//
//   The app container can open a WebSocket to the executor for real-time
//   voice calls. The executor orchestrates ASR + LLM + TTS in a pipeline.
//   See docs/SPEECH-PROTOCOL.md for the full-duplex protocol.
//
// Transport: apps call their own system socket (HMAC-authenticated).
// The system component routes to the TTS runner's Unix socket internally.

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const config = require('./config');

// ── Runner discovery ────────────────────────────────────────────────────────
// TTS runners register themselves under /run/safebox/services/ with a
// well-known naming convention: *-tts-*.sock or speech-*.sock

const SERVICES_DIR = process.env.SAFEBOX_SERVICES_DIR || '/run/safebox/services';

function discoverTTSRunners() {
    const runners = [];
    const servicesDir = process.env.SAFEBOX_SERVICES_DIR || SERVICES_DIR;
    try {
        const files = fs.readdirSync(servicesDir);
        for (const f of files) {
            if (!f.endsWith('.sock')) continue;
            // Match TTS runner sockets by naming convention
            if (f.includes('tts') || f.includes('speech') ||
                f.includes('chatterbox') || f.includes('kokoro') ||
                f.includes('orpheus') || f.includes('dia') ||
                f.includes('omnivoice') || f.includes('qwen') ||
                f.includes('vibe')) {
                runners.push({
                    name: f.replace('.sock', ''),
                    socketPath: path.join(servicesDir, f),
                    type: 'tts',
                });
            }
        }
    } catch {}
    return runners;
}

function discoverASRRunners() {
    const runners = [];
    const servicesDir = process.env.SAFEBOX_SERVICES_DIR || SERVICES_DIR;
    try {
        const files = fs.readdirSync(servicesDir);
        for (const f of files) {
            if (!f.endsWith('.sock')) continue;
            // Match ASR runner sockets by naming convention
            if (f.includes('whisper') || f.includes('transcribe') ||
                f.includes('-asr-')) {
                runners.push({
                    name: f.replace('.sock', ''),
                    socketPath: path.join(servicesDir, f),
                    type: 'asr',
                });
            }
        }
    } catch {}
    return runners;
}

function getActiveASRRunner() {
    const runners = discoverASRRunners();
    if (runners.length === 0) return null;
    return runners[0];
}

function getActiveRunner() {
    const runners = discoverTTSRunners();
    if (runners.length === 0) return null;
    // Prefer the first available runner (TODO: load balancing, capability matching)
    return runners[0];
}

// ── Runner communication ────────────────────────────────────────────────────

function proxyToRunner(runner, method, reqPath, body, timeoutMs) {
    return new Promise((resolve, reject) => {
        const options = {
            socketPath: runner.socketPath,
            path: reqPath,
            method: method,
            headers: {
                'Content-Type': 'application/json',
            },
        };

        const req = http.request(options, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                try {
                    resolve({ status: res.statusCode, data: JSON.parse(raw) });
                } catch {
                    resolve({ status: res.statusCode, data: { raw } });
                }
            });
        });

        req.on('error', (err) => {
            reject(new Error('TTS runner error (' + runner.name + '): ' + err.message));
        });

        req.setTimeout(timeoutMs || 60000, () => {
            req.destroy();
            reject(new Error('TTS runner timeout (' + runner.name + ')'));
        });

        if (body) {
            const json = JSON.stringify(body);
            req.setHeader('Content-Length', Buffer.byteLength(json));
            req.write(json);
        }
        req.end();
    });
}

// Stream proxy — pipes SSE from runner to the caller's response
function proxyStreamToRunner(runner, body, callerRes) {
    return new Promise((resolve, reject) => {
        const options = {
            socketPath: runner.socketPath,
            path: '/v1/speech',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        };

        const req = http.request(options, (res) => {
            callerRes.writeHead(res.statusCode, {
                'Content-Type': res.headers['content-type'] || 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Safebox-Runner': runner.name,
            });
            res.pipe(callerRes);
            res.on('end', resolve);
        });

        req.on('error', (err) => {
            reject(new Error('TTS stream error: ' + err.message));
        });

        const json = JSON.stringify(body);
        req.setHeader('Content-Length', Buffer.byteLength(json));
        req.write(json);
        req.end();
    });
}

// ── Handlers ────────────────────────────────────────────────────────────────

class BadRequest extends Error {
    constructor(message, code) {
        super(message);
        this.code = code || 'BAD_REQUEST';
    }
}

async function handleSpeech(body, managedContainer, callerRes) {
    if (!body || typeof body !== 'object') {
        throw new BadRequest('body must be a JSON object');
    }

    // Validate the action is allowed for this container
    if (!config.actionAllowed(managedContainer, 'speech')) {
        throw new BadRequest(
            "'speech' not in allowedActions for " + managedContainer,
            'FORBIDDEN_ACTION'
        );
    }

    if (typeof body.text !== 'string' || body.text.length === 0) {
        throw new BadRequest('text is required');
    }
    if (body.text.length > 100000) {
        throw new BadRequest('text exceeds 100K character limit');
    }

    const runner = getActiveRunner();
    if (!runner) {
        return { status: 'error', code: 'NO_TTS_RUNNER',
            message: 'No TTS model is currently loaded. Load one via /models/install.' };
    }

    // Build the request for the runner
    const speechReq = {
        model: body.model || 'default',
        text: body.text,
        voice: body.voice || null,
        speed: body.speed || null,
        format: body.format || 'mp3',
        outputMode: body.outputMode || 'base64',
        stream: body.stream || false,
        // Pass through expressive controls
        exaggeration: body.exaggeration || null,
        cfgWeight: body.cfgWeight || null,
        speakerTags: body.speakerTags || null,  // for Dia-style [S1]/[S2]
        language: body.language || null,
        referenceAudio: body.referenceAudio || null,  // base64 for voice cloning
    };

    // Streaming mode: pipe SSE directly
    if (speechReq.stream && callerRes) {
        await proxyStreamToRunner(runner, speechReq, callerRes);
        return null; // response already sent
    }

    // Single-shot mode
    const result = await proxyToRunner(runner, 'POST', '/v1/speech', speechReq, 120000);

    return {
        status: 'ok',
        data: {
            runner: runner.name,
            ...result.data,
        },
    };
}

async function handleVoices(managedContainer) {
    if (!config.actionAllowed(managedContainer, 'speech')) {
        throw new BadRequest("'speech' not in allowedActions", 'FORBIDDEN_ACTION');
    }

    const runner = getActiveRunner();
    if (!runner) {
        return { status: 'ok', data: { voices: [], runner: null } };
    }

    const result = await proxyToRunner(runner, 'GET', '/v1/voices', null, 10000);
    return { status: 'ok', data: { runner: runner.name, ...result.data } };
}

async function handleCapabilities(managedContainer) {
    if (!config.actionAllowed(managedContainer, 'speech')) {
        throw new BadRequest("'speech' not in allowedActions", 'FORBIDDEN_ACTION');
    }

    const runner = getActiveRunner();
    if (!runner) {
        return { status: 'ok', data: {
            runner: null,
            available: false,
            capabilities: {},
        }};
    }

    const result = await proxyToRunner(runner, 'GET', '/v1/capabilities', null, 10000);
    return { status: 'ok', data: { runner: runner.name, available: true, ...result.data } };
}

async function handleModels(managedContainer) {
    if (!config.actionAllowed(managedContainer, 'speech')) {
        throw new BadRequest("'speech' not in allowedActions", 'FORBIDDEN_ACTION');
    }

    const runner = getActiveRunner();
    if (!runner) {
        return { status: 'ok', data: { runner: null, models: [] } };
    }

    const result = await proxyToRunner(runner, 'GET', '/v1/models', null, 10000);
    return { status: 'ok', data: { runner: runner.name, ...result.data } };
}

// ── ASR handlers ───────────────────────────────────────────────────────────

async function handleTranscribe(body, managedContainer) {
    if (!body || typeof body !== 'object') {
        throw new BadRequest('body must be a JSON object');
    }

    if (!config.actionAllowed(managedContainer, 'speech')) {
        throw new BadRequest(
            "'speech' not in allowedActions for " + managedContainer,
            'FORBIDDEN_ACTION'
        );
    }

    if (!body.audio || typeof body.audio !== 'string') {
        throw new BadRequest('audio (base64) is required');
    }

    const runner = getActiveASRRunner();
    if (!runner) {
        return { status: 'error', code: 'NO_ASR_RUNNER',
            message: 'No ASR model is currently loaded. Load one via /models/install.' };
    }

    const transcribeReq = {
        audio: body.audio,
        language: body.language || null,
        format: body.format || 'wav',
        wordTimestamps: body.wordTimestamps || false,
        punctuate: body.punctuate !== false,
    };

    const result = await proxyToRunner(runner, 'POST', '/v1/transcribe', transcribeReq, 120000);

    return {
        status: 'ok',
        data: {
            runner: runner.name,
            ...result.data,
        },
    };
}

async function handleASRModels(managedContainer) {
    if (!config.actionAllowed(managedContainer, 'speech')) {
        throw new BadRequest("'speech' not in allowedActions", 'FORBIDDEN_ACTION');
    }

    const runner = getActiveASRRunner();
    if (!runner) {
        return { status: 'ok', data: { runner: null, models: [] } };
    }

    const result = await proxyToRunner(runner, 'GET', '/v1/models', null, 10000);
    return { status: 'ok', data: { runner: runner.name, ...result.data } };
}

// ── Route handler ───────────────────────────────────────────────────────────

function handle(method, pathname, body, managedContainer, callerRes) {
    if (method === 'POST' && pathname === '/speech') {
        return handleSpeech(body, managedContainer, callerRes);
    }
    if (method === 'POST' && pathname === '/speech/voices') {
        return handleVoices(managedContainer);
    }
    if (method === 'GET' && pathname === '/speech/capabilities') {
        return handleCapabilities(managedContainer);
    }
    if (method === 'GET' && pathname === '/speech/models') {
        return handleModels(managedContainer);
    }
    // ASR routes
    if (method === 'POST' && pathname === '/speech/transcribe') {
        return handleTranscribe(body, managedContainer);
    }
    if (method === 'GET' && pathname === '/speech/asr/models') {
        return handleASRModels(managedContainer);
    }
    return null; // not handled
}

module.exports = {
    handle,
    discoverTTSRunners,
    discoverASRRunners,
    getActiveRunner,
    getActiveASRRunner,
};
