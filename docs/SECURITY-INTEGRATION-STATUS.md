# Security integration: deployment prerequisites

This change hardens the Infrastructure control plane. It does **not** claim
that the complete application/Panel, data-proxy or cloud deployment has been
validated. Do not promote these changes into a blessed image before completing
these integration checks.

## Governance and the Panel

The Executor creates pending `patch_deploy` records in
`/var/lib/safebox/governance/patch-proposals` (override only in trusted service
configuration with `SAFEBOX_PATCH_PROPOSALS_DIR`). Protect this directory from
all application identities. `GET /selfpatch/proposals` on the authenticated
control socket lists them. The Panel must display the actual patch and collect
signatures over an OCP claim whose statement is exactly:

```
{ "type": "patch_deploy", "proposalId": "<id>", "payloadHash": "<sha256 of canonical payload>" }
```

`POST /selfpatch/proposals/approve` accepts `{proposalId, ocpClaim}` and checks
that the payload matches the signed statement, that the claim has a future
expiration and that the trusted registry provides a hybrid quorum. A finding
with no concrete diff cannot be approved. Approval is NOT deployment. The
existing governed deployment path must verify and apply the exact approved
diff, with the Software Signer's independent invariants, then verify the
result before resuming access. This repository does not contain the Panel PHP
classes or a complete governed patch deployer. The Panel must enforce its own
role and org boundaries before forwarding requests to the privileged socket.
No auto-merge or upstream submission is performed by this queue.

The privileged HTTP governance gate now awaits verification. For governed
requests, sign `stm = {operation, audience, requestHash}` where `requestHash` is lowercase
SHA-256 of canonical JSON `{method, pathname, query, payload, socketIdentity}`. `payload` is
the entire JSON body except `ocpClaim`; `query` is the decoded query object
(`{}` when empty). Supply a future integer `exp`. Existing callers must migrate
to this format before the strict gate is deployed. The socket identity is the trusted socket name, not a caller header. Authorization is consumed on persistent storage before any side effect; failures require a new claim. The audience is the SHA-256 digest of the current instance identity SPKI DER, obtained and authenticated through the instance attestation protocol. Claims expire within 24 hours; the replay store retains expired records for a further week and refuses new entries when full. Signers must authenticate the audience; the ephemeral identity changes after restart.

For each counted identity, the trusted registry must register an ES256 key and
at least one ML-DSA-65 or SLH-DSA-SHAKE-256f key with the same explicit
`identity`. Each identity counts once after both families verify against the
same canonical claim. Unidentified keys cannot satisfy the strict gate.
Provision at least M hybrid identities before enabling these changes. The
lower-level verification helper retains its legacy mode for callers not yet
migrated; audit those callers separately. A governance threshold is not a
substitute for org-level authorization or independent Software Signer checks.

## Member capture

Only call `IngressCapture.evaluate` inside a trusted ingress adapter, with
`resolveIdentity(request, orgId)` backed by authenticated session/OCP resolution,
and `getUserKey(userId, orgId)` backed by a verified Safecloud recipient-key
registry. `ContributedDataAdapter` additionally requires
`authorizeContribution(userId, orgId, data)`. No raw identity header or
caller-supplied public key is trusted; symmetric fallback is explicitly
reserved for tests. HTTP evaluate/contribute return unavailable until a trusted
adapter is integrated, rather than reporting a successful capture. The
capture/list, stats and retention endpoints are control-plane only, not a
member API. Panel-level per-member authorization, sensitive-field exclusion,
consent, metadata protection and recipient-key lifecycle remain integration
requirements. This patch does not intercept real production ingress traffic.

## SNI proxy

The NixOS module loads a locally built image and explicitly selects the `runsc`
Docker runtime. No runtime fallback or remote image pull is allowed. Port 443
maps to an unprivileged port 8443; route state is mounted read-only from
`/var/lib/safebox/sni-proxy/routes.json`. The operator must atomically update
this file and invoke `systemctl reload safebox-sni-proxy`. Ensure the route
publisher is privileged and target addresses are constrained to the intended
org endpoints. Do not mount the Docker socket or host filesystem in the proxy.

