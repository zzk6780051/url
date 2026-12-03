import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/worker.js';

// ---------------------------------------------------------------------------
// 最小 D1 模拟
// ---------------------------------------------------------------------------
class MockDB {
  constructor() {
    /** @type {Map<string, {code: string, url: string, created_at: number, hits: number}>} */
    this.links = new Map();
    /** @type {Map<number, any>} */
    this.passwords = new Map();
    /** @type {Array<{id: number, password_id: number, note: string, used_at: number}>} */
    this.logs = [];
    this.nextPasswordId = 1;
    this.nextLogId = 1;
  }

  prepare(sql) {
    const db = this;
    return {
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      run() {
        return db.run(sql, this.args);
      },
      first() {
        return db.first(sql, this.args);
      },
      all() {
        return db.all(sql, this.args);
      }
    };
  }

  async run(sql, args) {
    if (sql.startsWith('INSERT OR IGNORE INTO links')) {
      const [code, url, createdAt] = args;
      if (this.links.has(code)) return { meta: { changes: 0 } };
      this.links.set(code, { code, url, created_at: createdAt, hits: 0 });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE links SET hits = hits + 1')) {
      const [code] = args;
      const row = this.links.get(code);
      if (!row) return { meta: { changes: 0 } };
      row.hits += 1;
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM links')) {
      const [code] = args;
      return { meta: { changes: this.links.delete(code) ? 1 : 0 } };
    }
    if (sql.startsWith('INSERT INTO access_passwords')) {
      const [password, note, enabled, maxUses, windows, createdAt] = args;
      const id = this.nextPasswordId++;
      this.passwords.set(id, {
        id,
        password,
        note,
        enabled,
        max_uses: maxUses,
        windows,
        used_count: 0,
        period_start: 0,
        created_at: createdAt
      });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE access_passwords SET enabled = 0 WHERE id = ?')) {
      const [id] = args;
      const row = this.passwords.get(id);
      if (!row) return { meta: { changes: 0 } };
      row.enabled = 0;
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE access_passwords SET password = ?')) {
      const [password, note, enabled, maxUses, windows, usedCount, periodStart, id] = args;
      const row = this.passwords.get(id);
      if (!row) return { meta: { changes: 0 } };
      Object.assign(row, {
        password,
        note,
        enabled,
        max_uses: maxUses,
        windows,
        used_count: usedCount,
        period_start: periodStart
      });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE access_passwords SET used_count = ?')) {
      const [usedCount, periodStart, id] = args;
      const row = this.passwords.get(id);
      if (!row) return { meta: { changes: 0 } };
      row.used_count = usedCount;
      row.period_start = periodStart;
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM access_passwords')) {
      const [id] = args;
      return { meta: { changes: this.passwords.delete(id) ? 1 : 0 } };
    }
    if (sql.startsWith('INSERT INTO access_logs')) {
      const [passwordId, note, usedAt, success, reason] = args;
      this.logs.push({
        id: this.nextLogId++,
        password_id: passwordId,
        note,
        used_at: usedAt,
        success,
        reason
      });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM access_logs WHERE id NOT IN')) {
      const [limit] = args;
      this.logs.sort((a, b) => b.used_at - a.used_at || b.id - a.id);
      const removed = Math.max(0, this.logs.length - limit);
      this.logs = this.logs.slice(0, limit);
      return { meta: { changes: removed } };
    }
    throw new Error('Unexpected SQL (run): ' + sql);
  }

  async first(sql, args) {
    if (sql === 'SELECT 1') return { 1: 1 };
    if (sql.startsWith('SELECT url FROM links')) {
      const row = this.links.get(args[0]);
      return row ? { url: row.url } : null;
    }
    if (sql.startsWith('SELECT * FROM access_passwords WHERE password = ?')) {
      for (const row of this.passwords.values()) {
        if (row.password === args[0]) return { ...row };
      }
      return null;
    }
    if (sql.startsWith('SELECT * FROM access_passwords WHERE id = ?')) {
      const row = this.passwords.get(args[0]);
      return row ? { ...row } : null;
    }
    if (sql.startsWith('SELECT id FROM access_passwords WHERE password = ? AND id <> ?')) {
      for (const row of this.passwords.values()) {
        if (row.password === args[0] && row.id !== args[1]) return { id: row.id };
      }
      return null;
    }
    if (sql.startsWith('SELECT id FROM access_passwords WHERE password = ?')) {
      for (const row of this.passwords.values()) {
        if (row.password === args[0]) return { id: row.id };
      }
      return null;
    }
    throw new Error('Unexpected SQL (first): ' + sql);
  }

