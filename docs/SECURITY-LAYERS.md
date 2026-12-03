# Security Layers

How a Safebox maintains inductive security from hardware to user-submitted code. Each layer's integrity depends only on the layers below it. Each layer restricts the layers above it. No layer trusts the ones above it.

The formal model (base case + inductive step) is in INDUCTIVE-TRUST.md. The package enforcement implementation is in INDUCTIVE-SECURITY.md. This document describes the full layer stack and the invariants that hold between layers.

## Verify, don't trust

Safebox does not ask for trust. Every claim is independently verifiable: the image hash is attested by hardware (AMD SEV-SNP / Intel TDX), the root filesystem is Merkle-verified (dm-verity), the packages are M-of-N auditor-signed, the binaries have provenance manifests, and the enforcement policy is on the read-only root where app code cannot change it. An auditor with the attestation quote and the AMD/Intel signing certificates can verify the entire chain without trusting anyone — not the cloud provider, not the operator, not the developer.

This is the opposite of the prevailing industry model. For comparison, Docker's November 2026 rebrand — ["Meet the New Docker: Built to Run on Trust"](https://www.docker.com/blog/meet-the-new-docker-built-to-run-on-trust/) — asks users to trust Docker's track record and brand reputation. No attestation chain, no M-of-N verification, no way for an auditor to independently confirm isolation properties. The article's central claim, "nobody isolates agents where they run better than we do," is offered without evidence. Docker containers share the host kernel via runc; a kernel vulnerability gives the attacker every container on the host (CVE-2019-5736, CVE-2024-21626). Safebox uses gVisor, which interposes a userspace kernel — the container never touches the host kernel at all.

The practical difference: Docker secures the perimeter and asks you to trust what's inside. Safebox sandboxes inside the container too, then puts the container in gVisor, then gives the whole Safebox zero egress. Three layers before you reach the host, and every layer is verifiable.

## The layers

A Safebox has seven layers. Numbered from the bottom (closest to hardware) to the top (closest to user input).

| # | Layer | Write access | Verified by |
|---|---|---|---|
| 0 | Hardware (AMD SEV-SNP, NitroTPM) | Factory-burned | AMD certificate chain (VCEK → ASK → ARK) |
| 1 | Boot chain (UEFI, Secure Boot, GRUB, kernel, initrd) | Build pipeline only | PCR measurements in TPM attestation quote |
| 2 | Root filesystem (Ubuntu 24.04, dm-verity) | Nobody at runtime | Merkle tree root hash on kernel cmdline, measured into PCRs |
| 3 | Container image (gVisor, Docker, wrappers, CLI) | Build pipeline only | dm-verity (part of root filesystem) |
| 4 | Installed packages (node_modules, vendor, pip venvs) | Wrapper UID only | Lock file hash in Package Hash Registry, M-of-N auditor signatures |
| 5 | Application code (Qbix plugins, PHP/JS source) | Deploy pipeline only | App manifest hash in Package Hash Registry, M-of-N signatures |
| 6 | User-submitted code (SafeScript, workflows, computed fields) | App users | SafeScript compiler (structurally cannot express I/O) |

## The narrowing principle

Traditional security stacks layers of the same kind — firewall, then another firewall, then a WAF. Each layer parses input and decides whether it's safe. Parsing is where bugs live. An AI agent can search each parser for edge cases and chain the exploits: each escape widens the attacker's action space, and the next exploit is easier because the agent already has the methodology.

Safebox inverts this. Every bridge between security domains is an allowlist — a set membership check, not a parser. The bridge doesn't analyze the input to decide if it's safe. It looks it up. Either the input is in the signed set or it isn't.

| Bridge | Allowlist |
|---|---|
| Binary execution | exec-policy.json: 14 binaries, enumerated |
| PHP functions | disable_functions: everything dangerous removed, only safe functions remain |
| Syscalls | seccomp profile: 186 allowed, enumerated |
| Network destinations | iptables: Executor:9443 and localhost; everything else DROP |
| Filesystem paths | open_basedir (PHP), require hook (Node.js): enumerated prefixes |
| Egress domains | Allowlist governed by M-of-N + Software Signer |
| SNI routing | Route table: hostname → container socket, enumerated |
| Package installs | Lock file hashes signed by M-of-N auditors |
| App deploys | Folder hash signed by M-of-N auditors |
| Code execution | SafeScript grammar: tokens that don't exist can't be written |

