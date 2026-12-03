# Deterministic Inference for Verifiable Verdicts

Future capability for the Inspector LLM interpretation layer, incident response forensics, and any Safebox component that needs independently verifiable AI-generated decisions.

## Problem

Several Safebox components produce verdicts that must be reproducible:

- **Inspector** — the 10 mechanical checks are already deterministic (string comparison, file hashes, process lists). The planned LLM interpretation layer, which reasons over mechanical check outputs to produce a human-readable verdict, is not.
- **Incident response** — the forensic Safebox runs a pinned model over a filesystem diff to produce a clean/malicious verdict with a contamination timestamp. The verdict drives auto-suspension and auditor blacklisting. It must be auditable.
- **Auditor accountability** — a blacklisted auditor should be able to challenge a verdict. That requires re-running the same inference and getting the same answer.

Standard GPU inference is nondeterministic. Floating-point matmul accumulation order varies with GPU thread scheduling. Two runs of the same model on the same prompt can produce different tokens at low-confidence decision boundaries.

## Two Tiers

### Tier 1: Seeded PRNG + Majority Vote (available now)

Fix the random seed, pin the model weights and prompt, use greedy decoding or seeded top-k/top-p. On the same hardware, 95%+ of tokens are identical across runs. For the remaining tokens (where top logits are within floating-point rounding distance), run inference N times (N=3 is sufficient) and take the majority token at each position.

**Cost:** 3× inference compute per verdict. For a 4B-parameter model on a short Inspector prompt (~500 input tokens, ~200 output tokens), that's roughly 3 seconds on a modern GPU or 15 seconds on CPU. Negligible for infrequent security verdicts.

**Verification model:** The attestation signs all N raw outputs plus the majority-voted result. A verifier on the same hardware class re-runs the 3 inferences and confirms the vote. A verifier on different hardware checks only that the signed vote was computed correctly from the signed raw outputs — weaker but still useful.

**Limitations:** Reproducible on the same GPU model and driver version. Not reproducible across GPU architectures (A100 vs H100 vs AMD MI300) or across GPU vs CPU. The "same hardware" requirement means the verifier needs access to the same instance type, which is available (same AWS Nitro instance family) but not universal.

### Tier 2: Integer-Only Fixed-Point Inference (future)

Replace floating-point matmul with fixed-point integer arithmetic. No IEEE 754 rounding, no accumulation-order dependence. The output is a pure function of the model weights (as integer arrays), the prompt bytes, and the sampling parameters. Bit-exact across any architecture — x86, ARM, WASM, big-endian, 32-bit.

**What exists today:** [Detra](https://github.com/ad-si/Detra) — a Rust engine implementing this approach for Qwen3.5 models (0.8B/2B/4B). ISC license. Verified across native, Rosetta, WASM, and big-endian builds. Very early stage (26 commits as of Dec 2026).

**Cost tradeoff vs standard GPU inference:**

| Dimension | Standard GPU | Tier 1 (seeded + vote) | Tier 2 (integer-only) |
|---|---|---|---|
| Hardware | GPU (A100/H100) | Same GPU, 3 runs | CPU only (no GPU) |
| Prompt processing | 1× | 3× | 65–90× slower than GPU |
| Token generation | 1× | 3× | 3–5× slower than GPU |
| A 500-token prompt, 200-token output on 4B model | ~1s on GPU | ~3s on GPU | ~60–90s on CPU |
| Cross-architecture reproducibility | No | Same GPU family only | Yes, any architecture |
| Model support | Any GGUF/safetensors | Any | Qwen3.5 only (today) |
| Tool use | Yes | Yes | No (today) |
| Verification strength | None | Same-hardware replay | Universal replay |

**When Tier 2 becomes worth it:** When a third party who does not have access to the same AWS instance type needs to independently verify a verdict. That could be an auditor running on their own hardware, a court requiring reproducible evidence, or a multi-vendor attestation setup where different TEE vendors need to agree on a verdict.

**When Tier 1 is sufficient:** When verification stays within the Safebox fleet — same instance family, same AMI, same GPU driver. The majority-vote output is reproducible by any Safebox on the same hardware class, and the signed raw outputs let anyone verify the vote was computed correctly.

## Integration Points

### Inspector LLM Layer

The Inspector currently runs 10 mechanical checks that return boolean pass/fail. The planned LLM interpretation layer takes the check results as input and produces a structured assessment: which failures are correlated, what attack pattern they suggest, recommended response.

With Tier 1: pin the model (e.g. Qwen3.5-4B quantized), fix the seed, run 3 inferences, majority-vote the output. Sign all 4 artifacts (3 raw + 1 voted) with the Executor's attestation key. Store in the governance transparency log.

With Tier 2: run once, sign the output. Any party with the model file can re-derive the exact output.

### Incident Response Forensics

The forensic Safebox receives an encrypted evidence package (frozen container filesystem diff) and runs a pinned model to produce a verdict. The verdict includes: clean/malicious classification, contamination timestamp, affected files, confidence assessment.

Same approach — Tier 1 now, Tier 2 when available. The verdict and all inputs (evidence hash, model hash, prompt hash, seed) are recorded in the transparency log.

### Governance Proposal Justification

When the self-patching pipeline submits a `patch_deploy` governance proposal, the finding narrative is generated by the Grokers auditor/exploiter agents. Making the narrative reproducible lets signers verify that the finding is genuine by re-running the analysis, rather than trusting the Executor's claim.

This is a stretch goal — the Grokers agents use tool calling (which Tier 2 engines don't support today) and multi-turn conversation (which makes determinism harder). Tier 1 majority-vote is the realistic path here.

## Implementation Sequence

1. **Now:** Inspector mechanical checks are already deterministic. No LLM layer needed yet.
2. **Near-term:** When adding the LLM interpretation layer, implement Tier 1 (seeded + majority-of-3). Store signed outputs in transparency log.
3. **Medium-term:** When a mature integer-only engine supports the model sizes and features needed (tool use, 7B+ parameters), evaluate Tier 2 for the Inspector and forensic verdict paths.
4. **Long-term:** If regulatory or multi-vendor requirements demand cross-architecture reproducibility, adopt Tier 2 as the default for all verdict-generating inference.

## Open Questions

- Acceptable false-negative rate for incident response verdicts when majority-vote disagrees (2 say clean, 1 says malicious). Current plan: treat any malicious vote as grounds for human review, not auto-suspension.
- Whether the transparency log should store full raw outputs or just their hashes (storage vs auditability tradeoff).
- Model selection for verdict inference — smaller models (2B–4B) are faster and more likely to be supported by integer engines, but less capable. The mechanical checks do the heavy lifting; the LLM layer is interpretation, not detection.
- Whether to require same-GPU-family reproducibility as a deployment constraint (pin instance type in the AMI) or accept hash-of-outputs as sufficient proof.
