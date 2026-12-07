'use strict';
// Interface web (BFF - Backend For Frontend).
// - Serve a página (HTTPS) e expõe /api/* ao navegador.
// - O navegador NUNCA recebe a chave HMAC nem fala directamente com os shards;
//   este servidor calcula o HMAC e reencaminha o JWT do utilizador para a Core API.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('../lib/common');
const { log, request, createApp, auth } = C;

const NODE = 'web-ui';
const PORT = +process.env.PORT || 9500;
const INTEGRITY_KEY = process.env.INTEGRITY_KEY || 'chave-integridade-dev';
const U = {
  auth: process.env.AUTH_URL || 'https://localhost:9444',
  core: process.env.CORE_URL || 'https://localhost:9443',
  eu: process.env.SHARD_EU_URL || 'https://localhost:9101',
  am: process.env.SHARD_AM_URL || 'https://localhost:9102',
  af: process.env.SHARD_AF_URL || 'https://localhost:9103',
  legacy: process.env.LEGACY_URL || 'https://localhost:9200',
};
const AUDIT_DIR = process.env.AUDIT_DIR || path.join(__dirname, '..', 'shared', 'audit');
const ALL_ACCOUNTS = ['EU-001', 'EU-002', 'AM-001', 'AM-002', 'AF-001', 'AF-002'];
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));

const app = createApp(NODE);
const bearer = (req) => ({ Authorization: req.headers['authorization'] || '' });
const pass = (send, r) => send(r.status, r.json || { error: 'bad_gateway' });
const guard = (ctx, roles) => { const a = auth(ctx.req, roles); if (a.error) { ctx.send(a.error, { error: a.msg }); return null; } return a.claims; };

app.route('GET', /^\/$/, ({ res }) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'" });
  res.end(PAGE);
});

app.route('POST', /^\/api\/login$/, async ({ body, send }) => {
  try { pass(send, await request(U.auth + '/login', { method: 'POST', body: { username: body.username, password: body.password } })); }
  catch (e) { send(503, { error: 'auth_service_unavailable' }); }
});

app.route('GET', /^\/api\/me$/, (ctx) => { const c = guard(ctx); if (c) ctx.send(200, { user: c.sub, role: c.role, accounts: c.accounts, exp: c.exp }); });

app.route('GET', /^\/api\/accounts$/, async (ctx) => {
  const c = guard(ctx, ['customer', 'admin']); if (!c) return;
  const ids = c.role === 'admin' ? ALL_ACCOUNTS : c.accounts;
  const out = await Promise.all(ids.map(async (id) => {
    try {
      const r = await request(`${U.core}/accounts/${id}`, { headers: bearer(ctx.req), timeout: 2500 });
      return r.status === 200 ? r.json : { id, error: r.status === 503 ? 'nó indisponível' : 'erro ' + r.status };
    } catch (e) { return { id, error: 'core-api indisponível' }; }
  }));
  ctx.send(200, { accounts: out });
});

app.route('GET', /^\/api\/transfers$/, async (ctx) => {
  const c = guard(ctx, ['customer', 'admin']); if (!c) return;
  try { pass(ctx.send, await request(U.core + '/transfers', { headers: bearer(ctx.req), timeout: 2500 })); }
  catch (e) { ctx.send(503, { error: 'core_unavailable' }); }
});

app.route('GET', /^\/api\/transfers\/([\w-]+)$/, async (ctx) => {
  const c = guard(ctx, ['customer', 'admin']); if (!c) return;
  try { pass(ctx.send, await request(`${U.core}/transfers/${ctx.params[0]}`, { headers: bearer(ctx.req), timeout: 2500 })); }
  catch (e) { ctx.send(503, { error: 'core_unavailable' }); }
});