An AI agent searching for bugs in an allowlist check has almost nothing to work with. The check is set membership — a hash table lookup or a string comparison against a fixed list. There are no branches to confuse, no buffers to overflow, no state to corrupt. The agent would need a bug in the set membership implementation itself.

The allowlists are governed by M-of-N OCP claims — signed templates with sanitized parameters. The claim fixes the structure of an operation ("this org can call this API under these conditions"). The runtime fills in the parameters (which prompt, which recipient). The parameters are typed and bounded. The structure is what the auditors signed. The attacker can choose parameter values within the constraints, but can't change what operations exist or how they're shaped. This is the same pattern as SQL prepared statements: the structure is fixed, the parameters can't escape into the structure.

Each layer narrows the attacker's action space regardless of what they've already escaped:

```
User code (SafeScript)     → can't express I/O (grammar constraint)
  ↓ if compiler bug
App code (PHP/Node)        → can't spawn processes (allowlist: zero binaries for PHP, 14 for Node)
  ↓ if engine bug
OS syscalls                → can't reach host kernel (allowlist: gVisor emulates 200 syscalls)
  ↓ if gVisor bug
Host user                  → unprivileged, restricted namespace (allowlist: minimal host surface)
  ↓ if privilege escalation
Host root                  → can't modify boot chain (hardware: dm-verity, TPM PCRs)
                           → can't read other VMs (hardware: SEV-SNP memory encryption)
                           → can't exfiltrate (allowlist: zero egress, no outbound route)
```

Each step uses a different enforcement mechanism (grammar, runtime, userspace kernel, hardware, network absence), so an AI agent can't apply the same exploit technique twice. The chain narrows — the attacker's action space gets smaller at every step, the opposite of an exploit chain where each escape widens it.

## The downward-write rule

No layer can write to any layer below it. The enforcement mechanisms:

**Layer 6 cannot write to layer 5.** SafeScript compiles to a subset of JS that has no `require`, no `import`, no filesystem access, no `eval` of arbitrary strings. The Node.js require hook (`--require node-require-hook.js`) blocks `require()` from `/data/` and `/tmp/`. PHP's `open_basedir` restricts `include`/`require` to `/app/` and `/var/safecloud/packages/vendor/`. Even if user-submitted code generates a PHP file and writes it to `/data/`, the `noexec` mount flag prevents execution and `open_basedir` prevents inclusion.

**Layer 5 cannot write to layer 4.** Application code runs as UID `app` (1000). The packages directory `/var/safecloud/packages/` is writable only by UID `safecloud` (900), enforced by the AppArmor profile `safecloud-packages`. The app process can read from `node_modules` and `vendor` but cannot modify installed packages. A compromised app that tries to overwrite a dependency gets EACCES.

**Layer 4 cannot write to layer 3.** The wrappers run as UID `safecloud` (900), which can write to `/var/safecloud/packages/` but cannot write to the root filesystem (read-only, dm-verity protected). The wrapper process cannot modify itself, cannot replace the safecloud CLI, cannot change the iptables rules or the AppArmor profiles. All of those are on the read-only root.

**Layer 3 cannot write to layer 2.** The container image is part of the dm-verity-protected root filesystem. Any byte modified in layer 2 produces an I/O error on read (Merkle tree verification fails). The container runtime (Docker + gVisor) runs user-space processes that have no mechanism to modify the verified root.

**Layer 2 cannot write to layer 1.** The boot chain is measured into PCRs before the root filesystem is mounted. The kernel is loaded by GRUB from a Secure Boot-signed image. After boot, PCR 15 is extended by the initramfs (after key unsealing), which prevents any later process from re-sealing keys to a modified measurement. Even root on a running system cannot persist changes to the boot chain — the root filesystem is read-only and verified.

**Layer 1 cannot write to layer 0.** The hardware root of trust (AMD Secure Processor, VCEK key) is burned into the chip at the factory. Software cannot modify it. The attestation report is signed by a key that exists only inside the AMD SP's firmware, inaccessible to any software running on the CPU.

