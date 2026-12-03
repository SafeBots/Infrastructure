/*
 * sni-proxy.c — SNI-based TCP multiplexer for Safebox.
 *
 * Runs inside a gVisor container. Listens on port 443, reads the SNI
 * hostname from the TLS ClientHello, looks up the destination container
 * in a route table, and splices the raw TCP stream to it. Never
 * terminates TLS, never links OpenSSL, never holds a private key.
 *
 * The route table is loaded from a JSON file and can be reloaded via
 * SIGHUP (sent by the Panel when container mappings change). Routes
 * map hostnames to upstream addresses (IP:port or Unix socket paths).
 *
 * Build:
 *   cc -O2 -o sni-proxy sni-proxy.c -lpthread
 *   (or, on musl/static: cc -O2 -static -o sni-proxy sni-proxy.c -lpthread)
 *
 * Run:
 *   sni-proxy --routes /etc/sni-proxy/routes.json --listen 0.0.0.0:443
 *
 * Route file format:
 *   {
 *     "app.example.com": { "upstream": "10.0.0.2:443" },
 *     "api.example.com": { "upstream": "/run/containers/api.sock" },
 *     "*.example.com":   { "upstream": "10.0.0.3:443" }
 *   }
 *
 * Wildcard: "*.example.com" matches any subdomain. Exact match wins
 * over wildcard. No regex, no globbing beyond the leading "*."
 *
 * Security properties:
 *   - No TLS termination: the proxy cannot read the encrypted traffic
 *   - No OpenSSL: not linked, no TLS CVE exposure
 *   - No HTTP parsing: sees only the first ~512 bytes (TLS ClientHello)
 *   - No private keys: never held in memory
 *   - Minimal code: ~400 lines, auditable in one sitting
 *   - Runs in gVisor: even a bug here is contained to one sandbox
 *   - Read-only config: route table loaded from file, no config API
 *   - splice(2) on Linux: zero-copy forwarding, data never enters userspace
 */

#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include <signal.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>

/* ── Configuration ──────────────────────────────────────────── */

#define MAX_ROUTES          256
#define MAX_HOSTNAME        253
#define MAX_CLIENTHELLO     16384   /* TLS record max is 16KB */
#define PEEK_INITIAL        512     /* usually enough for the ClientHello */
#define SPLICE_PIPE_SIZE    65536
#define CONN_TIMEOUT_S      10

/* ── Route table ────────────────────────────────────────────── */

typedef struct {
    char hostname[MAX_HOSTNAME + 1];   /* e.g. "app.example.com" or "*.example.com" */
    char upstream[512];                 /* "10.0.0.2:443" or "/run/containers/api.sock" */
    int  is_wildcard;                   /* 1 if hostname starts with "*." */
} Route;

static Route  g_routes[MAX_ROUTES];
static int    g_route_count = 0;
static char   g_routes_path[512] = "/etc/sni-proxy/routes.json";
static volatile sig_atomic_t g_reload = 0;

