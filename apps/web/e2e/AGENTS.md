# apps/web/e2e —— 前端 E2E（Playwright）

> 完全隔离的第二套实例：web :1126 → api :8001 → fba_test。
>
> 这份文件是 [`apps/web` 分册](../AGENTS.md) 的**子分册**，Claude Code 读到本目录下的
> 文件时才把它加载进上下文（惰性加载）。跨模块的硬纪律只在根 `CLAUDE.md` 里有一份；
> **新增结论请追加到离代码最近的那一份**。

## 前端 E2E（Playwright）

`apps/web/e2e/`。选 Playwright 而不是 Vitest + jsdom + mock fetch，理由和后端测试
是同一套哲学：backend 的 23 条测试打的是真实 SQL Server，不 mock 数据库；前端
配套的自然选择是打真实的前端 + 真实接口（本地是 dev server，CI 是构建产物，见 [`apps/web` 分册](../AGENTS.md)），不是隔着一层 mock 测「我以为它会
这样」。全站组件挂的 `data-testid`、硬纪律 5 讲的隐藏 tab 锁定规则，都是照着
「以后会有 E2E」这个假设写的。

```bash
pnpm e2e                          # = turbo e2e，起隔离环境 + 跑 chromium
cd apps/web && pnpm e2e tests/dept-crud.spec.ts      # 只跑一个文件（不要写 `--`）
```

🔴 **只跑一个文件时不能写成 `pnpm e2e -- tests/…`。** pnpm 会把 `--` 原样传给 playwright，
后面的文件名和参数全被忽略，**静默地跑全部 134 条**（十几分钟），看起来只是「这个文件好慢」。
实测（2026-10-30）：`pnpm e2e -- tests/dept-crud.spec.ts --list` 跑满 100 秒也没列出东西（它在起服务跑全量）；
去掉 `--` 立刻 `Total: 2 tests in 1 file`。这一行原来就写的是带 `--` 的版本。

### 完全隔离的第二套实例，不跟 `pnpm dev` 共用任何东西

```
web :1126  →  api :8001  →  fba_test（不是开发用的 fba）
```

三处隔离，缺一个都会互相污染：

| 隔离点 | 怎么做的 | 不隔离会怎样 |
|---|---|---|
| 端口 | `vite.config.ts` 读 `E2E_WEB_PORT`（未设置时还是 8888）；api 走 `apps/api/package.json` 的 `e2e:server` 脚本 → 包外的 `apps/api/e2e_server.py`（设 `ENV_FILE=.env.e2e`、起在 8001）。🔴 不用行内 `ENV_FILE=… uv run`（Windows 的 pnpm 不认），也不能 `python -m backend.xxx`（先跑 `backend/__init__` 加载了配置，实测连上了**开发库**） | 跟 `pnpm dev` 撞端口，`strictPort` 直接报错退出 |
| 数据库 | `.env.e2e` 把 `DATABASE_SCHEMA` 设成 `fba_test`（复用 pytest 已经在用、已经建好种子的那个库，不是另开一个） | E2E 造的测试部门/角色会写进你正在手测的开发库 `fba`，脏数据混进日常开发 |
| Redis | `.env.e2e` 把 `REDIS_DATABASE` 换成 `2`（dev 用 0，celery 用 1） | `fba_test` 和 `fba` 是从**同一份**种子脚本建出来的，`admin` 用户在两边的雪花 ID
**完全相同**（实测确认：`2048601263834267648`）。共用 Redis 会让 E2E 一登录就用
`fba_test` 的用户信息覆盖掉你本机 dev session 的缓存 —— 表现是「跑完一轮 E2E，
自己在开发环境里的登录态莫名其妙变了」 |

`.env.e2e` 不进 git（模式同 `.env`），照 `.env.e2e.example` 抄一份，`fba_test`
库本身用 `pnpm --filter api test:db` 建（和 pytest 共用同一个库、同一条建库路径，
见上一节「跑测试」）。

### 🔴 脚本名不能叫 `e2e`（api 那边）

`turbo.json` 的 `e2e` task 按**脚本名**匹配，`apps/api` 和 `apps/web` 两个包如果都有
一个叫 `e2e` 的脚本，`pnpm e2e`(=`turbo e2e`) 会把两个都当独立任务并行起——而
Playwright 自己的 `webServer` 配置**又会**再起一次 api 实例，两个进程抢同一个
8001 端口。实测踩过：`address already in use`，凑巧没影响那一轮的测试结果，
但那是巧合不是保证。所以 api 那边的脚本故意叫 `e2e:server`，只由 Playwright 的
`webServer.command` 调用，不给 `turbo e2e` 一个能匹配上的名字。

### 🔴 验证码不能只靠 `.env.e2e` 关

