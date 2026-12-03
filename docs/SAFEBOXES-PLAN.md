# Safeboxes Plan

A Safebox is a gVisor-isolated VM with a dm-verity root, TPM-sealed keys, and zero direct internet access. Different Safeboxes contain different things. The separation between them is the security architecture — each Safebox type has a single responsibility, and compromise of one does not give access to the others.

## Safebox Types

### Org Safebox

The inner box. Ephemeral code and compute. Web applications (PHP, Node.js), ML inference, automation workflows, and third-party plugins run here in gVisor containers. Tiny EBS volume — just enough for the read-only root and a small tmpfs scratch area. Zero direct egress. If compromised, the attacker gets compute but no data access. All database queries, file reads, and outbound API calls go through proxies on the Executor. The attacker cannot connect to MySQL or PostgreSQL locally because the database is not on this VM.

### Executor

The outer box. The trust anchor. Frozen NixOS image, dm-verity root, TPM-sealed keys, no SSH, no shell, no cloud agents. Contains:

- **Governance** — M-of-N pipeline, Software Signer (required co-signer), Panel (per-org Qbix app)
- **Credentials** — encrypted credential storage, bearer token mappings, auth-rewriting proxy (swaps bearer tokens for real API keys at call time)
- **Egress proxy** — M-of-N governed domain allowlist, per-endpoint policies, SMTP/HTTP/API proxying
- **Protocol execution** — per-org U runtime containers for governed multi-step workflows
- **Query proxy** — intercepts every SQL connection from the Org Safebox. Call-site index verification, DDL blocking, row rate limits, behavioral anomaly detection, auto-suspension
- **File proxy** — intercepts every file read/write from the Org Safebox. Read velocity limits, file type restrictions, path prefix ACLs

By default, the Executor also hosts the **database** (MySQL, PostgreSQL) and **file storage** (uploads, user data) on its EBS volumes. This is sufficient for most deployments because the Executor is the hardest thing to compromise in the entire stack.

### Database Safebox (optional, high-security)

For regulated deployments (financial, healthcare), the database and file storage can be separated onto a dedicated Safebox. The query proxy and file proxy move here. Zero egress — talks only to the Executor. Its own dm-verity root, its own TPM-sealed keys. Even if the Executor were compromised, the attacker still cannot access the data directly.

This is a deployment configuration, not an architectural difference. The proxy code is identical. The Terraform module has a flag for it.

### Model Safebox (optional, dedicated inference)

For orgs running large models (70B+ LLMs, video generation) that need dedicated GPU allocation, a separate Safebox can host model runners exclusively. The Org Safebox sends inference requests through the Executor's Protocol dispatch; the Executor routes them to the Model Safebox over the private link. The Model Safebox has no database access, no credentials, no egress — it receives prompts and returns completions.

This is useful when model weights are large (Pika H3 Flex is 210GB on disk, Wan 2.2 A14B needs H100 80GB) and the Org Safebox's GPU should not be shared with app compute. It also provides isolation between model inference and application code — a compromised app cannot access model weights or intermediate activations.

### Hot-Cache Safebox (optional, shared models)

For multi-tenant deployments where many orgs use the same popular models (LLaMA, Qwen, Wan), a shared Model Safebox can serve inference for multiple orgs. The Executor routes requests from different orgs to the same model runner, with per-org isolation enforced at the Protocol level (separate contexts, separate KV caches, no cross-org data leakage). The Hot-Cache Safebox is provisioned by the operator, not by individual orgs, and its models are pre-loaded from Safecloud.

## How They Compose

The minimum deployment is two Safeboxes: one Org Safebox and one Executor. Everything else is optional.

| Deployment | Safeboxes | Use case |
|---|---|---|
| Standard | Org + Executor (with DB) | Most apps. Database on Executor behind query proxy. |
| High-security | Org + Executor + Database | Regulated industries. Database on separate VM. |
| GPU-heavy | Org + Executor + Model | Large model inference isolated from app compute. |
| Multi-tenant | Org × N + Executor + Hot-Cache | Shared model runners across orgs. |
| Full | Org + Executor + Database + Model | Maximum separation. Each concern on its own VM. |

The Executor is always present. It is the trust anchor, the governance authority, and the only Safebox with governed egress. Every other Safebox talks only to the Executor (or, for the Database Safebox, also accepts connections from the Org Safebox through the query proxy).

## Governed Proxies

Every path from the Org Safebox to the outside world goes through a proxy on the Executor (or the Database Safebox, in high-security deployments). The app does not know it is proxied. Legacy PHP and Node.js apps run without code changes.

- **Query proxy** — intercepts every SQL connection. Enforces DDL blocking, row rate limits, table ACLs, column access patterns, call-site index verification, and anomaly suspension. When a trigger fires, the proxy suspends database access and requires M-of-N governance to resume.
- **File proxy** — intercepts every file read and write. Enforces read velocity limits, file type restrictions, path prefix ACLs, and anomaly detection.
- **Auth-rewriting proxy** — swaps bearer tokens for real credentials at call time (Telegram, Facebook, Stripe, SMTP, Web3, generic HTTPS). The app never sees API keys.
- **Egress proxy** — filters outbound HTTP/SMTP/API calls against the M-of-N governed domain allowlist. Per-endpoint policies: rate limits, payload size limits, allowed methods, body schemas.

## Two-Party Credential Decryption

Credentials on the Executor are encrypted with a per-org key derived via HKDF from a TPM-sealed master seed. If the Executor is compromised, the attacker has the master seed in `safebox-keyd`'s memory and can derive every org's key. The two-party split eliminates this: the Executor cannot decrypt any credential on its own.

### Key Split

At provision time, each org's credential encryption key is derived from two shares:

- **Executor share** — derived by `safebox-keyd` from the TPM-sealed master seed via `HKDF(master, "safebox-org-<orgId>-executor-v1")`. Lives in `safebox-keyd`'s memory on the Executor. Never leaves the Executor.
- **Org share** — derived on the Org Safebox from its own TPM-sealed seed via `HKDF(orgSeed, "safebox-org-<orgId>-share-v1")`. Lives in the Org Safebox's System Component memory. Never leaves the Org Safebox except over the private link, per-request, in an HMAC-authenticated envelope.

The per-org credential key is `HKDF(executorShare || orgShare, "safebox-credential-key-v1")`. Neither share alone can derive it.

### Per-Request Flow

The auth-rewriting proxy on the Executor is already in the path for every outbound call — the Org Safebox's nftables OUTPUT chain drops all traffic except to the Executor's private IP. When the app calls `$smtp->send()` or `file_get_contents('https://api.telegram.org/...')`, it hits the Executor's proxy (the only allowed destination). No new interception layer is needed.

When the proxy sees a bearer token and needs to swap it for a real credential:

1. The proxy requests the org share from the Org Safebox over the existing HMAC-authenticated private link.
2. The Org Safebox's System Component verifies the HMAC, checks the request is from its paired Executor, and returns the share.
3. The Executor combines both shares, derives the credential key, decrypts the `.enc` file, makes the outbound API call (SMTP, HTTPS, Web3, whatever protocol), and wipes the combined key, the credential key, and the plaintext credential from memory.

The combined key exists in Executor memory for microseconds — one HKDF derivation + one AES-GCM decryption + one outbound call. It is not cached between requests. The round-trip to the Org Safebox adds sub-millisecond latency (same VPC, private link).

### What Each Compromise Gets

| Attacker position | What they have | What they can decrypt |
|---|---|---|
| Root on Org Safebox only | Org share (one half) | Nothing — no access to .enc files or executor share |
| Root on Executor only | Executor share + encrypted .enc files | Nothing — cannot derive credential key without org share |
| Root on both | Both shares | Everything for that org (but this requires two separate gVisor escapes on two separate VMs) |

### Why Not Cache the Combined Key

Caching the combined key for the session would eliminate the per-request round-trip latency but would bring the security back to the current single-party model — a compromised Executor holds the full key in memory for the uptime duration. The round-trip adds latency to every credential-using API call (one private-link hop, sub-millisecond on the same VPC), but the credential plaintext window drops from "process lifetime" to "one API call."

### Backward Compatibility

The split is transparent to the app. The app still uses bearer tokens in `app.json`. The auth-rewriting proxy still swaps them. The only change is that the proxy now makes one round-trip to the Org Safebox before each decryption. Existing `.enc` files need re-encryption with the split-derived key during migration, which is an M-of-N governed operation (`credential_rekey` proposal type).

## Parameterized Open Enforcement

The monitoring algorithm is open source. The instance-specific parameters are closed. This creates an asymmetric detection advantage analogous to public-key cryptography: knowing the algorithm does not help you invert the detection.

**Public (in the repo):**

- Categories we monitor: "row velocity," "column access patterns," "cold-range access," "coverage detection"
- Formulas: threshold = baseline × k
- Mechanism: "Lindy heuristic flags access to cold data"

**Private (in proxy memory on the Data Safebox):**

- The actual k values, drawn from [k_min, k_max] at startup
- The baseline models, learned per-app during a training period
- The heat map of row-range access recency (which data is "cold")
- The training period length, randomized between 3 and 7 days

The attacker can read the open-source code and know that row velocity is monitored with formula baseline × k. They cannot know k. They cannot know the baseline. They cannot know which row ranges the proxy considers "cold." They must assume the worst case for every parameter — stay below baseline × k_min for every trigger, avoid cold data entirely — which forces their exfiltration to near-normal speed while they can only extract data the app already serves to legitimate users.

## The 20 Mechanical Triggers

### On the Data Safebox — Query Proxy (out of attacker's reach)

1. **Row velocity** — SELECT returning more than N rows per minute from a table that normally returns fewer than 10. Threshold is per-table, learned from baseline, randomized multiplier.
2. **Full table scans** — SELECT without WHERE clause on tables above N rows.
3. **Column access pattern** — reading columns that this app handler has never read before (e.g., an SSN column accessed by a handler that normally reads only name/email).
4. **DDL attempt** — DROP, ALTER, CREATE, or TRUNCATE statement hits the proxy. Already blocked, but the attempt itself is a signal.
5. **Cross-tenant query** — query references a tenant ID different from the authenticated session's tenant.
6. **Write-after-read-only** — a table that has been read-only for 30+ days suddenly gets INSERTs or UPDATEs.
7. **Bulk export pattern** — SELECT with LIMIT increasing sequentially (LIMIT 0,1000 then LIMIT 1000,1000 then LIMIT 2000,1000). Classic pagination-based extraction.

### On the Data Safebox — File Proxy (out of attacker's reach)

8. **File read velocity** — reading more than N files per second from the uploads directory.
9. **File type anomaly** — reading file types the app has never read before (.sql, .env, .key, .pem from the uploads directory).
10. **Write to unexpected path** — file write to a path prefix the app has not written to in its baseline period.
11. **Large file read** — single file read above N MB that the app does not normally do.

### On the Executor — Network and Protocol Monitoring (out of attacker's reach)

12. **Egress burst** — sudden spike in outbound API calls through the auth-rewriting proxy.
13. **New endpoint** — Protocol call to a URL path the app has never called before.
14. **Payload size anomaly** — request body to an external API significantly larger than baseline (possible data exfiltration in the request body).
15. **Error rate spike** — sudden increase in 4xx/5xx responses from the app, suggesting probing or exploitation attempts.
16. **SMTP anomaly** — email to recipients outside the app's normal domain set, or bulk email above baseline rate.

### On the App Safebox — gVisor Sentry (outside the container, attacker can't reach)

17. **Blocked syscall attempt** — seccomp rejects a syscall. The attempt is the signal, not the success.
18. **Exec hook rejection** — the Node.js exec hook blocks a process spawn. The binary name and arguments are logged.
19. **PHP disable_functions hit** — PHP engine logs an attempt to call a disabled function. The function name and call stack are captured.
20. **TTY/PTY open attempt** — `openat()` on `/dev/tty`, `/dev/pts/*`, or any PTY device. gVisor's Sentry sees this before it reaches the kernel.

### Why Most Triggers Don't Need to Be Inside the Box

Triggers 1–11 run on the Data Safebox's proxies. The attacker compromised the App Safebox — they cannot reach the Data Safebox's proxy code. The proxy is a separate VM with its own dm-verity root.

Triggers 12–16 run on the Executor. Same situation — separate VM, unreachable from the App Safebox.

Triggers 17–20 run in gVisor's Sentry, which is outside the sandbox. The attacker inside the container cannot modify the Sentry — that is the gVisor isolation boundary. The Sentry logs rejections to the host's journal, which the System Component on the App Safebox forwards to the Executor.

### Open Categories, Closed Thresholds

The categories of monitoring (what we watch for) can be published in the open-source repo. Publishing "we monitor row velocity" is like publishing "banks monitor for unusual transactions." It does not help the attacker because:

- The thresholds are closed. The attacker knows we monitor row velocity but not whether the limit is 100/min or 10,000/min. The thresholds are in the proxy config on the Data Safebox — a separate VM the attacker cannot read.
- The baselines are per-app. The proxy learns what "normal" looks like for each app during a training period. The attacker does not know what the proxy considers normal for this specific app.
- Avoidance is itself detectable. An attacker reading 99 rows per minute because they guess the limit is 100 is reading data much slower than an automated dump. The extraction takes days. The anomalous pattern (steady 99 rows/min from a handler that normally does 5) is itself a trigger.

## Behavioral Anomaly Detection (Replacing Canaries)

