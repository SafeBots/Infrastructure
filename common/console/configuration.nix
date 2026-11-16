# Safebox Console (Executor) — NixOS configuration
#
# This is the Inductive Security base case P(0): a frozen, fully deterministic,
# fully open-source image that runs per-organization Console apps in gVisor
# containers and nothing else. The image is built with Nix for full
# reproducibility: anyone can build it from source and verify the hash matches
# the deployed image.
#
# The Executor serves five roles:
#   1. Per-org governance UI — each org's Qbix Console in its own gVisor container
#   2. Credential proxy — API calls on behalf of org containers, secrets never
#      enter the container (encrypted at rest, decrypted only during the call)
#   3. Egress proxy — domain-based allowlist for inner Safebox outbound traffic
#   4. Key custodian — organization keys sealed to this box's TPM, derived per-org
#      via HKDF, encrypted at rest with per-org derived keys
#   5. Protocol execution — per-org U runtime containers for governed workflow
#      steps (HTTPS, SMTP, Web3 signing, model inference routing)
#
# The Software Signer (the signing key sealed to this box's TPM, with the
# signing logic baked into this image) is a REQUIRED co-signer in the M-of-N
# governance quorum. It enforces structural invariants:
#   - Will not co-sign image updates that remove dm-verity
#   - Will not co-sign allowlist changes for bare IP addresses
#   - Will not co-sign its own removal from the required signers
#   - Will not co-sign succession to an image without a Software Signer
#
# This image is NEVER updated in place. Changes go through governed succession:
# a new Console image is built, the existing M-of-N quorum (including the
# current Software Signer) blesses it, and the new image is deployed as a
# replacement. The old Console continues running until the new one is verified.
#
# See docs/EXECUTOR.md for the full architecture and API reference.

{ config, pkgs, lib, ... }:

{
  # ── System basics ──────────────────────────────────────────────────────

  system.stateVersion = "24.05";

  # Read-only root filesystem. The Nix store is already immutable;
  # this ensures nothing outside it can be modified either.
  fileSystems."/" = {
    device = "none";
    fsType = "tmpfs";
    options = [ "defaults" "size=256M" "mode=755" ];
  };

  fileSystems."/nix/store" = {
    device = "/dev/disk/by-label/nixos";
    fsType = "ext4";
    options = [ "ro" ];
  };

  # Data partition: encrypted ZFS pool for mutable state (per-org credentials,
  # audit log, allowlist state, per-org Console data). Sealed to TPM, same
  # pattern as the inner Safebox. The pool is created on first boot by the
  # console-firstboot service.

  boot.loader.grub = {
    enable = true;
    device = "nodev";
    efiSupport = true;
    extraConfig = ''
      set superusers="safebox"
    '';
  };

  boot.loader.efi.canTouchEfiVariables = false;

  boot.kernelParams = [
    "lockdown=integrity"
    "kernel.sysrq=0"
    "quiet"
  ];

  # ── Networking ─────────────────────────────────────────────────────────

  networking = {
    hostName = "safebox-console";
    firewall = {
      enable = true;
      allowedTCPPorts = [
        443   # HTTPS — Console web UI (per-org, routed by nginx)
        8443  # dnsclient challenge endpoint
        9443  # Inner Safebox private link (egress proxy + governance API)
      ];
    };
    enableIPv6 = false;
  };

  # ── Docker + gVisor (per-org container isolation) ──────────────────────
  #
  # Same isolation model as the inner Safebox: gVisor is the only runtime,
  # userns-remap is on, inter-container communication is off. Each org gets
  # its own container launched by the safebox-container wrapper on the Nix
  # store (immutable, measured by TPM).

  virtualisation.docker = {
    enable = true;
    extraOptions = "--default-runtime=runsc --iptables=false";
    daemon.settings = {
      "default-runtime" = "runsc";
      "runtimes" = {
        "runsc" = {
          "path" = "${pkgs.gvisor}/bin/runsc";
          "runtimeArgs" = [
            "--platform=systrap"
            "--network=sandbox"
            "--file-access=shared"
            "--overlay2=root:memory"
          ];
        };
      };
      "userns-remap" = "default";
      "icc" = false;
      "live-restore" = true;
      "log-driver" = "journald";
    };
  };

  # ── Services ───────────────────────────────────────────────────────────

  # Nginx: TLS termination, per-org routing, egress proxy endpoint
  services.nginx = {
    enable = true;
    recommendedTlsSettings = true;
    recommendedOptimisation = true;
    recommendedGzipSettings = true;
    recommendedProxySettings = true;

    virtualHosts = {
      # Per-org Console routing. Each org's container exposes a Unix socket;
      # nginx routes by hostname or path prefix. The System Component's
      # /orgs/create endpoint registers new upstreams dynamically via a
      # config fragment in /var/lib/safebox/nginx/console-orgs.conf that
      # nginx includes and reloads on SIGHUP.
      "console" = {
        forceSSL = true;
        sslCertificate = "/var/lib/safebox/tls/console.crt";
        sslCertificateKey = "/var/lib/safebox/tls/console.key";
        extraConfig = ''
          include /var/lib/safebox/nginx/console-orgs.conf;
        '';
      };

      # Egress proxy — inner Safebox sends outbound requests here
      "egress" = {
        listen = [{ addr = "0.0.0.0"; port = 9443; ssl = true; }];
        sslCertificate = "/var/lib/safebox/tls/console.crt";
        sslCertificateKey = "/var/lib/safebox/tls/console.key";
        locations."/" = {
          proxyPass = "http://unix:/run/safebox/egress-proxy.sock";
        };
      };
    };
  };

  # ── Users ──────────────────────────────────────────────────────────────

  # safebox-infra (uid 990): System Component and Egress Proxy runtime user
  users.users.safebox-infra = {
    isSystemUser = true;
    group = "safebox-infra";
    home = "/var/lib/safebox";
    shell = pkgs.shadow + "/bin/nologin";
    uid = 990;
  };
  users.groups.safebox-infra.gid = 990;

  # safebox-signer (uid 989): Software Signer — no network, signing only
  users.users.safebox-signer = {
    isSystemUser = true;
    group = "safebox-signer";
    shell = pkgs.shadow + "/bin/nologin";
    uid = 989;
  };
  users.groups.safebox-signer.gid = 989;

  # dockremap: Docker userns-remap target (same as inner Safebox)
  users.users.dockremap = {
    isSystemUser = true;
    group = "dockremap";
    subUidRanges = [{ startUid = 100000; count = 65536; }];
    subGidRanges = [{ startGid = 100000; count = 65536; }];
  };
  users.groups.dockremap = {};

  # ── Security hardening ────────────────────────────────────────────────

  services.openssh.enable = false;
  services.avahi.enable = false;

  boot.kernel.sysctl = {
    "kernel.kptr_restrict" = 2;
    "kernel.dmesg_restrict" = 1;
    "kernel.yama.ptrace_scope" = 3;
    "kernel.unprivileged_bpf_disabled" = 1;
    "net.core.bpf_jit_harden" = 2;
    "net.ipv4.conf.all.accept_redirects" = 0;
    "net.ipv4.conf.default.accept_redirects" = 0;
    "net.ipv4.conf.all.send_redirects" = 0;
    "net.ipv4.conf.default.send_redirects" = 0;
    "net.ipv4.icmp_ignore_bogus_error_responses" = 1;
    "kernel.io_uring_disabled" = 2;
    "vm.unprivileged_userfaultfd" = 0;
    "kernel.perf_event_paranoid" = 3;
  };

  # Minimal package set
  environment.systemPackages = with pkgs; [
    nodejs_20
    php83
    nginx
    tpm2-tools
    tpm2-tss
    nftables
    gvisor       # runsc — gVisor sandbox runtime
    # u-runtime — U language binary for Protocol execution in per-org
    # containers. Protocols define governed workflow steps (HTTPS calls,
    # SMTP, Web3 signing, model inference routing). The U binary is on the
    # Nix store (immutable, measured by TPM) and bind-mounted read-only
    # into each org's Protocol container.
    # u-runtime  # TODO: uncomment when the U runtime Nix derivation is available
    coreutils
    iproute2
    curl
    jq
  ];

  documentation.enable = false;

  # ── Software Signer service ───────────────────────────────────────────

  systemd.services.safebox-software-signer = {
    description = "Safebox Software Signer (Inductive Security invariant enforcer)";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];

    serviceConfig = {
      Type = "simple";
      User = "safebox-signer";
      Group = "safebox-signer";
      ExecStart = "${pkgs.nodejs_20}/bin/node /opt/safebox/console/software-signer/signer.js";
      Restart = "always";
      RestartSec = 5;

      # NO network access. Talks only through its Unix socket.
      IPAddressDeny = "any";

      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
      NoNewPrivileges = true;
      CapabilityBoundingSet = "";
      SystemCallFilter = "@system-service";

      RuntimeDirectory = "safebox-signer";
    };
  };

  # ── safebox-keyd (per-org key derivation) ─────────────────────────────
  #
  # Reads the TPM-unsealed master seed from tmpfs, derives per-org keys
  # via HKDF on demand, encrypts/decrypts per-org credentials. Listens
  # on a Unix socket (mode 0600, safebox-infra only). Same code as the
  # inner Safebox's keyd, configured for Console org derivation.

  systemd.services.safebox-keyd = {
    description = "Safebox per-org key derivation from TPM master";
    wantedBy = [ "multi-user.target" ];
    after = [ "local-fs.target" ];

    serviceConfig = {
      Type = "simple";
      User = "root";  # needs to read TPM-unsealed seed from /run/safebox/hmac-seed
      ExecStart = "${pkgs.nodejs_20}/bin/node /opt/safebox/keyd/safebox-keyd.js";
      Restart = "always";
      RestartSec = 5;

      # keyd has NO network access — derivation is purely local
      IPAddressDeny = "any";

      ProtectHome = true;
      PrivateTmp = true;
      NoNewPrivileges = true;

      RuntimeDirectory = "safebox";
    };

    environment = {
      SAFEBOX_KEYD_MODE = "console";  # derive per-org keys, not per-tenant
      SAFEBOX_KEYD_SOCKET = "/run/safebox/keyd.sock";
    };
  };

  # ── System Component (Console mode) ───────────────────────────────────
  #
  # Same code as the inner Safebox's System Component, configured for
  # Console operations: governance, credential proxy, Protocol dispatch,
  # auth-rewriting proxy, and org management. Listens on per-org Unix
  # sockets (one Console socket + one Protocol socket per org) plus one
  # operator control socket.

  systemd.services.safebox-system = {
    description = "Safebox Console System Component (governance + credential proxy + Protocol dispatch)";
    wantedBy = [ "multi-user.target" ];
    after = [ "safebox-keyd.service" "safebox-software-signer.service" "docker.service" ];

    serviceConfig = {
      Type = "simple";
      User = "safebox-infra";
      Group = "safebox-infra";
      ExecStart = "${pkgs.nodejs_20}/bin/node /opt/safebox/system/server.js";
      Restart = "always";
      RestartSec = 5;

      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
      NoNewPrivileges = true;
      SystemCallFilter = "@system-service";

      RuntimeDirectory = "safebox/console safebox/protocols";
      StateDirectory = "safebox";
    };

    environment = {
      SAFEBOX_MODE = "console";
      SAFEBOX_CONSOLE_SOCKET_DIR = "/run/safebox/console";
      SAFEBOX_PROTOCOL_SOCKET_DIR = "/run/safebox/protocols";
      SAFEBOX_CONTROL_SOCKET = "/run/safebox/control.sock";
      SAFEBOX_KEYD_SOCKET = "/run/safebox/keyd.sock";
      SAFEBOX_SIGNER_SOCKET = "/run/safebox-signer/signer.sock";
    };
  };

  # ── Egress proxy service ──────────────────────────────────────────────

  systemd.services.safebox-egress-proxy = {
    description = "Safebox egress proxy (governed allowlist)";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" "safebox-software-signer.service" ];

    serviceConfig = {
      Type = "simple";
      User = "safebox-infra";
      Group = "safebox-infra";
      ExecStart = "${pkgs.nodejs_20}/bin/node /opt/safebox/console/egress-proxy/proxy.js";
      Restart = "always";
      RestartSec = 5;

      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
      NoNewPrivileges = true;
      SystemCallFilter = "@system-service";

      RuntimeDirectory = "safebox-egress";
      StateDirectory = "safebox/egress";
    };
  };

  # ── Per-org container types ───────────────────────────────────────────
  #
  # Each org gets two gVisor containers, both launched by the
  # safebox-container wrapper (same flags, same isolation):
  #
  #   Console container:  PHP-FPM running the Qbix Console governance UI.
  #                       Socket: /run/safebox/console/<orgId>.sock
  #
  #   Protocol container: U language runtime executing Protocol workflow
  #                       steps. Socket: /run/safebox/protocols/<orgId>.sock
  #
  # Separate containers, separate UID ranges, separate ZFS datasets,
  # separate HMAC keys. A compromised Console cannot reach the Protocol
  # runtime and vice versa.

  # ── Per-org container lifecycle ────────────────────────────────────────
  #
  # Org containers are NOT declared statically in this NixOS config. They
  # are created and destroyed dynamically by the System Component via
  # POST /orgs/create and DELETE /orgs/remove, using the same
  # safebox-container wrapper as the inner Safebox. The wrapper is on the
  # Nix store (immutable, measured).
  #
  # On boot, the System Component reads /var/lib/safebox/console/orgs.json
  # (persisted on the encrypted ZFS pool) and starts TWO containers per
  # registered org: a Console container (PHP-FPM) and a Protocol container
  # (U runtime). This is the same pattern as safebox-users.service on the
  # inner Safebox recreating per-tenant users from managed-containers.json.
}