On the pinned target NixOS build, verify Docker user namespace remapping and
runsc compatibility, the static binary, service startup and graceful reload,
network isolation and reachable upstreams, TLS passthrough with real org
certificates, and ACME/port 80 handling. The bridge/network policy may require
additional target-specific wiring; no host-network fallback is provided.
Nix flake evaluation, cloud builds and attestation were not executed for this
patch. The Ubuntu path has not been migrated by this NixOS-only change.

## Proxy enforcement

Anomaly learning is no longer implicitly restarted by the server on every boot.
Provision and persist approved baselines before relying on statistical anomaly
checks; disabling training does not itself populate baselines. Verify actual
network and storage mediation, not just the management/check endpoints. The
proxy mutation endpoints require signed governance, but end-to-end delivery,
policy persistence, tenant scoping and bypass tests are still required.

## Further release gates

Anomaly detectors are supplied as a trusted startup-code array of functions via
`AnomalyEngine({detectors: [...]})`; omitting it enables the five built-ins.
Do not load plugins from tenant configuration or allow an app to disable them.
Custom detectors are trusted code and require the same image approval as the
built-ins. Row coverage and breadth/depth require actual database result
telemetry; request-only estimates are not row-level enforcement. Checkpoint
storage must be protected from application writers, and the initial baseline
must be approved. Only row access history is checkpointed here, not every
proxy policy and detector's complete state. The MySQL wire adapter is disabled
by default: its protocol handling and SQL classification are experimental,
not a complete mediation boundary. Do not expose it in production.

Bearer mappings now require an exact hostname and organization. Existing
mappings must be migrated. A real egress adapter must independently establish
request identity, resolve and constrain destinations, redirects, TLS and DNS,
and perform the actual controlled transport. File policy checks do not alone
provide symlink-safe file opening or a mandatory filesystem boundary.

The integrated raw-evidence CLI verifies AWS NitroTPM COSE documents, SNP v2
and TDX v4 through local trusted verifier dependencies, then applies the
relying-party auditor quorum and signed revocation policy in one process.
The diagnostic JSON path is not a trust input. Synthetic tests pass; actual
vendor evidence, trusted collateral, guest-side challenge acquisition and
measured-boot linkage remain release gates. See
`attestation/verify/HARDWARE-VERIFICATION.md`. The Safenet Node adapter must
be wired to trusted local configuration and fresh signed identity responses.

The accompanying Panel patch hardens client framing and role checks and
provides pending-patch approval forwarding; it does not provision an operator
socket or a role-scoped broker. Never give a tenant the operator HMAC secret.
Complete the scoped broker, signing UX, deployment and rollback, real ingress
identity/recipient-key providers, and end-to-end hostile-input tests first.

Release gate: run deterministic tests with locked dependencies (including
@noble/post-quantum and PyNaCl), Nix evaluation and cloud boot tests, real
challenge-bound hardware quotes on each claimed cloud, cross-tenant and bypass
checks, and Panel/Safenet/Infrastructure integration. This is a pre-release
hardening patch, not a production security certification.

## Result mediation and state persistence (follow-up)

`QueryProxyEngine.executeRead` is a trusted adapter contract, not a wire-protocol server. It withholds buffered SELECT results until validated row identity and cardinality telemetry passes result-time anomaly detectors. The trusted adapter must enforce a hard buffer limit, independently authorize exact SQL semantics, and own database credentials. SQL classification remains heuristic; app-supplied indices are not proofs of code provenance. Do not expose this interface to callers as a standalone security boundary. Per-organization call-site maps and suspensions persist, and completed anomaly baseline statistics are checkpointed; session state is not fully persisted. The production server still lacks a mandatory data-plane adapter.

The Infrastructure installer ships a separate copy of Safenet under `aws/scripts/components/safenet/`. The hardware-verification guard and its regression test have also been applied there. Keep the standalone Safenet repository, pinned submodule, and installed copy synchronized without overwriting the Infrastructure-specific modules. The Safenet submodule must be committed/pushed separately and its parent gitlink updated only to the resulting actual commit.
