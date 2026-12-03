/* sni.c — SNI-based TCP multiplexer mode for Qbix proxy.
 *
 * When --sni-mode is set, the proxy operates as a pure TCP-level
 * multiplexer: it reads the SNI hostname from the TLS ClientHello,
 * looks up the destination in a route table, and splices the raw TCP
 * stream to the right container. Never terminates TLS, never links
 * OpenSSL, never holds a private key.
 *
 * This replaces nginx as the internet-facing front door. Each
 * container does its own TLS termination inside its gVisor sandbox.
 *
 * Security properties:
 *   - No TLS termination: cannot read the encrypted traffic
 *   - No OpenSSL linked: immune to OpenSSL CVEs
 *   - No HTTP parsing: sees only the binary TLS ClientHello header
 *   - No private keys in memory
 *   - splice(2) on Linux: data never enters userspace after the peek
 *   - Runs in gVisor: even a hypothetical bug is contained
 *
 * Route table (JSON file, reloaded on SIGHUP):
 *   {
 *     "app.example.com":    { "upstream": "10.0.0.2:443" },
 *     "panel.example.com":  { "upstream": "/run/containers/panel.sock" },
 *     "*.example.com":      { "upstream": "10.0.0.3:443" }
 *   }
 *
 * Exact match wins over wildcard. The Panel writes this file and
 * sends SIGHUP to reload.
 */
#include "userver.h"
#include <signal.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>

#define SNI_MAX_ROUTES          256
#define SNI_MAX_HOSTNAME        253
#define SNI_MAX_CLIENTHELLO     16384
#define SNI_PEEK_INITIAL        512
#define SNI_SPLICE_PIPE_SIZE    65536
#define SNI_CONN_TIMEOUT_S      10

/* ── Route table ───────────────────────────────────────────────── */

typedef struct {
    char hostname[SNI_MAX_HOSTNAME + 1];
    char upstream[512];
    int  is_wildcard;
} SniRoute;

static SniRoute  g_sni_routes[SNI_MAX_ROUTES];
static int       g_sni_route_count = 0;
static volatile sig_atomic_t g_sni_reload = 0;

/* Atomic stats */
static _Atomic uint64_t g_sni_conns = 0;
static _Atomic uint64_t g_sni_no_sni = 0;
static _Atomic uint64_t g_sni_no_route = 0;
static _Atomic uint64_t g_sni_upstream_err = 0;
static _Atomic uint64_t g_sni_spliced = 0;

/* ── Minimal JSON parser for route table ───────────────────────── */

int sni_load_routes(const char *path) {
    FILE *f = fopen(path, "r");
    if (!f) { perror(path); return -1; }

    char buf[65536];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = '\0';

    int count = 0;
    char *p = buf;

    while (count < SNI_MAX_ROUTES) {
        char *q1 = strchr(p, '"');
        if (!q1) break;
        char *q2 = strchr(q1 + 1, '"');
        if (!q2) break;

        size_t klen = q2 - q1 - 1;
        if (klen > SNI_MAX_HOSTNAME) { p = q2 + 1; continue; }

        /* Skip "upstream" key */
        if (klen == 8 && strncmp(q1 + 1, "upstream", 8) == 0) {
            p = q2 + 1;
            continue;
        }

        char hostname[SNI_MAX_HOSTNAME + 1];
        memcpy(hostname, q1 + 1, klen);
        hostname[klen] = '\0';

        /* Find "upstream": "value" */
        char *ukey = strstr(q2, "\"upstream\"");
        if (!ukey) break;
        char *uval1 = strchr(ukey + 10, '"');
        if (!uval1) break;
        char *uval2 = strchr(uval1 + 1, '"');
        if (!uval2) break;

        size_t ulen = uval2 - uval1 - 1;
        if (ulen >= sizeof(g_sni_routes[0].upstream)) { p = uval2 + 1; continue; }

        SniRoute *r = &g_sni_routes[count];
        memcpy(r->hostname, hostname, klen + 1);
        memcpy(r->upstream, uval1 + 1, ulen);
        r->upstream[ulen] = '\0';
        r->is_wildcard = (hostname[0] == '*' && hostname[1] == '.');

        count++;
        p = uval2 + 1;
    }

    g_sni_route_count = count;
    fprintf(stderr, "sni: loaded %d routes from %s\n", count, path);
    return count;
}

