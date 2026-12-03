# url 短链服务

基于 Cloudflare Workers + D1 的短链服务。支持自定义短码、点击计数、管理员登录、列表查看与删除，以及按密码控制短链访问（可备注、限时、限次数、自动停用）。

## 文件说明

| 文件 | 作用 |
|---|---|
| `src/worker.js` | Worker 入口，包含 API、重定向和前端页面 |
| `schema.sql` | D1 表结构，首次部署时在控制台执行一次 |
| `wrangler.jsonc` | 部署配置，声明 D1 绑定名，供 Git 集成部署使用 |
| `package.json` | 依赖与脚本 |
| `test/worker.test.js` | 单元测试（Node 内置 test runner + 内存 D1 模拟） |

## 部署步骤

### 1. 创建 D1 数据库

Cloudflare 控制台 → **Storage & Databases → D1 → Create Database**，命名为 `url`。

### 2. 初始化表结构

进入该 D1 数据库的 **Console**，粘贴并执行 `schema.sql` 的内容（包含 `links`、`access_passwords`、`access_logs` 三张表）。

> 如果之前已经执行过没有 `used_count`/`period_start` 字段的旧版 `access_passwords` 建表语句，再补执行：
>
> ```sql
> ALTER TABLE access_passwords ADD COLUMN used_count INTEGER NOT NULL DEFAULT 0;
> ALTER TABLE access_passwords ADD COLUMN period_start INTEGER NOT NULL DEFAULT 0;
> ```
>
> 如果 `access_logs` 是旧版（只有 `id`/`password_id`/`note`/`used_at`），再补执行（两条分开执行，报 `duplicate column name` 说明已加过，跳过即可）：
>
> ```sql
> ALTER TABLE access_logs ADD COLUMN success INTEGER NOT NULL DEFAULT 1;
> ALTER TABLE access_logs ADD COLUMN reason TEXT NOT NULL DEFAULT '';
> ```

### 3. 配置管理密码

Worker 项目 → **Settings → Variables and Secrets → Add**：

- Type：**Secret**
- Name：`ADMIN_PASSWORD`
- Value：你的管理密码

### 4. 连接 GitHub 仓库

Worker 项目 → **Settings → Builds → Connect**，选择仓库和 `main` 分支。Build command 留空，Deploy command 保持 `npx wrangler deploy`。

Worker 名字必须与 `wrangler.jsonc` 里的 `name`（`url`）一致，否则会部署出第二个 Worker，而域名还指向旧的。

### 5. 触发部署

向 `main` 推送任意提交，Cloudflare 自动部署。部署后在浏览器打开 Worker 的 `*.workers.dev` 域名即可使用。

> 部署后请先登录（右上角「登录」），再点左上角三点菜单打开「访问密码」面板，新建至少一个访问密码。否则所有短链都会要求密码，而普通访客没有任何可用密码（管理员密码可以绕过，但只适合自己访问）。

## 排查「服务端未配置管理密码」

页面提示 **服务端未配置管理密码**，说明运行时 `env.ADMIN_PASSWORD` 和 `env.DELETE_PASSWORD` 都是空值。

部署后访问：

```
https://<你的 worker 域名>/api/health
```

根据返回的 JSON 判断：

- `"passwordConfigured": false` —— 变量没进到当前运行的 Worker：
  1. 最可靠的方式是用 CLI 设置，它会立即创建并部署新版本：
     ```bash
     npx wrangler secret put ADMIN_PASSWORD
     ```
  2. 控制台添加后必须点 **Deploy**（或触发一次仓库部署），Secret 才会进入运行版本。
  3. 名字必须完全一致：`ADMIN_PASSWORD`，全大写、无空格；`Type` 选 Secret。
  4. 确认打开域名对应的 Worker 名字是 `wrangler.jsonc` 里的 `url`。Git 集成项目名与配置里的 `name` 不一致时，可能同时存在两个 Worker，Secret 容易加到没在用的那个上。
  5. 别加到 **Build variables** 里：那是构建期变量，Worker 运行时读不到；要加在 **Variables and Secrets**（运行时）。
  6. 用 `npx wrangler secret list` 确认当前 Worker 有哪些 Secret。
- `"db": "error"` —— D1 绑定有问题：确认 `wrangler.jsonc` 的 `d1_databases` 绑定名是 `DB`、`database_name` 是 `url`，且该 D1 已执行过 `schema.sql`。
- `"envKeys"` 里能看到绑定名（如 `DB`、`ADMIN_PASSWORD`），但不含任何值，可以安全分享。