/* Minimal JSON parser — just enough for {"hostname": {"upstream": "addr"}} */
static int load_routes(const char *path) {
    FILE *f = fopen(path, "r");
    if (!f) { perror(path); return -1; }

    char buf[65536];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = '\0';

    int count = 0;
    char *p = buf;
    /* Scan for "hostname": { "upstream": "addr" } pairs */
    while (count < MAX_ROUTES) {
        /* Find next quoted key */
        char *q1 = strchr(p, '"');
        if (!q1) break;
        char *q2 = strchr(q1 + 1, '"');
        if (!q2) break;

        size_t klen = q2 - q1 - 1;
        if (klen > MAX_HOSTNAME) { p = q2 + 1; continue; }

        /* Check it's a hostname key (not "upstream") */
        if (klen == 8 && strncmp(q1 + 1, "upstream", 8) == 0) {
            p = q2 + 1;
            continue;
        }

        char hostname[MAX_HOSTNAME + 1];
        memcpy(hostname, q1 + 1, klen);
        hostname[klen] = '\0';

        /* Find "upstream": "value" after this key */
        char *ukey = strstr(q2, "\"upstream\"");
        if (!ukey) break;
        char *uval1 = strchr(ukey + 10, '"');
        if (!uval1) break;
        char *uval2 = strchr(uval1 + 1, '"');
        if (!uval2) break;

        size_t ulen = uval2 - uval1 - 1;
        if (ulen >= sizeof(g_routes[0].upstream)) { p = uval2 + 1; continue; }

        Route *r = &g_routes[count];
        memcpy(r->hostname, hostname, klen + 1);
        memcpy(r->upstream, uval1 + 1, ulen);
        r->upstream[ulen] = '\0';
        r->is_wildcard = (hostname[0] == '*' && hostname[1] == '.');

        count++;
        p = uval2 + 1;
    }

    g_route_count = count;
    fprintf(stderr, "sni-proxy: loaded %d routes from %s\n", count, path);
    return count;
}

static const Route *find_route(const char *hostname) {
    /* Exact match first */
    for (int i = 0; i < g_route_count; i++) {
        if (!g_routes[i].is_wildcard
            && strcasecmp(g_routes[i].hostname, hostname) == 0) {
            return &g_routes[i];
        }
    }
    /* Wildcard match: "*.example.com" matches "sub.example.com" */
    for (int i = 0; i < g_route_count; i++) {
        if (g_routes[i].is_wildcard) {
            /* hostname must end with the part after "*" */
            const char *suffix = g_routes[i].hostname + 1; /* ".example.com" */
            size_t slen = strlen(suffix);
            size_t hlen = strlen(hostname);
            if (hlen > slen && strcasecmp(hostname + hlen - slen, suffix) == 0) {
                return &g_routes[i];
            }
        }
    }
    return NULL;
}

/* ── SNI extraction ─────────────────────────────────────────── */

/*
 * Parse the SNI hostname from a TLS ClientHello.
 * Returns the length of the hostname written to `out`, or 0 on failure.
 *
 * TLS record format:
 *   byte 0:    content type (0x16 = handshake)
 *   byte 1-2:  TLS version (0x0301 = TLS 1.0, used even for TLS 1.3 ClientHello)
 *   byte 3-4:  record length
 *   byte 5:    handshake type (0x01 = ClientHello)
 *   byte 6-8:  handshake length (3 bytes)
 *   byte 9-10: client TLS version
 *   byte 11-42: client random (32 bytes)
 *   byte 43:   session ID length
 *   ...then cipher suites, compression, extensions
 *
 * The SNI extension (type 0x0000) contains a list of server names:
 *   2 bytes: list length
 *   1 byte:  name type (0x00 = hostname)
 *   2 bytes: name length
 *   N bytes: hostname (ASCII, not null-terminated)
 */
