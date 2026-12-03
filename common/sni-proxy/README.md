# SNI Proxy (legacy standalone — superseded)

**This standalone implementation has been superseded by `vendor/qbix-proxy` with `--sni-mode`.**

The Qbix proxy (git submodule at `vendor/qbix-proxy`) now includes SNI routing as a built-in mode. Run it with `--sni-mode --sni-routes=/etc/sni-proxy/routes.json` and it operates as a pure TCP-level SNI multiplexer — same security properties as this standalone version, but sharing the same codebase as the HTTP sanitizing proxy used inside containers.

The route table format, Panel integration, and security properties are identical. See `vendor/qbix-proxy/src/sni.c` for the implementation and `nixos/modules/sni-proxy.nix` for the NixOS module.

This directory is kept for reference. For new deployments, use `vendor/qbix-proxy`.