`.env.e2e` 里 `LOGIN_CAPTCHA_ENABLED=false`，但这个值会被 **sys_config 表的种子
数据在运行时覆盖回去**（`load_user_security_config` 会把 `sys_config` 的值
`setattr` 到 `settings` 上，覆盖 `.env` —— 参数配置那节说的就是这条）。
只改 `.env.e2e` 不够，`fba_test` 里那条种子值也要跟着改。

`global-setup.ts` 做的正是这件事：用 `/auth/login/swagger`（给 API 测试用的
便捷接口，不校验验证码，和真实登录表单走的 `/auth/login` 是两个接口）登录拿
token，再 `PUT /sys/configs/{pk}` 把这条配置在 `fba_test` 里也改成 `false`。
这样`login.spec.ts`（驱动**真实**登录表单）看到的验证码也是关的，不用在测试代码里
解验证码图片。

### 🔴 CI 里的环境变量优先级会覆盖 `.env.e2e` 文件

`.github/workflows/ci.yml` 那个叫 `.env.e2e` 的准备步骤曾经实际写的是
`cp backend/.env.example backend/.env`——而这个 job 全程 `ENV_FILE: .env.e2e`，
没有任何进程会去读 `.env`。`backend/.env.e2e` 在 CI 里因此从来没被真正创建过：
`core/conf.py: _ensure_env_file()` 发现它缺失，会静默地从 `.env.example`
自动生成一份空白替身（这是给本地开发用的兜底，触发在 CI 里纯属意外），
日志里只有一行不起眼的警告，不会让任何一步失败。

更致命的是第二层：**job 级 `env:` 里的 OS 环境变量优先级高于 dotenv 文件**
（pydantic-settings 里 `env_settings` 排在 `dotenv_settings` 前面）。就算把
`.env.e2e` 文件本身修对了，job 级 `DATABASE_SCHEMA: fba` 依然会覆盖文件里写的
`DATABASE_SCHEMA='fba_test'`——E2E 真正跑起来的 `api:e2e` uvicorn 进程会连到
只 `CREATE DATABASE`、从没跑过 alembic 也没灌过种子的开发库 `fba`。dev 模式
启动会自动 `create_all` 建表（几秒内完成），所以连接看起来完全正常，就是没有
`admin` 账号——`global-setup.ts` 登录直接 403「用户名或密码有误」，看着像
环境没配好，其实是两层配置各自独立地指错了地方。

`DATABASE_SCHEMA: fba`（不是 `fba_test`）这条本身没错——**别的**步骤要靠它：
「重建测试库」调用 `get_database_url(unittest=True)`，自己在这个值后面拼
`_test` 后缀，看的是「基准库叫什么」不是「这个值该指向哪」。但 E2E 真正跑起来
的 api 服务器是脱离那层推导的独立进程，需要的是**结果**（`fba_test`）本身。

实测复现：本地起一个刚 `CREATE DATABASE`、没有任何表和种子的空库，
指给 `api:e2e:server`，dev 模式 `create_all` 建表后连接正常、返回准确是
`403`（不是 500）——和 CI 上观察到的现象完全一致。

修法两处都要改：

- `.env.e2e` 准备步骤改成 `cp backend/.env.e2e.example backend/.env.e2e`——
  照抄本地开发的路子，这份 example 里的 DB/Redis host/port/密码本来就是照
  CI 的 service 配置写的，不用替换任何字段
- 「E2E test」这一步单独覆盖 `env: DATABASE_SCHEMA: fba_test`，把 job 级的
  `fba` 盖回来——**加新的 CI 环境变量覆盖前，先想清楚它会不会连带影响到
  同一个 job 里另一个不该受它影响的步骤**

### 🔴 CI 里给 E2E 设的那些 `env:` **传不进 api 服务器** —— turbo 把它们滤掉了

上一节说「job 级 OS 环境变量优先级高于 dotenv 文件」，那对**直接**跑
`uv run pytest` 的 job 成立（两个 pytest job 就是这样）。但 E2E 不是：
它的 api 服务器是 Playwright 的 `webServer` 起的，而那条链是
`pnpm e2e` → **turbo** → `playwright test` → `pnpm --filter api e2e:server`。

turbo 2.x 默认 `envMode: strict`：**没在 `turbo.json` 里声明 `env` /
`passThroughEnv` 的变量，在进任务之前就被滤掉了。** 实测：

```bash
npx turbo run e2e --dry=json   # → envMode: strict, e2e 的 passThroughEnv: None
```

所以 `.github/workflows/ci.yml` 里 E2E job 那一整块
`env: DATABASE_TYPE/HOST/PORT/USER/PASSWORD` 和「E2E test」步骤里那个
`DATABASE_SCHEMA: fba_test` 覆盖，**对 api 服务器一个都没生效过**。
它一直读的是 `backend/.env.e2e`，只是那个文件恰好写着同样的值，所以看不出来。

