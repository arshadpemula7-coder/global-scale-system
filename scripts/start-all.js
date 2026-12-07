'use strict';
// Arranca TODOS os nós (EU, AM, AF) + interface web, sem Docker, para uso manual.
// Uso: node scripts/start-all.js     (Ctrl+C para parar)   |   --reset apaga os dados
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const RUN = path.join(ROOT, 'run-local');
if (process.argv.includes('--reset')) fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(RUN, { recursive: true });
const ENV = { ...process.env, DATA_DIR: path.join(RUN, 'data'), AUDIT_DIR: path.join(RUN, 'dfs-audit'), NODE_NO_WARNINGS: '1' };
const py = process.platform === 'win32' ? 'python' : 'python3';
const defs = [
  ['auth-service', 'node', ['auth-service/server.js'], {}],
  ['shard-eu', 'node', ['shard-node/server.js'], { REGION: 'EU' }],
  ['shard-am', 'node', ['shard-node/server.js'], { REGION: 'AM' }],
  ['shard-af', 'node', ['shard-node/server.js'], { REGION: 'AF' }],
  ['legacy-bank', py, ['legacy-bank/legacy_bank.py'], {}],
  ['core-api', 'node', ['core-api/server.js'], {}],
  ['web-ui', 'node', ['web-ui/server.js'], {}],
];
const procs = defs.map(([name, cmd, args, env]) => {
  const out = fs.openSync(path.join(RUN, name + '.log'), 'a');
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...ENV, ...env }, stdio: ['ignore', out, out] });
  p.on('exit', (c) => console.log(`[${name}] terminou (código ${c}) - ver run-local/${name}.log`));
  return p;
});
console.log('\nSistema a arrancar... aguarde 2 segundos.\n');
console.log('  Interface web:  https://localhost:9500   (aceite o aviso do certificado autoassinado)');
console.log('  Contas:         ana/ana123 (cliente EU) | carla/carla123 (cliente AM) | amina/amina123 (cliente AF) | admin/admin123');
console.log('  Logs:           run-local/*.log   |   Ctrl+C para parar tudo\n');
const stopAll = () => { procs.forEach((p) => p.kill('SIGKILL')); process.exit(0); };
process.on('SIGINT', stopAll); process.on('SIGTERM', stopAll);