## UID separation inside containers

Two UIDs enforce the boundary between layers 4–5 and layer 6:

**`safecloud` (UID 900)** — runs the package manager wrappers. Can write to `/var/safecloud/packages/`. Can reach upstream package registries (npm, composer, pip) over the network. The wrappers verify the lock file hash against the Package Hash Registry before invoking the real `npm`/`composer`/`pip`/`git` binary.

**`app` (UID 1000)** — runs the application. Can read from `/app/` and `/var/safecloud/packages/` but cannot write to either. Can write to `/data/` (noexec) and `/tmp/` (noexec). Cannot reach upstream package registries over the network (iptables DROP rule for UID 1000 on those destinations). Can reach the Executor Safebox and localhost only.

The network isolation is UID-based: iptables rules match on `--uid-owner`. Even if the app process somehow invokes a real npm binary (e.g., through a path not covered by the wrapper), the network layer blocks the connection to npmjs.org for UID 1000. The wrapper's UID-based network access and the PATH-based binary hiding are two independent gates.

## Filesystem layout

| Path | Mode | Owner | Purpose |
|---|---|---|---|
| `/` | read-only (dm-verity) | root | Layers 1–3: OS, runtimes, CLI, wrappers |
| `/app/` | read-only | root | Layer 5: application code |
| `/var/safecloud/packages/` | read-write, AppArmor-restricted | safecloud:safecloud | Layer 4: installed packages |
| `/data/` | read-write, noexec | app:app | User data — written by the app, cannot be executed |
| `/tmp/` | read-write, noexec | (sticky) | Temporary files — cannot be executed |
| `/usr/local/lib/safecloud/real/` | read-only | root | Real npm/composer/pip/git binaries (not in PATH) |
| `/usr/local/bin/npm` etc. | read-only | root | Wrapper scripts (in PATH) |

The `noexec` mount flag on `/data/` and `/tmp/` is kernel-enforced. Even root cannot execute a binary from a noexec mount without remounting (which requires CAP_SYS_ADMIN, which the container does not have — gVisor drops it).

## What auditors sign

Auditors sign lock file hashes, not individual packages. A `package-lock.json` pins every direct and transitive dependency with exact versions and integrity hashes (SHA-512 for npm, SHA-256 for composer). One M-of-N signature on `sha256(package-lock.json)` covers the entire dependency tree.

The lock file's integrity hashes provide a second verification layer: even if an upstream registry is compromised and serves a different tarball for the same version, the package manager itself rejects it because the integrity hash in the lock file won't match. The wrapper verifies the lock file is auditor-approved. The lock file verifies each package is byte-identical to what the auditors reviewed.

## Chilling-effect property

The M-of-N auditor signing uses the same chilling-effect model as the Intercloud protocol. Auditors respond to anonymous verification requests — they cannot tell whether a request is a routine check or a targeted audit. An auditor who signs a lock file without reviewing its contents risks their key being permanently associated with a compromised package in the append-only registry Merkle tree. Since they cannot predict when or by whom their signature will be checked, the rational strategy is to always review.

This is execution level 3 (Black Boxes) from the Intercloud paper applied to software supply chains: M-of-N auditor signatures required before execution, with chilling-effect consensus ensuring auditor diligence.

## TEE attestation of enforcement

The TEE attestation document includes fields that prove enforcement is active:

- `imageHash` — SHA-256 of the container base image (layers 1–3, verified in the registry)
- `registryRoot` — current Merkle root CID of the Package Hash Registry (proves the registry state at attestation time)
- `packageManifest` — SHA-256 of the installed packages manifest (layer 4)
- `enforcementPolicy` — `strict` (production) or `dev` (development)

A client verifying a Safebox checks all four fields. A Safebox with `enforcementPolicy: dev` cannot produce an attestation that a production client accepts. A Safebox whose `packageManifest` doesn't match any M-of-N signed lock file in the registry is running unverified code — the attestation exposes this.

## Development mode

In development mode (`SAFEBOX_MODE=dev`):

- `/app/` is read-write (live editing)
- UID `app` can reach upstream registries (network restriction relaxed)
- `--allow-unverified` flag works on the safecloud CLI
- TEE attestation reports `enforcementPolicy: dev`