Database canaries (fake rows and columns injected into real tables) are problematic in practice. Dense canaries (every 10 rows) pollute the app's interface with fake data — fake users show up in admin panels, fake posts appear in feeds. Sparse canaries (one honeypot table) mean the attacker vacuums 95% of real data before maybe hitting one. And the proxy cannot distinguish "normal query that should have canaries stripped" from "attacker query that should trigger on canary access" — both are SQL statements arriving over the same connection.

The stronger approach is behavioral anomaly detection: signals computed from the query stream that require no injected data and catch the vacuum pattern directly.

### The Lindy Heuristic

Data has a temperature. Rows accessed yesterday are likely to be accessed today. Rows not accessed in 90 days are unlikely to be accessed today. An attacker vacuuming data reads cold rows — rows the app has not touched in months.

The proxy tracks last-access time per row range (not per individual row — that is too much state; per page or per ID range bucketed into configurable intervals). When a query touches a range that has been cold for N days, the access is flagged. A handful of cold-range hits is normal (a user logs in after 6 months). A systematic sweep through cold ranges is a vacuum.

The Lindy heuristic has a self-reinforcing property: avoidance is itself limiting. An attacker who knows about the cold-range trigger and limits themselves to only "warm" data is exfiltrating data the app already recently served to legitimate users — data that is already exposed through the app's normal interface. The sensitive stuff — old records, rarely-accessed accounts, historical transactions — is exactly the cold data the trigger protects.

### Coverage Detection

Normal app access is sparse. A user reads their own streams, their friends' streams, maybe a few public ones. An attacker reads ALL streams. The proxy tracks what fraction of a table's rows have been read by a single session or IP within a time window. Normal: less than 1% of the users table per session. Vacuum: 5%, 10%, heading toward 100%. Any session reading more than a few percent of a large table is anomalous regardless of the rate.

### Relation-Unlinked Access

For apps built on the Streams plugin, the relation graph is the access model. Normal access follows relations: a user loads their dashboard, which reads streams they are subscribed to (via relations), which loads participants (more relations). The access pattern traces a path through the relation graph.

An attacker vacuuming data reads streams sequentially — by publisherId, by streamName, by table offset — regardless of relations. The proxy tracks which publisherId/streamName pairs a session has legitimately accessed through relation lookups. A query that reads a stream with no relation path from any previously-accessed stream is "unlinked." A few unlinked reads happen (direct URL, search result). A systematic pattern of unlinked reads is exploration.

This trigger is Streams-aware and optional — it applies to apps that use the Streams plugin's relation model. For generic PHP apps, the other behavioral signals cover the same ground.

### Sequential Scan Detection

Normal access patterns have random-looking ID distributions — users click different things at different times. An attacker paginating through a table has monotonically increasing offsets or IDs. The proxy checks whether the row IDs in a session's queries are suspiciously sequential or whether OFFSET/LIMIT values are incrementing in a regular pattern.

### Access Breadth vs Depth

Normal users access many columns of few rows (load a profile with all its fields). Attackers access few columns of many rows (extract all emails from the entire users table). The proxy tracks the columns-per-query vs rows-per-query ratio for each session. A sudden shift toward "few columns, many rows" is an exfiltration pattern.

### Why Behavioral Signals Beat Canaries

These signals are all computable from the query stream without touching the data itself. No fake rows, no fake columns, no risk of polluting the app's UI. The proxy watches the access pattern and compares it to the baseline. The attacker cannot avoid all five signals simultaneously while also extracting meaningful data — coverage detection catches breadth, Lindy catches depth into cold data, sequential scan catches systematic pagination, relation-unlinked catches exploration, and breadth-vs-depth catches column harvesting.

## Call-Site Index Enforcement

The strongest proxy-level control. Instead of watching query patterns after the fact, the proxy knows in advance exactly which code paths are allowed to make which queries.

### How It Works

At deploy time, the proxy's static analyzer walks the PHP codebase (AST parse) and enumerates every call site that touches the database — every `$pdo->query()`, `$pdo->prepare()`, `$stmt->execute()`, every `Db::connect()->select()` in the Qbix Db plugin. Each call site (file:line) gets a unique integer index. The result is a call-site map:

```
index 0   → Users/handler.php:42    → SELECT id,name,email FROM users WHERE id=?
index 1   → Users/handler.php:87    → UPDATE users SET name=? WHERE id=?
index 2   → Streams/fetch.php:118   → SELECT * FROM streams WHERE publisherId=? AND name=?
...
index 347 → (end of enumeration)
```

At runtime, every query arrives at the proxy tagged with its call-site index. The proxy checks three things:

- **Is the index valid?** An index ≥ 348 or missing means the query came from code the analyzer did not see — injected code, eval, a deserialization chain. Instant flag.
- **Does the query shape match?** Index 0 should be a SELECT on the users table reading {id, name, email}. If it's reading {id, name, email, password_hash, ssn}, that's a shape mismatch even though the call site is legitimate.
- **Is the rate normal?** Index 2 normally fires 5 times per request. If it's firing 500 times per second, something is driving it in a loop it was not designed for.

### SQL Comment Tunneling

The call-site index is tunneled through the MySQL and PostgreSQL wire protocols as a SQL comment:

```sql
/* _sb:42 */ SELECT id, name, email FROM users WHERE id = ?
```

Both MySQL and PostgreSQL parsers strip comments before execution. The proxy reads the comment, strips it before forwarding to the database, and uses the index for enforcement. No protocol modification, no extra round trips, no database server changes. Works with every client library (PDO, mysqli, node-postgres, node-mysql2).

### PHP Injection

A PDO/mysqli wrapper loaded via `auto_prepend_file` on the read-only root (same mechanism as the Node.js exec hook):

1. Wraps PDO and PDOStatement (or mysqli and mysqli_stmt)
2. On every `query()`, `prepare()`, or `execute()`, calls `debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 10)` to get the call stack
3. Looks up the calling file:line in the precomputed call-site map loaded from `/etc/safebox/callsite-map.php` on the read-only root
4. Prepends `/* _sb:INDEX */` to the SQL string
5. If the file:line is not in the map (injected code), uses index `-1` — the proxy knows this means "unknown call site"

For the Qbix platform, the Db plugin already wraps all database access. The index injection goes into `Db::query()` as a one-line comment prepend.

### Ruby/ActiveRecord Injection

A Rack middleware and ActiveRecord adapter for Rails apps (Discourse, Mastodon, Redmine, custom Rails apps). The mechanism is the same as PHP, adapted to Ruby's runtime:

1. A Railtie initializer loads the call-site map from `/etc/safebox/callsite-map.json` on the read-only root.
2. An ActiveRecord `StatementInvalidator` subscriber hooks every SQL execution. On each query, it calls `caller_locations(1, 15)` to get the Ruby call stack.
3. Looks up the calling file:line in the call-site map.
4. Prepends `/* _sb:INDEX */` to the SQL string via an Arel visitor or connection adapter monkey-patch.
5. Unknown call sites (not in the map) get index `-1`.

