# Security Hardening: Full Analysis

This document is the comprehensive security analysis of a production Safebox. It covers every isolation layer from the internet-facing edge to the encrypted storage pool, explains how attestation works and how external clients can verify it, and analyzes the system's resilience to kernel-level exploits including Dirty Frag (CVE-2026-43284 + CVE-2026-43500) and the IPv4 TCP handshake UAF (CVE-2026-98432). For the detailed gVisor sandbox architecture and attack chain analysis, see [VM.md](VM.md). For the transparency log and instance identity protocol, see [TRANSPARENCY.md](TRANSPARENCY.md). For the OCP governance gate in the infrastructure base, see [OCP-IN-BASE.md](OCP-IN-BASE.md). For post-quantum TLS configuration, see [PQ-TLS.md](PQ-TLS.md). For the Executor (outer Safebox Console) architecture — per-org container isolation, credential proxy, and org key encryption at rest — see [EXECUTOR.md](EXECUTOR.md).

## Isolation Architecture: gVisor Everywhere

Every container on a production Safebox runs inside a gVisor sandbox. There is no runc on the system. The Docker daemon is configured with `runsc` as the default (and only) runtime via `/etc/docker/daemon.json`:

```json
{
  "default-runtime": "runsc",
  "runtimes": {
    "runsc": {
      "path": "/usr/bin/runsc",
      "runtimeArgs": [
        "--platform=systrap",
        "--network=sandbox",
        "--file-access=shared",
        "--overlay2=root:memory"
      ]
    }
  }
}
```

Every `docker run` launches into gVisor automatically. The `--privileged` flag is rejected by runsc. There is no fallback runtime and no way to escape to a native Linux container from inside the system.

### What Runs in gVisor

| Container | Purpose | gVisor Impact |
|---|---|---|
| **nginx** | TLS termination, vhost routing, ACME challenges | Internet-facing attack surface. Kernel exploits impossible inside sandbox. |
| **tenant-alpha, tenant-beta, ...** | Per-tenant Qbix Server (Node.js + PHP) | App-level RCE cannot reach host kernel. Package managers (npm, composer, pip) run inside sandbox. |
| **safebox-system@\<name\>** | Per-tenant system instances | Tool invocations (git, migrate, zfs-snapshot) execute inside sandbox. |
| **dnsclient** | Safenet DNS announce/challenge | Narrow protocol surface, sandboxed. |

### What Runs on the Host (Not in gVisor)

| Process | Why It's on the Host |
|---|---|
| **Docker daemon** | Needs direct kernel access for cgroups, namespaces, image management. |
| **safebox-keyd** | Per-tenant key derivation from master secret. Unix socket only, mode 0600. |
| **safebox-seal / safebox-unseal** | vTPM operations. Hardware-bound, cannot run in a sandbox. |
| **ZFS** | Kernel module. Manages the encrypted storage pool. |
| **Operator instance** (`safebox-system.service`) | Needs Docker socket access for container lifecycle. Unix socket only, mode 0600. |
| **Safenet node** | Registry replication, DNS zone compilation. |

The operator instance is the only process on the host that accepts requests from other processes (via its Unix socket). It has no network port. Every request to it requires both HMAC authentication (proves identity) and OCP governance verification (proves M-of-N authorization).

## Why "Docker Group = Root" No Longer Applies

The traditional argument is that Docker group membership is root-equivalent because a user can run `docker run --privileged -v /:/host alpine chroot /host bash` to get a root shell. On a production Safebox, this argument is structurally invalid:

1. **`--privileged` is rejected.** runsc refuses to start a container with `--privileged`. The flag is incompatible with gVisor's security model.
2. **No runc.** There is no alternative runtime that would honor `--privileged`. The only runtime binary on the system is `/usr/bin/runsc`.
3. **gVisor intercepts all syscalls.** Even without `--privileged`, a container started through the Docker socket enters a gVisor sandbox where the Sentry (Go application kernel) handles every syscall. There is no path from inside the container to the host kernel's syscall interface.
4. **The operator instance is systemd-hardened.** The process that talks to the Docker socket runs under 23 systemd security restrictions (PrivateTmp, ProtectSystem=strict, ProtectHome, NoNewPrivileges, MemoryDenyWriteExecute, CapabilityBoundingSet= empty, SystemCallFilter, etc.). Even if the operator instance were compromised, it can only start gVisor containers.

The Docker socket is still a privileged resource, but it can no longer produce a root shell. It can produce gVisor sandboxes, which is what it's supposed to do.

## Defense-in-Depth: 26 Independent Layers

| # | Layer | What It Prevents |
|---|---|---|
| 1 | **gVisor Sentry** | Kernel exploits (Dirty Frag, CVE-2026-98432, and all future C kernel LPEs). Go application kernel replaces Linux syscall handlers. |
| 2 | **gVisor netstack** | Network-layer kernel exploits. Go TCP/IP stack replaces Linux net/ipv4, including fragment reassembly and the TCP handshake UAF (CVE-2026-98432). |
| 3 | **gVisor seccomp** | Host syscall abuse. Sentry limited to ~60 host syscalls; rest blocked by seccomp-bpf. |
| 4 | **Gofer process** | Filesystem escape. Separate unprivileged process mediates all file I/O via LISAFS/9P with its own seccomp filter. |
| 5 | **No runc** | Runtime downgrade. No alternative runtime exists on the system. |
| 6 | **No --privileged** | Privilege escalation via Docker. runsc rejects the flag. |
| 7 | **userns-remap** | Container-to-host uid confusion. Each tenant gets a dedicated uid range in the host namespace. |
| 8 | **Per-tenant uid separation** | Cross-tenant access. Sticky bit on `/run/safebox/containers` (mode 1771) prevents socket access across tenants. |
| 9 | **HMAC authentication** | Identity spoofing. Per-container key derived by safebox-keyd via HKDF from master secret. |
| 10 | **OCP governance gate** | Unauthorized operations. M-of-N ES256 signatures on FIDO2 hardware tokens required for all privileged operations. |
| 11 | **Claim-to-operation binding** | Claim replay. OCP claim's `stm.sha256` binds it to the specific operation requested. |
| 12 | **JTI replay prevention** | Request replay. Each claim has a unique JTI; duplicates rejected. |
| 13 | **Exponential backoff** | Churn attacks. Rapid manipulation of governance keys or container lifecycle triggers increasing cooldowns. |
| 14 | **systemd hardening** | Code injection in operator instance. 23 restrictions including W^X memory, syscall filtering, capability removal. |
| 15 | **dm-verity root filesystem** | System binary modification. Kernel verifies every block against a hash tree baked into the image. Even root can't write. |
| 16 | **Secure Boot + vTPM** | Boot-chain tampering. Measured boot; ZFS encryption key sealed to vTPM; unseals only for the verified boot chain. |
| 17 | **AMD SEV-SNP** | Memory snooping by hypervisor or physical access. Hardware encryption of VM memory. |
| 18 | **ZFS encryption** | Data-at-rest exposure. AES-256-GCM on the storage pool. Key sealed to vTPM. |
| 19 | **Transparency log** | Silent tampering. Append-only log of all governance decisions, replicated across Safenet peers. |
| 20 | **Post-quantum TLS** | Harvest-now-decrypt-later attacks on data in transit. Hybrid X25519MLKEM768 key exchange (FIPS 203). |
| 21 | **Kernel module blacklist** | Exploits in unused protocols, filesystems and hardware drivers. 40+ modules blocked via `/etc/modprobe.d/safebox-blacklist.conf`. |
| 22 | **Expanded sysctl hardening** | io_uring, perf_event, userfaultfd and source-routing exploits. Eight additional kernel knobs disabled in `90-safebox.conf`. |
| 23 | **SSH prevented at boot** | Remote shell access. `safebox-sealed-ssh.service` runs Before=ssh.service and masks SSH units via overlay whiteouts before SSH can start. |
| 24 | **kernel.modules_disabled** | Post-boot module injection. Set to 1 by `safebox-sealed-boot.service` after all modules load; one-way for the life of the boot. |
| 25 | **hidepid=2 on /proc** | Cross-UID process information leakage. Each process sees only its own `/proc` entries. |
| 26 | **Open Verification** | Property trust without source disclosure. Attested AI model inside the TEE reads container code and answers rate-limited property queries, enabling M-of-N signers to vouch for properties of closed-source code. |