Dev mode is set at container build time. A production container cannot enter dev mode at runtime — the enforcement mode marker is on the read-only root filesystem. The build-time decision is binary and cannot be overridden by application code, environment variables, or config files.

## In-container sandboxing — defense after RCE

The layers above describe what prevents compromise. This section describes what happens after compromise — if an attacker gets remote code execution inside a container, what can they actually do?

The answer is: almost nothing. Both PHP and Node.js are sandboxed inside the container at the application level, before gVisor and the OS-level controls even come into play.

### PHP sandbox (Qbix webserver)

PHP cannot spawn processes at all. The `disable_functions` directive blocks every process-spawning function in the language:

```
exec, passthru, shell_exec, system, proc_open, popen, curl_multi_exec
```

This is set via `--php-ini` on the Qbix webserver command line and enforced at the PHP engine level. `ini_set()` cannot override it. There is no PHP function that an attacker can call to spawn a shell, run ffmpeg, invoke curl, or launch any other binary. PHP RCE gives you PHP execution and nothing else.

Additional PHP restrictions:
- `open_basedir` restricts filesystem access to `/app/`, web root, and designated writable directories. PHP cannot read `/etc/passwd`, other apps' configs, or the system service's credentials.
- `allow_url_fopen=Off` and `allow_url_include=Off` prevent remote file inclusion entirely.
- File-write interception at preload time blocks creation of `.php`, `.phar`, `.phtml`, and `.inc` files. Even if an attacker can write to a writable directory, they cannot create executable PHP files.
- The `/data/` and `/tmp/` mounts have the `noexec` flag. Even if a PHP script writes a binary to `/data/uploads/evil`, the kernel refuses to execute it.

### Node.js sandbox (exec hook + require hook)

Node.js has no built-in equivalent of `disable_functions`. The `child_process` module gives full access to `exec()`, `spawn()`, `fork()`, and their sync variants. Without additional enforcement, Node.js RCE means arbitrary command execution.

The exec hook (`node-exec-hook.js`) closes this gap. Loaded via `--require` before any application code runs, it patches every `child_process` method:

**Shell execution blocked entirely.** `exec()` and `execSync()` with string commands are denied — these pass commands through `/bin/sh`, which gives arbitrary shell execution. `spawn({shell: true})` is also denied. Application code must use `execFile()` with an explicit binary path and argument array.

**Binary whitelist.** Only binaries listed in `/etc/safebox/exec-policy.json` can be spawned. The policy file lives on the read-only root filesystem — application code cannot modify it. The default policy allows 14 binaries: ffmpeg, ffprobe, ImageMagick (convert, identify, magick), Chromium (headless), wkhtmltopdf, Ghostscript, pdftk, zip, unzip, tar, gzip, gunzip, and node itself (for child workers).

**Per-binary argument validation.** Each whitelisted binary has rules:
- `allowedPaths` — file arguments must be under these directories (default: `/data/uploads/`, `/data/cache/`, `/tmp/safebox/`). An attempt to read `/etc/passwd` via ffmpeg is blocked.
- `blockedPatterns` — regex patterns that match dangerous arguments. Network URLs (`http://`, `ftp://`, `rtmp://`) are blocked globally, preventing SSRF through ffmpeg or ImageMagick. Sensitive paths (`/dev/`, `/proc/`, `/sys/`, `/etc/`, `/run/`) are blocked per-binary.
- `blockedFlags` — dangerous flag+value pairs. ffmpeg's `-f lavfi` (arbitrary filter graph), ImageMagick's `msl:` protocol (XML-based scripting), Ghostscript's `-dNOSAFER` (file access), tar's `--checkpoint-action=exec` (arbitrary command execution), and Chromium's `--remote-debugging` (network-accessible debug port) are all blocked.

**Escape hatches sealed.** The hook blocks three ways an attacker could bypass the patches:
- `process.binding('spawn_sync')` — direct access to the C++ binding that `child_process` uses internally. Blocked for `spawn_sync` and other dangerous bindings; harmless bindings (constants, util, buffer) are allowed.
- `process.dlopen()` — loading a native addon (.node file) that could call `execve()` directly. Blocked entirely.
- `process._linkedBinding()` — another internal binding access path. Blocked entirely.

