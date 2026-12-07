'use strict';
// Core API: expõe REST/JSON e actua como COORDENADOR do Two-Phase Commit.
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const C = require('../lib/common');
const { log, audit, request, createApp, auth } = C;

const NODE = 'core-api';
const PORT = +process.env.PORT || 9443;
const INTEGRITY_KEY = process.env.INTEGRITY_KEY || 'chave-integridade-dev';
const SHARDS = { EU: process.env.SHARD_EU_URL || 'https://localhost:9101', AM: process.env.SHARD_AM_URL || 'https://localhost:9102',
  AF: process.env.SHARD_AF_URL || 'https://localhost:9103' };
const AUTH_URL = process.env.AUTH_URL || 'https://localhost:9444';
const LEGACY_URL = process.env.LEGACY_URL || 'https://localhost:9200';
const SVC_SECRET = process.env.SVC_CORE_SECRET || 'core-secret';
const TIMEOUT = +process.env.RPC_TIMEOUT_MS || 2000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Log durável do coordenador (a decisão é gravada ANTES de ser comunicada)
const db = new DatabaseSync(path.join(DATA_DIR, 'coordinator.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
db.exec(`CREATE TABLE IF NOT EXISTS coord_tx(
  txid TEXT PRIMARY KEY, from_acc TEXT, to_acc TEXT, amount INTEGER, currency TEXT,
  state TEXT, reason TEXT, settlement TEXT, created TEXT, updated TEXT)`);
// Rota de failover: quando o nó de destino está caído, o crédito segue para outro nó (substituto)
db.exec(`CREATE TABLE IF NOT EXISTS coord_route(
  txid TEXT PRIMARY KEY, account TEXT, node TEXT, forwarded INTEGER NOT NULL DEFAULT 0)`);
const getRoute = (id) => db.prepare('SELECT * FROM coord_route WHERE txid=?').get(id);
const getTx = (id) => db.prepare('SELECT * FROM coord_tx WHERE txid=?').get(id);
const setState = (id, state, reason) =>
  db.prepare('UPDATE coord_tx SET state=?, reason=COALESCE(?,reason), updated=? WHERE txid=?').run(state, reason || null, new Date().toISOString(), id);

// ---- Token de serviço (obtido do auth-service; os shards validam-no localmente) ----
let svcToken = null, svcExp = 0;
async function serviceToken() {
  if (svcToken && Date.now() / 1000 < svcExp - 60) return svcToken;
  const r = await request(AUTH_URL + '/login', { method: 'POST', body: { username: 'svc-core', password: SVC_SECRET }, timeout: TIMEOUT });
  if (r.status !== 200) throw new Error('svc_login_failed');
  svcToken = r.json.access_token; svcExp = Date.now() / 1000 + r.json.expires_in;
  return svcToken;
}
const regionOf = (acc) => acc.split('-')[0];
async function callNode(region, pathname, body) {
  const base = SHARDS[region];
  if (!base) throw Object.assign(new Error('no_shard'), { code: 'NO_SHARD' });
  const tok = await serviceToken();
  return request(base + pathname, { method: 'POST', body, headers: { Authorization: 'Bearer ' + tok }, timeout: TIMEOUT });
}
// Nó a contactar para esta perna: o nó dono da conta ou, se houve failover, o substituto gravado
function regionFor(txid, leg) { const rt = getRoute(txid); return rt && rt.account === leg.account ? rt.node : regionOf(leg.account); }
function callLeg(txid, leg, pathname, body) {
  const region = regionFor(txid, leg);
  return callNode(region, pathname, region === regionOf(leg.account) ? body : { ...body, standin: true });
}
const voteOf = (r) => (r.status === 200 && r.json.vote === 'YES' ? { ok: true } : { ok: false, reason: (r.json && r.json.reason) || 'http_' + r.status });

// PREPARE de uma perna. Crédito + nó dono inacessível => tenta os outros nós, um a um (FAILOVER).
// O débito nunca faz failover: só o nó dono da conta pode reservar/debitar os fundos.
async function prepareLeg(txid, l) {
  const home = regionOf(l.account);
  try { return voteOf(await callNode(home, '/prepare', { txid, ...l })); }
  catch (e) {
    const why = 'node_unreachable(' + (e.code || e.message) + ')';
    if (e.code === 'NO_SHARD') return { ok: false, reason: why };
    for (const region of Object.keys(SHARDS).filter((r) => r !== home)) {
      // Débito e crédito usam a réplica completa do substituto.
      db.prepare('INSERT OR REPLACE INTO coord_route(txid,account,node,forwarded) VALUES(?,?,?,0)').run(txid, l.account, region);
      try {
        const v = voteOf(await callNode(region, '/prepare', { txid, ...l, standin: true }));
        if (v.ok) {
          log(NODE, `FAILOVER ${txid.slice(0, 8)}: nó ${home} indisponível -> ${l.account} assumida por shard-${region.toLowerCase()}`);
          audit(NODE, 'FAILOVER', { txid, account: l.account, home, standin: region, delta: l.delta });
          return v;
        }
      } catch (_) { /* tenta o próximo nó saudável */ }
    }
    db.prepare('DELETE FROM coord_route WHERE txid=? AND account=?').run(txid, l.account);
    return { ok: false, reason: why + ',sem_replica_disponivel' };
  }
}

const legs = (t) => [{ account: t.from_acc, delta: -t.amount }, { account: t.to_acc, delta: t.amount }];
let crashPoint = null;          // injecção de falha do coordenador
const inflight = new Set();

// ---------------- 2PC ----------------
async function runTx(txid) {
  const t = getTx(txid);
  // FASE 1 - PREPARE (em paralelo)
  const votes = await Promise.all(legs(t).map((l) => prepareLeg(txid, l)));
  log(NODE, `2PC ${txid.slice(0, 8)} votos: ${votes.map((v) => (v.ok ? 'YES' : 'NO:' + v.reason)).join(' | ')}`);
  if (votes.every((v) => v.ok)) {
    setState(txid, 'COMMITTING');                       // decisão durável
    audit(NODE, 'DECISION_COMMIT', { txid });
    if (crashPoint === 'after_decision') { log(NODE, 'FALHA INJECTADA: coordenador morre após decidir COMMIT'); process.exit(137); }
  } else {
    setState(txid, 'ABORTING', votes.find((v) => !v.ok).reason);
    audit(NODE, 'DECISION_ABORT', { txid, reason: votes.find((v) => !v.ok).reason });
  }
  await finish(txid);
  return getTx(txid);
}

// Replicação síncrona: exige quorum 2/3 por conta antes de declarar COMMITTED.
async function replicateCommitted(t) {
  const tok = await serviceToken();
  for (const l of legs(t)) {
    const results = await Promise.all(Object.entries(SHARDS).map(async ([region, base]) => {
      try {
        const r = await request(base + '/replica/apply', {
          method: 'POST', body: { txid: t.txid, account: l.account, delta: l.delta },
          headers: { Authorization: 'Bearer ' + tok }, timeout: TIMEOUT
        });
        return r.status === 200 && r.json && r.json.ack;
      } catch (_) { return false; }
    }));
    if (results.filter(Boolean).length < 2) return false;
    const rt = getRoute(t.txid);
    if (rt && rt.account === l.account) db.prepare('UPDATE coord_route SET forwarded=1 WHERE txid=?').run(t.txid);
  }
  return true;
}

// FASE 2 - envia a decisão a todos; se algum nó não responder, mantém estado e repete
async function finish(txid) {
  if (inflight.has(txid)) return;
  inflight.add(txid);
  try {
    const t = getTx(txid);
    if (t.state !== 'COMMITTING' && t.state !== 'ABORTING') return;
    const op = t.state === 'COMMITTING' ? '/commit' : '/abort';
    const acks = await Promise.all(legs(t).map((l) =>
      callLeg(txid, l, op, { txid, account: l.account, delta: l.delta })
        .then((r) => r.status === 200 && r.json.ack).catch(() => false)));
    if (acks.every(Boolean)) {
      if (t.state === 'COMMITTING') {
        const replicated = await replicateCommitted(t);
        if (!replicated) {
          log(NODE, `REPLICAÇÃO ${txid.slice(0, 8)} pendente: quorum 2/3 não atingido; será repetida`);
          return;
        }
      }
      setState(txid, t.state === 'COMMITTING' ? 'COMMITTED' : 'ABORTED');
      log(NODE, `2PC ${txid.slice(0, 8)} concluída: ${t.state === 'COMMITTING' ? 'COMMITTED + REPLICATED' : 'ABORTED'}`);
      audit(NODE, 'TX_DONE', { txid, state: getTx(txid).state });
      if (t.state === 'COMMITTING') await notifyLegacy(txid);
    } else {
      log(NODE, `2PC ${txid.slice(0, 8)} fase 2 pendente (nó indisponível) - será repetida`);
    }
  } finally { inflight.delete(txid); }
}

// Recuperação: reentrega periódica + ao arrancar
setInterval(() => {
  for (const r of db.prepare("SELECT txid FROM coord_tx WHERE state IN ('COMMITTING','ABORTING')").all()) finish(r.txid).catch(() => {});
}, 2000).unref?.();
// Reconciliação de réplicas: quorum 2/3 vence o snapshot antigo de um nó que regressa.
// Se ainda não existir maioria (primeiro arranque com volumes antigos), usa o dono primário.
let replicaSyncBusy = false;
let lastReplicaSignature = null;
async function syncReplicas() {
  if (replicaSyncBusy) return;
  if (db.prepare("SELECT COUNT(*) n FROM coord_tx WHERE state IN ('PREPARING','COMMITTING','ABORTING')").get().n) return;
  replicaSyncBusy = true;
  try {
    const tok = await serviceToken();
    const snapshots = {};
    await Promise.all(Object.entries(SHARDS).map(async ([region, base]) => {
      try {
        const r = await request(base + '/replica/snapshot', { headers: { Authorization: 'Bearer ' + tok }, timeout: TIMEOUT });
        if (r.status === 200) snapshots[region] = r.json;
      } catch (_) {}
    }));
    if (Object.keys(snapshots).length < 2) return;
    const ids = new Set(Object.values(snapshots).flatMap(s => s.accounts || []).map(a => a.id));
    const selected = [];
    for (const id of ids) {
      const candidates = Object.values(snapshots).flatMap(s => (s.accounts || []).filter(a => a.id === id));
      const counts = new Map();
      for (const a of candidates) {
        const k = `${a.balance}|${a.reserved}`;
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      const majority = [...counts.entries()].find(([,n]) => n >= 2);
      const homeSnapshot = snapshots[regionOf(id)];
      const homeHas = new Set((homeSnapshot?.replica_tx || []).filter(x => x.account === id).map(x => x.txid));
      const replicatedIds = new Map();
      for (const snap of Object.values(snapshots)) {
        for (const x of (snap.replica_tx || []).filter(x => x.account === id))
          replicatedIds.set(x.txid, (replicatedIds.get(x.txid) || 0) + 1);
      }
      const missedQuorumWrite = [...replicatedIds].some(([txid,n]) => n >= 2 && !homeHas.has(txid));
      let chosen;
      if (majority && (!homeSnapshot || missedQuorumWrite))
        chosen = candidates.find(a => `${a.balance}|${a.reserved}` === majority[0]);
      else chosen = homeSnapshot?.accounts?.find(a => a.id === id) || (majority ? candidates.find(a => `${a.balance}|${a.reserved}` === majority[0]) : null);
      if (chosen) selected.push(chosen);
    }
    if (!selected.length) return;
    const marks = new Map();
    for (const snap of Object.values(snapshots)) for (const x of (snap.replica_tx || [])) {
      const k = `${x.txid}|${x.account}`;
      if (!marks.has(k)) marks.set(k, { ...x, copies: 0 });
      marks.get(k).copies++;
    }
    const quorumMarks = [...marks.values()].filter(x => x.copies >= 2).map(({txid,account,delta}) => ({txid,account,delta}));
    await Promise.all(Object.entries(SHARDS).map(async ([region, base]) => {
      try {
        await request(base + '/replica/install', { method: 'POST', body: { accounts: selected, replica_tx: quorumMarks, ready: Object.keys(snapshots).length >= 2 },
          headers: { Authorization: 'Bearer ' + tok }, timeout: TIMEOUT });
      } catch (_) {}
    }));
    const signature = selected.map(a => `${a.id}:${a.balance}:${a.reserved}`).sort().join('|');
    if (signature !== lastReplicaSignature) {
      lastReplicaSignature = signature;
      log(NODE, `REPLICA_SYNC: ${selected.length} contas reconciliadas; snapshots=${Object.keys(snapshots).join(',')}; quorum pronto=${Object.keys(snapshots).length === 3}`);
    }
  } finally { replicaSyncBusy = false; }
}
setTimeout(() => syncReplicas().catch(() => {}), 1500).unref?.();
setInterval(() => syncReplicas().catch((e) => log(NODE, 'REPLICA_SYNC_ERROR ' + e.message)), 10000).unref?.();

function recover() {
  const pend = db.prepare("SELECT txid, state FROM coord_tx WHERE state IN ('PREPARING','COMMITTING','ABORTING')").all();
  for (const p of pend) {
    if (p.state === 'PREPARING') { setState(p.txid, 'ABORTING', 'coordinator_restart'); } // sem decisão => aborta
    log(NODE, `RECUPERAÇÃO: tx ${p.txid.slice(0, 8)} estava ${p.state}`);
    audit(NODE, 'RECOVERY', { txid: p.txid, was: p.state });
  }
}

// ---- Integração com o banco legado (Python) via XML ----
const xmlEsc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
async function notifyLegacy(txid) {
  const t = getTx(txid);
  const digest = C.sha256(C.canonical({ txid, from: t.from_acc, to: t.to_acc, amount_cents: t.amount, currency: t.currency }));
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Settlement><TxId>${xmlEsc(txid)}</TxId><From>${xmlEsc(t.from_acc)}</From>` +
    `<To>${xmlEsc(t.to_acc)}</To><AmountCents>${t.amount}</AmountCents><Currency>${xmlEsc(t.currency)}</Currency><Sha256>${digest}</Sha256></Settlement>`;
  try {
    const tok = await serviceToken();
    const r = await request(LEGACY_URL + '/settle', { method: 'POST', body: xml, raw: true, timeout: TIMEOUT,
      headers: { 'Content-Type': 'application/xml', Authorization: 'Bearer ' + tok } });
    const status = (r.text.match(/<Status>(.*?)<\/Status>/) || [])[1] || 'UNKNOWN';
    db.prepare('UPDATE coord_tx SET settlement=? WHERE txid=?').run(status, txid);
    log(NODE, `banco legado (Python) respondeu XML: ${status}`);
    audit(NODE, 'LEGACY_SETTLEMENT', { txid, status });
  } catch (e) {
    db.prepare('UPDATE coord_tx SET settlement=? WHERE txid=?').run('PENDING', txid);
    log(NODE, 'banco legado indisponível: liquidação PENDING');
  }
}

// Outbox simples e durável: liquidações PENDING são reentregues após falhas.
// O banco legado deduplica por TxId, pelo que a repetição é segura.
let legacyWorkerBusy = false;
async function retryLegacyOutbox() {
  if (legacyWorkerBusy) return;
  legacyWorkerBusy = true;
  try {
    const pending = db.prepare("SELECT txid FROM coord_tx WHERE state='COMMITTED' AND (settlement IS NULL OR settlement='PENDING') ORDER BY created LIMIT 25").all();
    for (const row of pending) await notifyLegacy(row.txid);
  } finally { legacyWorkerBusy = false; }
}
setInterval(() => retryLegacyOutbox().catch((e) => log(NODE, 'OUTBOX_RETRY_ERROR ' + e.message)), 5000).unref?.();

// ---------------- REST ----------------
const app = createApp(NODE);
const view = (t) => { const rt = getRoute(t.txid); return ({ txid: t.txid, from: t.from_acc, to: t.to_acc, amount_cents: t.amount, currency: t.currency,
  state: t.state, reason: t.reason, settlement: t.settlement,
  rerouted_to: rt ? 'shard-' + rt.node.toLowerCase() : null, credit_delivered: rt ? !!rt.forwarded : null,
  receipt_sha256: C.sha256(`${t.txid}|${t.state}|${t.amount}`) }); };

app.route('POST', /^\/transfers$/, async ({ req, body, send }) => {
  const a = auth(req, ['customer', 'admin']);
  if (a.error) { audit(NODE, 'AUTH_REJECTED', { why: a.msg }); return send(a.error, { error: a.msg }); }
  const { txid, from, to, amount_cents, currency, hmac } = body;
  if (!txid || !/^[A-Z]{2}-\d+$/.test(from || '') || !/^[A-Z]{2}-\d+$/.test(to || '') || !Number.isInteger(amount_cents) || amount_cents <= 0 || !currency || from === to)
    return send(400, { error: 'invalid_payload' });
  // Integridade: HMAC-SHA256 sobre os campos da transacção
  if (!hmac || !C.safeEq(hmac, C.hmacTx(body, INTEGRITY_KEY))) {
    audit(NODE, 'INTEGRITY_FAIL', { txid, user: a.claims.sub });
    log(NODE, `INTEGRIDADE: HMAC inválido em ${txid} - pedido rejeitado`);
    return send(400, { error: 'integrity_check_failed' });
  }
  // Autorização: cliente só debita as suas contas
  if (a.claims.role === 'customer' && !a.claims.accounts.includes(from)) {
    audit(NODE, 'AUTHZ_REJECTED', { txid, user: a.claims.sub, from });
    return send(403, { error: 'not_your_account' });
  }
  if (typeof txid !== 'string' || txid.length < 8 || txid.length > 128)
    return send(400, { error: 'invalid_txid' });
  const ex = getTx(txid);
  if (ex) {
    // A mesma chave só pode representar exactamente a mesma operação.
    if (ex.from_acc !== from || ex.to_acc !== to || ex.amount !== amount_cents || ex.currency !== currency)
      return send(409, { error: 'idempotency_key_conflict' });
    return send(200, { ...view(ex), idempotent_replay: true });
  }
  const ts = new Date().toISOString();
  db.prepare('INSERT INTO coord_tx(txid,from_acc,to_acc,amount,currency,state,created,updated) VALUES(?,?,?,?,?,?,?,?)')
    .run(txid, from, to, amount_cents, currency, 'PREPARING', ts, ts);
  audit(NODE, 'TX_START', { txid, from, to, amount_cents, user: a.claims.sub });
  const t = await runTx(txid);
  send({ COMMITTED: 201, COMMITTING: 202, ABORTED: 409, ABORTING: 409 }[t.state] || 500, view(t));
});

app.route('GET', /^\/transfers$/, ({ req, send }) => { // listagem (admin: todas; cliente: só as suas contas)
  const a = auth(req, ['customer', 'admin']); if (a.error) return send(a.error, { error: a.msg });
  let rows = db.prepare('SELECT * FROM coord_tx ORDER BY created DESC LIMIT 100').all();
  if (a.claims.role === 'customer') rows = rows.filter((t) => a.claims.accounts.includes(t.from_acc) || a.claims.accounts.includes(t.to_acc));
  send(200, { transfers: rows.map((t) => ({ ...view(t), created: t.created })) });
});

app.route('GET', /^\/transfers\/([\w-]+)$/, ({ req, params, send }) => {
  const a = auth(req, ['customer', 'admin']); if (a.error) return send(a.error, { error: a.msg });
  const t = getTx(params[0]);
  if (!t) return send(404, { error: 'unknown_tx' });
  if (a.claims.role === 'customer' &&
      !a.claims.accounts.includes(t.from_acc) && !a.claims.accounts.includes(t.to_acc))
    return send(403, { error: 'not_your_transfer' });
  send(200, view(t));
});

app.route('GET', /^\/accounts\/([A-Z]{2}-\d+)$/, async ({ req, params, send }) => {
  const a = auth(req, ['customer', 'admin']); if (a.error) return send(a.error, { error: a.msg });
  if (a.claims.role === 'customer' && !a.claims.accounts.includes(params[0])) return send(403, { error: 'not_your_account' });
  const id = params[0], home = regionOf(id);
  try {
    const tok = await serviceToken();
    try {
      const r = await request(SHARDS[home] + '/accounts/' + id, { headers: { Authorization: 'Bearer ' + tok }, timeout: TIMEOUT });
      if (r.status === 200) return send(200, r.json);
    } catch (_) {}
    for (const [region, base] of Object.entries(SHARDS).filter(([r]) => r !== home)) {
      try {
        const r = await request(base + '/replica/accounts/' + id, { headers: { Authorization: 'Bearer ' + tok }, timeout: TIMEOUT });
        if (r.status === 200) return send(200, { ...r.json, failover: true });
      } catch (_) {}
    }
    send(503, { error: 'no_replica_available' });
  } catch (e) { send(503, { error: 'shard_unavailable' }); }
});

app.route('POST', /^\/admin\/fault$/, ({ req, body, send }) => {
  const a = auth(req, ['admin']); if (a.error) return send(a.error, { error: a.msg });
  crashPoint = body.crash || null; log(NODE, 'falha do coordenador configurada: ' + crashPoint); send(200, { crash: crashPoint });
});
app.route('GET', /^\/health$/, ({ send }) => send(200, { status: 'UP', node: NODE }));

recover();
app.listen(PORT);
