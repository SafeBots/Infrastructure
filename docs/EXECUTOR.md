# Executor: The Outer Safebox

The Executor is the outer Safebox in the two-box architecture. It serves five roles: Protocol execution (U language runtime for governed workflows), credential proxy (secrets never enter app containers), egress gateway (governed domain allowlist), governance UI (per-org Console apps), and key custody (TPM-sealed, HKDF-derived per-org keys). The inner Safebox (web apps, model inference) has zero direct internet access and reaches the outside world only through the Executor.

This document covers the Executor's internal architecture, Protocol execution, the transparent auth-rewriting proxy, per-org isolation, the credential proxy API, and org key encryption at rest. For the inner Safebox's architecture, see the main [README.md](../README.md). For the full hardening analysis, see [SECURITY-HARDENING.md](SECURITY-HARDENING.md).

---

## Two-box recap

```
┌──────────────────────────────────────────────────────────┐
│  EXECUTOR (outer Safebox)                                │
│  Frozen Nix image — open source — attested by TPM        │
│                                                          │
│  Per-org Protocol containers (U runtime)                 │
│  Per-org Console containers (governance UI, PHP)         │
│  System Component (credential proxy, governance,         │
│                    Protocol dispatch)                     │
│  Auth-Rewriting Proxy (bearer → real credentials)        │
│  Software Signer (required M-of-N co-signer)             │
│  Egress Proxy (governed domain allowlist)                 │
│  safebox-keyd (per-org key derivation from TPM master)   │
│                         │                                │
│            private link (port 9443)                       │
│                         │                                │
│  ┌──────────────────────┴─────────────────────────────┐  │
│  │  INNER SAFEBOX                                     │  │
│  │  N web apps (PHP/Qbix), model inference (GPU)      │  │
│  │  Zero direct internet egress                       │  │
│  └────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────┘
```

The Executor owns trust and governs all external actions. The inner Safebox owns compute: web apps respond to incoming HTTP/WebSocket requests, model containers run GPU inference, and the System API manages container lifecycle. The boundary between them is a private network link on port 9443 — no shared filesystem, no shared process space, no shared Docker daemon.

---

## Protocol execution

Protocols define step-by-step workflows that make calls to model runners, HTTPS endpoints, SMTP servers, Web3 signers, and other services. Capabilities constrain which domains and services a Protocol can reach. Because all egress from the inner Safebox is zero, Protocol orchestration runs on the Executor — where credentials, egress, and governance already live.

### How a Protocol runs

```
Inner Safebox web app
  → "Execute Protocol X with params Y"
  → Sends structured request to Executor via private link (port 9443)
  → Executor System Component validates HMAC, checks Capability constraints
  → Dispatches to the org's Protocol container (U language runtime)
    → Step: call model → private link back to inner Safebox model container → result
    → Step: call HTTPS API → Executor makes the call (has egress + injects credentials)
    → Step: send email → Executor makes the SMTP call
    → Step: sign Web3 transaction → Executor signs with org's key
  → Result flows back to inner Safebox web app
```

Each org gets its own Protocol container — a gVisor-sandboxed container running the U language runtime. The U binary is on the Nix store (immutable, measured by TPM). Protocol definitions are org-specific, stored in the org's ZFS dataset, and governed by M-of-N.

Model inference stays on the inner Safebox where the GPUs are. When a Protocol step says "call model X," the Executor's System Component sends the inference request to the inner Safebox's model container through the private link. The Protocol container never touches GPU memory or model weights.

### Capability constraints (defense in depth)

Capabilities are enforced at two layers:

1. **Protocol container** — the U runtime checks the Protocol's declared Capability before executing a step. A Protocol with Capability `{domains: ["api.stripe.com"], actions: ["charges.create"]}` cannot call `api.telegram.org`.
2. **Egress proxy** — the domain allowlist is the network-level backstop. Even if a Protocol container is compromised and sends a raw request, the egress proxy drops it if the domain isn't on the allowlist.

