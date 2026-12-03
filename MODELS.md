# Safebox Infrastructure — Supported Models

**Quick reference for which models run on which runners, with hardware and cost.**

For the full catalog with benchmarks and feature details, see [`docs/MODEL-CATALOG.md`](docs/MODEL-CATALOG.md).

---

## LLM Models

| Model | Params | Runner | Hardware | Speed | Context | SAFEBUX |
|-------|--------|--------|----------|-------|---------|---------|
| Amazon Ergo | 1.1T MoE (55B active) | vllm | See memory requirements below | Unverified | 1M | 1.0 |
| DeepSeek-R1 | 671B MoE | vllm | 8× H100 80GB | 37 tok/s | 128K | 1.5 |
| DeepSeek-R1-Distill-70B | 70B | vllm | 2× A100 80GB | 85 tok/s | 128K | 0.8 |
| DeepSeek V4.1 Flash | 552B MoE | u-omni, vllm | 4× H100 80GB | ~120 tok/s | 128K | 0.6 |
| LLaMA 3.3 70B | 70B | vllm | 2× A100 80GB | 90 tok/s | 128K | 0.7 |
| Kimi K3.1 Pro | 2.8T MoE (104B active) | vllm | ~16× H100 80GB | TBD | 1M | TBD |
| Ornith-1.0-397B | 397B MoE | vllm | 8× H100 80GB | TBD | 256K | TBD |
| Ornith-1.0-35B | 35B MoE | vllm | 1× H100 80GB | TBD | 256K | 0.5 |
| Ornith-1.0-9B | 9B | vllm | 1× A100 40GB | TBD | 256K | 0.3 |
| GLM-5.1 (Z.ai) | — | vllm | 2× H100 80GB | ~60 tok/s | — | 1.2 |
| LLaMA 3.1 8B | 8B | vllm | 1× A100 40GB | 150 tok/s | 128K | 0.3 |
| Qwen 2.5 Coder 32B | 32B | vllm | 1× A100 80GB | 95 tok/s | 32K | 0.5 |
| Qwen 3.6-35B-A3B | 35B MoE | vllm | 1× RTX 4090 | ~100 tok/s | — | 0.5 |
| Qwen3.8-Flash-Next | ~35B MoE | u-omni, vllm | 1× H100 80GB | ~130 tok/s | 128K | 0.4 |
| Qwen3.8-Omni-Flash | ~35B MoE | u-omni | 1× H100 80GB | ~100 tok/s | 128K | 0.5 |
| Mistral Small 22B | 22B | vllm | 1× A100 80GB | 110 tok/s | 32K | 0.4 |
| BGE-Large-EN-v1.5 | 335M | vllm | 1× T4 | 2000 emb/s | — | 0.01 |

### U-Omni Native Models

These models run on the [U runtime](model-runners/u-omni/) for native multimodal inference with tree-structured KV cache management (fork-based CoW in RAM, ZFS CoW on disk).

| Model | Modalities | KV bytes/token | 4K ctx | 32K ctx | 128K ctx |
|-------|-----------|---------------|--------|---------|----------|
| DeepSeek V4.1 Flash (MLA) | text | ~890 | ~3.5MB | ~28MB | ~110MB |
| Qwen3.8-Flash-Next | text | ~640 | ~2.5MB | ~20MB | ~80MB |
| Qwen3.8-Omni-Flash | text, vision, audio | ~640 | ~2.5MB | ~20MB | ~80MB |

### Amazon Ergo

Amazon's first open-weight frontier model. 1.1 trillion parameters, sparse MoE with 256 routed experts plus one shared expert per layer. Each token activates 8 routed experts plus the shared expert, for about 55B active parameters. 1M-token context window, 128K max output. Text-only (no vision). Knowledge cutoff: June 2026.

Optimized for coding and agentic execution. First among U.S. open-weight models on all seven coding benchmarks Amazon reports, including FrontierSWE v2 (31.5) and DeepSWE pass@1 (74.2). Internal AI SWE tasks: 14.3 minutes and $1.41 per task. Fixed reasoning effort (no thinking budget control), which inflates tokens on simple requests. Amazon advises pairing with test-and-verify agent loops.