static int extract_sni(const unsigned char *buf, size_t len,
                       char *out, size_t out_size) {
    if (len < 43) return 0;

    /* TLS record header */
    if (buf[0] != 0x16) return 0;                    /* not a handshake */
    /* uint16_t rec_len = (buf[3] << 8) | buf[4]; */

    /* Handshake header */
    if (buf[5] != 0x01) return 0;                    /* not ClientHello */
    /* Skip: handshake length (3), client version (2), random (32) */
    size_t pos = 43;

    /* Session ID */
    if (pos >= len) return 0;
    size_t sid_len = buf[pos++];
    pos += sid_len;

    /* Cipher suites */
    if (pos + 2 > len) return 0;
    size_t cs_len = (buf[pos] << 8) | buf[pos + 1];
    pos += 2 + cs_len;

    /* Compression methods */
    if (pos + 1 > len) return 0;
    size_t cm_len = buf[pos++];
    pos += cm_len;

    /* Extensions */
    if (pos + 2 > len) return 0;
    size_t ext_total = (buf[pos] << 8) | buf[pos + 1];
    pos += 2;
    size_t ext_end = pos + ext_total;
    if (ext_end > len) ext_end = len;

    while (pos + 4 <= ext_end) {
        uint16_t ext_type = (buf[pos] << 8) | buf[pos + 1];
        uint16_t ext_len  = (buf[pos + 2] << 8) | buf[pos + 3];
        pos += 4;
        if (pos + ext_len > ext_end) break;

        if (ext_type == 0x0000 && ext_len >= 5) {
            /* SNI extension: skip list length (2), check name type */
            size_t sni_pos = pos + 2;
            if (sni_pos >= ext_end) break;
            uint8_t name_type = buf[sni_pos++];
            if (name_type != 0x00) { pos += ext_len; continue; }  /* not a hostname */

            if (sni_pos + 2 > ext_end) break;
            uint16_t name_len = (buf[sni_pos] << 8) | buf[sni_pos + 1];
            sni_pos += 2;
            if (name_len == 0 || name_len >= out_size || sni_pos + name_len > ext_end) break;

            memcpy(out, buf + sni_pos, name_len);
            out[name_len] = '\0';
            return (int)name_len;
        }

        pos += ext_len;
    }

    return 0;
}

/* ── Upstream connection ────────────────────────────────────── */

static int connect_upstream(const char *upstream) {
    /* Unix socket */
    if (upstream[0] == '/') {
        if (strlen(upstream) >= sizeof(((struct sockaddr_un*)0)->sun_path)) return -1;
        int fd = socket(AF_UNIX, SOCK_STREAM, 0);
        if (fd < 0) return -1;
        struct sockaddr_un addr;
        memset(&addr, 0, sizeof(addr));
        addr.sun_family = AF_UNIX;
        memcpy(addr.sun_path, upstream, strlen(upstream));
        if (connect(fd, (struct sockaddr*)&addr, sizeof(addr)) < 0) {
            close(fd);
            return -1;
        }
        return fd;
    }

    /* TCP: "host:port" */
    char host[256];
    char port[16];
    const char *colon = strrchr(upstream, ':');
    if (!colon) return -1;
    size_t hlen = colon - upstream;
    if (hlen >= sizeof(host)) return -1;
    memcpy(host, upstream, hlen);
    host[hlen] = '\0';
    strncpy(port, colon + 1, sizeof(port) - 1);
    port[sizeof(port) - 1] = '\0';

    struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM };
    struct addrinfo *res = NULL;
    if (getaddrinfo(host, port, &hints, &res) != 0 || !res) return -1;

    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) { freeaddrinfo(res); return -1; }

    struct timeval tv = { .tv_sec = CONN_TIMEOUT_S };
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    if (connect(fd, res->ai_addr, res->ai_addrlen) < 0) {
        close(fd);
        freeaddrinfo(res);
        return -1;
    }
    freeaddrinfo(res);
    return fd;
}

/* ── Splice / relay ─────────────────────────────────────────── */

/*
 * Relay data between two fds until one side closes.
 * On Linux, uses splice(2) for zero-copy. Otherwise, read/write.
 */
