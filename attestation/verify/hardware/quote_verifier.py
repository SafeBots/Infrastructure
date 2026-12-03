"""Relying-party hardware verification. Never accept a caller's verification flag.

Local policy, roots, verifier binaries and expected challenge/key are trusted
inputs. Raw evidence and certificate chains supplied by the guest are not.
"""
import ctypes
import datetime as dt
import hashlib
import hmac
import struct
import subprocess
import tempfile
import time
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from OpenSSL import crypto

AWS_ROOT_SHA256 = '641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b'
MAX_QUOTE = 128 * 1024

class VerificationError(ValueError):
    pass

def require(condition, message):
    if not condition:
        raise VerificationError(message)

def read_bounded(path, maximum=MAX_QUOTE):
    with Path(path).open('rb') as f:
        value = f.read(maximum + 1)
    require(0 < len(value) <= maximum, 'invalid input length')
    return value

def report_binding(nonce, public_key):
    require(isinstance(nonce, bytes) and len(nonce) == 32 and any(nonce), '32-byte relying-party nonce required')
    require(isinstance(public_key, bytes) and 0 < len(public_key) <= 1024, 'DER public key required')
    serialization.load_der_public_key(public_key)
    return hashlib.sha512(b'Safebox attestation v1\x00' + nonce + public_key).digest()

# Restricted definite-length CBOR profile used by AWS COSE_Sign1. Reject
# duplicate keys, trailing bytes, unsupported types/tags and oversized nesting.
# No general-purpose CBOR interpretation (floats, indefinite lengths, etc.).
class _Decoder:
    def __init__(self, data):
        self.data = data
        self.pos = 0
        self.items = 0
    def take(self, n):
        require(0 <= n <= len(self.data) - self.pos, 'truncated CBOR')
        out = self.data[self.pos:self.pos+n]
        self.pos += n
        return out
    def item(self, depth=0):
        self.items += 1
        require(depth <= 12 and self.items <= 4096, 'CBOR limits exceeded')
        byte = self.take(1)[0]
        major, extra = byte >> 5, byte & 31
        if major == 7:
            require(extra == 22, 'unsupported CBOR simple value')
            return None
        require(extra < 28, 'unsupported CBOR length')
        n = extra if extra < 24 else int.from_bytes(self.take(1 << (extra-24)), 'big')
        if extra >= 24:
            require(n >= (24,256,65536,4294967296)[extra-24], 'nonminimal CBOR length')
        if major == 0: return n
        if major == 1: return -1-n
        if major == 2: return self.take(n)
        if major == 3: return self.take(n).decode('utf-8')
        if major == 4:
            require(n <= 4096, 'CBOR array too large')
            return [self.item(depth+1) for _ in range(n)]
        if major == 5:
            require(n <= 4096, 'CBOR map too large')
            result = {}
            for _ in range(n):
                k = self.item(depth+1)
                require(type(k) in (int,str,bytes) and k not in result, 'duplicate or invalid CBOR key')
                result[k] = self.item(depth+1)
            return result
        if major == 6 and depth == 0 and n == 18:
            return self.item(depth+1)
        raise VerificationError('unsupported CBOR type')

def decode_cbor(data):
    d = _Decoder(data)
    value = d.item()
    require(d.pos == len(data), 'trailing CBOR data')
    return value

def _head(major, n):
    if n < 24: return bytes([major*32+n])
    for i, width in enumerate((1,2,4,8)):
        if n < 1 << (width*8): return bytes([major*32+24+i])+n.to_bytes(width,'big')
    raise VerificationError('CBOR integer too large')

def encode_cbor(value):
    # Used for COSE Sig_structure, not for re-encoding signed payloads.
    if type(value) is int: return _head(0,value) if value >= 0 else _head(1,-1-value)
    if isinstance(value, bytes): return _head(2,len(value))+value
    if isinstance(value, str):
        data=value.encode(); return _head(3,len(data))+data
    if isinstance(value, list): return _head(4,len(value))+b''.join(map(encode_cbor,value))
    if isinstance(value, dict): return _head(5,len(value))+b''.join(encode_cbor(k)+encode_cbor(v) for k,v in value.items())
    if value is None: return b'\xf6'
    raise VerificationError('unsupported CBOR encoder type')

