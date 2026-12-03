# Safebox Architecture

Two-box architecture. An Executor (outer Safebox) governs an Org Safebox (inner). Both run gVisor containers per organization. The Org Safebox is pure compute with zero egress. The Executor handles Protocols, credentials, egress, and governance. A request from the internet touches the SNI proxy, one org container, and nothing else.

## Two-box topology

```
┌─────────────────────────────────────────────────────────────────┐
│  EXECUTOR (Outer Safebox) — governed actions, Protocols, egress │
│                                                                  │
│  HOST SERVICES (read-only root, dm-verity, no PHP/U code):      │
│  ┌────────────────────┐  ┌──────────────────────────────────┐   │
│  │ Software Signer    │  │ System Component (Node.js)       │   │
│  │ UID 989            │  │ credential proxy, governance,    │   │
│  │ IPAddressDeny=any  │  │ Protocol dispatch, auth-rewrite  │   │
│  │ Unix socket only   │  │ proxy, deploy orchestration      │   │
│  └────────────────────┘  └──────────────────────────────────┘   │
│  ┌────────────────────┐  ┌──────────────────────────────────┐   │
│  │ Egress Proxy       │  │ safebox-keyd                     │   │
│  │ domain allowlist   │  │ per-org key derivation from      │   │
│  │ enforced by        │  │ TPM-sealed master (HKDF)         │   │
│  │ Software Signer    │  └──────────────────────────────────┘   │
│  └────────────────────┘                                          │
│                                                                  │
│  PER-ORG gVisor CONTAINERS (two per org):                       │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ org-alpha: Console (PHP/Qbix in gVisor)              │       │
│  │ governance UI, Panel                                  │       │
│  │ socket: /run/safebox/console/org-alpha.sock          │       │
│  └──────────────────────────────────────────────────────┘       │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ org-alpha: Protocol (U runtime in gVisor)            │       │
│  │ Protocol execution, workflow steps                    │       │
│  │ socket: /run/safebox/protocols/org-alpha.sock        │       │
│  └──────────────────────────────────────────────────────┘       │
│  (repeat for each org)                                           │
└──────────────────────────────────┬──────────────────────────────┘
                                   │ private link (port 9443)
                                   │ HMAC-authenticated
┌──────────────────────────────────┴──────────────────────────────┐
│  ORG SAFEBOX (Inner) — pure compute, zero direct egress         │
│                                                                  │
│  HOST SERVICES:                                                  │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ SNI Proxy (gVisor container, Qbix proxy --sni-mode)  │       │
│  │ port 443, reads TLS ClientHello hostname              │       │
│  │ splices TCP stream to org container via splice(2)     │       │
│  │ no TLS termination, no OpenSSL, no HTTP parsing       │       │
│  └──────────────────────────────────────────────────────┘       │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ System Service (Node.js, UID safecloud)               │       │
│  │ container lifecycle, deploys, folder hash sidecar,    │       │
│  │ package manager wrapper orchestration                 │       │
│  └──────────────────────────────────────────────────────┘       │
│                                                                  │
│  PER-ORG gVisor CONTAINERS:                                     │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ org-alpha: Web App (PHP/Qbix in gVisor)              │       │
│  │ Qbix webserver (TLS termination, PHP execution)       │       │
│  │ Qbix proxy HTTP mode (7-stage sanitization)           │       │
│  │ MariaDB (least-privilege: safebox_app user)           │       │
│  │ UID app (1000): runs the application                  │       │
│  │ UID safecloud (900): runs wrappers, deploys           │       │
│  └──────────────────────────────────────────────────────┘       │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ org-alpha: Model Runners (gVisor, GPU passthrough)   │       │
│  │ vLLM, Whisper, ComfyUI, etc. on ZFS datasets         │       │
│  └──────────────────────────────────────────────────────┘       │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ Support containers: typesense, chromium, ffmpeg       │       │
│  └──────────────────────────────────────────────────────┘       │
│  (repeat per org)                                                │
│                                                                  │
│  NETWORK: iptables policy DROP all outbound except:             │
│    - Executor private IP (port 9443)                            │
│    - localhost                                                   │
│    - UID safecloud can reach upstream registries                 │
│    - UID app CANNOT reach upstream registries                   │
└─────────────────────────────────────────────────────────────────┘
```

## Request flow

```
Internet (TLS ClientHello)
  → SNI proxy (gVisor, port 443)
    reads hostname from ClientHello, splices TCP to org container
  → Org container (gVisor)
    Qbix webserver terminates TLS with org's own cert
    Qbix proxy HTTP mode: 7-stage structural sanitization
  → PHP execution (fork-after-preload, UID app)
    folder hash verified at startup against M-of-N sidecar
    file in allowlist → execute; not in allowlist → 403
  → Application code (Qbix Platform plugins)
    disable_functions, open_basedir, file-write interception
  → User-submitted code
    SafeScript sandbox (no I/O) or static files (no execution)
```

## Protocol execution flow

```
Incoming request → Org Safebox web app (PHP)
  → "Execute Protocol X"
  → HMAC-authenticated request to Executor (port 9443)
  → Executor System Component validates, checks Capabilities
  → Dispatches to org's Protocol container (U runtime in gVisor)
    → Step: call model → private link back to Org Safebox model container → result
    → Step: call HTTPS → Executor makes the call (has egress + credentials)
    → Step: send email → Executor makes the SMTP call
    → Step: sign transaction → Executor has signing keys
  → Result flows back to Org Safebox web app
```

