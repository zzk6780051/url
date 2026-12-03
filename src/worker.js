const SHORT_CODE_LENGTH = 6;
const MAX_RANDOM_ATTEMPTS = 5;
const LIST_LIMIT = 100;
const ACCESS_LOG_LIMIT = 10;
// 时间段统一按 UTC+8 计算
const TZ_OFFSET_MINUTES = 480;

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let code = '';
  for (let i = 0; i < SHORT_CODE_LENGTH; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function isValidUrl(str) {
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// 清理粘贴进来的链接：去掉零宽字符/不换行空格等不可见字符，
// 允许省略协议（example.com/x 自动补 https://）。
function normalizeUrl(value) {
  let s = value == null ? '' : String(value);
  s = s.replace(/[\u200B-\u200D\u2060\uFEFF\u00A0]/g, '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) {
    const looksLikeHost =
      /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#]|$)/.test(s) ||
      /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/.test(s);
    if (looksLikeHost) return 'https://' + s;
  }
  return s;
}

function json(data, status = 200) {
  return Response.json(data, { status });
}

function buildShortUrl(request, code) {
  return `${new URL(request.url).origin}/${code}`;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getAdminPassword(env) {
  return env.ADMIN_PASSWORD || env.DELETE_PASSWORD || '';
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/* ------------------------------------------------------------------ */
/* 时间段计算                                                          */
/* ------------------------------------------------------------------ */

function localParts(ms) {
  const d = new Date(ms + TZ_OFFSET_MINUTES * 60000);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth(),
    d: d.getUTCDate()
  };
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function dateKeyOf(y, mo, d) {
  return `${y}-${pad2(mo + 1)}-${pad2(d)}`;
}

function hmToMinutes(hm) {
  const parts = String(hm).split(':');
  return Number(parts[0]) * 60 + Number(parts[1]);
}

function rangeForDay(y, mo, d, start, end) {
  const base = Date.UTC(y, mo, d) - TZ_OFFSET_MINUTES * 60000;
  const s = hmToMinutes(start);
  const e = hmToMinutes(end);
  return {
    start: base + s * 60000,
    end: base + (e <= s ? e + 1440 : e) * 60000
  };
}

function matchWindow(w, now) {
  const p = localParts(now);
  const yesterdayDate = new Date(Date.UTC(p.y, p.mo, p.d) - 86400000);
  const days = [
    { y: p.y, mo: p.mo, d: p.d },
    { y: yesterdayDate.getUTCFullYear(), mo: yesterdayDate.getUTCMonth(), d: yesterdayDate.getUTCDate() }
  ];

  for (const day of days) {
    if (w.type === 'date' && dateKeyOf(day.y, day.mo, day.d) !== w.date) continue;
    if (w.type === 'weekly') {
      const dow = new Date(Date.UTC(day.y, day.mo, day.d)).getUTCDay();
      if (!w.days || w.days.indexOf(dow) < 0) continue;
    }
    const r = rangeForDay(day.y, day.mo, day.d, w.start, w.end);
    if (now >= r.start && now < r.end) return r;
  }
  return null;
}

/** 返回当前所处的时间段；不在任何时间段返回 null；未配置时间段时按自然日计算 */
function resolvePeriod(windows, now) {
  if (!windows || !windows.length) {
    const p = localParts(now);
    const base = Date.UTC(p.y, p.mo, p.d) - TZ_OFFSET_MINUTES * 60000;
    return { start: base, end: base + 86400000 };
  }
  for (const w of windows) {
    const r = matchWindow(w, now);
    if (r) return r;
  }
  return null;
}

const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function normalizeWindows(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const w of raw) {
    if (!w || typeof w !== 'object') return null;
    const type = w.type;
    const start = String(w.start || '');
    const end = String(w.end || '');
    if (!HM_RE.test(start) || !HM_RE.test(end)) return null;
    const item = { type, start, end };
    if (type === 'weekly') {
      const days = Array.isArray(w.days) ? [...new Set(w.days.map(Number))].sort((a, b) => a - b) : [];
      if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return null;
      item.days = days;
    } else if (type === 'date') {
      const date = String(w.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
      item.date = date;
    } else if (type !== 'daily') {
      return null;
    }
    out.push(item);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 数据库辅助                                                          */
/* ------------------------------------------------------------------ */

function adminGuard(request, env) {
  const adminPassword = getAdminPassword(env);
  if (!adminPassword) return json({ error: '服务端未配置管理密码' }, 500);
  const provided = request.headers.get('X-Admin-Password') || '';
  if (!safeEqual(provided, adminPassword)) return json({ error: '未登录或登录已失效' }, 401);
  return null;
}

async function tryInsert(env, code, url) {
  const result = await env.DB.prepare(
    'INSERT OR IGNORE INTO links (code, url, created_at, hits) VALUES (?, ?, ?, 0)'
  ).bind(code, url, Date.now()).run();
  return result.meta.changes > 0;
}

function bumpHits(env, ctx, code) {
  ctx.waitUntil(
    env.DB.prepare('UPDATE links SET hits = hits + 1 WHERE code = ?')
      .bind(code)
      .run()
      .catch((err) => console.error('hits update failed', code, err))
  );
}

async function disableAccessPassword(env, id) {
  try {
    await env.DB.prepare('UPDATE access_passwords SET enabled = 0 WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error('disable access password failed', id, err);
  }
}

async function pruneAccessLogs(env) {
  try {
    await env.DB.prepare(
      'DELETE FROM access_logs WHERE id NOT IN (SELECT id FROM access_logs ORDER BY used_at DESC, id DESC LIMIT ?)'
    ).bind(ACCESS_LOG_LIMIT).run();
  } catch (err) {
    console.error('prune access logs failed', err);
  }
}

// 成功和失败都记一条记录；密码错误时 passwordId 传 0、note 传空，
// 不记录访客输入的明文，避免把别的密码泄漏进日志。
async function recordAccessLog(env, passwordId, note, success, reason) {
  try {
    await env.DB.prepare(
      'INSERT INTO access_logs (password_id, note, used_at, success, reason) VALUES (?, ?, ?, ?, ?)'
    ).bind(passwordId, note || '', Date.now(), success ? 1 : 0, reason || '').run();
    await pruneAccessLogs(env);
  } catch (err) {
    console.error('record access log failed', err);
  }
}

function serializeAccessPassword(row) {
  return {
    id: row.id,
    password: row.password,
    note: row.note || '',
    enabled: !!row.enabled,
    maxUses: row.max_uses || 0,
    windows: normalizeWindows(parseJson(row.windows, [])) || [],
    usedCount: row.used_count || 0,
    periodStart: row.period_start || 0,
    createdAt: row.created_at
  };
}

/* ------------------------------------------------------------------ */
/* 短链管理                                                            */
/* ------------------------------------------------------------------ */

async function handleLogin(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '请求体必须是 JSON' }, 400);
  }
  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return json({ error: '服务端未配置管理密码' }, 500);
  }
  if (!safeEqual(body.password, adminPassword)) {
    return json({ error: '密码错误' }, 401);
  }
  return json({ ok: true });
}

async function handleShorten(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '请求体必须是 JSON' }, 400);
  }

  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return json({ error: '服务端未配置管理密码' }, 500);
  }
  if (!safeEqual(body.password, adminPassword)) {
    return json({ error: '未登录或登录已失效' }, 401);
  }

  const { url: rawUrl, customCode } = body || {};
  const url = normalizeUrl(rawUrl);
  if (!url || !isValidUrl(url)) {
    return json(
      {
        error: '请提供有效的 http/https URL',
        received: typeof rawUrl === 'string' ? JSON.stringify(rawUrl).slice(0, 200) : ''
      },
      400
    );
  }

  if (customCode) {
    const code = String(customCode).trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) {
      return json({ error: '自定义短码只能包含字母、数字、-、_，长度 1–32' }, 400);
    }
    const ok = await tryInsert(env, code, url);
    if (!ok) {
      return json({ error: '自定义短码已被占用' }, 409);
    }
    return json({ shortUrl: buildShortUrl(request, code), code, url }, 201);
  }

  for (let i = 0; i < MAX_RANDOM_ATTEMPTS; i++) {
    const code = generateCode();
    const ok = await tryInsert(env, code, url);
    if (ok) {
      return json({ shortUrl: buildShortUrl(request, code), code, url }, 201);
    }
  }
  return json({ error: '短码生成失败，请重试' }, 500);
}