Weights on [HuggingFace](https://huggingface.co/amazon) in three precisions: MXFP4 (626 GB), MXFP8 (1.17 TB), BF16 (2.22 TB). Day-one support for SGLang and vLLM. Amazon Ergo Open-Weights License — commercial use allowed, MaaS providers over $20M gross revenue need a separate agreement. Training data reconstruction prohibited. EU AI Act high-risk limits apply.

Bedrock pricing: $1/M input tokens, $0.03/M cached, $3/M output tokens.

| Benchmark | Ergo | Kimi K3.1 Pro | Opus 5.5 | GPT-6 Astra |
|---|---|---|---|---|
| FMR-Bench AI SWE | 65.4 | 58.6 | 85.3 | 80.8 |
| DeepSWE (pass@1) | 74.2 | 77.9 | 71.3 | 71.2 |
| FrontierSWE v2 | 31.5 | 29.3 | 62.3 | 65.5 |
| Terminal-Bench 4.0 | 46.2 | 63.3 | 65.2 | 58.3 |
| AutomationBench-AA | 70.0 | 73.3 | 69.5 | 68.5 |

Runner: `vllm` (or SGLang). Based on the listed weight sizes, fully GPU-resident inference requires approximately 2.22 TB (BF16), 1.17 TB (MXFP8), or 626 GB (MXFP4) for weights alone, before KV cache and runtime overhead. Sparse activation reduces compute, not total expert storage. Smaller GPU configurations require offloading or further compression. Hardware configurations, quantization quality and throughput have not been verified here.

---

## Image Models

| Model | Runner | Hardware | Speed | SAFEBUX |
|-------|--------|----------|-------|---------|
| SDXL 1.0 | comfyui | 1× A100 40GB | 2-3 img/min @ 1024² | 2.0 |
| Flux.1 Dev | comfyui | 1× H100 80GB | 1 img/min @ 1024² | 3.5 |
| Flux.1 Schnell | comfyui | 1× A100 40GB | 4-5 img/min @ 1024² | 1.5 |
| InstantID | comfyui | 1× A100 40GB | — | 2.5 |
| ControlNet (SDXL) | comfyui | 1× A100 40GB | — | 2.5 |

---

## Speech Models (TTS)

| Model | Runner | Hardware | Speed | SAFEBUX |
|-------|--------|----------|-------|---------|
| VibeVoice-1.5B | kokoro-tts | 1× H100 80GB | 0.5× RT (90 min max) | 15/hr |
| VibeVoice-Realtime-0.5B | kokoro-tts | 1× H100 40GB | 1× RT (streaming) | 8/hr |
| VibeVoice-Large-7B | kokoro-tts | 1× H100 80GB | 0.3× RT | 20/hr |

---

## Transcription Models (STT)

| Model | Runner | Hardware | Speed | SAFEBUX |
|-------|--------|----------|-------|---------|
| VibeVoice-ASR-7B | whisper | 1× A100 80GB | 15× RT (60 min max) | 0.8/hr |
| Whisper Large v3 | whisper | 1× A100 40GB | 50× RT (30s chunks) | 0.3/hr |

---

## Audio Generation Models

| Model | Params | Runner | Hardware | Speed | SAFEBUX |
|-------|--------|--------|----------|-------|---------|
| Stable Audio 3 medium | 1.4B | stable-audio-3 | 8GB+ VRAM | 1.31s/gen on H200 | 2.0 |
| Stable Audio 3 small | 459M | stable-audio-3 | 4GB+ VRAM / M4 CPU | 0.44s on H200 | 0.5 |
| Stable Audio 3 large | 2.7B | stable-audio-3 | H100/H200 | 1.80s on H200 | — |

---

## Video Models

| Model | Params | Runner | Hardware | Pipelines | SAFEBUX |
|-------|--------|--------|----------|-----------|---------|
| Pika H3 Flex | 33B | pika-h3 | 1× H100 80GB | T2V, I2V, FLF2V, Ref2VA + audio | 60 |
| Wan 2.2 A14B | 27B MoE (14B active) | wan-video | 1× H100 80GB | T2V, I2V, S2V, Animate, Camera, Control, Inpaint, VACE | 50 |
| Wan 2.2 TI2V-5B | 5B | wan-video | 1× RTX 4090 | T2V, I2V, Control, Inpaint | 15 |
| HunyuanVideo 1.5 | ~13B | hunyuan-video | 1× H100 80GB | T2V | 40 |
| LTX-Video 0.9.5 | 700M | ltx-video | 1× H100 80GB | T2V | 30 |
| CogVideoX-5B | 5B | cogvideo | 1× A100 40GB | T2V, I2V | 20 |

### Pika H3 Flex

Post-trained and distilled (6 sampling steps) from MiniMax H3. #1 on DesignArena T2V leaderboard. Generates 15-second clips with synchronized stereo audio (32kHz) in 7 seconds. Native 768p at 24fps, 11 aspect ratios (21:9 through 9:21). ~210GB on disk. MiniMax Community License. Hosted features (4K upscaling, audio stems) available via Pika API.

| Pipeline | What it does | Max output |
|----------|--------------|------------|
| Text-to-Video | Prompt → video + audio | 768p / 15s / 24fps |
| Image-to-Video | First-frame or last-frame → video + audio | 768p / 15s |
| First-Last-Frame | Keyframe A + B → interpolated video + audio | 768p / 15s |
| Ref2VA | Up to 12 assets (9 images, 3 videos, 3 audio) → video + audio | 768p / 15s |

Weights on [HuggingFace](https://huggingface.co/Pika-Labs/Pika-H3-Flex). Runs via ComfyUI or standalone inference.

### Wan 2.2

Upgraded from Wan 2.1. MoE architecture with two 14B experts (high-noise for structure, low-noise for detail), ~27B total but only 14B active per step. 65.6% more image training data, 83.2% more video data than 2.1. Apache 2.0.

| Pipeline | Model | What it does |
|----------|-------|--------------|
| Text-to-Video | T2V-A14B | Prompt → video |
| Image-to-Video | I2V-A14B | Single image → animated video |
| Speech-to-Video | S2V-A14B | Audio-driven generation (wav2vec2) |
| Animate | Animate-A14B | Character animation from reference image |
| Camera Control | Fun-Camera-A14B | Dolly, pan, crane, handheld camera moves |
| Control | Fun-Control-A14B, 5B | Depth, pose, sketch, flow-guided generation |
| Inpaint | Fun-Inpaint-A14B, 5B | Video inpainting and first/last-frame fill |
| VACE | Fun-VACE-A14B | Unified controllable editing |
| Text+Image-to-Video | TI2V-5B | Combined T2V + I2V on consumer GPU |

All pipelines output 720p at 24fps. LoRAs available for 4-step fast generation (LightX2V). Runs via [Diffusers](https://huggingface.co/docs/diffusers/main/en/api/pipelines/wan) or ComfyUI. Each MoE expert can take independent LoRAs at different strengths.

### HunyuanVideo 1.5

Tencent's open-weight video model. Strong prompt adherence and cinematic quality. 24GB VRAM minimum, 60GB for 720p, 80GB optimal. Up to 16 seconds at 720p. Tencent Open Source License. T2V only (I2V delayed). Runs via Diffusers or ComfyUI.

### CogVideoX-5B

Zhipu AI / THUDM. Text-to-video and image-to-video. ~6 seconds at 720p. Apache 2.0. Good Diffusers integration. Smaller 2B variant available for consumer GPUs.

---

## 3D Models

| Model | Runner | Hardware | SAFEBUX |
|-------|--------|----------|---------|
| TripoSR 1.0 | triposr | 1× A100 40GB | 8.0 |

---

## Runner Index

| Runner | Directory | Status | Protocol |
|--------|-----------|--------|----------|
| vllm | [`model-runners/vllm/`](model-runners/vllm/) | Production | LLM |
| u-omni | [`model-runners/u-omni/`](model-runners/u-omni/) | Development | LLM (native multimodal) |
| privacy-filter | [`model-runners/privacy-filter/`](model-runners/privacy-filter/) | Production | PII redaction |
| stable-audio-3 | [`model-runners/stable-audio-3/`](model-runners/stable-audio-3/) | Skeleton | Audio |
| comfyui | — | Planned | Image |
| kokoro-tts | — | Planned | Speech |
| whisper | — | Planned | Transcription |
| pika-h3 | — | Planned | Video + Audio |
| wan-video | [`model-runners/wan-video/`](model-runners/wan-video/) | Skeleton | Video |
| hunyuan-video | — | Planned | Video |
| cogvideo | — | Planned | Video |
| ltx-video | — | Planned | Video |
| ergo | — | Planned | LLM (coding/agentic) |
| triposr | — | Planned | 3D |
| mineru | — | Planned | Document |
| onnx | — | Planned | Edge inference |

---

## Shared Infrastructure

| Module | Path | Purpose |
|--------|------|---------|
| HMAC Auth | [`model-runners/safebox_auth.py`](model-runners/safebox_auth.py) | Strong canonical HMAC verification for all runners |
| Wire Protocol | [`docs/MODEL-RUNNER-API-SPEC.md`](docs/MODEL-RUNNER-API-SPEC.md) | Safebox runner API contract |
| Model Catalog | [`docs/MODEL-CATALOG.md`](docs/MODEL-CATALOG.md) | Full model details and benchmarks |
| U API Spec | [`docs/ulanguage-models-api.md`](docs/ulanguage-models-api.md) | Implementation spec for U runtime team |
