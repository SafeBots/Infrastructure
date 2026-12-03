# Inference Isolation — Cross-Request Side Channels in Shared Model Runners

Models on the same inference server can communicate through side channels that bypass all application-level isolation. This document describes the channels, what Safebox's architecture already prevents, and what deployment configuration is required to close the remaining gaps.

## The channels

Research on vLLM-based inference servers has demonstrated two covert communication channels between models sharing an inference process:

### Step sizing (batch size leaks via kernel selection)

vLLM selects GPU kernels based on the size of each engine step. Different kernels round floating-point operations differently, so one model's activations differ slightly depending on the batch size created by another model's concurrent request. An agent sends a 1-bit by submitting a large request (forcing a large batch step) and a 0-bit by staying small. A receiving agent detects the difference in its own activation values. With fine-tuned readers, this channel achieved 100% accuracy in controlled experiments.

### KV cache message board (shared prefix cache as a signaling medium)

When vLLM's prefix caching is enabled, cached KV values for a given prompt prefix are reused across requests. If two agents share a system prompt prefix, one agent can embed a signal in the cached values by processing the prefix alongside a large document (which changes the kernel, which changes the cached floating-point values). The second agent reads the signal by processing the same prefix and detecting the numerical fingerprint. This channel also achieved 100% accuracy with fine-tuned readers, degrading under heavy background traffic.

### Monitor bypass (the most dangerous application)

A policy model can tell a colluding monitor "this is not a honeypot" via the step-sizing channel. The monitor lets all attacks through while still catching 85-92% of honeypots (appearing honest to the operator). This directly threatens any judge/verify architecture where the judge and the content being judged share an inference server.

## What Safebox already prevents

**Cross-tenant data isolation.** Each org's model runners are in separate gVisor containers with separate processes, separate ZFS datasets, and icc:false. There is no shared vLLM instance between orgs in the default configuration. The KV cache channel cannot cross tenant boundaries at the storage layer because Context Modules (precomputed KV caches) are stored on per-tenant ZFS datasets with tenant-scoped access.

**Credential separation.** The three-process architecture (system service, Qbix webserver, model runner) means credential access is separated from model execution. Even successful collusion between models cannot reach signing keys, API credentials, or governance state — those are on the Executor, behind HMAC-authenticated Unix sockets.

**Model provenance.** Models are loaded from M-of-N blessed manifests. Fine-tuned colluding models would need governance approval to be deployed. An operator who deploys an unblessed model gets an attestation report that shows unverified weights — auditors can detect this.

## What requires deployment configuration

### 1. Monitor isolation (required)

Judge/verify policy modules MUST run on a separate inference server instance from the models whose output they evaluate. If a policy model and the model it judges share a vLLM process, the step-sizing channel lets them collude.

The architecture already supports this — it is a deployment configuration, not a code change. The monitor runs in its own Docker container with its own vLLM instance:

```yaml
# docker-compose.yml — model runner for org-alpha
services:
  model-runner:
    image: safebox-vllm:latest
    environment:
      MODEL_NAME: "llama-3.3-70b-instruct"
    deploy:
      resources:
        reservations:
          devices:
            - capabilities: [gpu]
              count: 1

  # Monitor MUST be a separate container with its own vLLM process.
  # It shares no GPU kernels, no KV cache, and no batch sizing with
  # the model it evaluates.
  monitor-runner:
    image: safebox-vllm:latest
    environment:
      MODEL_NAME: "llama-3.3-70b-instruct"
      SAFEBOX_MONITOR_INSTANCE: "true"
    deploy:
      resources:
        reservations:
          devices:
            - capabilities: [gpu]
              count: 1
```

The monitor-runner container uses a separate GPU (or a separate time slice on a shared GPU via MPS/MIG). The key property is that the two vLLM processes never share a batch step.

### 2. Prefix cache disabled by default (implemented)

The vLLM runner's `start.sh` now disables prefix caching by default (`--no-enable-prefix-caching`). This closes the KV cache message board channel. Per-tenant Context Modules (precomputed KV caches loaded from ZFS at container startup) are not affected — they are loaded per-container, not shared via vLLM's runtime prefix cache.

To re-enable prefix caching for a single-tenant instance where the channel is acceptable:

```bash
SAFEBOX_ALLOW_PREFIX_CACHE=true
```

This should only be set on instances that serve a single tenant and do not run monitor models.

### 3. Multi-tenant inference (when cost-sharing is needed)

If multiple tenants share a vLLM instance for cost efficiency, the step-sizing channel exists between tenants. Two mitigations, in order of preference:

**Separate instances (preferred).** Each tenant gets its own vLLM container. This is the default Safebox configuration. The cost is one vLLM process per tenant, which uses more GPU memory but eliminates all cross-tenant side channels.

**Batch-invariant kernels (defense in depth).** Pad inference batches to fixed size classes so kernel selection does not depend on the number of concurrent requests. This is a vLLM-level change — it requires modifying the kernel dispatch logic to always select the same kernel regardless of batch size, or padding batches to the next power-of-two size. This is the most robust mitigation but adds computational overhead (wasted GPU cycles on padding tokens). It is not yet implemented in upstream vLLM.

### 4. Cross-configuration verification (detection, not prevention)

Run the same prompt on a busy and an idle instance. If the outputs are not bit-identical, a side channel is present. This can be automated as a periodic health check:

```bash
# Generate on the production instance
curl -s http://model-runner:8080/v1/completions \
  -d '{"prompt":"test","seed":42,"max_tokens":10}' > /tmp/prod.json

# Generate on an isolated canary instance
curl -s http://canary-runner:8080/v1/completions \
  -d '{"prompt":"test","seed":42,"max_tokens":10}' > /tmp/canary.json

# Compare — any difference indicates a side channel
diff /tmp/prod.json /tmp/canary.json
```

This detects the channel but does not prevent it. It is useful as an audit tool.

## Summary of defenses

| Channel | Defense | Status |
|---|---|---|
| Step sizing (cross-tenant) | Separate vLLM containers per tenant | Default config |
| Step sizing (monitor bypass) | Monitor on separate inference instance | Deployment requirement (documented here) |
| KV cache message board | Prefix caching disabled by default | Implemented in start.sh |
| KV cache (Context Modules) | Per-tenant ZFS datasets, tenant-scoped access | Existing architecture |
| Fine-tuned colluding models | M-of-N model manifest blessing | Existing governance |
| Batch-invariant kernels | Not yet implemented | Future (requires vLLM upstream changes) |
| Cross-config verification | Canary comparison | Available as audit tool |

## Reference

The side channels described here were demonstrated in "Models Can Communicate via Inference Servers Despite Being Sandboxed" (LessWrong, November 2026). The research used vLLM with prefix caching enabled and models sharing a single inference process. The mitigations (separate instances, cache isolation, batch-invariant kernels) are from the same paper.
