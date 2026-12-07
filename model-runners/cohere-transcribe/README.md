# Cohere Transcribe ASR Runner

Speech-to-text (ASR) runner using Cohere's open-weight Transcribe model. Apache 2.0 licensed.

## Model

Cohere Transcribe 2B (`cohere-transcribe-03-2026`) is a 2B-parameter encoder-decoder ASR model. It ranked #1 on the Hugging Face Open ASR Leaderboard in March 2026 with 5.42% average WER across English benchmarks.

The architecture uses a Fast-Conformer encoder (>90% of parameters) with a lightweight autoregressive decoder, trained on ~500K hours of audio with noise augmentation. It supports 14 languages: English, German, French, Italian, Spanish, Portuguese, Greek, Dutch, Polish, Arabic, Vietnamese, Chinese (Mandarin), Japanese, and Korean.

## Why use this over Whisper

Cohere Transcribe offers measurably lower word error rates than Whisper Large V3 Turbo at similar model size. The Fast-Conformer encoder and vLLM batching support give ~3x throughput advantage for batch workloads. It also handles CJK and Arabic with strong accuracy.

Trade-off: Whisper has 99 languages vs 14. Whisper has a mature streaming ecosystem (faster-whisper). For real-time use, Whisper Large V3 Turbo may still be the safer choice until Cohere Transcribe gets native streaming.

## Usage in the Safebox ecosystem

This runner serves the same `/v1/transcribe` endpoint as the Whisper runner. The speech protocol discovers ASR runners by socket naming convention (`*-asr-*.sock`, `*transcribe*.sock`, `*whisper*.sock`).

For real-time full-duplex voice calls, chunk incoming audio at VAD boundaries (Silero VAD recommended) and feed each segment as a batch-of-one. The model outputs punctuated transcripts by default.

## Runner contract

Same as the Whisper runner:

- `POST /v1/transcribe` — audio file or base64 -> transcript
- `GET /v1/capabilities` — what this runner supports
- `GET /v1/models` — which model is loaded

## TODO

- [ ] `runner.py` — vLLM-based inference server (follows Whisper runner pattern)
- [ ] `Dockerfile` — container build with vLLM and model weights
- [ ] Streaming chunked mode for real-time pipeline integration