  async all(sql, args) {
    if (sql.startsWith('SELECT code, url, created_at, hits FROM links')) {
      const limit = args[0];
      const results = [...this.links.values()]
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, limit);
      return { results };
    }
    if (sql.startsWith('SELECT id, password, note')) {
      const results = [...this.passwords.values()]
        .sort((a, b) => b.created_at - a.created_at)
        .map((r) => ({ ...r }));
      return { results };
    }
    if (sql.startsWith('SELECT id, note, used_at, success, reason FROM access_logs')) {
      const limit = args[0];
      const results = [...this.logs]
        .sort((a, b) => b.used_at - a.used_at || b.id - a.id)
        .slice(0, limit)
        .map((l) => ({
          id: l.id,
          note: l.note,
          used_at: l.used_at,
          success: l.success,
          reason: l.reason
        }));
      return { results };
    }
    throw new Error('Unexpected SQL (all): ' + sql);
  }
}

const PASSWORD = 'test-password';

function makeEnv() {
  return {
    DB: new MockDB(),
    ADMIN_PASSWORD: PASSWORD
  };
}

/** 调用 worker.fetch，并收集 waitUntil 里的 promise */
async function call(env, request) {
  const promises = [];
  const ctx = { waitUntil: (p) => promises.push(p) };
  const res = await worker.fetch(request, env, ctx);
  await Promise.all(promises);
  return res;
}

const req = (path, init) => new Request('https://short.example' + path, init);

const adminHeaders = () => ({
  'Content-Type': 'application/json',
  'X-Admin-Password': PASSWORD
});

async function createLink(env, url, customCode) {
  return call(
    env,
    req('/api/shorten', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, customCode, password: PASSWORD })
    })
  );
}

async function createAccessPassword(env, data) {
  return call(
    env,
    req('/api/access-passwords', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify(data)
    })
  );
}

async function unlock(env, code, password) {
  return call(
    env,
    req('/api/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, password })
    })
  );
}

async function listAccessPasswords(env) {
  const res = await call(env, req('/api/access-passwords', { headers: adminHeaders() }));
  return res.json();
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------
test('GET / 返回页面', async () => {
  const env = makeEnv();
  const res = await call(env, req('/'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /短链生成器/);
});

test('登录：密码错误 401，密码正确 ok', async () => {
  const env = makeEnv();

  const bad = await call(
    env,
    req('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' })
    })
  );
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).error, '密码错误');

  const ok = await call(
    env,
    req('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD })
    })
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
});

test('创建短链：未授权 401，非法 URL 400，自定义短码重复 409', async () => {
  const env = makeEnv();

  const unauthorized = await call(
    env,
    req('/api/shorten', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' })
    })
  );
  assert.equal(unauthorized.status, 401);

  const invalid = await createLink(env, 'not-a-url');
  assert.equal(invalid.status, 400);

  const created = await createLink(env, 'https://example.com/a', 'abc');
  assert.equal(created.status, 201);
  assert.equal((await created.json()).shortUrl, 'https://short.example/abc');

  const dup = await createLink(env, 'https://example.com/b', 'abc');
  assert.equal(dup.status, 409);
});

test('创建短链：省略协议自动补 https://，粘贴的不可见字符会被清理', async () => {
  const env = makeEnv();

  const noScheme = await createLink(env, 'email.china-zzk.com/attachments/aa680598acf5949d56babdf7cec4131b.exe');
  assert.equal(noScheme.status, 201);
  assert.equal(
    (await noScheme.json()).url,
    'https://email.china-zzk.com/attachments/aa680598acf5949d56babdf7cec4131b.exe'
  );

  const withInvisible = await createLink(env, '\u200bhttps://example.com/a\u00a0.exe\u200d');
  assert.equal(withInvisible.status, 201);
  assert.equal((await withInvisible.json()).url, 'https://example.com/a.exe');

  const bad = await createLink(env, 'not-a-url');
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.error, '请提供有效的 http/https URL');
  assert.equal(badBody.received, '"not-a-url"');
});

