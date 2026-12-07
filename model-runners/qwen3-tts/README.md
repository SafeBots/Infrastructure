# qwen3-tts runner

Alibaba Qwen's Qwen3-TTS (Apache 2.0). Streaming speech synthesis with voice design and quick voice cloning.

- `manifests/qwen3-tts.json` — multilingual, streaming, Apache 2.0.

Key features: streaming speech synthesis (~100ms first-chunk latency), voice design from text descriptions, quick voice cloning from short reference audio. Multilingual (9+ languages).

Follows the standard runner contract (SHA-256-manifested weights, HMAC + audit-hash, dynamic launch via /models/install → /system start). Same `/v1/speech` endpoint as chatterbox-tts.

**Status:** runner.py and Dockerfile are TODO. These share the same contract as chatterbox-tts — adapt that runner for the Qwen3-TTS Python API.