Layers 23-25 are conditional on sealing: they apply only to the production image (see [SEALING.md](SEALING.md)). The audit image omits them so auditors can inspect the running system. Layer 26 is a 1.1+ capability.

Compromise one layer and the others still hold. An attacker must chain multiple independent breaches to reach tenant data.

## Attestation: How a Safebox Proves What It Is

### Instance Identity

On every boot, the system component generates an ephemeral P-256 keypair in RAM. The private key is never written to disk, never serialized, never exported. The public key's SHA-256 hash is the instance identifier: `safebox://<hex>`. When the process exits, the private key is gone — a reboot forces re-attestation with a fresh identity.

### Boot-Time Attestation Claim

After startup, the system component issues a self-signed OCP claim:

```json
{
  "ocp": 1,
  "iss": "safebox://a1b2c3d4...",
  "stm": {
    "type": "attestation",
    "instancePublicKey": "data:key/es256;base64,MFkwEwYH...",
    "measurement": "0xaabb...48-byte-PCR0-hex",
    "cloud": "aws",
    "hardwareRoot": "nitrotpm",
    "parentInstance": "0xccdd...PCR4-derived-hex",
    "imageHash": "sha256:eeff..."
  },
  "nbf": "2026-04-23T14:00:00.000Z",
  "exp": "2026-04-24T14:00:00.000Z"
}
```

This asserts: I am running this measured image, on this cloud's hardware root of trust, and here is my public key so you can verify my signatures.

### Challenge-Response (Liveness Proof)

Any external client can call `POST /attestation/challenge` with a random nonce. The Safebox returns the attestation claim plus a signature over `SHA-256(nonce || claim)` using the instance's ephemeral key. This proves the Safebox is alive right now — not replaying a cached attestation.

### Transparency Log

Every attestation, succession, governance key rotation, and volume blessing is appended to an immutable transparency log at `/var/lib/safebox/transparency/transparency.json`. Each entry has a monotonically increasing sequence number. The log is replicated to `safebox.org`, which aggregates logs across all Safeboxes and detects forks (two instances claiming the same predecessor in a succession chain).

See [TRANSPARENCY.md](TRANSPARENCY.md) for the full protocol.

## Post-Quantum Cryptography: What's Protected and What's Not

### What's PQC-Protected: Data in Transit

Safebox container images build Node.js against OpenSSL 3.5+, which includes ML-KEM (FIPS 203). The hybrid `X25519MLKEM768` key exchange combines classical X25519 with ML-KEM-768 in a single TLS 1.3 handshake. Security holds if either primitive survives.

This protects all Safebox↔Jet and Safebox↔Safebox TLS connections against harvest-now-decrypt-later attacks. An adversary recording traffic today cannot decrypt it even with a future quantum computer.

See [PQ-TLS.md](PQ-TLS.md) for the image build and configuration.

### What's PQC-Protected: Data at Rest

ZFS encryption uses AES-256-GCM. Grover's algorithm reduces the effective key strength to 128 bits, which is still computationally infeasible. Data at rest is quantum-resistant without any changes.

### What's Not Yet PQC-Protected: Attestation and Governance Signatures

Attestation claims and OCP governance signatures currently use ES256 (ECDSA P-256 + SHA-256). Shor's algorithm breaks ECDSA on a cryptographically relevant quantum computer (CRQC).

The practical risk depends on the use case:

**Attestation claims** have a 24-hour validity window. An attacker would need to break ES256 in real time to forge a live attestation — harvest-now-decrypt-later doesn't apply because a stale attestation proves nothing. Until a CRQC can factor P-256 in under 24 hours, classical attestation signatures are safe.

**Governance claims** are more sensitive. A governance claim authorizes a specific operation (container creation, model installation, key rotation). If an attacker could forge governance signatures, they could authorize arbitrary operations. The FIDO2 hardware tokens holding the ES256 keys are the root of trust.

### Path to PQC Attestation and Governance: Hybrid Dual Signatures

The OCP claim format already supports multiple entries in the `key[]` and `sig[]` arrays. The natural extension is dual-signing:

```json
{
  "ocp": 1,
  "iss": "safebox://a1b2c3d4...",
  "stm": {
    "type": "attestation",
    "instancePublicKey": [
      "data:key/es256;base64,MFkwEwYH...",
      "data:key/ml-dsa-65;base64,MIIHbjA..."
    ],
    "measurement": "0xaabb...",
    "cloud": "aws",
    "hardwareRoot": "nitrotpm"
  },
  "key": [
    "data:key/es256;base64,MFkwEwYH...",
    "data:key/ml-dsa-65;base64,MIIHbjA..."
  ],
  "sig": [
    "base64...es256-signature...",
    "base64...ml-dsa-65-signature..."
  ]
}
```

**ML-DSA-65** (FIPS 204, previously known as Dilithium3) is the NIST post-quantum digital signature standard at security level 3 (128-bit post-quantum security). OpenSSL 3.5+ includes ML-DSA, so the same image build that enables PQ-TLS also enables PQ signatures. Node.js linked against OpenSSL 3.5+ can generate and verify ML-DSA signatures using the same `crypto.sign()` / `crypto.verify()` API.

The hybrid approach: the Safebox generates both an ES256 and an ML-DSA-65 keypair at boot. Attestation claims are dual-signed with both keys. Verifiers check both signatures — if either is valid, the attestation holds. This provides backward compatibility (existing clients that only understand ES256 can ignore the ML-DSA signature) and forward security (if P-256 is broken, ML-DSA still holds; if ML-DSA is broken, ES256 still holds).

### Can an External Client Verify Attestation in a PQC Way?

Yes. A Safecloud client (or any external verifier) can verify PQC attestation by:

1. **Calling `POST /attestation/challenge`** with a random nonce. The Safebox returns the dual-signed attestation claim and a dual challenge signature (one ES256, one ML-DSA-65) over the nonce.

2. **Verifying both signatures.** The client checks:
   - The ES256 signature over `SHA-256(nonce || claim)` using the ES256 public key from `instancePublicKey[0]`.
   - The ML-DSA-65 signature over `SHA-256(nonce || claim)` using the ML-DSA-65 public key from `instancePublicKey[1]`.
   - Both keys match the ones declared in the attestation claim's `stm.instancePublicKey`.
   - The claim has not expired (`nbf <= now <= exp`).
   - The `measurement` (PCR0) matches the expected blessed image hash.

3. **Trusting the result if either signature verifies.** If the classical signature is broken by a quantum computer, the PQ signature still proves authenticity. If ML-DSA turns out to have an unforeseen weakness, ES256 still holds.

The Safecloud client libraries need to add ML-DSA-65 verification support. Since Safecloud clients are software (not hardware tokens), they can be updated to use any crypto library that implements FIPS 204 — OpenSSL 3.5+, liboqs, or a pure-JavaScript implementation like `pqc-ml-dsa`.