🔴 **实测代价**：把 `.env.e2e.example` 的 `DATABASE_TYPE` 改成 `postgresql`
（跟着「本地默认库换 PG」一起改的），CI 的 E2E 当场
`ConnectionRefusedError: [Errno 111]` —— asyncpg 去连 5432，而那个 job 上
只有 1433 的 mssql。**而 job 级 env 明明写着 `sqlserver`**，看起来完全矛盾，
栈里也只有一句 `create_tables()` 连不上，不会告诉你是哪一层的配置没生效。
（认方言的线索在栈本身：`uvloop.loop.create_connection` 是 asyncpg 的 TCP 栈，
aioodbc 报的会是 `pyodbc.OperationalError`。）

**判据：改 E2E 的数据库/Redis 指向时，改 `backend/.env.e2e.example`，
不要改 workflow 里的 `env:`。** 想让 workflow 那份成为权威，得先给
`turbo.json` 的 `e2e` 任务补 `passThroughEnv` —— 那是另一个改动，
做之前先想清楚它会不会连带影响 turbo 的缓存命中。

### 登录态 = 一个 refresh cookie（#138）

access token 只在页面内存里，页面加载时用 refresh cookie 静默恢复（`auth/guards.ts: requireAuth`）。
所以给页面「登录态」就是往它的 context 里塞一个真实登录拿到的 cookie：`fixtures/base.ts` 的
`loginSession()` 走真实 `/auth/login`（验证码由 `global-setup.ts` 关掉、E2E 环境不限流），
`authedPage` / `loginPageAs` 把 `storageState().cookies` 加进 `page.context()`。
新开的标签页（`page.context().newPage()`）共用 cookie，自己会恢复，不用再注入。

⚠️ swagger 口（`/auth/login/swagger`）**不下发 cookie**，只适合给 `api` fixture 拿 token 调接口。

> #138 之前 token 在 sessionStorage、路由守卫只认它，于是这里只能每次 `addInitScript` 往页面里塞
> token（Playwright 的 `storageState` 不存 sessionStorage）。那段做法连同它的理由一起作废了。

### 🔴 依赖 socket 推送的用例，先等 `<html data-presence="on">`

「被踢 / 另一个标签页登出 → 这个页面当场回登录页」靠的是 socket 的 `session:ended`。socket 还没连上就
动手的话推送落空，页面要等到下一次请求才发现 —— 用例只能猜一个 `waitForTimeout`。`use-presence.ts`
在连上 / 断开时把状态写到 `<html data-presence>` 上，等它变成 `on` 再踢人 / 登出
（`tests/session.spec.ts`）。

### 🔴 `<Activity>` 会把 effect 整个销毁重建 —— 这条抓到了一个真 bug

`tabs.spec.ts` 第一条测试（折叠一个树节点、切 tab、切回来）第一次跑就抓到一个
真实的 bug，不是测试写错：`_shared/use-tree-fold.ts` 原来用
`useEffect(() => setFlipped(new Set()), [foldAll])` 在 `foldAll` 变了的时候清空
手动展开/折叠的记录。但 `<Activity mode="hidden">` 切回可见时会把这个组件的
effect **整个销毁重建**（`tab-outlet.tsx` 那条注释：「销毁 effects（订阅被清理，
不会 refetch 风暴）」）——一个新建的 effect 不管依赖数组里的值是什么，
挂载时都会跑一次。于是每切一次 tab 回来，这条 effect 就会误判成「foldAll 变了」，
把用户手动折叠的节点清空——`flipped` 这个 state 本身被 Activity 保活得好好的，
是这条 effect 自己把它清空的。

修法是用 `useRef` 记住「上一次真正生效的 `foldAll`」，effect 里先比对再决定要不要
清空——ref 和 state 一样是 Activity 保活的，只有 effect 本身被摘掉重建，这条比对
才立得住。**这个坑不只 `useTreeFold` 会踩**：任何一个「靠 `useEffect` 响应某个值
的变化」的写法，只要那个组件会被 Activity 隐藏又显示，都有同样的风险——
`[依赖]` 数组能不能正确分辨「真的变了」和「effect 刚被重建」，取决于比较的是
不是持久存在的东西（ref/state），不是 effect 自己的执行次数。

### 种子 SQL 里不能加裸注释块

