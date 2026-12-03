# Safebox Inductive Security — Package Installation Enforcement

For the Safebox Infrastructure team. Covers how every executable on a Safebox is registry-verified with no bypass path.

## The principle

A Safebox's security is inductive. The base image is verified (base case). Every addition goes through the Package Hash Registry's M-of-N auditor signatures (inductive step). The enforcement mechanisms make the inductive step mandatory. The TEE attests that enforcement is active.

## Enforcement mechanism: command wrappers

The real `npm`, `composer`, `pip`, and `git` binaries are not directly accessible. They are moved out of PATH to `/usr/local/lib/safecloud/real/`. In their place, wrapper scripts check the lock file hash against the Package Hash Registry's M-of-N signatures before invoking the real binary.

The wrapper doesn't constrain which registry npm/composer/pip fetches from. It doesn't need to. The lock file pins every dependency with exact versions and integrity hashes. The auditors sign the lock file hash. As long as the lock file is verified and the package manager installs from that exact lock file, the result is deterministic regardless of which upstream registry serves the tarballs.

An optional registry proxy (`registry.safecloud.network`) can sit in front of upstream registries for organizations that want additional logging, caching, or network-level blocking. But the security argument does not depend on it. The wrapper is the enforcement point.

```bash
#!/bin/bash
# /usr/local/bin/npm — wrapper
# Real binary at /usr/local/lib/safecloud/real/npm

set -euo pipefail

# Verify lock file before any install/ci command
case "${1:-}" in
  install|ci|i|add)
    if [ -f package-lock.json ]; then
      HASH=$(sha256sum package-lock.json | cut -d' ' -f1)
      if ! /usr/local/bin/safecloud registry verify-hash "$HASH" --quiet; then
        echo "ERROR: package-lock.json hash ($HASH) is not verified in the registry."
        echo "Run 'safecloud registry status' or contact your auditors."
        exit 1
      fi
    else
      echo "ERROR: package-lock.json not found. Create one with 'npm install' in dev mode first."
      exit 1
    fi
    # Pass through to real npm with --ignore-scripts for safety
    exec /usr/local/lib/safecloud/real/npm "$@" --ignore-scripts
    ;;
  *)
    # Non-install commands (list, outdated, etc.) pass through
    exec /usr/local/lib/safecloud/real/npm "$@"
    ;;
esac
```

Similar wrappers for `composer`, `pip`, and `git`. The wrappers gate on the lock file hash (npm, composer) or requirements hash (pip) or commit hash (git).

## What the wrapper checks

The wrapper checks at the lock file level. The lock file (package-lock.json for npm, composer.lock for composer, requirements.txt with hashes for pip) pins every direct and transitive dependency with exact versions and integrity hashes. The wrapper computes SHA-256 of the lock file and checks the Package Hash Registry for M-of-N signatures on that hash. If verified, the real package manager runs. If not, the install is refused.

The integrity hashes inside the lock file (SHA-512 for npm, SHA-256 for composer) provide a second check: even if the upstream registry is compromised and serves a tampered tarball, the package manager itself rejects it because the integrity hash won't match what's in the lock file. The wrapper verifies the lock file is auditor-approved; the lock file verifies each package is byte-identical to what the auditors reviewed.

### Optional: registry proxy

For organizations that want additional protection, a registry proxy at `registry.safecloud.network` can sit between the Safebox and upstream registries. The proxy checks each package hash against the registry before proxying, providing network-level enforcement and audit logging. This is defense in depth — useful but not required for the inductive security argument.

## What auditors sign

Auditors sign the lock file hash, not individual packages. A `package-lock.json` pins every direct and transitive dependency with exact versions and integrity hashes. One M-of-N signature on the lock file hash covers the entire dependency tree.

The signing flow:

```
1. Developer creates/updates package-lock.json
2. Developer publishes it to the registry:
   safecloud registry publish \
     --name myapp-deps \
     --version 2024.11.22 \
     --target npm-lockfile \
     --hash $(sha256sum package-lock.json | cut -d' ' -f1) \
     --source-type npm

3. Auditors review the lock file diff and sign:
   safecloud registry sign \
     --name myapp-deps \
     --version 2024.11.22 \
     --hash $(sha256sum package-lock.json | cut -d' ' -f1)

4. After M signatures, the lock file is verified.
   npm ci on a Safebox will succeed.
```