def _load_cert(data):
    return x509.load_pem_x509_certificate(data) if data.startswith(b'-----BEGIN') else x509.load_der_x509_certificate(data)

def _verify_nitro(data, root, nonce, public_key, now):
    report_binding(nonce,public_key)
    cose = decode_cbor(data)
    require(isinstance(cose,list) and len(cose)==4, 'COSE_Sign1 required')
    protected, unprotected, payload, signature = cose
    require(type(protected) is bytes and decode_cbor(protected)=={1:-35} and unprotected=={}, 'unexpected COSE headers')
    require(type(payload) is bytes and type(signature) is bytes and len(signature)==96, 'invalid ES384 signature format')
    doc = decode_cbor(payload)
    require(isinstance(doc,dict), 'invalid attestation payload')
    require(type(doc.get('certificate')) is bytes and isinstance(doc.get('cabundle'),list), 'missing AWS certificate chain')
    bundle = doc['cabundle']
    require(1 <= len(bundle) <= 8 and all(type(c) is bytes for c in bundle), 'invalid CA bundle')
    certs = [x509.load_der_x509_certificate(c) for c in bundle]
    leaf = x509.load_der_x509_certificate(doc['certificate'])
    require(certs[0].fingerprint(hashes.SHA256()) == root.fingerprint(hashes.SHA256()), 'unexpected AWS root')
    store = crypto.X509Store()
    store.add_cert(crypto.X509.from_cryptography(root))
    store.set_time(now)
    # PKIX path validation including certificate validity and CA constraints.
    crypto.X509StoreContext(store, crypto.X509.from_cryptography(leaf), [crypto.X509.from_cryptography(c) for c in certs[1:]]).verify_certificate()
    require(leaf.extensions.get_extension_for_class(x509.BasicConstraints).value.ca is False, 'AWS signing leaf must not be CA')
    require(leaf.extensions.get_extension_for_class(x509.KeyUsage).value.digital_signature, 'AWS leaf cannot sign')
    key = leaf.public_key()
    require(isinstance(key,ec.EllipticCurvePublicKey) and isinstance(key.curve,ec.SECP384R1), 'ES384 key required')
    der = utils.encode_dss_signature(int.from_bytes(signature[:48],'big'),int.from_bytes(signature[48:],'big'))
    key.verify(der,encode_cbor(['Signature1',protected,b'',payload]),ec.ECDSA(hashes.SHA384()))
    require(doc.get('digest')=='SHA384' and isinstance(doc.get('module_id'),str) and bool(doc['module_id']), 'invalid Nitro metadata')
    timestamp = doc.get('timestamp')
    require(type(timestamp) is int and -30 <= now.timestamp()-timestamp/1000 <= 300, 'stale or future Nitro document')
    require(doc.get('nonce')==nonce and doc.get('public_key')==public_key, 'Nitro challenge or key mismatch')
    pcrs=doc.get('nitrotpm_pcrs')
    require(isinstance(pcrs,dict) and all(type(k) is int and 0 <= k <= 31 and type(v) is bytes and len(v) in (32,48,64) for k,v in pcrs.items()), 'invalid NitroTPM PCRs')
    require(all(i in pcrs and any(pcrs[i]) for i in (4,7,12)), 'required measured-boot PCR missing or zero')
    require(len({len(pcrs[i]) for i in (4,7,12)})==1, 'mixed PCR banks')
    # Only the mandatory three PCRs are used as the stable blessing tuple.
    return {'root':'nitrotpm','measurement':{f'PCR{i}':pcrs[i].hex() for i in (4,7,12)}}

def verify_nitro(data, root_path, nonce, public_key):
    root=_load_cert(read_bounded(root_path,16384))
    require(root.fingerprint(hashes.SHA256()).hex()==AWS_ROOT_SHA256,'AWS root fingerprint mismatch')
    return _verify_nitro(data,root,nonce,public_key,dt.datetime.now(dt.timezone.utc))