async function handleListLinks(request, env) {
  const adminPassword = getAdminPassword(env);
  const provided = request.headers.get('X-Admin-Password') || '';
  const authorized = !!adminPassword && safeEqual(provided, adminPassword);

  const { results } = await env.DB.prepare(
    'SELECT code, url, created_at, hits FROM links ORDER BY created_at DESC LIMIT ?'
  ).bind(LIST_LIMIT).all();

  const origin = new URL(request.url).origin;
  return json({
    authorized,
    links: results.map((r) => {
      const item = {
        code: r.code,
        shortUrl: `${origin}/${r.code}`,
        createdAt: r.created_at
      };
      // 未登录不返回目标地址与点击数，避免通过接口直接拿到真实链接
      if (authorized) {
        item.url = r.url;
        item.hits = r.hits;
      }
      return item;
    })
  });
}

async function handleDelete(request, env, code) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '请求体必须是 JSON' }, 400);
  }

  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return json({ error: '服务端未配置管理密码' }, 500);
  }
  if (!safeEqual(body.password, adminPassword)) {
    return json({ error: '未登录或登录已失效' }, 401);
  }

  const result = await env.DB.prepare(
    'DELETE FROM links WHERE code = ?'
  ).bind(code).run();

  if (result.meta.changes === 0) {
    return json({ error: '短链不存在' }, 404);
  }

  return json({ ok: true, code });
}

/* ------------------------------------------------------------------ */
/* 访问密码管理                                                        */
/* ------------------------------------------------------------------ */

async function handleListAccessPasswords(request, env) {
  const denied = adminGuard(request, env);
  if (denied) return denied;

  const { results } = await env.DB.prepare(
    'SELECT id, password, note, enabled, max_uses, windows, created_at FROM access_passwords ORDER BY created_at DESC'
  ).all();

  const logs = await env.DB.prepare(
    'SELECT id, note, used_at, success, reason FROM access_logs ORDER BY used_at DESC, id DESC LIMIT ?'
  ).bind(ACCESS_LOG_LIMIT).all();

  return json({
    passwords: results.map(serializeAccessPassword),
    logs: logs.results.map((l) => ({
      note: l.note,
      usedAt: l.used_at,
      success: !!l.success,
      reason: l.reason || ''
    }))
  });
}

async function handleCreateAccessPassword(request, env) {
  const denied = adminGuard(request, env);
  if (denied) return denied;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '请求体必须是 JSON' }, 400);
  }

  const password = String(body.password || '').trim();
  if (!password || password.length > 64) {
    return json({ error: '访问密码长度需为 1–64 个字符' }, 400);
  }
  const note = String(body.note || '').trim().slice(0, 64);
  const maxUses = Math.max(0, Math.floor(Number(body.maxUses) || 0));
  const windows = normalizeWindows(body.windows || []);
  if (!windows) {
    return json({ error: '时间段格式不正确' }, 400);
  }
  const enabled = body.enabled === false ? 0 : 1;

  const exists = await env.DB.prepare(
    'SELECT id FROM access_passwords WHERE password = ?'
  ).bind(password).first();
  if (exists) {
    return json({ error: '该访问密码已存在' }, 409);
  }

  await env.DB.prepare(
    'INSERT INTO access_passwords (password, note, enabled, max_uses, windows, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(password, note, enabled, maxUses, JSON.stringify(windows), Date.now()).run();

  return json({ ok: true }, 201);
}

async function handleUpdateAccessPassword(request, env, id) {
  const denied = adminGuard(request, env);
  if (denied) return denied;

  const row = await env.DB.prepare(
    'SELECT * FROM access_passwords WHERE id = ?'
  ).bind(id).first();
  if (!row) {
    return json({ error: '访问密码不存在' }, 404);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '请求体必须是 JSON' }, 400);
  }

  let password = row.password;
  if (body.password !== undefined) {
    password = String(body.password).trim();
    if (!password || password.length > 64) {
      return json({ error: '访问密码长度需为 1–64 个字符' }, 400);
    }
    const dup = await env.DB.prepare(
      'SELECT id FROM access_passwords WHERE password = ? AND id <> ?'
    ).bind(password, id).first();
    if (dup) {
      return json({ error: '该访问密码已存在' }, 409);
    }
  }

  const note = body.note !== undefined ? String(body.note).trim().slice(0, 64) : row.note;
  const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : row.enabled;
  const maxUses = body.maxUses !== undefined
    ? Math.max(0, Math.floor(Number(body.maxUses) || 0))
    : row.max_uses;

  let windowsJson = row.windows;
  if (body.windows !== undefined) {
    const windows = normalizeWindows(body.windows);
    if (!windows) {
      return json({ error: '时间段格式不正确' }, 400);
    }
    windowsJson = JSON.stringify(windows);
  }

  // 管理员手动重新开启时重置当前时间段的用量，让该密码可以继续使用
  const reEnabled = !row.enabled && enabled === 1;
  const usedCount = reEnabled ? 0 : (row.used_count || 0);
  const periodStart = reEnabled ? 0 : (row.period_start || 0);

  await env.DB.prepare(
    'UPDATE access_passwords SET password = ?, note = ?, enabled = ?, max_uses = ?, windows = ?, used_count = ?, period_start = ? WHERE id = ?'
  ).bind(password, note, enabled, maxUses, windowsJson, usedCount, periodStart, id).run();

  return json({ ok: true });
}

