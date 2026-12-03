# Plan: Safe Server — Inductive Code Execution Enforcement

For the Qbix webserver team. Covers what the webserver needs to enforce so that only M-of-N auditor-signed code executes on a production Safebox.

## Context

A Safebox's security is inductive. The base image is verified (base case). Every change to executable code requires M-of-N auditor signatures (inductive step). The webserver is where the inductive step is enforced at runtime — it is the process that decides which PHP files to execute.

The webserver already rewrites `include`/`require` to prevent PHP from loading non-PHP files as code. This plan extends that enforcement to cover all paths by which new executable code could enter the system.

## Execution tiers

The webserver handles four tiers of content, each with different trust requirements. The M-of-N sidecar applies only to the most dangerous tier. Regular users creating files through the Files panel never encounter the signing system.

**Tier 0: Static files (no restrictions).** HTML, CSS, images, JSON, text, markdown, fonts, video, audio. Anyone with file access can create and edit these through the Files panel or the app's upload API. They cannot execute server-side code, so they cannot compromise the server. The webserver serves them as-is.

**Tier 1: SafeScript client-side (language-constrained).** `.safe` files that compile to JavaScript. Sandboxed by design — no DOM access beyond the allowed API, no arbitrary network calls, no `eval`. A user can break their own page but cannot escape the sandbox. No M-of-N needed; the SafeScript compiler's constraints are the guard. The webserver compiles and serves the output JS.

**Tier 2: SafeScript server-side (sandbox-constrained).** Same language, running on the server in a capability-restricted sandbox. No filesystem access outside its declared scope, no shell, no raw network. More powerful than client-side but still constrained by the runtime. No M-of-N by default — the sandbox is the guard. An operator can opt into M-of-N signing for this tier via config (`Q.webserver.safe.requireSignaturesForServerSafeScript`).

**Tier 3: PHP / phar (M-of-N required).** Full server-side code, unrestricted within the process sandbox. This is what the M-of-N sidecar protects. A compromised deploy pipeline could slip in malicious code that reads the database, calls the Executor, or exploits a PHP vulnerability. The sidecar ensures these files were reviewed and signed by auditors before the webserver will execute them.

The file-write interception serves both tiers: users in tiers 0–2 can freely create `.html`, `.css`, `.js`, `.safe`, `.json`, images, and anything else through the Files panel. They cannot create `.php`, `.phar`, `.phtml`, or `.inc` files. The blocked extensions list is the boundary between tiers 0–2 (open) and tier 3 (M-of-N gated).

## The two things the webserver must do

**1. Folder hash verification at startup.** Compute a hash of every executable file under `/app/`, check it against a sidecar file of M-of-N OCP claim signatures, and refuse to serve requests if the hash is not verified.

**2. File-write interception at runtime.** Prevent PHP application code from creating, renaming, or modifying files with executable extensions (`.php`, `.phar`, `.phtml`), so that the folder hash cannot be invalidated between deploys.

Together these close every path by which unsigned code could execute on a production Safebox.

## Part 1: Folder hash verification

### The sidecar file

A JSON file at `/etc/safebox/code-signatures.json`, readable by the webserver, writable only by UID `safecloud` (900). The webserver process (UID `app`, 1000) cannot modify it.

```json
{
  "v": 1,
  "threshold": 3,
  "auditorKeys": [
    "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
    "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
    "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5",
    "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6"
  ],
  "entries": {
    "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08": {
      "name": "myapp/2024.11.22",
      "claims": [
        {"ocp": 1, "iss": "data:key/ed25519;hex,a1b2c3...", "act": "registry:sign", "stm": {"hash": "9f86d0..."}, "sig": "..."},
        {"ocp": 1, "iss": "data:key/ed25519;hex,b2c3d4...", "act": "registry:sign", "stm": {"hash": "9f86d0..."}, "sig": "..."},
        {"ocp": 1, "iss": "data:key/ed25519;hex,c3d4e5...", "act": "registry:sign", "stm": {"hash": "9f86d0..."}, "sig": "..."}
      ]
    }
  }
}
```