## 访问密码

访问任意短链（`GET /:code`）都会先显示密码页，输入正确才跳转；网站首页与管理面板不受影响。

登录后点左上角三点菜单打开的「访问密码」面板支持：

- 添加多个访问密码，每个可单独备注、单独开关、单独编辑/删除；
- 为每个密码设置若干可用时间段，支持三种类型：
  - **每天**：每天固定的起止时间（如 09:00–18:00）；
  - **每周**：指定星期几 + 起止时间；
  - **指定日期**：某个年月日 + 起止时间；
  - 结束时间早于开始时间按跨午夜处理；不添加时间段表示全天可用。
- 设置「每个时间段可用次数」（`0` 表示不限）。计数按时间段重置，管理员手动重新开启密码时也会重置当前时段用量。
- 记录最近 10 条使用记录，包含密码备注名、使用时间（精确到分钟）以及成功/失败状态；失败记录还会显示原因（`密码错误`、`密码已停用`、`不在可用时间段`、`超出使用次数`、`短码不存在`）。

行为说明：

- 在非可用时间段输入密码，或超过该时间段可用次数，会自动把该密码设为停用，需管理员在后台手动重新开启。
- 访问失败同样会写一条记录，但**失败不计入使用次数**；成功和失败共用「最近 10 条」的展示额度。
- 输入管理员密码（`ADMIN_PASSWORD`）可通过任意短链，不受时间段与次数限制，也不计入使用记录和密码用量。
- 密码输入失败时不显示任何提示，页面直接关闭。

## 权限模型

| 操作 | 未登录 | 已登录 |
|---|---|---|
| 查看短链列表（短码、短链接、创建时间） | ✅ | ✅ |
| 查看原始链接 | ❌（接口也不返回 `url`） | ✅ |
| 查看点击次数 | ❌ | ✅ |
| 创建短链 | ❌ | ✅ |
| 删除短链 | ❌ | ✅ |
| 访问密码管理（增删改、开关、查看记录） | ❌ | ✅ |
| 通过访问密码打开短链 | 需已创建且启用的访问密码 | 管理员密码可直接通过 |

页面在**未登录**时只显示「登录」按钮和全部短链列表：每个短链只展示短码短链接和创建时间，**不显示原始链接**、点击次数，也没有创建表单、三点菜单和删除图标。原始链接只有登录后才返回和展示（`/api/links` 未授权时响应里不含 `url`/`hits`，不能靠直接请求接口绕过）。

登录态保存在 `sessionStorage`，关闭标签页即失效。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/api/login` | 校验密码，body: `{ password }` |
| `POST` | `/api/shorten` | 创建短链，body: `{ url, customCode?, password }`；`url` 可省略协议（自动补 `https://`），粘贴带进的零宽字符会被清理 |
| `GET` | `/api/links` | 列表；请求头带 `X-Admin-Password` 时返回 `hits` |
| `GET` | `/api/health` | 诊断：返回 `passwordConfigured`、`db`、`envKeys`（只含绑定名，不含任何值） |
| `DELETE` | `/api/links/:code` | 删除短链，body: `{ password }` |
| `POST` | `/api/unlock` | 短链解锁，body: `{ code, password }`；成功返回 `{ url }`，失败 403 |
| `GET` | `/api/access-passwords` | 访问密码列表 + 最近 10 条使用记录，需 `X-Admin-Password` |
| `POST` | `/api/access-passwords` | 新建访问密码，body: `{ password, note?, maxUses?, enabled?, windows? }` |
| `PUT` | `/api/access-passwords/:id` | 修改访问密码（含单独开关 `enabled`），需 `X-Admin-Password` |
| `DELETE` | `/api/access-passwords/:id` | 删除访问密码，需 `X-Admin-Password` |
| `GET` | `/:code` | 返回访问密码页；解锁成功后跳转由前端调用 `/api/unlock` 完成 |

## 测试

```bash
npm test
```

测试不需要网络和 Cloudflare 账号，覆盖登录、创建（随机/自定义/重复）、列表权限隔离、跳转计数、删除、未配置密码、健康检查，以及访问密码的创建/开关/删除、解锁、时间段校验、次数上限（含日志裁剪不影响计数）、自动停用与重新开启等场景。