## Execution tiers (inside each org container)

| Tier | Content type | Guard | M-of-N required |
|---|---|---|---|
| 0 | Static files (HTML, CSS, images, JSON, text) | None needed — no server-side execution | No |
| 1 | SafeScript client-side (.safe → JS) | Language constraints — no DOM/network outside API | No |
| 2 | SafeScript server-side | Runtime sandbox — no filesystem/shell/raw network | Optional |
| 3 | PHP / phar | M-of-N folder hash sidecar + file-write interception + allowlist | Yes |

## ZFS dataset hierarchy

```
safebox-pool/
├── docker/                         Docker storage driver (zfs)
├── containers/
│   ├── org-alpha/
│   │   ├── app/                    Application code (deployed, verified)
│   │   ├── data/                   User data (noexec mount)
│   │   ├── packages/               node_modules, vendor (AppArmor-restricted)
│   │   ├── mariadb/                Database (safebox_app: SELECT/INSERT/UPDATE/DELETE only)
│   │   ├── sessions/               PHP sessions
│   │   ├── cache/                  Qbix component cache
│   │   └── uploads/                File uploads
│   └── org-beta/
│       └── (same structure)
├── models/
│   ├── <manifest-hash>/            Model weights (read-only mount per runner)
│   └── ...
└── system/
    └── state/                      System service state
```

## Container isolation

Every container (both Executor and Org Safebox) runs with:

- **gVisor (runsc)** — userspace kernel, syscall interception
- **userns-remap** — separate UID range per container
- **icc: false** — no inter-container communication
- **cap-drop ALL** — zero Linux capabilities
- **read-only root** — container image is immutable
- **no-new-privileges** — cannot gain capabilities after start
- **seccomp profile** — syscall allowlist (safebox-runner.json)
- **AppArmor profile** — mandatory access control (safebox-runner)
- **ZFS dataset per container** — filesystem isolation, instant snapshots

## Network isolation

### Org Safebox (inner)

```
iptables OUTPUT policy DROP

ALLOW: loopback
ALLOW: Executor private IP (port 9443) — HMAC-authenticated
ALLOW: UID safecloud → upstream registries (npm, composer, pip)
DROP:  UID app → upstream registries
DROP:  everything else

IMDS: restricted to system UIDs (root, safebox-infra, safebox-dns)
```

### Executor (outer)

```
Egress proxy: domain allowlist enforced by Software Signer
  - Allowlist changes require M-of-N governance + Software Signer co-sign
  - Domain-only entries (invariant 2: no bare IPs, no CIDR)
  - Software Signer validates structurally, humans decide policy

Cloud security group: egress restricted to Executor SG only (dual-layer)
```

## Inductive security

The security argument is inductive. See SECURITY-LAYERS.md for the seven-layer model and INDUCTIVE-TRUST.md for the formal proof.

**Base case:** The sealed image (dm-verity root hash blessed by M-of-N auditors, attested by hardware).

**Inductive step:** Every state transition is gated:
- Image updates → M-of-N governance + Software Signer co-sign
- Package installs → lock file hash verified against Package Hash Registry (M-of-N)
- App deploys → folder hash verified against M-of-N sidecar
- Egress changes → M-of-N governance + Software Signer co-sign
- Key rotations → M-of-N governance + Software Signer co-sign

**Enforcement:** Each layer cannot write to the layers below it. The downward-write rule is enforced by dm-verity (layers 0–3), UID isolation + AppArmor (layers 4–5), and SafeScript language constraints (layer 6).

## What was removed

- **nginx** — replaced by the Qbix SNI proxy (400 lines of C, no OpenSSL, no HTTP parsing, runs in gVisor). Eliminates the entire HTTP/2 and TLS parser CVE category.
- **php-fpm** — replaced by the Qbix PHP webserver (fork-after-preload, shared-nothing). One process handles PHP execution, TLS termination, static files, WebSocket.
- **Docker bridge network with fixed IPs** — replaced by per-org gVisor containers with Unix sockets and UID-based iptables.
- **node-exec sandbox** — replaced by SafeScript (safe JS/PHP subset, structurally cannot express I/O) for user code, and U runtime on the Executor for Protocols.

## Related docs

- **SECURITY-LAYERS.md** — seven-layer model, downward-write rule, per-layer compromise analysis
- **INDUCTIVE-TRUST.md** — formal inductive proof (base case + inductive step)
- **INDUCTIVE-SECURITY.md** — package installation enforcement (wrappers, UID isolation)
- **PLAN-SAFE-SERVER.md** — Qbix webserver enforcement (folder hash, file-write interception, tiers)
- **PLAN-PROTOCOLS-ON-EXECUTOR.md** — Protocol execution on the Executor
- **PLAN-EXECUTOR-ISOLATION.md** — per-org container isolation on the Executor
- **ATTESTATION.md** — hardware attestation chain (SEV-SNP → boot → dm-verity → manifests)
- **PACKAGE-REGISTRY.md** — Safecloud Package Hash Registry spec
- **stack.html** — public-facing technology stack page