def _tdx_fields(data, expected):
    require(len(data)>=636 and struct.unpack_from('<H',data)[0]==4 and struct.unpack_from('<I',data,4)[0]==0x81,'only TDX quote v4 supported')
    require(struct.unpack_from('<H',data,2)[0]==2,'unexpected TDX attestation key type')
    require(len(data)==636+struct.unpack_from('<I',data,632)[0] and len(data)>636,'invalid TDX quote length')
    body=data[48:632]
    require(not (int.from_bytes(body[120:128],'little') & 1),'TDX debug enabled')
    require(hmac.compare_digest(body[520:584],expected),'TDX challenge/key mismatch')
    # Include runtime measurements, configuration, owner, attributes and XFAM.
    names={'MRTD':(136,184),'MRCONFIGID':(184,232),'MROWNER':(232,280),'MROWNERCONFIG':(280,328)}
    # Offsets from sgx_report2_body_t: 16 + 48 + 48 + 8 + 8 + 8 = 136.
    names.update({f'RTMR{i}':(328+48*i,376+48*i) for i in range(4)})
    measurement={name:body[a:b].hex() for name,(a,b) in names.items()}
    measurement.update(TDATTRIBUTES=body[120:128].hex(),XFAM=body[128:136].hex())
    return measurement

def verify_tdx(data, library_path, expected):
    measurement=_tdx_fields(data,expected)
    path=Path(library_path)
    require(path.is_absolute() and path.is_file(),'trusted absolute DCAP QVL library path required')
    lib=ctypes.CDLL(str(path))
    fn=lib.tdx_qv_verify_quote
    fn.argtypes=[ctypes.c_void_p,ctypes.c_uint32,ctypes.c_void_p,ctypes.c_long,ctypes.POINTER(ctypes.c_uint32),ctypes.POINTER(ctypes.c_uint32),ctypes.c_void_p,ctypes.c_uint32,ctypes.c_void_p]
    fn.restype=ctypes.c_uint32
    expired=ctypes.c_uint32(1); result=ctypes.c_uint32(0xffffffff)
    buf=ctypes.create_string_buffer(data)
    rc=fn(buf,len(data),None,int(time.time()),ctypes.byref(expired),ctypes.byref(result),None,0,None)
    require(rc==0 and expired.value==0 and result.value==0,'DCAP rejected quote, TCB status or collateral freshness')
    return {'root':'tdx','measurement':measurement}