test('自定义短码：长度 1 可用，超过 32 位被拒', async () => {
  const env = makeEnv();

  const one = await createLink(env, 'https://example.com/one', 'a');
  assert.equal(one.status, 201);
  assert.equal((await one.json()).code, 'a');

  const longCode = 'a'.repeat(33);
  const tooLong = await createLink(env, 'https://example.com/long', longCode);
  assert.equal(tooLong.status, 400);
});

test('创建短链：随机短码格式合法且唯一', async () => {
  const env = makeEnv();
  const codes = new Set();
  for (let i = 0; i < 20; i++) {
    const res = await createLink(env, 'https://example.com/' + i);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.match(data.code, /^[A-Za-z0-9]{6}$/);
    codes.add(data.code);
  }
  assert.equal(codes.size, 20);
});

test('列表：未登录不含 url 与 hits，携带正确密码才包含', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/a', 'aaa');
  await createLink(env, 'https://example.com/b', 'bbb');

  const anon = await call(env, req('/api/links'));
  assert.equal(anon.status, 200);
  const anonData = await anon.json();
  assert.equal(anonData.authorized, false);
  assert.equal(anonData.links.length, 2);
  for (const link of anonData.links) {
    assert.equal('hits' in link, false);
    assert.equal('url' in link, false); // 未登录不返回真实链接
    assert.ok(link.code && link.shortUrl && link.createdAt);
  }

  const authorized = await call(
    env,
    req('/api/links', { headers: { 'X-Admin-Password': PASSWORD } })
  );
  const authData = await authorized.json();
  assert.equal(authData.authorized, true);
  for (const link of authData.links) {
    assert.equal(link.hits, 0);
    assert.equal(typeof link.url, 'string');
    assert.match(link.url, /^https:\/\/example\.com\//);
  }

  const wrongPwd = await call(
    env,
    req('/api/links', { headers: { 'X-Admin-Password': 'nope' } })
  );
  assert.equal((await wrongPwd.json()).authorized, false);
});

test('访问短链：返回密码页，不泄露目标地址，也不增加点击数', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');

  const res = await call(env, req('/go'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /访问验证/);
  assert.equal(html.includes('https://example.com/target'), false);

  const list = await call(env, req('/api/links', { headers: { 'X-Admin-Password': PASSWORD } }));
  assert.equal((await list.json()).links[0].hits, 0);
});

test('解锁：错误密码失败，访问密码成功跳转并记录，管理员密码免限制', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  const created = await createAccessPassword(env, {
    password: 'guest',
    note: '访客',
    maxUses: 0,
    windows: [],
    enabled: true
  });
  assert.equal(created.status, 201);

  const bad = await unlock(env, 'go', 'nope');
  assert.equal(bad.status, 403);

  const ok = await unlock(env, 'go', 'guest');
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).url, 'https://example.com/target');

  const admin = await unlock(env, 'go', PASSWORD);
  assert.equal(admin.status, 200);
  assert.equal((await admin.json()).url, 'https://example.com/target');

  const list = await call(env, req('/api/links', { headers: { 'X-Admin-Password': PASSWORD } }));
  assert.equal((await list.json()).links[0].hits, 2);

  // 失败的尝试也要记录，成功记录在后
  const data = await listAccessPasswords(env);
  assert.equal(data.logs.length, 2);
  assert.equal(data.logs[0].note, '访客');
  assert.equal(data.logs[0].success, true);
  assert.equal(data.logs[1].success, false);
  assert.equal(data.logs[1].reason, '密码错误');
  assert.equal(data.logs[1].note, '');
});

test('解锁：不存在的短码返回 404，也记录失败', async () => {
  const env = makeEnv();
  await createAccessPassword(env, { password: 'guest', note: '', maxUses: 0, windows: [] });
  const res = await unlock(env, 'missing', 'guest');
  assert.equal(res.status, 404);
  assert.equal(env.DB.logs.length, 1);
  assert.equal(env.DB.logs[0].success, 0);
  assert.equal(env.DB.logs[0].reason, '短码不存在');
});

