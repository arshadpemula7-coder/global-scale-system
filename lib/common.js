'use strict';
// Biblioteca comum a todos os nós Node.js (sem dependências externas).
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, '..', 'certs');
const AUDIT_DIR = process.env.AUDIT_DIR || path.join(__dirname, '..', 'shared', 'audit');
const ISSUER = 'global-scale-auth';

// ---------- TLS ----------
const tlsOptions = () => ({
  key: fs.readFileSync(path.join(CERT_DIR, 'server.key')),
  cert: fs.readFileSync(path.join(CERT_DIR, 'server.crt')),
});
const caCert = () => fs.readFileSync(path.join(CERT_DIR, 'ca.crt'));

// ---------- Logging + auditoria (DFS) ----------
function log(node, msg, extra) {
  const line = `[${new Date().toISOString()}] [${node}] ${msg}` + (extra ? ' ' + JSON.stringify(extra) : '');
  console.log(line);
}
// Cada nó escreve o SEU ficheiro (append) no DFS partilhado: evita escritas
// concorrentes no mesmo ficheiro e dá transparência de localização.
function audit(node, event, data) {
  try {
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    const rec = { ts: new Date().toISOString(), node, event, ...data };
    fs.appendFileSync(path.join(AUDIT_DIR, `${node}.jsonl`), JSON.stringify(rec) + '\n');
  } catch (e) {
    log(node, 'AUDIT_WRITE_FAILED ' + e.message);
  }
}

// ---------- JWT RS256 ----------
const b64u = (b) => Buffer.from(b).toString('base64url');
function signJwt(payload, privateKeyPem, ttlSec = 900) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: 'gs-key-1' };
  const body = { iss: ISSUER, iat: now, exp: now + ttlSec, ...payload };
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(body))}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(data), privateKeyPem).toString('base64url');
  return `${data}.${sig}`;
}
let _pub;
function verifyJwt(token) {
  if (!_pub) _pub = fs.readFileSync(path.join(CERT_DIR, 'jwt_public.pem'));
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed_token');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  if (header.alg !== 'RS256') throw new Error('bad_alg'); // bloqueia alg=none / HS256 confusion
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), _pub,
    Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('bad_signature');
  const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (p.iss !== ISSUER) throw new Error('bad_issuer');
  if (p.exp < Math.floor(Date.now() / 1000)) throw new Error('token_expired');
  return p;
}

// ---------- Integridade (HMAC-SHA256 + SHA-256) ----------
const canonical = (t) => `${t.txid}|${t.from}|${t.to}|${t.amount_cents}|${t.currency}`;
const hmacTx = (t, key) => crypto.createHmac('sha256', key).update(canonical(t)).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- Cliente HTTPS (confia apenas na CA do projecto) ----------
function request(url, { method = 'GET', body, headers = {}, timeout = 2000, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === undefined ? null : (raw ? body : JSON.stringify(body));
    const req = https.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      ca: caCert(), timeout,
      headers: { ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(payload && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) { /* pode ser XML */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------- Mini servidor HTTPS com router ----------
function createApp(node) {
  const routes = [];
  const app = {
    route(method, regex, handler) { routes.push({ method, regex, handler }); },
    listen(port) {
      const server = https.createServer(tlsOptions(), async (req, res) => {
        const send = (status, obj) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const text = Buffer.concat(chunks).toString();
          let body = {};
          if (text) { try { body = JSON.parse(text); } catch (_) { return send(400, { error: 'invalid_json' }); } }
          const url = new URL(req.url, 'https://x');
          for (const r of routes) {
            const m = r.method === req.method && url.pathname.match(r.regex);
            if (m) return await r.handler({ req, res, body, params: m.slice(1), send });
          }
          send(404, { error: 'not_found' });
        } catch (e) {
          log(node, 'ERRO ' + e.message);
          if (!res.headersSent) send(500, { error: 'internal', detail: e.message });
        }
      });
      server.listen(port, () => log(node, `HTTPS a escutar na porta ${port}`));
      return server;
    },
  };
  return app;
}

// Valida o Bearer token localmente (cada nó valida de forma independente)
function auth(req, roles) {
  const h = req.headers['authorization'] || '';
  if (!h.startsWith('Bearer ')) return { error: 401, msg: 'missing_token' };
  try {
    const claims = verifyJwt(h.slice(7));
    if (roles && !roles.includes(claims.role)) return { error: 403, msg: 'forbidden_role' };
    return { claims };
  } catch (e) {
    return { error: 401, msg: e.message };
  }
}

module.exports = { log, audit, signJwt, verifyJwt, hmacTx, sha256, safeEq, canonical, request, createApp, auth, CERT_DIR };
