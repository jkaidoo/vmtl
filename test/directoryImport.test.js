'use strict';
// Add-from-directory (Users page): search + import for every role that manages users.
process.env.VMTL_DB = ':memory:';
if (process.env.VMTL_TEST_PG === '1') { process.env.DB_RUNTIME = 'postgres'; process.env.PGLITE_DIR = 'memory://'; delete process.env.DATABASE_URL; }
else delete process.env.DB_RUNTIME;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db/runtime');

test('roles that manage users can search the directory and add staff from it', async t => {
  await db.ensureSchema(); if (db.isPostgres()) t.after(() => require('../src/db/postgres').close());
  await require('../src/services/ouAdmin').ensureRole();
  const caps = require('../src/services/capabilities').defaultsByRole();
  const roleIds = {};
  for (const [slug, list] of Object.entries(caps)) {
    let row = await db.get('SELECT id FROM roles WHERE slug=?', [slug]);
    if (!row) { await db.run('INSERT INTO roles(slug,name) VALUES(?,?)', [slug, slug]); row = await db.get('SELECT id FROM roles WHERE slug=?', [slug]); }
    roleIds[slug] = row.id;
    await db.run('DELETE FROM role_capabilities WHERE role_id=?', [row.id]);
    for (const c of list) await db.run('INSERT INTO role_capabilities(role_id,capability) VALUES(?,?)', [row.id, c]);
  }
  const org = require('../src/services/orgUnits');
  const uni = await org.create({ name: 'University', type: 'institution' });
  const dept = await org.create({ name: 'Dept', type: 'department', parent_id: uni });
  const people = [[1, 'Owner', roleIds.administrator, uni, 1], [2, 'Sys Admin', roleIds.administrator, uni, 0], [3, 'IT Admin', roleIds.it_admin, dept, 0], [4, 'Staff', roleIds.staff, dept, 0]];
  for (const [id, name, roleId, ou, owner] of people) await db.run('INSERT INTO users(id,name,email,role_id,org_unit_id,is_super_admin) VALUES(?,?,?,?,?,?)', [id, name, `u${id}@test`, roleId, ou, owner]);
  if (db.isPostgres()) await db.get("SELECT setval(pg_get_serial_sequence('users','id'), (SELECT MAX(id) FROM users))");

  // Stub the directory: enabled, one search hit.
  const dir = require('../src/services/directoryAuth');
  dir.isEnabled = async () => true;
  dir.activeProvider = async () => 'ldap';
  dir.searchDirectory = async () => ({ enabled: true, provider: 'ldap', results: [{ username: 'einstein', name: 'Albert Einstein', email: 'einstein@ldap.test', suggested_role: null, suggested_org_unit_id: null }] });

  const express = require('express');
  const app = require('../src/middleware/asyncSafe').asyncSafe(express()); app.use(express.json());
  app.use(async (req, res, next) => { req.session = { user: await db.get('SELECT * FROM users WHERE id=?', [Number(req.headers['x-user'])]) }; next(); });
  app.use('/api', require('../src/routes/api')); app.use(require('../src/middleware/errorHandler'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r)); t.after(() => new Promise(r => server.close(r)));
  const call = (url, user, method = 'GET', body) => fetch(`http://127.0.0.1:${server.address().port}/api${url}`, { method, headers: { 'x-user': String(user), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });

  const cases = [[1, 'App Owner', roleIds.staff, undefined], [2, 'System Administrator', roleIds.staff, undefined], [2, 'System Administrator (with OU)', roleIds.staff, dept], [2, 'System Administrator (admin role)', roleIds.administrator, undefined], [3, 'IT Admin', roleIds.staff, undefined]];
  let n = 0;
  for (const [user, label, roleId, ou] of cases) {
    const s = await call('/users/directory/search?q=ein', user);
    assert.equal(s.status, 200, `${label} search: ${await s.clone().text()}`);
    n += 1;
    const body = { username: `p${n}`, name: `Person ${n}`, email: `p${n}@ldap.test`, role_id: roleId };
    if (ou) body.org_unit_id = ou;
    const r = await call('/users/directory/import', user, 'POST', body);
    assert.equal(r.status, 201, `${label} import: ${await r.clone().text()}`);
  }
  // IT Admin imports land in their own OU and cannot hand out global roles.
  assert.equal((await db.get("SELECT org_unit_id FROM users WHERE email='p5@ldap.test'")).org_unit_id, dept);
  assert.equal((await call('/users/directory/import', 3, 'POST', { name: 'Q', email: 'q@ldap.test', role_id: roleIds.administrator })).status, 403);
  assert.equal((await call('/users/directory/import', 3, 'POST', { name: 'Q', email: 'q@ldap.test', role_id: roleIds.staff, org_unit_id: uni })).status, 403);

  // A person who already signed in through the directory (role-less Client) is given the role.
  await db.run("INSERT INTO users(name,email,directory_provider) VALUES('Client Person','client@ldap.test','ldap')");
  let r = await call('/users/directory/import', 2, 'POST', { name: 'Client Person', email: 'client@ldap.test', role_id: roleIds.staff, org_unit_id: dept });
  assert.equal(r.status, 201, await r.clone().text());
  const promoted = await db.get("SELECT role_id, org_unit_id FROM users WHERE email='client@ldap.test'");
  assert.equal(promoted.role_id, roleIds.staff); assert.equal(promoted.org_unit_id, dept);
  // A removed account is restored rather than blocking the email forever.
  await db.run(`UPDATE users SET deleted_at = ${db.now()}, active = 0 WHERE email='p1@ldap.test'`);
  r = await call('/users/directory/import', 2, 'POST', { name: 'Person 1', email: 'p1@ldap.test', role_id: roleIds.staff });
  assert.equal(r.status, 201, await r.clone().text());
  assert.equal((await db.get("SELECT deleted_at, active FROM users WHERE email='p1@ldap.test'")).deleted_at, null);
  // Someone who already holds a role gets a clear message, not a generic one.
  r = await call('/users/directory/import', 2, 'POST', { name: 'Person 2', email: 'p2@ldap.test', role_id: roleIds.staff });
  assert.equal(r.status, 422); assert.match((await r.json()).error, /already has an account/);
  // The App Owner account is never taken over.
  r = await call('/users/directory/import', 2, 'POST', { name: 'Owner', email: 'u1@test', role_id: roleIds.staff });
  assert.equal(r.status, 422);

  // Directory accounts never get a password set or changed here.
  const dirUser = await db.get("SELECT * FROM users WHERE email='p2@ldap.test'");
  r = await call(`/users/${dirUser.id}`, 2, 'PUT', { name: dirUser.name, email: dirUser.email, role_id: dirUser.role_id, password: 'Str0ng#Passw0rd!' });
  assert.equal(r.status, 422, await r.clone().text());
  assert.equal((await db.get('SELECT password_hash FROM users WHERE id=?', [dirUser.id])).password_hash, null);
  r = await call(`/users/${dirUser.id}`, 2, 'PUT', { name: 'Renamed', email: dirUser.email, role_id: dirUser.role_id });
  assert.equal(r.status, 200, await r.clone().text());
  await db.run("UPDATE users SET password_hash='x' WHERE id=?", [dirUser.id]); // e.g. a legacy hash
  r = await call('/me/password', dirUser.id, 'POST', { current_password: 'x', new_password: 'Str0ng#Passw0rd!' });
  assert.equal(r.status, 422, await r.clone().text());
  // A role without users.manage stays blocked.
  assert.equal((await call('/users/directory/search?q=ein', 4)).status, 403);
  assert.equal((await call('/users/directory/import', 4, 'POST', { name: 'X', role_id: roleIds.staff })).status, 403);
});