test('次数超限：自动停用该密码，直到管理员重新开启', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  await createAccessPassword(env, {
    password: 'one',
    note: '一次性',
    maxUses: 1,
    windows: [],
    enabled: true
  });

  assert.equal((await unlock(env, 'go', 'one')).status, 200);
  assert.equal((await unlock(env, 'go', 'one')).status, 403);

  let data = await listAccessPasswords(env);
  let item = data.passwords.find((p) => p.password === 'one');
  assert.equal(item.enabled, false);

  // 停用后仍然失败
  assert.equal((await unlock(env, 'go', 'one')).status, 403);

  // 管理员重新开启后可继续使用（本时段已用完，所以再改上限）
  const put = await call(
    env,
    req('/api/access-passwords/' + item.id, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify({ enabled: true, maxUses: 5 })
    })
  );
  assert.equal(put.status, 200);
  data = await listAccessPasswords(env);
  item = data.passwords.find((p) => p.password === 'one');
  assert.equal(item.enabled, true);
  assert.equal((await unlock(env, 'go', 'one')).status, 200);
});

test('次数限制不受使用日志裁剪影响：上限 15 次', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  await createAccessPassword(env, {
    password: 'bulk',
    note: '批量',
    maxUses: 15,
    windows: [],
    enabled: true
  });

  for (let i = 0; i < 15; i++) {
    assert.equal((await unlock(env, 'go', 'bulk')).status, 200);
  }
  // 日志只保留 10 条，但计数不能因此偏小
  assert.equal(env.DB.logs.length, 10);

  assert.equal((await unlock(env, 'go', 'bulk')).status, 403);
  assert.ok(env.DB.logs.some((l) => l.success === 0 && l.reason === '超出使用次数'));
  const data = await listAccessPasswords(env);
  const item = data.passwords.find((p) => p.password === 'bulk');
  assert.equal(item.enabled, false);
  assert.equal(item.usedCount, 15);
});

test('管理员重新开启后重置当前时段用量，可以继续使用', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  await createAccessPassword(env, {
    password: 'reset',
    note: '重置',
    maxUses: 1,
    windows: [],
    enabled: true
  });

  assert.equal((await unlock(env, 'go', 'reset')).status, 200);
  assert.equal((await unlock(env, 'go', 'reset')).status, 403);

  let data = await listAccessPasswords(env);
  let item = data.passwords.find((p) => p.password === 'reset');
  assert.equal(item.enabled, false);

  const put = await call(
    env,
    req('/api/access-passwords/' + item.id, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify({ enabled: true })
    })
  );
  assert.equal(put.status, 200);

  data = await listAccessPasswords(env);
  item = data.passwords.find((p) => p.password === 'reset');
  assert.equal(item.enabled, true);
  assert.equal(item.usedCount, 0);
  assert.equal((await unlock(env, 'go', 'reset')).status, 200);
});

test('非可用时间段：输入后自动停用该密码', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  await createAccessPassword(env, {
    password: 'old',
    note: '过期',
    maxUses: 0,
    windows: [{ type: 'date', date: '2000-01-01', start: '00:00', end: '23:59' }],
    enabled: true
  });

  assert.equal((await unlock(env, 'go', 'old')).status, 403);
  const data = await listAccessPasswords(env);
  const item = data.passwords.find((p) => p.password === 'old');
  assert.equal(item.enabled, false);
  assert.ok(data.logs.some((l) => l.success === false && l.reason === '不在可用时间段'));
});

test('时间段：全天窗口可用，非法窗口被拒绝', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');

  const ok = await createAccessPassword(env, {
    password: 'day',
    note: '全天',
    maxUses: 0,
    windows: [{ type: 'daily', start: '00:00', end: '23:59' }]
  });
  assert.equal(ok.status, 201);
  assert.equal((await unlock(env, 'go', 'day')).status, 200);

  const bad = await createAccessPassword(env, {
    password: 'bad',
    note: '',
    maxUses: 0,
    windows: [{ type: 'daily', start: '9:00', end: '18:00' }]
  });
  assert.equal(bad.status, 400);
});

test('失败记录不消耗使用次数', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  await createAccessPassword(env, {
    password: 'quota',
    note: '限次',
    maxUses: 1,
    windows: [],
    enabled: true
  });

  assert.equal((await unlock(env, 'go', 'wrong')).status, 403);
  assert.equal((await unlock(env, 'go', 'quota')).status, 200);
  const data = await listAccessPasswords(env);
  const item = data.passwords.find((p) => p.password === 'quota');
  assert.equal(item.usedCount, 1);
  assert.equal(item.enabled, true);
  assert.ok(data.logs.some((l) => l.success === false && l.reason === '密码错误'));
  assert.ok(data.logs.some((l) => l.success === true));
});