def verify_snp(data, cfg, expected):
    require(len(data)==1184 and int.from_bytes(data[:4],'little')==2,'only SNP report v2 supported')
    require(hmac.compare_digest(data[0x50:0x90],expected),'SNP challenge/key mismatch')
    policy=int.from_bytes(data[8:16],'little'); vmpl=int.from_bytes(data[0x30:0x34],'little')
    require(not (policy & ((1<<19)|(1<<18))) and vmpl==0,'SNP debug, migration or unexpected VMPL')
    require(int.from_bytes(data[0x34:0x38],'little')==1,'unsupported SNP signature algorithm')
    require(cfg.get('cpu_family') in ('Milan','Genoa') and type(cfg.get('guest_policy')) is int and cfg['guest_policy']==policy,'SNP family or guest policy not approved')
    require(type(cfg.get('minimum_guest_svn')) is int and cfg['minimum_guest_svn']>=0 and int.from_bytes(data[4:8],'little')>=cfg['minimum_guest_svn'],'SNP guest SVN below policy')
    # Legacy Milan/Genoa TCB byte layout only. Require a relying-party floor.
    floor=cfg.get('minimum_tcb'); fields={'bootloader':0,'tee':1,'snp':6,'microcode':7}
    require(isinstance(floor,dict) and set(floor)==set(fields) and all(type(v) is int and 0<=v<=255 for v in floor.values()),'SNP TCB floor required')
    for offset in (0x38,0x180,0x1e0,0x1f0):
        require(all(data[offset+i]>=floor[k] for k,i in fields.items()),'SNP TCB below policy')
    # Trusted provisioning directory, not arbitrary guest-selected roots.
    # Only a VCEK chain in the legacy layout is currently supported.
    root_dir=Path(cfg['cert_dir']); exe=Path(cfg['snpguest'])
    require(root_dir.is_absolute() and exe.is_absolute() and exe.is_file(),'trusted SNP verifier paths required')
    with tempfile.TemporaryDirectory() as tmp:
        dest=Path(tmp)
        for name in ('ark.pem','ask.pem','vcek.pem'):
            (dest/name).write_bytes(read_bounded(root_dir/name,16384))
        ark=_load_cert((dest/'ark.pem').read_bytes())
        require(ark.fingerprint(hashes.SHA256()).hex()==cfg['ark_sha256'],'AMD root fingerprint mismatch')
        # AMD KDS publishes a product-specific ARK-signed CRL for the
        # intermediate. VCEK TCB supersession is handled by the floor above.
        store=crypto.X509Store(); store.add_cert(crypto.X509.from_cryptography(ark))
        ask=_load_cert((dest/'ask.pem').read_bytes()); vek=_load_cert((dest/'vcek.pem').read_bytes())
        crypto.X509StoreContext(store,crypto.X509.from_cryptography(vek),[crypto.X509.from_cryptography(ask)]).verify_certificate()
        raw=read_bounded(root_dir/'ark.crl',4*1024*1024)
        crl=x509.load_pem_x509_crl(raw) if raw.startswith(b'-----BEGIN') else x509.load_der_x509_crl(raw)
        now=dt.datetime.now(dt.timezone.utc)
        require(crl.issuer==ark.subject and crl.is_signature_valid(ark.public_key()),'untrusted AMD CRL')
        require(crl.next_update_utc is not None and crl.last_update_utc<=now<crl.next_update_utc,'stale AMD CRL')
        require(crl.get_revoked_certificate_by_serial_number(ask.serial_number) is None,'AMD ASK revoked')
        # HWID extension must match the authenticated report's chip ID.
        hwid=vek.extensions.get_extension_for_oid(x509.ObjectIdentifier('1.3.6.1.4.1.3704.1.4')).value.value
        if len(hwid)==66 and hwid[:2]==b'\x04\x40': hwid=hwid[2:]
        require(len(hwid)==64 and hmac.compare_digest(hwid,data[0x1a0:0x1e0]),'VCEK chip ID mismatch')
        quote=dest/'report.bin'; quote.write_bytes(data)
        for args in (['verify','certs',str(dest)],['verify','attestation',str(dest),str(quote),'--tcb','--signature']):
            subprocess.run([str(exe),*args],check=True,timeout=30,capture_output=True)
    return {'root':'sev-snp','measurement':data[0x90:0xc0].hex(),'vmpl':vmpl,'policy':policy}

def verify_quote(data, cloud, tech, cfg, nonce, public_key):
    require(0<len(data)<=MAX_QUOTE,'invalid hardware quote length')
    expected=report_binding(nonce,public_key)
    require((cloud,tech) in {('aws','nitrotpm'),('aws','sev-snp'),('gcp','sev-snp'),('gcp','tdx'),('azure','sev-snp'),('azure','tdx'),('oci','sev-snp')},'unsupported cloud/technology')
    if tech=='nitrotpm': result=verify_nitro(data,cfg['root_pem'],nonce,public_key)
    elif tech=='tdx': result=verify_tdx(data,cfg['qvl_library'],expected)
    else:
        require(cfg.get('allow_launch_measurement_only') is True,'SNP launch-only measurement needs explicit relying-party policy; runtime disk measurement not established')
        result=verify_snp(data,cfg,expected)
    return dict(result,cloud=cloud,quote_sha256=hashlib.sha256(data).hexdigest(),public_key_sha256=hashlib.sha256(public_key).hexdigest())