`backend/utils/sql_parser.py` 靠白名单前缀（`SELECT/INSERT/SET/DO`）校验种子脚本，
`sqlparse.split()` 会把一段独立的注释和它后面紧跟的语句合并成**一个** chunk，
但校验时 `.strip().lower().startswith(prefix)` 看的是这个 chunk 的开头——
开头是注释符 `--`，不是 `INSERT`，直接被判成「非法操作」。加编码字段那次踩过：
往 `sys_data_rule` 那条 INSERT 前面插了三行说明注释，`pnpm --filter api test:db`
（E2E 和 pytest 共用的建库脚本）当场报错。**种子 SQL 文件里不要写解释性的独立
注释块**，说明放 CLAUDE.md 里就够。

顺带修了一个吞错误的坑：`reset_test_db.py` 原来 `except Exception` 接不住
`execute_sql_scripts` 抛出的 `cappa.Exit`（它继承的是 `SystemExit`，不是
`Exception`），而 `cappa.Exit` 的 message 不会传给 `SystemExit` 的 args——
裸跑时 Python 默认异常处理只看得到 int 退出码，表现是「`exit 1`，一个字都不
打印」。上面这条种子 SQL 的 bug 就是靠专门 `except cappa.Exit as e: print(e.message)`
才挖出来的。

### 🔴 环境准备要「无条件写」，因为读到的可能是缓存

`global-setup.ts` 关验证码那一步原来是「先读、已经是 `false` 就跳过」。
而 `config_service.get_all()` 挂着 `@cached`（本地 + Redis 两级，TTL 2 小时，
e2e 用 Redis db 2）—— 那个读**读的是缓存**。

`pnpm --filter api test:db` 重建的是 SQL 库，**不碰 Redis**：种子把
`LOGIN_CAPTCHA_ENABLED` 打回 `'true'`，缓存里却还留着上一轮 e2e 写下的 `'false'`。
于是环境准备读到 `'false'`、判定「已经关了」、跳过写入 —— **库里那条从头到尾
没被改过**。

失败是延迟且随机的：缓存没过期时登录照常，缓存一过期真值 `'true'` 生效，
此后每一条走**真实登录表单**的用例（`login.spec.ts` / `session-tabs.spec.ts`）
当场红，报的是「点了登录还停在 `/sign-in`」，跟验证码八竿子打不着。
实测踩到过一次，两条红。

现在改成**无条件 PUT 一次 + 回读断言**（写入接口带 `@cache_invalidate`，
一次 PUT 就能把库和缓存一起摆正）。一般结论：**环境准备里的「已经是目标状态就
跳过」这种优化，只有在读的那条路径没有缓存时才成立。**

### 🔴 按全局快捷键之前要先等外壳挂上来

`page.goto()` 只等到 `load`，而 `?` / `⌘K` 的监听是 `CommandMenu` 的 effect
注册的。React 还没提交时按下去，那一次按键**谁也收不到**。

症状会骗人：**单跑那个文件永远绿**（vite 已经热了、机器也不忙），只有整套跑
（54 条、3 分钟）才偶发红，看着像「快捷键坏了」而不像时序问题。
`command-palette.spec.ts` 第二条踩过。

等一个外壳里的元素可见即可（`command-trigger` 和 `CommandMenu` 是
`_auth.tsx` 里的兄弟节点，它可见就说明那次提交已经发生）。
同一条适用于任何「不点元素、直接发全局事件」的用例。

### 造前置数据不用走 UI

`fixtures/base.ts` 的 `api` fixture 直接打接口（用 `/auth/login/swagger` 拿 token），
测「删除」「折叠状态」这类场景时，前置的「先建一个部门」不用真的点几次表单——
测试要验证的是**那一步**，不是把所有路径都走一遍 UI。`dept-crud.spec.ts` 第二条、
`tabs.spec.ts` 都是这么造数据的。

### 🔴 不要用 `waitForLoadState('networkidle')` —— 它永远不会触发

这个应用有**常驻 socket.io 连接**（在线用户靠它维护 `fba:token_online`），
所以「网络空闲」这个条件在这里不成立：`networkidle` 会一直挂到 30 秒超时，
报的还是下一行的 `locator.innerText: Test timeout exceeded` ——
看起来像元素找不到，其实是等待条件本身错了。实测踩过。

等具体的东西，不要等「网络安静下来」：

```ts
await expect(page.locator('[data-visible="true"] table tbody tr').first()).toBeVisible()
```

（顺带：`[data-visible="true"]` 前缀是必须的，理由见根 `CLAUDE.md` 硬纪律 5。）

### 数据权限：整批账号建在 `beforeAll`，且**前后端两套测试各看各的**

`data-permission.spec.ts` 是目前最大的一条（29 条用例 / 19 个账号）。
后端有一份同名矩阵（`apps/api/backend/app/admin/tests/api_v1/test_data_permission.py`），
两边**不是复制关系**，分工写在两个文件的头注释里：