**Module frozen.** `Object.freeze(child_process)` prevents reassigning the patched methods. In strict mode, `cp.exec = originalExec` throws a TypeError. The `process.binding`, `process._linkedBinding`, and `process.dlopen` properties are made non-writable and non-configurable.

**fork() restricted.** `child_process.fork()` only allows module paths under `/app/` and `/var/safecloud/packages/`. The forked child inherits both hooks via `execArgv` injection — there is no way to fork a Node.js process without enforcement.

**node binary replaced.** `/usr/local/bin/node` is a wrapper (`node-safe`) that injects both hooks via `--require`. The real binary is at `/usr/local/lib/safecloud/real/node`. Every Node.js process in the container runs with enforcement active. The only way to run Node without hooks is to call the real binary by its hidden path, which requires knowing the path and having execute permission — and the read-only root prevents creating a symlink or wrapper that bypasses it.

### TTY and PTY blocking

An interactive shell requires a TTY or PTY device. gVisor's Sentry intercepts every `openat()` syscall before it reaches the host kernel. Attempts to open `/dev/tty`, `/dev/pts/*`, or any PTY device are denied at the Sentry level. The attempt is logged as monitoring trigger #20 (TTY/PTY open attempt) and forwarded to the Executor as a structured report. Even if an attacker bypasses `disable_functions` or the exec hook through an unknown vector, they cannot attach a terminal to the spawned process — the PTY allocation fails at the kernel emulation layer.

### Whitelist maintenance and governance

Both the PHP `disable_functions` list and the Node.js `exec-policy.json` live on the **read-only dm-verity root filesystem**. The application cannot modify them at runtime. They are part of the Nix-built container image, and the image's root hash is measured into TPM PCR values at boot.

Updating the whitelist — adding a new binary, changing a binary's allowed flags, or modifying `disable_functions` — requires building a new container image. The new image goes through M-of-N governance as an `image_blessing` proposal:

1. The new image is built from the Nix flake with the updated policy.
2. A governance proposal is submitted with the new dm-verity root hash.
3. The Software Signer validates structural invariants (dm-verity present, root hash format valid) and co-signs.
4. Human signers review the change (what binary was added, what flags were allowed) and co-sign.
5. When M signatures are collected, the new image is blessed and can be deployed.

This means adding ffmpeg to the whitelist or allowing a new flag is a governance event, not a runtime configuration change. An attacker who compromises the application cannot add binaries to the whitelist, cannot remove blocked flags, and cannot modify `disable_functions`. The whitelist is as immutable as the dm-verity root hash — changing it requires the same M-of-N governance that changing the operating system image requires.

For the **call-site index map** (see SAFEBOXES-PLAN.md), the same principle applies: the call-site map is derived from the deployed code and updated only through M-of-N governed `patch_deploy` proposals. The query proxy on the Executor accepts a new call-site map only when the deployment that generated it has valid M-of-N signatures.

### OS-level controls (both PHP and Node.js)

These apply to every process in the container regardless of language:

- **gVisor** — userspace kernel. Syscalls are intercepted and emulated in user space. The container never touches the host kernel. A vulnerability in gVisor gives you gVisor's sandbox, not the host.
- **seccomp profile** (`safebox-runner.json`) — syscall allowlist. 186 syscalls permitted out of ~400+. `ptrace` blocked (prevents process inspection/injection). `vfork` blocked.
- **AppArmor profile** (`safecloud-packages`) — `/var/safecloud/packages/` write-restricted to UID safecloud (900). Application code (UID app, 1000) can read but not write. Execution from the packages directory is denied (`deny mx`).
- **UID isolation** — `safecloud` (900) for wrappers and deploys, `app` (1000) for the application. Separate UIDs, separate network rules, separate filesystem permissions.
- **Network isolation** — UID `app` cannot reach upstream registries (iptables `--uid-owner` rules). The Org Safebox has zero egress except to the Executor on port 9443, HMAC-authenticated.
- **Container flags** — `userns-remap` (separate UID namespace), `icc: false` (no inter-container communication), `cap-drop ALL` (zero Linux capabilities), `--read-only` (immutable root), `no-new-privileges` (cannot gain capabilities after start).
- **Filesystem** — read-only root (dm-verity), `noexec` on `/data/` and `/tmp/`, app code read-only. The only writable+executable location is `/var/safecloud/packages/`, which is AppArmor-restricted to UID safecloud.

