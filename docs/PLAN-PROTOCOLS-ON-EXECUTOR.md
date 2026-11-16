# Plan: Protocols and U Runners on the Executor

## The Insight

Protocols in Safebox define step-by-step workflows that make calls to model runners, HTTPS endpoints, SMTP servers, Web3 signers, and other external services. Capabilities constrain which domains and services a Protocol can reach. All egress from the inner Safebox is zero — it can only talk to the Executor via a private link. Therefore Protocol orchestration belongs on the Executor, where credentials and egress already live. Model runners stay on the inner Safebox, where the GPUs are.

This clarifies the two-box architecture into a clean split: the inner Safebox is **pure compute** (web apps + model inference, zero egress), and the Executor is **governed actions** (Protocol orchestration, credential injection, egress, governance).

## Before vs After

### Before (current)

```
Inner Safebox:
  - Web app containers (PHP/Qbix)
  - Model containers (vLLM, Whisper, ComfyUI)
  - Orchestrator (runs workflows, tools, sandbox)
  - Privileged process (holds master secret, makes Protocol calls)
  - System API (manages containers + makes Protocol calls)

Executor:
  - Per-org Console containers (governance UI)
  - Credential proxy
  - Egress proxy
  - Software Signer
  - safebox-keyd
```

Protocol calls from the inner Safebox are proxied through a generic egress pipe to the Executor, which forwards them as opaque HTTPS traffic.

### After (proposed)

```
Inner (Org) Safebox — pure compute, zero egress:
  - Web app containers (PHP/Qbix, respond to incoming HTTP/WebSocket)
  - Model containers (GPU inference — vLLM, Whisper, ComfyUI, U runners)
  - System API (container lifecycle only: spin up, install, snapshot, rollback)
  - No orchestrator, no privileged process, no Protocol execution

Executor Safebox — governed actions, Protocols, egress:
  - Per-org Protocol containers (U language runtime executing Protocol steps)
  - Per-org Console containers (governance UI, PHP/Qbix)
  - System Component (credential proxy + governance + Protocol dispatch)
  - Egress proxy (governed domain allowlist)
  - Software Signer (required M-of-N co-signer)
  - safebox-keyd (per-org key derivation)
```

### Call flow for a Protocol

```
Incoming request → Inner Safebox web app
  → "Execute Protocol X, step Y"
  → Sends structured request to Executor via private link (port 9443)
  → Executor System Component validates HMAC, checks Capability constraints
  → Dispatches to org's Protocol container (U runtime)
    → Step: call model → private link back to inner Safebox model container → result
    → Step: call HTTPS → Executor makes the call directly (has egress + credentials)
    → Step: send email → Executor makes the SMTP call directly
    → Step: sign transaction → Executor has signing keys, executes
  → Result flows back to inner Safebox web app
```

## What Changes

### Infrastructure repo

#### 1. EXECUTOR.md — rewrite the architecture section

**Current:** Executor is described as governance UI + credential proxy + egress.

**Change:** Add Protocol execution as a primary role. The Executor now has four categories of per-org containers:
- Console containers (PHP governance UI) — existing
- Protocol containers (U runtime executing Protocol workflows) — NEW
- The host services remain: System Component, egress proxy, Software Signer, safebox-keyd

New section: "Protocol Execution on the Executor" covering:
- Per-org U runtime containers in gVisor
- How Protocols call model runners on the inner Safebox via private link
- How Protocols call external services via the Executor's egress proxy
- Capability constraints enforced at both the Protocol container and the egress proxy (defense in depth)
- The `/protocols/*` API endpoints on the System Component