For governance claims, the path is longer because the signing keys are on FIDO2 hardware tokens. PQ signature support on FIDO2 tokens depends on hardware manufacturers adopting FIPS 204. In the interim, governance claims can use a software-based ML-DSA co-signature alongside the hardware ES256 signature, with the ML-DSA private key stored in the Safebox's encrypted ZFS pool (protected by vTPM-sealed encryption and dm-verity). This is a weaker trust model for the PQ signature (software key vs. hardware token) but still provides quantum resistance for the signature itself.

## OCP Governance: Authorization at the Infrastructure Layer

The infrastructure base independently verifies that M-of-N governance signers approved every privileged operation. HMAC proves identity (who is speaking); OCP proves authorization (whether the operation was approved). Both must pass.

### Thresholds

| Operation | Threshold | Why |
|---|---|---|
| `POST /system` (all tool invocations) | 3 of 5 | dnf, docker exec, git, migrate, zfs — any tool call can modify the trust surface. |
| `POST /containers/create` | 4 of 5 | Adds a new entity with its own HMAC key. Expands the trust surface. |
| `POST /containers/destroy` | 4 of 5 | Removes a container and its key. |
| `POST /models/install` | 2 of 3 | Supply chain operation. External model weights enter the system. |
| `POST /volumes/install` | 2 of 3 | External volumes mounted into the base. |
| `POST /succession/*` | 4 of 5 | Transfers the master secret between instances. |

### Genesis Keys

The genesis governance keys are baked into the base image at build time. They are part of the dm-verity-measured filesystem — they contribute to PCR0. Changing who controls the Safebox IS building a new image, which requires governance approval of the new image, which requires M-of-N of the current key set. This is a bootstrap loop by design — the root of trust cannot be silently replaced.

### Key Rotation

Runtime key rotation requires a supermajority (M+1) of the current key set. Exponential backoff applies to churn: the cooldown between key removal operations doubles with each removal. If multiple rotations happen within a 90-day window, the cooldown multiplier increases from 2x to 3x to 4x. Even with 9 of 10 keys compromised, a full governance takeover takes years, giving the honest minority time to respond.

See [OCP-IN-BASE.md](OCP-IN-BASE.md) for the full protocol.

## Image Sealing: Audit vs Production Hardening

Safebox uses a two-image workflow (identical across AWS, GCP, Azure and OCI). An **audit image** has SSH and root access so external auditors can inspect a running instance. After the audit passes, `safebox-seal-image.sh` seals the image by writing a single flag file (`/etc/safebox/sealed`). The resulting **production image** differs from the audit image by exactly one file on disk. At boot, two systemd services detect the flag and apply hardening measures that would have blocked the auditors' work:

| Measure | Service | Timing | Why conditional |
|---------|---------|--------|-----------------|
| **SSH prevented** | `safebox-sealed-ssh.service` | `Before=ssh.service` — runs before SSH can start | Auditors need SSH to log in and inspect the running system |
| **kernel.modules_disabled=1** | `safebox-sealed-boot.service` | `After=multi-user.target` — runs after all modules load | Auditors may need diagnostic modules (`kprobes`, tracing) |
| **hidepid=2 on /proc** | `safebox-sealed-boot.service` | `After=multi-user.target` | Auditors inspect all process ownership and listeners |

SSH binaries and config remain on the dm-verity root filesystem but are invisible to userspace on sealed boots because the overlay whiteouts take precedence. This design eliminates all seal-step nondeterminism: the only on-disk change between Image A and Image B is the flag file.

The two services are split to avoid a dependency cycle. `safebox-sealed-ssh.service` must run Before=ssh.service (to prevent SSH from ever starting), but `safebox-sealed-boot.service` must run After=multi-user.target (to ensure all kernel modules are loaded before `modules_disabled=1`). Since ssh.service is part of multi-user.target, a single unit cannot satisfy both orderings. The early unit (`sealed-ssh`) handles SSH masking with `ConditionPathExists=/etc/safebox/sealed`; the late unit (`sealed-boot`) handles module lockdown and process isolation. Both `modules_disabled` and `hidepid` are one-way for the life of the boot — they cannot be undone without a reboot, which on a dm-verity root returns the box to its verified state.

See [SEALING.md](SEALING.md) for the full workflow, file inventory and verification steps.

## Proactive Kernel Attack-Surface Reduction

Beyond responding to specific CVEs, the base image proactively disables kernel features that Safebox does not use. Every disabled feature is one fewer entry point for a future, undisclosed vulnerability.

### Kernel Module Blacklist

`/etc/modprobe.d/safebox-blacklist.conf` prevents the kernel from loading modules for protocols, filesystems and hardware that a cloud-hosted Safebox never uses. Each entry uses `install <module> /bin/false`, which makes `modprobe` return success without loading the module — so autoloaders and dependency pulls do not reintroduce attack surface.

**Blocked network protocols:** SCTP, DCCP, TIPC, RDS, n-hdlc, AX.25, NET/ROM, X.25, ROSE, DECnet, Econet, IEEE 802.15.4, IPX, AppleTalk, SNAP (psnap), 802.3 (p8023/p8022), CAN, ATM. Safebox uses only IPv4/IPv6 TCP, UDP, Unix sockets and vsock (for Nitro Enclave communication). Every other protocol family is pure attack surface — many have had remote code-execution CVEs over the years, and several are effectively unmaintained.

**Blocked filesystems:** cramfs, freevxfs, jffs2, hfs, hfsplus, udf. Cloud VMs never mount these. A crafted filesystem image that triggers a bug in one of these parsers is a standard local privilege-escalation technique; blocking the module removes it entirely.

**Blocked hardware:** usb-storage, firewire-core, firewire-ohci, thunderbolt, bluetooth, btusb, cfg80211, mac80211. Cloud VMs have no USB ports, no FireWire, no Thunderbolt, no Bluetooth and no wireless NICs. These modules serve only as attack surface for DMA attacks, BlueBorne-style exploits and rogue-device scenarios that do not apply.

### Expanded Sysctl Hardening

`/etc/sysctl.d/90-safebox.conf` disables kernel features beyond the original HARDENING-PLAN.md scope:

| Sysctl | Value | Why |
|---|---|---|
| `kernel.perf_event_paranoid` | `3` | Restricts perf_event to CAP_PERFMON processes. Unprivileged performance counters have been used in side-channel attacks (Spectre-variant timing, cache eviction). Safebox runs no profiling workloads. |
| `kernel.io_uring_disabled` | `2` | Disables io_uring for all users. io_uring has had a steady stream of privilege-escalation CVEs since its introduction in 5.1. Safebox uses no io_uring — all I/O goes through standard read/write or gVisor's emulated syscalls. |
| `vm.unprivileged_userfaultfd` | `0` | Restricts userfaultfd to privileged processes. Unprivileged userfaultfd is a textbook building block for kernel exploit races — it lets an attacker pause a page fault mid-copy, creating a controlled TOCTOU window. |
| `fs.suid_dumpable` | `0` | Prevents core dumps from setuid binaries. Core dumps can leak credentials and encryption keys from process memory. |
| `net.ipv4.tcp_syncookies` | `1` | Enables SYN cookies. Under a SYN flood, the kernel encodes connection state in the SYN-ACK sequence number instead of allocating backlog memory, preventing resource exhaustion without dropping legitimate connections. |
| `net.ipv4.conf.*.accept_source_route` | `0` | Disables IP source routing on all interfaces. Source-routed packets let an attacker specify the path through the network, bypassing firewall rules and network segmentation. |
| `net.ipv4.conf.default.*` | matches `all` | Ensures new interfaces inherit the same hardening as `all`. Without `default` settings, a dynamically created interface (Docker bridge, veth pair) would use kernel defaults. |
| `net.ipv6.conf.*.accept_source_route` | `0` | Same as IPv4 source-route disable, for IPv6. |

