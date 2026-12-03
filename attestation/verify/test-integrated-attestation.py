#!/usr/bin/env python3
"""Synthetic PKI/COSE regression tests; not vendor hardware evidence."""
import base64
import datetime as dt
import hashlib
import importlib.util
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, utils
from cryptography.x509.oid import NameOID
from hardware import quote_verifier as q

spec=importlib.util.spec_from_file_location('integrated',Path(__file__).with_name('verify-attestation.py'))
v=importlib.util.module_from_spec(spec); spec.loader.exec_module(v)

def b64(value): return base64.b64encode(value).decode()

def make_cert(subject, issuer, key, signing_key, ca, now):
    return (x509.CertificateBuilder().subject_name(subject).issuer_name(issuer)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-dt.timedelta(days=1)).not_valid_after(now+dt.timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=ca,path_length=1 if ca else None),critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,data_encipherment=False,key_agreement=False,key_cert_sign=ca,crl_sign=ca,encipher_only=None,decipher_only=None),critical=True)
            .sign(signing_key,hashes.SHA384()))

class TestIntegrated(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.now=dt.datetime.now(dt.timezone.utc)
        rootkey=ec.generate_private_key(ec.SECP384R1()); cls.leafkey=ec.generate_private_key(ec.SECP384R1())
        rootname=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ROOT')]); leafname=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST LEAF')])
        cls.root=make_cert(rootname,rootname,rootkey,rootkey,True,cls.now)
        cls.leaf=make_cert(leafname,rootname,cls.leafkey,rootkey,False,cls.now)
        cls.nonce=os.urandom(32)
        cls.public_key=ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo)
        cls.doc={'module_id':'synthetic','timestamp':int(cls.now.timestamp()*1000),'digest':'SHA384','certificate':cls.leaf.public_bytes(serialization.Encoding.DER),'cabundle':[cls.root.public_bytes(serialization.Encoding.DER)],'nonce':cls.nonce,'public_key':cls.public_key,'nitrotpm_pcrs':{i:bytes([i])*48 for i in (4,7,12)}}
    def envelope(self,doc=None,protected=None,tag=True):
        protected=q.encode_cbor({1:-35}) if protected is None else protected
        payload=q.encode_cbor(self.doc if doc is None else doc)
        sig=self.leafkey.sign(q.encode_cbor(['Signature1',protected,b'',payload]),ec.ECDSA(hashes.SHA384()))
        r,s=utils.decode_dss_signature(sig)
        return (b'\xd2' if tag else b'')+q.encode_cbor([protected,{},payload,r.to_bytes(48,'big')+s.to_bytes(48,'big')])
    def verify(self,data=None,nonce=None,key=None):
        return q._verify_nitro(self.envelope() if data is None else data,self.root,self.nonce if nonce is None else nonce,self.public_key if key is None else key,self.now)
    def test_signed_pcrs(self):
        self.assertEqual(self.verify()['measurement']['PCR12'],'0c'*48)
        self.assertEqual(self.verify(self.envelope(tag=False))['root'],'nitrotpm')
    def test_signature_tamper(self):
        data=self.envelope(); data=data[:-1]+bytes([data[-1]^1])
        with self.assertRaises(Exception): self.verify(data)
    def test_payload_tamper(self):
        a=q.decode_cbor(self.envelope()); doc=q.decode_cbor(a[2]); doc['nitrotpm_pcrs'][4]=b'x'*48; a[2]=q.encode_cbor(doc)
        with self.assertRaises(Exception): self.verify(q.encode_cbor(a))
    def test_nonce(self):
        with self.assertRaises(q.VerificationError): self.verify(nonce=os.urandom(32))
    def test_key(self):
        key=ed25519.Ed25519PrivateKey.generate().public_key().public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo)
        with self.assertRaises(q.VerificationError): self.verify(key=key)
    def test_stale(self):
        with self.assertRaises(q.VerificationError): self.verify(self.envelope(dict(self.doc,timestamp=1)))
    def test_missing_pcr(self):
        with self.assertRaises(q.VerificationError): self.verify(self.envelope(dict(self.doc,nitrotpm_pcrs={4:b'x'*48})))
    def test_wrong_algorithm(self):
        with self.assertRaises(q.VerificationError): self.verify(self.envelope(protected=q.encode_cbor({1:-7})))
    def test_duplicate_cbor(self):
        with self.assertRaises(q.VerificationError): q.decode_cbor(bytes.fromhex('a201020103'))
    def test_trailing_cbor(self):
        with self.assertRaises(q.VerificationError): self.verify(self.envelope()+b'\x00')
    def test_synthetic_root_never_production(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)/'root.pem'; root.write_bytes(self.root.public_bytes(serialization.Encoding.PEM))
            with self.assertRaisesRegex(q.VerificationError,'fingerprint'): q.verify_nitro(self.envelope(),root,self.nonce,self.public_key)
    def test_tdx_offsets_and_debug(self):
        data=bytearray(637); struct.pack_into('<HHI',data,0,4,2,0x81); struct.pack_into('<I',data,632,1)
        expected=q.report_binding(self.nonce,self.public_key); data[568:632]=expected; data[184:232]=b'x'*48
        self.assertEqual(q._tdx_fields(bytes(data),expected)['MRTD'],'78'*48)
        data[168]=1
        with self.assertRaisesRegex(q.VerificationError,'debug'): q._tdx_fields(bytes(data),expected)
    def test_tdx_reject_wrong_version(self):
        with self.assertRaises(q.VerificationError): q._tdx_fields(bytes(637),bytes(64))
    def test_tdx_result_and_collateral(self):
        data=bytearray(637); struct.pack_into('<HHI',data,0,4,2,0x81); struct.pack_into('<I',data,632,1); expected=q.report_binding(self.nonce,self.public_key); data[568:632]=expected
        class FakeFn:
            def __init__(self,rc,expired,result): self.rc=rc; self.expired=expired; self.result=result
            def __call__(self,*args): args[4]._obj.value=self.expired; args[5]._obj.value=self.result; return self.rc
        class FakeLib:
            def __init__(self,values): self.tdx_qv_verify_quote=FakeFn(*values)
        with tempfile.NamedTemporaryFile() as lib:
            for status in [(1,0,0),(0,1,0),(0,0,0xa002)]:
                with patch.object(q.ctypes,'CDLL',return_value=FakeLib(status)):
                    with self.assertRaises(q.VerificationError): q.verify_tdx(bytes(data),lib.name,expected)
            with patch.object(q.ctypes,'CDLL',return_value=FakeLib((0,0,0))): self.assertEqual(q.verify_tdx(bytes(data),lib.name,expected)['root'],'tdx')
    def test_snp_reject_debug_and_bad_report(self):
        data=bytearray(1184); struct.pack_into('<I',data,0,2); struct.pack_into('<Q',data,8,1<<19)
        expected=q.report_binding(self.nonce,self.public_key); data[0x50:0x90]=expected
        with self.assertRaisesRegex(q.VerificationError,'debug'): q.verify_snp(bytes(data),{},expected)
        with self.assertRaises(q.VerificationError): q.verify_snp(bytes(1),{},expected)
    def setup_pki(self):
        att=dict(self.verify(),cloud='aws'); mid=hashlib.sha256(v.canonical({'cloud':'aws','root':'nitrotpm','m':att['measurement']})).hexdigest()[:32]
        sk=ed25519.Ed25519PrivateKey.generate(); pk=b64(sk.public_key().public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw))
        policy={'m':1,'auditors':{'auditor':pk}}
        b={'auditor':'auditor','measurement_id':mid,'measurement':att['measurement'],'cloud':'aws','root':'nitrotpm','blessed_at':(self.now-dt.timedelta(minutes=1)).isoformat(),'expires_at':(self.now+dt.timedelta(hours=1)).isoformat()}
        entry={'measurement_id':mid,'measurement':att['measurement'],'blessings':[{'blessing':b,'signature_b64':b64(sk.sign(v.canonical(b)))}]}
        def feed(version=1,revoked=None):
            f={'auditor':'auditor','version':version,'issued_at':(self.now-dt.timedelta(minutes=1)).isoformat(),'next_update':(self.now+dt.timedelta(minutes=30)).isoformat(),'revoked':revoked or []}
            return {'feed':f,'signature_b64':b64(sk.sign(v.canonical(f)))}
        return att,mid,policy,entry,feed
    def test_integrated_quorum_and_replay(self):
        a,mid,p,e,f=self.setup_pki()
        with tempfile.TemporaryDirectory() as d:
            state=Path(d)/'state'; state.write_text('{"version":1,"feeds":{},"nonces":{}}')
            self.assertTrue(v.decide(a,e,p,[f()],state,self.nonce,self.now)['ok'])
            with self.assertRaisesRegex(q.VerificationError,'replayed'): v.decide(a,e,p,[f()],state,self.nonce,self.now)
    def test_revocation_and_rollback(self):
        a,mid,p,e,f=self.setup_pki()
        with tempfile.TemporaryDirectory() as d:
            state=Path(d)/'state'; state.write_text('{"version":1,"feeds":{},"nonces":{}}')
            with self.assertRaisesRegex(q.VerificationError,'REVOKED'): v.decide(a,e,p,[f(2,[mid])],state,self.nonce,self.now)
            with self.assertRaisesRegex(q.VerificationError,'rollback'): v.decide(a,e,p,[f(1)],state,self.nonce,self.now)
            with self.assertRaisesRegex(q.VerificationError,'equivocation'): v.decide(a,e,p,[f(2)],state,self.nonce,self.now)
    def test_unsigned_or_missing_feed(self):
        a,mid,p,e,f=self.setup_pki(); doc=f(); doc['feed']['revoked']=[mid]
        state={'feeds':{},'nonces':{}}
        with self.assertRaises(Exception): v.check_feeds([doc],p,mid,state,self.now)
        with self.assertRaises(q.VerificationError): v.check_feeds([],p,mid,state,self.now)
    def test_blessing_duplicate_key_and_tamper(self):
        a,mid,p,e,f=self.setup_pki(); e['blessings']*=2; p['m']=2; p['auditors']['alias']=p['auditors']['auditor']
        with self.assertRaises(q.VerificationError): v.quorum(a,e,p,self.now)
        p['m']=1; a['measurement']['PCR4']='bad'
        with self.assertRaises(q.VerificationError): v.quorum(a,e,p,self.now)
    def test_json_boolean_not_production(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'a.json'; p.write_text('{"_hardware_verified":true}')
            res=subprocess.run([sys.executable,str(Path(__file__).with_name('verify-attestation.py')),'--attestation',str(p),'--approved-entry',str(p),'--trust-policy',str(p)],capture_output=True,text=True)
            self.assertNotEqual(res.returncode,0); self.assertNotIn('"ok": true',res.stdout)

if __name__=='__main__': unittest.main(verbosity=2)