For composer, the same flow applies with `composer.lock`. For pip, with `requirements.txt` (which should include `--hash` entries). For git, the commit hash is the artifact hash.

## Filesystem enforcement

The Safebox container runs with these mount options:

| Path | Mode | Purpose |
|---|---|---|
| `/` | read-only | Base image: OS, runtimes, safecloud CLI, wrappers |
| `/app/` | read-only | Application code (deployed, verified) |
| `/var/safecloud/packages/` | read-write | Managed by wrappers only (AppArmor-restricted) |
| `/data/` | read-write, noexec | User data — files here cannot be executed |
| `/tmp/` | read-write, noexec | Temporary files — cannot be executed |

The `noexec` flag on `/data/` and `/tmp/` means even if someone writes a script there, the kernel refuses to execute it. The `/var/safecloud/packages/` directory is writable but restricted by an AppArmor profile to the safecloud wrapper processes only — the application process cannot write to it directly.

## Network enforcement

Outbound network from a production Safebox is allowlist-only. The iptables rules are baked into the container image (read-only filesystem), so the application cannot modify them.

```
ALLOW outbound to: *.safecloud.network (Jets, Drops, Safenet)
ALLOW outbound to: registry.npmjs.org, packagist.org, pypi.org, github.com
  (only reachable by wrapper processes, not by the application directly —
   enforced by running the app process under a separate UID with its own
   iptables chain that blocks these destinations)
DROP all other outbound
```

The key distinction: the wrapper process (running as `safecloud` user) can reach upstream registries. The application process (running as `app` user) cannot. Even if the application somehow invokes a real npm binary, the network layer blocks the connection. The wrapper's UID-based network access is the second gate alongside the PATH-based binary hiding.

In development mode, the network policy is relaxed and both UIDs can reach any host. The TEE attestation reports `enforcementPolicy: "dev"` so clients see the Safebox is not in production mode.

## Runtime enforcement

After packages are installed, executable code can only be loaded from verified paths:

**Node.js** — a `--require` preload module hooks `require()` and `import()`. Only `/app/`, `/var/safecloud/packages/node_modules/`, and built-in modules are allowed. Any attempt to require from `/data/`, `/tmp/`, or an HTTP URL is blocked.

**PHP** — `open_basedir` restricts includes to `/app/` and `/var/safecloud/packages/vendor/`. `disable_functions` removes `exec`, `system`, `passthru`, `shell_exec`, `proc_open`.

**General** — `eval()` and dynamic code execution run through the SafeScript sandbox (the safe JS subset already built in Safecloud).

## TEE attestation

The attestation document (from the TEE hardware) includes:

- `imageHash`: SHA-256 of the container base image (verified in registry)
- `registryRoot`: current TreeStore root CID of the local registry cache
- `packageManifest`: SHA-256 of the installed packages manifest
- `enforcementPolicy`: `strict` (production) or `dev` (development)

Clients verify all four before sharing data with the Safebox. A Safebox with relaxed enforcement or unverified packages cannot produce a valid attestation that a client will accept.

## Development mode

For developers building on Safeboxes:

- `Safecloud.mode: dev` in the container config
- Network policy relaxed (can reach upstream registries directly)
- `--allow-unverified` flag works on `safecloud pull`
- `/app/` is read-write for live editing
- Attestation reports `enforcementPolicy: "dev"`

Dev mode is set at container build time. A production image cannot enter dev mode at runtime.

## What Infrastructure needs to build

1. **Package manager wrappers** — Shell scripts at `/usr/local/bin/{npm,composer,pip,git}` that check lock file hashes against the registry before invoking the real binaries. Real binaries moved to `/usr/local/lib/safecloud/real/` (not in PATH for any user). This is the core enforcement mechanism.

2. **UID-based network isolation** — Two UIDs in the container: `safecloud` (runs the wrappers, can reach upstream registries) and `app` (runs the application, cannot reach upstream registries). iptables rules per UID, baked into the read-only image.

