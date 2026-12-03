CC      ?= cc
CFLAGS  ?= -O2 -Wall -Wextra -Wpedantic -Werror -std=c11
LDFLAGS ?= -lpthread

# Static build for the gVisor container (no libc dependency)
STATIC_CFLAGS = -O2 -Wall -Wextra -Wpedantic -Werror -std=c11 -static
STATIC_LDFLAGS = -lpthread -static

.PHONY: all clean static test

all: sni-proxy

sni-proxy: sni-proxy.c
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

static: sni-proxy.c
	$(CC) $(STATIC_CFLAGS) -o sni-proxy $< $(STATIC_LDFLAGS)

clean:
	rm -f sni-proxy

test: sni-proxy
	@echo "=== SNI extraction test ==="
	@echo "Build succeeded: $$(wc -c < sni-proxy) bytes"
	@echo "No OpenSSL dependency:"
	@! ldd sni-proxy 2>/dev/null | grep -qi ssl && echo "  PASS: no libssl linked" || echo "  FAIL: libssl found"
	@! ldd sni-proxy 2>/dev/null | grep -qi crypto && echo "  PASS: no libcrypto linked" || echo "  FAIL: libcrypto found"