## Kernel CVE Resilience

This section analyzes specific kernel CVEs and why they do not compromise Safebox deployments.

### CVE-2026-43284 + CVE-2026-43500 (Dirty Frag)

IPv4 fragment reassembly exploits in the host kernel's `net/ipv4` path. gVisor's netstack handles all fragment reassembly for container traffic in userspace Go code, so the vulnerable kernel code path is never reached by container workloads. The host kernel is patched in the base image, but even without the patch, no container-originated traffic can trigger the bug.

### CVE-2026-98432 (IPv4 TCP Handshake UAF)

CVSS 9.8, remote, unauthenticated. A use-after-free in the host kernel's TCP handshake code (`net/ipv4/af_inet.c`, `net/ipv4/tcp_ipv4.c`): when a connecting peer sends IPv4 header options, the kernel passes the option block to the new socket without copying, then frees it while another CPU may still read it. Impact ranges from heap disclosure to remote code execution.

**Why Safebox is protected (three layers):**

1. **gVisor netstack.** All container TCP traffic uses gVisor's Go TCP/IP stack. The vulnerable kernel functions are never called for container workloads. This is the primary defense — it is architectural, not a patch race.
2. **Host firewall rule.** The `safebox-imds.nft` input chain drops all inbound TCP SYN packets carrying IPv4 header options (`ip hdrlength > 5 tcp flags syn`) before any port accept. This prevents the vulnerable code path from being reached even for the host's own listeners. Legitimate TCP connections are unaffected because timestamps, window scaling, and SACK are TCP-layer options (inside the TCP header), not IP-layer options (in the IPv4 header).
3. **MPTCP disabled.** The CVE is especially dangerous with MPTCP listeners (Go ≥1.24 enables MPTCP by default). The sysctl `net.mptcp.enabled = 0` in `90-safebox.conf` disables MPTCP at the kernel level, removing this attack surface entirely.

The host kernel should still be patched in the base image as a matter of course, but the Safebox deployment is protected independently of the host kernel version.

## Multi-App Isolation and Blast Radius

A single Safebox can host multiple applications, each running in its own gVisor-sandboxed Docker container with its own volumes, network rules, and capabilities. This isolation is structural, not policy-based — each app is in a separate container with a separate UID range (userns-remap), separate network namespace, and separate filesystem view. App A cannot see App B's processes (`hidepid=2`), cannot access App B's data (separate ZFS datasets), and cannot reach App B's container network (inter-container communication is disabled by default via `icc: false` in the Docker daemon config).

### Blast Radius of an App-Level Vulnerability

If an application has a logic error — even a full remote code execution vulnerability — the blast radius is contained to that application's container:

| What the attacker gets | What they don't get |
|---|---|
| Access to that app's data (its own database, its own volumes) | Access to any other app's data |
| Ability to make network requests the app is allowed to make | Access to the host filesystem (gVisor sandbox) |
| Ability to read that app's environment variables and credentials | Access to the host kernel's syscall interface |
| Whatever authority the app itself has for that boot | Persistence across reboot (dm-verity restores the verified image) |
| | Lateral movement to other containers on the same Safebox |
| | Access to the Docker socket, ZFS keys, or governance credentials |
| | Ability to install a backdoor that survives reboot |

This is a fundamentally different blast radius from a traditional VPS or even a standard Docker deployment, because the gVisor sandbox prevents the attacker from reaching the host kernel even if they achieve root inside the container, and the dm-verity root filesystem prevents any changes from persisting across reboot.

### Shared Infrastructure Services

Applications on the same Safebox share infrastructure services without sharing each other's data:

| Service | Isolation Model |
|---|---|
| **MariaDB** | Each app gets its own database with its own credentials. A compromised app can trash its own tables but cannot query another app's database. |
| **LLM inference** | The Safebox proxies requests to configured providers (or runs local models). Each app calls through the proxy with its own quota. Other apps don't see the requests. |
| **ffmpeg / ImageMagick** | Available as host services or sidecar containers. Processing happens outside the app's container, so a malicious input that exploits a media processing vulnerability is contained in the processing sandbox, not in the app's data volume. |
| **Typesense** | Each app gets its own collection namespace. Full-text search is shared infrastructure; search indexes are per-app. |
| **Redis** | Each app gets its own key prefix or database number. Cache is shared infrastructure; cached data is per-app. |

The net effect: each app gets the blast-radius containment of its own isolated container, the shared services of a full-stack server (databases, media processing, AI inference, search), and the security posture of a hardware-attested, immutable-root system — without any single app being able to compromise another app, the host, or the network.

### Cross-Safebox Services via Safenet

For workloads that span multiple Safeboxes (e.g., an app on Safebox A that needs GPU inference from Safebox B), Safenet provides transparent remote service calls over mutual TLS between attested Safeboxes. Both sides verify each other's TPM quotes before exchanging data. The app on Safebox A doesn't know or care that the call left its box — the Safenet layer handles attestation, routing, and settlement. Inter-Safebox service costs are metered and settled automatically in Safebux, the Safenet micropayment protocol. No credit cards, no invoicing, no payment API integration — the operator of Safebox A sees a line item for GPU time consumed, and the operator of Safebox B sees revenue.