### Protocol API endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/protocols/execute` | Execute a Protocol step. The System Component validates the request, dispatches to the org's U container, and returns the result. |
| `POST` | `/protocols/register` | Register or update a Protocol definition for an org (M-of-N governed). |
| `GET` | `/protocols/list` | List registered Protocols for this org. |
| `GET` | `/protocols/status/<executionId>` | Get execution status for a running or completed Protocol. |

---

## Transparent auth-rewriting proxy

Existing PHP web apps have `app.json` with API keys for Telegram, Stripe, Facebook, SMTP, Web3, etc. The Executor provides a zero-code-change migration path: the keys in `app.json` become bearer tokens — handles that map to real credentials stored (encrypted) on the Executor. The Executor transparently rewrites the auth envelope on every request, leaving the payload untouched.

### Why this works

The payloads in all common API protocols (Telegram Bot API, Facebook Graph API, Stripe API, SMTP, webhook bodies) are plaintext. Secrets are used only to compute auth tokens, HMAC signatures, or bearer headers *over* the plaintext. The Executor rewrites auth without touching the payload.

### Outbound calls

```
PHP app (inner Safebox)
  → Calls api.telegram.org/bot{BEARER_TOKEN}/sendMessage with payload
  → Inner Safebox intercepts (iptables DNAT → local proxy)
  → Local proxy sends to Executor via private link:
      { bearer: "BEARER_TOKEN", dest: "api.telegram.org",
        method: "sendMessage", payload: <unchanged> }
  → Executor maps BEARER_TOKEN → real bot token
  → Rewrites URL: api.telegram.org/bot{REAL_TOKEN}/sendMessage
  → Recomputes any HMAC/signature over the same payload using real key
  → Makes the actual call to Telegram
  → Returns response to PHP app (unchanged)
```

### Inbound webhooks

```
Telegram → sends webhook to Executor (setWebhook URL points here)
  → Executor verifies Telegram's HMAC using real bot token
  → Executor re-signs the same payload with the org's bearer key
  → Forwards to inner Safebox web app via private link
  → PHP app calls hash_hmac() with bearer key from app.json — matches
```

The PHP app's `verifyData()` works unchanged. Same `hash_hmac()` call, same algorithm, same payload — the only difference is which key, and the bearer key is what's in `app.json`.

### Coverage

| Service | Outbound auth | Inbound webhook | Executor action |
|---------|--------------|-----------------|-----------------|
| Telegram Bot API | Token in URL path | HMAC-SHA-256 | Swap token in URL, re-sign webhook |
| Facebook Graph API | Bearer header + `appsecret_proof` | `X-Hub-Signature-256` | Swap bearer + recompute proof, re-sign webhook |
| Stripe API | Bearer header | `Stripe-Signature` | Swap bearer, re-sign webhook |
| SMTP (SendGrid, SES) | AUTH credentials | N/A | Swap SMTP credentials |
| Web3 (Ethereum) | Transaction signature | N/A | Sign transaction with real key |
| Generic HTTPS API | Bearer/API-key header | Varies | Swap auth header, re-sign if needed |

### Bearer keys as lightweight governance

Each bearer token has a policy configured in the Console UI:

- Which service and actions are allowed (Capability enforcement at the credential level)
- Rate limits (max calls per minute/hour)
- Value limits (max charge amount for payment APIs)
- Whether high-value operations require M-of-N approval

Routine operations (send message, charge $10) execute immediately. High-value operations (refund $500, delete data, transfer funds) can be held for M-of-N approval.

### Three deployment tiers

**Tier 1 — Inside a Safebox (strongest):** iptables DNAT intercepts all outbound HTTPS/SMTP at the kernel level. The PHP app cannot reach real API endpoints. Webhooks route through the Executor. Zero code changes.

**Tier 2 — Qbix apps on external machines:** PHP userland config override. `Q_Utils::sendEmail()`, `Telegram_Bot::api()`, etc. route through the Executor's HTTPS API. Config change in `local/app.json`, not code changes.

