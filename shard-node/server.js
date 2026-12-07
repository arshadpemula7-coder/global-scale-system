'use strict';
// Nó de fragmento (shard) da Base de Dados Distribuída.
// Cada nó guarda APENAS os dados da sua região (fragmentação horizontal por região)
// e é participante do protocolo Two-Phase Commit.
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { log, audit, createApp, auth } = require('../lib/common');

const REGION = (process.env.REGION || 'EU').toUpperCase();
const NODE = `shard-${REGION.toLowerCase()}`;
const DEFAULT_PORT = { EU: 9101, AM: 9102, AF: 9103 };
const PORT = +process.env.PORT || DEFAULT_PORT[REGION];
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, `${NODE}.db`));
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;'); // durabilidade (D do ACID)
db.exec(`
CREATE TABLE IF NOT EXISTS accounts(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, currency TEXT NOT NULL,
  balance INTEGER NOT NULL CHECK(balance >= 0), reserved INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS participant_tx(
  txid TEXT NOT NULL, account TEXT NOT NULL, delta INTEGER NOT NULL,
  state TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(txid, account));
-- Créditos retidos: este nó actua como SUBSTITUTO de outro nó de destino que está caído.
-- Estados: PREPARED -> HELD (commit) -> FORWARDED (entregue ao nó dono da conta) | ABORTED
CREATE TABLE IF NOT EXISTS held_credits(
  txid TEXT NOT NULL, account TEXT NOT NULL, amount INTEGER NOT NULL,
  state TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(txid, account));
CREATE TABLE IF NOT EXISTS replica_accounts(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, currency TEXT NOT NULL,
  balance INTEGER NOT NULL CHECK(balance >= 0), reserved INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS replica_tx(
  txid TEXT NOT NULL, account TEXT NOT NULL, delta INTEGER NOT NULL,
  PRIMARY KEY(txid, account));
CREATE TABLE IF NOT EXISTS replica_participant_tx(
  txid TEXT NOT NULL, account TEXT NOT NULL, delta INTEGER NOT NULL,
  state TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(txid, account));
CREATE TABLE IF NOT EXISTS replica_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// Dados iniciais (valores em cêntimos)
const SEED = {
  EU: [['EU-001', 'Ana', 100000], ['EU-002', 'Bruno', 50000]],
  AM: [['AM-001', 'Carla', 80000], ['AM-002', 'Diego', 30000]],
  AF: [['AF-001', 'Amina', 70000], ['AF-002', 'Tendai', 30000]],
};
if (!SEED[REGION]) { console.error('REGION inválida: ' + REGION + ' (use EU, AM ou AF)'); process.exit(1); }
if (db.prepare('SELECT COUNT(*) c FROM accounts').get().c === 0) {
  const ins = db.prepare('INSERT INTO accounts(id,owner,currency,balance) VALUES(?,?,?,?)');
  for (const [id, owner, bal] of SEED[REGION]) ins.run(id, owner, 'USD', bal);
  log(NODE, 'base de dados inicializada com contas da região ' + REGION);
}
if (db.prepare('SELECT COUNT(*) c FROM replica_accounts').get().c === 0) {
  const insReplica = db.prepare('INSERT OR IGNORE INTO replica_accounts(id,owner,currency,balance,reserved) VALUES(?,?,?, ?,0)');
  for (const rows of Object.values(SEED))
    for (const [id, owner, bal] of rows) insReplica.run(id, owner, 'USD', bal);
}

const now = () => new Date().toISOString();
const tx = (fn) => { // transacção local ACID
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
};

let fault = { drop_commit: false, drop_prepare: false };

// Fase 1: PREPARE -> vota YES (reserva fundos de forma durável) ou NO
function prepare({ txid, account, delta }) {
  return tx(() => {
    const ex = db.prepare('SELECT state FROM participant_tx WHERE txid=? AND account=?').get(txid, account);
    if (ex) return { vote: ex.state === 'ABORTED' ? 'NO' : 'YES', reason: ex.state === 'ABORTED' ? 'already_aborted' : 'idempotent' };
    const acc = db.prepare('SELECT balance, reserved FROM accounts WHERE id=?').get(account);
    if (!acc) return { vote: 'NO', reason: 'unknown_account' };
    if (delta < 0 && acc.balance - acc.reserved + delta < 0) {
      db.prepare('INSERT INTO participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta, 'ABORTED', now());
      return { vote: 'NO', reason: 'insufficient_funds' };
    }
    if (delta < 0) db.prepare('UPDATE accounts SET reserved = reserved + ? WHERE id=?').run(-delta, account);
    db.prepare('INSERT INTO participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta, 'PREPARED', now());
    return { vote: 'YES' };
  });
}

// Fase 2: COMMIT (idempotente)
function commit({ txid, account }) {
  return tx(() => {
    const r = db.prepare('SELECT delta, state FROM participant_tx WHERE txid=? AND account=?').get(txid, account);
    if (!r) throw new Error('commit_without_prepare');
    if (r.state === 'COMMITTED') return { ack: true, note: 'already_committed' };
    if (r.state !== 'PREPARED') throw new Error('commit_on_' + r.state);
    if (r.delta < 0) db.prepare('UPDATE accounts SET balance = balance + ?, reserved = reserved - ? WHERE id=?').run(r.delta, -r.delta, account);
    else db.prepare('UPDATE accounts SET balance = balance + ? WHERE id=?').run(r.delta, account);
    db.prepare('UPDATE replica_accounts SET balance=balance+?, reserved=MAX(0,reserved-?) WHERE id=?')
      .run(r.delta, r.delta < 0 ? -r.delta : 0, account);
    db.prepare('INSERT OR IGNORE INTO replica_tx(txid,account,delta) VALUES(?,?,?)').run(txid, account, r.delta);
    db.prepare('UPDATE participant_tx SET state=?, updated=? WHERE txid=? AND account=?').run('COMMITTED', now(), txid, account);
    return { ack: true };
  });
}

// Fase 2: ABORT (idempotente; grava "tombstone" se o PREPARE nunca chegou)
function abort({ txid, account, delta }) {
  return tx(() => {
    const r = db.prepare('SELECT delta, state FROM participant_tx WHERE txid=? AND account=?').get(txid, account);
    if (!r) { db.prepare('INSERT INTO participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta || 0, 'ABORTED', now()); return { ack: true, note: 'tombstone' }; }
    if (r.state === 'ABORTED') return { ack: true, note: 'already_aborted' };
    if (r.state === 'COMMITTED') throw new Error('abort_after_commit');
    if (r.delta < 0) db.prepare('UPDATE accounts SET reserved = reserved - ? WHERE id=?').run(-r.delta, account);
    db.prepare('UPDATE participant_tx SET state=?, updated=? WHERE txid=? AND account=?').run('ABORTED', now(), txid, account);
    return { ack: true };
  });
}

// ---- Failover: participante SUBSTITUTO (só créditos; o dinheiro fica retido até o nó dono voltar) ----
const regionOf = (acc) => acc.split('-')[0];
function standinPrepare({ txid, account, delta }) {
  return tx(() => {
    if (regionOf(account) === REGION) return { vote: 'NO', reason: 'not_a_standin' };
    const ready = db.prepare("SELECT value FROM replica_meta WHERE key='ready'").get();
    if (!ready || ready.value !== '1') return { vote: 'NO', reason: 'replica_not_synchronized' };
    const ex = db.prepare('SELECT state FROM replica_participant_tx WHERE txid=? AND account=?').get(txid, account);
    if (ex) return { vote: ex.state === 'ABORTED' ? 'NO' : 'YES', reason: ex.state === 'ABORTED' ? 'already_aborted' : 'idempotent' };
    const acc = db.prepare('SELECT balance,reserved FROM replica_accounts WHERE id=?').get(account);
    if (!acc) return { vote: 'NO', reason: 'unknown_replica_account' };
    if (delta < 0 && acc.balance - acc.reserved + delta < 0) {
      db.prepare('INSERT INTO replica_participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta, 'ABORTED', now());
      return { vote: 'NO', reason: 'insufficient_funds' };
    }
    if (delta < 0) db.prepare('UPDATE replica_accounts SET reserved=reserved+? WHERE id=?').run(-delta, account);
    db.prepare('INSERT INTO replica_participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta, 'PREPARED', now());
    return { vote: 'YES', standin: NODE };
  });
}
function standinCommit({ txid, account }) {
  return tx(() => {
    const r = db.prepare('SELECT delta,state FROM replica_participant_tx WHERE txid=? AND account=?').get(txid, account);
    if (!r) throw new Error('commit_without_prepare');
    if (r.state === 'COMMITTED') return { ack: true, note: 'already_committed' };
    if (r.state !== 'PREPARED') throw new Error('commit_on_' + r.state);
    if (r.delta < 0) db.prepare('UPDATE replica_accounts SET balance=balance+?, reserved=reserved-? WHERE id=?').run(r.delta, -r.delta, account);
    else db.prepare('UPDATE replica_accounts SET balance=balance+? WHERE id=?').run(r.delta, account);
    db.prepare('UPDATE replica_participant_tx SET state=?,updated=? WHERE txid=? AND account=?').run('COMMITTED', now(), txid, account);
    db.prepare('INSERT OR IGNORE INTO replica_tx(txid,account,delta) VALUES(?,?,?)').run(txid, account, r.delta);
    return { ack: true, replicated: true };
  });
}
function standinAbort({ txid, account, delta }) {
  return tx(() => {
    const r = db.prepare('SELECT delta,state FROM replica_participant_tx WHERE txid=? AND account=?').get(txid, account);
    if (!r) { db.prepare('INSERT INTO replica_participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta || 0, 'ABORTED', now()); return { ack: true, note: 'tombstone' }; }
    if (r.state === 'ABORTED') return { ack: true, note: 'already_aborted' };
    if (r.state === 'COMMITTED') throw new Error('abort_after_commit');
    if (r.delta < 0) db.prepare('UPDATE replica_accounts SET reserved=reserved-? WHERE id=?').run(-r.delta, account);
    db.prepare('UPDATE replica_participant_tx SET state=?,updated=? WHERE txid=? AND account=?').run('ABORTED', now(), txid, account);
    return { ack: true };
  });
}
function replicaApply({ txid, account, delta }) {
  return tx(() => {
    const seen = db.prepare('SELECT 1 FROM replica_tx WHERE txid=? AND account=?').get(txid, account);
    if (seen) return { ack: true, note: 'already_applied' };
    if (!db.prepare('SELECT id FROM replica_accounts WHERE id=?').get(account)) throw new Error('unknown_replica_account');
    db.prepare('UPDATE replica_accounts SET balance=balance+? WHERE id=?').run(delta, account);
    db.prepare('INSERT INTO replica_tx(txid,account,delta) VALUES(?,?,?)').run(txid, account, delta);
    if (regionOf(account) === REGION) {
      const p = db.prepare('SELECT state FROM participant_tx WHERE txid=? AND account=?').get(txid, account);
      if (!p || p.state !== 'COMMITTED') {
        db.prepare('UPDATE accounts SET balance=balance+?, reserved=MAX(0,reserved-?) WHERE id=?').run(delta, delta < 0 ? -delta : 0, account);
        if (p && p.state === 'PREPARED') db.prepare('UPDATE participant_tx SET state=?,updated=? WHERE txid=? AND account=?').run('COMMITTED', now(), txid, account);
        else if (!p) db.prepare('INSERT INTO participant_tx VALUES(?,?,?,?,?)').run(txid, account, delta, 'COMMITTED', now());
      }
    }
    return { ack: true };
  });
}
function release({ txid, account }) { // crédito entregue ao nó dono: deixa de estar retido (idempotente)
  return tx(() => {
    const r = db.prepare('SELECT state FROM held_credits WHERE txid=? AND account=?').get(txid, account);
    if (!r) throw new Error('unknown_held_credit');
    if (r.state === 'FORWARDED') return { ack: true, note: 'already_forwarded' };
    if (r.state !== 'HELD') throw new Error('release_on_' + r.state);
    db.prepare('UPDATE held_credits SET state=?, updated=? WHERE txid=? AND account=?').run('FORWARDED', now(), txid, account);
    return { ack: true };
  });
}

const app = createApp(NODE);
const guard = (roles) => (ctx) => { const a = auth(ctx.req, roles); if (a.error) { ctx.send(a.error, { error: a.msg }); return null; } return a.claims; };
const SERVICE = guard(['service']);

app.route('POST', /^\/prepare$/, (ctx) => {
  if (!SERVICE(ctx)) return;
  if (fault.drop_prepare) { log(NODE, 'FALHA INJECTADA: prepare descartado'); return ctx.req.socket.destroy(); }
  const r = ctx.body.standin ? standinPrepare(ctx.body) : prepare(ctx.body);
  log(NODE, `PREPARE${ctx.body.standin ? '[SUBSTITUTO]' : ''} ${ctx.body.txid.slice(0, 8)} ${ctx.body.account} delta=${ctx.body.delta} -> ${r.vote}${r.reason ? ' (' + r.reason + ')' : ''}`);
  audit(NODE, 'PREPARE', { ...ctx.body, ...r });
  ctx.send(200, r);
});
app.route('POST', /^\/commit$/, (ctx) => {
  if (!SERVICE(ctx)) return;
  if (fault.drop_commit) { log(NODE, 'FALHA INJECTADA: commit descartado (partição de rede)'); return ctx.req.socket.destroy(); }
  const r = ctx.body.standin ? standinCommit(ctx.body) : commit(ctx.body);
  log(NODE, `COMMIT${ctx.body.standin ? '[SUBSTITUTO: crédito retido]' : ' '} ${ctx.body.txid.slice(0, 8)} ${ctx.body.account} -> ack`);
  audit(NODE, 'COMMIT', { ...ctx.body, ...r });
  ctx.send(200, r);
});
app.route('POST', /^\/abort$/, (ctx) => {
  if (!SERVICE(ctx)) return;
  const r = ctx.body.standin ? standinAbort(ctx.body) : abort(ctx.body);
  log(NODE, `ABORT   ${ctx.body.txid.slice(0, 8)} ${ctx.body.account} -> ack`);
  audit(NODE, 'ABORT', { ...ctx.body, ...r });
  ctx.send(200, r);
});
app.route('POST', /^\/release$/, (ctx) => {   // o coordenador confirma que o nó dono já recebeu o crédito
  if (!SERVICE(ctx)) return;
  const r = release(ctx.body);
  log(NODE, `RELEASE ${ctx.body.txid.slice(0, 8)} ${ctx.body.account} -> crédito retido entregue ao nó dono`);
  audit(NODE, 'HELD_RELEASED', { ...ctx.body, ...r });
  ctx.send(200, r);
});
app.route('POST', /^\/replica\/apply$/, (ctx) => {
  if (!SERVICE(ctx)) return;
  const r = replicaApply(ctx.body);
  audit(NODE, 'REPLICA_APPLY', { ...ctx.body, ...r });
  ctx.send(200, r);
});
app.route('GET', /^\/replica\/snapshot$/, (ctx) => {
  if (!SERVICE(ctx)) return;
  const replicas = db.prepare('SELECT id,owner,currency,balance,reserved FROM replica_accounts').all();
  const home = db.prepare('SELECT id,owner,currency,balance,reserved FROM accounts').all();
  const byId = new Map(replicas.map(a => [a.id, a]));
  for (const a of home) byId.set(a.id, a); // primário prevalece no snapshot do próprio dono
  const applied = db.prepare('SELECT txid,account,delta FROM replica_tx').all();
  ctx.send(200, { region: REGION, accounts: [...byId.values()], replica_tx: applied });
});
app.route('POST', /^\/replica\/install$/, (ctx) => {
  if (!SERVICE(ctx)) return;
  const rows = Array.isArray(ctx.body.accounts) ? ctx.body.accounts : [];
  tx(() => {
    const up = db.prepare('INSERT INTO replica_accounts(id,owner,currency,balance,reserved) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,currency=excluded.currency,balance=excluded.balance,reserved=excluded.reserved');
    const upHome = db.prepare('INSERT INTO accounts(id,owner,currency,balance,reserved) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,currency=excluded.currency,balance=excluded.balance,reserved=excluded.reserved');
    for (const a of rows) {
      up.run(a.id,a.owner,a.currency,a.balance,a.reserved || 0);
      if (regionOf(a.id) === REGION) upHome.run(a.id,a.owner,a.currency,a.balance,a.reserved || 0);
    }
    for (const x of (Array.isArray(ctx.body.replica_tx) ? ctx.body.replica_tx : []))
      db.prepare('INSERT OR IGNORE INTO replica_tx(txid,account,delta) VALUES(?,?,?)').run(x.txid,x.account,x.delta);
    if (ctx.body.ready === true)
      db.prepare("INSERT INTO replica_meta(key,value) VALUES('ready','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  });
  ctx.send(200, { ack: true, installed: rows.length, replica_ready: !!db.prepare("SELECT value FROM replica_meta WHERE key='ready'").get() });
});
app.route('GET', /^\/replica\/accounts\/([A-Z]{2}-\d+)$/, (ctx) => {
  const c = guard(['service','admin','customer'])(ctx); if (!c) return;
  const ready = db.prepare("SELECT value FROM replica_meta WHERE key='ready'").get();
  if (!ready || ready.value !== '1') return ctx.send(503,{error:'replica_not_synchronized'});
  const id = ctx.params[0];
  if (c.role === 'customer' && !c.accounts.includes(id)) return ctx.send(403,{error:'not_your_account'});
  const a = db.prepare('SELECT id,owner,currency,balance,reserved FROM replica_accounts WHERE id=?').get(id);
  a ? ctx.send(200,{...a,node:NODE,replica:true}) : ctx.send(404,{error:'unknown_account'});
});
app.route('GET', /^\/accounts\/([A-Z]{2}-\d+)$/, (ctx) => {
  const c = guard(['service', 'admin', 'customer'])(ctx); if (!c) return;
  const id = ctx.params[0];
  if (c.role === 'customer' && !c.accounts.includes(id)) return ctx.send(403, { error: 'not_your_account' });
  const a = db.prepare('SELECT id, owner, currency, balance, reserved FROM accounts WHERE id=?').get(id);
  a ? ctx.send(200, { ...a, node: NODE }) : ctx.send(404, { error: 'unknown_account' });
});
app.route('GET', /^\/replica\/total\/(EU|AM|AF)$/, (ctx) => {
  if (!guard(['service','admin'])(ctx)) return;
  const ready = db.prepare("SELECT value FROM replica_meta WHERE key='ready'").get();
  if (!ready || ready.value !== '1') return ctx.send(503,{error:'replica_not_synchronized'});
  const region = ctx.params[0];
  const t = db.prepare('SELECT SUM(balance) b, SUM(reserved) r FROM replica_accounts WHERE id LIKE ?').get(region + '-%');
  ctx.send(200, { node: NODE, replica: true, region, total_balance: t.b || 0, total_reserved: t.r || 0, total_held: 0 });
});
app.route('GET', /^\/total$/, (ctx) => { // invariante de conservação (auditoria)
  if (!guard(['service', 'admin'])(ctx)) return;
  const t = db.prepare('SELECT SUM(balance) b, SUM(reserved) r FROM accounts').get();
  const h = db.prepare("SELECT COALESCE(SUM(amount),0) h FROM held_credits WHERE state='HELD'").get();
  ctx.send(200, { node: NODE, total_balance: t.b, total_reserved: t.r, total_held: h.h });
});
app.route('POST', /^\/admin\/fault$/, (ctx) => { // injecção de falhas para a demonstração
  if (!guard(['admin'])(ctx)) return;
  fault = { drop_commit: !!ctx.body.drop_commit, drop_prepare: !!ctx.body.drop_prepare };
  log(NODE, 'falhas configuradas', fault);
  ctx.send(200, fault);
});
app.route('GET', /^\/health$/, ({ send }) => {
  const ready = db.prepare("SELECT value FROM replica_meta WHERE key='ready'").get();
  send(200, { status: 'UP', node: NODE, region: REGION, replica_ready: !!ready && ready.value === '1' });
});
app.listen(PORT);