| | pytest | E2E |
|---|---|---|
| 断言 | `GET /sys/depts` 的**编码集合** | 部门页**渲染出来的行** |
| 只有它能看见 | WHERE 条件的每种表达式/组合 | 树被过滤后**塌成什么形状**、空态长什么样、界面上那三条语义告警在不在、配完之后到底生不生效 |

前端这份存在的理由很具体：数据权限最容易出的不是「算错」而是「配错」，
而「配错了看不出来」只能由界面兜住 —— `rule-mixed-warn`（一条 OR 抬掉全部 AND）、
`scope-inert`（角色关了过滤开关，绑了也白绑）、`scope-disabled`（范围停用）
这三条提示是替人看的那一层，**它们本身必须有测试**，否则哪天被误删也没人知道。

三条踩出来的：

- 🔴 **`sys_role.name` 只有 `UniversalStr(32)`。** 拼名字时前缀留短一点 ——
  超了 SQL Server 报的是 `String or binary data would be truncated`，
  一句不说是哪张表哪一列的 500。实测踩过（`E2E角色-DPE_XXXXXXXXXXXX-UNFILTERED` = 34 字符）
- 🔴 **测试角色必须绑「部门管理」那几个菜单。** `/system/dept` 的守卫是
  `requirePerm('sys:dept:list')`，权限码来自角色菜单。不绑的话每个账号打开部门页
  都被重定向到 `/403`，而断言「看不到任何部门」照样**通过** —— 它压根没进那一页。
  菜单 id 按 `path`/`perms` 现查，不要硬编码种子里的雪花 ID
- 🔴 **断言顺序：先断言「应该看见的」，再断言「不该看见的」。** 反过来就是假绿 ——
  骨架屏阶段所有行都不存在，`toHaveCount(0)` 立刻通过，等于在页面加载完之前
  就判它「过滤生效了」。正向断言自带重试，它一过才说明数据已经渲染完

前置数据（19 账号 + 20 角色 + 19 范围 + 17 规则 + 6 部门）整批建在 `beforeAll`，
每条测试重建一遍要 20 秒以上。代价是那个 describe 必须
`test.describe.configure({ mode: "serial" })` —— 并行 worker 会各跑一次 `beforeAll`，
撞上编码/角色名/用户名的唯一约束。`afterAll` 按「用户 → 角色/范围/规则 → 子部门 → 父部门」
的顺序拆干净（用户挡着部门删不掉，子部门挡着父部门删不掉）。

`fixtures/base.ts` 为此多了两个导出：`createApiClient()`（脱离 fixture 生命周期，
`beforeAll`/`afterAll` 里能用）和 `loginPageAs(page, username, password)`
（`authedPage` 写死了 admin，而这份测试要的正是「换个账号看见的不一样」）。

### 🔴 跨文件并行会污染默认分页假设——`serial` 只护得住同一个 describe

`data-permission.spec.ts` 的 `beforeAll`/`afterAll` 之间会有 19 个临时账号常驻
`fba_test`（见上一节）。`test.describe.configure({ mode: "serial" })` 只保证
**这个 describe 内部**的用例不并行、不撞唯一约束——**挡不住别的 spec 文件**
在同一个时间窗口被分到另一个 worker 并行跑（`playwright.config.ts` 是
`fullyParallel: true`），而两者共用同一个 `fba_test`。

`list-error.spec.ts` 原来断言「502 重试后表里能看到 `admin@example.com`」，
默认没有筛选、看的是第一页。这个断言隐含了「用户总数不多，admin 一定在
第一页」——本地单独跑这一个文件时成立，但在 CI 上和 `data-permission.spec.ts`
撞到同一个并行窗口就会破：总数从种子的 10 涨到 29，admin 被挤到第二页，
断言失败，而失败信息看起来和这条测试本身毫无关系（一串陌生的
`dp_d_xxx@e2e.example.com` 账号）。**实测复现**：2026-08-25 给 `main` 上线分支
保护、E2E 第一次被设成必过的 required check 时当场撞见。

修法是断言改成不依赖总数/分页/具体某个用户——`table.locator('[data-slot=
"table-body"] [data-slot="table-row"]').first()` 只要表体真的渲出行就算数。
**教训**：任何断言默认视图（不筛选、不指定页）里「某条具体数据看不看得见」的写法，
在共享数据库 + 全并行的 E2E 里都是定时炸弹——数据会被同一时间窗口里跑的
别的 spec 文件影响，且它们之间没有任何协作关系。

⚠️ **admin 的未读数也是这种全局值，而且公告也算进去。** `notification.spec.ts` 是 serial、每条开头 `read-all`，
照样在 CI 上把「红点是 2」读成了 `3`：同一窗口里 `notify-bot.spec.ts` 发了一条全员公告（#455，服务端日志里
`read-all` 之后 0.2 秒就是那条 `POST /sys/notices`）。只为「标完已读红点消失」而存在的断言不要再卡具体数字。

