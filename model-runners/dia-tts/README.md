# dia-tts runner

Nari Labs' Dia 1.6B (Apache 2.0). Dialogue-focused expressive TTS with speaker turn tags and nonverbal cues.

- `manifests/dia-1.6b.json` — 1.6B params, English, batch mode, Apache 2.0.

Key features: explicit speaker turn tags ([S1], [S2]) for multi-speaker dialogue, nonverbal cue annotations in parentheses ((laughs), (coughs), (sighs)), and audio conditioning for voice cloning. Batch only — not streaming.

Follows the standard runner contract (SHA-256-manifested weights, HMAC + audit-hash, dynamic launch via /models/install → /system start). Same `/v1/speech` endpoint as chatterbox-tts.

**Status:** runner.py and Dockerfile are TODO. These share the same contract as chatterbox-tts — adapt that runner for the Dia Python API.