test('使用记录最多保留 10 条', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/target', 'go');
  await createAccessPassword(env, { password: 'many', note: '常用', maxUses: 0, windows: [] });

  for (let i = 0; i < 13; i++) {
    assert.equal((await unlock(env, 'go', 'many')).status, 200);
  }

  assert.equal(env.DB.logs.length, 10);
  const data = await listAccessPasswords(env);
  assert.equal(data.logs.length, 10);
});

test('访问密码管理接口需要管理员身份', async () => {
  const env = makeEnv();
  assert.equal((await call(env, req('/api/access-passwords'))).status, 401);
  assert.equal(
    (await call(env, req('/api/access-passwords', { headers: { 'X-Admin-Password': 'nope' } }))).status,
    401
  );
});

test('访问密码：新建、去重、开关、删除', async () => {
  const env = makeEnv();

  const created = await createAccessPassword(env, { password: 'vip', note: 'VIP', maxUses: 3, windows: [] });
  assert.equal(created.status, 201);

  const dup = await createAccessPassword(env, { password: 'vip', note: 'dup', maxUses: 0, windows: [] });
  assert.equal(dup.status, 409);

  let data = await listAccessPasswords(env);
  assert.equal(data.passwords.length, 1);
  const item = data.passwords[0];
  assert.equal(item.enabled, true);
  assert.equal(item.note, 'VIP');
  assert.equal(item.maxUses, 3);
  assert.deepEqual(item.windows, []);

  const off = await call(
    env,
    req('/api/access-passwords/' + item.id, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify({ enabled: false })
    })
  );
  assert.equal(off.status, 200);
  data = await listAccessPasswords(env);
  assert.equal(data.passwords[0].enabled, false);

  const del = await call(
    env,
    req('/api/access-passwords/' + item.id, { method: 'DELETE', headers: adminHeaders() })
  );
  assert.equal(del.status, 200);
  data = await listAccessPasswords(env);
  assert.equal(data.passwords.length, 0);

  const again = await call(
    env,
    req('/api/access-passwords/' + item.id, { method: 'DELETE', headers: adminHeaders() })
  );
  assert.equal(again.status, 404);
});

test('不存在的短码 404，非法路径 404', async () => {
  const env = makeEnv();
  assert.equal((await call(env, req('/missing'))).status, 404);
  assert.equal((await call(env, req('/a/b'))).status, 404);
});

test('删除短链：未授权 401，正确密码删除成功，重复删除 404', async () => {
  const env = makeEnv();
  await createLink(env, 'https://example.com/x', 'del');

  const unauthorized = await call(
    env,
    req('/api/links/del', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' })
    })
  );
  assert.equal(unauthorized.status, 401);

  const ok = await call(
    env,
    req('/api/links/del', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD })
    })
  );
  assert.equal(ok.status, 200);

  const again = await call(
    env,
    req('/api/links/del', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD })
    })
  );
  assert.equal(again.status, 404);
});

test('未配置 ADMIN_PASSWORD 时登录/创建/删除返回 500', async () => {
  const env = makeEnv();
  delete env.ADMIN_PASSWORD;

  const login = await call(
    env,
    req('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'x' })
    })
  );
  assert.equal(login.status, 500);

  const shorten = await call(
    env,
    req('/api/shorten', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' })
    })
  );
  assert.equal(shorten.status, 500);

  const del = await call(
    env,
    req('/api/links/x', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'x' })
    })
  );
  assert.equal(del.status, 500);
});

test('诊断接口 /api/health：密码已配置、D1 正常', async () => {
  const env = makeEnv();
  const res = await call(env, req('/api/health'));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.passwordConfigured, true);
  assert.equal(data.db, 'ok');
  assert.ok(data.envKeys.includes('DB'));
  assert.ok(data.envKeys.includes('ADMIN_PASSWORD'));
});

test('诊断接口 /api/health：密码未配置', async () => {
  const env = makeEnv();
  delete env.ADMIN_PASSWORD;
  const data = await (await call(env, req('/api/health'))).json();
  assert.equal(data.passwordConfigured, false);
  assert.equal(data.db, 'ok');
});

test('诊断接口 /api/health：D1 查询失败时 db 为 error', async () => {
  const env = { ADMIN_PASSWORD: PASSWORD, DB: { prepare() { throw new Error('boom'); } } };
  const data = await (await call(env, req('/api/health'))).json();
  assert.equal(data.passwordConfigured, true);
  assert.equal(data.db, 'error');
});
