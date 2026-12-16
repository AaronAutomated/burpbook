"""Web Push: the one thing in this app that needs a library (cryptography, for P-256 and AES-GCM).

Messages go phone-maker's push service -> phone, so they arrive off the home network too. The text is encrypted
to the phone (RFC 8291); Google/Apple see only that this site sent something. VAPID (RFC 8292) identifies us.
"""
import base64
import hashlib
import hmac
import json
import os
import struct
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

CURVE = ec.SECP256R1()
# Only real push services: the server POSTs to whatever endpoint a phone registers.
HOSTS = ("fcm.googleapis.com", "updates.push.services.mozilla.com")
HOST_SUFFIXES = (".push.apple.com", ".notify.windows.com")


def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def raw_public(key):
    return key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def load_key(path):
    """This server's identity to the push services; made on first run. If it's lost, each phone re-registers
    by itself the next time the app is opened."""
    if not os.path.exists(path):
        pem = ec.generate_private_key(CURVE).private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
        fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(pem)
        os.replace(path + ".tmp", path)
    with open(path, "rb") as f:
        return serialization.load_pem_private_key(f.read(), None)


def valid_subscription(endpoint, p256dh, auth):
    try:
        u = urlparse(endpoint)
        host = u.hostname or ""
        if u.scheme != "https" or u.port not in (None, 443) or u.username or len(endpoint) > 2000:
            return False
        if host not in HOSTS and not host.endswith(HOST_SUFFIXES):
            return False
        ec.EllipticCurvePublicKey.from_encoded_point(CURVE, unb64(p256dh))
        return len(unb64(auth)) == 16
    except (ValueError, TypeError, AttributeError):
        return False


def _hmac(key, msg):
    return hmac.new(key, msg, hashlib.sha256).digest()


def encrypt(text, p256dh, auth, sender=None, salt=None):
    """RFC 8291 (aes128gcm), single record. sender/salt are only passed in to check the RFC's test vector."""
    sender = sender or ec.generate_private_key(CURVE)
    salt = salt or os.urandom(16)
    phone, ours = unb64(p256dh), raw_public(sender)
    shared = sender.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(CURVE, phone))
    ikm = _hmac(_hmac(unb64(auth), shared), b"WebPush: info\0" + phone + ours + b"\x01")
    prk = _hmac(salt, ikm)
    key = _hmac(prk, b"Content-Encoding: aes128gcm\0\x01")[:16]
    nonce = _hmac(prk, b"Content-Encoding: nonce\0\x01")[:12]
    return salt + struct.pack("!IB", 4096, len(ours)) + ours + AESGCM(key).encrypt(nonce, text + b"\x02", None)


def vapid(key, endpoint, contact):
    u = urlparse(endpoint)
    claims = {"aud": "%s://%s" % (u.scheme, u.netloc), "exp": int(time.time()) + 12 * 3600, "sub": contact}
    head = ".".join(b64(json.dumps(p, separators=(",", ":")).encode()) for p in ({"typ": "JWT", "alg": "ES256"}, claims))
    r, s = decode_dss_signature(key.sign(head.encode(), ec.ECDSA(hashes.SHA256())))
    return "vapid t=%s.%s, k=%s" % (head, b64(r.to_bytes(32, "big") + s.to_bytes(32, "big")), b64(raw_public(key)))


def label(endpoint):
    """Enough to tell registrations apart in the log without writing the (secret) address there."""
    return "%s#%s" % (urlparse(endpoint).hostname, hashlib.sha256(endpoint.encode()).hexdigest()[:8])


def send(key, contact, sub, message, ttl=3600):
    """-> "ok", "gone" (the phone unsubscribed or the app was removed) or an error string."""
    req = urllib.request.Request(sub["endpoint"], method="POST",
                                 data=encrypt(json.dumps(message).encode(), sub["p256dh"], sub["auth"]), headers={
        "Authorization": vapid(key, sub["endpoint"], contact), "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream", "TTL": str(ttl), "Urgency": "high"})
    try:
        with urllib.request.urlopen(req, timeout=15):
            return "ok"
    except urllib.error.HTTPError as e:
        detail = "HTTP %d %s" % (e.code, e.read(200).decode("utf-8", "replace").strip())
        if e.code in (404, 410):
            print("[push] %s: %s" % (label(sub["endpoint"]), detail), flush=True)
            return "gone"
        return detail
    except OSError as e:
        return repr(e)