### The full stack on RCE

If an attacker achieves RCE inside a Safebox container:

| What they try | PHP result | Node.js result |
|---|---|---|
| Spawn a shell (`/bin/bash`) | `disable_functions` blocks all process-spawning | exec hook: `/bin/bash` not in whitelist → EPERM |
| Run curl for SSRF | Can't spawn processes | exec hook: `curl` not in whitelist → EPERM |
| Use ffmpeg for SSRF (`-i http://...`) | Can't spawn processes | exec hook: network URL in argument → blocked |
| Read `/etc/passwd` via ffmpeg | Can't spawn processes | exec hook: `/etc/` in blockedPatterns → blocked |
| Write a PHP backdoor | File-write interception blocks `.php` creation | N/A (Node process, no PHP) |
| Load a native addon to bypass hooks | N/A | `process.dlopen()` blocked |
| Access raw spawn_sync binding | N/A | `process.binding('spawn_sync')` blocked |
| Modify node_modules | AppArmor: UID app cannot write to packages dir | Same |
| Phone home to C2 server | Zero egress, UID app can't reach internet | Same |
| Read another org's data | Separate gVisor container, `icc: false`, separate UID namespace | Same |
| Persist a backdoor | Read-only root, dm-verity. Reboot clears gVisor overlay | Same |
| Open a TTY/PTY | gVisor Sentry denies openat() on /dev/tty, /dev/pts/* | Same |
| Modify exec-policy.json | Read-only dm-verity root — cannot write | Same |
| Escape to host kernel | gVisor userspace kernel — no host kernel access | Same |

## What each layer can do if compromised

| Compromised layer | What the attacker gets | What they can't do |
|---|---|---|
| 6 (user code) | Execute SafeScript (pure computation only) | No I/O, no filesystem, no network, no require/import of arbitrary code |
| 5 (app code) | Read app's own data, talk to Executor | Can't modify packages (layer 4), can't reach internet (UID iptables), can't execute from /data/ (noexec) |
| 4 (packages) | Read/write app data via compromised dependency | Can't modify base image (dm-verity), can't modify wrappers (read-only root), can't reach internet from app UID |
| 3 (container image) | Full control inside gVisor sandbox | Can't escape gVisor (userspace kernel), can't reach other containers (network namespace), can't reach host kernel |
| 2 (root filesystem) | Requires defeating dm-verity | dm-verity rejects modified blocks; PCRs change and keys can't unseal |
| 1 (boot chain) | Requires defeating Secure Boot + TPM | PCR measurements change; attestation fails; sealed keys inaccessible |
| 0 (hardware) | Requires physical access to AMD SP | Outside threat model for cloud deployments |

Each row assumes only that layer is compromised, not the ones below it. The downward-write rule means a compromise at layer N gives the attacker the capabilities of layer N but not layer N-1.

## Why gVisor is the wall (not nested VMs)

A common hardening suggestion is to run gVisor containers inside a nested VM — an inner VM on the host, so a gVisor escape lands in the inner VM's kernel instead of the host kernel. We evaluated this and rejected it.

The argument for nesting is that chaining two exploits (gVisor escape + VM escape) is harder than one. That argument assumed human attackers, where each exploit required separate research, separate tooling, and separate expertise. With AI agents that can search codebases for vulnerabilities, generate exploits, and chain them automatically, the cost of the second exploit is marginal — the agent already has the methodology from the first. Two walls made of the same material (Linux kernels) don't multiply the difficulty; they add to it, and the marginal cost is low.

A nested VM runs the same kind of code (C, Linux kernel, syscall interface) with the same kind of attack surface (device emulation, memory management, scheduler). An attacker — or an agent — that can exploit one Linux kernel can apply the same techniques to the next one. The inner VM doesn't introduce an independent failure mode. It introduces the same failure mode twice.

What actually stops AI-powered attackers:

**Attack surface reduction.** An agent's search time is proportional to codebase size. The SNI proxy is 400 lines of C. NGINX was 200,000+. No NGINX, no Java, no Ruby, no Windows means no bugs to find in those codebases. The smallest codebase wins.

**Hardware enforcement.** SEV-SNP memory encryption keys are burned into the AMD secure processor. No code analysis gives an agent the AES key. TPM-sealed signing keys require PCR measurements that change if the boot chain changes. These are walls without source code to search.

**Structural impossibility.** SafeScript's grammar cannot express I/O. The constraint is in the compiler, not a runtime check. The agent would need to find a bug in the SafeScript compiler that makes it emit operations the grammar doesn't have tokens for — a much smaller search space than finding a runtime bypass.

**Zero egress.** One iptables rule with no code path to analyze. Even after a gVisor escape + kernel exploit + root on the host, there is no outbound network path. The agent can't exfiltrate data through a channel that doesn't exist.

**Formal verification (future).** An agent can find bugs in unverified code. It can't find bugs in code that's been mathematically proven correct. Formally verifying gVisor's syscall dispatch and memory management hot paths would create a wall that agents cannot breach by searching. This is the highest-ROI long-term investment.

### gVisor hardening checklist

Instead of nesting VMs, we harden what gVisor lands on:

1. **`--platform=systrap`** — seccomp-based syscall interception. The Sentry process itself is restricted to ~60 host syscalls. A Sentry escape still hits a seccomp filter.
2. **Rootless runsc** — the runsc process runs as an unprivileged host user. A Sentry escape gives an unprivileged UID, not root.
3. **Restricted Gofer mounts** — the Gofer process (filesystem proxy) sees only this org's ZFS dataset. Not the host root, not other orgs' data, not the system service's state.
4. **Network namespace** — the gVisor sandbox has its own network namespace. A Sentry escape lands in a namespace with no route to other containers or the internet.
5. **Host services behind Unix sockets + HMAC** — safebox-keyd and the system service are reachable only via Unix sockets with per-org HMAC keys. Kernel-level access to the host doesn't give you the HMAC key — that's application-layer authentication the attacker would need to derive separately.
6. **Minimal host surface** — the host runs NixOS with the absolute minimum set of services. No SSH (removed at seal time), no package manager, no compiler, no interpreter. The host's attack surface after a gVisor escape is a read-only NixOS root with dm-verity and a handful of systemd services.

### Per-org cloud instances (when hardware isolation is required)

When an org's threat model requires hardware-level isolation from other orgs (not just gVisor-level), the answer is a separate cloud instance per org, not a nested VM. Each instance gets its own SEV-SNP encryption key enforced by the hypervisor. No shared kernel at any level. Same Safebox image, same enforcement stack — just one org per machine. This is an operator provisioning decision, not an architectural change.

## Relationship to other docs

- **INDUCTIVE-TRUST.md** — the formal statement of the inductive property (base case = AMI, inductive step = M-of-N signed artifact installs). Covers the AMI-level induction. This document extends the argument into containers.
- **INDUCTIVE-SECURITY.md** — the package enforcement implementation plan (wrappers, UID isolation, filesystem layout, network enforcement, binary execution whitelist). The implementation details behind layers 4–6 in this document.
- **ATTESTATION.md** — the hardware attestation chain (SEV-SNP → boot measurement → dm-verity → artifact manifests). Covers layers 0–2.
- **PLAN-SAFE-SERVER.md** — Qbix webserver enforcement spec (four execution tiers, folder hash sidecar, file-write interception, deploy flow with ZFS rollback).
- **PACKAGE-REGISTRY.md** — the registry spec and JSON schema. The data model behind the M-of-N signing referenced here.
- **ARCHITECTURE.md** — two-box topology (Executor + Org Safebox), request flow, container isolation flags, network isolation rules.
- **INFERENCE-ISOLATION.md** — cross-request side channels in shared model runners (step sizing, KV cache message board, monitor bypass). Deployment configuration for closing inference-layer channels that can bridge container isolation.
- **stack.html** — the public-facing technology stack page (every technology and what it contributes). Covers the same layers for a general audience.
