'use strict';
// "Sign in as": App Owner only, sensitive self-service actions blocked, way back restores the owner.
process.env.VMTL_DB = ':memory:';
delete process.env.DB_RUNTIME;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db/runtime');

test('only the App Owner can sign in as another account and return', async t => {
  await db.ensureSchema();
  const caps = require('../src/services/capabilities').defaultsByRole();
  const ids = {};
  for (const slug of ['administrator', 'staff']) {
    let row = await db.get('SELECT id FROM roles WHERE slug=?', [slug]);
    if (!row) { await db.run('INSERT INTO roles(slug,name) VALUES(?,?)', [slug, slug]); row = await db.get('SELECT id FROM roles WHERE slug=?', [slug]); }
    ids[slug] = row.id;
    for (const c of caps[slug]) await db.run('INSERT INTO role_capabilities(role_id,capability) VALUES(?,?) ON CONFLICT DO NOTHING', [row.id, c]);
  }
  const { hashPassword } = require('../src/util/password');
  const pw = hashPassword('Fixture#Pass1');
  await db.run('INSERT INTO users(id,name,email,password_hash,role_id,is_super_admin) VALUES(1,?,?,?,?,1),(2,?,?,?,?,0),(3,?,?,?,?,0)',
    ['Owner', 'owner@test', pw, ids.administrator, 'Sys Admin', 'admin@test', pw, ids.administrator, 'Staff', 'staff@test', pw, ids.staff]);

  const express = require('express'); const session = require('express-session');
  const app = require('../src/middleware/asyncSafe').asyncSafe(express()); app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
  app.use('/api', require('../src/routes/api')); app.use(require('../src/middleware/errorHandler'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r)); t.after(() => new Promise(r => server.close(r)));
  const agent = () => {
    let cookie = '';
    return async (url, method = 'GET', body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      return r;
    };
  };
  const login = async (email) => { const a = agent(); assert.equal((await a('/login', 'POST', { email, password: 'Fixture#Pass1' })).status, 200); return a; };

  // A System Administrator may not.
  const admin = await login('admin@test');
  assert.equal((await admin('/impersonation/start', 'POST', { user_id: 3 })).status, 403);

  const owner = await login('owner@test');
  assert.equal((await owner('/impersonation/start', 'POST', { user_id: 1 })).status, 400);
  let r = await owner('/impersonation/start', 'POST', { user_id: 3 });
  assert.equal(r.status, 200, await r.clone().text());
  let me = (await (await owner('/me')).json()).user;
  assert.equal(me.id, 3); assert.equal(me.impersonation.by_id, 1);
  assert.equal((await owner('/users')).status, 403, 'acts with the staff member\'s permissions');
  assert.equal((await owner('/me/password', 'POST', { current_password: 'Fixture#Pass1', new_password: 'Another#Pass2' })).status, 403);
  assert.equal((await owner('/impersonation/start', 'POST', { user_id: 2 })).status, 403);
  r = await owner('/impersonation/stop', 'POST');
  assert.equal(r.status, 200);
  me = (await (await owner('/me')).json()).user;
  assert.equal(me.id, 1); assert.equal(me.impersonation, undefined);
  assert.ok(await db.get("SELECT id FROM audit_logs WHERE action='auth.impersonation_started'"));
  assert.ok(await db.get("SELECT id FROM audit_logs WHERE action='auth.impersonation_ended'"));
});