- `threshold` — minimum number of valid signatures required. Default 3.
- `auditorKeys` — Ed25519 public keys (hex) authorized to sign. Only signatures from these keys count toward the threshold.
- `entries` — map of folder hash → signing claims. Append-only: old entries stay forever. The key is the SHA-256 of the folder state at a specific deploy.
- Each claim is an OCP envelope: `ocp`, `iss` (the signer's public key), `act` (always `registry:sign`), `stm` (contains the hash being signed), `sig` (Ed25519 signature over canonical JSON of the claim without `sig`).

### Computing the folder hash

The folder hash covers every file that the webserver could execute. The algorithm must be deterministic across platforms and PHP versions.

```
1. Find all files under /app/ (recursively, following no symlinks)
2. Filter to executable extensions: .php, .phar, .phtml, .inc
3. Sort the file paths lexicographically (byte order, not locale)
4. For each file: compute SHA-256 of its contents
5. Concatenate: "path\0hash\n" for each file (null-separated path and hash, newline-terminated)
6. SHA-256 the concatenated string
```

In PHP:

```php
function computeFolderHash(string $appDir): string {
    $files = [];
    $exts = ['php', 'phar', 'phtml', 'inc'];
    $it = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($appDir, FilesystemIterator::SKIP_DOTS)
    );
    foreach ($it as $file) {
        if (!$file->isFile()) continue;
        if ($file->isLink()) continue; // no symlinks
        $ext = strtolower($file->getExtension());
        if (!in_array($ext, $exts, true)) continue;
        $rel = substr($file->getPathname(), strlen($appDir));
        $files[$rel] = hash_file('sha256', $file->getPathname());
    }
    ksort($files); // lexicographic sort by path
    $concat = '';
    foreach ($files as $path => $hash) {
        $concat .= $path . "\0" . $hash . "\n";
    }
    return hash('sha256', $concat);
}
```

The same algorithm must also exist in the Node.js deploy tooling (the system service computes it before writing the sidecar entry) and in the `safecloud` CLI (auditors compute it to know what they're signing). All three implementations must produce the same hash for the same directory contents.

### Startup verification

At process start, before accepting any connections:

```
1. Read /etc/safebox/code-signatures.json
2. If the file doesn't exist or is empty:
   - If SAFEBOX_MODE=dev: start normally, log a warning
   - If SAFEBOX_MODE=strict (or unset): refuse to start, exit 1
3. Compute the folder hash of /app/
4. Look up the hash in entries
5. If not found: refuse to start, exit 1
6. Count valid signatures:
   - For each claim in the entry:
     - Is iss in auditorKeys? If not, skip.
     - Strip sig from the claim, compute canonical JSON, verify Ed25519 signature. If invalid, skip.
     - Count it.
7. If count < threshold: refuse to start, log "folder hash {hash} has {count}/{threshold} signatures"
8. If count >= threshold: build the PHP file allowlist from the scan, start serving
```

### SIGHUP reload

On SIGHUP (sent by the system service after a deploy):

```
1. Re-read /etc/safebox/code-signatures.json
2. Re-compute the folder hash of /app/
3. Re-verify signatures (same steps as startup)
4. If verified: update the PHP file allowlist, begin serving the new code
5. If not verified: keep serving the old code, log the failure
```

The server never stops serving existing verified code on a failed reload. A bad deploy attempt doesn't take down a running app.

### PHP file allowlist

After a successful folder hash verification, the webserver builds an in-memory set of allowed PHP file paths. On every request for a `.php` file:

```
1. Resolve the requested path to an absolute filesystem path
2. If the path is in the allowlist: execute it
3. If the path is not in the allowlist: return 403, log "blocked: {path} not in signed code set"
```

This catches PHP files that were created after the folder hash was computed (e.g., by a compromised dependency writing to `/app/` through a symlink or race condition). The allowlist is a snapshot of the verified state.

## Part 2: File-write interception

The webserver already rewrites PHP's `include`/`require` to prevent loading non-PHP files as code. Extend this to intercept file-write operations that could create or modify executable files.

### Functions to intercept

Every PHP function that can create, modify, or rename a file with an executable extension:

| Function | Interception rule |
|---|---|
| `rename($old, $new)` | Block if `$new` ends in `.php`, `.phar`, `.phtml`, `.inc`. Block if `$old` ends in one of these and `$new` is a different path (prevents moving signed code). Allow folder renames only if neither contains executable files at the destination. |
| `copy($src, $dst)` | Block if `$dst` ends in `.php`, `.phar`, `.phtml`, `.inc`. |
| `file_put_contents($path, ...)` | Block if `$path` ends in `.php`, `.phar`, `.phtml`, `.inc`. |
| `fopen($path, $mode)` | Block if `$path` ends in `.php`, `.phar`, `.phtml`, `.inc` and `$mode` is write (`w`, `a`, `x`, `c`, or any with `+`). Read-only `fopen` of PHP files is fine (the app reads its own source for reflection, templates, etc.). |
| `move_uploaded_file($tmp, $dst)` | Block if `$dst` ends in `.php`, `.phar`, `.phtml`, `.inc`. |
| `link($target, $link)` | Block if `$link` ends in `.php`, `.phar`, `.phtml`, `.inc`. |
| `symlink($target, $link)` | Block if `$link` ends in `.php`, `.phar`, `.phtml`, `.inc`. |
| `unlink($path)` | Block if `$path` ends in `.php`, `.phar`, `.phtml`, `.inc`. Signed code should not be deletable by the app process. |
| `touch($path)` | Block if `$path` ends in `.php`, `.phar`, `.phtml`, `.inc` and the file doesn't already exist (prevents creating empty PHP files that could be written to later via fopen append). |
| `mkdir()` | Allow (directories aren't executable). |
| `rmdir()` | Block if the directory contains any `.php`/`.phar`/`.phtml`/`.inc` files. |

### SplFileObject and stream wrappers

`SplFileObject` wraps `fopen` internally — if the webserver intercepts `fopen`, `SplFileObject` is covered. Stream wrappers (`php://`, `data://`, `compress.zlib://`) used with `file_put_contents` are also covered if the interception checks the destination path.

The interception should check the final resolved path (after `realpath()`), not just the string passed to the function. This prevents bypass via `../` traversal or symlinks.

### How to implement the interception

The Qbix webserver already rewrites PHP source before execution (this is how include rewriting works). The same mechanism can intercept file-write functions:

**Option A: Function rewriting.** Before executing each PHP file, the webserver's preloader scans for calls to the intercepted functions and rewrites them to call wrapper functions that check the destination path. For example, `rename($old, $new)` becomes `Q::safeRename($old, $new)`, which checks the extension rule before calling the real `rename()`.

**Option B: `disable_functions` + safe replacements.** Add all intercepted functions to `disable_functions` in php.ini. Provide safe replacement functions in a Qbix library class (e.g., `Q_File::rename()`, `Q_File::putContents()`) that enforce the rules. Application code must use the safe replacements. This breaks existing code that calls `rename()` directly.

**Option C: Stream wrapper override.** Register a custom stream wrapper for `file://` that intercepts all filesystem writes. This is transparent to application code but complex to implement correctly and has performance implications.

**Recommendation: Option A.** It matches the existing include-rewriting architecture, is transparent to application code, and doesn't require `disable_functions` (which we're already using for `exec`/`system`/`passthru` — adding file functions to that list would break too much legitimate code).

### The rewrite rules

For each intercepted function, the rewriting adds a check before the call:

```php
// Original code:
rename($old, $new);

// Rewritten by the webserver preloader:
(function($old, $new) {
    $exts = ['php','phar','phtml','inc'];
    $newExt = strtolower(pathinfo($new, PATHINFO_EXTENSION));
    $oldExt = strtolower(pathinfo($old, PATHINFO_EXTENSION));
    if (in_array($newExt, $exts, true)) {
        trigger_error("Safebox: blocked rename to executable extension: $new", E_USER_ERROR);
        return false;
    }
    if (in_array($oldExt, $exts, true) && realpath($old) !== realpath($new)) {
        trigger_error("Safebox: blocked rename of signed code: $old", E_USER_ERROR);
        return false;
    }
    return rename($old, $new);
})($old, $new);
```

The rewriting happens once at preload time, not on every request. The preloaded bytecode includes the checks. The original function names remain available (the check calls through to the real function on success), so reflection and `function_exists()` work normally.

### Extension list

The executable extensions to block writes to:

- `.php` — standard PHP
- `.phar` — PHP archive (executable)
- `.phtml` — PHP template (executable in most configs)
- `.inc` — commonly included as PHP

This list is configurable in the webserver's server.json under a key like `safeExecutableExtensions`. The default covers the four above. An operator can add others (e.g., `.phps` if PHP source highlighting is enabled).

### What about non-PHP executables?

If the container also runs Node.js (e.g., the system service), the same concern applies to `.js` files. But the system service runs as UID `safecloud`, not as the webserver process. The PHP app (UID `app`) cannot write to paths owned by `safecloud`. And the Node.js require hook (`node-require-hook.js`) already restricts where Node can load code from. So the PHP file-write interception only needs to cover PHP-executable extensions.

Shell scripts (`.sh`) are covered by `disable_functions` removing `exec`/`system`/`passthru` — even if the app writes a shell script, it can't execute it from PHP. And the `noexec` mount on `/data/` and `/tmp/` prevents kernel-level execution.

## Part 3: Deploy flow

The full deploy sequence, showing which process does what:

```
Developer workstation:
  1. Developer makes code changes in /app/
  2. Developer runs: safecloud folder-hash /app/
     → prints sha256:9f86d081...
  3. Developer runs: safecloud registry publish --name myapp --version 2024.11.22 --hash 9f86d081...
     → publishes to the Package Hash Registry

Auditor workstations (M of N):
  4. Each auditor reviews the code diff
  5. Each auditor runs: safecloud registry sign --name myapp --version 2024.11.22 --hash 9f86d081...
     → appends their OCP claim signature

After M signatures:
  6. Developer (or CI) runs: safecloud deploy --target safebox.example.com
     → system service on the Safebox receives the deploy request
     
On the Safebox (UID safecloud):
  7. System service validates: enough signatures in the registry?
  8. System service writes new files to /app/
  9. System service runs composer install (through the wrapper, which checks composer.lock hash)
  10. System service computes folder hash of the new /app/ state
  11. System service verifies the computed hash matches the signed hash
  12. System service appends the sidecar entry to /etc/safebox/code-signatures.json
      with the OCP claim signatures from the registry
  13. System service sends SIGHUP to the webserver

On the Safebox (UID app / webserver):
  14. Webserver re-reads code-signatures.json
  15. Webserver re-computes folder hash of /app/
  16. Webserver looks up the hash in the sidecar, verifies signatures
  17. Webserver rebuilds the PHP file allowlist
  18. Webserver begins serving the new code
```

Steps 7–13 run as UID `safecloud`. Steps 14–18 run as UID `app`. The app process never writes to `/app/` or the sidecar.

If step 11 fails (the hash after writing files doesn't match what was signed — a file was corrupted or tampered during transfer), the system service rolls back `/app/` to the previous state (ZFS snapshot rollback, instant) and does not update the sidecar. The webserver continues serving the old code.

## Part 4: `safecloud folder-hash` CLI command

New subcommand for the `safecloud` CLI:

```
safecloud folder-hash <directory>              Compute and print the folder hash
safecloud folder-hash <directory> --verify     Compute and check against code-signatures.json
safecloud folder-hash <directory> --list       List all files and their individual hashes
```

The algorithm must match the webserver's implementation exactly. Both should be tested against the same test vectors.

### Test vectors

Create a test fixture directory with known contents and verify that the PHP implementation (in the webserver) and the Node.js implementation (in the CLI) produce the same hash:

```
test-fixture/
  index.php          → sha256 of contents: aaa...
  lib/helper.php     → sha256 of contents: bbb...
  lib/utils.phtml    → sha256 of contents: ccc...
  data/readme.txt    → (not included, not an executable extension)
  
Expected concatenation (sorted paths):
  /index.php\0aaa...\n/lib/helper.php\0bbb...\n/lib/utils.phtml\0ccc...\n
  
Expected folder hash: sha256 of the above
```

Ship this test fixture in the webserver's test suite and in the CLI's test suite. Both must produce the same hash.

## Part 5: Configuration

Add to the webserver's `server.json`:

```json
{
  "Q": {
    "webserver": {
      "safe": {
        "codeSignatures": "/etc/safebox/code-signatures.json",
        "appDir": "/app/",
        "executableExtensions": ["php", "phar", "phtml", "inc"],
        "interceptFileWrites": true,
        "enforcement": "strict"
      }
    }
  }
}
```

- `codeSignatures` — path to the sidecar file. Default `/etc/safebox/code-signatures.json`.
- `appDir` — the directory to hash and protect. Default `/app/`.
- `executableExtensions` — file extensions treated as executable. Default `["php", "phar", "phtml", "inc"]`.
- `interceptFileWrites` — whether to rewrite file-write functions. Default `true` (falsy default: set `skipFileWriteInterception` to disable).
- `enforcement` — `strict` (refuse to start without valid signatures) or `dev` (warn only). Read from `SAFEBOX_MODE` environment variable if not set in config.

## Summary of what to implement

### In the Qbix webserver

1. **`computeFolderHash($dir)`** — the deterministic folder hash function (PHP implementation)
2. **Startup verification** — read sidecar, compute hash, verify OCP signatures, build allowlist. Refuse to start if unverified in strict mode.
3. **SIGHUP handler** — re-read sidecar, re-verify, update allowlist. Never drop existing service on failure.
4. **PHP file allowlist** — in-memory set of allowed paths, checked on every `.php` request. 403 for paths not in the set.
5. **File-write interception** — rewrite `rename`, `copy`, `file_put_contents`, `fopen` (write modes), `move_uploaded_file`, `link`, `symlink`, `unlink`, `touch`, `rmdir` to block operations targeting executable extensions. Same preloader mechanism as include rewriting.
6. **OCP Ed25519 signature verification** — verify claims in the sidecar against `auditorKeys`. Same algorithm as Safecloud's Delegation.js: strip `sig`, canonical JSON (sort keys), verify Ed25519.
7. **Config integration** — read `Q.webserver.safe.*` from server.json.

### In the `safecloud` CLI (Node.js)

8. **`safecloud folder-hash <dir>`** — compute and print the folder hash (Node.js implementation, same algorithm as PHP)
9. **`safecloud folder-hash <dir> --verify`** — compute and check against code-signatures.json

### In the system service (Node.js)

10. **Deploy handler** — receive deploy request, validate signatures, write files to `/app/`, run composer install, compute folder hash, verify match, write sidecar entry, SIGHUP webserver.
11. **Rollback on mismatch** — ZFS snapshot rollback if post-deploy hash doesn't match signed hash.

### Shared test vectors

12. **Test fixture** — a directory with known PHP files and the expected folder hash. Both PHP and Node.js implementations must produce the same hash. Ship in both test suites.

## What's already built (Infrastructure repo)

- `generate-keypair.js` — generates Ed25519 keypairs for auditors
- `sign-manifest-entries.js` — signs OCP claims for the Package Hash Registry
- `verify-against-registry.js` — verifies image manifests against the registry
- Package manager wrappers (`npm`, `composer`, `pip`, `git`) — check lock file hashes before installing
- UID isolation (`safecloud` vs `app`) — iptables rules, AppArmor profile
- `node-require-hook.js` — restricts Node.js require() to verified paths
- PHP hardening in `qbix-webserver.nix` — `disable_functions`, `open_basedir`, `expose_php=Off`, `allow_url_fopen=Off`

## Induction trace: does it hold end to end?

Walk the full request path from the internet to user-submitted code and verify that every layer enforces downward-write protection. This trace assumes the production architecture: Qbix SNI proxy → Qbix webserver in gVisor containers, no nginx, no php-fpm.

### The request path

```
Internet (TLS ClientHello)
  → SNI proxy (gVisor container, UID safecloud)
    reads hostname, splices TCP stream, never terminates TLS
  → Org container (gVisor, Qbix webserver, UID app)
    terminates TLS, parses HTTP, routes request
  → Qbix proxy HTTP mode (same container)
    7-stage structural sanitization before PHP sees the request
  → PHP execution (fork-after-preload, UID app)
    folder hash verified at startup, file in allowlist → execute
  → Application code (Qbix Platform plugins)
    runs with disable_functions, open_basedir, file-write interception
  → User-submitted code (SafeScript sandbox or tier 0 static)
    no server-side execution capability
```

### Layer-by-layer verification

**Layer 0 → 1 (hardware → boot):** AMD SEV-SNP encrypts memory. PCRs measure the boot chain. The kernel, initrd, and GRUB are Secure Boot signed. A modified boot chain changes PCRs, keys can't unseal, the box doesn't start. ✓ Holds.

**Layer 1 → 2 (boot → root filesystem):** dm-verity Merkle tree covers every 4KB block. Root hash is on the kernel cmdline, measured into PCRs. Any modified block returns I/O error. The root filesystem is read-only. ✓ Holds.

**Layer 2 → 3 (root filesystem → container image):** The container image, Docker config, gVisor runtime, SNI proxy binary, and package manager wrappers are all on the dm-verity root. They cannot be modified at runtime. The SNI proxy and webserver binaries are in the image manifest with SHA-256 hashes. ✓ Holds.

**Layer 3 → 4 (container image → installed packages):** The npm/composer/pip/git wrappers are on the read-only root (layer 3). They check lock file hashes against the Package Hash Registry (M-of-N signatures) before invoking the real package manager. The real binaries are at `/usr/local/lib/safecloud/real/`, not in PATH. The app process (UID `app`) cannot reach upstream registries (iptables UID-based DROP). The packages directory `/var/safecloud/packages/` is writable only by UID `safecloud` (AppArmor). ✓ Holds.

**Layer 4 → 5 (installed packages → application code):** `/app/` is writable only by UID `safecloud` during deploys. The Qbix webserver (UID `app`) reads from `/app/` but cannot write to it. At startup, the webserver computes the folder hash of all PHP files in `/app/`, verifies it against the M-of-N sidecar, and builds the allowlist. PHP files not in the allowlist get 403. File-write interception blocks the app from creating `.php`/`.phar`/`.phtml`/`.inc` files anywhere. ✓ Holds.

**Layer 5 → 6 (application code → user content):** Users create files through the Files panel or upload API. They can create any file in tiers 0–2 (HTML, CSS, images, JSON, SafeScript). They cannot create tier 3 files (PHP) — the file-write interception blocks it at the PHP function level, and even if they somehow wrote a `.php` file, the webserver's allowlist would refuse to execute it (not in the signed folder hash). SafeScript runs in a sandbox that cannot access the filesystem, shell, or raw network. ✓ Holds.

### Potential breaks and mitigations

**Could the SNI proxy be exploited to reach another container?** The SNI proxy is 400 lines of C. It reads a hostname from the ClientHello and splices the TCP stream. It doesn't parse HTTP, doesn't link OpenSSL, doesn't hold private keys. It runs in its own gVisor container. An attacker would need to exploit both the SNI parser (which sees only the first ~512 bytes of a TLS handshake) and gVisor's syscall interceptor. The attack surface is minimal.

**Could a PHP vulnerability bypass the file-write interception?** The interception rewrites PHP function calls at preload time. A memory corruption bug in PHP itself could bypass the rewriting. This is mitigated by gVisor (the corrupted PHP process is inside a userspace kernel) and by the webserver's allowlist (even if a file is written, it won't be in the allowlist). Two independent gates.

**Could the webserver itself be exploited?** The Qbix webserver is PHP code on the read-only root filesystem (layer 3). It's covered by the dm-verity hash. A webserver bug could lead to arbitrary code execution within the PHP process, but that code runs as UID `app` with `disable_functions`, `open_basedir`, no egress, inside gVisor. The blast radius is one container's data.

**Could composer's autoloader be poisoned?** `composer dump-autoload` regenerates `vendor/autoload.php` and classmap files. These are PHP files in `/var/safecloud/packages/vendor/`. They're covered by the composer.lock M-of-N signing — the wrapper verifies the lock file hash before running composer. After install, the autoloader files are part of the packages directory (writable only by UID `safecloud`, AppArmor-restricted). The app process can't modify them. The webserver's allowlist should include both `/app/` and `/var/safecloud/packages/vendor/` PHP files. ✓ Covered if the allowlist scans both directories.

**Could a user upload a `.phar` disguised as a `.jpg`?** The file-write interception checks the destination path's extension, not the file contents. A file named `exploit.jpg` with PHP content inside it cannot be executed because the webserver only executes files with PHP extensions that are in the allowlist. The existing include-rewriting in the Qbix webserver prevents `include('exploit.jpg')` from treating it as PHP. ✓ Covered.

**Could `eval()` or `create_function()` bypass the allowlist?** `eval()` executes a string as PHP without loading a file — the allowlist doesn't apply. This is mitigated by `disable_functions` (which should include `create_function`) and by the fact that if the M-of-N signed PHP code doesn't call `eval()` on user input, the path doesn't exist. For apps that need dynamic code evaluation on user input, SafeScript is the sanctioned path — it compiles to a safe subset. Adding `eval` to `disable_functions` would break legitimate uses (some frameworks use it internally), so this is a per-deployment decision documented in the config.

### Conclusion of the trace

The induction holds across all seven layers for the production architecture (SNI proxy → Qbix webserver, no nginx, no php-fpm):

- Layers 0–3 are enforced by hardware and dm-verity (can't be modified at runtime)
- Layer 4 is enforced by the package manager wrappers + UID isolation + AppArmor
- Layer 5 is enforced by the folder hash sidecar + file-write interception + allowlist
- Layer 6 is enforced by SafeScript's language constraints + file extension blocking

Each enforcement mechanism is independent. A failure in one doesn't cascade to the others. The worst case at any layer is compromise of that layer's data, contained by gVisor from reaching other containers or the host.

## What this does NOT cover

- Model weight verification — handled separately by the model runner's manifest validation (`opsModels.js`), not by the webserver.
- JavaScript/CSS/HTML files in `/app/` — not PHP-executable, not covered by the folder hash. If the app serves JS that runs in the browser, that's a client-side concern, not a server-side code execution concern.
- Composer autoloader regeneration — `composer dump-autoload` modifies `vendor/autoload.php` and the classmap files. These are PHP files in `/var/safecloud/packages/vendor/`, covered by the composer.lock M-of-N signing (separate from the app folder hash). The webserver's allowlist should include both `/app/` and `/var/safecloud/packages/vendor/` PHP files.
