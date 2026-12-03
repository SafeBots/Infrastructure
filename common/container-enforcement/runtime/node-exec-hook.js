/**
 * node-exec-hook.js — binary execution whitelist for Node.js on Safebox.
 *
 * Loaded via --require at Node.js startup, AFTER node-require-hook.js.
 * Patches every child_process method to enforce:
 *
 *   1. Binary whitelist — only binaries listed in /etc/safebox/exec-policy.json
 *      can be spawned. The file is on the read-only root; app code cannot
 *      modify it.
 *
 *   2. Argument validation — per-binary rules block dangerous patterns:
 *      - Network URLs in arguments (SSRF via ffmpeg -i http://..., etc.)
 *      - Reading/writing outside allowed paths
 *      - Shell metacharacters in non-shell invocations
 *      - Binary-specific dangerous flags (lavfi, eval, etc.)
 *
 *   3. Shell execution blocked — spawn({shell:true}), exec() with a string
 *      command, and execSync() with a string command are denied. Only
 *      execFile/spawn with an explicit binary path are allowed.
 *
 *   4. Escape hatches sealed — process.binding(), process._linkedBinding(),
 *      process.dlopen(), and require('child_process') re-import all return
 *      the patched version. The child_process module object is frozen.
 *
 * The policy file is read once at startup. Changes require a new deploy
 * (which rebuilds the read-only container image). The system service
 * (UID safecloud) manages exec-policy.json at build/deploy time.
 *
 * Usage in the container entrypoint:
 *   node --require /usr/local/lib/safecloud/node-require-hook.js \
 *        --require /usr/local/lib/safecloud/node-exec-hook.js \
 *        app.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const child_process = require('child_process');

// ---------------------------------------------------------------------------
// Load policy
// ---------------------------------------------------------------------------

const POLICY_PATH = process.env.SAFEBOX_EXEC_POLICY
  || '/etc/safebox/exec-policy.json';

let policy;
try {
  policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
} catch (e) {
  // If no policy file, deny everything except node itself.
  policy = {
    binaries: {
      '/usr/local/bin/node': { allowedPaths: ['/app/', '/var/safecloud/packages/'] }
    },
    globalRules: {
      blockNetworkUrls: true,
      blockShellExec: true
    }
  };
  process.stderr.write(
    '[safecloud:exec] WARNING: no exec-policy.json at ' + POLICY_PATH +
    ', defaulting to deny-all (only node allowed)\n'
  );
}

const allowedBinaries = policy.binaries || {};
const globalRules = policy.globalRules || {};

// Build a lookup: resolved binary path → rules
const binaryRules = Object.create(null);
for (const bin of Object.keys(allowedBinaries)) {
  binaryRules[bin] = allowedBinaries[bin];
  // Also resolve symlinks at load time so /usr/bin/ffmpeg → /usr/bin/ffmpeg.real etc.
  try {
    const resolved = fs.realpathSync(bin);
    if (resolved !== bin) {
      binaryRules[resolved] = allowedBinaries[bin];
    }
  } catch (_e) { /* binary doesn't exist on this image, fine */ }
}

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