// Nova transferência: valida, gera txid (chave de idempotência), calcula HMAC e reencaminha
app.route('POST', /^\/api\/transfer$/, async (ctx) => {
  const c = guard(ctx, ['customer', 'admin']); if (!c) return;
  const { from, to, amount } = ctx.body;
  const numericAmount = Number(amount);
  const cents = Math.round(numericAmount * 100);
  const txid = String(ctx.req.headers['idempotency-key'] || '');
  if (!/^[A-Z]{2}-\d+$/.test(from || '') || !/^[A-Z]{2}-\d+$/.test(to || '') || from === to)
    return ctx.send(400, { error: 'contas_invalidas' });
  if (!Number.isFinite(numericAmount) || !Number.isSafeInteger(cents) || cents <= 0)
    return ctx.send(400, { error: 'montante_invalido' });
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(txid))
    return ctx.send(400, { error: 'idempotency_key_required' });
  const t = { txid, from, to, amount_cents: cents, currency: 'USD' };
  t.hmac = C.hmacTx(t, INTEGRITY_KEY);
  try {
    const r = await request(U.core + '/transfers', { method: 'POST', body: t, headers: { ...bearer(ctx.req), 'Idempotency-Key': txid }, timeout: 9000 });
    ctx.send(r.status, r.json || { error: 'bad_gateway' });
  } catch (e) { ctx.send(503, { error: 'core_unavailable', txid: t.txid }); }
});

// ---------------- Admin ----------------
async function probe(name, url) {
  const t0 = Date.now();
  try { const r = await request(url + '/health', { timeout: 1200 }); return { name, status: r.status === 200 ? 'UP' : 'DEGRADED', ms: Date.now() - t0 }; }
  catch (e) { return { name, status: 'DOWN', ms: null }; }
}
app.route('GET', /^\/api\/admin\/overview$/, async (ctx) => {
  if (!guard(ctx, ['admin'])) return;
  const H = bearer(ctx.req);
  const total = async (homeUrl, region) => {
    try { const r = await request(homeUrl + '/total', { headers: H, timeout: 1500 }); if (r.status === 200) return r.json; } catch (_) {}
    // Se o dono caiu, calcula o total regional a partir de uma réplica saudável.
    for (const u of [U.eu, U.am, U.af].filter(x => x !== homeUrl)) {
      try { const r = await request(u + '/replica/total/' + region, { headers: H, timeout: 1500 }); if (r.status === 200) return r.json; } catch (_) {}
    }
    return null;
  };
  const [nodes, eu, am, af] = await Promise.all([
    Promise.all([probe('auth-service', U.auth), probe('core-api', U.core), probe('shard-eu', U.eu), probe('shard-am', U.am), probe('shard-af', U.af), probe('legacy-bank', U.legacy)]),
    total(U.eu, 'EU'), total(U.am, 'AM'), total(U.af, 'AF')]);
  const complete = !!(eu && am && af);
  ctx.send(200, { nodes, totals: { eu, am, af, sum: complete ? eu.total_balance + am.total_balance + af.total_balance + eu.total_held + am.total_held + af.total_held : null, reserved: complete ? eu.total_reserved + am.total_reserved + af.total_reserved : null, held: complete ? eu.total_held + am.total_held + af.total_held : null, expected: 360000 } });
});

app.route('GET', /^\/api\/admin\/audit$/, (ctx) => {
  if (!guard(ctx, ['admin'])) return;
  const rows = [];
  try {
    for (const f of fs.readdirSync(AUDIT_DIR).filter((x) => x.endsWith('.jsonl'))) {
      const lines = fs.readFileSync(path.join(AUDIT_DIR, f), 'utf8').trim().split('\n').slice(-150);
      for (const l of lines) { try { rows.push(JSON.parse(l)); } catch (_) { /* linha parcial */ } }
    }
  } catch (_) { /* DFS indisponível */ }
  rows.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  ctx.send(200, { events: rows.slice(0, 80) });
});

app.route('POST', /^\/api\/admin\/fault$/, async (ctx) => {
  if (!guard(ctx, ['admin'])) return;
  const { target, drop_commit, drop_prepare, crash } = ctx.body;
  const url = { core: U.core, eu: U.eu, am: U.am, af: U.af }[target];
  if (!url) return ctx.send(400, { error: 'alvo_invalido' });
  const payload = target === 'core' ? { crash: crash || null } : { drop_commit: !!drop_commit, drop_prepare: !!drop_prepare };
  try { pass(ctx.send, await request(url + '/admin/fault', { method: 'POST', body: payload, headers: bearer(ctx.req), timeout: 2000 })); }
  catch (e) { ctx.send(503, { error: 'nó_indisponível' }); }
});

app.route('GET', /^\/health$/, ({ send }) => send(200, { status: 'UP', node: NODE }));
app.listen(PORT);
log(NODE, `Abrir no navegador: https://localhost:${PORT}`);