async function handleDeleteAccessPassword(request, env, id) {
  const denied = adminGuard(request, env);
  if (denied) return denied;

  const result = await env.DB.prepare(
    'DELETE FROM access_passwords WHERE id = ?'
  ).bind(id).run();

  if (result.meta.changes === 0) {
    return json({ error: '访问密码不存在' }, 404);
  }
  return json({ ok: true, id });
}

/* ------------------------------------------------------------------ */
/* 解锁（短链跳转前的密码校验）                                        */
/* ------------------------------------------------------------------ */

async function handleUnlock(request, env, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'denied' }, 403);
  }

  const code = typeof body.code === 'string' ? body.code : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!code || !password) {
    return json({ error: 'denied' }, 403);
  }

  const link = await env.DB.prepare(
    'SELECT url FROM links WHERE code = ?'
  ).bind(code).first();
  if (!link) {
    await recordAccessLog(env, 0, '', 0, '短码不存在');
    return json({ error: 'not found' }, 404);
  }

  // 管理员密码：无时间与次数限制，也不写入使用记录
  const adminPassword = getAdminPassword(env);
  if (adminPassword && safeEqual(password, adminPassword)) {
    bumpHits(env, ctx, code);
    return json({ url: link.url });
  }

  const row = await env.DB.prepare(
    'SELECT * FROM access_passwords WHERE password = ?'
  ).bind(password).first();
  if (!row) {
    // 不记录输入明文，避免泄露访客可能误输的其他密码
    await recordAccessLog(env, 0, '', 0, '密码错误');
    return json({ error: 'denied' }, 403);
  }
  if (!row.enabled) {
    await recordAccessLog(env, row.id, row.note || '', 0, '密码已停用');
    return json({ error: 'denied' }, 403);
  }

  const windows = normalizeWindows(parseJson(row.windows, [])) || [];
  const now = Date.now();
  const period = resolvePeriod(windows, now);

  // 非可用时间段：直接停用该密码
  if (!period) {
    await disableAccessPassword(env, row.id);
    await recordAccessLog(env, row.id, row.note || '', 0, '不在可用时间段');
    return json({ error: 'denied' }, 403);
  }

  // 用量计数与使用日志分开：日志只保留最近 10 条供展示，计数不能依赖日志行数
  const maxUses = Number(row.max_uses) || 0;
  let usedCount = 0;
  if (row.period_start === period.start) {
    usedCount = Number(row.used_count) || 0;
  }
  if (maxUses > 0 && usedCount >= maxUses) {
    await disableAccessPassword(env, row.id);
    await recordAccessLog(env, row.id, row.note || '', 0, '超出使用次数');
    return json({ error: 'denied' }, 403);
  }

  await env.DB.prepare(
    'UPDATE access_passwords SET used_count = ?, period_start = ? WHERE id = ?'
  ).bind(usedCount + 1, period.start, row.id).run();

  await recordAccessLog(env, row.id, row.note || '', 1, '');

  bumpHits(env, ctx, code);
  return json({ url: link.url });
}

/* ------------------------------------------------------------------ */
/* 诊断接口                                                            */
/* ------------------------------------------------------------------ */

async function handleHealth(request, env) {
  let db = 'ok';
  try {
    await env.DB.prepare('SELECT 1').first();
  } catch (err) {
    db = 'error';
    console.error('health: D1 query failed', err);
  }
  return json({
    ok: true,
    passwordConfigured: !!getAdminPassword(env),
    db,
    envKeys: Object.keys(env).sort()
  });
}

/* ------------------------------------------------------------------ */
/* 页面                                                                */
/* ------------------------------------------------------------------ */

function renderUnlockPage(code) {
  const codeLiteral = JSON.stringify(code).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>访问验证</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; background: #f7f7f7; margin: 0; min-height: 100vh;
      display: flex; align-items: center; justify-content: center; padding: 20px; }
    .box { background: #fff; border-radius: 14px; padding: 26px 22px; width: min(340px, 100%);
      box-shadow: 0 10px 40px rgba(0,0,0,0.12); }
    h1 { font-size: 1.1rem; margin: 0 0 4px; }
    p { font-size: 0.85rem; color: #888; margin: 0; }
    input { width: 100%; padding: 12px; font-size: 1rem; margin-top: 18px; border: 1px solid #ddd; border-radius: 8px; }
    button { width: 100%; padding: 12px; font-size: 1rem; margin-top: 12px; background: #111; color: #fff;
      border: none; border-radius: 8px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="box">
    <h1>访问验证</h1>
    <p>请输入访问密码以继续</p>
    <input id="pw" type="password" autocomplete="off" autofocus />
    <button id="go">继续</button>
  </div>
  <script>
    (function () {
      var CODE = ${codeLiteral};
      var input = document.getElementById('pw');
      var btn = document.getElementById('go');
      var busy = false;

      function fail() {
        try { document.body.innerHTML = ''; } catch (e) {}
        try { window.open('', '_self'); window.close(); } catch (e) {}
        try { location.replace('about:blank'); } catch (e) {}
      }

      function submit() {
        if (busy) return;
        var pwd = input.value;
        if (!pwd) return;
        busy = true;
        fetch('/api/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: CODE, password: pwd })
        }).then(function (res) {
          if (!res.ok) throw new Error('denied');
          return res.json();
        }).then(function (data) {
          if (!data || typeof data.url !== 'string') throw new Error('denied');
          location.replace(data.url);
        }).catch(function () {
          fail();
        });
      }

      btn.addEventListener('click', submit);
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') submit();
      });
    })();
  </script>