See the [Safenet README](https://github.com/Safebots/Safenet) and [Safenet PROTOCOL.md](https://github.com/Safebots/Safenet/blob/main/PROTOCOL.md) for the full protocol specification.

## Container Isolation Proof Chain

Multiple containers share one Safebox. Each runs code the other containers know nothing about — a tenant's proprietary app, a third-party model runner, a closed-source plugin. The isolation proof does not require inspecting the code inside any container. It requires inspecting one file.

### The wrapper is the proof

`safebox-container` (`/opt/safebox/bin/safebox-container`) is a root-owned wrapper on the dm-verity root filesystem. It builds a fixed `docker run` command line:

| Flag | What it enforces |
|------|------------------|
| gVisor runtime (`runsc`) | Every syscall goes through gVisor's Go application kernel, never the host kernel |
| `--cap-drop ALL` | Container starts with zero Linux capabilities |
| `--read-only` | Container filesystem is read-only |
| `--security-opt no-new-privileges` | No setuid/setgid escalation inside the container |
| `--pids-limit 1024` | Fork bomb containment |
| Exactly 3 `-v` mounts | Tenant workspace, HMAC socket, keys (read-only). No other host paths are visible. |
| `userns-remap` (via daemon.json) | Container "root" is host UID 100000+; even a gVisor escape lands as an unprivileged user |
| `icc: false` (via daemon.json) | Docker drops all inter-container traffic at the bridge. Container A cannot send a packet to Container B. |

No code path in the wrapper accepts user input that modifies these flags. An auditor reads the wrapper, confirms the fixed argv, and knows the isolation properties hold for every container launched by it — regardless of what code runs inside.

Because the wrapper is on the verity root, it is byte-for-byte the audited code. The TPM attestation quote proves the running instance has that exact wrapper. A modified wrapper produces different PCR values and cannot unseal the HMAC keys.

### What each layer prevents

**gVisor prevents kernel exploitation.** A container that finds a Linux kernel CVE gets nothing — gVisor's Go kernel handles the syscall, and the vulnerable host kernel code path is never reached. This is why Dirty Frag (CVE-2026-43284) and the TCP handshake UAF (CVE-2026-98432) do not affect containers.

**User namespace remapping prevents host UID confusion.** Each container's root maps to a high host UID (100000+). A process that somehow escapes gVisor's syscall interception lands as an unprivileged user that cannot read other tenants' keys, write to the verity root, or access the Docker socket.

**`icc: false` prevents lateral movement.** Container A cannot network to Container B. Period. Each container sees only its bound HMAC socket and its tenant workspace. There is no shared network namespace, no bridge traffic, no discovery.

**Per-tenant systemd scoping prevents filesystem crossover.** `safebox-system@tenant.service` has `ReadWritePaths=/var/lib/safebox/tenants/%i` — the kernel prevents it from touching another tenant's directory, enforced independently of container isolation.

**HMAC key derivation prevents identity spoofing.** Each container's HMAC key is HKDF-derived from the master with a per-container info string. Possessing one container's key reveals nothing about any other container's key. The system component knows which container is calling by the socket it arrives on, and verifies the HMAC against that container's specific key.

### What this means for auditors

An auditor proves multi-container isolation in four steps:

1. **Mount Image A**, read `safebox-container` — verify the fixed argv, the three mounts, the gVisor runtime
2. **Read `daemon.json`** — verify `userns-remap: default`, `icc: false`, `runsc` is the only runtime
3. **Read `safebox-system@.service`** — verify `ReadWritePaths` is tenant-scoped, no `--userns=host`, no supplementary groups crossing tenant boundaries
4. **Replay the one-file seal**, compute the hash, compare to the TPM quote on a running instance

After these four steps, the auditor knows: every container on that Safebox is gVisor-sandboxed, UID-isolated, network-isolated, and filesystem-scoped — regardless of what code any tenant put inside it. The code inside is irrelevant to the isolation proof.

## Open Verification: Property Attestation Without Source Disclosure

Container isolation proves that containers can't interfere with each other. But a separate question remains: how do you trust what's *inside* a container when you can't see its code?

Open source's answer was: "read the code." The empirical reality was that almost no one did. Critical vulnerabilities sat in public codebases for years — Heartbleed (two years in OpenSSL), the XZ Utils backdoor (two years of social engineering). The "many eyes" premise was false.

**Open Verification** provides a strictly stronger mechanism: an attested AI model, co-located with the actual code inside the TEE, reads the code and answers property queries. The TEE attestation proves the AI is reading the real code. Rate limiting and response constraints prevent the AI from leaking the code itself.

### How it works

An AI model (local or remote, but always inside the attested environment) has full access to the container's code, dependencies, and configuration. External parties — regulators, customers, auditors, M-of-N governance signers — submit natural language queries about **properties** of the code:

- "Does this application store passwords in plaintext?"
- "Does this plugin make network calls to any domain not on the egress allowlist?"
- "Did the latest npm update introduce any new filesystem writes outside the tenant workspace?"
- "Does this model runner expose any endpoint that bypasses HMAC authentication?"
- "Are there any dependencies with known CVEs in the current lockfile?"

The AI processes each query against the real code and produces a response. The response is constrained by a response governor that enforces rate limits (preventing exhaustive extraction), character limits (preventing bulk reproduction), and content-aware filtering (blocking verbatim code snippets while allowing property assertions). The attestation proof binds the response to the specific AI model, code version, and query — proving the answer came from reading the actual code, not from a fabricated report.

### Shareable verification links

A verification link encodes a specific query and the attested environment it runs against. Anyone who follows the link gets the AI's answer plus an attestation proof. This turns a property claim into a cryptographically verifiable assertion:

- A data owner publishes a link: "ask this attested AI whether we encrypt PII at rest"
- A regulator clicks the link, gets an attested yes/no answer
- The answer is reproducible — the same link produces the same answer because the AI, the code, and the RNG seed are fixed and attested

This is not a screenshot of a test result (which could be fabricated). It is a reproducible attested computation (which cannot be forged without defeating the hardware attestation).

### M-of-N governance with Open Verification

The M-of-N governance model composes with Open Verification to solve the closed-source approval problem. When a dependency update or image rotation is proposed:

1. **The AI reviews the change.** The attested AI model diffs the old and new code, checks security properties (no new network endpoints, no capability escalation, no plaintext secrets, no known CVEs), and produces a property report. The report is itself an attested document — bound to the specific code versions and AI model by the TEE.

2. **The Software Signer checks structural invariants.** It verifies the container wrapper is unchanged, gVisor is still the runtime, no new privileged mounts were added, the egress rules are intact. The Software Signer does not read the code — it checks the *shape* of the change.

3. **The human signers review the AI's property report.** They see attested assertions like "no new outbound network calls," "all passwords hashed with bcrypt," "no dependencies with CVSS > 7.0." They co-sign based on these property attestations, not by reading the code themselves.

4. **The new hash is signed.** The M-of-N quorum approves the new image or container hash. The governance log records the approval, the property report, and the attestation chain.

The signers vouch for *properties* ("this container does not exfiltrate data") without seeing the *implementation* (the actual code). The AI's attestation is the bridge — it reads the code so the signers don't have to, and the TEE proves the AI read the real code.

### Dependency updates: what gets signed

When npm, composer, pip, or cargo update a dependency, the flow is:

1. The update is proposed (manually or by a scheduled check)
2. The attested AI reviews the new dependency code against the property checklist: no new network calls, no new filesystem paths, no capability changes, no known vulnerabilities, no obfuscated code
3. The AI produces a signed property report attesting that security invariants are preserved
4. The Software Signer verifies the structural invariants (wrapper unchanged, mounts unchanged, gVisor unchanged)
5. The human signers review the AI's report and co-sign
6. The new image hash — which incorporates the updated dependency — is signed by the governance quorum
7. The signed hash is published to the governance log; running Safeboxes accept the new image on the next rotation

What gets signed is the **hash of the new image** (or container image, for per-container updates). The AI's property report is evidence supporting the approval — it is recorded in the governance log alongside the signed hash so future auditors can see what properties were verified before the update was approved.

### Safecloud distribution: encrypted git with signed CIDs

Code bundles — proprietary plugins, tenant apps, model runner configs — are distributed to Safeboxes through Safecloud's encrypted storage layer. The `git-remote-safecloud` helper (installed at `/usr/local/bin/git-remote-safecloud` on every Safebox) implements the standard git remote-helper protocol for `safecloud://` URLs:

```
git clone safecloud://jet.example.com/my-plugin
git push safecloud://jet.example.com/my-plugin main
```

Git handles everything local (objects, diffs, merges, history). The helper handles everything network: packfiles are encrypted with AES-256-GCM, stored as Safecloud chunks, and refs are encrypted metadata. The **CID** (SHA-256 of the encrypted chunk) is what M-of-N governance signs — it is the content-addressed identifier for the bundle.

The distribution chain: code is committed → `git push` encrypts the packfile and stores it in Safecloud → the CID is recorded → M-of-N governance signs the CID (with the AI's property report as evidence) → the signed CID is published to the governance log → a Safebox that needs the code verifies the governance signature on the CID → fetches the encrypted chunks from Safecloud → decrypts with the TEE-attested key (only works if the Safebox's attestation matches) → git unpacks the objects locally.

The encryption key is gated by TEE attestation. A Safebox that doesn't match the attested image hash cannot decrypt the chunks. The chunks themselves can sit on any Safecloud node or CDN — they're opaque ciphertext without the key. This is the "controlled-fidelity distribution" model applied to source code: the "high-resolution" original is the source, and only attested Safeboxes get it.

### From source to running code: the post-delivery build step

Git handles transport — encrypted packfiles in, source tree out. But a running Safebox needs built artifacts: resolved dependencies (`node_modules/`, `vendor/`), compiled assets, database migrations, service restarts. Git doesn't do that, and it shouldn't.

The system component already handles this. Its `/system` endpoint accepts tool invocations — `npm`, `pip`, `cargo`, `gem`, `composer`, `git`, `migrate` — and executes them inside the tenant's gVisor container via `docker exec`. Each invocation requires HMAC authentication (proves identity) and goes through the `managed-containers.json` allowlist (proves authorization). The build tools never run on the host.

The complete M-of-N delivery-to-running-code chain:

1. **Developer pushes.** `git push safecloud://jet.example.com/my-plugin main` — the packfile is encrypted, chunked, stored in Safecloud. The push includes the lockfile (`package-lock.json`, `composer.lock`, `Cargo.lock`) pinning every dependency.

2. **Governance signs the CID.** M-of-N signers approve the new code — either by reading it (open source), or by reviewing the attested AI's property report (Open Verification). The signed CID is published to the governance log.

3. **Target Safebox receives the update.** The system component verifies the governance signature on the CID, fetches and decrypts the encrypted chunks, and git unpacks the objects into the tenant's workspace inside its gVisor container.

4. **Post-receive build.** A `safebox-post-receive` hook (on the dm-verity root, immutable, part of the audited image) calls the system component to run the build steps declared in the project's `safebox.json`:
   - `npm ci` (installs from the lockfile — deterministic, no network resolution needed if the lockfile is complete)
   - `composer install --no-dev` (same: lockfile-driven)
   - Database migrations via `migrate`
   - Any other build step declared in `safebox.json` and allowed by `managed-containers.json`

5. **Service restart.** The system component restarts the tenant's container with the new code. The old container's gVisor sandbox is destroyed; the new one starts clean.

Every step in this chain is either on the verity root (the hook, the system component, the wrappers), inside a gVisor sandbox (the build tools, the running app), or governed by M-of-N (the CID approval). There is no step where unaudited code runs on the host.

**Why git is sufficient for transport.** Git handles content-addressed storage, delta compression, branching, merging, and history — you don't want to reimplement any of that. The `git-remote-safecloud` helper adds encryption and Safecloud storage on top without changing git's local model. The build step is separate because it's a different concern: transport is about moving bytes, building is about making them runnable. Mixing the two (as some CI/CD systems do) makes the trust boundary harder to audit. Keeping them separate means you can audit the transport (the helper, ~550 lines) and the build (the system component, ~4200 lines) independently.

### Why this is strictly better than open source

Open source provides theoretical readability. Open Verification provides actual reading. An attested AI reads the entire codebase on every update, checks every dependency, and produces verifiable property reports — something no human community does reliably. The attestation hardware proves the AI read the real code, not a sanitized copy. The rate limiting prevents the AI from leaking the code, preserving intellectual property while providing verifiable trust.

For the M-of-N governance signers, this means they can approve updates to code they've never seen and maintain genuine confidence in the security properties, because the AI's attestation is hardware-bound and the property report is a signed, auditable document in the governance log.

## Model Weights as Attested Streaming Content

Safecloud already handles encrypted streaming of video and audio with per-viewer access control, tiered fidelity, and pay-per-minute metering. Model weights are the same class of asset: large, valuable digital content where the owner controls who runs it, on what hardware, under what terms.

### Distribution: network or pre-loaded volume

Model weights are encrypted into Safecloud chunks using the provider's HKDF key tree. Two delivery paths:

**Network delivery.** Chunks are stored on Safecloud jets. The Safebox fetches, decrypts, and installs via `POST /models/install`. This works for any model size but is slow for large weights — a 70GB LLM takes minutes to download.

**Archive delivery.** Chunks are packed into a Safecloud archive — either a shard directory on a block volume or a single `.safecloud` packed file. The archive can sit anywhere: a pre-loaded EBS volume attached at launch (~1GB/s local reads — a 70GB model in ~70 seconds), a file on S3 or a CDN (downloaded once, read locally), IndexedDB in a browser (a browser Drop serving cached content), a USB drive for air-gapped delivery. The archive needs no encryption of its own because the chunks inside are already AES-256-GCM ciphertext. Only a Safebox (or client) whose keys match can decrypt. The same Safecloud client code, HKDF key tree, and CID verification apply regardless of where the archive sits.

You may have keys to some roots in an archive but not others. A single archive can contain model weights for five tiers; a customer with a Tier 2 grant can decrypt Tier 2's chunks and nothing else. A Drop serving cached chunks from its local archive serves only the chunks the requester has keys for — partial sharing is structural, not policy.

### Access control: per-Safebox key grants

A model provider encrypts weights with a key derived from their HKDF tree. Access is granted per-Safebox: the Safebox proves its attestation (TPM quote over the governance-approved image hash), the provider's key issuance service verifies the attestation, and issues a decryption key encrypted to the Safebox's ephemeral public key. The model weights never leave the TEE unencrypted. A Safebox that doesn't match the attested image — a modified image, a different operator's box, a VM without a TPM — cannot decrypt.

Tiered access uses separate keys for separate content:

| Tier | Content | Key |
|------|---------|-----|
| Full | Complete model weights | Key A |
| Quantized | INT8/INT4 quantized weights | Key B |
| Expert layers (MoE) | Individual expert modules (medical, legal, code) | Key C, D, E per expert |
| Embedding only | Embedding layer weights for retrieval | Key F |

Each tier is a separate Safecloud grant. A customer buys access to the medical expert layer; their Safebox gets Key D; they can decrypt and load that expert alongside the base model. The model provider controls which experts go to which customers without running any infrastructure.

### Metering: attestation-enforced usage reporting

Safecloud meters streaming content by time (pay-per-minute). But the Safebox controls the inference loop and can meter by whatever unit makes sense for the model type:

| Model type | Metering unit |
|------------|---------------|
| LLM (text generation) | Tokens generated |
| Diffusion (image) | Images generated |
| Audio (TTS, music) | Audio seconds |
| Video | Video seconds |
| MoE expert activation | Per-expert-per-request |

The metering code is on the dm-verity root — part of the attested, measured image. The Safebox reports usage to Safenet, which settles in Safebux. The model provider doesn't trust the operator's self-reported usage; they trust the attestation, which proves the metering code is the same code that was audited and governance-approved.

### Streaming and sharding for large models

**Streaming inference.** A transformer loads layer by layer. The Safecloud client can stream and decrypt chunks on demand — layer 0 arrives, gets decrypted into GPU memory, inference begins on the first tokens while subsequent layers are still arriving. First-token latency approaches a locally-cached model. On the volume delivery path, this means reading sequentially through the mount at SSD speed. On the network path, it means pipelining chunk fetches with decryption and GPU transfer.

**Sharded inference across Safeboxes.** A model too large for one GPU splits across multiple Safeboxes. Layers 0-39 on Safebox A, layers 40-79 on Safebox B. Each Safebox gets decryption keys only for its shard's chunks — neither Safebox sees the full model. Inter-Safebox communication goes through Safenet mutual-TLS with attestation on both sides (each Safebox verifies the other's TPM quote before exchanging activations). This is tensor parallelism with a trust boundary at each shard: a compromised Safebox gets only its layers, not the full model.