### 🔴 两个 spec 文件不要登同一个演示账号 —— 会互相踢下线（#138 之前）

> **#138 之后这个坑默认不在了**：`is_multi_login` 删掉了，换成按端的会话上限，网页端默认不限；
> fixture 走的 `/auth/login/swagger` 建的是 `swagger` 端的会话，本来就不计入上限。
> 但哪天有人把种子里的 `SESSION_WEB_MAX` 改成非 0，下面这条会原样回来 —— 那时在 `global-setup.ts`
> 里把它写回 0（同验证码那条，无条件写）。下面是当时的记录。

演示账号（孙强、赵磊……）原来都是 `is_multi_login = false`：**每登录一次，`create_access_token`
就删掉这个人所有旧 token**。`serial` 只管同一个文件，两个文件被分到不同 worker 并行时，
一边的 `loginPageAs` 就把另一边正拿着的登录态作废了。

实测（`workflow-ai-review.spec.ts` 第一版和 `workflow.spec.ts` 都用孙强 / 赵磊）：CI 上
`workflow.spec.ts` 的主流程连挂两轮（重试也挂），挂的位置每次不同（「已通过」通知找不到 /
提交后详情不出现）；服务端日志里是孙强那几条审批请求突然**全部 401**。单跑哪个文件都绿，
本地 `--workers=4` 两个文件一起跑能复现，换成没人用的 lina / liuyang 之后 19 条全过。

判据：**新 spec 要登录哪个人，先 `grep` 一遍别的 spec 有没有在用他。** 要不就换个空闲账号，
要不就把用例并进那个文件（同一个文件里是 serial 的）。admin 那时是 `is_multi_login = true`，不受影响。

### 🔴 守卫型用例写完要**故意打断一次**，确认它真的会红

新加的用例如果是来守某条不变量的，「跑绿了」证明不了任何事 —— 它可能压根没走到
被守的那条路径上。写完顺手做一次变异测试：把被守的东西注释掉，看它是不是当场红。

实测（`perm-matrix.spec.ts` 第一条，守硬纪律 6 的雪花 ID 解析）：
把 `lib/search-params.ts` 里那行「超安全整数范围的纯整数保持字符串」注掉，
角色详情面板立刻显示成**「普通员工」**（种子里的第一个角色）——
和硬纪律 6 记的那个真 bug 现象一模一样，测试精确报出
`Expected: "PM-…-B" / Received: "普通员工"`。**改回去再提交。**

这和 `list-error.spec.ts` 用 `page.route` 造 502 是同一个道理：
两种写法在正常情况下渲染结果完全相同，不造失败就等于没测。

### 四个把时间浪费掉的坑（都不报「你写错了」）

| 症状 | 真因 | 怎么写 |
|---|---|---|
| 整条测试超时，报错指向后面一句无辜的 `api.post` | `innerText()` / `textContent()` 对**不存在**的元素会死等满 30 秒 | 探「在不在」用 `count()`，它不等待：`(await loc.count()) > 0 ? await loc.innerText() : null` |
| 断言「元素找不到」，但那个 testid 明明在源码里 | 路由前缀写错（`/file` → 实际是 `/system/file`），页面渲染的是 404 壳子 | 新 spec 先去 `apps/web/src/routes/` 确认路径，别照页面目录名猜 |
| 文件名怎么都对不上 | `sys_file.name` 是**落盘名**（原名 + 随机后缀），`original_name` 才是用户看到的 | 界面显示的、去重认的都是 `original_name` |
| 整条测试超时，红在一句其实早已满足的 poll / 断言上（重试也红） | 多账号流程每次整页加载在忙的 CI 上要 3.5～4.5 秒，30 秒被前面的步骤吃光；服务端日志里那一步的请求早就成功了（#199：`workflow.spec.ts` 通过时也要 20～26 秒） | 这类文件 `beforeEach(() => test.slow())`；查这种红先对服务端日志的时间线，别先怀疑那一步的逻辑 |
| 隔离跑绿、全量跑红，报「列表容器找不到」 | 列表容器（`file-list` 之类）**只在非空时渲染**，空态是另一个分支；隔离跑时库里恰好有上一轮的残留数据 | 造数据**之前**只等一直存在的东西（工具条按钮 / `page-title`），列表容器留到造完再断言 |

### 现在测了什么 / 没测什么

逐个 spec 的覆盖表在 [`tests/` 子分册](tests/AGENTS.md)（改 spec 时自动加载）。

### 🔴 键盘拖拽（dnd-kit）：脚本连按的方向键会被吞掉

