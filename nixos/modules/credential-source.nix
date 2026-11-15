# credential-source.nix — secrets-manager credential backend for Safebox.
#
# Replaces flat-file credential storage with a pluggable backend.
# Auto-enabled on cloud deployments; disabled (file backend) on dev/on-prem
# unless explicitly configured.
#
# On AWS: uses Secrets Manager via the instance's IAM role.
# On GCP: uses Secret Manager via the attached service account.
# On-prem: uses HashiCorp Vault (AppRole or Kubernetes auth).
#
# The credential source module caches fetched values in-process with a
# configurable TTL. The flat-file path (keyd → tmpfs) remains the fallback.
{ config, lib, pkgs, ... }:
let
  cfg = config.safebox.credentialSource;
  isCloud = config.safebox.cloud or "dev" != "dev";
in {
  options.safebox.credentialSource = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = isCloud;
      description = ''
        Enable the secrets-manager credential backend. Defaults to true on
        cloud deployments (safebox.cloud != "dev"), false on dev/on-prem.
        When disabled, the file backend is used (keyd-managed tmpfs keys).
      '';
    };

    backend = lib.mkOption {
      type = lib.types.enum [ "auto" "file" "aws" "gcp" "vault" ];
      default = "auto";
      description = ''
        Which credential backend to use. "auto" detects from the cloud
        provider. "file" forces the flat-file path (keyd/tmpfs). "aws",
        "gcp", "vault" select the corresponding secrets manager.
      '';
    };

    ttlSec = lib.mkOption {
      type = lib.types.int;
      default = 300;
      description = "In-process cache TTL in seconds for fetched credentials.";
    };

    # ── AWS-specific ──────────────────────────────────────────────────────
    aws = {
      secretPrefix = lib.mkOption {
        type = lib.types.str;
        default = "safebox/";
        description = "Prefix for secret names in AWS Secrets Manager.";
      };
      region = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "AWS region (auto-detected from instance metadata if null).";
      };
    };

    # ── GCP-specific ──────────────────────────────────────────────────────
    gcp = {
      project = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "GCP project ID (auto-detected from metadata server if null).";
      };
    };

    # ── Vault-specific ────────────────────────────────────────────────────
    vault = {
      addr = lib.mkOption {
        type = lib.types.str;
        default = "https://127.0.0.1:8200";
        description = "Vault server address.";
      };
      authMethod = lib.mkOption {
        type = lib.types.enum [ "approle" "kubernetes" "token" ];
        default = "approle";
        description = "Vault authentication method.";
      };
      roleId = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "AppRole role_id (not secret — baked into config).";
      };
      secretIdFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = ''
          Path to a file containing the one-time secret_id.
          Delivered by provisioning (Ansible, Puppet) and consumed once.
        '';
      };
      k8sRole = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Kubernetes auth role name.";
      };
      secretPathPrefix = lib.mkOption {
        type = lib.types.str;
        default = "secret/data/safebox/";
        description = "Vault KV path prefix for Safebox secrets.";
      };
      namespace = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Vault namespace (enterprise feature). Null for OSS.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    # ── Environment variables for the system component and runners ───────
    # These are picked up by credential-source.js and credential_source.py.
    safebox.systemEnvironment = {
      SAFEBOX_CREDENTIAL_BACKEND =
        if cfg.backend != "auto" then cfg.backend
        else "";  # empty = auto-detect in the module
      SAFEBOX_CREDENTIAL_TTL_SEC = toString cfg.ttlSec;
    }
    // lib.optionalAttrs (cfg.backend == "aws" || cfg.backend == "auto") {
      SAFEBOX_AWS_SECRET_PREFIX = cfg.aws.secretPrefix;
    }
    // lib.optionalAttrs (cfg.aws.region != null) {
      AWS_REGION = cfg.aws.region;
    }
    // lib.optionalAttrs (cfg.gcp.project != null) {
      SAFEBOX_GCP_PROJECT = cfg.gcp.project;
    }
    // lib.optionalAttrs (cfg.backend == "vault") ({
      VAULT_ADDR = cfg.vault.addr;
      VAULT_SECRET_PATH_PREFIX = cfg.vault.secretPathPrefix;
    }
    // lib.optionalAttrs (cfg.vault.roleId != null) {
      VAULT_ROLE_ID = cfg.vault.roleId;
    }
    // lib.optionalAttrs (cfg.vault.k8sRole != null) {
      VAULT_K8S_ROLE = cfg.vault.k8sRole;
    }
    // lib.optionalAttrs (cfg.vault.namespace != null) {
      VAULT_NAMESPACE = cfg.vault.namespace;
    });

    # ── Vault secret_id delivery (one-time, consumed at first boot) ──────
    systemd.services."safebox-vault-secret-id" = lib.mkIf
      (cfg.backend == "vault" && cfg.vault.authMethod == "approle" && cfg.vault.secretIdFile != null)
    {
      description = "Deliver Vault secret_id to the system component (one-time)";
      wantedBy = [ "safebox-infra.service" ];
      before = [ "safebox-infra.service" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = false;
        ExecStart = pkgs.writeShellScript "deliver-vault-secret-id" ''
          if [ -f "${cfg.vault.secretIdFile}" ]; then
            export VAULT_SECRET_ID="$(cat "${cfg.vault.secretIdFile}")"
            # Write to a tmpfs location the system component can read once
            echo "$VAULT_SECRET_ID" > /run/safebox/vault-secret-id
            chmod 0400 /run/safebox/vault-secret-id
            chown safebox-infra:safebox-infra /run/safebox/vault-secret-id
            # Delete the original — it's single-use
            rm -f "${cfg.vault.secretIdFile}"
          fi
        '';
      };
    };

    # ── IAM policy assertion (documentation, not enforcement) ─────────────
    assertions = [
      {
        assertion = cfg.backend != "aws" || config.safebox.cloud or "dev" == "aws";
        message = "credential-source: aws backend requires safebox.cloud = aws";
      }
      {
        assertion = cfg.backend != "gcp" || config.safebox.cloud or "dev" == "gcp";
        message = "credential-source: gcp backend requires safebox.cloud = gcp";
      }
      {
        assertion = cfg.backend != "vault" ||
          (cfg.vault.roleId != null || cfg.vault.k8sRole != null || builtins.getEnv "VAULT_TOKEN" != "");
        message = "credential-source/vault: set vault.roleId (AppRole), vault.k8sRole (K8s), or VAULT_TOKEN";
      }
    ];
  };
}