**Tier 3 — Any PHP app anywhere:** A composer package (`safebots/credential-proxy`) provides Guzzle middleware to intercept outbound HTTPS. Install the package, set Executor endpoint + bearer token in `.env`, move real API keys to the Executor's Console UI.

### Auth-rewriting proxy API

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/credentials/register-bearer` | Register a bearer token mapped to a real credential, with a Capability policy. |
| `POST` | `/credentials/use` | Make an API call with injected credentials (existing endpoint, now also serves auth-rewriting). |
| `GET` | `/credentials/list` | List stored credential names and their bearer token mappings (not values). |
| `DELETE` | `/credentials/remove` | Delete a stored credential and its bearer mapping. |
| `POST` | `/credentials/store` | Store a new encrypted credential. |
| `POST` | `/webhooks/verify` | Verify an incoming webhook using a stored credential and re-sign with the bearer key. |

---

## Per-org container isolation

Every organization on the Executor gets two gVisor-sandboxed Docker containers: a Console container (PHP governance UI) and a Protocol container (U runtime for Protocol execution). The isolation model is identical to the inner Safebox's per-tenant containers — same wrapper, same flags, same enforcement.

### What each org gets

| Resource | Console container | Protocol container |
|----------|------------------|-------------------|
| **Runtime** | PHP-FPM (Qbix Console app) | U language binary |
| **Purpose** | Governance UI, bearer-key management | Protocol step execution |
| **gVisor** | Yes (`safebox-container` wrapper) | Yes (same wrapper, same flags) |
| **UID range** | Unique (userns-remap) | Unique (separate from Console) |
| **ZFS dataset** | `/safebox-pool/console/<orgId>/` | `/safebox-pool/protocols/<orgId>/` |
| **HMAC key** | Per-org, HKDF-derived | Per-org, HKDF-derived (different info string) |
| **Unix socket** | `/run/safebox/console/<orgId>.sock` | `/run/safebox/protocols/<orgId>.sock` |
| **Network** | None (`icc: false`) | None (`icc: false`) |

### Why separate containers

A compromised Console (PHP RCE) cannot reach the Protocol runtime. A compromised Protocol container cannot reach the Console. Both can only talk to the System Component via their respective per-org sockets, and the System Component enforces per-socket action allowlists. The blast radius of any compromise is one container type for one org.

### What an org's containers cannot see

- Any other org's containers, data, sockets, or keys
- The host filesystem (gVisor sandbox)
- The TPM, the signing key, the HMAC master (host-only processes)
- The egress proxy, the Software Signer (separate host processes, separate UIDs)
- The network (no IP connectivity from inside any container)
- Each other (Console and Protocol containers are separate, `icc: false`)

---

## Credential proxy: containers never touch secrets

Both Console and Protocol containers need to make API calls that require credentials. Neither has access to the credentials. The System Component injects credentials at call time:

```
Container (inside gVisor)              System Component (on host)
────────────────────────                ─────────────────────────
POST /credentials/use                  Verify HMAC (org's key)
{                                      Look up org's credential
  "service": "aws-ec2",               Decrypt with org's derived key
  "action": "RunInstances",           Inject credential into API call
  "params": { ... }                   Make the call
}                                      Return result (no credential)
  ←── { "status": "ok",
        "data": { "InstanceId": ... } }
```

The credential enters the System Component's memory for the duration of the API call and is never sent to the container.

### If a container is compromised

| Attack | Console (PHP) | Protocol (U runtime) |
|--------|--------------|---------------------|
| Read credentials | Cannot — credentials are on the host, encrypted, decrypted only during API call | Same |
| Access other orgs | Cannot — separate containers, `icc: false` | Same |
| Reach host kernel | Cannot — gVisor intercepts all syscalls | Same |
| Persist a backdoor | Cannot — read-only container + frozen Nix image | Same |
| Bypass egress allowlist | Cannot — no network from the container | Same |
| Forge requests as this org | Yes, limited to Console-allowed operations | Yes, limited to Protocol-allowed operations |
| Reach the other container type | Cannot — separate containers, separate sockets | Same |

---

## Org key encryption at rest

Org credentials (API keys, OAuth tokens, cloud IAM credentials, bearer-to-real-key mappings) are encrypted at rest and decrypted only at the moment of use. Credential decryption requires cooperation between the Executor and the Org Safebox — neither can decrypt alone. See `SAFEBOXES-PLAN.md` § "Two-Party Credential Decryption" for the full design.

### Key hierarchy

```
Executor: TPM-sealed master seed (32 bytes)
  │
  ├── HKDF(master, "safebox-org-alpha-executor-v1") → executor share for org-alpha
  ├── HKDF(master, "safebox-org-beta-executor-v1")  → executor share for org-beta
  └── HKDF(master, "safebox-console-operator-v1")   → operator's key

Org Safebox: TPM-sealed org seed (32 bytes, separate TPM)
  │
  └── HKDF(orgSeed, "safebox-org-alpha-share-v1")   → org share for org-alpha

Per-request credential key (derived, held for microseconds):
  HKDF(executorShare || orgShare, "safebox-credential-key-v1") → org-alpha's credential key
    │
    ├── Decrypts org-alpha's AWS credentials (AES-256-GCM)
    ├── Decrypts org-alpha's OAuth tokens
    ├── Decrypts org-alpha's third-party API keys
    ├── Decrypts org-alpha's bearer-to-real-key mappings
    └── Wiped from memory after one use

HMAC keys for sockets are derived from the executor share alone (they
authenticate requests, not credentials, so single-party is acceptable):
  ├── HKDF(executorShare, "hmac-console-v1") → org-alpha's Console socket HMAC
  └── HKDF(executorShare, "hmac-protocol-v1") → org-alpha's Protocol socket HMAC
```

### Storage layout

```
/safebox-pool/console/credentials/
├── org-alpha/
│   ├── aws.enc              # AES-256-GCM encrypted with org-alpha's key
│   ├── oauth-github.enc
│   ├── telegram-bot.enc     # Real Telegram bot token
│   ├── stripe.enc           # Real Stripe secret key
│   ├── bearer-map.enc       # Bearer token → credential name mapping + policies
│   └── custom-api.enc
├── org-beta/
│   └── aws.enc
└── _operator/
    └── provisioning.enc
```

Each `.enc` file is: `iv (12 bytes) || tag (16 bytes) || ciphertext`. The credential key is derived per-request from two shares — one from the Executor's TPM-sealed master, one from the Org Safebox's TPM-sealed seed — combined via HKDF and wiped after one use.

### What's on disk vs. what's in memory

| Where | What | Duration |
|-------|------|----------|
| **Executor TPM** | Master seed (sealed, PCR-bound) | Permanent; survives reboot; can't be read without the correct boot chain |
| **Org Safebox TPM** | Org seed (sealed, PCR-bound) | Permanent; separate TPM on the inner box |
| **Disk (ZFS, encrypted)** | Per-org `.enc` files | Permanent; double-encrypted (ZFS pool encryption + per-org AES-256-GCM) |
| **safebox-keyd memory** | Executor share (derived from master at boot) | Process lifetime; cleared on exit |
| **Org Safebox memory** | Org share (derived from org seed at boot) | Process lifetime; cleared on exit |
| **System Component memory** | Combined credential key + decrypted credential | Microseconds — one API call; wiped immediately after |
| **Console container** | Nothing | Never |
| **Protocol container** | Nothing | Never |

If the Executor is compromised with root access, the attacker can read safebox-keyd's memory (the executor share) but cannot derive credential keys without the org share from the Org Safebox. If the Org Safebox is compromised, the attacker has the org share but no access to `.enc` files or the executor share. Compromising both boxes (two separate gVisor escapes on two separate VMs with separate TPMs) is required to decrypt any credential.

---

## System Component API (Console-specific endpoints)

The Console's System Component uses the same code as the inner Safebox's, with Console-specific operations. Authentication is identical: HMAC-SHA-256 over the canonical envelope, per-org keys, nonce replay protection.

### Endpoints

**Governance operations** (per-org sockets):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/governance/propose` | Propose a governance change (key rotation, allowlist edit, image update). Returns a proposal ID. |
| `POST` | `/governance/sign` | Submit an M-of-N signature for a pending proposal. The System Component forwards to the Software Signer for structural invariant checks. |
| `GET` | `/governance/pending` | List pending proposals for this org. |
| `GET` | `/governance/log` | Transparency log entries for this org. |

**Credential proxy and auth-rewriting** (per-org sockets):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/credentials/use` | Make an API call with injected credentials. Handles both structured requests (`{ service, action, params }`) and auth-rewritten proxied requests from the inner Safebox. |
| `POST` | `/credentials/store` | Store a new encrypted credential. |
| `POST` | `/credentials/register-bearer` | Register a bearer token mapped to a real credential, with a Capability policy (allowed services, actions, rate limits). |
| `GET` | `/credentials/list` | List stored credential names and bearer mappings (not values). |
| `DELETE` | `/credentials/remove` | Delete a stored credential and its bearer mapping. |
| `POST` | `/webhooks/verify` | Verify an incoming webhook using a stored credential and re-sign with the org's bearer key. |

**Protocol execution** (per-org Protocol sockets):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/protocols/execute` | Execute a Protocol step. Dispatches to the org's U container, returns the result. |
| `POST` | `/protocols/register` | Register or update a Protocol definition (M-of-N governed). |
| `GET` | `/protocols/list` | List registered Protocols for this org. |
| `GET` | `/protocols/status/<executionId>` | Get execution status. |

**Provisioning** (operator socket only):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/provision/launch` | Launch a new inner Safebox instance. Uses the operator's cloud credentials via the credential proxy. |
| `POST` | `/provision/rotate-image` | Rotate an inner Safebox to a new governance-approved image. |
| `GET` | `/provision/instances` | List managed inner Safebox instances. |
| `POST` | `/orgs/create` | Create a new org: ZFS datasets (console + protocols), containers, keyd derivation, sockets. |
| `DELETE` | `/orgs/remove` | Remove an org (governance-gated). |

**Health and attestation** (unauthenticated, read-only):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Executor health: all containers running, keyd alive, signer alive. |
| `GET` | `/attestation/quote` | TPM quote over policy PCRs, same as inner Safebox. |
| `POST` | `/attestation/challenge` | Challenge-response liveness proof. |

### Authentication

Same as the inner Safebox:

```
canonical = "<timestamp>\n<nonce>\n<method>\n<path>\n<sha256(body)>"
signature = HMAC-SHA-256(org_key, canonical) → hex
```

Headers: `X-Safebox-Signature`, `X-Safebox-Timestamp`, `X-Safebox-Nonce`. 300-second clock window, nonce replay protection with half-eviction LRU.

The org key is HKDF-derived from the TPM-sealed master by safebox-keyd, same as per-container keys on the inner Safebox.

---

## Egress Proxy

The Egress Proxy runs as its own process (uid 990, `safebox-infra`) on the host. It listens on a Unix socket that nginx proxies to on port 9443. The inner Safebox sends all outbound requests through this proxy, and Protocol containers route their external calls through it.

The proxy enforces a domain-based allowlist. No bare IPs — the Software Signer will not co-sign an allowlist entry that resolves to an IP address instead of a domain. Allowlist changes require M-of-N governance with the Software Signer as required co-signer.

The proxy judges the shape of requests (destination domain, protocol) but not their content. It is a structural filter: "is this domain on the allowlist?" not "is this request safe?" The auth-rewriting proxy sits between the System Component and the egress proxy: the System Component rewrites auth, then the egress proxy checks the domain before forwarding.

See [SECURITY-HARDENING.md](SECURITY-HARDENING.md) §Egress control for the full analysis.

---

## Software Signer

The Software Signer is a Node.js service baked into the frozen Nix image. It holds a signing key sealed to the Executor's TPM and participates as a **required co-signer** in the M-of-N governance quorum.

It runs as its own user (uid 989) with:
- `IPAddressDeny=any` — no network access, period
- `CapabilityBoundingSet=""` — no Linux capabilities
- `SystemCallFilter=@system-service` — minimal syscall set
- Communication only through its Unix socket (`/run/safebox-signer/signer.sock`)

It enforces structural invariants:
- Will not co-sign an image update that removes dm-verity
- Will not co-sign an allowlist entry for a bare IP
- Will not co-sign its own removal from the required signers
- Will not co-sign succession to an image without a Software Signer

It does NOT judge policy (which domains should be allowed, which orgs should exist). That's for the human signers.

See [SECURITY-HARDENING.md](SECURITY-HARDENING.md) §OCP Governance and the main [README.md](../README.md) §The Software Signer for the full model.

---

## Boot sequence

1. **BIOS/UEFI → GRUB → kernel** — measured boot, PCR values recorded
2. **initramfs** — unseals TPM blobs (ZFS pool key, HMAC master seed), extends PCR 15 (so nothing later can unseal)
3. **ZFS pool mount** — encrypted pool opens with the unsealed key
4. **safebox-keyd starts** — reads master seed from tmpfs, holds it in memory, derives keys on demand
5. **safebox-software-signer starts** — unseals its signing key from TPM, listens on Unix socket
6. **safebox-egress-proxy starts** — reads allowlist from ZFS, listens on Unix socket
7. **System Component starts** — creates per-org sockets (Console + Protocol), listens for HMAC-authenticated requests
8. **Per-org containers start** — Docker launches gVisor containers: one Console (PHP) and one Protocol (U runtime) per org, each with its socket bind-mounted
9. **nginx starts** — routes HTTPS to Console containers (web UI), egress proxy (port 9443), and webhook endpoints
10. **dnsclient announces** — TPM quote + announce to Safenet, advertising Protocol capabilities

---

## Inner Safebox: pure compute

The inner Safebox's role is compute — web apps and model inference — with zero egress. Its System API (`docker/system-protocol-api.js`) is purely about the compute environment:

- **Container lifecycle:** create, start, stop, restart
- **Software management:** git, npm, composer, pip (governed by M-of-N)
- **Model management:** model-load, model-unload, cache-flush
- **ZFS operations:** snapshot, rollback
- **Model inference endpoints:** exposed to the Executor via the private link, so Protocol steps can call models

The inner Safebox's System API does not make external calls, does not hold Protocol logic, and does not have egress. It is the interface M-of-N auditors use to manage the software inside each isolated container. See [aws/docs/Safebox.md](../aws/docs/Safebox.md) for the transport and identity model.

---

## Comparison: Executor vs Inner Safebox

| Property | Executor (outer) | Inner Safebox |
|----------|-------------------|---------------|
| **Image** | Frozen Nix derivation | Standard Ubuntu dm-verity |
| **Mutability** | Never updated in place (governed succession) | Rotated by governance |
| **Source** | Fully open source | May run closed-source plugins |
| **Internet egress** | Yes (governed allowlist) | Zero (only to Executor) |
| **Docker + gVisor** | Yes (per-org Console + Protocol containers) | Yes (per-tenant containers) |
| **System Component** | Yes (governance + credential proxy + Protocol dispatch + auth-rewriting) | Yes (container lifecycle + model serving) |
| **safebox-keyd** | Yes (per-org key derivation) | Yes (per-tenant key derivation) |
| **Software Signer** | Yes (required co-signer) | No (signs are requested via private link to Executor) |
| **Egress Proxy** | Yes | No (all egress goes through Executor) |
| **Protocol execution** | Yes (U runtime, per-org) | No (Protocols run on Executor) |
| **Model inference** | No (no GPUs) | Yes (vLLM, Whisper, ComfyUI, U inference) |
| **Auth-rewriting proxy** | Yes (bearer → real credentials) | No (uses bearer tokens from app.json) |
| **safebox-container wrapper** | Same code, same flags | Same code, same flags |

The two boxes use the same isolation primitives. The difference is what they do: the Executor governs all external actions (Protocols, credentials, egress); the inner Safebox runs all compute (web apps, model inference). Neither can do the other's job.