/* ── Route lookup ──────────────────────────────────────────────── */

static const SniRoute *sni_find_route(const char *hostname) {
    /* Exact match first */
    for (int i = 0; i < g_sni_route_count; i++) {
        if (!g_sni_routes[i].is_wildcard
            && strcasecmp(g_sni_routes[i].hostname, hostname) == 0)
            return &g_sni_routes[i];
    }
    /* Wildcard: "*.example.com" matches "sub.example.com" */
    for (int i = 0; i < g_sni_route_count; i++) {
        if (g_sni_routes[i].is_wildcard) {
            const char *suffix = g_sni_routes[i].hostname + 1;
            size_t slen = strlen(suffix);
            size_t hlen = strlen(hostname);
            if (hlen > slen && strcasecmp(hostname + hlen - slen, suffix) == 0)
                return &g_sni_routes[i];
        }
    }
    return NULL;
}

/* ── SNI extraction from TLS ClientHello ───────────────────────── */

/*
 * Parse SNI hostname from a TLS ClientHello.
 * Returns length of hostname written to `out`, or 0 on failure.
 *
 * Layout:
 *   [0]       content type 0x16 (handshake)
 *   [1-2]     TLS version (0x0301 for TLS 1.0, used even in 1.3 ClientHello)
 *   [3-4]     record length
 *   [5]       handshake type 0x01 (ClientHello)
 *   [6-8]     handshake length
 *   [9-10]    client version
 *   [11-42]   random (32 bytes)
 *   [43]      session ID length, then session ID
 *   ...       cipher suites, compression, extensions
 *
 * SNI extension type 0x0000:
 *   2 bytes list length, then:
 *   1 byte name type (0x00 = hostname)
 *   2 bytes name length
 *   N bytes hostname (ASCII)
 */
static int sni_extract(const unsigned char *buf, size_t len,
                       char *out, size_t out_size) {
    if (len < 43) return 0;
    if (buf[0] != 0x16) return 0;    /* not a handshake */
    if (buf[5] != 0x01) return 0;    /* not ClientHello */

    size_t pos = 43;

    /* Session ID */
    if (pos >= len) return 0;
    pos += 1 + buf[pos];

    /* Cipher suites */
    if (pos + 2 > len) return 0;
    pos += 2 + ((buf[pos] << 8) | buf[pos + 1]);

    /* Compression methods */
    if (pos + 1 > len) return 0;
    pos += 1 + buf[pos];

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
            size_t sni_pos = pos + 2;   /* skip list length */
            if (sni_pos >= ext_end) break;
            if (buf[sni_pos++] != 0x00) { pos += ext_len; continue; }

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

/* ── Upstream connection ───────────────────────────────────────── */

static int sni_connect_upstream(const char *upstream) {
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
    char host[256], port[16];
    const char *colon = strrchr(upstream, ':');
    if (!colon) return -1;
    size_t hlen = colon - upstream;
    if (hlen >= sizeof(host)) return -1;
    memcpy(host, upstream, hlen);
    host[hlen] = '\0';
    snprintf(port, sizeof(port), "%s", colon + 1);

    struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM };
    struct addrinfo *res = NULL;
    if (getaddrinfo(host, port, &hints, &res) != 0 || !res) return -1;

    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) { freeaddrinfo(res); return -1; }

    struct timeval tv = { .tv_sec = SNI_CONN_TIMEOUT_S };
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    if (connect(fd, res->ai_addr, res->ai_addrlen) < 0) {
        close(fd);
        freeaddrinfo(res);
        return -1;
    }
    freeaddrinfo(res);
    return fd;
}

/* ── TCP relay (splice on Linux, read/write fallback) ──────────── */