### The model marketplace this enables

A model provider publishes encrypted weights to Safecloud. Customers launch attested Safeboxes and request access. The provider's key issuance service verifies attestation and grants per-tier keys. The Safebox decrypts and runs inference. Usage is metered per-token and settled in Safebux. The provider gets paid per use without running any infrastructure, and the weights never leave attested hardware unencrypted.

This is the same architecture Safecloud uses for streaming video — just applied to a different class of digital content. The provider controls distribution (attestation-gated decryption), controls fidelity (tiered access), and gets paid (Safebux metering). The customer gets the model running on their own attested hardware without the weights being extractable.

## On-Premises Deployment Trust Model

Safebox does not require cloud infrastructure. A bare-metal server with a TPM 2.0 chip provides equivalent or stronger trust properties than a cloud deployment, because there is no hypervisor between the measurement and the hardware.

### Three deployment tiers

**Your own Safebox on your own hardware** — strongest for self-hosted workloads. Physical TPM 2.0, no cloud provider in the trust chain, you control physical security. The dm-verity root, Software Signer, M-of-N governance, and egress control work identically on bare metal.

**Your Safebox on a major cloud** — required when third parties need to trust your Safebox without trusting your physical security. The cloud provider is a neutral third party: with confidential compute (SEV-SNP/TDX), neither you nor the cloud provider can tamper with the running VM undetected. The attestation chain goes from the CPU vendor's silicon through the confidential VM to the governance log.