The static analyzer walks the Ruby AST using `parser` gem or tree-sitter-ruby, enumerating every ActiveRecord call site: `.where()`, `.find()`, `.pluck()`, `.execute()`, `.select_all()`, raw SQL via `connection.execute()`, and Arel. Each call site (file:line) gets a unique integer index. The resulting map is generated at deploy time and placed on the read-only root.

Rails apps that use a single ORM (ActiveRecord) are well-suited to this approach because all database access flows through one interface. Applications that also use raw `PG::Connection` or `Sequel` need additional hooks for those libraries.

### M-of-N Deployment Verification

This is the critical piece. The call-site map is derived from the deployed code. When new code is deployed:

1. The deployment is an M-of-N governance proposal (`patch_deploy` type). The Software Signer verifies structural invariants and co-signs.
2. The proxy on the Data Safebox receives the signed deployment notification through the Executor.
3. The proxy re-runs its static analyzer on the new code (mounted read-only), generates a new call-site map.
4. The proxy verifies the M-of-N signature on the deployment before accepting the new map.
5. The old map is replaced atomically. Queries arriving during the transition get a brief grace period.

If an attacker deploys code without M-of-N governance (they cannot — the deployment path goes through the Executor, and the proxy only accepts M-of-N signed deployments), the call-site map does not update. Their injected code has no valid index. Every query from it is flagged.

### What the Attacker Faces

The attacker achieves RCE on the App Safebox. They try to query the database:

1. **They inject raw SQL** — no call-site index or index -1. Proxy flags it instantly.
2. **They call a legitimate function** — it has a valid index, but the query shape or volume does not match the model for that index. Proxy flags the shape mismatch.
3. **They modify function arguments to change the query** — the index is correct, but the WHERE clause or selected columns differ from what that call site normally produces. Proxy flags it.
4. **They replay exactly what the legitimate function does** — same index, same query shape, same columns, normal rate. They get the same data the app normally serves to users. No exfiltration of anything the app does not already expose through its interface.

Option 4 is the bind. The call-site index reduces the attacker's remaining action space to: invoke existing code paths with their existing query shapes at their normal rates. Which is equivalent to using the app as a normal user.

### Standalone Paper Potential

The call-site index proxy is a contribution independent of Safebox. Any hosting provider can deploy a SQL proxy that:

1. Statically analyzes the application code at deploy time
2. Assigns indexes to every database call site
3. Injects the index via SQL comments (auto_prepend_file for PHP, --require for Node.js)
4. Enforces a (call_site → allowed_query_shape) allowlist at the proxy