New API endpoints:
- `POST /protocols/execute` — execute a Protocol step (dispatches to org's U container)
- `POST /protocols/register` — register a Protocol definition for an org
- `GET /protocols/list` — list registered Protocols for an org
- `GET /protocols/status/<executionId>` — get execution status

#### 2. configuration.nix — add U runtime to the Executor image

**Current:** Has Docker+gVisor, PHP, Node.js, nginx.

**Change:** Add the U runtime binary to the package set. Protocol containers run the U binary, not PHP. The U runtime is installed from the Nix store (immutable, measured) just like everything else.

Add a comment block documenting the two container types per org:
- Console container: PHP-FPM (governance UI)
- Protocol container: U runtime (Protocol execution)

Both use the same `safebox-container` wrapper, same gVisor flags, same per-org isolation.

#### 3. SECURITY-HARDENING.md — update Executor Isolation section

**Current:** Describes per-org Console containers, credential proxy, "what if PHP is pwned."

**Change:** Extend to cover Protocol containers. Add:
- "What if a Protocol container is compromised" — attacker can execute Protocol steps as that org, but only within that org's Capability constraints, only through the System Component's API. Cannot reach other orgs, cannot bypass egress allowlist, cannot read credentials (injected at call time).
- Protocol containers have no direct network access (`icc: false`, no IP). They talk only to the System Component via their per-org socket.
- The U runtime in the Protocol container is on the verity root — same immutability guarantees.

#### 4. README.md — update two-box architecture diagram and description

**Current:** Inner Safebox has "Safebots Workflows" in its diagram. Outer Safebox has "Safebox Console (one Qbix app)".

**Change:**
- Remove "Safebots Workflows" from inner Safebox diagram (workflows = Protocols, which now run on Executor)
- Add "Protocol Execution (U runtime)" to outer Safebox diagram
- Update the text: inner Safebox is "pure compute" (web apps + model inference), Executor is "governed actions" (Protocols + governance + egress)
- Update "Why two boxes instead of one" to mention Protocol execution on the Executor

#### 5. PLAN-EXECUTOR-ISOLATION.md — update or supersede

**Current:** Describes the plan for per-org gVisor containers on the Executor, focused on Console PHP apps.

**Change:** Add Protocol containers to the plan. Update the "What each org gets" table to include both Console and Protocol containers. Update the "What happens if PHP is pwned" table to include "What happens if U runtime is pwned." Note that Protocol containers are separate from Console containers (separate blast radius).

#### 6. System API role clarification — inner Safebox

**Current:** `docker/system-protocol-api.js` and `config/managed-containers.json` describe the System API on the inner Safebox. It handles container lifecycle (start, stop, git, npm, composer, pip, model-load) and is the interface M-of-N auditors use.

**Change:** Add documentation clarifying that the System API on the inner Safebox is purely about the compute environment:
- Container lifecycle: create, start, stop, restart
- Software management: git, npm, composer, pip (governed by M-of-N)
- Model management: model-load, model-unload, cache-flush
- ZFS operations: snapshot, rollback
- It does NOT make external calls, does NOT hold Protocol logic, does NOT have egress

The inner Safebox's System API can also expose model inference endpoints to the Executor's Protocol containers via the private link. When a Protocol step says "call model X," the Executor's System Component sends the request to the inner Safebox's model container through the private link.

#### 7. CHANGES.md — add entry for this architectural change

New section documenting the Protocol-on-Executor split and what it changes.

#### 8. Safebox.md (aws/docs/) — clarify scope

**Current:** Describes the System Component's transport, identity model, and execution scopes.

**Change:** Add a note clarifying that this describes the inner Safebox's System Component, which handles compute-environment management. The Executor's System Component (same code, Console-mode configuration) additionally handles Protocol dispatch, credential proxy, and governance.

### Safenet repo

#### 9. Claims.js — extend `capabilities` to include Protocol types

**Current:** `safebox_identity` and `peer_announce` already have a `capabilities` array field (e.g., `["registry", "mirror", "git-receiver"]`).

**Change:** Define a richer capabilities vocabulary that includes Protocol types:
- Existing: `registry`, `mirror`, `git-receiver`
- New: `protocol:chat`, `protocol:speech`, `protocol:transcription`, `protocol:image`, `protocol:video`, `protocol:3d`, `protocol:code`, `protocol:custom:<name>`
- New: `model:llm`, `model:vision`, `model:audio`, `model:embedding`
- New: `executor` (this box runs an Executor with Protocol execution)

The `capabilities` field on `safebox_identity` and `peer_announce` already accepts string arrays, so this is purely a vocabulary extension, not a schema change.

#### 10. SafenetNode.js — add Protocol routing endpoints

**Current:** Routes under `/safenet/v1/` for registry, publishing, attestation, gossip, payments, transparency, content, audit.

**Change:** Add Protocol-related routes:
- `GET /safenet/v1/protocols/<safeboxUri>` — list Protocols available on a Safebox (from its capabilities)
- `POST /safenet/v1/protocols/route` — find a Safebox that can execute a given Protocol type (routing query)

This is lightweight — Safenet doesn't execute Protocols, it just advertises which boxes can. The actual execution goes directly to the Executor's API.

#### 11. Discovery.js — route Protocol requests by capability

**Current:** Peers are tracked by URI, endpoint, trust level, and Bloom filter state.

**Change:** Also track each peer's declared capabilities (from `peer_announce` claims). When a Protocol routing query comes in ("I need a box that can run protocol:chat"), Discovery filters the peer set by capability.

#### 12. README.md (Safenet) — update architecture description

**Current:** Describes Safenet as "trust, registry, package distribution."

**Change:** Add a section on Protocol routing: Safenet advertises which Safeboxes can execute which Protocols, and routes requests to the right Executor. This connects to the metering/Safebux system — Protocol execution is a metered service.

Update the "How Safenet Fits In" diagram to show the Executor's Protocol execution role.

#### 13. PROTOCOL.md (Safenet) — add Protocol routing section

**Current:** 13 sections covering identity, registry, publishing, gossip, payments, etc.

**Change:** Add a section (§14) on Protocol capability advertisement and routing:
- How Executors advertise their Protocol capabilities via `peer_announce`
- How clients find an Executor for a given Protocol type
- How metering works for Protocol execution (Safebux per step or per token)

### Documentation cross-links

#### 14. docs/CREDENTIAL-SOURCE.md — add note about Executor context

The credential source abstraction is most relevant on the Executor, where Protocols need credentials injected at call time. Add a paragraph noting that the primary consumer of credential sources is the Executor's System Component, which decrypts and injects credentials during Protocol step execution.

#### 15. docs/ARCHITECTURE.md — update if it exists with high-level view

Check if this doc exists and needs updating with the Protocol-on-Executor model.

## What Does NOT Change

- **Inner Safebox container isolation** — per-tenant containers, per-container HMAC keys, gVisor, `safebox-container` wrapper. All unchanged.
- **Model runner architecture** — vLLM, Whisper, ComfyUI, U runners for inference stay on the inner Safebox where GPUs are. The U-language Models API spec (`ulanguage-models-api.md`, `U-GPU-AND-CACHING-SPEC.md`) is unchanged — those describe the inference U binary, not Protocol orchestration.
- **Software Signer** — already isolated, no changes.
- **Egress proxy** — already domain-based allowlist, no changes to mechanism (but now explicitly serves Protocol steps too).
- **Safecloud** — no changes. Archive format, git-remote-safecloud, encrypted chunk storage all stay the same.
- **OCP claim wire format** — no changes to the claim structure or signing.
- **Inductive Security model** — P(0) is still the frozen Nix image, P(n)→P(n+1) is still M-of-N with Software Signer.

## Implementation Order

1. **Documentation first** — update EXECUTOR.md, SECURITY-HARDENING.md, README.md, PLAN-EXECUTOR-ISOLATION.md to describe the new architecture
2. **Safenet capabilities vocabulary** — extend Claims.js capabilities, add routing endpoints to SafenetNode.js, update Discovery.js
3. **Safenet README and PROTOCOL.md** — document Protocol routing
4. **configuration.nix** — add U runtime to Executor package set, document two container types
5. **CHANGES.md** — document everything
6. **Cross-link** — CREDENTIAL-SOURCE.md, Safebox.md, ARCHITECTURE.md

## Key Design Questions (resolved)

**Q: Do Protocol containers and Console containers share a per-org container?**
A: No. Separate containers, separate blast radius. A compromised Console (PHP) cannot reach the Protocol runtime, and vice versa. Both have per-org HMAC keys and sockets, but they are different containers.

**Q: Does the U runtime for Protocol execution need GPUs?**
A: No. The Protocol U runtime is orchestration logic — it runs Protocol steps, which may include "call model X" (routed to the inner Safebox's GPU containers via private link). The Protocol U runtime itself is lightweight CPU-only code. GPU inference happens on the inner Safebox.

**Q: Can Protocols call models on other Safeboxes (not just the local inner Safebox)?**
A: Yes. If the local inner Safebox doesn't have the needed model, the Protocol step can be routed via Safenet to another Safebox's Executor that does. The e2e encrypted inter-Safebox channel handles this. This is the "model as streaming content" model — the Executor uses Safecloud-delivered keys to access model inference on any attested Safebox.

**Q: How does Safenet metering work for Protocol execution?**
A: Each Protocol step that uses a metered resource (model inference, external API call) generates a Safebux payment claim. The Executor's System Component records these. Settlement is the same as package payments — off-chain accumulation with optional on-chain redemption via the OpenClaiming EVM contract.

**Q: What about the orchestrator/privileged-process split on the inner Safebox (CHANGES.md §9)?**
A: The privileged process concept moves to the Executor. The inner Safebox no longer needs a privileged process for Protocol calls — those are on the Executor now. The inner Safebox's System API is purely container lifecycle management, with no credential handling beyond the per-container HMAC keys it already has. The orchestrator on the inner Safebox becomes a thin request forwarder: it receives "execute Protocol X" from the web app and sends it to the Executor via the private link.

## Transparent Auth-Rewriting Proxy (app.json Migration)

### The problem

Existing PHP web apps (Qbix apps, any PHP app) have `app.json` with real API keys for Telegram, Facebook, Stripe, SMTP, Web3, etc. The app code uses these keys to make outbound API calls and to verify incoming webhooks (HMAC signatures). Moving to the Executor model should not require rewriting every app.

### The insight

The payloads in all these protocols (Telegram Bot API, Facebook Graph API, Stripe API, SMTP, webhook bodies) are plaintext. The secrets are used only to compute auth tokens, HMAC signatures, or bearer headers *over* the plaintext payload. The Executor can transparently rewrite the auth envelope without touching the payload.

### How it works

**The keys in `app.json` become bearer tokens** — handles that map to real credentials stored (encrypted) on the Executor. The PHP app doesn't know the difference. It uses the bearer token exactly as it would use the real key.

**Outbound calls — transparent interception:**

```
PHP app (inner Safebox)
  → Calls api.telegram.org/bot{BEARER_TOKEN}/sendMessage with payload
  → Inner Safebox intercepts (iptables DNAT or /etc/hosts → local proxy)
  → Local proxy sends to Executor via private link:
      { bearer: "BEARER_TOKEN", dest: "api.telegram.org", method: "sendMessage", payload: ... }
  → Executor looks up BEARER_TOKEN → finds real bot token
  → Rewrites URL: api.telegram.org/bot{REAL_TOKEN}/sendMessage
  → Recomputes any HMAC/signature over the same payload using real key
  → Makes the actual call to Telegram
  → Returns response to PHP app (unchanged)
```

The payload is byte-for-byte identical. Only the auth envelope changes.

**Inbound webhooks — transparent re-signing:**

```
Telegram → sends webhook to Executor (the setWebhook URL points here)
  → Executor verifies Telegram's HMAC using real bot token over the payload
  → Executor re-signs the same payload with the org's bearer key (HMAC)
  → Forwards to inner Safebox web app via private link
  → PHP app verifies using bearer key from app.json
  → Same hash_hmac() call, same algorithm, same payload, different key
```

The PHP app's `Telegram::verifyData()` works unchanged — it computes `hash_hmac('sha256', $data, $bearerKey)` and it matches, because the Executor signed with that same bearer key.

**This works for every common API pattern:**

| Service | Outbound auth | Inbound webhook verification | Executor action |
|---------|--------------|------------------------------|-----------------|
| Telegram Bot API | Token in URL path | HMAC-SHA-256 of payload | Swap token in URL, re-sign webhook |
| Facebook Graph API | Bearer token header + `appsecret_proof` | `X-Hub-Signature-256` (HMAC) | Swap bearer + recompute proof, re-sign webhook |
| Stripe API | Bearer token header | `Stripe-Signature` (HMAC) | Swap bearer, re-sign webhook |
| SMTP (SendGrid, SES) | AUTH PLAIN/LOGIN | N/A (no webhooks to verify) | Swap SMTP credentials |
| Web3 (Ethereum) | Transaction signature (ECDSA) | N/A | Sign transaction with real key |
| Generic HTTPS API | Bearer/API-key header | Varies | Swap auth header |

### No app code changes required

For Qbix apps inside a Safebox: zero code changes. The interception is at the OS level (iptables/hosts). The `app.json` keys are bearer tokens. Everything works.

For Qbix apps on external machines: a config-level change. Override `Q_Utils::sendEmail()`, `Telegram_Bot::api()`, etc. to route through the Executor's HTTPS API. The Qbix Platform already has these abstraction points — the override is in `local/app.json`, not in code.

For non-Qbix PHP apps: a composer package (`safebots/credential-proxy`) that provides Guzzle middleware to intercept outbound HTTPS and route through the Executor. Install the package, set the Executor endpoint + bearer token in `.env`, move real API keys to the Executor's Console UI.

### Three deployment tiers

**Tier 1 — Inside a Safebox (strongest):** iptables DNAT intercepts all outbound HTTPS/SMTP at the kernel level. The PHP app literally cannot reach the real API endpoint. Webhooks are routed through the Executor. Zero code changes.

**Tier 2 — Qbix apps anywhere:** PHP userland config override. `Q_Utils::sendEmail()` routes through the Executor. `Telegram_Bot::api()` routes through the Executor. Config change in `local/app.json`, not code.

**Tier 3 — Any PHP app anywhere:** Composer package with Guzzle middleware. The app's HTTP client is wrapped to route through the Executor. The real API keys live on the Executor; the app has only bearer tokens.

### Bearer keys as lightweight governance

The bearer token in `app.json` is the simplest authorization layer:

- Executor Console registers: "org-alpha's Telegram bearer token X maps to real bot token Y, allowed actions: sendMessage, no deleteMessage without M-of-N"
- PHP app sends a Telegram API call with bearer token X
- Executor checks: is this action within the policy for token X? If yes, swap in real key Y and execute. If no, reject.

For routine operations (send message, charge a card, send email), the bearer token is sufficient. For high-value operations (delete data, transfer funds, change settings), the Executor can require M-of-N signatures. The policy is per-bearer-token, configured in the Console UI.

### What this adds to the plan

**Infrastructure repo:**
- EXECUTOR.md: new section "Transparent Auth-Rewriting Proxy" describing the interception model, bearer-key mapping, webhook re-signing
- EXECUTOR.md: new API endpoints for bearer-key registration and management (`/credentials/register-bearer`, `/credentials/map`)
- configuration.nix: the auth-rewriting proxy runs as part of the egress proxy service (same process, extended to handle credential swapping)
- SECURITY-HARDENING.md: add to Executor Isolation section — the auth-rewriting proxy never stores plaintext credentials in memory longer than the duration of one API call
- README.md: mention the migration path from `app.json` to bearer keys

**Safenet repo:**
- README.md: mention that Executors can serve as credential proxies for external PHP apps (the SaaS tier)
- PROTOCOL.md: note that metered Protocol execution includes auth-proxied API calls