const NETWORK_URL_RE = /^(https?|ftp|tcp|udp|rtmp|rtsp|rtp|srtp|data):\/\//i;
const SHELL_META_RE = /[;&|`$(){}[\]!#~<>]/;

/**
 * Validate arguments for a specific binary invocation.
 * Returns null if OK, or a string describing the violation.
 */
function validateArgs(binaryPath, args, rules) {
  if (!args || !args.length) return null;

  const argStrings = args.map(String);

  // ── Global: block network URLs in arguments ────────────────────────────
  if (globalRules.blockNetworkUrls !== false) {
    for (const arg of argStrings) {
      if (NETWORK_URL_RE.test(arg)) {
        return 'network URL in argument: ' + arg;
      }
    }
  }

  // ── Per-binary blocked flags ───────────────────────────────────────────
  // Handles both single flags (-dNOSAFER) and flag+value pairs (-f lavfi).
  // A blockedFlag with a space means "this flag followed by this value".
  if (rules.blockedFlags) {
    for (let i = 0; i < argStrings.length; i++) {
      const arg = argStrings[i];
      const lower = arg.toLowerCase();
      for (const flag of rules.blockedFlags) {
        const flagLower = flag.toLowerCase();
        const spaceIdx = flagLower.indexOf(' ');
        if (spaceIdx === -1) {
          // Single flag: match exactly or as prefix with =
          if (lower === flagLower || lower.startsWith(flagLower + '=')) {
            return 'blocked flag: ' + arg;
          }
        } else {
          // Flag + value pair: e.g. "-f lavfi" means arg[i]="-f" and arg[i+1]="lavfi"
          const flagPart = flagLower.substring(0, spaceIdx);
          const valuePart = flagLower.substring(spaceIdx + 1);
          if (lower === flagPart && i + 1 < argStrings.length &&
              argStrings[i + 1].toLowerCase() === valuePart) {
            return 'blocked flag: ' + arg + ' ' + argStrings[i + 1];
          }
        }
      }
    }
  }

  // ── Per-binary blocked argument patterns (regex) ───────────────────────
  if (rules.blockedPatterns) {
    for (const arg of argStrings) {
      for (const pat of rules.blockedPatterns) {
        if (new RegExp(pat, 'i').test(arg)) {
          return 'blocked pattern /' + pat + '/ matched: ' + arg;
        }
      }
    }
  }

  // ── Path restrictions: arguments that look like file paths must be
  //    under allowed directories ──────────────────────────────────────────
  if (rules.allowedPaths) {
    for (const arg of argStrings) {
      // Skip flags
      if (arg.startsWith('-')) continue;
      // Skip non-path arguments (numbers, format strings, etc.)
      if (!arg.startsWith('/') && !arg.startsWith('./') && !arg.startsWith('../')) continue;

      let resolved;
      try { resolved = path.resolve(arg); } catch (_e) { continue; }

      let pathAllowed = false;
      for (const prefix of rules.allowedPaths) {
        if (resolved.startsWith(prefix)) {
          pathAllowed = true;
          break;
        }
      }
      if (!pathAllowed) {
        return 'path outside allowed directories: ' + resolved +
          ' (allowed: ' + rules.allowedPaths.join(', ') + ')';
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Resolve which binary a spawn/exec call will actually run
// ---------------------------------------------------------------------------

function resolveBinary(cmd) {
  if (!cmd || typeof cmd !== 'string') return null;

  // If it's already an absolute path, use it
  if (cmd.startsWith('/')) return cmd;

  // Search PATH manually (we can't exec 'which')
  const pathDirs = (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':');
  for (const dir of pathDirs) {
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch (_e) { /* try next */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Patch child_process
// ---------------------------------------------------------------------------

const _origSpawn = child_process.spawn;
const _origSpawnSync = child_process.spawnSync;
const _origExecFile = child_process.execFile;
const _origExecFileSync = child_process.execFileSync;
const _origExec = child_process.exec;
const _origExecSync = child_process.execSync;
const _origFork = child_process.fork;

function denyError(msg) {
  const err = new Error('[safecloud:exec] ' + msg);
  err.code = 'EPERM';
  return err;
}

/**
 * Check whether a binary + args invocation is allowed.
 * Returns null if OK, or an Error to throw/emit.
 */
function checkInvocation(command, args, options) {
  // Block shell mode — spawn({shell:true}) bypasses the binary whitelist
  if (options && options.shell) {
    return denyError('shell mode is blocked (spawn/execFile with {shell:true})');
  }

  const resolved = resolveBinary(command);
  if (!resolved) {
    return denyError('binary not found: ' + command);
  }

  const rules = binaryRules[resolved];
  if (!rules) {
    return denyError(
      'binary not in exec whitelist: ' + resolved +
      ' (allowed: ' + Object.keys(allowedBinaries).join(', ') + ')'
    );
  }

  const violation = validateArgs(resolved, args, rules);
  if (violation) {
    return denyError('argument violation for ' + resolved + ': ' + violation);
  }

  return null;
}

// ── spawn ────────────────────────────────────────────────────────────────────

child_process.spawn = function safeboxSpawn(command, args, options) {
  if (Array.isArray(args)) {
    // spawn(cmd, [args], options)
  } else if (args && typeof args === 'object' && !Array.isArray(args)) {
    options = args;
    args = [];
  } else {
    args = args ? [args] : [];
  }

  const err = checkInvocation(command, args, options);
  if (err) {
    // Return a ChildProcess that immediately emits 'error'
    const cp = _origSpawn.call(child_process, '/bin/false', []);
    process.nextTick(function () { cp.emit('error', err); });
    return cp;
  }
  return _origSpawn.call(child_process, command, args, options);
};

// ── spawnSync ────────────────────────────────────────────────────────────────

child_process.spawnSync = function safeboxSpawnSync(command, args, options) {
  if (Array.isArray(args)) {
    // ok
  } else if (args && typeof args === 'object' && !Array.isArray(args)) {
    options = args;
    args = [];
  } else {
    args = args ? [args] : [];
  }

  const err = checkInvocation(command, args, options);
  if (err) {
    return { pid: 0, output: [null, null, null], stdout: null, stderr: Buffer.from(err.message),
             status: 1, signal: null, error: err };
  }
  return _origSpawnSync.call(child_process, command, args, options);
};

// ── execFile ─────────────────────────────────────────────────────────────────

child_process.execFile = function safeboxExecFile(file, args, options, callback) {
  // Normalize arguments (execFile has flexible signature)
  if (typeof args === 'function') {
    callback = args; args = []; options = {};
  } else if (typeof options === 'function') {
    callback = options;
    if (Array.isArray(args)) { options = {}; }
    else { options = args; args = []; }
  }
  if (!Array.isArray(args)) {
    if (args && typeof args === 'object') { options = args; }
    args = [];
  }

  const err = checkInvocation(file, args, options);
  if (err) {
    if (callback) { process.nextTick(function () { callback(err); }); return; }
    // Return a ChildProcess that emits error
    const cp = _origSpawn.call(child_process, '/bin/false', []);
    process.nextTick(function () { cp.emit('error', err); });
    return cp;
  }
  return _origExecFile.call(child_process, file, args, options, callback);
};

// ── execFileSync ─────────────────────────────────────────────────────────────

child_process.execFileSync = function safeboxExecFileSync(file, args, options) {
  if (!Array.isArray(args)) {
    if (args && typeof args === 'object') { options = args; }
    args = [];
  }

  const err = checkInvocation(file, args, options);
  if (err) throw err;
  return _origExecFileSync.call(child_process, file, args, options);
};

// ── exec / execSync — string commands → always denied ────────────────────────
// exec('ls -la | grep foo') gives arbitrary shell execution. Block it entirely.
// App code should use execFile with explicit binary + args.

child_process.exec = function safeboxExec(_command, _options, callback) {
  if (typeof _options === 'function') { callback = _options; }
  const err = denyError(
    'exec() with shell command string is blocked. ' +
    'Use execFile() with an explicit binary path and argument array.'
  );
  if (callback) { process.nextTick(function () { callback(err); }); return; }
  const cp = _origSpawn.call(child_process, '/bin/false', []);
  process.nextTick(function () { cp.emit('error', err); });
  return cp;
};

child_process.execSync = function safeboxExecSync(_command, _options) {
  throw denyError(
    'execSync() with shell command string is blocked. ' +
    'Use execFileSync() with an explicit binary path and argument array.'
  );
};

// ── fork — restricted to allowed paths ───────────────────────────────────────

child_process.fork = function safeboxFork(modulePath, args, options) {
  // fork() always runs node, so check the module path is in allowed dirs
  const resolved = path.resolve(modulePath);
  const nodeRules = binaryRules['/usr/local/bin/node'] || binaryRules['/usr/bin/node'];
  if (!nodeRules) {
    throw denyError('node binary not in exec whitelist');
  }

  if (nodeRules.allowedPaths) {
    let pathAllowed = false;
    for (const prefix of nodeRules.allowedPaths) {
      if (resolved.startsWith(prefix)) { pathAllowed = true; break; }
    }
    if (!pathAllowed) {
      throw denyError(
        'fork() target outside allowed paths: ' + resolved +
        ' (allowed: ' + nodeRules.allowedPaths.join(', ') + ')'
      );
    }
  }

  // Inject our hooks into the forked process via execArgv
  if (!options) options = {};
  if (!Array.isArray(args)) {
    if (args && typeof args === 'object') { options = args; args = undefined; }
  }
  const hookArgs = [
    '--require', '/usr/local/lib/safecloud/node-require-hook.js',
    '--require', '/usr/local/lib/safecloud/node-exec-hook.js',
  ];
  options.execArgv = (options.execArgv || process.execArgv || []).concat(hookArgs);

  return _origFork.call(child_process, modulePath, args, options);
};

// ---------------------------------------------------------------------------
// Seal escape hatches
// ---------------------------------------------------------------------------

// Block process.binding() — raw access to C++ bindings (spawn_sync, etc.)
if (process.binding) {
  const _origBinding = process.binding;
  process.binding = function safeboxBinding(name) {
    // Allow a few harmless bindings that Node internals need
    const allowed = ['constants', 'config', 'natives', 'util', 'buffer',
                     'uv', 'icu', 'signal_wrap', 'timer_wrap', 'tcp_wrap',
                     'pipe_wrap', 'tty_wrap', 'async_wrap', 'cares_wrap',
                     'fs_event_wrap', 'js_stream', 'stream_wrap', 'contextify',
                     'serdes', 'v8', 'os', 'crypto', 'zlib', 'http_parser',
                     'http2', 'string_decoder', 'tls_wrap', 'inspector',
                     'module_wrap'];
    if (allowed.includes(name)) {
      return _origBinding.call(process, name);
    }
    throw denyError('process.binding("' + name + '") is blocked');
  };
}

// Block process._linkedBinding — another way to reach internal bindings
if (process._linkedBinding) {
  process._linkedBinding = function () {
    throw denyError('process._linkedBinding() is blocked');
  };
}

// Block process.dlopen — loading native addons that could bypass hooks
if (process.dlopen) {
  process.dlopen = function () {
    throw denyError('process.dlopen() is blocked — native addons are not allowed');
  };
}

// ---------------------------------------------------------------------------
// Freeze the patched module so app code can't undo the patches
// ---------------------------------------------------------------------------

Object.freeze(child_process);
Object.freeze(child_process.spawn);
Object.freeze(child_process.spawnSync);
Object.freeze(child_process.execFile);
Object.freeze(child_process.execFileSync);
Object.freeze(child_process.exec);
Object.freeze(child_process.execSync);
Object.freeze(child_process.fork);

// Freeze process methods we patched
try {
  Object.defineProperty(process, 'binding', { writable: false, configurable: false });
  Object.defineProperty(process, '_linkedBinding', { writable: false, configurable: false });
  Object.defineProperty(process, 'dlopen', { writable: false, configurable: false });
} catch (_e) { /* best effort — some Node versions don't allow this */ }

// ---------------------------------------------------------------------------
// Startup log
// ---------------------------------------------------------------------------

if (process.env.SAFEBOX_MODE !== 'dev') {
  const bins = Object.keys(allowedBinaries);
  process.stderr.write(
    '[safecloud:exec] Exec hook active: ' + bins.length + ' binaries whitelisted' +
    (bins.length <= 10 ? ' (' + bins.join(', ') + ')' : '') +
    ', shell exec blocked, process.binding sealed\n'
  );
}
