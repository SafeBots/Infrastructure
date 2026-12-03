# Safecloud Package Hash Registry

A public, append-only registry of SHA-256 hashes for every binary that runs on a Safebox. Hosted by Safecloud, queryable by anyone, so an auditor can verify a Safebox image's contents against known-good hashes without trusting the operator.

## The problem

An auditor inspecting a sealed Safebox image sees hundreds of binaries. For apt packages, they can cross-reference against Ubuntu's signed `Packages` file. For Docker images, they can check Docker Hub digests. But for Qbix-built binaries, there's no public source of truth — the auditor has to either read the source, rebuild from the same commit, or trust the operator. And even for apt packages, the cross-referencing is manual and tedious.

The registry solves this by publishing one canonical hash per binary per version, signed by the Safecloud infrastructure, so an auditor can verify any binary on a Safebox with a single lookup.

## Format

The registry is a collection of JSON documents, one per package, stored on Safecloud itself (content-addressed, immutable, signed). Each document follows this schema:

```json
{
  "registry_version": "1.0.0",
  "package": {
    "name": "qbix-sni-proxy",
    "version": "0.2.0",
    "source": {
      "type": "git",
      "repo": "https://github.com/Qbix/proxy",
      "commit": "28d0d09abc123...",
      "tag": "v0.2.0",
      "path": "src/sni.c"
    },
    "build": {
      "method": "make static",
      "toolchain": "musl-gcc 1.2.5, gcc 13.2.0",
      "flags": "-O2 -Wall -Wextra -std=gnu11 -static -lpthread",
      "reproducible": true
    }
  },
  "artifacts": [
    {
      "target": "linux-x86_64-static",
      "filename": "sni-proxy",
      "sha256": "a1b2c3d4e5f6...",
      "size": 428032,
      "signed_by": ["auditor-key-1", "auditor-key-2", "auditor-key-3"],
      "signed_at": "2026-11-20T12:00:00Z"
    }
  ],
  "dependencies": [],
  "cve_exclusions": [
    "No OpenSSL linked — entire OpenSSL CVE category excluded",
    "No HTTP parsing — HTTP/2 CVE category excluded"
  ]
}
```

For apt packages, the document wraps Ubuntu's existing metadata:

```json
{
  "registry_version": "1.0.0",
  "package": {
    "name": "nodejs",
    "version": "20.18.0-1nodesource1",
    "source": {
      "type": "apt",
      "repo": "https://deb.nodesource.com/node_20.x",
      "distribution": "noble",
      "component": "main"
    }
  },
  "artifacts": [
    {
      "target": "linux-amd64-deb",
      "filename": "nodejs_20.18.0-1nodesource1_amd64.deb",
      "sha256": "...",
      "size": 31457280,
      "upstream_verification": {
        "method": "apt Release.gpg",
        "signing_key": "NodeSource GPG key (9FD3B784BC1C6FC31A8A0A1C1655A0AB68576280)",
        "release_url": "https://deb.nodesource.com/node_20.x/dists/noble/Release"
      }
    }
  ],
  "principal_binaries": [
    {
      "path": "/usr/bin/node",
      "sha256": "...",
      "note": "The binary an auditor actually finds on disk"
    }
  ]
}
```

## Registry operations

### Publish

When a Safebox image is built and sealed, the build pipeline:

1. Runs `generate-manifest.sh` to produce the complete binary inventory
2. For each binary, looks up the package in the registry
3. For any binary not yet in the registry, publishes a new entry
4. The entry is signed by the build pipeline's attestation key
5. M-of-N auditors co-sign the entry after reviewing the build

### Query

An auditor (or automated verifier) can query the registry:

```
GET /registry/v1/package/{name}/{version}
GET /registry/v1/hash/{sha256}
GET /registry/v1/image/{image-manifest-hash}
```

The `/hash/{sha256}` endpoint is the most useful for auditing: given a binary hash found on a Safebox image, it returns the package name, version, source, and who signed it. If the hash isn't in the registry, the binary is unknown — flag it.

The `/image/{hash}` endpoint takes the hash of an entire `image-manifest.json` and returns a verification report: every binary matched or not matched, every signature valid or not.

### Storage

Registry entries are stored as Safecloud content — content-addressed, encrypted at rest, replicated across the Safecloud network. The registry index (name+version → CID) is a Merkle tree on a Safecloud Jet, providing an audit trail of every entry ever published (append-only, no deletions).

## Trust model

The registry doesn't replace verification — it makes verification practical. An auditor still doesn't have to trust the registry blindly:

1. For apt packages: the registry entry includes the upstream `Release.gpg` URL and signing key. The auditor can verify independently against Ubuntu's archive.
2. For Qbix binaries: the registry entry includes the git commit. The auditor can clone the repo, build from that commit, and compare the hash.
3. For Docker images: the registry entry includes the Docker Hub digest. The auditor can `docker pull` and compare.

The registry just saves the auditor from doing all of this for every binary on every image. If a hash matches, they know M-of-N other auditors already verified it.

## Integration with the Safebox attestation chain

The package registry is one link in the full chain:

```
AMD SEV-SNP hardware root
  → boot measurement (PCRs)
  → dm-verity root hash (filesystem integrity)
  → image-manifest.json (every binary + hash)
  → package registry (hash → provenance + auditor signatures)
  → source code (git repos, apt archives)
```

The attestation quote proves the image. The manifest proves what's in the image. The registry proves where each piece came from. The source proves what it does. Each link is independently verifiable.

## Future: automated verification

A Safebox can verify another Safebox's image by:

1. Requesting its attestation report (hardware-signed)
2. Extracting the dm-verity root hash from the report
3. Requesting its `image-manifest.json`
4. Verifying every hash in the manifest against the registry
5. Producing a verification receipt: "every binary on this Safebox matches the registry, and M-of-N auditors signed each entry"

This is the Intercloud chilling-effect model applied to software supply chains: Safeboxes don't know who's asking for their attestation, so they always have to be running the blessed image.
