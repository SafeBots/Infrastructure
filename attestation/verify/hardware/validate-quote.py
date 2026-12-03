#!/usr/bin/env python3
"""Diagnostic raw-quote verifier. Output is never accepted as production proof.
Use ../verify-attestation.py for the integrated hardware and auditor decision.
"""
import argparse
import json
import sys
from pathlib import Path
from quote_verifier import verify_quote, read_bounded


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--quote',type=Path,required=True)
    ap.add_argument('--trust-policy',type=Path,required=True)
    ap.add_argument('--nonce',required=True)
    ap.add_argument('--public-key',type=Path,required=True)
    ap.add_argument('--out',type=Path,required=True)
    args=ap.parse_args()
    try:
        cfg=json.loads(read_bounded(args.trust_policy,4*1024*1024))['hardware']
        result=verify_quote(read_bounded(args.quote),cfg['cloud'],cfg['tech'],cfg,bytes.fromhex(args.nonce),read_bounded(args.public_key,1024))
        args.out.write_text(json.dumps(dict(result,diagnostic_only=True),indent=2)+'\n')
    except Exception as e:
        sys.exit(f'HARDWARE-VERIFY FAIL: {type(e).__name__}: {e}')

if __name__=='__main__': main()
