"""
credential_source.py — pluggable credential backend for model runners.

Replaces the flat-file read in safebox_auth.py with a backend-abstracted
fetch that goes through a secrets manager on cloud deployments and falls
back to the filesystem elsewhere.

Backends:
  file   — read from a local path (default)
  aws    — AWS Secrets Manager via instance IAM role
  gcp    — GCP Secret Manager via metadata-server identity
  vault  — HashiCorp Vault via AppRole or Kubernetes auth

Selection: SAFEBOX_CREDENTIAL_BACKEND env var. If unset, auto-detects
from /sys/devices/virtual/dmi/id/board_vendor (same heuristic as the
Node.js instanceIdentity.js).

Caching: in-process with configurable TTL. On fetch failure, returns the
stale cached value if one exists.
"""
from __future__ import annotations

import base64
import json
import os
import ssl
import time
import urllib.request
import urllib.error
from pathlib import Path
from typing import Optional

# ── Configuration ────────────────────────────────────────────────────────────

BACKEND = os.getenv("SAFEBOX_CREDENTIAL_BACKEND")  # None = auto-detect
TTL_SEC = int(os.getenv("SAFEBOX_CREDENTIAL_TTL_SEC", "300"))

# AWS
AWS_SECRET_PREFIX = os.getenv("SAFEBOX_AWS_SECRET_PREFIX", "safebox/")
AWS_REGION = os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION")

# GCP
GCP_PROJECT = os.getenv("SAFEBOX_GCP_PROJECT")

# Vault
VAULT_ADDR = os.getenv("VAULT_ADDR", "https://127.0.0.1:8200")
VAULT_ROLE_ID = os.getenv("VAULT_ROLE_ID")
VAULT_SECRET_ID = os.getenv("VAULT_SECRET_ID")
VAULT_K8S_ROLE = os.getenv("VAULT_K8S_ROLE")
VAULT_SECRET_PATH_PREFIX = os.getenv("VAULT_SECRET_PATH_PREFIX", "secret/data/safebox/")
VAULT_NAMESPACE = os.getenv("VAULT_NAMESPACE")


# ── Cache ────────────────────────────────────────────────────────────────────

_cache: dict[str, tuple[bytes, float]] = {}  # name → (value, fetched_at)


def _get_cached(name: str) -> Optional[bytes]:
    entry = _cache.get(name)
    if entry is None:
        return None
    return entry[0]


def _is_fresh(name: str) -> bool:
    entry = _cache.get(name)
    if entry is None:
        return False
    return (time.time() - entry[1]) < TTL_SEC


def _put_cache(name: str, value: bytes) -> None:
    _cache[name] = (value, time.time())


# ── Cloud detection ──────────────────────────────────────────────────────────

def _detect_cloud() -> str:
    """Detect cloud provider from DMI vendor, matching instanceIdentity.js."""
    try:
        vendor = Path("/sys/devices/virtual/dmi/id/board_vendor").read_text().strip()
        if "Amazon" in vendor:
            return "aws"
        if "Google" in vendor:
            return "gcp"
        if "Microsoft" in vendor:
            return "azure"
    except OSError:
        pass
    return "dev"


# ── FileCredentialSource ─────────────────────────────────────────────────────

class FileCredentialSource:
    name = "file"

    def fetch(self, credential_name: str) -> bytes:
        p = self._resolve(credential_name)
        return Path(p).read_bytes()

    @staticmethod
    def _resolve(credential_name: str) -> str:
        if credential_name == "model-api":
            return os.getenv("HMAC_KEY_PATH", "/etc/safebox/model-api.key")
        if credential_name == "operator":
            keys_dir = os.getenv("SAFEBOX_SYSTEM_KEYS_DIR", "/run/safebox/keys")
            return os.path.join(keys_dir, "_operator", "control.hmac")
        if credential_name.startswith("tenant/"):
            keys_dir = os.getenv("SAFEBOX_SYSTEM_KEYS_DIR", "/run/safebox/keys")
            tenant = credential_name[7:]
            return os.path.join(keys_dir, tenant, "instance.hmac")
        if credential_name == "seed":
            return os.getenv("SAFEBOX_SYSTEM_SECRET", "/run/safebox/hmac-seed")
        raise ValueError(f"unknown credential name: {credential_name}")

    def close(self) -> None:
        pass


# ── AwsCredentialSource ──────────────────────────────────────────────────────

class AwsCredentialSource:
    name = "aws"

    def __init__(self) -> None:
        self._client = None

    def _ensure_client(self):
        if self._client is not None:
            return
        try:
            import boto3  # noqa: F811 — optional dependency
            self._client = boto3.client("secretsmanager", region_name=AWS_REGION)
        except ImportError:
            raise RuntimeError(
                "[credential-source/aws] boto3 is required. "
                "pip install boto3 or switch to SAFEBOX_CREDENTIAL_BACKEND=file."
            )

    def fetch(self, credential_name: str) -> bytes:
        self._ensure_client()
        secret_id = AWS_SECRET_PREFIX + credential_name
        resp = self._client.get_secret_value(SecretId=secret_id)
        if "SecretBinary" in resp and resp["SecretBinary"]:
            return resp["SecretBinary"]
        if "SecretString" in resp and resp["SecretString"]:
            return base64.b64decode(resp["SecretString"])
        raise RuntimeError(f"[credential-source/aws] {secret_id}: no binary or string value")

    def close(self) -> None:
        pass


# ── GcpCredentialSource ──────────────────────────────────────────────────────

