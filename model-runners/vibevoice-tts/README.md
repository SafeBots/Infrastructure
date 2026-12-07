# vibevoice-tts runner

Microsoft's VibeVoice (MIT). Multi-speaker long-form audio generation with speaker labels and reference audio.

- `manifests/vibevoice-v1.json` — English, batch mode, MIT. High VRAM (24GB+).

Key features: up to 4 speakers via [SPK1]–[SPK4] labels, voice cloning from reference audio, long-form audio generation. No streaming (batch only). No emotion tags or paralinguistic control. Best for pre-recorded content (podcasts, audiobooks, training materials).

Note: high VRAM requirements. Not suitable for consumer GPUs. Needs an A100 40GB or equivalent.

Follows the standard runner contract (SHA-256-manifested weights, HMAC + audit-hash, dynamic launch via /models/install → /system start). Same `/v1/speech` endpoint as chatterbox-tts.

**Status:** runner.py and Dockerfile are TODO. These share the same contract as chatterbox-tts — adapt that runner for the VibeVoice Python API.