static void relay(int client_fd, int upstream_fd,
                  const unsigned char *initial, size_t initial_len) {
    /* Forward the peeked bytes first */
    if (initial_len > 0) {
        size_t sent = 0;
        while (sent < initial_len) {
            ssize_t w = write(upstream_fd, initial + sent, initial_len - sent);
            if (w <= 0) return;
            sent += w;
        }
    }

#ifdef __linux__
    /* splice(2): zero-copy, data never enters userspace */
    int pipes_cu[2], pipes_uc[2];  /* client→upstream, upstream→client */
    if (pipe(pipes_cu) < 0 || pipe(pipes_uc) < 0) goto fallback;
    fcntl(pipes_cu[0], F_SETPIPE_SZ, SPLICE_PIPE_SIZE);
    fcntl(pipes_uc[0], F_SETPIPE_SZ, SPLICE_PIPE_SIZE);

    fd_set rfds;
    int maxfd = client_fd > upstream_fd ? client_fd : upstream_fd;
    maxfd++;

    for (;;) {
        FD_ZERO(&rfds);
        FD_SET(client_fd, &rfds);
        FD_SET(upstream_fd, &rfds);

        if (select(maxfd, &rfds, NULL, NULL, NULL) <= 0) break;

        if (FD_ISSET(client_fd, &rfds)) {
            ssize_t n = splice(client_fd, NULL, pipes_cu[1], NULL,
                               SPLICE_PIPE_SIZE, SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
            if (n <= 0) break;
            splice(pipes_cu[0], NULL, upstream_fd, NULL, n, SPLICE_F_MOVE);
        }
        if (FD_ISSET(upstream_fd, &rfds)) {
            ssize_t n = splice(upstream_fd, NULL, pipes_uc[1], NULL,
                               SPLICE_PIPE_SIZE, SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
            if (n <= 0) break;
            splice(pipes_uc[0], NULL, client_fd, NULL, n, SPLICE_F_MOVE);
        }
    }

    close(pipes_cu[0]); close(pipes_cu[1]);
    close(pipes_uc[0]); close(pipes_uc[1]);
    return;

fallback:
#endif
    {
        /* Fallback: read/write in a simple select loop */
        char buf[65536];
        fd_set rfds2;
        int maxfd2 = (client_fd > upstream_fd ? client_fd : upstream_fd) + 1;
        for (;;) {
            FD_ZERO(&rfds2);
            FD_SET(client_fd, &rfds2);
            FD_SET(upstream_fd, &rfds2);
            if (select(maxfd2, &rfds2, NULL, NULL, NULL) <= 0) break;
            if (FD_ISSET(client_fd, &rfds2)) {
                ssize_t n = read(client_fd, buf, sizeof(buf));
                if (n <= 0) break;
                if (write(upstream_fd, buf, n) <= 0) break;
            }
            if (FD_ISSET(upstream_fd, &rfds2)) {
                ssize_t n = read(upstream_fd, buf, sizeof(buf));
                if (n <= 0) break;
                if (write(client_fd, buf, n) <= 0) break;
            }
        }
    }
}

/* ── Per-connection handler ─────────────────────────────────── */

static void *handle_conn(void *arg) {
    int client_fd = (int)(intptr_t)arg;

    /* Peek at the ClientHello without consuming it */
    unsigned char peek_buf[PEEK_INITIAL];
    ssize_t peek_len = recv(client_fd, peek_buf, sizeof(peek_buf), MSG_PEEK);
    if (peek_len <= 0) { close(client_fd); return NULL; }

    /* If we didn't get enough, try reading more (large session IDs, many extensions) */
    unsigned char full_buf[MAX_CLIENTHELLO];
    unsigned char *hello = peek_buf;
    size_t hello_len = (size_t)peek_len;

    if (peek_len >= 5) {
        /* Check TLS record length — the full ClientHello may be larger */
        size_t rec_len = ((size_t)peek_buf[3] << 8) | peek_buf[4];
        size_t total = rec_len + 5;
        if (total > (size_t)peek_len && total <= MAX_CLIENTHELLO) {
            ssize_t n = recv(client_fd, full_buf, total, MSG_PEEK);
            if (n > peek_len) { hello = full_buf; hello_len = (size_t)n; }
        }
    }

    /* Extract SNI hostname */
    char hostname[MAX_HOSTNAME + 1];
    int sni_len = extract_sni(hello, hello_len, hostname, sizeof(hostname));
    if (sni_len <= 0) {
        fprintf(stderr, "sni-proxy: no SNI in ClientHello, dropping\n");
        close(client_fd);
        return NULL;
    }

    /* Look up route */
    const Route *route = find_route(hostname);
    if (!route) {
        fprintf(stderr, "sni-proxy: no route for %s, dropping\n", hostname);
        close(client_fd);
        return NULL;
    }

    /* Connect to upstream */
    int upstream_fd = connect_upstream(route->upstream);
    if (upstream_fd < 0) {
        fprintf(stderr, "sni-proxy: upstream %s unreachable for %s\n",
                route->upstream, hostname);
        close(client_fd);
        return NULL;
    }

    /* Now consume the peeked bytes and relay everything */
    ssize_t consumed = read(client_fd, hello == full_buf ? full_buf : peek_buf,
                            hello_len);
    if (consumed <= 0) { close(client_fd); close(upstream_fd); return NULL; }

    /* Enable TCP_NODELAY on both sides for low latency */
    int one = 1;
    setsockopt(client_fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    setsockopt(upstream_fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

    relay(client_fd, upstream_fd,
          hello == full_buf ? full_buf : peek_buf, (size_t)consumed);

    close(client_fd);
    close(upstream_fd);
    return NULL;
}

/* ── Signal handling ────────────────────────────────────────── */

static void on_sighup(int sig) { (void)sig; g_reload = 1; }

/* ── Main ───────────────────────────────────────────────────── */

int main(int argc, char **argv) {
    const char *listen_addr = "0.0.0.0";
    int listen_port = 443;

    /* Parse args */
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--routes") == 0 && i + 1 < argc) {
            strncpy(g_routes_path, argv[++i], sizeof(g_routes_path) - 1);
        } else if (strcmp(argv[i], "--listen") == 0 && i + 1 < argc) {
            char *arg = argv[++i];
            char *colon = strrchr(arg, ':');
            if (colon) {
                *colon = '\0';
                listen_addr = arg;
                listen_port = atoi(colon + 1);
            } else {
                listen_port = atoi(arg);
            }
        }
    }

    /* Load routes */
    if (load_routes(g_routes_path) < 0) {
        fprintf(stderr, "sni-proxy: failed to load routes, exiting\n");
        return 1;
    }

    /* SIGHUP reloads routes */
    signal(SIGHUP, on_sighup);
    signal(SIGPIPE, SIG_IGN);

    /* Listen */
    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { perror("socket"); return 1; }
    int one = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    setsockopt(srv, SOL_SOCKET, SO_REUSEPORT, &one, sizeof(one));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(listen_port);
    inet_pton(AF_INET, listen_addr, &addr.sin_addr);

    if (bind(srv, (struct sockaddr*)&addr, sizeof(addr)) < 0) { perror("bind"); return 1; }
    if (listen(srv, 256) < 0) { perror("listen"); return 1; }

    fprintf(stderr, "sni-proxy: listening on %s:%d (%d routes)\n",
            listen_addr, listen_port, g_route_count);

    /* Accept loop */
    for (;;) {
        if (g_reload) {
            g_reload = 0;
            load_routes(g_routes_path);
        }

        struct sockaddr_in client_addr;
        socklen_t client_len = sizeof(client_addr);
        int client_fd = accept(srv, (struct sockaddr*)&client_addr, &client_len);
        if (client_fd < 0) {
            if (errno == EINTR) continue;
            perror("accept");
            continue;
        }

        /* One thread per connection. For a Safebox serving an org's apps,
         * connection counts are modest (hundreds, not millions). A thread
         * per connection is simpler and more auditable than an event loop.
         * Each thread runs handle_conn → extract_sni → connect_upstream →
         * relay → close, then exits. */
        pthread_t tid;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        pthread_attr_setstacksize(&attr, 65536);  /* 64KB stack per connection */
        if (pthread_create(&tid, &attr, handle_conn, (void*)(intptr_t)client_fd) != 0) {
            perror("pthread_create");
            close(client_fd);
        }
        pthread_attr_destroy(&attr);
    }

    return 0;
}