class GcpCredentialSource:
    name = "gcp"

    def __init__(self) -> None:
        self._token: Optional[str] = None
        self._token_expiry: float = 0
        self._project: Optional[str] = GCP_PROJECT

    def _get_token(self) -> str:
        if self._token and time.time() < self._token_expiry:
            return self._token
        req = urllib.request.Request(
            "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
            headers={"Metadata-Flavor": "Google"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read())
        self._token = data["access_token"]
        self._token_expiry = time.time() + data["expires_in"] - 60
        return self._token

    def _get_project(self) -> str:
        if self._project:
            return self._project
        req = urllib.request.Request(
            "http://metadata.google.internal/computeMetadata/v1/project/project-id",
            headers={"Metadata-Flavor": "Google"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            self._project = resp.read().decode().strip()
        return self._project

    def fetch(self, credential_name: str) -> bytes:
        token = self._get_token()
        project = self._get_project()
        secret_name = "safebox-" + credential_name.replace("/", "-")
        url = (
            f"https://secretmanager.googleapis.com/v1/projects/{project}"
            f"/secrets/{secret_name}/versions/latest:access"
        )
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read())
        return base64.b64decode(data["payload"]["data"])

    def close(self) -> None:
        pass


# ── VaultCredentialSource ────────────────────────────────────────────────────

class VaultCredentialSource:
    name = "vault"

    def __init__(self) -> None:
        self._token: Optional[str] = None
        self._token_expiry: float = 0

    def _authenticate(self) -> str:
        if self._token and time.time() < self._token_expiry:
            return self._token

        headers: dict[str, str] = {}
        if VAULT_NAMESPACE:
            headers["X-Vault-Namespace"] = VAULT_NAMESPACE

        # AppRole
        if VAULT_ROLE_ID and VAULT_SECRET_ID:
            body = json.dumps({"role_id": VAULT_ROLE_ID, "secret_id": VAULT_SECRET_ID}).encode()
            req = urllib.request.Request(
                f"{VAULT_ADDR}/v1/auth/approle/login",
                data=body,
                headers={**headers, "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read())
            return self._handle_auth(data)

        # Kubernetes
        if VAULT_K8S_ROLE:
            jwt = Path("/var/run/secrets/kubernetes.io/serviceaccount/token").read_text().strip()
            body = json.dumps({"role": VAULT_K8S_ROLE, "jwt": jwt}).encode()
            req = urllib.request.Request(
                f"{VAULT_ADDR}/v1/auth/kubernetes/login",
                data=body,
                headers={**headers, "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read())
            return self._handle_auth(data)

        # Direct token
        if os.getenv("VAULT_TOKEN"):
            self._token = os.environ["VAULT_TOKEN"]
            self._token_expiry = time.time() + 3600
            return self._token

        raise RuntimeError(
            "[credential-source/vault] no auth method. "
            "Set VAULT_ROLE_ID+VAULT_SECRET_ID, VAULT_K8S_ROLE, or VAULT_TOKEN."
        )

    def _handle_auth(self, data: dict) -> str:
        auth = data["auth"]
        self._token = auth["client_token"]
        self._token_expiry = time.time() + auth["lease_duration"]
        return self._token

    def fetch(self, credential_name: str) -> bytes:
        token = self._authenticate()
        path = VAULT_SECRET_PATH_PREFIX + credential_name
        headers: dict[str, str] = {"X-Vault-Token": token}
        if VAULT_NAMESPACE:
            headers["X-Vault-Namespace"] = VAULT_NAMESPACE
        req = urllib.request.Request(f"{VAULT_ADDR}/v1/{path}", headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read())
        # KV v2 vs v1
        value = None
        if "data" in data.get("data", {}):
            value = data["data"]["data"].get("value")
        if not value:
            value = data["data"].get("value")
        if not value:
            raise RuntimeError(f"[credential-source/vault] {path}: no .value field")
        return base64.b64decode(value)

    def close(self) -> None:
        if self._token:
            try:
                headers: dict[str, str] = {"X-Vault-Token": self._token}
                if VAULT_NAMESPACE:
                    headers["X-Vault-Namespace"] = VAULT_NAMESPACE
                req = urllib.request.Request(
                    f"{VAULT_ADDR}/v1/auth/token/revoke-self",
                    headers=headers,
                    method="POST",
                )
                urllib.request.urlopen(req, timeout=5)
            except Exception:
                pass
            self._token = None


# ── Backend resolution ───────────────────────────────────────────────────────

def _resolve_backend():
    backend = BACKEND
    if not backend:
        cloud = _detect_cloud()
        backend = cloud if cloud in ("aws", "gcp") else "file"
        # azure not yet implemented
        if backend == "azure":
            backend = "file"

    backends = {
        "file": FileCredentialSource,
        "aws": AwsCredentialSource,
        "gcp": GcpCredentialSource,
        "vault": VaultCredentialSource,
    }
    cls = backends.get(backend)
    if cls is None:
        raise ValueError(f"[credential-source] unknown backend: {backend}")
    print(f"[credential-source] backend: {backend}")
    return cls()


source = _resolve_backend()


# ── Cached get ───────────────────────────────────────────────────────────────

def get(name: str) -> bytes:
    """Fetch a credential by logical name, with caching and graceful fallback."""
    if _is_fresh(name):
        return _get_cached(name)
    try:
        value = source.fetch(name)
        _put_cache(name, value)
        return value
    except Exception as exc:
        stale = _get_cached(name)
        if stale is not None:
            print(f"[credential-source] fetch failed for {name}, returning stale: {exc}")
            return stale
        raise
