'use strict';
// Demonstração laboratorial automática (sem Docker): arranca os 5 nós como processos
// locais, executa os cenários críticos e imprime as evidências.
// Uso: node scripts/demo.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const C = require('../lib/common');

const ROOT = path.join(__dirname, '..');
const RUN = path.join(ROOT, 'run-demo');
fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(RUN, { recursive: true });
const ENV = { ...process.env, DATA_DIR: path.join(RUN, 'data'), AUDIT_DIR: path.join(RUN, 'dfs-audit'), NODE_NO_WARNINGS: '1' };
const KEY = process.env.INTEGRITY_KEY || 'chave-integridade-dev';
const URL = { auth: 'https://localhost:9444', core: 'https://localhost:9443', eu: 'https://localhost:9101', am: 'https://localhost:9102', af: 'https://localhost:9103', legacy: 'https://localhost:9200' };

const procs = {};
const logf = (n) => fs.openSync(path.join(RUN, n + '.log'), 'a');
function start(name) {
  const defs = {
    'auth-service': ['node', ['auth-service/server.js'], {}],
    'shard-eu': ['node', ['shard-node/server.js'], { REGION: 'EU' }],
    'shard-am': ['node', ['shard-node/server.js'], { REGION: 'AM' }],
    'shard-af': ['node', ['shard-node/server.js'], { REGION: 'AF' }],
    'legacy-bank': ['python3', ['legacy-bank/legacy_bank.py'], {}],
    'core-api': ['node', ['core-api/server.js'], {}],
  };
  const [cmd, args, env] = defs[name];
  const out = logf(name);
  procs[name] = spawn(cmd, args, { cwd: ROOT, env: { ...ENV, ...env }, stdio: ['ignore', out, out] });
}
const stop = (name) => new Promise((r) => { const p = procs[name]; if (!p || p.exitCode !== null) return r(); p.once('exit', r); p.kill('SIGKILL'); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp(base) { for (let i = 0; i < 60; i++) { try { const r = await C.request(base + '/health', { timeout: 500 }); if (r.status === 200) return; } catch (_) {} await sleep(150); } throw new Error('timeout a arrancar ' + base); }

const login = async (u, p) => (await C.request(URL.auth + '/login', { method: 'POST', body: { username: u, password: p } })).json.access_token;
const H = (t) => ({ Authorization: 'Bearer ' + t });
function mkTx(from, to, cents, over = {}) {
  const t = { txid: crypto.randomUUID(), from, to, amount_cents: cents, currency: 'USD', ...over };
  t.hmac = C.hmacTx(t, KEY);
  return t;
}
const transfer = (tok, t) => C.request(URL.core + '/transfers', { method: 'POST', body: t, headers: H(tok), timeout: 8000 });
const bal = async (tok, acc) => (await C.request(URL.core + '/accounts/' + acc, { headers: H(tok) })).json;
const money = (c) => (c / 100).toFixed(2);
async function balances(adm, label) {
  const out = [];
  for (const a of ['EU-001', 'EU-002', 'AM-001', 'AM-002', 'AF-001', 'AF-002']) { const b = await bal(adm, a); out.push(`${a}=${b.balance !== undefined ? money(b.balance) : '?'}${b.reserved ? '(res ' + money(b.reserved) + ')' : ''}`); }
  console.log(`   saldos [${label}]: ${out.join('  ')}`);
}
const H1 = (s) => console.log(`\n${'='.repeat(78)}\n${s}\n${'='.repeat(78)}`);
const show = (r) => console.log(`   HTTP ${r.status} ->`, JSON.stringify(r.json));

(async () => {
  H1('0. ARRANQUE DOS NÓS (auth, shard-EU, shard-AM, shard-AF, legacy-bank[Python], core-api)');
  ['auth-service', 'shard-eu', 'shard-am', 'shard-af', 'legacy-bank'].forEach(start);
  await Promise.all([waitUp(URL.auth), waitUp(URL.eu), waitUp(URL.am), waitUp(URL.af), waitUp(URL.legacy)]);
  start('core-api'); await waitUp(URL.core);
  console.log('   todos os nós responderam /health via HTTPS');

  const ana = await login('ana', 'ana123');
  const carla = await login('carla', 'carla123');
  const adm = await login('admin', 'admin123');
  await balances(adm, 'inicial');

  H1('1. TRANSFERÊNCIA ENTRE NÓS DIFERENTES (EU-001 -> AM-001, 100.00 USD) [2PC com sucesso]');
  let r = await transfer(ana, mkTx('EU-001', 'AM-001', 10000)); show(r);
  await balances(adm, 'após sucesso');

  H1('1b. NÓ DE ÁFRICA (shard-AF): EU -> AF e AF -> AM (200.00 e 50.00 USD) [2PC com o 3.º fragmento]');
  const amina = await login('amina', 'amina123');
  r = await transfer(ana, mkTx('EU-001', 'AF-001', 20000)); show(r);
  r = await transfer(amina, mkTx('AF-001', 'AM-001', 5000)); show(r);
  console.log('   Amina tenta debitar conta de outra região:'); r = await transfer(amina, mkTx('EU-001', 'AF-001', 100)); show(r);
  await balances(adm, 'após transferências com AF');

  H1('1c. FAILOVER: NÓ DE DESTINO (AF) CAÍDO [crédito segue para outro nó disponível, sem abortar]');
  await stop('shard-af'); console.log('   shard-af DERRUBADO (kill -9)');
  const t1c = mkTx('EU-001', 'AF-002', 3000);
  r = await transfer(ana, t1c); show(r);
  const tEUc = (await C.request(URL.eu + '/total', { headers: H(adm) })).json;
  console.log(`   shard-eu (substituto): crédito retido = ${money(tEUc.total_held)}  (AF-002 ainda não o recebeu: o nó dono está em baixo)`);
  start('shard-af'); await waitUp(URL.af); console.log('   shard-af REINICIADO (dados recuperados do disco); a aguardar entrega automática...');
  await sleep(3500);
  r = await C.request(URL.core + '/transfers/' + t1c.txid, { headers: H(adm) }); console.log('   estado final da tx 1c:', JSON.stringify(r.json));
  const tEUd = (await C.request(URL.eu + '/total', { headers: H(adm) })).json;
  console.log(`   shard-eu: crédito retido = ${money(tEUd.total_held)} (entregue ao nó dono)`);
  await balances(adm, 'AF-002 recebeu 30.00');

  H1('2. FUNDOS INSUFICIENTES (EU-002 tem 500.00; pede 900.00) [voto NO -> ABORT]');
  const a2 = await login('ana', 'ana123');
  r = await transfer(a2, mkTx('EU-002', 'AM-002', 90000)); show(r);
  await balances(adm, 'sem alteração');

  H1('3. NÓ DE ORIGEM CAÍDO (shard-AM, débito AM-001) [sem failover no débito: PREPARE falha -> ABORT, sem perda de dinheiro]');
  await stop('shard-am'); console.log('   shard-am DERRUBADO');
  const t3 = mkTx('AM-001', 'EU-001', 5000);
  r = await transfer(carla, t3); show(r);
  const eu = await bal(adm, 'EU-001'); console.log(`   EU-001 após falha: saldo=${money(eu.balance)} reservado=${money(eu.reserved)} (nada creditado)`);
  start('shard-am'); await waitUp(URL.am); console.log('   shard-am REINICIADO (dados recuperados do disco)');
  await sleep(3000);
  r = await C.request(URL.core + '/transfers/' + t3.txid, { headers: H(adm) }); console.log('   estado final da tx 3:', JSON.stringify(r.json));
  await balances(adm, 'após recuperação');

  H1('3b. FAILOVER ENCADEADO: DESTINO (AM) E O PRIMEIRO SUBSTITUTO (EU) CAÍDOS [o crédito segue para o 3.º nó, AF]');
  await stop('shard-am'); await stop('shard-eu'); console.log('   shard-am e shard-eu DERRUBADOS');
  const t3b = mkTx('AF-001', 'AM-002', 2000);
  r = await transfer(amina, t3b); show(r);
  const tAFb = (await C.request(URL.af + '/total', { headers: H(adm) })).json;
  console.log('   shard-af: crédito retido =', money(tAFb.total_held));
  start('shard-am'); start('shard-eu'); await Promise.all([waitUp(URL.am), waitUp(URL.eu)]); console.log('   shard-am e shard-eu REINICIADOS; a aguardar entrega...');
  await sleep(3500);
  r = await C.request(URL.core + '/transfers/' + t3b.txid, { headers: H(adm) }); console.log('   estado final da tx 3b:', JSON.stringify(r.json));
  await balances(adm, 'AM-002 recebeu 20.00');

  H1('4. COORDENADOR MORRE APÓS DECIDIR COMMIT [recuperação pelo log durável]');
  await C.request(URL.core + '/admin/fault', { method: 'POST', body: { crash: 'after_decision' }, headers: H(adm) });
  const t4 = mkTx('EU-001', 'AM-002', 2500);
  try { r = await transfer(ana, t4); show(r); } catch (e) { console.log('   cliente: ligação cortada (' + e.code + ') - coordenador caiu'); }
  await sleep(500);
  await balances(adm, 'só shards consultáveis').catch(() => {});
  const eu4 = (await C.request(URL.eu + '/accounts/EU-001', { headers: H(adm) })).json;
  console.log(`   EU-001 durante a falha: saldo=${money(eu4.balance)} reservado=${money(eu4.reserved)} (fundos reservados, transacção em dúvida)`);
  start('core-api'); await waitUp(URL.core); await sleep(3000);
  r = await C.request(URL.core + '/transfers/' + t4.txid, { headers: H(adm) }); console.log('   após reinício do coordenador:', JSON.stringify(r.json));
  await balances(adm, 'após recuperação');

  H1('5. PARTIÇÃO DE REDE NA FASE 2 (shard-AM ignora COMMIT) [202 COMMITTING -> reentrega]');
  await C.request(URL.am + '/admin/fault', { method: 'POST', body: { drop_commit: true }, headers: H(adm) });
  const t5 = mkTx('EU-001', 'AM-001', 1000);
  r = await transfer(ana, t5); show(r);
  await balances(adm, 'durante a partição (EU já debitado, AM ainda não creditado)');
  await C.request(URL.am + '/admin/fault', { method: 'POST', body: { drop_commit: false }, headers: H(adm) });
  console.log('   partição removida; a aguardar reentrega automática...'); await sleep(3500);
  r = await C.request(URL.core + '/transfers/' + t5.txid, { headers: H(adm) }); console.log('   estado final da tx 5:', JSON.stringify(r.json));
  await balances(adm, 'consistente');

  H1('6. SEGURANÇA');
  console.log(' 6a. sem token:'); r = await C.request(URL.core + '/transfers', { method: 'POST', body: mkTx('EU-001', 'AM-001', 100) }); show(r);
  console.log(' 6b. token forjado (assinado com outra chave RSA):');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const forged = C.signJwt({ sub: 'hacker', role: 'admin', accounts: ['*'] }, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  r = await transfer(forged, mkTx('EU-001', 'AM-001', 100)); show(r);
  console.log(' 6c. token com alg=none:');
  const none = Buffer.from('{"alg":"none"}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ iss: 'global-scale-auth', role: 'admin', exp: 9999999999 })).toString('base64url') + '.';
  r = await transfer(none, mkTx('EU-001', 'AM-001', 100)); show(r);
  console.log(' 6d. payload adulterado em trânsito (montante alterado depois de assinado o HMAC):');
  const tam = mkTx('EU-001', 'AM-001', 100); tam.amount_cents = 99999; r = await transfer(ana, tam); show(r);
  console.log(' 6e. cliente Carla tenta debitar conta da Ana:'); r = await transfer(carla, mkTx('EU-001', 'AM-001', 100)); show(r);
  console.log(' 6f. nó legado rejeita pedido sem token de serviço:');
  r = await C.request(URL.legacy + '/settle', { method: 'POST', body: '<Settlement/>', raw: true, headers: { Authorization: 'Bearer ' + ana } }); console.log('   HTTP', r.status, r.text);
  console.log(' 6g. ligação em texto simples (HTTP) ao porto TLS:');
  await new Promise((res) => { const s = require('net').connect(9443, 'localhost', () => { s.write('GET /health HTTP/1.1\r\nHost: x\r\n\r\n'); }); let d = ''; s.on('data', (c) => (d += c)); s.on('close', () => { console.log('   resposta do servidor a HTTP simples:', (d ? JSON.stringify(d.slice(0, 40)) : '(ligação fechada sem dados: handshake TLS falhou)')); res(); }); s.on('error', () => res()); setTimeout(() => { s.destroy(); res(); }, 1500); });

  H1('7. CONCORRÊNCIA: 60 transferências simultâneas de 10.00 a partir de EU-002 (saldo 500.00)');
  const before = await balances(adm, 'antes');
  const results = await Promise.all(Array.from({ length: 60 }, () => transfer(ana, mkTx('EU-002', 'AM-002', 1000)).then((x) => x.status)));
  const ok = results.filter((s) => s === 201).length, ko = results.filter((s) => s === 409).length;
  console.log(`   sucesso (201): ${ok}   abortadas por fundos insuficientes (409): ${ko}`);
  await sleep(500);
  await balances(adm, 'depois');
  const eu2 = await bal(adm, 'EU-002'); console.log(`   EU-002 final = ${money(eu2.balance)} (nunca negativo) | reservado = ${money(eu2.reserved)}`);

  H1('8. INVARIANTE DE CONSERVAÇÃO (soma de todos os saldos deve ser 3600.00 = 1000+500+800+300+700+300)');
  const tEU = (await C.request(URL.eu + '/total', { headers: H(adm) })).json, tAM = (await C.request(URL.am + '/total', { headers: H(adm) })).json, tAF = (await C.request(URL.af + '/total', { headers: H(adm) })).json;
  const SUM = tEU.total_balance + tAM.total_balance + tAF.total_balance + tEU.total_held + tAM.total_held + tAF.total_held;
  console.log(`   EU=${money(tEU.total_balance)} + AM=${money(tAM.total_balance)} + AF=${money(tAF.total_balance)} = ${money(SUM)}  reservas pendentes=${tEU.total_reserved + tAM.total_reserved + tAF.total_reserved}  créditos retidos=${tEU.total_held + tAM.total_held + tAF.total_held}`);
  console.log(SUM === 360000 ? '   >>> OK: nenhum dinheiro criado ou perdido' : '   >>> ERRO DE CONSISTÊNCIA');

  H1('9. DFS: ficheiros de auditoria partilhados escritos por cada nó');
  for (const f of fs.readdirSync(ENV.AUDIT_DIR)) console.log(`   ${f.padEnd(22)} ${fs.readFileSync(path.join(ENV.AUDIT_DIR, f), 'utf8').trim().split('\n').length} eventos`);

  Object.keys(procs).forEach((n) => procs[n].kill('SIGKILL'));
  process.exit(0);
})().catch((e) => { console.error('DEMO FALHOU:', e); Object.keys(procs).forEach((n) => procs[n].kill('SIGKILL')); process.exit(1); });
