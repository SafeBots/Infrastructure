#!/usr/bin/env python3
"""Integrated relying-party hardware + auditor verification.

The production path takes raw evidence; no intermediate JSON result is trusted.
The caller supplies local policy, fresh nonce and expected DER key out of band.
"""
import argparse
import base64
import datetime as dt
import fcntl
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.exceptions import InvalidSignature
from hardware.quote_verifier import verify_quote, read_bounded, require, VerificationError


def canonical(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def _unique(pairs):
    result = {}
    for k,v in pairs:
        require(k not in result, 'duplicate JSON key')
        result[k]=v
    return result


def load_json(path):
    return json.loads(read_bounded(path, 4*1024*1024), object_pairs_hook=_unique)


def timestamp(value):
    t=dt.datetime.fromisoformat(value)
    require(t.tzinfo is not None,'timezone required')
    return t


def verify_signature(key, obj, sig):
    raw=base64.b64decode(key,validate=True)
    Ed25519PublicKey.from_public_bytes(raw).verify(base64.b64decode(sig,validate=True),canonical(obj))
    return raw


def quorum(attestation, entry, policy, now):
    measurement=attestation['measurement']
    require(entry.get('measurement')==measurement,'attested measurement != approved entry')
    mid=hashlib.sha256(canonical({'cloud':attestation['cloud'],'root':attestation['root'],'m':measurement})).hexdigest()[:32]
    require(entry.get('measurement_id')==mid,'measurement ID mismatch')
    auditors=policy['auditors']; m=policy['m']
    require(type(m) is int and 1<=m<=len(auditors),'invalid quorum policy')
    keys=set(); signers=[]
    for record in entry['blessings']:
        try:
            b=record['blessing']; auditor=b['auditor']
            if (b.get('measurement_id')!=mid or b.get('measurement')!=measurement or b.get('cloud')!=attestation['cloud'] or b.get('root')!=attestation['root'] or not timestamp(b['blessed_at'])<=now<timestamp(b['expires_at'])): continue
            key=verify_signature(auditors[auditor],b,record['signature_b64'])
            if key in keys: continue
            keys.add(key); signers.append(auditor)
        except (KeyError,ValueError,TypeError,InvalidSignature): continue
    require(len(signers)>=m,f'only {len(signers)} fresh trusted signatures; requires {m}')
    return mid, sorted(signers)


def check_feeds(feeds, policy, mid, state, now):
    # Require a fresh feed from EVERY pinned auditor; one trusted revocation
    # vetoes certification. This trades availability for safety deliberately.
    auditors=policy['auditors']; seen={}; revoked=False
    old=state['feeds']; limit=policy.get('max_revocation_age_seconds',21600)
    require(type(limit) is int and 0<limit<=86400,'invalid revocation freshness policy')
    for doc in feeds:
        feed=doc['feed']; auditor=feed['auditor']
        require(auditor in auditors and auditor not in seen,'unexpected or duplicate revocation auditor')
        verify_signature(auditors[auditor],feed,doc['signature_b64'])
        issued=timestamp(feed['issued_at']); expires=timestamp(feed['next_update'])
        require(issued<=now<expires and (expires-issued).total_seconds()<=limit,'stale or future revocation feed')
        version=feed['version']; require(type(version) is int and version>=1,'invalid feed version')
        digest=hashlib.sha256(canonical(feed)).hexdigest()
        previous=old.get(auditor)
        require(previous is None or (version>previous['version'] or (version==previous['version'] and digest==previous['digest'])),'revocation rollback or equivocation')
        require(isinstance(feed['revoked'],list) and all(isinstance(x,str) for x in feed['revoked']),'invalid revoked list')
        revoked |= mid in feed['revoked']
        seen[auditor]={'version':version,'digest':digest}
    require(set(seen)==set(auditors),'fresh signed feeds required from all trusted auditors')
    return dict(old,**seen),revoked


def atomic_state(path,state):
    fd,name=tempfile.mkstemp(dir=path.parent,prefix='.attestation-state-')
    try:
        with os.fdopen(fd,'w') as f:
            json.dump(state,f,sort_keys=True); f.flush(); os.fsync(f.fileno())
        os.replace(name,path)
        d=os.open(path.parent,os.O_DIRECTORY)
        try: os.fsync(d)
        finally: os.close(d)
    finally:
        if os.path.exists(name): os.unlink(name)


def decide(att,entry,policy,feeds,state_path,nonce,now):
    mid,signers=quorum(att,entry,policy,now)
    # Lock is separate from atomically replaced state file. The relying-party
    # directory must be private, persistent, and protected against rollback.
    require(state_path.is_file(),'initialize private persistent verifier state before use')
    with open(str(state_path)+'.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        state=load_json(state_path)
        require(state.get('version')==1 and isinstance(state.get('feeds'),dict) and isinstance(state.get('nonces'),dict),'invalid verifier state')
        policy_id=hashlib.sha256(canonical(policy['auditors'])).hexdigest()
        require(state.get('auditor_policy_sha256',policy_id)==policy_id,'verifier state belongs to another auditor policy')
        state['auditor_policy_sha256']=policy_id
        updated,revoked=check_feeds(feeds,policy,mid,state,now)
        # Preserve the high-water mark even for revoked evidence.
        state['feeds']=updated
        atomic_state(state_path,state)
        require(not revoked,'measurement is REVOKED')
        key=hashlib.sha256(nonce).hexdigest()
        require(key not in state['nonces'],'replayed relying-party nonce')
        # No automatic eviction: a fresh challenge must never be reused.
        require(len(state['nonces'])<20000,'nonce ledger full; rotate verifier state through trusted operational procedure')
        state['nonces'][key]=now.isoformat(); atomic_state(state_path,state)
    return {'ok':True,'measurement_id':mid,'signers':signers,**att}


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--attestation',type=Path,required=True,help='raw vendor quote (JSON only in explicit fixture mode)')
    ap.add_argument('--approved-entry',type=Path,required=True)
    ap.add_argument('--trust-policy',type=Path,required=True)
    ap.add_argument('--revocation-feed',type=Path,action='append',default=[])
    ap.add_argument('--state',type=Path)
    ap.add_argument('--nonce',help='fresh 32-byte relying-party challenge in hex')
    ap.add_argument('--public-key',type=Path,help='expected DER SubjectPublicKeyInfo')
    ap.add_argument('--test-fixture',action='store_true',help='synthetic auditor tests only')
    args=ap.parse_args()
    try:
        entry=load_json(args.approved_entry); policy=load_json(args.trust_policy); now=dt.datetime.now(dt.timezone.utc)
        if args.test_fixture:
            att=load_json(args.attestation)
            require(att.get('_hardware_verified') is True,'fixture has not passed hardware-root marker')
            mid,signers=quorum(att,entry,policy,now)
            for p in args.revocation_feed:
                d=load_json(p); require(mid not in d.get('feed',d).get('revoked',[]),'measurement is REVOKED')
            print('TEST FIXTURE ONLY: auditor PKI passed; NOT a hardware trust decision')
            return
        require(args.state is not None and args.nonce and args.public_key and args.revocation_feed,'production requires raw quote, local nonce/key, persistent state and signed revocation feeds')
        cfg=policy['hardware']; cloud=cfg['cloud']; tech=cfg['tech']
        nonce=bytes.fromhex(args.nonce); public_key=read_bounded(args.public_key,1024)
        att=verify_quote(read_bounded(args.attestation),cloud,tech,cfg,nonce,public_key)
        result=decide(att,entry,policy,[load_json(p) for p in args.revocation_feed],args.state,nonce,now)
        print(json.dumps(result,sort_keys=True))
    except Exception as e:
        sys.exit(f'NOT KOSHER: {type(e).__name__}: {e}')


if __name__=='__main__': main()
