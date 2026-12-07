# Speech Protocol

How apps use text-to-speech on a Safebox. Apps never talk to TTS runner sockets directly — they go through the system protocol, which checks the allowlist, verifies HMAC, and routes to the loaded runner.

## Single-shot synthesis

The app POSTs to `/speech` on its per-container system socket. The executor finds the active TTS runner and proxies the request.

```
App Container                    Executor (outer Safebox)
     │                                │
     │ POST /speech                   │
     │ { text, voice, format }        │
     │ ──────────────────────────→    │
     │   (HMAC-authenticated)         │
     │                                │ ──→ TTS runner (Unix socket)
     │                                │     POST /v1/speech
     │                                │ ←── { audio: base64, format: mp3 }
     │                                │
     │ ←─────────────────────────     │
     │ { audio, format, runner }      │
```

### Request

```json
{
    "text": "Welcome to Safe Space. How can I help you today?",
    "voice": "default",
    "format": "mp3",
    "outputMode": "base64",
    "speed": 1.0,
    "language": "en-US",
    "stream": false
}
```

Optional expressive controls (passed through to the runner):

| Field | Type | Description |
|---|---|---|
| `exaggeration` | float | Emotion intensity (Chatterbox) |
| `cfgWeight` | float | CFG classifier-free guidance weight |
| `speakerTags` | bool | Enable [S1]/[S2] speaker tags (Dia) |
| `referenceAudio` | string | Base64 audio for voice cloning |
| `language` | string | BCP-47 language code |

### Response

```json
{
    "status": "ok",
    "data": {
        "runner": "chatterbox-tts-1",
        "audio": "<base64-encoded mp3>",
        "format": "mp3",
        "durationMs": 2340,
        "sampleRate": 24000
    }
}
```

## Streaming synthesis (SSE)

Set `stream: true` in the request. The executor pipes the runner's SSE stream to the app. Each event carries an audio chunk that can be played immediately.

```json
{"text": "...", "stream": true, "format": "wav"}
```

The response is `Content-Type: text/event-stream`:

```
data: {"chunk": "<base64 audio>", "index": 0, "final": false}

data: {"chunk": "<base64 audio>", "index": 1, "final": false}

data: {"chunk": "", "index": 2, "final": true, "durationMs": 4200}
```

The browser plays chunks as they arrive using the Web Audio API, giving low-latency audio output while the rest is still being generated.

## Real-time full-duplex voice calls

For support calls and voice agents, the app opens a WebSocket that ties ASR + LLM + TTS into a streaming pipeline. Both sides send and receive audio simultaneously.

### Architecture

```
Browser                  App Container              Executor
  │                          │                          │
  │ ←── WebSocket ──→       │                          │
  │  (audio + JSON)          │                          │
  │                          │ POST /speech (stream)    │
  │                          │ ─────────────────────→  │ ──→ TTS runner
  │                          │                          │
  │                          │ POST /transcribe (stream)│
  │                          │ ─────────────────────→  │ ──→ Whisper runner
  │                          │                          │
  │                          │ POST /chat (stream)      │
  │                          │ ─────────────────────→  │ ──→ LLM runner
```

### WebSocket protocol

Client → Server (upstream):

| Frame | Type | Content |
|---|---|---|
| Audio | binary | PCM 16kHz 16-bit mono, ~20ms chunks |
| VAD start | JSON | `{"type":"vad","speaking":true}` |
| VAD stop | JSON | `{"type":"vad","speaking":false}` |
| Control | JSON | `{"type":"control","action":"mute"|"end"|"switch-voice"}` |

Server → Client (downstream):

| Frame | Type | Content |
|---|---|---|
| Audio | binary | Synthesized PCM audio chunks |
| Partial transcript | JSON | `{"type":"transcript","text":"...","final":false}` |
| Final transcript | JSON | `{"type":"transcript","text":"...","final":true}` |
| Response token | JSON | `{"type":"response","text":"...","done":false}` |
| Barge-in | JSON | `{"type":"barge-in","stop":true}` |
| State | JSON | `{"type":"state","agent":"listening"|"thinking"|"speaking"}` |