3. **Container filesystem layout** — Read-only root, noexec `/data/` and `/tmp/`, AppArmor-restricted `/var/safecloud/packages/` (writable only by `safecloud` UID).

4. **Runtime preload modules** — Node.js require hook, PHP open_basedir config, restricting where executable code can be loaded from.

5. **Attestation fields** — Include `packageManifest` and `enforcementPolicy` in the TEE attestation document alongside the existing `imageHash` and `scannerCID`.

6. **`safecloud pull` command** — New subcommand in the safecloud CLI that the wrappers call internally. Handles lock file hashing, registry lookup, verification status check, and invoking the real package manager.

7. **(Optional) Registry proxy service** — HTTP proxy for organizations that want network-level enforcement, audit logging, and package caching. Useful but not required for the security argument.

## Binary execution whitelist (Node.js)

PHP blocks process spawning via `disable_functions` (exec, passthru, shell_exec, system, proc_open, popen). Node.js has no equivalent built-in mechanism, so the exec hook (`node-exec-hook.js`) patches `child_process` at startup:

- **Binary whitelist** — only binaries listed in `/etc/safebox/exec-policy.json` can be spawned. The file lives on the read-only root; app code cannot modify it.
- **Shell execution blocked** — `exec()` and `execSync()` with string commands are denied. `spawn({shell:true})` is denied. App code must use `execFile()` with an explicit binary path and argument array.
- **Argument validation** — per-binary rules block network URLs (SSRF via `ffmpeg -i http://...`), reads/writes outside allowed paths, and binary-specific dangerous flags (lavfi, msl:, --checkpoint-action=exec, -dNOSAFER, --remote-debugging).
- **Escape hatches sealed** — `process.binding('spawn_sync')`, `process._linkedBinding()`, and `process.dlopen()` are blocked. The `child_process` module is frozen with `Object.freeze()`.
- **fork() restricted** — `child_process.fork()` only allows module paths under `/app/` and `/var/safecloud/packages/`. The forked process inherits both hooks via `execArgv`.

The `node` binary itself is replaced with a wrapper (`node-safe`) that injects both hooks via `--require`. The real binary is at `/usr/local/lib/safecloud/real/node`. This means every Node.js process in the container runs with enforcement active — there is no way to invoke Node without the hooks unless you can write to the read-only root.

The policy file (`exec-policy.json`) lists the allowed binaries with per-binary rules: `allowedPaths` (which directories the binary can read/write), `blockedFlags` (dangerous flag+value pairs), and `blockedPatterns` (regex patterns that match dangerous arguments). The default policy allows ffmpeg, ffprobe, ImageMagick, Chromium (headless), wkhtmltopdf, Ghostscript, pdftk, zip/unzip/tar/gzip — each restricted to `/data/uploads/`, `/data/cache/`, and `/tmp/safebox/`.

## What's already built

- Package Hash Registry (RegistryStore, Publisher, RegistryVerifier) with M-of-N OCP claim signing
- `safecloud` CLI with registry verify/lookup/publish/sign commands
- Ed25519 OCP claim verification
- TEE attestation verification (six providers: Nitro, GCP, Azure, OCI, SEV-SNP, TDX)
- AttestationPolicy enforcement
- SafeScript sandbox
- Binary execution whitelist (node-exec-hook.js + exec-policy.json)
- Node.js code loading whitelist (node-require-hook.js)

## What the wrappers do NOT do

The wrappers do not modify packages, inject code, or constrain which registry the developer uses. They are a gate: verified lock file → real package manager runs; unverified lock file → install refused. The source of the packages is irrelevant because the lock file's integrity hashes (SHA-512 for npm, SHA-256 for composer) verify that the bytes received match what the auditors reviewed, regardless of which server served them.

## Why npm/composer stay in the picture

Replacing npm/composer with a custom package manager would mean reimplementing dependency resolution, version constraint solving, and thousands of ecosystem integrations. The wrappers avoid this. npm and composer continue doing what they do well — the wrapper adds a single verification step before they run. The developer's workflow is `npm install` as usual. The only change is that the lock file must be signed by M-of-N auditors before the install succeeds on a production Safebox.