`@dnd-kit/core` 的 `KeyboardSensor` 在空格「拿起」之后，是在 **`setTimeout` 里**才开始监听方向键的
（`KeyboardSensor.attach()`）。`keyboard.press("Space")` 紧跟 `press("ArrowDown")`，方向键可能比监听器先到 ——
被静静吞掉，拖拽什么都没发生，测试红在下一句断言上，报错和拖拽无关。

**实测**：`data-io.spec.ts` 的列顺序那条，PR 上的 CI 绿、合进 main 后的那次 CI 首跑 + 重试都红；本地连跑、
CPU 降速 6 倍各跑 4 次都复现不出来。人按不了这么快，所以这是测试的时序，不是功能的 bug。

**写法**：先等「拿起来了」（拖着的手柄上有 `aria-pressed="true"`），再按方向键、隔一会儿看那一行的 `transform`
真的动了（没动就再按一次），最后才放下。不要靠 `waitForTimeout` 猜一个够用的毫秒数。

同一个物种：`tour.spec.ts` 点完「下一步」立刻 `textContent()` 读 driver.js 气泡的标题 —— 它要过渡一会儿才换内容，
CI 上读成了两个「侧边栏」（首跑 + 重试都红，本地一直绿）。**读之前先等一个会变的东西变到位**（这里是进度
`2 / 6`），`textContent()` / `innerText()` 这类不重试的读法前面都要有这么一句。

🔴 **「关不掉」的浮层断言 `data-open`，不要断言 `toBeVisible()`。** `notice-phase2.spec.ts` 第一版写的是按 Esc 之后 `expect(popup).toBeVisible()` —— 变异成「Esc 能关」之后**这句照样过**：关掉之后还有一段退场动画，那段时间里它就是看得见的。用例最后是红了，但红在后面一句不相干的 `click` 超时上。改成 `toHaveAttribute("data-open", "")`（Base UI 关的那一刻就摘掉）之后，同一个变异红在 Esc 那一句。

### 🔴 CI 的 E2E 跑在 SQL Server 上：并行 spec 建 / 删用户会互相死锁

**症状**：PR #191 第一次 CI，`notice-phase2.spec.ts` 整组 8 条 0ms 失败 / 跳过，报错是 `beforeAll` 里
`POST /sys/users` 500 —— `Transaction … was deadlocked … chosen as the deadlock victim. Rerun the transaction. (1205)`。
本地一直绿：本地 E2E 用的是 PostgreSQL（私有库），**CI 那个 job 只有 SQL Server**（RCSI 关着，读也加共享锁）。

**根因**：同一时间窗口里另一个 spec 在 `afterAll` 删用户（`DELETE /sys/users/{pk}` → 删 `sys_user_role`），
两边各拿着对方要的锁。服务端日志里两次死锁都在用户的建 / 删之间，每个请求 4～5 秒（CI 机器那时很忙）。
和公告代码无关 —— 是「几个 spec 并行造 / 拆账号」这件事本身，新 spec 一次建 7 个账号把概率推高了。

**修法**：`fixtures/base.ts` 的接口客户端（`api` fixture / `createApiClient`）遇到 500 + `(1205)` 重发，最多 3 次、退避递增。
牺牲者的整个事务已经回滚，重发 POST 不会多建；页面自己的请求不走这里，照旧原样暴露。
别的 500 不重试 —— 那会把真 bug 盖住。

🔴 **页面自己发的写请求没人重发，而且「赢家」也会被拖慢 —— 这两件事合起来让重试必然再挂（#455）。**
`user-import.spec.ts` 首跑：导入提交和别的 spec 收尾的 `DELETE /sys/users/{pk}` 互锁，对面当了牺牲者，
提交**被挡 4.4 秒后成功**，但 `import-result` 的默认 5 秒超时先到 → 红在提交之后；收尾写在用例最后一行没跑到，
人留在库里。重试换了用户名、手机号却是写死的 `13800138001` → 预览「可导入 2 行 / 有问题 4 行」→ 再红。
修法三件一起：等页面写请求结果的那句给宽超时（`COMMIT_TIMEOUT` + `test.slow()`）· 收尾放 `finally`、自己吞错 ·
**每个带唯一约束的字段**（不只是用户名）都带时间戳。实测：首跑在提交后人为抛错 + `--retries=1`，
旧用例重试红在「可导入 3 行」（报错原文和 CI 一字不差），新用例重试通过。

### 导入类用例的 xlsx 现造，不提交固件

`e2e/utils/xlsx.ts` 里有一个最小 xlsx 生成器（单表 + 内联字符串 + 数字格）。

- 🔴 **不提交 .xlsx 固件**：表里的 `dept_code` / `role_codes` 必须是这套库里**真实
  存在**的编码，而 `fba_test` 的种子会变（现在还混着历次 E2E 留下的 `PROBE20` /
  `E2EDPR_*`）。写死编码的坏处不只是「种子一改就红」，更糟的是**也可能不红** ——
  编码恰好还在，但已经不是当初那条数据了。所以编码从接口现读、表格现造
