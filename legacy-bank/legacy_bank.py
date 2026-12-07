"""Banco parceiro (módulo LEGADO) - Python.
Tecnologia diferente do núcleo (Node.js). Troca dados em XML sobre HTTPS/TLS,
valida o JWT (RS256) de forma independente e verifica o hash SHA-256 da mensagem.
"""
import sqlite3
import base64
import hashlib
import json
import os
import ssl
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

CERT_DIR = os.environ.get("CERT_DIR", os.path.join(os.path.dirname(__file__), "..", "certs"))
AUDIT_DIR = os.environ.get("AUDIT_DIR", os.path.join(os.path.dirname(__file__), "..", "shared", "audit"))
DATA_DIR = os.environ.get("DATA_DIR", "/data")
LEDGER = os.path.join(DATA_DIR, "ledger.db")
PORT = int(os.environ.get("PORT", "9200"))
NODE = "legacy-bank"

os.makedirs(DATA_DIR, exist_ok=True)

with open(os.path.join(CERT_DIR, "jwt_public.pem"), "rb") as f:
    PUBKEY = serialization.load_pem_public_key(f.read())


def log(msg):
    print(f"[{datetime.now(timezone.utc).isoformat()}] [{NODE}] {msg}", flush=True)


def audit(event, **data):
    os.makedirs(AUDIT_DIR, exist_ok=True)
    rec = {"ts": datetime.now(timezone.utc).isoformat(), "node": NODE, "event": event, **data}
    with open(os.path.join(AUDIT_DIR, f"{NODE}.jsonl"), "a") as f:
        f.write(json.dumps(rec) + "\n")


def b64d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def verify_jwt(token):
    parts = token.split(".")
    if len(parts) != 3:
        raise ValueError("malformed_token")
    header = json.loads(b64d(parts[0]))
    if header.get("alg") != "RS256":
        raise ValueError("bad_alg")
    PUBKEY.verify(b64d(parts[2]), f"{parts[0]}.{parts[1]}".encode(), padding.PKCS1v15(), hashes.SHA256())
    claims = json.loads(b64d(parts[1]))
    if claims.get("iss") != "global-scale-auth":
        raise ValueError("bad_issuer")
    if claims["exp"] < time.time():
        raise ValueError("token_expired")
    return claims


def xml_reply(status, **fields):
    root = ET.Element("Ack")
    ET.SubElement(root, "Status").text = status
    for k, v in fields.items():
        ET.SubElement(root, k).text = str(v)
    return b'<?xml version="1.0" encoding="UTF-8"?>' + ET.tostring(root)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # silencia o log por defeito
        pass

    def _send(self, code, body, ctype="application/xml"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, json.dumps({"status": "UP", "node": NODE}).encode(), "application/json")
        self._send(404, xml_reply("NOT_FOUND"))

    def do_POST(self):
        if self.path != "/settle":
            return self._send(404, xml_reply("NOT_FOUND"))
        auth = self.headers.get("Authorization", "")
        try:
            if not auth.startswith("Bearer "):
                raise ValueError("missing_token")
            claims = verify_jwt(auth[7:])
            if claims.get("role") != "service":
                raise PermissionError("forbidden_role")
        except PermissionError as e:
            audit("AUTH_REJECTED", why=str(e))
            return self._send(403, xml_reply("REJECTED", Reason=e))
        except Exception as e:  # noqa: BLE001 - qualquer falha de token => 401
            audit("AUTH_REJECTED", why=str(e))
            log(f"token rejeitado: {e}")
            return self._send(401, xml_reply("REJECTED", Reason=e))

        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        try:
            r = ET.fromstring(raw)
            f = {k: r.findtext(k) for k in ("TxId", "From", "To", "AmountCents", "Currency", "Sha256")}
            expected = hashlib.sha256(f"{f['TxId']}|{f['From']}|{f['To']}|{f['AmountCents']}|{f['Currency']}".encode()).hexdigest()
        except Exception:  # noqa: BLE001
            return self._send(400, xml_reply("REJECTED", Reason="invalid_xml"))
        if expected != f["Sha256"]:
            audit("INTEGRITY_FAIL", txid=f["TxId"])
            log(f"INTEGRIDADE: hash SHA-256 não confere em {f['TxId']}")
            return self._send(400, xml_reply("REJECTED", Reason="integrity_check_failed"))
        # Registo persistente com TxId único: repetir o pedido após timeout não duplica a liquidação.
        with sqlite3.connect(LEDGER, timeout=10) as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS settlements (txid TEXT PRIMARY KEY, digest TEXT NOT NULL, accepted_at TEXT NOT NULL)")
            old = conn.execute("SELECT digest FROM settlements WHERE txid=?", (f["TxId"],)).fetchone()
            if old and old[0] != f["Sha256"]:
                audit("SETTLEMENT_CONFLICT", txid=f["TxId"])
                return self._send(409, xml_reply("REJECTED", Reason="txid_payload_conflict"))
            if not old:
                conn.execute("INSERT INTO settlements VALUES (?, ?, ?)",
                             (f["TxId"], f["Sha256"], datetime.now(timezone.utc).isoformat()))
        audit("SETTLEMENT_ACCEPTED" if not old else "SETTLEMENT_REPLAY", txid=f["TxId"], amount_cents=f["AmountCents"], currency=f["Currency"])
        log(f"liquidação {'repetida' if old else 'aceite'}: {f['TxId'][:8]} {f['From']}->{f['To']} {f['AmountCents']} {f['Currency']}")
        self._send(200, xml_reply("ACCEPTED", TxId=f["TxId"], Reference="MAINFRAME-" + f["TxId"][:8].upper()))


if __name__ == "__main__":
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(os.path.join(CERT_DIR, "server.crt"), os.path.join(CERT_DIR, "server.key"))
    srv = HTTPServer(("0.0.0.0", PORT), Handler)
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    log(f"HTTPS a escutar na porta {PORT}")
    srv.serve_forever()