**Someone else's Safebox on a major cloud (Safenet)** — maximum trust for the verifier. You don't operate the box. You verify its attestation chain and check the governance log. Zero operational dependency on the operator.

### Closing the physical access gap for third-party trust on bare metal

On-prem hardware faces a question cloud deployments don't: "how do I know you didn't tamper with the hardware?" Two mechanisms close this:

**fTPM (firmware TPM on the CPU die).** AMD's fTPM and Intel's Platform Trust Technology move the TPM into the CPU itself. There is no external LPC/SPI bus to tap with a hardware interposer. The only way to attack the TPM is to attack the CPU die — a nation-state capability, not a commercial threat.

**Endorsement Key (EK) certificate chain.** Every TPM 2.0 chip has an Endorsement Key burned in at manufacturing by the vendor (Infineon, STMicro, Nuvoton, or AMD/Intel for fTPMs). The EK comes with a certificate chain back to the manufacturer's root CA. If someone physically replaces the TPM (or the entire motherboard), the EK changes. The governance log records the original EK; the mismatch is detectable remotely — the new chip cannot produce attestation quotes that chain back to the original endorsement. A verifier confirms: (1) the EK certificate chains to the manufacturer's root CA, (2) the EK matches the one registered in the governance log, (3) the attestation quote is signed by that specific chip.

**Trust equivalence.** With fTPM + EK verification, on-prem trust bottoms out at the same place as cloud: the CPU vendor's silicon. On bare metal with AMD fTPM, you trust AMD's silicon. On AWS with SEV-SNP, you trust AMD's silicon. The trust assumption is identical. The only difference is that cloud adds a neutral-ground property (neither party controls the physical hardware), while on-prem requires EK verification to achieve the same assurance remotely.

### When to use which

Use bare metal when you are the only party that needs to trust the Safebox, or when third parties can verify via fTPM + EK attestation. Use cloud when the neutral-ground property matters (neither party owns the hardware) or when operational convenience outweighs the marginal trust benefit of physical control. The Safebox image, governance protocol, and attestation chain are identical in both cases.

## Executor (Outer Safebox) Isolation

The Executor runs two categories of per-org gVisor containers — Console containers (PHP governance UI) and Protocol containers (U language runtime for workflow execution) — plus host-level services that no container can reach directly (Software Signer, safebox-keyd, egress proxy). Each org gets its own pair of containers, each with its own UID range, ZFS dataset, HKDF-derived HMAC key, and Unix socket. The `safebox-container` wrapper enforces gVisor, `--cap-drop ALL`, `--read-only`, userns-remap, and `icc: false` — same flags, same immutable wrapper on the Nix store.

**Two container types, separate blast radius.** Console and Protocol containers for the same org are separate gVisor sandboxes with separate UID ranges, separate sockets, and `icc: false` between them. A compromised Console cannot reach the Protocol container, and vice versa. Both talk only to the System Component via their respective per-org sockets, and the System Component enforces per-socket action allowlists.

**Protocol containers.** Each org's Protocol container runs the U language binary from the Nix store (immutable, TPM-measured). Protocol definitions are stored in the org's ZFS dataset and governed by M-of-N. The U runtime executes Protocol steps — calling model runners on the inner Safebox via the private link, making external API calls through the credential proxy and egress proxy, signing transactions with org keys. The Protocol container has no direct network access (`icc: false`, no IP connectivity). It communicates only with the System Component via its per-org Unix socket.

**Credential proxy.** Neither Console nor Protocol containers touch secrets. When either needs to make an API call requiring credentials, it sends a structured request to the System Component via its per-org socket. The System Component decrypts the org's credential (HKDF-derived key from the TPM-sealed master), injects it into the API call, returns the result. The credential enters the System Component's memory for the duration of one call and is never sent to any container.

**Transparent auth-rewriting proxy.** PHP web apps on the inner Safebox keep their `app.json` with API keys for Telegram, Stripe, Facebook, SMTP, etc. — but the keys are bearer tokens, not real credentials. The inner Safebox intercepts outbound HTTPS/SMTP at the kernel level (iptables DNAT) and routes through the Executor's private link. The Executor's System Component maps the bearer token to the real credential, rewrites the auth envelope (URL token, HMAC signature, bearer header) over the same plaintext payload, and makes the actual API call. For inbound webhooks, the Executor verifies the service's HMAC with the real key, then re-signs the same payload with the org's bearer key before forwarding to the inner Safebox. The PHP app's `verifyData()` works unchanged — same `hash_hmac()`, same algorithm, same payload, different key. The real credential never enters any container, never crosses the private link, and exists in memory only for the duration of one API call.

**Org keys encrypted at rest.** Per-org credentials (including bearer-to-real-key mappings) are AES-256-GCM encrypted with per-org keys derived from the TPM-sealed master via HKDF. The `.enc` files on the ZFS pool are double-encrypted (pool-level AES-256-GCM + per-org AES-256-GCM). Decryption happens only in safebox-keyd's memory, only for the duration of one System Component call. No container ever sees a plaintext credential, a derived key, or the master seed.

**If the PHP Console is compromised:** the attacker is inside one org's gVisor sandbox. They can forge System Component requests as that org (limited to Console-allowed operations). They cannot read credentials (host-only, encrypted), cannot reach other orgs (separate containers, `icc: false`), cannot reach the Protocol container (separate container), cannot reach the host kernel (gVisor), cannot persist (read-only + frozen Nix), and cannot bypass the egress allowlist (no network from the container).

**If a Protocol container is compromised:** the attacker is inside one org's gVisor sandbox running the U runtime. They can execute Protocol steps as that org, but only within that org's Capability constraints and only through the System Component's Protocol API. They cannot read credentials (injected at call time by the host, never sent to the container), cannot call services outside the org's Capability policy, cannot reach other orgs (separate containers, `icc: false`), cannot reach the Console container, cannot reach the host kernel (gVisor), cannot persist (read-only + frozen Nix), and cannot bypass the egress allowlist (the egress proxy is an independent check even if the Protocol container is fully compromised).

For the full architecture, API reference, key hierarchy, and auth-rewriting proxy details, see [EXECUTOR.md](EXECUTOR.md).

## What Would Actually Compromise This

After all 25 defense layers, four attack vectors remain:

### 1. gVisor Sentry Escape (No Known Exploit)

A logic bug in the Sentry that allows a sandboxed process to trick it into issuing a host syscall with attacker-controlled arguments. The Sentry is ~200K lines of Go — memory-safe, but logic bugs are possible. gVisor is used by Google Cloud Run, GKE Sandbox, and Google's internal infrastructure. No sandbox escape has been publicly demonstrated.

**Difficulty:** Requires finding a novel logic bug in a memory-safe Go program, then chaining it with a seccomp bypass and a host kernel exploit. No known working chain.

### 2. Operator Instance or safebox-keyd Bug (No Network Port)

The operator instance handles container lifecycle and model installation. safebox-keyd derives and distributes HMAC keys. Both communicate exclusively over Unix sockets with mode 0600 — no network port, no remote access. An attacker would need local code execution on the host (which requires escaping gVisor first) and then a logic bug in one of these processes.

**Difficulty:** Requires prior sandbox escape + logic bug in a small, auditable Node.js process with no external attack surface.

### 3. 3/5 Hardware Key Physical Theft

The governance keys are ES256 keys on FIDO2 hardware tokens held by different humans. Forging a governance claim requires physically possessing 3 of the 5 tokens and knowing their PINs. This is a physical security problem, not a software security problem.

**Difficulty:** Physical theft of multiple hardware tokens from multiple people in multiple locations.

### 4. CPU Vendor Silicon Bug (Nation-State)

AMD SEV-SNP (cloud) and AMD/Intel fTPM (bare metal) both bottom out at the CPU vendor's silicon. A bug in the chip itself — not firmware, the actual silicon — could allow a hypervisor to read plaintext VM memory (cloud) or allow an attacker to forge TPM attestation quotes (bare metal). Such a bug would be a product vulnerability affecting every deployment globally — cloud and on-prem alike. AMD's entire server CPU business depends on the silicon being correct; the incentive to keep it honest is existential.

**Difficulty:** Finding a hardware bug in AMD's memory encryption engine or TPM implementation. Nation-state capability. Applies equally to cloud and on-prem deployments — the trust assumption is the same.

## What Root Can't Do on a Production Safebox

Even if an attacker achieves root on the host through some unforeseen path:

- **Can't modify system binaries.** dm-verity root filesystem. The kernel verifies every block against a hash tree baked into the image. Write attempts fail at the block device layer.
- **Can't read tenant data at rest.** ZFS encryption key is sealed to the vTPM. Root can read the sealed blob but can't unseal it without the TPM's cooperation through the measured boot chain.
- **Can't forge governance claims.** ES256 keys are on FIDO2 hardware tokens. Not on disk anywhere. Not derivable from anything on the system.
- **Can't install a persistent backdoor.** Next boot re-verifies the image hash. A modified image won't pass Secure Boot + dm-verity.
- **Can't SSH in.** There is no sshd. No console access. No way in except the HTTP ports, which enter gVisor sandboxes.
- **Can't get a root shell.** The root account is locked (`passwd -l`) and its shell is `/usr/sbin/nologin`. Even `su - root` fails.
- **Can't load kernel modules.** `kernel.modules_disabled=1` is set after boot by `safebox-sealed-boot.service`. This is a one-way sysctl — the kernel rejects all module loads until reboot.
- **Can't enumerate processes.** `/proc` is mounted with `hidepid=2`. Each UID sees only its own processes.
- **Can't modify the transparency log undetectably.** The log is replicated across Safenet peers. Any change is detected by `safebox.org` aggregation.
- **Can't survive a reboot.** The dm-verity root means nothing the attacker writes to the filesystem persists. A fresh boot restores the verified image.

Root on a running Safebox gives the attacker exactly one thing: access to in-memory secrets (the unsealed ZFS key, the ephemeral instance private key) for the duration of that boot. It doesn't persist, can't spread to other Safeboxes, and can't modify the system.

## Production Checklist

- [x] gVisor (runsc) as default and only Docker runtime
- [x] No runc installed on the system
- [x] `--privileged` rejected by runsc
- [x] systemd unit with 23 security restrictions on operator instance
- [x] M-of-N OCP governance on all privileged operations
- [x] HMAC authentication on all inter-process communication
- [x] Per-tenant uid separation with sticky-bit socket directory
- [x] dm-verity root filesystem with Secure Boot
- [x] vTPM-sealed ZFS encryption
- [x] AMD SEV-SNP hardware memory encryption
- [x] Ephemeral instance identity with hardware-bound attestation
- [x] Append-only transparency log replicated across Safenet
- [x] Governance genesis keys baked into measured image
- [x] Exponential backoff on governance key rotation churn
- [x] Post-quantum TLS (X25519MLKEM768) for data in transit
- [x] AES-256-GCM at rest (quantum-resistant)
- [x] Kernel module blacklist (40+ unused modules blocked)
- [x] Expanded sysctl hardening (io_uring, perf_event, userfaultfd, source routing, SYN cookies)
- [x] Image sealing workflow (audit image → sealed flag → production image)
- [x] SSH prevented at boot on sealed images (`safebox-sealed-ssh.service` runs Before=ssh.service; overlay whiteouts)
- [x] kernel.modules_disabled=1 on sealed images (`safebox-sealed-boot.service`, post-boot, one-way)
- [x] hidepid=2 on /proc on sealed images (`safebox-sealed-boot.service`, process isolation)
- [x] Per-app container isolation (separate UID ranges, network namespaces, ZFS datasets)
- [x] Inter-container communication disabled by default (icc: false)
- [x] Shared services with per-app credentials (MariaDB, Redis, Typesense)
- [x] Media processing in isolated sandbox (ffmpeg, ImageMagick separate from app data)
- [x] LLM inference proxy with per-app quota
- [x] Hybrid PQ attestation signatures (ML-DSA-65 + Ed25519 dual-sign in Software Signer) — requires OpenSSL 3.5+ image build
- [ ] Hybrid PQ governance signatures — HARDWARE-GATED: current FIDO2 tokens (YubiKey 5) do not support ML-DSA; FIDO2 PQ spec is in draft; no production devices exist. Will upgrade when PQ-capable FIDO2 hardware ships. This is a hardware constraint, not deferred work.
- [ ] Open Verification pipeline — attested AI model co-located with container code in TEE, rate-limited property queries, shareable verification links, AI-produced property reports for M-of-N governance
- [ ] safebox.org aggregation live

## Conclusion

The system is nigh-unhackable across 26 independent defense layers. The remaining attack vectors are: finding a logic bug in Google's gVisor sandbox (no known exploit, memory-safe Go, battle-tested across billions of containers), physically stealing 3 of 5 hardware governance tokens, finding a bug in AMD's memory encryption silicon, or exploiting a logic bug in the operator instance or safebox-keyd (no network port, Unix socket mode 0600, reachable only after escaping gVisor). These are not software security problems in the traditional sense — they require novel capability against hardened, memory-safe infrastructure, physical access to distributed hardware tokens, or nation-state hardware exploitation.

Post-quantum protection is complete for data in transit (hybrid TLS) and data at rest (AES-256-GCM). Attestation and governance signatures use classical ES256 today; the path to hybrid PQ signatures (ML-DSA-65 + ES256) is a straightforward extension of the existing OCP claim format and requires no protocol changes — only an image build against OpenSSL 3.5+ (which is already done for PQ-TLS) and client-side ML-DSA verification support. External clients, including Safecloud clients, can verify PQC attestation through the existing challenge-response endpoint once dual signatures are enabled.

See [VM.md](VM.md) for the full gVisor architecture and attack chain analysis.