This works without gVisor, without the three-box architecture, without M-of-N governance. The three-box architecture makes the proxy harder to bypass (it's on a separate VM), and M-of-N governance protects the call-site map from unauthorized updates. But the core mechanism — static call-site enumeration + SQL comment tunneling + proxy-enforced allowlist — stands alone as a novel database security primitive.

## Randomized Thresholds

Each trigger's threshold multiplier k is drawn uniformly from [k_min, k_max] at startup:

- k lives only in proxy memory on the Data Safebox — never written to disk, never exposed via any API, never logged.
- The attacker must stay below `baseline × k_min` to guarantee avoiding the trigger, because they cannot observe k.
- For example, if k_min = 2 and k_max = 8, and the app's baseline row velocity for the users table is 10 rows/min, the actual trigger threshold is somewhere between 20 and 80 rows/min. The attacker must stay below 20/min to be safe.
- At 20 rows/min minus the 10 rows/min of normal traffic, the attacker gets 10 extra rows per minute. For a 100,000-row table, exfiltration takes 10,000 minutes (nearly 7 days). The vulnerability will be patched long before that.

## Self-Patching Flow

1. **Trigger fires** on the Data Safebox or the Executor.
2. **Database/file access suspended** — the query proxy returns errors for all queries from the compromised app handler. The app returns 503 with a maintenance page. Other apps on the same Data Safebox are unaffected.
3. **Structured report generated:**

```json
{
  "trigger": "row_velocity",
  "org": "alpha",
  "table": "users",
  "column": "ssn",
  "baseline": 5,
  "observed": 847,
  "handler": "/api/users/export",
  "request": "GET /api/users/export?page=1&limit=1000",
  "callStack": "Users/export.php:42 → Streams/fetch.php:118 → ...",
  "action": "suspended",
  "resumeRequires": "M-of-N governance claim"
}
```

4. **Grokers safebot** on the Executor reads the app code (mounted read-only from the App Safebox's dm-verity root), traces the vulnerable handler path, and identifies the vulnerability (missing pagination cap, missing ACL check, exposed debug endpoint).
5. **Generates a patch** — could be as simple as adding a `LIMIT` cap, adding an authentication check, or removing an exposed endpoint.
6. **For the tenant's own code:** the patch is submitted as an M-of-N governance proposal. Auditors review the patch in the Panel, sign it, and the fixed code deploys to the App Safebox. The Data Safebox resumes database access for the patched handler.
7. **For upstream framework code:** the Grokers safebot forks the framework repo, applies the patch, and opens a PR with a sanitized incident analysis (vulnerability class and fix, no tenant data). The PR commit message includes "Detected by Safebox monitoring."
8. **App unavailable during this window** — this is the correct tradeoff. Availability loss versus data loss. The app was down; the data was not exfiltrated.

## Commodity Hosting Product

The Safebox architecture enables hardened hosting for existing applications across multiple runtime stacks. The app runs without code changes. The Safebox hardens it from the outside.

### Supported Runtimes

| Runtime | Call-Site Injection | Static Analyzer | ORM Hook | Status |
|---|---|---|---|---|
| PHP (Qbix, WordPress, Laravel) | `auto_prepend_file` wrapping PDO/mysqli | PHP AST via `php-parser` | `Db::query()` or PDO wrapper | Designed |
| Node.js (Express, Fastify, custom) | `--require` hook | JS AST via tree-sitter-javascript | Query builder wrapper | Designed |
| Ruby (Rails: Discourse, Mastodon, Redmine, GitLab) | Railtie initializer + ActiveRecord subscriber | Ruby AST via `parser` gem or tree-sitter-ruby | ActiveRecord adapter | Designed |
| Python (Django, Flask) | `sitecustomize.py` or `usercustomize.py` wrapping DB-API 2.0 | Python AST via `ast` module or tree-sitter-python | Django ORM / SQLAlchemy hook | Planned |
| Java (Spring Boot) | JDBC driver wrapper via `-javaagent` | Java AST via tree-sitter-java | Hibernate/JPA interceptor | Planned |

Each runtime gets: gVisor isolation, query proxy behavioral detection, file proxy, governed egress, sentinel host monitoring, two-party credential split, incident response, and self-patching. The call-site index is the strongest per-runtime control. Without it, the behavioral anomaly signals still catch vacuuming patterns.

### How an Existing App Gets Wired Up

The app ships as a Docker image (most already do). The Safebox wraps it:

1. The Docker image runs inside a gVisor container on the Org Safebox. `icc: false`, `no-new-privileges`, seccomp profile, per-org cgroup, per-org network namespace.
2. The database connection string in the app's config points to the query proxy's address (injected via environment variable or config file mount). The app thinks it's talking to PostgreSQL or MySQL directly. The query proxy intercepts every query on the Executor.
3. File uploads go through the file proxy. The app writes to a local mount that is actually an NFS share served by the Executor's file proxy.
4. Outbound API calls (SMTP, HTTP, Web3) go through the egress proxy. The app's config has bearer tokens; the auth-rewriting proxy swaps them for real credentials.
5. The call-site injector is loaded via the runtime's preload mechanism (`auto_prepend_file`, `--require`, Railtie, `sitecustomize.py`, `-javaagent`). This is a read-only file on the dm-verity root — the app cannot modify or disable it.
6. The static analyzer runs at deploy time (M-of-N governed), generates the call-site map, and places it on the read-only root.

No code changes in the app. The database connection string, the file mount, and the preload injector are infrastructure-level configuration.

### Rails Apps Specifically

Rails apps (Discourse, Mastodon, Redmine) run as Docker images with Ruby, Puma/Unicorn, and often Redis + Sidekiq for background jobs. The wiring:

- **PostgreSQL** → query proxy on the Executor. `DATABASE_URL` environment variable points to the proxy.
- **Redis** → runs inside the same gVisor container. It holds only session cache and job queues, no credentials. An attacker with RCE can read the Redis cache but gets only session tokens for that one org.
- **Sidekiq** → runs inside the same container. Background jobs go through the same query proxy and egress proxy as foreground requests.
- **File uploads** → file proxy on the Executor. `DISCOURSE_UPLOAD_PATH` or equivalent points to the proxied mount.
- **Email** → SMTP proxy on the Executor. `DISCOURSE_SMTP_ADDRESS` points to the proxy, which does auth-rewriting.

Discourse has about 300 CVEs through 2026, including RCE via PDF upload processing, SQL injection through Data Explorer, and multiple privilege escalation bugs. The Safebox does not prevent these vulnerabilities from being exploited. It limits what the attacker can do after exploitation: no credentials, no lateral movement, no direct database access, behavioral detection on every query, and sentinel alerts on unexpected processes.

### The Pitch

- Your current host restores from backup after you get hacked. Safebox detects the compromise in minutes, suspends the vulnerable handler, and generates a patch.
- Each upstream PR submitted by the Grokers safebot is marketing. The commit history becomes a portfolio: "Safebox found 47 vulnerabilities across 12 frameworks this quarter, all patched upstream."
- New apps should use SafeScript (provably safe computation). Existing apps get hardened commodity hosting. Migration path: start with commodity hosting for the legacy app, build new features in SafeScript, gradually replace legacy handlers.

## Unified Governance Pipeline

All M-of-N operations flow through a single pipeline:

- `Panel_Governance::propose($type, $payload)` — creates a pending proposal with type and payload.
- `Panel_Governance::approve($proposalId, $signature)` — adds a signature from a human signer or the Software Signer.
- `Panel_Governance::execute($proposalId)` — fires when M signatures are collected (including the Software Signer's required co-signature).

**Proposal types:**

- `allowlist_change` — add or remove a domain from the egress allowlist
- `signer_change` — add or remove a governance signer
- `image_blessing` — approve a new dm-verity root hash
- `succession` — replace the outer system image (includes new Software Signer)
- `credential_rotate` — rotate a stored credential and update bearer mappings
- `trigger_resume` — resume a suspended database after a trigger fired
- `patch_deploy` — deploy a code patch to the App Safebox
- `monitoring_threshold_change` — update trigger parameters on the Data Safebox
- `notification_config` — change notification recipients, channels, or retention policy
- `log_retention_change` — change log rotation size or retention period
- `key_rotation` — rotate authority keys (auto-triggered on boot past offline threshold, or manual)
- `credential_rekey` — re-encrypt org credentials with split-derived key (migration to two-party decryption)

The Software Signer validates structural invariants for each proposal type before co-signing. The Panel UI shows pending proposals, collected signatures, and execution history.

## Automatic Key Rotation

Authority keys are Ed25519 keypairs generated inside the TEE and sealed to the TPM. To defend against harvest-now-decrypt-later attacks — where an adversary captures encrypted traffic or sealed blobs today, hoping a future quantum computer can crack the keys — the system supports automatic key rotation on reboot after a configurable offline threshold.

### How Rotation Works

1. The Safebox boots after being offline for longer than the configured threshold (e.g. 72 hours).
2. The System Component calls `authority-rotate.js`, which:
   - Reads the current ceremony record and loads old sealed keys
   - Generates fresh Ed25519 keypairs
   - Archives old keys (pub + sealed) to a timestamped directory
   - Signs an audit link (OCP claim) with the old key, recording the transition
   - Seals the new keys to the TPM
   - Requests a fresh Nitro attestation document binding the new public keys to the measured environment
   - Updates ceremony.json with the new keys, fresh PCRs, fresh image hash, and fresh attestation

### Trust Model: Attestation, Not Chains

Each set of keys stands on its own TEE attestation. Rotation is a mini-ceremony — the new keys get a fresh Nitro attestation document, just like the original keys did. Any verifier who trusts the TEE can verify the new keys directly from the attestation document. No chain of old-key signatures needs to be walked.

The old-key signature on the rotation record is an audit link, not a trust link. It proves the previous key holder authorized the transition, which is useful for forensics and compliance. But the trust anchor for the new keys is the fresh attestation, not the signature chain.

This eliminates the need to keep chains of keys end to end. If the old keys are lost or compromised, the new keys are still verifiable from their own attestation. An attacker who substitutes keys on a different machine cannot produce a valid Nitro attestation document from the original TEE.

### Grace Period

Old keys remain valid for a configurable grace period (default: 30 days) after rotation. This allows verifiers who have cached the old public keys to discover and adopt the new keys. The rotation claim's `exp` field covers the grace period.

### Offline Threshold Policy

The auto-rotation policy is configured in the Panel and stored in the org's governance config:

- `offlineThresholdHours` — how long the Safebox can be offline before auto-rotation triggers on next boot. Default: 0 (disabled). Reasonable values: 72 (3 days), 168 (1 week).
- `graceDays` — how many days old keys remain valid after rotation. Default: 30.
- `algorithm` — which algorithm to use for the rotation OCP claim signature. Default: `ed25519`. Options: `ed25519`, `ml-dsa-65`, `slh-dsa-shake-256f`.

### Crypto Agility

The rotation claim is a standard OCP claim, signed using the same crypto agility infrastructure as all other OCP claims (`PQClaim.js`). The rotation claim itself uses the Ed25519 ceremony key by default, but can optionally use ML-DSA-65 or SLH-DSA-SHAKE-256f for the signature. The new keys include the same algorithm types as the original ceremony (Ed25519 today, with PQ algorithms available as the key infrastructure evolves).

### Manual Rotation

Owners can trigger manual rotation through the Panel at any time (`Panel_Authority::rotate()`). The same rotation flow applies: sign with old key, generate new, archive old. Manual rotation is useful when a key compromise is suspected or when upgrading to stronger algorithms.

### API Endpoints

- `POST /authority/rotate` — triggers rotation (System Component, control socket only)
- `GET /authority/rotations` — lists rotation history with timestamps, reasons, and key hashes
- `Panel_Authority::rotate($options)` — Panel-side wrapper (requires Panel/owners)
- `Panel_Authority::rotations()` — Panel-side rotation history (owners, signers, auditors)
- `Panel_Authority::checkAutoRotate($policy)` — called on boot, triggers rotation if past threshold

## Logging and Notifications

### Trusted vs Untrusted Logs

Logs from the App Safebox are untrusted — the attacker has RCE there and could suppress, forge, or delete entries. Logs from the Executor's proxies are trusted — the attacker cannot reach the Executor to tamper with them. The logging architecture reflects this distinction.

**Trusted logs (generated on the Executor, tamper-proof):**

- **Query proxy log** — every SQL query: call-site index, table, columns selected, row count returned, query latency, session ID, timestamp. This is the primary forensic record for data access.
- **Egress proxy log** — every outbound HTTP/SMTP/API call: destination domain, URL path, bearer token used, HTTP method, payload size, response code, latency.
- **Governance log** — every proposal, approval, and execution: proposal type, payload hash, signer identities, timestamps, Software Signer validation result.
- **Credential log** — every bearer token usage, every credential rotation, every inject/reveal event, requesting user identity and IP.
- **Trigger log** — every trigger fire: the full structured report (trigger type, table, column, baseline, observed, handler, request, call stack, action taken).

**Untrusted logs (generated on the App Safebox, forwarded to Executor):**

- **Application logs** — PHP/Node error output, access logs. Forwarded to the Executor via the private link in an append-only stream. The Executor writes them to the org's log directory but marks them as untrusted. Useful for debugging, not reliable for security forensics.
- **gVisor Sentry logs** — blocked syscalls, exec hook rejections, disable_functions hits, TTY/PTY open attempts. These are more trustworthy than application logs because the Sentry runs outside the container on the App Safebox host, not inside the gVisor sandbox. The attacker inside the container cannot modify the Sentry's logging. The System Component on the App Safebox forwards these to the Executor via the private link.

### Storage

All logs are stored in the org's ZFS dataset on the Executor at `/safebox-pool/logs/<orgId>/`. Subdirectories: `query/`, `egress/`, `governance/`, `credentials/`, `triggers/`, `app/` (untrusted), `sentry/`.

Log files are append-only. The Executor process opens them with `O_APPEND` and the directory permissions prevent the log consumer from truncating or deleting. ZFS snapshots (hourly by default, configurable) provide point-in-time recovery — if an attacker somehow corrupted a log file, the previous snapshot preserves the original.

Log rotation is size-based (default: 100 MB per file, configurable via governance). Rotated logs are compressed and retained for a configurable period (default: 90 days). Retention policy changes are M-of-N governed.

### Notifications

Configurable per-org in the Panel's settings. When a trigger fires, the Executor can:

1. **Email notification** — sent through the Executor's own SMTP connection (the Executor has egress, the app does not). The email includes the structured JSON report as an attachment and a human-readable summary in the body. Recipients are configured in the Panel and governed by M-of-N.
2. **Webhook notification** — POST to a configured URL (must be on the egress allowlist) with the structured report as the JSON body. For integration with PagerDuty, Slack, OpsGenie, or custom incident response systems.
3. **Panel notification** — the trigger event appears in the Panel's Overview tab as a pending alert and in the Log tab as a log entry. The Panel uses the Streams plugin for real-time updates — signers see the alert immediately if they have the Panel open.

Notification configuration is an M-of-N governed change (`notification_config` proposal type). This prevents an attacker who somehow accessed the Panel from silently disabling notifications before triggering an exfiltration.

### What the Panel Log Tab Shows

The Panel's Log tab (already built) aggregates all trusted logs into a unified audit trail:

- Governance events: who proposed what, who signed, what was executed
- Credential events: which bearer tokens were used, when credentials were rotated
- Trigger events: which triggers fired, what the structured report said, whether the database was suspended, how it was resumed (which governance proposal)
- Egress events: which external APIs were called, by which bearer token, response codes
- Query events: available on demand (high-volume; the Log tab shows summaries and allows drill-down)

The Log tab is read-only for the Auditor role. Owners and Signers can see everything. Developers can see their own app's query and egress logs but not governance or credential events.

## Threat Model: Malicious Org

With SSH removed and only ports 80 and 443 open, the realistic attacker is a malicious org. It gets its own M-of-N auditors to approve containers that contain malicious code, then tries a gVisor zero-day to reach the host. It can repeat this: plant a sleeper, get caught, rescue its data, redeploy, and try again while it hunts for the next zero-day.

| Attacker position | What it has | What it does not have |
|---|---|---|
| Inside its own container | Whatever its capabilities can legitimately do; its own org's data as it flows through | Credential plaintext, other orgs' data, the master secret |
| Root on the workload box after a gVisor escape | Ability to plant files, kill processes, attempt to reach sibling containers on the same host | Credentials (they live on the Executor), the master secret (needs both shares), the sentinel's signing key (in process memory, never on disk), the ability to forge attestations |
| Repeated sleeper loop | Persistence inside its own container image across restores, if images are restored from its backups | Persistence across a rescue, because images are never restored from org backups (§Rescuer) |

The Executor and Org Safebox are separate machines with separate TPMs. Compromising the workload box does not expose credentials (two-party split). The lateral risk is to other orgs' containers on the same workload host, which the container hardening requirements address.

## Container Hardening Requirements

These must hold on every workload box. They separate "escaped gVisor" from "can read other orgs' containers."

- Each org container in its own network namespace, with no access to other containers' loopback.
- No shared volumes between org containers. The only channel out of a container is the defined IPC to the Executor.
- seccomp profile and `no-new-privileges` on every container, so an escape cannot trivially `ptrace` sibling processes.
- Each container in its own cgroup, so it can be frozen independently during incident response.
- Base images come from the platform registry. Org code is layered on top through the deployment pipeline, so the diff against the base image is always well defined.

## Sentinel

A small, purely mechanical process on every workload box. It contains no model.

### What It Watches on the Host

At first boot, before any org container starts, the sentinel records a baseline, signs it with its key, and keeps it in memory only.

- `/etc/ld.so.preload` and `/etc/ld.so.conf.d/` (inotify, alert immediately)
- `/etc/cron*`, `/etc/cron.d/`, `/var/spool/cron/`
- New SUID or SGID binaries
- `/etc/hosts`
- Listening sockets (`ss -tlnp`) compared to the baseline
- Outbound connections in `/proc/net/tcp` and `/proc/net/tcp6` to addresses outside the declared targets
- Hashes of the Node binary and of handler and plugin directories
- Unexpected shared libraries in `/proc/*/maps` of platform processes

### What It Watches in Containers

The sentinel does not normally care what is inside a container. It flags behavior that ordinary software (npm, composer) does not produce:

- New executables in paths outside the image's declared layout
- Processes outside the container's declared entrypoint tree
- Outbound connections to addresses outside the org's declared Protocol targets
- `ptrace` or other denied syscalls in the seccomp audit log
- Memory-mapped regions that do not match declared libraries

### Heartbeat

The sentinel generates a keypair at boot inside the attested environment. The private key is never written to disk, so an attacker with root on the filesystem cannot forge a heartbeat. Every minute it signs and sends to peer Safeboxes and to the Executor:

```json
{ "safeboxId": "...", "ts": 1764561600, "healthy": true, "alerts": [] }
```

Peers flag the box after 3 consecutive missed heartbeats. A single miss can be network noise; three minutes of silence cannot. When heartbeats stop, the Executor stops serving the box's orgs and the Org Safebox stops providing key shares. The operator M-of-N is notified.

### Alert First

When the sentinel detects something, it sends a signed alert before it does anything else. An attacker who kills it a moment later cannot recall an alert already in flight. An attacker who kills it first produces a heartbeat gap, which the heartbeat mechanism handles.

### Restart Endpoint

`POST /Safebox/sentinel/restart`, callable only by peer Safeboxes, authenticated with their keys. No-op if the sentinel is running. Rate-limited to once every 5 minutes, so an attacker cannot use repeated restarts to hide a dead period. Restarting the sentinel does not count as an all-clear.

## Inspector

The inspector answers privileged questions about a running Safebox without exposing its contents. It applies the Verifiable Property Disclosure method (provisional patent) to the Safebox's own state.

- Only the operator M-of-N can query it, and only through fixed, pre-registered prompts. Nobody types free-form questions, and there is no human review of the box outside this channel.
- Responses are rate-limited and limited to property assertions. "Is `/etc/ld.so.preload` empty?" is answered. A request for process memory is refused.
- Most checks are mechanical and return signed pass/fail results, the same as the sentinel's.
- An LLM is used only when a mechanical diff is non-empty and needs interpretation — deciding whether a new cron entry looks like a system entry or a persistence mechanism. The model, prompt and seed are pinned, so the operator can reproduce the transcript locally and compare it.
- The inspector runs with its own measurement, separate from the workload. An attacker must defeat both to make it lie.

## Container Incident Response

When the sentinel flags a container:

1. **Freeze.** The host freezes the container's cgroup. No process in it runs, no signal is delivered, and a sleeper gets no chance to clean up.
2. **Collect.** The host takes the container's filesystem diff against its base image. This is small, since it covers only what changed.
3. **Send.** The diff is encrypted and sent through Safecloud to a forensic Safebox — a Safebox on which the suspected org has no containers.
4. **Analyze.** The forensic Safebox runs a pinned model with a fixed prompt over the diff, asking whether any file looks like a rootkit, reverse shell, process injector, or persistence mechanism. It returns a signed verdict that includes the earliest modification time of any flagged file (the contamination timestamp).
5. **Clean verdict.** The container is unfrozen. The incident is logged and the org is placed under closer monitoring.
6. **Malicious verdict.** The container stays frozen. The org is suspended and the auditor keys that signed the deployment are blacklisted network-wide.

A file in the diff that contains a prompt injection can at worst cause a false negative. The forensic Safebox has no connection back to the workload box and holds nothing of the suspected org's beyond the diff.

This extends the self-patching flow: self-patching handles vulnerabilities in legitimate code (missing pagination cap, exposed debug endpoint). Container incident response handles deliberately malicious code planted by a rogue org.

## Fallback During Forensics

So that members see minimal downtime while an investigation runs, the org can keep serving from an earlier backup.

- Only **inspected** backups are eligible: backups that passed the forensic LLM check when they were taken. Orgs pay for per-backup inspection. An org without it stays down until the verdict.
- The fallback is the last inspected backup taken **before the contamination timestamp**, not simply the most recent one.
- The fallback runs in **restricted egress**: outbound traffic only to the org's declared Protocol targets, with tight rate limits. If the backup holds a sleeper the inspection missed, restricted egress narrows its options to declared channels, which are slow and logged.
- The fallback runs against the current database only if the schema versions match. If migrations ran in between, the fallback is refused rather than run broken.
- Database writes made after the contamination timestamp are flagged for review before they are trusted, at least for configuration-like tables (webhooks, URLs, templates), since the malicious code could have written poisoned rows.

If the verdict is clean, the org either fails back to the latest container or keeps running the fallback, as its admins choose.

## Sentinel-Conditioned Backups and Failover

- ZFS snapshots of containers run every N minutes. A snapshot is retained only if the sentinel reported all-clear with a timestamp later than the snapshot's start. Every retained snapshot is therefore clean as far as the sentinel could tell.
- Snapshots are stored in Safecloud, encrypted before they leave the box. A warm failover Safebox is optional.
- A failover activates only with the operator M-of-N threshold signature. Peers can restart a sentinel; they cannot bring up a failover.
- After a failover starts, its sentinel must produce healthy heartbeats before the Executor and Org Safebox resume serving it.

A sentinel-clean snapshot can still contain a dormant sleeper planted in a container. Per-backup inspection reduces this risk. The rescuer removes it.

## Rescuer

The recovery primitive when a box or container is presumed compromised. It plays the role of macOS Safe Mode.

- The rescuer mounts the filesystem read-only inside an attested environment.
- The operator, or the org's admins for their own org, name what to rescue by path or pattern: database exports, uploaded files, configuration. The rescuer refuses anything outside that manifest.
- Rescued artifacts are written to Safecloud encrypted. No plaintext leaves the attested environment.
- Recovery provisions a fresh container from the platform registry, the org redeploys its code through the normal pipeline with its M-of-N, and the rescued data is loaded into it.

Org code is never restored from the org's own backup. A sleeper lives in the image, so it does not survive a rescue, and the attacker has to break in again from a clean container. The database is often on a separate Safebox already. In that case the rescuer handles only local files.

## Auditor Accountability

Every deployment record carries the signatures of the auditors who approved it. When a forensic verdict is malicious, those auditor keys are blacklisted on every org across the network, not just on the offending org.

A rogue auditor group gets one chance. "We trusted the wrong auditors" is the org's responsibility; choosing a larger M was its protection. The platform can enforce a minimum M and require that no single entity holds more than one key in a quorum.

A suspended org's members lose service. What they keep is covered in the member data capture section.

## Member Data Capture

### GDPR Obligations

This section reflects our reading of the GDPR and needs confirmation from counsel.

- The org running the app is the controller. Safebots is a processor. Data subject rights are owed by the org.
- Article 20 (portability) covers data the user provided, including observed activity data, and excludes inferred or derived data. It does not apply where it would adversely affect others, which excludes most collaborative data.
- Article 15 (access) is broader. It entitles the user to a copy of their personal data, including data derived from it.

We do not export data to members after an incident. The live database may have been altered by the malicious code, including `publisherId` values and users' public keys, so an export after the fact could hand data to the attacker or deliver tampered content.

### Ingress Capture

A service on every Safebox host, backed by Safecloud, captures user-provided data as it arrives and before the app processes it. It saves only content it can attribute to exactly one user:

- the logged-in user writing to a stream whose `publisherId` is that user, or
- content signed with the user's private key.

A comment on someone else's stream is saved as the comment text, without the surrounding thread. This copy cannot be tampered with by the app, because the app has not received it yet when it is captured.

### App-Contributed Data

Apps can add derived items to a user's folder through a `Protocol.Safecloud` adapter: reports, AI outputs, invoices. These are only as trustworthy as the app, so every item carries a provenance label: `captured` (ingress) or `contributed` (app). If the org is later found malicious, the user knows which copies to rely on.

### Folders and Sync

Each user's items go to a Safecloud folder encrypted to their key, which they can sync to their computer. Neither the org nor Safebots can read it.

Data generated for a group goes to a Safecloud collaborative folder whose grants match the stream's participants' public keys. Where a Qbix user key is bound to a Safecloud identity through an OCP claim, no side-channel invitation is needed. Collaborative data reaches only people who already had access to it in the app. When someone leaves the stream, they receive no new items; what they already synced stays with them.

### Retention

Captured data is kept until the user deletes their account, or for a stated period after an org's suspension. Keeping it indefinitely would create an Article 17 problem.

## Open Questions

- Whether Streams signs messages client-side today. If not, adding signatures through OpenClaiming would let tampering be detected cryptographically for all content, not only content captured at ingress.
- Erasure semantics for a departing user's contributions to collaborative folders.
- Opt-in and pricing for capture: per community, per user, ingress only by default with app contributions optional.
- The forensic model and prompt to pin, and the false-negative rate we accept.
- Snapshot interval N and retention depth, which bound how far back a pre-contamination fallback can reach.
- Who may name rescue manifests for an org that has been suspended.

## Implementation Priority

1. **Query proxy on Data Safebox** — intercepts MySQL and PostgreSQL connections, parses SQL, enforces DDL blocking and table ACLs.
2. **Call-site static analyzer** — walks PHP/Node.js AST, enumerates every database call site, generates the call-site map.
3. **Call-site index injection** — PDO/mysqli wrapper via auto_prepend_file (PHP), --require hook (Node.js). Prepends `/* _sb:INDEX */` to every query.
4. **Call-site enforcement in proxy** — parse SQL comment, verify index validity, check query shape against call-site map, flag mismatches.
5. **M-of-N deployment verification** — proxy accepts new call-site maps only on M-of-N signed deployments.
6. **File proxy** — NFS server on Data Safebox, NFS client on App Safebox. Intercepts all file operations.
7. **Baseline learning** — training period for per-app normal behavior (query patterns, row-range heat maps, file access patterns, egress patterns).
8. **Randomized threshold generation** — startup parameter sampling from configured ranges.
9. **Behavioral anomaly engine** — Lindy heuristic (cold-range access), coverage detection, sequential scan detection, access breadth-vs-depth, relation-unlinked access (Streams-aware).
10. **Trigger evaluation engine** — 20+ triggers evaluated continuously, fires structured reports to the Executor.
11. **Auto-suspension** — database and file access suspended on trigger fire, app returns 503.
12. **Grokers integration** — autonomous code analysis and patch generation on the Executor.
13. **Upstream PR automation** — fork, patch, PR with sanitized incident analysis.
14. **Panel_Governance unification** — single propose/approve/execute pipeline for all M-of-N operations.
15. **Log forwarding pipeline** — App Safebox application logs and gVisor Sentry logs forwarded to Executor via private link, stored append-only in org's ZFS dataset.
16. **Notification engine** — email (via Executor SMTP), webhook (via egress proxy), and Panel real-time alerts on trigger fire. Configurable per-org, M-of-N governed.
17. **Panel Monitoring tab** — active triggers, baselines, heat maps, call-site maps, incident history, trigger-resume governance.
18. **Panel Log tab enhancements** — unified audit trail with query/egress/governance/credential/trigger logs, role-based visibility, drill-down on high-volume query logs.
19. **Two-party credential split** — org share on Org Safebox, executor share on Executor, combined per-request via HKDF, wiped after each API call. Migration: `credential_rekey` governance proposal.
20. **Sentinel** — host integrity watchdog with in-memory signing key, per-minute heartbeat to peers and Executor, inotify watches on host paths, container behavior flagging. Alert-first design.
21. **Sentinel-conditioned backups** — ZFS snapshots retained only if sentinel reported all-clear after snapshot start.
22. **Container incident response** — freeze cgroup → collect filesystem diff → send to forensic Safebox → pinned-model analysis → clean/malicious verdict. Contamination timestamp from earliest modified flagged file.
23. **Fallback during forensics** — inspected backups only, pre-contamination-timestamp, restricted egress, schema-version check, flagged post-contamination database writes.
24. **Rescuer** — read-only mount in attested environment, manifest-scoped rescue, fresh container from registry, org code never restored from org backups.
25. **Inspector** — VPD method applied to Safebox state. Fixed pre-registered prompts, operator M-of-N only, rate-limited property assertions, pinned model/prompt/seed for reproducibility. Mechanical checks first, LLM interpretation later.
26. **Auditor accountability** — network-wide blacklisting of auditor keys after malicious verdict. Minimum M enforcement, single-entity-per-key constraint. Integrates with Users_Endorsement cascade revocation.
27. **Member data capture** — ingress capture service (pre-app, per-user attribution), Protocol.Safecloud adapter for app-contributed data, `captured` vs `contributed` provenance labels, Safecloud encrypted folders per user, collaborative folders keyed to stream participants.
28. **Ruby/Rails call-site injection** — Railtie initializer + ActiveRecord subscriber for `/* _sb:INDEX */` comment prepend. Static analyzer via `parser` gem or tree-sitter-ruby. Covers Discourse, Mastodon, Redmine, custom Rails apps. After Ruby: Python (Django/Flask via `sitecustomize.py`) and Java (Spring Boot via `-javaagent`).