static void sni_relay(int client_fd, int upstream_fd,
                      const unsigned char *initial, size_t initial_len) {
    /* Forward the peeked bytes first */
    if (initial_len > 0) {
        size_t sent = 0;
        while (sent < initial_len) {
            ssize_t w = write(upstream_fd, initial + sent, initial_len - sent);
            if (w <= 0) return;
            sent += (size_t)w;
        }
    }

#ifdef __linux__
    /* splice(2): zero-copy, data never enters userspace */
    int pipes_cu[2], pipes_uc[2];
    if (pipe(pipes_cu) < 0 || pipe(pipes_uc) < 0) goto fallback;
    fcntl(pipes_cu[0], F_SETPIPE_SZ, SNI_SPLICE_PIPE_SIZE);
    fcntl(pipes_uc[0], F_SETPIPE_SZ, SNI_SPLICE_PIPE_SIZE);

    fd_set rfds;
    int maxfd = (client_fd > upstream_fd ? client_fd : upstream_fd) + 1;

    for (;;) {
        FD_ZERO(&rfds);
        FD_SET(client_fd, &rfds);
        FD_SET(upstream_fd, &rfds);

        if (select(maxfd, &rfds, NULL, NULL, NULL) <= 0) break;

        if (FD_ISSET(client_fd, &rfds)) {
            ssize_t n = splice(client_fd, NULL, pipes_cu[1], NULL,
                               SNI_SPLICE_PIPE_SIZE, SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
            if (n <= 0) break;
            while (n > 0) {
                ssize_t m = splice(pipes_cu[0], NULL, upstream_fd, NULL,
                                   (size_t)n, SPLICE_F_MOVE);
                if (m <= 0) goto done;
                n -= m;
            }
        }
        if (FD_ISSET(upstream_fd, &rfds)) {
            ssize_t n = splice(upstream_fd, NULL, pipes_uc[1], NULL,
                               SNI_SPLICE_PIPE_SIZE, SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
            if (n <= 0) break;
            while (n > 0) {
                ssize_t m = splice(pipes_uc[0], NULL, client_fd, NULL,
                                   (size_t)n, SPLICE_F_MOVE);
                if (m <= 0) goto done;
                n -= m;
            }
        }
    }

done:
    close(pipes_cu[0]); close(pipes_cu[1]);
    close(pipes_uc[0]); close(pipes_uc[1]);
    return;

fallback:
#endif
    {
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
                size_t off = 0;
                while (off < (size_t)n) {
                    ssize_t w = write(upstream_fd, buf + off, (size_t)n - off);
                    if (w <= 0) return;
                    off += (size_t)w;
                }
            }
            if (FD_ISSET(upstream_fd, &rfds2)) {
                ssize_t n = read(upstream_fd, buf, sizeof(buf));
                if (n <= 0) break;
                size_t off = 0;
                while (off < (size_t)n) {
                    ssize_t w = write(client_fd, buf + off, (size_t)n - off);
                    if (w <= 0) return;
                    off += (size_t)w;
                }
            }
        }
    }
}

/* ── Per-connection handler (runs in a detached thread) ────────── */