### Barge-in handling

When the user starts speaking while the bot is talking:

1. Browser sends `{"type":"vad","speaking":true}` while bot audio is playing
2. Server cancels the TTS runner's current generation
3. Server sends `{"type":"barge-in","stop":true}` — browser stops playback
4. Server starts buffering the new utterance for ASR
5. The partial response text stays in LLM context (the bot knows what it already said)

### VAD (Voice Activity Detection)

Runs client-side in the browser. Silero VAD (1MB ONNX model, runs in a Web Worker) is the recommended implementation. It fires `speaking:true` when the user starts talking and `speaking:false` after ~300ms of silence. The server uses these signals for turn-taking.

## Allowlist

The `speech` action must be in a container's `allowedActions` in `managed-containers.json`:

```json
{
    "safebox-app-safebox": {
        "allowedActions": ["start", "stop", "status", "restart", "speech", "embed", ...]
    }
}
```

Without `speech` in the allowlist, `/speech` requests return 403.

## Available TTS models

| Model | Params | Latency | Streaming | Voice clone | Multi-speaker | License |
|---|---|---|---|---|---|---|
| Chatterbox Turbo | 350M | ~75ms | Yes | Yes | No | MIT |
| Chatterbox Multilingual | — | ~150ms | Yes | Yes | No | MIT |
| Kokoro 82M | 82M | ~50ms | Yes | No | No | Apache |
| Orpheus 3B | 3B | ~200ms | Yes | No | No | Apache |
| Dia 1.6B | 1.6B | ~300ms | No | Yes (conditioning) | Yes ([S1]/[S2]) | Apache |
| OmniVoice | — | ~100ms | Yes | Yes | No | Apache |
| Qwen3-TTS | — | ~100ms | Yes | Yes (quick clone) | No | Apache |
| VibeVoice | — | ~400ms | No | Yes | Yes (up to 4) | MIT |

For real-time calls, use Chatterbox Turbo or Kokoro (lowest latency). For expressive dialogue with multiple speakers, use Dia. For multilingual, use Chatterbox Multilingual or Qwen3-TTS.

## Available ASR models

| Model | Params | WER (avg) | Streaming | Languages | Batch throughput | License |
|---|---|---|---|---|---|---|
| Whisper Large V3 Turbo | 809M | ~6.1% | Yes (via faster-whisper) | 99 | ~4-8x realtime | MIT |
| Whisper Large V3 | 1.5B | ~5.8% | Yes (via faster-whisper) | 99 | ~2-4x realtime | MIT |
| Whisper Medium | 769M | ~8.5% | Yes (via faster-whisper) | 99 | ~6-10x realtime | MIT |
| Whisper Small | 244M | ~12% | Yes (via faster-whisper) | 99 | ~10-15x realtime | MIT |
| Distil-Whisper Large V3 | 756M | ~6.3% | Yes | 99 | ~6x realtime | MIT |
| Cohere Transcribe 2B | 2B | 5.42% | No (chunk at VAD) | 14 | ~3x vs peers | Apache |

For real-time calls, use Whisper Large V3 Turbo (best accuracy-to-latency ratio with faster-whisper streaming). For highest accuracy batch transcription, use Cohere Transcribe 2B (#1 on Open ASR Leaderboard). For resource-constrained environments, use Whisper Small or Distil-Whisper.

Cohere Transcribe has the lowest WER but no native streaming. For real-time full-duplex, chunk audio at VAD boundaries and feed segments. The recommended pipeline is Silero VAD → Cohere Transcribe (or Whisper Turbo for streaming) → LLM → TTS.

## Loading models

Models are loaded via the standard `/models/install` system action with a manifest from the `model-runners/*/manifests/` catalog. The runner starts, loads the model weights, and registers its socket under `/run/safebox/services/`.

The `opsSpeech.js` component discovers TTS runners by scanning that directory for sockets matching TTS naming conventions. ASR runners are discovered by the Whisper runner's existing convention (`*whisper*.sock`, `*transcribe*.sock`, `*-asr-*.sock`).