</body>
</html>`;
}

const HTML = `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>短链生成器</title>
  <style>
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { font-family: system-ui, sans-serif; max-width: 520px; margin: 80px auto; padding: 0 20px 60px; }
    h1 { font-size: 1.6rem; }
    .list-heading { font-size: 1.1rem; margin: 32px 0 8px; color: #333; }
    .field { width: 100%; padding: 12px; font-size: 1rem; margin-top: 10px; border: 1px solid #ddd; border-radius: 8px; }
    .btn-primary { width: 100%; padding: 12px; font-size: 1rem; margin-top: 10px; background: #111; color: #fff;
      border: none; border-radius: 8px; cursor: pointer; }
    #result { margin-top: 20px; padding: 14px; background: #f4f4f4; border-radius: 8px; display: none; }
    #result a { word-break: break-all; }
    #error { color: #c00; margin-top: 12px; }
    .hint { font-size: 0.85rem; color: #666; margin-top: 6px; }

    .menu-btn { position: fixed; top: 16px; left: 16px; width: 40px; height: 40px; padding: 0;
      border: none; border-radius: 8px; background: #fff; display: flex; align-items: center;
      justify-content: center; cursor: pointer; z-index: 100; box-shadow: 0 1px 4px rgba(0,0,0,0.12); margin: 0; }
    .menu-btn svg { width: 20px; height: 20px; fill: #333; }

    .auth-btn { position: fixed; top: 16px; right: 16px; padding: 8px 16px; font-size: 0.9rem;
      border-radius: 8px; background: #111; color: #fff; border: none; cursor: pointer; z-index: 100;
      box-shadow: 0 1px 4px rgba(0,0,0,0.12); width: auto; margin: 0; }
    .auth-btn.logged-in { background: #fff; color: #333; }

    .menu-panel { position: fixed; top: 64px; left: 16px; width: min(460px, calc(100vw - 32px));
      max-height: 70vh; overflow-y: auto; background: #fff; border-radius: 12px;
      box-shadow: 0 8px 30px rgba(0,0,0,0.18); display: none; z-index: 99; }
    .menu-panel.open { display: block; }
    .menu-header { padding: 14px 16px; font-weight: 600; font-size: 0.95rem; border-bottom: 1px solid #eee; }

    .link-item { display: flex; align-items: flex-start; gap: 8px; padding: 12px 4px; border-bottom: 1px solid #f0f0f0; }
    .link-main { flex: 1; min-width: 0; }
    .link-short { color: #111; font-weight: 600; font-size: 0.95rem; text-decoration: none; }
    .link-url { font-size: 0.82rem; color: #666; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .link-meta { font-size: 0.75rem; color: #999; margin-top: 4px; }

    .icon-btn { width: 30px; height: 30px; padding: 6px; background: none; color: #999; border: none;
      border-radius: 6px; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
    .icon-btn:hover { background: #fee; color: #c00; }
    .icon-btn svg { width: 16px; height: 16px; }
    .loading, .empty { padding: 24px 4px; text-align: center; color: #888; font-size: 0.9rem; }

    .access-toolbar { padding: 10px 16px; border-bottom: 1px solid #f0f0f0; }
    .btn-small { padding: 8px 12px; font-size: 0.85rem; border-radius: 8px; background: #111; color: #fff;
      border: none; cursor: pointer; }
    .ap-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .ap-note { font-weight: 600; font-size: 0.95rem; }
    .ap-pwd { font-family: ui-monospace, monospace; font-size: 0.8rem; background: #f4f4f4;
      padding: 2px 6px; border-radius: 4px; color: #444; }
    .ap-row-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    #accessList .link-item { padding-left: 16px; padding-right: 16px; }

    .switch { position: relative; display: inline-block; width: 38px; height: 22px; flex-shrink: 0; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .switch .slider { position: absolute; inset: 0; background: #ccc; border-radius: 22px; transition: .2s; cursor: pointer; }
    .switch .slider::before { content: ""; position: absolute; width: 18px; height: 18px; left: 2px; top: 2px;
      background: #fff; border-radius: 50%; transition: .2s; }
    .switch input:checked + .slider { background: #111; }
    .switch input:checked + .slider::before { transform: translateX(16px); }

    .log-title { padding: 12px 16px 6px; font-size: 0.8rem; color: #888; border-top: 1px solid #f0f0f0; }
    .log-item { padding: 6px 16px; font-size: 0.8rem; color: #555; display: flex; justify-content: space-between; gap: 10px; }
    .log-item .log-note { font-weight: 600; color: #333; }
    .log-ok { color: #0a7d32; font-weight: 600; }
    .log-fail { color: #c00; font-weight: 600; }

    .modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.4); display: none;
      align-items: center; justify-content: center; z-index: 200; padding: 20px; }
    .modal-overlay.open { display: flex; }
    .modal { background: #fff; border-radius: 12px; padding: 20px; width: min(420px, 100%);
      max-height: 90vh; overflow-y: auto; box-shadow: 0 20px 60px rgba(0,0,0,0.3); }
    .modal-title { font-size: 1.05rem; font-weight: 600; }
    .modal-desc { font-size: 0.88rem; color: #555; margin-top: 8px; line-height: 1.5; }
    .modal label { display: block; font-size: 0.82rem; color: #555; margin-top: 12px; }
    .modal input[type="text"], .modal input[type="password"], .modal input[type="number"],
    .modal input[type="date"], .modal input[type="time"], .modal select {
      width: 100%; padding: 10px; font-size: 0.95rem; margin-top: 6px;
      border: 1px solid #ddd; border-radius: 8px; background: #fff; }
    .modal-check { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 0.9rem; color: #333; }
    .modal-check input { width: auto; margin: 0; }
    .win-row { border: 1px solid #eee; border-radius: 8px; padding: 10px; margin-top: 10px; }
    .win-row .win-line { display: flex; align-items: center; gap: 6px; }
    .win-row select { width: auto; margin: 0; padding: 6px; }
    .win-row input[type="time"] { width: auto; margin: 0; padding: 6px; }
    .win-days { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .win-days label { display: flex; align-items: center; gap: 3px; font-size: 0.8rem; margin: 0; color: #444; }
    .win-days input { width: auto; margin: 0; }
    .win-remove { width: 28px; height: 28px; padding: 0; background: #fee; color: #c00; border: none;
      border-radius: 6px; cursor: pointer; margin-left: auto; flex-shrink: 0; }
    .modal-error { color: #c00; font-size: 0.85rem; margin-top: 8px; min-height: 1.2em; }
    .modal-actions { display: flex; gap: 10px; margin-top: 16px; }
    .modal-actions button { flex: 1; padding: 10px; border-radius: 8px; font-size: 0.95rem; border: none; cursor: pointer; }
    .modal-cancel { background: #eee; color: #333; }
    .modal-confirm { background: #c00; color: #fff; }
    .modal-primary { background: #111; color: #fff; }
    .modal-actions button:disabled { opacity: 0.6; cursor: not-allowed; }
  </style>
</head>
<body>
  <button id="menuBtn" class="menu-btn" aria-label="访问密码管理" hidden>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="5" cy="12" r="2"></circle>
      <circle cx="12" cy="12" r="2"></circle>
      <circle cx="19" cy="12" r="2"></circle>
    </svg>
  </button>

  <button id="authBtn" class="auth-btn">登录</button>

  <div id="menuPanel" class="menu-panel">
    <div class="menu-header">访问密码管理</div>
    <div class="access-toolbar">
      <button id="newAccessBtn" class="btn-small">+ 新建访问密码</button>
    </div>
    <div id="accessList"></div>
    <div class="log-title">最近使用记录（最多 10 条）</div>
    <div id="accessLogs"></div>
  </div>

  <div id="createSection" hidden>
    <h1>短链生成器</h1>
    <input id="url" class="field" type="text" placeholder="粘贴长链接，可省略 https://" />
    <input id="custom" class="field" type="text" placeholder="自定义短码（可选，留空自动生成）" />
    <button class="btn-primary" onclick="shorten()">生成短链</button>
    <div id="error"></div>
    <div id="result"></div>
  </div>

  <h2 class="list-heading">全部短链</h2>
  <div id="linkList"></div>

  <div id="loginModal" class="modal-overlay">
    <div class="modal">
      <div class="modal-title">管理员登录</div>
      <div class="modal-desc">登录后可以创建、删除短链，管理访问密码并查看点击次数。</div>
      <input id="loginPassword" type="password" placeholder="输入密码" autocomplete="off" />
      <div id="loginError" class="modal-error"></div>
      <div class="modal-actions">
        <button class="modal-cancel" id="loginCancelBtn">取消</button>
        <button class="modal-primary" id="loginConfirmBtn">登录</button>
      </div>
    </div>
  </div>

  <div id="deleteModal" class="modal-overlay">
    <div class="modal">
      <div class="modal-title">删除短链</div>
      <div class="modal-desc">确定要删除 <strong id="deleteCodeLabel"></strong> 吗？删除后该短链将立即失效，此操作不可撤销。</div>
      <div id="deleteError" class="modal-error"></div>
      <div class="modal-actions">
        <button class="modal-cancel" id="deleteCancelBtn">取消</button>
        <button class="modal-confirm" id="deleteConfirmBtn">删除</button>
      </div>
    </div>
  </div>

  <div id="accessModal" class="modal-overlay">
    <div class="modal">
      <div class="modal-title" id="accessModalTitle">新建访问密码</div>
      <label>备注名<input id="apNote" type="text" maxlength="64" placeholder="例如：客户 A" /></label>
      <label>访问密码<input id="apPassword" type="text" maxlength="64" placeholder="访客需要输入的密码" /></label>
      <label>每个时间段可用次数（0 表示不限）<input id="apMaxUses" type="number" min="0" step="1" value="0" /></label>
      <div class="modal-check"><input id="apEnabled" type="checkbox" checked /><span>启用</span></div>
      <label>可用时间段（不添加则全天可用）</label>
      <div id="apWindows"></div>
      <button id="addWindowBtn" class="btn-small" style="margin-top:10px">+ 添加时间段</button>
      <div id="apError" class="modal-error"></div>
      <div class="modal-actions">
        <button class="modal-cancel" id="apCancelBtn">取消</button>
        <button class="modal-primary" id="apSaveBtn">保存</button>
      </div>
    </div>
  </div>

  <script>
    var PASSWORD_KEY = 'shortlink_admin_password';
    var TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';
    var PENCIL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    function getSavedPassword() {
      try { return sessionStorage.getItem(PASSWORD_KEY) || ''; } catch (e) { return ''; }
    }
    function savePassword(p) {
      try { if (p) sessionStorage.setItem(PASSWORD_KEY, p); } catch (e) {}
    }
    function clearPassword() {
      try { sessionStorage.removeItem(PASSWORD_KEY); } catch (e) {}
    }

    var adminPassword = getSavedPassword();

    var menuBtn = document.getElementById('menuBtn');
    var menuPanel = document.getElementById('menuPanel');
    var linkList = document.getElementById('linkList');
    var createSection = document.getElementById('createSection');
    var panelOpen = false;

    var apState = { passwords: [], logs: [], editingId: null, windows: [] };

    var authBtn = document.getElementById('authBtn');
    var loginModal = document.getElementById('loginModal');
    var loginPassword = document.getElementById('loginPassword');
    var loginError = document.getElementById('loginError');
    var loginConfirmBtn = document.getElementById('loginConfirmBtn');
    var loginCancelBtn = document.getElementById('loginCancelBtn');

    var deleteModal = document.getElementById('deleteModal');
    var deleteCodeLabel = document.getElementById('deleteCodeLabel');
    var deleteError = document.getElementById('deleteError');
    var deleteConfirmBtn = document.getElementById('deleteConfirmBtn');
    var deleteCancelBtn = document.getElementById('deleteCancelBtn');
    var pendingDeleteCode = null;

    function handleJson(res) {
      var ct = res.headers.get('content-type') || '';
      if (ct.indexOf('application/json') < 0) {
        return res.text().then(function (t) {
          throw new Error('服务端返回了非 JSON 响应（HTTP ' + res.status + '）' + (t ? '：' + t.slice(0, 120) : ''));
        });
      }
      return res.json().then(function (data) {
        if (res.status === 401) {
          adminPassword = '';
          clearPassword();
          updateAuthUI();
          throw new Error('登录已失效');
        }
        if (!res.ok) throw new Error((data && data.error) || '请求失败');
        return data;
      });
    }

    function updateAuthUI() {
      if (adminPassword) {
        authBtn.textContent = '退出';
        authBtn.classList.add('logged-in');
        menuBtn.hidden = false;
        createSection.hidden = false;
      } else {
        authBtn.textContent = '登录';
        authBtn.classList.remove('logged-in');
        menuBtn.hidden = true;
        createSection.hidden = true;
        closePanel();
      }
      loadLinks();
    }

    authBtn.addEventListener('click', function () {
      if (adminPassword) {
        adminPassword = '';
        clearPassword();
        updateAuthUI();
      } else {
        openLoginModal();
      }
    });

    function openLoginModal() {
      loginPassword.value = '';
      loginError.textContent = '';
      loginConfirmBtn.disabled = false;
      loginModal.classList.add('open');
      loginPassword.focus();
    }
    function closeLoginModal() {
      loginModal.classList.remove('open');
    }
    loginCancelBtn.addEventListener('click', closeLoginModal);
    loginModal.addEventListener('click', function (e) {
      if (e.target === loginModal) closeLoginModal();
    });
    loginPassword.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') doLogin();
    });
    loginConfirmBtn.addEventListener('click', doLogin);

    function doLogin() {
      var pwd = loginPassword.value;
      if (!pwd) { loginError.textContent = '请输入密码'; return; }
      loginConfirmBtn.disabled = true;
      loginError.textContent = '';
      fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pwd })
      })
        .then(function (res) {
          return res.json().then(function (data) {
            if (!res.ok) throw new Error(data.error || '登录失败');
            return data;
          });
        })
        .then(function () {
          adminPassword = pwd;
          savePassword(pwd);
          closeLoginModal();
          updateAuthUI();
        })
        .catch(function (err) {
          loginError.textContent = err.message;
          loginConfirmBtn.disabled = false;
        });
    }

    function logout() {
      adminPassword = '';
      clearPassword();
      updateAuthUI();
    }

    menuBtn.addEventListener('click', function () {
      if (panelOpen) closePanel(); else openPanel();
    });

    document.addEventListener('click', function (e) {
      if (panelOpen && !menuPanel.contains(e.target) && !menuBtn.contains(e.target)) {
        closePanel();
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (loginModal.classList.contains('open')) closeLoginModal();
        else if (deleteModal.classList.contains('open')) closeDeleteModal();
        else if (document.getElementById('accessModal').classList.contains('open')) closeAccessModal();
        else closePanel();
      }
    });

    function openPanel() {
      panelOpen = true;
      menuPanel.classList.add('open');
      loadAccess();
    }

    function closePanel() {
      panelOpen = false;
      menuPanel.classList.remove('open');
    }

    /* ---------------- 短链列表（首页，始终显示） ---------------- */

    function loadLinks() {
      linkList.innerHTML = '<div class="loading">加载中…</div>';
      var headers = {};
      if (adminPassword) headers['X-Admin-Password'] = adminPassword;

      fetch('/api/links', { headers: headers })
        .then(function (res) {
          return res.json().then(function (data) {
            if (!res.ok) throw new Error(data.error || '加载失败');
            return data;
          });
        })
        .then(function (data) {
          if (adminPassword && !data.authorized) {
            adminPassword = '';
            clearPassword();
            updateAuthUI();
            return;
          }
          renderLinks(data.links);
        })
        .catch(function (err) {
          linkList.innerHTML = '<div class="empty">' + escapeHtml(err.message) + '</div>';
        });
    }

    function renderLinks(links) {
      if (!links.length) {
        linkList.innerHTML = '<div class="empty">还没有短链</div>';
        return;
      }
      linkList.innerHTML = links.map(function (l) {
        var meta = (typeof l.hits === 'number')
          ? (l.hits + ' 次点击 · ' + new Date(l.createdAt).toLocaleString('zh-CN'))
          : ('创建于 ' + new Date(l.createdAt).toLocaleString('zh-CN'));

        // 未登录时后端不返回 url，这里就不渲染真实链接
        var urlLine = l.url
          ? '<div class="link-url" title="' + escapeHtml(l.url) + '">' + escapeHtml(l.url) + '</div>'
          : '';

        var deleteBtn = '';
        if (adminPassword) {
          deleteBtn = '<button class="icon-btn" data-code="' + escapeHtml(l.code) + '" aria-label="删除">' + TRASH_SVG + '</button>';
        }
        return '<div class="link-item">' +
          '<div class="link-main">' +
            '<a class="link-short" href="' + escapeHtml(l.shortUrl) + '" target="_blank" rel="noopener">' + escapeHtml(l.code) + '</a>' +
            urlLine +
            '<div class="link-meta">' + meta + '</div>' +
          '</div>' +
          deleteBtn +
        '</div>';
      }).join('');

      linkList.querySelectorAll('.icon-btn[data-code]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          openDeleteModal(btn.getAttribute('data-code'));
        });
      });
    }

    function openDeleteModal(code) {
      pendingDeleteCode = code;
      deleteCodeLabel.textContent = code;
      deleteError.textContent = '';
      deleteConfirmBtn.disabled = false;
      deleteModal.classList.add('open');
    }
    function closeDeleteModal() {
      pendingDeleteCode = null;
      deleteModal.classList.remove('open');
    }
    deleteCancelBtn.addEventListener('click', closeDeleteModal);
    deleteModal.addEventListener('click', function (e) {
      if (e.target === deleteModal) closeDeleteModal();
    });
    deleteConfirmBtn.addEventListener('click', doDelete);

    function doDelete() {
      if (!pendingDeleteCode) return;
      if (!adminPassword) { logout(); closeDeleteModal(); return; }
      deleteConfirmBtn.disabled = true;
      deleteError.textContent = '';
      fetch('/api/links/' + encodeURIComponent(pendingDeleteCode), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: adminPassword })
      })
        .then(function (res) {
          return res.json().then(function (data) {
            if (res.status === 401) throw new Error('LOGIN_EXPIRED');
            if (!res.ok) throw new Error(data.error || '删除失败');
            return data;
          });
        })
        .then(function () {
          closeDeleteModal();
          loadLinks();
        })
        .catch(function (err) {
          if (err.message === 'LOGIN_EXPIRED') {
            closeDeleteModal();
            logout();
            return;
          }
          deleteError.textContent = err.message;
          deleteConfirmBtn.disabled = false;
        });
    }

    /* ---------------- 访问密码管理（仅登录后可打开面板） ---------------- */

    function formatMinute(ms) {
      var d = new Date(ms);
      function p(n) { return n < 10 ? '0' + n : '' + n; }
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function windowText(w) {
      var t = w.start + '–' + w.end;
      if (w.type === 'daily') return '每天 ' + t;
      if (w.type === 'weekly') {
        var names = (w.days || []).map(function (d) { return '日一二三四五六'[d]; }).join('');
        return '每周' + names + ' ' + t;
      }
      if (w.type === 'date') return (w.date || '') + ' ' + t;
      return t;
    }

    function loadAccess() {
      var listEl = document.getElementById('accessList');
      var logsEl = document.getElementById('accessLogs');
      if (!adminPassword) {
        listEl.innerHTML = '<div class="empty">请先登录后管理访问密码</div>';
        logsEl.innerHTML = '';
        return;
      }
      listEl.innerHTML = '<div class="loading">加载中…</div>';
      fetch('/api/access-passwords', { headers: { 'X-Admin-Password': adminPassword } })
        .then(handleJson)
        .then(function (data) {
          apState.passwords = data.passwords || [];
          apState.logs = data.logs || [];
          renderAccess();
        })
        .catch(function (err) {
          listEl.innerHTML = '<div class="empty">' + escapeHtml(err.message) + '</div>';
          logsEl.innerHTML = '';
        });
    }

    function renderAccess() {
      var listEl = document.getElementById('accessList');
      var logsEl = document.getElementById('accessLogs');

      if (!apState.passwords.length) {
        listEl.innerHTML = '<div class="empty">还没有访问密码</div>';
      } else {
        listEl.innerHTML = apState.passwords.map(function (p) {
          var winText = (p.windows && p.windows.length) ? p.windows.map(windowText).join('；') : '全天可用';
          var countText = p.maxUses > 0 ? ('每时段 ' + p.maxUses + ' 次') : '次数不限';
          return '<div class="link-item">' +
            '<div class="link-main">' +
              '<div class="ap-title">' +
                '<span class="ap-note">' + escapeHtml(p.note || '（无备注）') + '</span>' +
                '<span class="ap-pwd">' + escapeHtml(p.password) + '</span>' +
              '</div>' +
              '<div class="link-meta">时间段：' + escapeHtml(winText) + '</div>' +
              '<div class="link-meta">' + (p.enabled ? '已启用' : '已停用') + ' · ' + countText + '</div>' +
            '</div>' +
            '<div class="ap-row-actions">' +
              '<label class="switch"><input type="checkbox" data-toggle="' + p.id + '"' +
                (p.enabled ? ' checked' : '') + ' /><span class="slider"></span></label>' +
              '<button class="icon-btn" data-edit="' + p.id + '" aria-label="编辑">' + PENCIL_SVG + '</button>' +
              '<button class="icon-btn" data-del="' + p.id + '" aria-label="删除">' + TRASH_SVG + '</button>' +
            '</div>' +
          '</div>';
        }).join('');
      }

      if (!apState.logs.length) {
        logsEl.innerHTML = '<div class="empty">暂无记录</div>';
      } else {
        logsEl.innerHTML = apState.logs.map(function (l) {
          var status = l.success ? '成功' : '失败';
          var statusCls = l.success ? 'log-ok' : 'log-fail';
          var note = l.note || (l.success ? '（无备注）' : '未匹配密码');
          var reason = (!l.success && l.reason) ? '（' + l.reason + '）' : '';
          return '<div class="log-item">' +
            '<span class="log-note"><span class="' + statusCls + '">[' + status + ']</span> ' +
            escapeHtml(note) + escapeHtml(reason) + '</span>' +
            '<span>' + escapeHtml(formatMinute(l.usedAt)) + '</span></div>';
        }).join('');
      }
    }

    document.getElementById('accessList').addEventListener('change', function (e) {
      var input = e.target;
      if (!input || !input.getAttribute('data-toggle')) return;
      var id = Number(input.getAttribute('data-toggle'));
      var enabled = input.checked;
      fetch('/api/access-passwords/' + id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Password': adminPassword },
        body: JSON.stringify({ enabled: enabled })
      })
        .then(handleJson)
        .then(loadAccess)
        .catch(function (err) {
          alert(err.message);
          loadAccess();
        });
    });

    document.getElementById('accessList').addEventListener('click', function (e) {
      var target = e.target;
      if (!target || !target.closest) return;
      var editBtn = target.closest('[data-edit]');
      if (editBtn) {
        var id = Number(editBtn.getAttribute('data-edit'));
        var item = apState.passwords.filter(function (p) { return p.id === id; })[0];
        if (item) openAccessModal(item);
        return;
      }
      var delBtn = target.closest('[data-del]');
      if (delBtn) {
        var delId = Number(delBtn.getAttribute('data-del'));
        if (!confirm('确定要删除该访问密码吗？此操作不可撤销。')) return;
        fetch('/api/access-passwords/' + delId, {
          method: 'DELETE',
          headers: { 'X-Admin-Password': adminPassword }
        })
          .then(handleJson)
          .then(loadAccess)
          .catch(function (err) { alert(err.message); });
      }
    });

    function todayKey() {
      var d = new Date();
      function p(n) { return n < 10 ? '0' + n : '' + n; }
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    }

    function openAccessModal(item) {
      apState.editingId = item ? item.id : null;
      apState.windows = item ? JSON.parse(JSON.stringify(item.windows || [])) : [];
      document.getElementById('accessModalTitle').textContent = item ? '编辑访问密码' : '新建访问密码';
      document.getElementById('apNote').value = item ? item.note : '';
      document.getElementById('apPassword').value = item ? item.password : '';
      document.getElementById('apMaxUses').value = item ? item.maxUses : 0;
      document.getElementById('apEnabled').checked = item ? item.enabled : true;
      document.getElementById('apError').textContent = '';
      document.getElementById('apSaveBtn').disabled = false;
      renderWindowsEditor();
      document.getElementById('accessModal').classList.add('open');
    }

    function closeAccessModal() {
      document.getElementById('accessModal').classList.remove('open');
    }

    document.getElementById('newAccessBtn').addEventListener('click', function () {
      openAccessModal(null);
    });
    document.getElementById('apCancelBtn').addEventListener('click', closeAccessModal);
    document.getElementById('accessModal').addEventListener('click', function (e) {
      if (e.target === document.getElementById('accessModal')) closeAccessModal();
    });
    document.getElementById('apSaveBtn').addEventListener('click', saveAccessPassword);

    document.getElementById('addWindowBtn').addEventListener('click', function () {
      apState.windows.push({ type: 'daily', start: '09:00', end: '18:00', days: [], date: todayKey() });
      renderWindowsEditor();
    });

    function renderWindowsEditor() {
      var host = document.getElementById('apWindows');
      host.innerHTML = '';
      if (!apState.windows.length) {
        host.innerHTML = '<div class="hint">未设置时间段时全天可用</div>';
        return;
      }

      apState.windows.forEach(function (w, index) {
        var row = document.createElement('div');
        row.className = 'win-row';

        var line = document.createElement('div');
        line.className = 'win-line';

        var sel = document.createElement('select');
        sel.innerHTML = '<option value="daily">每天</option><option value="weekly">每周</option><option value="date">指定日期</option>';
        sel.value = w.type;
        sel.addEventListener('change', function () {
          w.type = sel.value;
          if (w.type === 'weekly' && (!w.days || !w.days.length)) w.days = [1, 2, 3, 4, 5];
          if (w.type === 'date' && !w.date) w.date = todayKey();
          renderWindowsEditor();
        });
        line.appendChild(sel);

        var start = document.createElement('input');
        start.type = 'time';
        start.value = w.start || '09:00';
        start.addEventListener('change', function () { w.start = start.value; });
        line.appendChild(start);

        var sep = document.createElement('span');
        sep.textContent = '至';
        sep.style.fontSize = '0.8rem';
        line.appendChild(sep);

        var end = document.createElement('input');
        end.type = 'time';
        end.value = w.end || '18:00';
        end.addEventListener('change', function () { w.end = end.value; });
        line.appendChild(end);

        var rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'win-remove';
        rm.textContent = '×';
        rm.addEventListener('click', function () {
          apState.windows.splice(index, 1);
          renderWindowsEditor();
        });
        line.appendChild(rm);

        row.appendChild(line);

        if (w.type === 'weekly') {
          var daysRow = document.createElement('div');
          daysRow.className = 'win-days';
          ['日', '一', '二', '三', '四', '五', '六'].forEach(function (label, d) {
            var lab = document.createElement('label');
            var cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = (w.days || []).indexOf(d) >= 0;
            cb.addEventListener('change', function () {
              var set = w.days || [];
              if (cb.checked) {
                if (set.indexOf(d) < 0) set.push(d);
              } else {
                set = set.filter(function (x) { return x !== d; });
              }
              w.days = set;
            });
            lab.appendChild(cb);
            lab.appendChild(document.createTextNode(label));
            daysRow.appendChild(lab);
          });
          row.appendChild(daysRow);
        } else if (w.type === 'date') {
          var dateInput = document.createElement('input');
          dateInput.type = 'date';
          dateInput.value = w.date || todayKey();
          dateInput.addEventListener('change', function () { w.date = dateInput.value; });
          row.appendChild(dateInput);
        }

        host.appendChild(row);
      });
    }

    function saveAccessPassword() {
      var btn = document.getElementById('apSaveBtn');
      var errEl = document.getElementById('apError');
      errEl.textContent = '';

      var password = document.getElementById('apPassword').value.trim();
      var note = document.getElementById('apNote').value.trim();
      var maxUses = Number(document.getElementById('apMaxUses').value) || 0;
      var enabled = document.getElementById('apEnabled').checked;

      if (!password) { errEl.textContent = '请输入访问密码'; return; }

      var id = apState.editingId;
      var url = id ? '/api/access-passwords/' + id : '/api/access-passwords';
      var method = id ? 'PUT' : 'POST';

      btn.disabled = true;
      fetch(url, {
        method: method,
        headers: { 'Content-Type': 'application/json', 'X-Admin-Password': adminPassword },
        body: JSON.stringify({ password: password, note: note, maxUses: maxUses, enabled: enabled, windows: apState.windows })
      })
        .then(handleJson)
        .then(function () {
          closeAccessModal();
          loadAccess();
        })
        .catch(function (err) {
          errEl.textContent = err.message;
          btn.disabled = false;
        });
    }

    /* ---------------- 生成短链 ---------------- */

    function normalizeInputUrl(raw) {
      var s = String(raw || '').replace(/[\\u200b\\u200c\\u200d\\u2060\\ufeff\\u00a0]/g, '').trim();
      if (!s) return '';
      if (s.indexOf('//') === 0) return 'https:' + s;
      if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) {
        if (/^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#]|$)/.test(s) ||
            /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/.test(s)) {
          return 'https://' + s;
        }
      }
      return s;
    }

    async function shorten() {
      const url = normalizeInputUrl(document.getElementById('url').value);
      const customCode = document.getElementById('custom').value.trim();
      const errorEl = document.getElementById('error');
      const resultEl = document.getElementById('result');
      errorEl.textContent = '';
      resultEl.style.display = 'none';

      if (!url) { errorEl.textContent = '请输入长链接'; return; }
      if (!adminPassword) { errorEl.textContent = '请先登录'; return; }

      const res = await fetch('/api/shorten', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url, customCode: customCode || undefined, password: adminPassword })
      });

      if (res.status === 401) {
        logout();
        errorEl.textContent = '登录已失效，请重新登录';
        return;
      }

      const data = await res.json();
      if (!res.ok) {
        errorEl.textContent = (data.error || '生成失败') + (data.received ? '（服务器收到的内容：' + data.received + '）' : '');
        return;
      }

      resultEl.style.display = 'block';
      resultEl.innerHTML = \`
        <div>短链接：<a href="\${data.shortUrl}" target="_blank" rel="noopener">\${data.shortUrl}</a></div>
        <div class="hint">原始链接：\${data.url}</div>
      \`;
      loadLinks();
    }

    updateAuthUI();
  </script>
</body>
</html>`;

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'POST' && path === '/api/login') {
      return handleLogin(request, env);
    }

    if (method === 'POST' && path === '/api/shorten') {
      return handleShorten(request, env);
    }

    if (method === 'POST' && path === '/api/unlock') {
      return handleUnlock(request, env, ctx);
    }

    if (method === 'GET' && path === '/api/links') {
      return handleListLinks(request, env);
    }

    if (method === 'GET' && path === '/api/health') {
      return handleHealth(request, env);
    }

    if (path === '/api/access-passwords') {
      if (method === 'GET') return handleListAccessPasswords(request, env);
      if (method === 'POST') return handleCreateAccessPassword(request, env);
    }

    if (path.startsWith('/api/access-passwords/')) {
      const raw = decodeURIComponent(path.slice('/api/access-passwords/'.length));
      if (!/^\d+$/.test(raw)) {
        return json({ error: '无效的 ID' }, 400);
      }
      const id = Number(raw);
      if (method === 'PUT') return handleUpdateAccessPassword(request, env, id);
      if (method === 'DELETE') return handleDeleteAccessPassword(request, env, id);
    }

    if (method === 'DELETE' && path.startsWith('/api/links/')) {
      const code = decodeURIComponent(path.slice('/api/links/'.length));
      if (code && !code.includes('/')) {
        return handleDelete(request, env, code);
      }
      return json({ error: '无效的短码' }, 400);
    }

    if (method === 'GET' && path === '/') {
      return new Response(HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    if (method === 'GET') {
      const code = path.slice(1);
      if (code && !code.includes('/')) {
        const row = await env.DB.prepare(
          'SELECT url FROM links WHERE code = ?'
        ).bind(code).first();
        if (!row) {
          return new Response('短链接不存在', { status: 404 });
        }
        return new Response(renderUnlockPage(code), {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
        });
      }
    }

    return new Response('Not Found', { status: 404 });
  }
};
