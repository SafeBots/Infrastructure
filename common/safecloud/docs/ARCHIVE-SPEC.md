# Safecloud Archive: Spec for Safecloud Team

## What this is

Instructions from Infrastructure to Safecloud for implementing the archive feature. Infrastructure does not care about the internal format — only the API. Safecloud owns the format, the packing, the key derivation, and the tree structure. Infrastructure consumes the result through the existing storage backend interface.

## The problem

Safecloud currently distributes encrypted chunks over the network via jets and drops. Infrastructure needs to also deliver chunks as pre-loaded local stores — a `.safecloud` file on a volume, in IndexedDB, on a CDN, on a USB stick. The chunks are already encrypted; the container needs no encryption of its own. A client with keys to some roots can decrypt those subtrees and nothing else.

A temporary Drop that caches chunks locally already does this informally. This makes it a first-class portable format.

## What Infrastructure needs (the API)

Infrastructure accesses archives through the standard Safecloud storage backend interface. The existing five methods are sufficient:

```
init(config)          → Promise<void>
get(cid)              → Promise<Buffer|null>
has(cid)              → Promise<boolean>
put(cid, buf)         → Promise<void>       // provisioning only
list(prefix)          → Promise<string[]>
```

If the archive has internal tree structure (which it should — see below), Infrastructure also needs:

```
tree()                → Promise<Object>     // the tree descriptor (cleartext)
resolve(path)         → Promise<{cid, size, chunkCount, children?}>
                                            // look up a node by path
subtreeCids(path)     → Promise<string[]>   // all CIDs under a subtree
```

These three are new. They let Infrastructure do:
- `tree()` — show what's in the archive without decrypting (for boot-time discovery, governance review)
- `resolve('models/llama-3-70b/')` — find the CID and size of a subtree (for partial grants, for the system component's `/models/install`)
- `subtreeCids('models/llama-3-70b/')` — get all CIDs to fetch for a subtree (for partial download, for load sharing across drops)

If these don't fit your internal model, propose alternatives. The requirement is: navigate structure without decrypting, and identify which chunks belong to a subtree.

## What the archive should have internally (recommendations, not requirements)

These are recommendations from Infrastructure's perspective. Safecloud owns the design.

### Tree structure

The archive should have a Merkle tree where:
- Leaves are encrypted chunks
- File nodes group a file's chunks
- Directory nodes group files and subdirectories
- Each node's CID is derived from its children (standard Merkle)
- The root CID is what M-of-N governance signs

The tree descriptor (the structure without the encrypted content) should be cleartext so anyone can see what's in the archive — filenames, sizes, chunk counts, subtree CIDs — without being able to decrypt.

### HKDF key derivation follows the tree

Each node should derive its encryption key from its parent's key via HKDF with the node's name (or path segment) as the info parameter:

```
rootKey
  → HKDF(rootKey, "models/")
    → HKDF(modelsKey, "llama-3-70b/")
      → HKDF(llamaKey, "layer-00.safetensors")
        → HKDF(fileKey, "chunk:0"), HKDF(fileKey, "chunk:1"), ...
```

This means a grant for a subtree (issuing the key for that node) automatically grants access to all descendants. You can go down the tree, not up. A grant for `models/llama-3-70b/` lets you decrypt every layer; it does not let you decrypt `plugins/` or derive the root key.

This may already be how Safecloud's HKDF key hierarchy works. If so, the archive tree should match it. If Safecloud uses a different derivation scheme, adapt these recommendations to fit — the requirement is subtree-granular grants, not a specific derivation path.

### Contiguous subtrees

If the format is a packed single file, chunks belonging to the same subtree should be contiguous (depth-first walk order). This means extracting a subtree reads one contiguous byte range — important for HTTP range requests on a CDN-hosted archive, and for sequential disk reads on a volume.

### Backward compatibility

The existing flat chunk format (directory of `{shard}/{cid}.bin` files) should continue to work. The new structured format is an addition, not a replacement. The storage backend should auto-detect which format it's reading.

## What Infrastructure will do with this

### Volume delivery

Pre-load an archive on a cloud block volume (EBS, persistent disk). Attach at launch. Boot-time discovery service (`safebox-discover-volumes`) finds it and registers it with the Safecloud client. The system component reads chunks at ~1GB/s locally.

### Model weight distribution

Model providers encrypt weights into archives. Tier 1 gets the full-precision subtree key. Tier 2 gets the quantized subtree key. Tier 3 gets individual expert layer keys. The archive is one file; the grants determine what you can read.

### git-remote-safecloud

`git push` encrypts packfiles and stores them. Could store them as chunks in an archive rather than as individual network-delivered chunks. The archive becomes the repo's backing store.

### Browser drops

A browser downloads a `.safecloud` file, stores it in IndexedDB, and serves chunks from it as a Drop. The archive format is what makes a Drop pre-loadable and portable.

### Partial download from CDN

A `.safecloud` file on a CDN. Client reads the tree descriptor (trailing bytes). Identifies the subtree it needs. Issues an HTTP range request for just that byte range. Decrypts with its subtree key.

## What Infrastructure does NOT need

- Infrastructure does not need to know the wire format (CBOR, JSON, custom binary). It calls the API.
- Infrastructure does not need to implement packing/unpacking. That's `safecloud-pack` or whatever CLI Safecloud provides.
- Infrastructure does not need to implement key derivation. It passes keys to the Safecloud client and the client handles decryption.
- Infrastructure does not need to verify the Merkle tree. The Safecloud client verifies CIDs against the tree; Infrastructure trusts the client.

## Deliverables from Safecloud

1. **Archive format spec** (for your own docs — Infrastructure doesn't need it)
2. **Updated storage backend** that reads the new format through the existing `get/has/list` interface, plus the three new methods (`tree`, `resolve`, `subtreeCids`)
3. **CLI tools** for creating and inspecting archives (replacing Infrastructure's placeholder `safecloud-provision-volume` and `safecloud-pack`)
4. **The format and API** — tell Infrastructure what the final interface looks like so we can update `safebox-discover-volumes` and the system component accordingly

## Current placeholders in Infrastructure

Infrastructure has placeholder implementations at:
- `common/safecloud/classes/Safecloud/Storage/Archive.js` — flat v1 reader, no tree structure
- `common/safecloud/bin/safecloud-provision-volume` — flat chunker, no HKDF tree
- `common/safecloud/bin/safecloud-pack` — flat v1 packer

These work for the flat case and can serve as a starting point or be replaced entirely. The boot-time discovery service (`bin/safebox-discover-volumes` and `safebox-safecloud-volumes.service`) is Infrastructure's and stays as-is — it just needs to know where the archive is mounted; Safecloud handles everything after that.
