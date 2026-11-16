# Plan: Per-Organization Container Isolation on the Executor (Outer Safebox Console)

## The question

The outer Safebox Console (the "Executor") currently runs one Qbix PHP app (the Console) as a single process under `safebox-console` (uid 991). It manages governance keys, the egress allowlist, and provisioning for inner Safeboxes. But as the Console serves multiple organizations — each with their own API keys, credentials, and governance policies — the question is: what happens if the PHP app is compromised?

## Current state

```
┌─────────────────────────────────────────────────────────┐
│              OUTER SAFEBOX (Console)                     │
│                                                         │
│  ┌─────────────────────────────────────────────────┐    │
│  │  PHP-FPM pool "console" (uid 991)               │    │
│  │  - One Qbix app                                 │    │
│  │  - Handles ALL orgs' governance UI               │    │
│  │  - Has access to console-app.sock                │    │
│  │  - disable_functions set, but still PHP          │    │
│  └─────────────────────────────────────────────────┘    │
│                                                         │
│  ┌──────────────────┐  ┌───────────────────────────┐    │
│  │ Software Signer  │  │ Egress Proxy              │    │
│  │ uid 989          │  │ uid 990                   │    │
│  │ IPAddressDeny=any│  │ allowlist enforcement      │    │
│  │ Unix socket only │  │ Unix socket only           │    │
│  └──────────────────┘  └───────────────────────────┘    │
│                                                         │
│  Secrets: TPM-sealed governance keys                    │
│  API creds: in PHP process memory or on filesystem      │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

### What's good

- Software Signer is already isolated: its own UID, `IPAddressDeny=any`, Unix socket, `CapabilityBoundingSet=""`. A PHP compromise can't reach the signing key.
- Egress Proxy is its own UID and process. PHP can't modify the allowlist directly.
- The image is frozen Nix. PHP can't persist changes.

### What's bad

- **The PHP app runs as one UID for all orgs.** If PHP is compromised (RCE via a deserialization bug, a Qbix framework vulnerability, a plugin bug), the attacker has access to every org's session on that Console.
- **API credentials are accessible to the PHP process.** Third-party API keys (cloud provider IAM, SaaS integrations, customer-provided secrets) that the Console uses on behalf of orgs are in the PHP process's reach.
- **No gVisor on the Console.** The inner Safebox has gVisor everywhere. The Console runs PHP-FPM directly on the host (via NixOS), not in a gVisor sandbox. A PHP RCE gives you a host shell (as uid 991, limited, but still on the host).

## The fix: per-org gVisor containers on the Executor

### Architecture

```
┌─────────────────────────────────────────────────────────┐
│              OUTER SAFEBOX (Executor)                    │
│                                                         │
│  ┌──────────────────────────────────────────────┐       │
│  │  gVisor container: org-alpha (Console)        │       │
│  │  Qbix Console PHP-FPM (governance UI)        │       │
│  │  Socket: /run/safebox/console/org-alpha.sock  │       │
│  └──────────────────────────────────────────────┘       │
│  ┌──────────────────────────────────────────────┐       │
│  │  gVisor container: org-alpha (Protocol)       │       │
│  │  U language runtime (Protocol execution)     │       │
│  │  Socket: /run/safebox/protocols/org-alpha.sock│       │
│  └──────────────────────────────────────────────┘       │
│                                                         │
│  ┌──────────────────────────────────────────────┐       │
│  │  gVisor container: org-beta (Console)         │       │
│  │  (same structure, different org)              │       │
│  └──────────────────────────────────────────────┘       │
│  ┌──────────────────────────────────────────────┐       │
│  │  gVisor container: org-beta (Protocol)        │       │
│  │  (same structure, different org)              │       │
│  └──────────────────────────────────────────────┘       │
│                                                         │
│  HOST SERVICES (not in gVisor, no PHP, no U code):      │
│  ┌──────────────────┐  ┌────────────────────────┐       │
│  │ Software Signer  │  │ System Component       │       │
│  │ uid 989          │  │ (governance + cred     │       │
│  │ IPAddressDeny=any│  │  proxy + Protocol      │       │
│  │ signs only       │  │  dispatch + auth-      │       │
│  │                  │  │  rewriting proxy)      │       │
│  └──────────────────┘  └────────────────────────┘       │
│                                                         │
│  ┌──────────────────┐  ┌────────────────────────┐       │
│  │ Egress Proxy     │  │ safebox-keyd           │       │
│  │ allowlist         │  │ per-org key derivation │       │
│  └──────────────────┘  └────────────────────────┘       │
└─────────────────────────────────────────────────────────┘
```

### Key design decisions

**1. PHP never touches secrets directly.**

The Qbix Console app (PHP) runs inside a gVisor container. It does NOT have access to API keys, cloud credentials, or governance keys. When it needs to make an API call that requires credentials (e.g., launch an inner Safebox via cloud API, rotate a key, call a third-party service), it sends an HMAC-authenticated request to the System Component on the host — the same pattern the inner Safebox uses. The System Component injects the credential at call time, makes the call, and returns the result. The credential never enters the PHP container.

This is the same pattern as Anthropic's self-hosted agents (credential proxy that injects at call time) but enforced by gVisor, not just process boundaries.

**2. Per-org containers (two per org), same as inner Safebox.**

Each organization gets two gVisor containers on the Executor: a Console container (PHP-FPM, governance UI) and a Protocol container (U language runtime, Protocol execution). Each has its own UID range (userns-remap), its own ZFS dataset, and its own HMAC-authenticated Unix socket to the System Component. Same isolation model as the inner Safebox: `icc: false`, `--cap-drop ALL`, `--read-only`. The `safebox-container` wrapper on the verity root enforces all of this. The two containers for the same org are isolated from each other — a compromised Console cannot reach the Protocol runtime and vice versa.

**3. System Component on the Console (same code, same pattern).**

The Console's System Component is the same code as the inner Safebox's, configured for Console-specific operations:
- `POST /system` — governance operations (key rotation, allowlist changes, inner Safebox provisioning)
- `POST /credentials/use` — make an API call with injected credentials (the PHP app sends the request shape; the System Component adds the auth)
- Per-org Unix sockets with per-org HMAC keys, same as per-container on the inner Safebox

**4. Credential storage: safebox-keyd + credential-source, per-org.**

Org credentials are stored per-org:
- **On the TPM path (default):** safebox-keyd derives per-org keys from the TPM-sealed master via HKDF. Per-org API keys are encrypted with the org's derived key and stored on the ZFS dataset. Only safebox-keyd can decrypt them.
- **On the credential-source path (optional):** per-org secrets in Vault/AWS SM/GCP SM, same as the credential-source patch. The System Component fetches via the credential-source backend; the PHP container never sees the credential.

### What happens if a container is compromised

**Console container (PHP RCE):**

| Attack | Current (no per-org containers) | With per-org gVisor containers |
|--------|------|------|
| RCE in PHP | Attacker has uid 991, access to all orgs' sessions and potentially all credentials reachable by that UID | Attacker is in org-alpha's gVisor sandbox. Can't reach the host kernel, can't reach org-beta's container, can't read credentials (they're on the host, injected by the System Component at call time) |
| Read another org's data | Same UID, might be possible via shared PHP process | Separate containers, separate UIDs, separate ZFS datasets, `icc: false` |
| Steal API keys | Keys may be in PHP memory or readable filesystem | Keys are on the host in safebox-keyd. PHP container has no path to them. |
| Persist a backdoor | Nix image is frozen, but ZFS dataset is writable | Same: Nix frozen + gVisor `--read-only`. ZFS dataset is org-scoped. Reboot clears the gVisor overlay. |
| Lateral movement to other orgs | Possible via shared process | Blocked by gVisor + UID isolation + `icc: false` |
| Forge governance operations | Has access to console-app.sock | HMAC-authenticated per-org socket. Attacker can forge operations only for org-alpha (the compromised org), not for org-beta. |
| Reach Protocol container | N/A (no Protocol containers yet) | Cannot — separate container, separate socket, `icc: false`. Console and Protocol are isolated from each other. |

**Protocol container (U runtime compromise):**

| Attack | With per-org gVisor containers |
|--------|------|
| Execute Protocol steps as this org | Yes — limited to this org's registered Protocols and their Capability constraints. Cannot call services outside the org's allowlist. |
| Read credentials | Cannot — credentials are on the host, encrypted, decrypted only during the API call in the System Component's memory. |
| Reach other orgs | Cannot — separate container, separate UID, `icc: false`. |
| Reach the Console container | Cannot — separate container, separate socket. |
| Bypass egress allowlist | Cannot — no network from the container. All external calls go through the System Component → egress proxy. |
| Persist | Cannot — read-only container + frozen Nix image. Protocol definitions are on the org's ZFS dataset but the U binary is on the verity root. |

### What stays the same

- Software Signer: already isolated, no changes needed
- Egress Proxy: already its own process, no changes needed
- The frozen Nix image: same build, same attestation
- The two-box architecture: Console (outer) + inner Safebox

### Implementation tasks

1. **Add Docker + gVisor to the Console image.** The Console currently doesn't run Docker. Add `docker.io` and `runsc` to the Nix package set, with the same `daemon.json` as the inner Safebox (runsc default runtime, userns-remap, `icc: false`).

2. **Port the System Component to the Console.** Same Node.js code, different `managed-containers.json` configuration. Console-specific operations (governance, provisioning, credential proxy) replace the inner Safebox's operations (npm, pip, migrate).

3. **Add a `/credentials/use` endpoint.** The System Component makes API calls on behalf of the PHP app, injecting credentials at call time. The PHP app sends `{ "service": "aws-ec2", "action": "RunInstances", "params": {...} }`, the System Component looks up org-alpha's AWS credentials from safebox-keyd, makes the call, returns the result. The credential never enters the container.

4. **Move PHP-FPM into per-org gVisor containers.** Replace the single `services.phpfpm.pools.console` with per-org Docker containers, each running PHP-FPM. The `safebox-container` wrapper from the inner Safebox works unchanged.

5. **Per-org safebox-keyd derivation.** Extend safebox-keyd to derive per-org keys for Console containers, same as per-tenant keys for inner Safebox containers. The HKDF info string is `"safebox-console-org-<orgId>-v1"`.

6. **Per-org ZFS datasets.** Same pattern as per-tenant datasets on the inner Safebox. Org-alpha's Console data lives at `safebox-pool/console/org-alpha/`.

7. **nginx routing per org.** Incoming requests are routed to the right org's container by hostname or path prefix. Each org's Console is a separate upstream.

8. **Update configuration.nix.** Add Docker, gVisor, the System Component, and safebox-keyd to the Console's NixOS config. Remove the direct PHP-FPM pool.

9. **Safenet control panel toggle.** Expose which credential backend is in use (file/TPM path vs. external secrets manager) in the Console UI. This is informational, not a runtime toggle — the backend is set at image build time or first boot.

10. **Add per-org Protocol containers.** Each org gets a second gVisor container running the U language runtime for Protocol execution. Same `safebox-container` wrapper, same gVisor flags, separate Unix socket at `/run/safebox/protocols/<orgId>.sock`, separate HKDF-derived HMAC key (info string `"safebox-executor-protocol-<orgId>-v1"`), separate ZFS dataset at `safebox-pool/protocols/<orgId>/`. The System Component dispatches Protocol execution requests to the org's Protocol container and returns results. Protocol definitions are stored in the org's Protocol ZFS dataset and governed by M-of-N.

11. **Add auth-rewriting proxy to the System Component.** Bearer tokens in inner Safebox apps' `app.json` map to real credentials on the Executor. The System Component intercepts proxied requests from the inner Safebox, swaps bearer tokens for real credentials, recomputes HMAC/signatures over the unchanged payload, and forwards via the egress proxy. Inbound webhooks are verified with the real key and re-signed with the bearer key before forwarding to the inner Safebox. Per-bearer-token Capability policies (allowed services, actions, rate limits) are configured in the Console UI.

### What this does NOT change

- The inner Safebox architecture is unchanged. Per-tenant containers, per-container sockets, per-container HMAC keys — all the same.
- The Software Signer is unchanged. It's already correctly isolated.
- The Egress Proxy is unchanged.
- The two-box boundary (Console ↔ inner Safebox) is unchanged.
- The Inductive Security model is unchanged: P(0) is still the frozen Nix image, P(n)→P(n+1) is still M-of-N with Software Signer.

### Priority

This is important but not blocking for 1.0. The Console currently serves a small number of known organizations (the operator and their customers). The risk is real (PHP RCE → cross-org access) but the attack surface is small (one Qbix app, no user-uploaded code, no plugins beyond the Console itself). The fix is a clean extension of the inner Safebox's existing per-container isolation model — same code, same patterns, same wrapper.

For 1.0: ship with the single-process Console, document the risk in SECURITY-HARDENING.md.
For 1.1: per-org gVisor containers on the Console (Console + Protocol containers), credential proxy, auth-rewriting proxy, safebox-keyd per-org derivation, Protocol execution via U runtime. The Console and Protocol container work is one phase — both use the same wrapper, same isolation model, and are created together by `POST /orgs/create`.