static void *sni_handle_conn(void *arg) {
    int client_fd = (int)(intptr_t)arg;
    atomic_fetch_add(&g_sni_conns, 1);

    /* Peek at the ClientHello without consuming it */
    unsigned char peek_buf[SNI_PEEK_INITIAL];
    ssize_t peek_len = recv(client_fd, peek_buf, sizeof(peek_buf), MSG_PEEK);
    if (peek_len <= 0) { close(client_fd); return NULL; }

    /* If the TLS record is larger, peek more */
    unsigned char full_buf[SNI_MAX_CLIENTHELLO];
    unsigned char *hello = peek_buf;
    size_t hello_len = (size_t)peek_len;

    if (peek_len >= 5) {
        size_t rec_len = ((size_t)peek_buf[3] << 8) | peek_buf[4];
        size_t total = rec_len + 5;
        if (total > (size_t)peek_len && total <= SNI_MAX_CLIENTHELLO) {
            ssize_t n = recv(client_fd, full_buf, total, MSG_PEEK);
            if (n > peek_len) { hello = full_buf; hello_len = (size_t)n; }
        }
    }

    /* Extract SNI hostname */
    char hostname[SNI_MAX_HOSTNAME + 1];
    int sni_len = sni_extract(hello, hello_len, hostname, sizeof(hostname));
    if (sni_len <= 0) {
        atomic_fetch_add(&g_sni_no_sni, 1);
        fprintf(stderr, "sni: no SNI in ClientHello, dropping\n");
        close(client_fd);
        return NULL;
    }

    /* Look up route */
    const SniRoute *route = sni_find_route(hostname);
    if (!route) {
        atomic_fetch_add(&g_sni_no_route, 1);
        fprintf(stderr, "sni: no route for %s, dropping\n", hostname);
        close(client_fd);
        return NULL;
    }

    /* Connect to upstream */
    int upstream_fd = sni_connect_upstream(route->upstream);
    if (upstream_fd < 0) {
        atomic_fetch_add(&g_sni_upstream_err, 1);
        fprintf(stderr, "sni: upstream %s unreachable for %s\n",
                route->upstream, hostname);
        close(client_fd);
        return NULL;
    }

    /* Consume the peeked bytes */
    ssize_t consumed = read(client_fd,
                            hello == full_buf ? full_buf : peek_buf,
                            hello_len);
    if (consumed <= 0) { close(client_fd); close(upstream_fd); return NULL; }

    /* TCP_NODELAY on both sides */
    int one = 1;
    setsockopt(client_fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    setsockopt(upstream_fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

    atomic_fetch_add(&g_sni_spliced, 1);
    sni_relay(client_fd, upstream_fd,
              hello == full_buf ? full_buf : peek_buf, (size_t)consumed);

    close(client_fd);
    close(upstream_fd);
    return NULL;
}

/* ── SIGHUP handler ────────────────────────────────────────────── */

static void sni_on_sighup(int sig) { (void)sig; g_sni_reload = 1; }

/* ── Main loop for SNI mode ────────────────────────────────────── */

int sni_main(void) {
    const char *listen_addr = g_cfg.host ? g_cfg.host : "0.0.0.0";
    int listen_port = g_cfg.port > 0 ? g_cfg.port : 443;

    if (sni_load_routes(g_cfg.sni_routes) < 0) {
        fprintf(stderr, "sni: failed to load routes from %s\n", g_cfg.sni_routes);
        return 1;
    }

    signal(SIGHUP, sni_on_sighup);
    signal(SIGPIPE, SIG_IGN);

    /* Listen */
    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { perror("sni: socket"); return 1; }
    int one = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    setsockopt(srv, SOL_SOCKET, SO_REUSEPORT, &one, sizeof(one));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(listen_port);
    inet_pton(AF_INET, listen_addr, &addr.sin_addr);

    if (bind(srv, (struct sockaddr*)&addr, sizeof(addr)) < 0) {
        fprintf(stderr, "sni: bind %s:%d: %s\n", listen_addr, listen_port, strerror(errno));
        return 1;
    }
    if (listen(srv, 256) < 0) { perror("sni: listen"); return 1; }

    fprintf(stderr, "sni: listening on %s:%d (%d routes)\n",
            listen_addr, listen_port, g_sni_route_count);

    /* Accept loop */
    for (;;) {
        if (g_sni_reload) {
            g_sni_reload = 0;
            sni_load_routes(g_cfg.sni_routes);
        }

        struct sockaddr_storage client_addr;
        socklen_t client_len = sizeof(client_addr);
        int client_fd = accept(srv, (struct sockaddr*)&client_addr, &client_len);
        if (client_fd < 0) {
            if (errno == EINTR) continue;
            perror("sni: accept");
            continue;
        }

        /* One thread per connection. For a Safebox serving an org's apps,
         * connection counts are modest (hundreds, not millions). A thread
         * per connection is simpler and more auditable than an event loop. */
        pthread_t tid;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        pthread_attr_setstacksize(&attr, 65536);
        if (pthread_create(&tid, &attr, sni_handle_conn, (void*)(intptr_t)client_fd) != 0) {
            perror("sni: pthread_create");
            close(client_fd);
        }
        pthread_attr_destroy(&attr);
    }

    return 0;
}

/* ── Stats for /Q/health ───────────────────────────────────────── */

void sni_stats_json(UBuf *out) {
    ubuf_printf(out,
        "{\"connections\":%lu,\"spliced\":%lu,"
        "\"no_sni\":%lu,\"no_route\":%lu,\"upstream_errors\":%lu,"
        "\"routes\":%d}",
        (unsigned long)atomic_load(&g_sni_conns),
        (unsigned long)atomic_load(&g_sni_spliced),
        (unsigned long)atomic_load(&g_sni_no_sni),
        (unsigned long)atomic_load(&g_sni_no_route),
        (unsigned long)atomic_load(&g_sni_upstream_err),
        g_sni_route_count);
}
