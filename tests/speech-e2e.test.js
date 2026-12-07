#!/usr/bin/env node
'use strict';

/**
 * Speech protocol end-to-end test — exercises opsSpeech.js with a mock
 * TTS runner on a Unix socket.
 *
 * Run: node tests/speech-e2e.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const assert = require('assert');

const TMP = path.join(os.tmpdir(), 'speech-test-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });

// Set up fake services dir and config
const SERVICES_DIR = path.join(TMP, 'services');
fs.mkdirSync(SERVICES_DIR, { recursive: true });
process.env.SAFEBOX_SERVICES_DIR = SERVICES_DIR;

// ── Mock TTS runner ─────────────────────────────────────────────────────────
// Speaks the standard runner contract: /v1/speech, /v1/voices, /v1/capabilities

let mockServer;
let mockASRServer;
const MOCK_SOCK = path.join(SERVICES_DIR, 'chatterbox-tts-1.sock');
const MOCK_ASR_SOCK = path.join(SERVICES_DIR, 'cohere-transcribe-1.sock');

function startMockRunner() {
    return new Promise((resolve) => {
        mockServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                const parsed = body ? JSON.parse(body) : {};

                if (req.url === '/v1/speech' && req.method === 'POST') {
                    if (parsed.stream) {
                        // SSE streaming
                        res.writeHead(200, {
                            'Content-Type': 'text/event-stream',
                            'Cache-Control': 'no-cache',
                        });
                        const fakeAudio = Buffer.from('RIFF-fake-audio-chunk-1').toString('base64');
                        res.write('data: ' + JSON.stringify({ chunk: fakeAudio, index: 0, final: false }) + '\n\n');
                        setTimeout(() => {
                            res.write('data: ' + JSON.stringify({ chunk: '', index: 1, final: true, durationMs: 1200 }) + '\n\n');
                            res.end();
                        }, 50);
                    } else {
                        // Single-shot
                        const fakeAudio = Buffer.from('RIFF-fake-audio-data').toString('base64');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            audio: fakeAudio,
                            format: parsed.format || 'mp3',
                            durationMs: 2340,
                            sampleRate: 24000,
                        }));
                    }
                    return;
                }

                if (req.url === '/v1/voices') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        voices: [
                            { id: 'default', name: 'Default', language: 'en-US' },
                            { id: 'warm', name: 'Warm', language: 'en-US' },
                        ],
                    }));
                    return;
                }

                if (req.url === '/v1/capabilities') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        speech: true,
                        voiceClone: true,
                        emotion: true,
                        streaming: true,
                        paralinguistics: ['[cough]', '[laugh]'],
                        languages: ['en-US'],
                        maxTextLength: 100000,
                    }));
                    return;
                }

                if (req.url === '/v1/models') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        models: [{ name: 'chatterbox-turbo', loaded: true, params: '350M' }],
                    }));
                    return;
                }

                res.writeHead(404);
                res.end('Not found');
            });
        });
        mockServer.listen(MOCK_SOCK, resolve);
    });
}

function startMockASRRunner() {
    return new Promise((resolve) => {
        mockASRServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                const parsed = body ? JSON.parse(body) : {};

                if (req.url === '/v1/transcribe' && req.method === 'POST') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        text: 'Hello world, this is a test transcription.',
                        language: parsed.language || 'en',
                        durationMs: 3200,
                        words: parsed.wordTimestamps ? [
                            { word: 'Hello', start: 0, end: 400 },
                            { word: 'world', start: 450, end: 800 },
                        ] : undefined,
                    }));
                    return;
                }

                if (req.url === '/v1/models') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        models: [{ name: 'cohere-transcribe-2b', loaded: true, params: '2B' }],
                    }));
                    return;
                }

                res.writeHead(404);
                res.end('Not found');
            });
        });
        mockASRServer.listen(MOCK_ASR_SOCK, resolve);
    });
}

// ── Mock config module ──────────────────────────────────────────────────────
// opsSpeech.js requires ./config which checks actionAllowed. We mock it.

const configPath = path.join(__dirname, '..', 'aws', 'scripts', 'components', 'system', 'config.js');
const originalConfig = require.cache[require.resolve(configPath)];

// Patch config before requiring opsSpeech
const mockConfig = {
    actionAllowed: (container, action) => {
        if (container === 'denied-container') return false;
        return true;
    },
    CONFIG_PATH: '/dev/null',
    TENANT_CONFIG_DIR: TMP,
    tenantConfigPath: (n) => path.join(TMP, n + '.json'),
    reload: () => {},
};

// Pre-seed the config module in require cache
require.cache[require.resolve(configPath)] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: mockConfig,
};

let passed = 0;
let failed = 0;

function test(name, fn) {
    return fn().then(() => {
        passed++;
        console.log('  ✓ ' + name);
    }).catch((e) => {
        failed++;
        console.log('  ✗ ' + name);
        console.log('    ' + e.message);
    });
}

async function runTests() {
    console.log('Speech Protocol End-to-End Tests');
    console.log('================================\n');

    await startMockRunner();
    await startMockASRRunner();

    // Now require opsSpeech (after mock config and runner are set up)
    const opsSpeech = require('../aws/scripts/components/system/opsSpeech');

    // ── Runner discovery ────────────────────────────────────────────────

    console.log('Runner discovery:');

    await test('discovers TTS runners from services directory', async () => {
        const runners = opsSpeech.discoverTTSRunners();
        assert(runners.length >= 1, 'should find at least one runner');
        assert.strictEqual(runners[0].name, 'chatterbox-tts-1');
    });

    await test('getActiveRunner returns the first available', async () => {
        const runner = opsSpeech.getActiveRunner();
        assert(runner, 'should find an active runner');
        assert.strictEqual(runner.name, 'chatterbox-tts-1');
    });

    // ── Single-shot speech ──────────────────────────────────────────────

    console.log('\nSingle-shot synthesis:');

    await test('synthesizes text to audio', async () => {
        const result = await opsSpeech.handle('POST', '/speech', {
            text: 'Hello world',
            format: 'mp3',
            outputMode: 'base64',
        }, 'safebox-app-safebox', null);

        assert.strictEqual(result.status, 'ok');
        assert(result.data.audio, 'should have audio data');
        assert.strictEqual(result.data.format, 'mp3');
        assert.strictEqual(result.data.durationMs, 2340);
        assert.strictEqual(result.data.runner, 'chatterbox-tts-1');
    });

    await test('passes expressive controls through', async () => {
        const result = await opsSpeech.handle('POST', '/speech', {
            text: 'This is exciting!',
            exaggeration: 0.8,
            cfgWeight: 1.5,
            voice: 'warm',
        }, 'safebox-app-safebox', null);

        assert.strictEqual(result.status, 'ok');
        assert(result.data.audio);
    });

    await test('rejects empty text', async () => {
        try {
            await opsSpeech.handle('POST', '/speech', {
                text: '',
            }, 'safebox-app-safebox', null);
            assert.fail('should throw');
        } catch (e) {
            assert(e.message.includes('text is required'));
        }
    });

    await test('rejects when speech not in allowedActions', async () => {
        try {
            await opsSpeech.handle('POST', '/speech', {
                text: 'test',
            }, 'denied-container', null);
            assert.fail('should throw');
        } catch (e) {
            assert(e.code === 'FORBIDDEN_ACTION');
        }
    });

    // ── Voices ──────────────────────────────────────────────────────────

    console.log('\nVoice listing:');

    await test('lists available voices', async () => {
        const result = await opsSpeech.handle('POST', '/speech/voices', {},
            'safebox-app-safebox');
        assert.strictEqual(result.status, 'ok');
        assert(result.data.voices.length >= 1);
        assert.strictEqual(result.data.runner, 'chatterbox-tts-1');
    });

    // ── Capabilities ────────────────────────────────────────────────────

    console.log('\nCapabilities:');

    await test('reports runner capabilities', async () => {
        const result = await opsSpeech.handle('GET', '/speech/capabilities', {},
            'safebox-app-safebox');
        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.data.available, true);
        assert.strictEqual(result.data.speech, true);
        assert.strictEqual(result.data.voiceClone, true);
        assert.strictEqual(result.data.streaming, true);
    });

    // ── Models ──────────────────────────────────────────────────────────

    console.log('\nModel listing:');

    await test('lists loaded TTS models', async () => {
        const result = await opsSpeech.handle('GET', '/speech/models', {},
            'safebox-app-safebox');
        assert.strictEqual(result.status, 'ok');
        assert(result.data.models.length >= 1);
        assert.strictEqual(result.data.models[0].name, 'chatterbox-turbo');
    });

    // ── No runner scenario ──────────────────────────────────────────────

    console.log('\nNo runner loaded:');

    await test('returns NO_TTS_RUNNER when no runner available', async () => {
        const origDir = process.env.SAFEBOX_SERVICES_DIR;
        const emptyDir = path.join(TMP, 'empty-services');
        fs.mkdirSync(emptyDir, { recursive: true });
        process.env.SAFEBOX_SERVICES_DIR = emptyDir;

        const runners = opsSpeech.discoverTTSRunners();
        assert.strictEqual(runners.length, 0);

        // Also test that handle returns the right error
        const result = await opsSpeech.handle('POST', '/speech', {
            text: 'test',
        }, 'safebox-app-safebox', null);
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'NO_TTS_RUNNER');

        process.env.SAFEBOX_SERVICES_DIR = origDir;
    });

    // ── Streaming ───────────────────────────────────────────────────────

    console.log('\nStreaming synthesis:');

    await test('streams audio via SSE when stream=true', async () => {
        const { PassThrough } = require('stream');
        const mockRes = new PassThrough();
        let headStatus = null;
        let headHeaders = {};
        mockRes.writeHead = (s, h) => { headStatus = s; headHeaders = h; };

        const result = await opsSpeech.handle('POST', '/speech', {
            text: 'Streaming test',
            stream: true,
        }, 'safebox-app-safebox', mockRes);

        // Wait for SSE events to pipe through
        await new Promise(r => setTimeout(r, 300));

        assert.strictEqual(result, null, 'streaming should return null');
        assert.strictEqual(headStatus, 200);
        assert(headHeaders['Content-Type'].includes('event-stream') ||
               headHeaders['Content-Type'].includes('text/'),
               'should be SSE content type');
    });

    // ── Routing ─────────────────────────────────────────────────────────

    console.log('\nRouting:');

    await test('returns null for unknown paths', async () => {
        const result = opsSpeech.handle('GET', '/unknown', {}, 'test');
        assert.strictEqual(result, null);
    });

    // ── ASR runner discovery ──────────────────────────────────────────

    console.log('\nASR runner discovery:');

    await test('discovers ASR runners from services directory', async () => {
        const runners = opsSpeech.discoverASRRunners();
        assert(runners.length >= 1, 'should find at least one ASR runner');
        assert.strictEqual(runners[0].name, 'cohere-transcribe-1');
        assert.strictEqual(runners[0].type, 'asr');
    });

    await test('getActiveASRRunner returns the first available', async () => {
        const runner = opsSpeech.getActiveASRRunner();
        assert(runner, 'should find an active ASR runner');
        assert.strictEqual(runner.name, 'cohere-transcribe-1');
    });

    // ── Transcription ──────────────────────────────────────────────────

    console.log('\nTranscription:');

    await test('transcribes audio to text', async () => {
        const fakeAudio = Buffer.from('RIFF-fake-audio-data').toString('base64');
        const result = await opsSpeech.handle('POST', '/speech/transcribe', {
            audio: fakeAudio,
            language: 'en',
        }, 'safebox-app-safebox', null);

        assert.strictEqual(result.status, 'ok');
        assert(result.data.text, 'should have transcript text');
        assert.strictEqual(result.data.runner, 'cohere-transcribe-1');
        assert.strictEqual(result.data.durationMs, 3200);
    });

    await test('passes word timestamps when requested', async () => {
        const fakeAudio = Buffer.from('RIFF-fake-audio-data').toString('base64');
        const result = await opsSpeech.handle('POST', '/speech/transcribe', {
            audio: fakeAudio,
            language: 'en',
            wordTimestamps: true,
        }, 'safebox-app-safebox', null);

        assert.strictEqual(result.status, 'ok');
        assert(result.data.words, 'should have word-level timestamps');
        assert(result.data.words.length >= 1);
    });

    await test('rejects empty audio', async () => {
        try {
            await opsSpeech.handle('POST', '/speech/transcribe', {
                audio: '',
            }, 'safebox-app-safebox', null);
            assert.fail('should throw');
        } catch (e) {
            assert(e.message.includes('audio') && e.message.includes('required'));
        }
    });

    await test('rejects transcribe when speech not in allowedActions', async () => {
        const fakeAudio = Buffer.from('RIFF-fake').toString('base64');
        try {
            await opsSpeech.handle('POST', '/speech/transcribe', {
                audio: fakeAudio,
            }, 'denied-container', null);
            assert.fail('should throw');
        } catch (e) {
            assert(e.code === 'FORBIDDEN_ACTION');
        }
    });

    // ── ASR models ─────────────────────────────────────────────────────

    console.log('\nASR model listing:');

    await test('lists loaded ASR models', async () => {
        const result = await opsSpeech.handle('GET', '/speech/asr/models', {},
            'safebox-app-safebox');
        assert.strictEqual(result.status, 'ok');
        assert(result.data.models.length >= 1);
        assert.strictEqual(result.data.models[0].name, 'cohere-transcribe-2b');
    });

    // ── No ASR runner scenario ─────────────────────────────────────────

    console.log('\nNo ASR runner loaded:');

    await test('returns NO_ASR_RUNNER when no ASR runner available', async () => {
        const origDir = process.env.SAFEBOX_SERVICES_DIR;
        const emptyDir = path.join(TMP, 'empty-asr-services');
        fs.mkdirSync(emptyDir, { recursive: true });
        process.env.SAFEBOX_SERVICES_DIR = emptyDir;

        const runners = opsSpeech.discoverASRRunners();
        assert.strictEqual(runners.length, 0);

        const fakeAudio = Buffer.from('RIFF-fake').toString('base64');
        const result = await opsSpeech.handle('POST', '/speech/transcribe', {
            audio: fakeAudio,
        }, 'safebox-app-safebox', null);
        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.code, 'NO_ASR_RUNNER');

        process.env.SAFEBOX_SERVICES_DIR = origDir;
    });

    // ── Cleanup ─────────────────────────────────────────────────────────

    mockServer.close();
    mockASRServer.close();
    // Restore config cache
    if (originalConfig) {
        require.cache[require.resolve(configPath)] = originalConfig;
    }
    fs.rmSync(TMP, { recursive: true, force: true });

    console.log('\n' + '='.repeat(40));
    console.log('Results: ' + passed + ' passed, ' + failed + ' failed');
    console.log('='.repeat(40));

    if (failed > 0) process.exit(1);
}

runTests().catch((e) => {
    console.error('Test runner error:', e);
    if (mockServer) mockServer.close();
    if (mockASRServer) mockASRServer.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
});
