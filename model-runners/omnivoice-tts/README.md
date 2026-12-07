# omnivoice-tts runner

k2-fsa's OmniVoice (Apache 2.0). Zero-shot voice cloning with voice design controls and phoneme-level input.

- `manifests/omnivoice-v1.json` — multilingual, streaming, Apache 2.0.

Key features: zero-shot voice cloning from reference audio, voice design (pitch, age, gender, style attributes), fine-grained control via non-verbal symbols ([laughter], [breath]) and phoneme input. Streaming supported.

Follows the standard runner contract (SHA-256-manifested weights, HMAC + audit-hash, dynamic launch via /models/install → /system start). Same `/v1/speech` endpoint as chatterbox-tts.

**Status:** runner.py and Dockerfile are TODO. These share the same contract as chatterbox-tts — adapt that runner for the OmniVoice Python API.