- ⚠️ **zip 是手写的 STORE，不引 jszip。** 试过 jszip：它是 CJS，在 Playwright 的
  TS 加载器下当场 `Unexpected module status 3`（CJS/ESM 互操作）。而这里要的只是
  「把 5 个 XML 打成一个包」，STORE 模式几十行就够，xlsx 读取器一律接受
- ⚠️ 数字单元格要能造得出来 —— 「Excel 里直接打的手机号是数字」正是解析层要归一的
  那个形状（裸 `str()` 会得到 `'13800138001.0'`），用例造不出这个形状就测不到它

## web-first 断言漏 `await` 有闸门了（`pnpm arch:check`）

`expect(locator).toBeVisible()` 返回 promise。漏了 `await`，这条断言
**压根不执行** —— 测试照旧绿，而它什么都没验。这是 Playwright 最经典的静默
失效，比选择器写错更难发现（选择器错了至少会超时报错，漏 await 连报错都没有）。

⚠️ **eslint 在这个仓库里管不了它。** `@typescript-eslint/no-floating-promises`
需要 type-aware linting（`projectService` / `parserOptions.project`），
而 `apps/web/eslint.config.js` 没配 —— 开它要付整仓 lint 的时间代价。
所以做成了 `arch:check` 里的静态检查，覆盖的正是这一个形状。

实测基线：**128 处 web-first 断言，0 处漏 `await`**。这条守的是「保持 0」。

两个方向都反向验证过：拿掉一处 `await` → 报 `unawaited-assertion`；
把 `e2e/tests` 挪走 → 报 `e2e-scanner-broken`（扫不到断言时
「没有漏 await」天然成立，所以要先断言「有」）。

## ⚠️ 有一条 E2E 是**休眠**的（数据不在就跳过）

`scheduler.spec.ts` 的「执行记录」那条：

```ts
if ((await first.count()) === 0) {
  test.skip(true, "fba_test 里还没有执行记录（需要跑过一次 worker）")
```

**实测这条分支永远成立** —— `fba_test` 的 `task_result` 是 0 行：种子里只有
`task_scheduler`，执行记录是 celery 写的、没有创建接口，而 `global-setup.ts`
只能走 HTTP 造数据。于是它下面那几行断言**一次都没执行过**，
而跳过在报告里长得像通过。

好在那个 bug 没失守，后端覆盖着（把 CRUD 绑成 `Task` 一打，
`test_scheduler_api.py` 的 4 条 + `test_result_columns.py` 的 1 条会红）。
留着这一条是为了「有 worker 跑过的环境里顺手多验一层 UI」。

判据：**「数据不在就跳过」的 E2E，先量一遍那个条件在 CI 环境里是不是恒成立。**
恒成立的话它就不是测试，是一行注释 —— 那么真正的防线必须在别处，
而且要写清楚在哪（否则下一个人会以为这里守着）。

### 🔴 「今天 / 本月 / 今年」的期望值按显示时区算，不能用测试进程的 `new Date()`（#474 之后）

**症状**：`date-picker.spec.ts` 白天全绿，UTC 16:00 之后（北京已是第二天）四条一起红 ——「Expected: "Nov" / Received: "Dec"」「Expected: "2026-11-30" / Received: "2026-12-01"」，看着像组件取错了日子。
**根因**：#474 之后组件的「今天」按账号的**显示时区**取（种子里 admin 是 Asia/Shanghai），而 CI 机器是 UTC，用例拿运行器本地的 `new Date()` 算期望。两边只在一天的一部分时间里是同一天。
**修法**：整份文件拦 `/me` 把显示时区钉成固定值（`pinDisplayTimeZone`），期望值用 `Intl.DateTimeFormat({ timeZone })` 按同一个时区算（`wallIn`）；不依赖账号设置，也不依赖跑测试的机器。同一次还修了两处：「往后翻 13 个月 = 明年」在 12 月不成立（会落到后年 1 月），以及沙箱 TimePicker 是 `minuteStep={5}`，「此刻」向下吸附，最多慢 4 分钟，容差不能写 ≤ 2。
**实测证据**（2026-12-01 北京上午）：`TZ=Pacific/Pago_Pago` 跑运行器（那边还是 11-30，等价于 CI 的 UTC 深夜），旧用例 5 条红、报错和 CI 一致；新用例在 `Pacific/Pago_Pago` / `Asia/Shanghai` 两个运行器时区下都是 19 条全过。把 TimePicker「此刻」改回读浏览器钟点，「钟点」那条报差 58 分钟，红。
