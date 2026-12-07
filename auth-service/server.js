'use strict';
// Nó emissor de tokens. Só ele possui a chave PRIVADA; os restantes nós
// validam os tokens com a chave PÚBLICA (validação descentralizada).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { log, audit, signJwt, createApp, CERT_DIR } = require('../lib/common');

const NODE = 'auth-service';
const PORT = +process.env.PORT || 9444;
const priv = fs.readFileSync(path.join(CERT_DIR, 'jwt_private.pem'));

const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const mk = (pw, extra) => { const salt = crypto.randomBytes(8).toString('hex'); return { salt, h: hash(pw, salt), ...extra }; };

// Utilizadores de demonstração (palavras-passe guardadas com scrypt + salt)
const USERS = {
  ana:      mk('ana123',   { role: 'customer', accounts: ['EU-001', 'EU-002'] }),
  carla:    mk('carla123', { role: 'customer', accounts: ['AM-001', 'AM-002'] }),
  amina:    mk('amina123', { role: 'customer', accounts: ['AF-001', 'AF-002'] }),
  admin:    mk('admin123', { role: 'admin',    accounts: ['*'] }),
  'svc-core': mk(process.env.SVC_CORE_SECRET || 'core-secret', { role: 'service', accounts: ['*'] }),
};

const app = createApp(NODE);

app.route('POST', /^\/login$/, ({ body, send }) => {
  const u = USERS[body.username];
  const ok = u && crypto.timingSafeEqual(Buffer.from(hash(String(body.password || ''), u.salt)), Buffer.from(u.h));
  if (!ok) {
    audit(NODE, 'LOGIN_FAIL', { user: body.username });
    return send(401, { error: 'invalid_credentials' });
  }
  const token = signJwt({ sub: body.username, role: u.role, accounts: u.accounts }, priv, u.role === 'service' ? 3600 : 900);
  audit(NODE, 'LOGIN_OK', { user: body.username, role: u.role });
  log(NODE, `login ok: ${body.username} (${u.role})`);
  send(200, { access_token: token, token_type: 'Bearer', expires_in: u.role === 'service' ? 3600 : 900 });
});

app.route('GET', /^\/health$/, ({ send }) => send(200, { status: 'UP', node: NODE }));
app.listen(PORT);
