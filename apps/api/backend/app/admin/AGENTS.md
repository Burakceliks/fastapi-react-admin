# backend/app/admin —— 后台管理模块

> 这份文件是 [`apps/api/AGENTS.md`](../../../AGENTS.md) 的**子分册**，Claude Code 读到本目录下的文件时才加载。
> 跨模块的硬纪律仍然只在根 `CLAUDE.md` 里有一份。

## 插件名不能直接拼到目录后面（#316）

🔴 **超管下载 `GET /sys/plugins/%2e%2e` 原来会返回整个 backend 的 ZIP**，包含配置和私有上传文件；
开发环境的同名卸载入口还会把父目录当作插件删除。URL 编码后的点段会被路由解码，客户端规范化不能代替服务端校验。
下载、卸载和状态变更统一在 service 入口校验名字、解析后的直接父目录与真实包名，并确认目录含 `__init__.py`。
解析路径也要拒绝符号链接 / junction 别名，避免借别名越界或绕过必需插件名称保护；仅检查字符串不够。

**实测证据**：`tests/api_v1/test_plugin.py`，真实 SQL Server / Redis + 临时插件目录。修前编码父目录下载返回 200；
修后 52 条覆盖三种入口、编码路径、Windows 路径、目录链接、正常下载 / 备份卸载 / 状态切换与必需插件拒绝。
ego 浏览器在修复实例上登录后点击下载 `email.zip`，17 个归档成员全部位于 `email/`，刷新后列表仍正常。
卸载只在临时目录做接口回归，未从浏览器卸载仓库中的真实插件。

## 🔴 插件装 / 停：当时没事，下次重启起不来（#395）

五条同一个形状 —— 操作当场返回成功，坏在**下一次启动**，而那时已经没有界面能恢复：

| 症状 | 根因 | 修法 |
|---|---|---|
| 装依赖失败后重装报「已安装」，重启时再装一遍照样失败、进程起不来 | 顺序是解压 → 追加 .env → 装依赖，后两步失败不回滚；`_prepare_plugins()` 对每个插件同步 `install_requirements()` 且不 try | `installer._finish_install`：失败就恢复 .env 快照、删目录，抛带原因的 `ServerError`；启动走 `install_requirements_on_startup`，失败记 error 日志、继续启动 |
| requirements 里写 `-r` / `--index-url` / `-e .` / `git+…` / 行尾注释 / `--hash` 的插件让后端起不来 | `_requirements_installed` 逐行 `Requirement()`，解析不了就抛 `PluginInstallError`，启动时每个插件都跑 | 选项行跳过、注释和 `--hash` 剥掉；剩下认不出的返回「没装齐」交给 pip。`check_call` 补了 `timeout`（原来 `TimeoutExpired` 分支是死代码，pip 卡住一直占着安装锁） |
| 停用 `dict` 后字典接口当场全挂（每条都「插件 dict 未启用」），重启也不恢复 | `uninstall` 拒绝必需插件，`update_status` 没这道；`check_required_plugins` 只查装没装 | `update_status` 拒绝；启动时 `parse_plugin_config` → `_normalize_plugin_status` 把被标成停用的必需插件**写回 Redis 为启用**（兜住拦之前就停掉的） |
| 停用 `notification` 当时正常，下次重启 `PluginConfigError: … notification 不存在` | `update_status` 不看 `depends_on`；`resolve_plugin_order` 只拿已启用的插件建图 | 停用前查有没有**已启用**的插件依赖它、启用前查依赖是否启用；启动时 `_normalize_plugin_status` 把依赖了已停用插件的（连带传递）**写回 Redis 为停用**，`drop_disabled_dependents` 再兜一层。依赖**没装**照旧报错；卸载被别的已安装插件依赖的插件同样拒绝（不管依赖方启没启用） |
| 重装 `ai` 后已存的供应商密钥全部解不开 | `_append_env_example` 把整份 `.env.example` 接到末尾，重复键以最后一个为准（`AI_ENCRYPT_SECRET_KEY=''` 盖掉真值） | 只追加 `.env` 里还没有的键 |

另有一条只在 dev + 超管下成立的：插件名取自上传文件名 / 仓库名，叫 `status.zip` 的包解压成插件目录下的 `status` 包，
包目录优先于同名的 `status.py` 模块，下次启动 `ImportError`。现在 `_check_plugin_name` 拒绝和 `plugin/*.py` 重名的名字。

**实测证据**（2026-11-21，PostgreSQL / Redis 私有库）：`tests/api_v1/test_plugin_lifecycle.py` 16 条。先写测试、撤掉修复跑一遍：
16 条全红 —— 装依赖失败抛的是裸 `PluginInstallError`（不是带原因的业务错误）；6 种 requirements 写法各自 `PluginInstallError: 依赖 … 格式错误`；
停用必需插件 / 停用被依赖插件都是 `code 200`；被标停用的必需插件 `get_enabled_plugins` 返回 `set()`；名为 `status` 的 zip 直接走到了
`uv pip install`；重装后 `.env` 是 `REAL_SECRET=keep-me\nREAL_SECRET=''\n…`，pydantic-settings 读出空串。
⚠️ 测试里直接调 `installer.install_*` 要走 `client.portal.call`：它用的是全局 `redis_client`（绑在 TestClient 的事件循环上），
`asyncio.run` 会撞「attached to a different loop」，分布式安装锁（`fba:reload_lock`）还会留在 Redis 里，实测下一次跑整组卡住超过 2 分钟，
`DEL fba:reload_lock` 之后恢复。
**没验过**：真实 `fba add` / 插件页上传一个依赖装不上的包、真重启一次进程看日志。

🔴 **启动兜底要改 Redis 里的状态，不能只改 `get_enabled_plugins()` 的返回值**（评审跟进）。第一版只在 hooks 那条路上兜：
`build_final_router` 给**所有已安装**插件挂路由，每条路由过 `PluginStatusChecker`、读的是 Redis —— 被标停用的必需插件日志说「已按启用加载」，
接口照样报「未启用」；依赖了已停用插件的，hooks 跳过了、接口却照样放行（半个插件在线）。另两处同一轮补的：git 安装的「已安装」检查挪进
分布式锁里（原来在锁外，排队期间别人装好的同名插件会被这次「克隆失败」的清理删掉）；`.env` 跳过已有键时连它上面那段注释一起跳过；
requirements 先接 `\` 续行（不接的话锁哈希的写法每次启动都跑 pip）；启动装依赖接住所有异常（PATH 上没 `uv` 是 `FileNotFoundError`）。
**实测证据**：`test_plugin_lifecycle.py` 新增 7 条，撤掉修复跑一遍 7 条全红 —— 必需插件 Redis 里仍是 `'0'`；依赖方状态 `['0','1','1','1']`；
git 那条抛 `ServerError` 且目录被删；卸载被依赖的插件 `code 200`；续行那条 `False`；`FileNotFoundError` 冲出来；`.env` 末尾留着「# 真密钥」。

## 用户快照：刷新身份查询与提交后清理（#313）

🔴 **受限用户带有效 Bearer 调 `/auth/refresh`，会误报「账号已停用」并撤销会话。**
中间件已设置数据范围上下文，而 `refresh_token` 的 `user_dao.get` 会应用范围过滤；
STAFF 这类「启用过滤、没有规则」的用户连自己也查不到。认证身份查询必须在调用点包
`bypass_data_scope()`，保留 DAO 在用户详情等展示路径上的过滤。

🔴 **降权接口返回成功，旧超管 / staff 权限仍可能在 Redis 快照里存活 30 分钟。**
`user_service` 在写事务里直接删快照，并发请求可把提交前的旧行重新缓存。各用户编辑入口
统一传入 `BackgroundTasks`、调用 `user_cache_manager.clear`；`CurrentSessionTransaction` 的
`scope='function'` 保证先提交，再执行成功响应上的后台清理，回滚时不清。

**实测证据**：`tests/api_v1/test_user_snapshot.py`，真实 SQL Server + Redis：修复前带 Bearer 刷新为
401 `reason=disabled`；在提交前暂停写请求、让另一请求回填旧权限，提交后超管 / staff 仍为 True；
回滚昵称编辑也会提前删快照。修复后上述场景通过。测试先读出旧行、再延迟 Redis 回填，不依赖 SQL Server
是否开启 `READ_COMMITTED_SNAPSHOT`，也不靠 sleep 碰运气。

## 批量建号：不要循环调 `user_service.create()`

`crud_user.add()` 每建一个用户都跑一次 `bcrypt.gensalt()` + `get_hash_password()`，
而那是**同步**调用。实测（8 核）：

| 做法 | 87 行 |
|---|---|
| 串行（= 循环调 `create()`） | **16.75 s** |
| 线程池 4 / 8 并发 | 4.31 s / 2.32 s（bcrypt 会释放 GIL，实测 7.2×） |
| 整批共用一次 hash | **0.19 s** |

🔴 **16.7 秒不是「这个请求慢」，是整个事件循环被占住** —— 所有人的所有请求
一起停 16.7 秒，而日志里只会看到一片莫名其妙的慢请求，没有一条指向 bcrypt。
`crud_user.bulk_add()` 整批只算一次 hash。

⚠️ 代价是这批用户在库里是**同一个 hash + 同一个 salt**。他们本来就共用同一个
默认密码，所以泄露的信息只有「这几个人密码相同」，而那本来就是真的；
任何人改一次密码，`reset_password()` 会重新 `gensalt()`。

## 用户批量导入（`POST /sys/users/import/{preview,commit}`）

两阶段：预览只校验不落库 + 一个存 Redis 的短期 token；提交带 token、允许部分成功。
现在是通用导入框架的一个资源（定义在 `app/admin/dataio.py` 的 `USER_IMPORT`），框架那一层的坑
（令牌、文件内重复、提交前重新校验、错误报告）见 [`common/dataio` 分册](../../common/dataio/AGENTS.md)；
下面只记**建号**这一侧独有的。
解析走 [`utils/excel_ops.py`](#上传的表格一律过-utilsexcel_opspy不要自己-load_workbook)。

- 🔴 **明文密码在整条链路上一次都不出现**：模板里没有密码列（一律用系统默认
  密码 `USER_IMPORT_DEFAULT_PASSWORD`），请求、响应、Redis 里也都没有。
  理由是 `opera_log_middleware` 会把 JSON 响应体写进 `sys_opera_log.response_body`
  —— 把生成的密码放进响应 = 永久写进日志表，而那张表有自己的查看权限
- 🔴 **默认密码放 `.env` 不放 `sys_config`**。那张表在库里是明文；#283 之前 `PUT /sys/configs` 的请求体
  还原样进操作日志（现在键名像密钥的行会打码，见 [`middleware` 分册](../../middleware/AGENTS.md)）
- 🔴 **默认密码必须自己过 `validate_password_strength()`**。`123456` 过不了
  （`is_has_letter`）。不校验的失败是**延迟且分裂**的：导入成功、用户能登录，
  但他改密码时被「必须含字母」挡住，两件事看不出是同一个原因。空串 = 功能关闭，
  **不给内置兜底值**（内置值会跟着仓库公开，而每套部署都会照抄）
- 🔴 **重复要查两个维度**。库里没有、文件里有两行同名时，逐行对着库查**全都通过**，
  然后在提交阶段撞唯一约束 —— 而那时第一行已经落库了
- 🔴 **提交前先删 token**。不删的话重放一次就是重复建号：第二次撞唯一约束报
  「导入失败」，而库里已经多了第一批人
- ⚠️ **导入路由必须声明在 `GET /{pk}` 之前**。现在是两段路径（`/import/xxx`）撞不上，
  但以后加一条**一段**的放在后面就会被吞掉，表现是 `422 pk 不是合法整数`，
  看着像参数写错了
- ⚠️ **没有强制首次改密的机制**。`last_password_changed_time` 建号时就是当下，
  所以导入的账号在 `USER_PASSWORD_EXPIRY_DAYS`（默认 365 天）内不会被要求改掉默认密码

## 手机号：唯一约束 + 「本人验证过」才算数（issue #168）

`sys_user.phone` 有唯一约束 `uk_sys_user_phone_deleted`（形状同 email：`(phone, deleted)`，SQL Server 走筛选唯一索引让 NULL 互不冲突），
所以**三条管理员写路径都要先查重**：`user_service.create` / `update`（`user_dao.check_phone`，豁免数据范围的理由同 `check_email`）、
批量导入（`dataio._user_validate` 文件内 + 库内两维，同邮箱）。漏一条的表现是 IntegrityError → 500，而不是干净的 409。

🔴 **`phone_verified_time` 为空 = 管理员录入 / 导入的，没经过本人验证 —— 这种号不能用来登录。** 打错一位，号码的主人就能登进别人的账号。
只有本人在个人中心用验证码绑定（`PUT /sys/users/me/phone`）才写这个时间；**管理员改了号码就清掉它**（`user_service.update` 里
`'phone' in obj.model_fields_set and obj.phone != user.phone` 那一句），否则「验证」会跟着一个换过的号继续算数。
⚠️ 判据要看 `model_fields_set`：`UpdateUserParam.phone` 可选、落库 `exclude_unset`，请求体不带 phone 时号码原样不动，
只比 `obj.phone != user.phone` 会把验证静默清掉（号没变、手机登录失效，界面上看不出）。

🔴 登录参数里的短信验证码字段叫 `captcha`，不叫 `code`：`captcha` 在 `OPERA_LOG_REDACT_KEYS` 里，`code` 是字典 / 部门编码的通用键名，不能整个脱。

**实测证据**：`tests/api_v1/test_user_phone_unique.py` —— 新建 / 编辑撞号 409、空号互不冲突、管理员改号后 `phone_verified_time` 变空、
导入文件内两行同号第二行红 + 库里已有的号那一行红。迁移 `aa000000userphone` 在开发库 up → down → up 验过，加约束前先查重、有重复就报出是哪几个号。

## 手机验证码登录（`auth_service.send_phone_captcha` / `phone_login`，issue #168 第二步）

两个匿名接口 `/auth/phone/captcha` · `/auth/phone/login`（都在 `TOKEN_REQUEST_PATH_EXCLUDE`，精确匹配）。
只认 `phone_verified_time` 非空的号（上一节）。

🔴 **发码接口对「没注册 / 没验证 / 验证过」三种号的表现必须一致，只有第三种真发。** 一致的维度有四个，漏哪个都是一张号码核对器：

| 维度 | 怎么做到一致 |
|---|---|
| 状态码 / 文案 | 不发的那两种也返回 200「成功」 |
| 冷却 / 日上限 | 短信插件自己的防护只作用在真发了的号上，没注册的号永远不会「太频繁」→ 在决定发不发**之前**先用 `_PHONE_GUARD`（一段 Lua）按 `captcha` 模板同样的口径记一笔 |
| 耗时 | 真发要等厂商几百毫秒，不发的那条随机睡 0.3～0.8 秒 |
| 图形验证码 | 开着时两种号都要过（否则这个匿名接口就是免费的短信轰炸入口） |
| 厂商侧失败 | 只有真发的号会撞上厂商超时 / 没配置 / 熔断，照抛 502 就是故障期间的核对器 → 吞成 200 + error 日志，冷却不退。插件判的「太频繁」放行（和 `_PHONE_GUARD` 同一句 400；刚绑完号就来登录是常见流程，吞掉要白等 5 分钟）。绑定那条路不吞（已登录，硬纪律 9） |

🔴 **图形验证码比对之前就消费，答错也作废（#229）。** `_verify_graphical_captcha` 原来只在答对时删 key，同一张图在 5 分钟里
能反复猜，每次只花一次登录限流的配额 —— 而它也是上面这个匿名发码接口的那道门。前端答错后本来就换图（`shouldReloadCaptcha`）。
**实测证据**：`tests/test_captcha_consume.py`（字典打桩 Redis）；把删除挪回比对之后，「答错后再答对只能拿到已过期」那条红。

登录接口：没注册 / 没验证 / 码错 / 码过期一律「手机号或验证码有误」+ 403；锁定原因**码对了才说**（同 `user_verify` 的顺序）。
IP 锁定、停用 / 锁定判定、密码过期、成败计数、登录日志逐条照 `user_verify` 做，验证码替代的只是「密码对不对」那一步；
开会话那段抽成了 `_open_session`，两种登录共用。登录日志里对不上账号的那次记**掩码号**，不留明文号码表。

**实测证据**：`plugin/sms/tests/test_phone_login.py` —— 没注册的号 200 且 Redis 无码且耗时 ≥ 250ms；
没注册 / 没验证两种号第二次都是同一句 400；码错 / 没注册 / 管理员录的号拿着对的码三者 403 同文案；对的码开会话一次、cookie 下发、第二次 403。

## 已经删掉的东西，不要照上游加回来

`sys_menu` 的两列已从**模型、DTO、种子 SQL 和数据库**里彻底删除：

| 列 | 上游的用途 | 为什么这里不需要 |
|---|---|---|
| `component` | Vue 运行时动态路由的组件路径 | 前端是编译期文件路由，`page-registry.tsx` 按 routeId 挂载 |
| `cache` | Vben `<KeepAlive>` 的 per-page 开关 | `TabOutlet` 用 `<Activity>` 一律保活，没有 per-page 概念 |

侧边栏也不再下发 `meta.keepAlive`（`utils/build_tree.py`）。

> 想给某一页关掉保活时**不要复活这个字段**，直接在 `TabOutlet` 里判断。
> 另外记住 `update` 走 `model_dump(exclude_unset=True)`：前端不传的字段不会被写 ——
> 这条在「前端删字段」时是好事（不会静默重置老数据），但要归一老值就得显式传一次。

## 二次验证（MFA，#181）：TOTP 动态码 + 一次性恢复码

`utils/totp.py`（RFC 6238，SHA1 / 30 秒 / 6 位，自己实现、不引依赖）· `service/mfa_service.py` · 表 `sys_user_mfa`（迁移 `ad000000usermfa`）。
三条登录路径（密码 / 手机验证码 / 第三方）在「身份确认」之后、「开会话」之前过 `mfa_service.gate()`：需要第二步就返回
`MfaChallenge`（Redis 一次性令牌，5 分钟，最多试 5 次），**不开会话、不下发 refresh cookie、不记成功日志**。

- 🔴 **「密码对了」不再清零失败计数**（`user_verify` 里那一句挪到了 `mark_login_success`，真正放行时才调）。原来密码一对就清零：
  有密码的人每登一次试 5 次动态码、登完又清零，等于可以无限试 6 位数。动态码错算进同一个账号的失败计数，满了按密码错的规则锁定
- 🔴 **同一个时间片的码只能用一次**（RFC 6238 5.2，`sys_user_mfa.last_step`）。不记的话被人从肩后看到的那 6 位数在 30～90 秒内还能再登一次
- 🔴 **绑定要扫完码再输一次码才算开启**：密钥先放 Redis，确认了才落库。只扫不确认就算开启的话，认证器没存上就把自己锁在外面
- 🔴 **Swagger 调试口拒绝 MFA 账号**（HTTP Basic 做不了第二步；这个口只在非 prod 注册）
- 🔴 **字段名都起成专用的**（`otp` / `totp_secret` / `otpauth_uri` / `recovery_codes` / `mfa_token`）并进了 `OPERA_LOG_REDACT_KEYS`：
  叫 `code` / `secret` 的话脱不掉（`code` 是部门 / 字典编码的通用键）
- 强制策略 `LOGIN_MFA_ENFORCE`（off / superuser / all）在参数配置「登录策略」组。**`gate` 自己不加载登录配置**，三条登录路径各自
  `load_login_config` —— 测试要能把策略钉住（`no_captcha` 夹具顶掉的是 auth_service 里那个名字）
- 没配 `MFA_SECRET_KEY` 时：开不了（`setup` 报错说明原因）、写入侧不许把策略改成强制（`check_dynamic_dependency`）；
  策略已经是强制、密钥后来被拿掉的兜底是 `is_enforced` 返回 False + error 日志（fail-open —— fail-closed 的话被强制的人一个都登不进来）

### 🔴 参数配置的值校验原来挂在读写共用的基类上 —— 库里一个不合格的值就让整个列表 500

`plugin/config/schema/config.py` 的范围 / 固定取值检查原来写在 `ConfigSchemaBase` 上，而 `GetConfigDetail`（读列表的那个）也继承它。
库里只要有一个不合格的值（直接改库 / 范围后来收紧了 / 依赖运行时环境变量的检查不再成立），**参数配置列表 500，管理员连在界面上改回去都做不到**。
MFA 这条依赖检查第一次就踩到了：变异检验时 `all` 被真写进了 `fba_test`，下一轮整个配置列表 `ResponseValidationError`。
现在校验只挂在写入的三个参数模型上（`_WriteChecked`），读路径不校验；读取侧的回落在 `load_config` 里本来就有。

**实测证据**：`tests/test_totp.py`（RFC 6238 附录 B 的 SHA1 向量 6 组全对 + 重放 / 窗口 / 格式）· `tests/api_v1/test_mfa.py` 14 条 ·
`plugin/sms/tests/test_phone_login.py::test_two_factor_applies_to_phone_login_too` · E2E `mfa.spec.ts`。
变异各有测试变红：密码 / 手机登录不过 gate · 不防重放 · 恢复码不标记已用 · 密码对了就清零 · 失败不计入账号 · 被强制也能关 ·
没密钥也能改成强制 · Swagger 不拦 · 恢复码不脱敏 · 绑定令牌能拿来验证 · 读路径也校验 · 前端忽略挑战直接当登录成功（E2E）。
迁移 `ad000000usermfa`：PostgreSQL 在开发库副本上 up → down → up（表和参数行都在 / 都没 / 都在）；SQL Server 在 `fba_test` 上 down → up 两轮，主键 `sys.identity_columns` 0 行。**没验过**：第三方登录真走一遍（要 GitHub / Google 的回调）、
打包出来的桌面端、真机上的移动端（只过了 typecheck）。

## 个人偏好（`GET / PUT /sys/users/me/preferences/{key}`，#202）

表 `sys_user_preference`（迁移 `ah000000userpref`）：`(user_id, key)` 唯一，`value` 是 JSON **文本**（不用三方言各不相同的原生 JSON 类型）。
跟人走、不跟设备走的设置放这里（第一期只有工作台布局 `dashboard.layout`，前端见
[`pages/dashboard` 分册](../../../../../packages/platform/src/pages/dashboard/AGENTS.md)）；「这块屏幕上我想看到什么」那种仍在前端 localStorage。
路径里没有用户 ID —— 「读写别人的偏好」在契约上就不存在。没存过回 **200 + `value: null`**，不是 404。
键是格式白名单（小写 `命名空间.名字`），所以另有两道防滥用：值 ≤ 16 KB（UTF-8 字节）、每人 ≤ 32 个键。

- 🔴 **`json.dumps` 要 `allow_nan=False`。** 请求体是 Python `json.loads` 解析的，它**接受** `NaN` / `Infinity`。
  实测（关掉这道）：`PUT {"value": {"w": NaN}}` 回 **200**，库里存的是 `{"w":NaN}`（不是合法 JSON），
  PUT 的响应和之后的 GET 都是 `{"w": null}` —— 响应编码层把 NaN 换成了 null。**写进去的和读回来的不是同一份，没有任何报错**
- ⚠️ **大小按字节算，不按字符。** 6000 个汉字是 6000 个字符、18000 字节；按 `len(text)` 判就放进去了（变异实测：那条用例红）
- ⚠️ **测试收尾删这张表的行要走 Core，不能裸 `text()`**：`key` 在 SQL Server / MySQL 是保留字。
  实测：`text("DELETE FROM sys_user_preference WHERE key LIKE …")` 在 PostgreSQL 上全绿，换到 SQL Server
  20 条用例在 fixture 里一起 `ProgrammingError`；改成 `delete(UserPreference).where(...)` 三个方言都过
- ⚠️ 同一个人同一个键**第一次**被两个请求同时写，后到的那个撞唯一约束回 500（先查后写，三个方言的 upsert 语法各不相同）。
  真实用户只可能是两台设备同一瞬间第一次保存，接受。**E2E 撞上过**（2026-11-01）：`notice-reach.spec.ts` 是并行的，两个 worker 的
  `beforeAll` 同时给 zhoumin 第一次存布局，一个 `UniqueViolationError` → 500。造前置数据的地方再存一次就是更新（那个 spec 里重试了）

**实测证据**：`tests/api_v1/test_user_preference.py` 20 条（往返 + 整份覆盖 · 只能动自己的 · 未登录 401 · 9 个坏 key ·
5 种坏 JSON 且旧值不被覆盖 · 字节上限边界 · 键数上限）。变异各自当场红：放行 NaN · 按字符算大小 · 查询不带 `user_id` ·
去掉键数上限。迁移在三个方言的私有库上都是 `downgrade -1`（表没了）→ `upgrade head`（表回来）：PostgreSQL 16 /
SQL Server 2022（`sys.identity_columns` 对这张表 0 行）/ MySQL 8.4；之后在同一个库上跑这 20 条 + 迁移守卫 7 条，三个方言都全绿。

## 工作台「系统运行」三个接口（`/sys/dashboard/attention|services|visits`，#202）

`service/dashboard_service.py`。前端只在「系统运行」区用（见 [`pages/dashboard` 分册](../../../../../packages/platform/src/pages/dashboard/AGENTS.md)）。
一张卡片一个接口，守卫各自对齐：`services` 是 `DependsSuperUser`（同在线用户页），`visits` 要 `log:login:list`，
`attention` 只要登录、**逐条按权限过滤**（Webhook 停用 `open:webhook:list` · 定时任务失败 `task:scheduler:edit` · 登录失败突增 `log:login:list`）。

- 🔴 **「哪一天」按查看人的显示时区切**（`visits?tz=`）：按服务端时区切，人在别的时区时柱子整体错一天，不报错（同 i18n 分册 `dateKey` 那条）
- 🔴 **只提醒自动停用的 Webhook**（`disabled_reason == 'auto'`）：手动停的是人自己关的
- 🔴 **在线会话数不算 swagger 调试口的会话**（同在线用户页）。第一版测试只断言「三端加起来等于 total」，把过滤去掉照样绿 ——
  `token_headers` 本身就是一个 swagger 会话，现在拿 `/monitors/sessions` 的条数对总数，变异当场红
- 🔴 **权限判据走 `rbac.user_has_perm`**（和接口上的 `RequestPermission` 同一份）。第一版自己收集权限码：
  权限码白名单（`RBAC_ROLE_MENU_EXCLUDE`）里的码它看不到，casbin 模式下它照样按菜单算 —— 两种情形下结论都和真正的接口守卫对不上
- 🔴 **被删应用下的端点不提醒**：应用是逻辑删除、端点还在表里，不过滤的话「严重」永远清不掉，「去处理」点进去 404。
  join `OpenApp` 且 `deleted == 0`，同投递侧的 `crud_webhook.subscribers`
- **「今天登录失败偏多」的「今天」也按查看人的时区切**（`attention?tz=`），和同一屏的柱状图同一种切法；条目里带 `day` 说是哪一天
- **失败任务的最后一行报错一条窗口函数查完**（`row_number() over (partition by name order by date_done desc, id desc)`），原来逐个任务查（N+1）。
  按 id 取「最后一条」不对：最新的那次不一定 id 最大（测试里先插最新的）
- ⚠️ **测试在共享库里垫数据要垫到「一定是我」**：「失败最多的 IP」那条原来只垫刚好够触发突增的条数，库里今天已经有别的 IP 失败了 6 次时
  （截图用的私有库）`top_ip` 就成了别人。现在至少垫到比今天已有失败的总数还多一条

**实测证据**：`tests/api_v1/test_dashboard_ops.py` 10 条 + 审批那边的 `plugin/workflow/tests/test_dashboard_feeds.py` 12 条，
2026-11-01 在 PostgreSQL 16 / SQL Server 2022 / MySQL 8.4 三个私有库上都全绿（连同个人偏好 20 条；窗口函数三个方言都认）。
变异各自当场红：任务失败不按权限过滤 · 手动停用的也提醒 · 按服务端时区切天 · 会话数算上 swagger（加了上面那句断言之后）·
被删应用下的端点照样提醒 · 报错逐个任务查（数查询条数）· 报错按 id 取最新 · 登录失败按服务端时区算「今天」· 自己收集权限码。

## 登录日志里的安全事件：账号被锁 · IP 被锁 · 被强制下线（#273）

`sys_login_log.event`（`common/enums.py: LoginLogEvent`）：`login` 一次登录尝试 · `locked` · `ip_locked` · `kicked`。
后三种不是登录动作，`status` 记 0。

| 原来的样子 | 现在 |
|---|---|
| 账号被锁那一刻只是某次失败尝试的文案碰巧写着「账号已被锁定」，筛不出来 | `handle_login_failure` 第一次设锁时记一行 `locked`（锁到几点、哪个 IP 在试）。锁住之后不再累加，也不再记 |
| 🔴 IP 被锁**完全看不出来**：对方收到的是「用户名或密码有误」（刻意不给攻击者反馈），日志文案也是这句 | 跨过阈值的那一次记一行 `ip_locked`（`==` 不是 `>=`）。对方看到的不变 |
| 管理员踢人：操作日志里只有会话编号；改密码 / 停用连带撤销的会话**什么都没记** | 在会话层唯一的撤销入口 `session_store.revoke` 挂回调（`on_session_revoked`），登录日志服务登记 `record_forced_logout`：踢人 / 改密码 / 停用都记，以后新加的撤销路径自动记上；自己登出、被同浏览器新登录挤掉、空闲 / 到期不算 |

- 🔴 **被踢那一行记的是被踢那个会话的 IP / 浏览器**（撤销之前先 `HGETALL` 会话），不是点按钮的管理员的。说明里写谁干的（`ctx.user_id`；就是本人时写「本人」，没有请求上下文时写「系统」）
- 🔴 **记这一行时不能另开会话读 `sys_user`**（`record_event` 只收调用方给的 uuid / 用户名）。
  **症状**：PR 第一版 CI 上「pytest · SQL Server」和「playwright · E2E」都跑满 20 分钟被取消，PostgreSQL 那个 job 5 分半全绿。
  **根因**：改密码 / 停用 / 删除是先 UPDATE 用户那一行、再撤销会话（→ 回调），请求的事务要等回调返回才提交；回调另开会话读那一行，
  SQL Server（RCSI 关着，读要加共享锁）上就排在请求的排他锁后面 —— 两边互等，而一边在应用层，数据库的死锁检测看不见，请求永远挂着。
  **修法**：被踢的人取会话里的快照（`session_meta` 多存一个 `uuid`；升级前登录的会话没有，那几天记随机的），
  点按钮的人取请求上下文（JWT 认证时放进 `ctx.username`），锁定那条用调用方自己的会话读。
  **实测证据**（2026-11-09，本机 SQL Server 私有库）：修之前 `test_login_events.py` 卡住，`sys.dm_exec_requests` 里回调那条
  `SELECT sys_user.uuid, sys_user.username` 在 `LCK_M_S` 上等改密码那个会话（它最后一句是 `UPDATE sys_user SET last_password_changed_time`）；
  修后 6 条 6.4 秒。守卫不靠「挂没挂」（PostgreSQL 不挂）：`test_a_password_reset_records_every_session_it_ended` 记下每条语句和提交，
  断言请求 UPDATE 用户行之后、提交之前没有别的连接碰 `sys_user` —— 把操作人改回查库，PostgreSQL 上当场红。
  ⚠️ 以后往 `on_session_revoked` 上挂新回调，同一条：**它跑在调用方的事务中间**，别另开会话读调用方可能刚改过的行
- 🔴 **数登录的地方只数 `login`**：工作台的「登录次数 / 失败」和「今天登录失败偏多」都过滤了。不过滤的话踢一次人就多一次「登录失败」
- 记录写不进去只记日志、不往外抛：拒绝登录、踢人这两件事本身不能因为记不下来而失败
- 解锁是到期自动的（没有手动解锁），锁到几点写在锁定那一行里；「用恢复码登录」还没做
- ⚠️ **swagger 调试口（`/auth/login/swagger`）不写登录日志。** 测试第一版用它造失败尝试，这个人名下只有「被锁」一行，
  筛不筛都是一行 —— pytest 和 E2E 都改成走真登录接口后，去掉筛选当场红（`Expected: 1, Received: 7`）
- ⚠️ **别的测试收尾时撤销同一个临时账号的会话（`EndReason.disabled`），本身就会记成「被强制下线」**。单跑本文件全绿、
  和 `test_session.py` 一起跑就多出 26 行 —— 断言一律限定在本条测试开始之后，而且精确到微秒（按秒截的话上一条的收尾落在同一秒里就混进来）

**实测证据**：`tests/api_v1/test_login_events.py` 6 条（经接口按 `event` 读回；改密码那条兼守上面的锁窗口）+ E2E `login-events.spec.ts`。
变异 8 处各打红：锁定不记 · IP 锁定不记 · 撤销不登记回调 · 被踢那行记管理员的 IP · 什么原因下线都记 · 工作台不按事件过滤 ·
接口不透传 `event` · 撤销之前不取会话字段。前端：查询区去掉「事件」→ E2E 红；路由 schema 去掉 `event` **不红**，是等价变异
（叶子路由的 search 会合并根上没校验的那一份，见 `packages/ui` 分册「列顺序」那条）。迁移 `ao000000loginevent`（原 `an000000loginevent`，#271 先合后改接）：已有行回填 `login`、
库上不留 DEFAULT，`test_model_matches_migrations` 对升级上来的库通过。

## 🔴 邮箱验证码必须绑定用户和目标邮箱（#303）

**症状**：邮箱 A 收到的验证码能把账号绑定到邮箱 B，同 IP 的用户也共用同一份码。
**根因**：邮件验证码只按 IP 存，校验不检查用户和目标邮箱。
**修法**：按用户 ID + 校验后的目标邮箱哈希存，Lua 原子校验消费、最多猜 5 次；SMTP 成功才发布新码，失败重发保留旧码。
**实测证据**（2026-11-12，SQL Server / Redis 私有验证库）：`tests/test_email_binding.py` 经真实接口覆盖错邮箱、同 IP 跨用户、重放、猜测上限、非法目标和重发失败；修前错邮箱返回 200。

## 🔴 图形验证码 uuid 不能指向限流键（#310）

**症状**：传手机号冷却键后缀与答案 `1` 就通过图形验证，并删掉冷却状态。
**根因 / 修法**：外部 uuid 直接拼进共用 Redis 前缀，GET / DEL 也不原子。schema 和 service 校验 UUID4，图形码用 GETDEL 消费，短信限流改用独立前缀。
**实测证据**（2026-11-12，真实 Redis + HTTP）：`tests/test_captcha_consume.py` 修前接受限流键 `1`，修后 HTTP 返回 422、限流键保留；5 个并发验证只通过 1 个，答错仍作废。

## 🔴 删除按钮权限不能代替账号保护（#312）

**症状**：非超管拿到 `sys:user:del` 就能直接删除超管，或删除自己；前端禁用超管的按钮挡不住直接请求。
**根因 / 修法**：删除 service 必须拿到操作者，先拒绝自删，再按原数据范围锁住目标，拒绝直接删除任何超管（包括最后一个、已停用的超管）。
要删除超管须先由另一名超管降权；不能修改本人权限的保护仍在。锁持有到提交，防止检查后并发提升权限；SQL Server 要显式 `UPDLOCK, HOLDLOCK`，只写 `with_for_update()` 会被方言静默忽略。
会话撤销和精确的用户快照清理挂到响应后台任务，事务提交成功才执行；回滚不能把仍有效的账号踢下线。
**实测证据**（2026-11-13，PostgreSQL / Redis 私有库）：`tests/api_v1/test_user_delete.py` 17 条覆盖真实角色授权、自删、超管、唯一超管、数据范围、并发提升、三端 access / refresh 撤销、提交失败保留会话，以及三方言锁语句编译。MySQL / SQL Server 本轮只验了编译。浏览器 `apps/web/e2e/tests/user-delete.spec.ts` 验证非超管本人不可选、不可删，其他普通用户可删。
变异验证：去掉自删保护、去掉超管保护、去掉目标锁、把会话撤销挪回提交前，四处都被对应测试抓到。

## 🔴 MFA 挑战次数与账号失败计数必须原子递增（#311）

**症状**：并发请求在 `GET → +1 → SET` 中读到同一旧值，MFA 五次上限可被越过，账号失败次数会丢，锁定也可能漏掉。
**修法**：挑战令牌用 Redis Lua 在校验 OTP 前占名额，另记在途校验和失败完成数；五次都失败且没有在途校验时才作废，计数 TTL 随挑战过期。账号失败数用 Lua 原子 `INCR + 首次 EXPIRE`；锁标记用 `SET NX`，避免并发重复记锁定事件。正确码用 `GETDEL` 原子消费挑战。
**实测证据**（2026-11-16，专用 SQL Server / Redis）：`tests/api_v1/test_mfa.py` 的事件屏障测试使用真实数据库会话与缓存，验证和首次绑定各 32 个并发错误码都只校验 5 次；24 个并发正确恢复码只成功一次，数据库剩 9 个恢复码；32 次账号失败计数为 32，只新增一条持久化锁定日志，计数和锁均有 TTL。对照 `b251ae2` 旧实现，32 次都进入校验、账号计数只有 1。MFA、认证和安全事件接口整组回归通过；ego 页面实测开启、错误码拒绝、真实动态码登录和整页刷新持久化。

## 🔴 停用 / 改密码踢会话、删存储对象都要等提交之后（#394）

**症状**：① 停用 / 重置密码 / 改自己的密码在事务中途撤会话：提交失败时状态和密码回滚了，人却已经被全端踢下线、
记了「强制下线」；撤销到提交之间旧密码还能登录、建出一个活过这次改密的新会话。② 关回收站时的删除、彻底删除、清空回收站
先删对象再提交：提交失败时记录回滚成可还原 / 没删，对象已经没了，点开 404。③ 挂附件的 `file_ids` 里同一个 ID 出现两次 → 500。

🔴 **顺带测出来一个更早的 bug：停用从来没踢过会话。** `update_permission` 在 `set_status` 之后才读 `user.status == 1`，
而 `set_status` 同步了同一个 ORM 实例 —— 读到的已经是 0，那个分支永远走不到（「改完再读同一个 ORM 实例」那条，见
[`apps/api` 分册](../../../AGENTS.md)）。停用后请求在取用户时 403，但会话还挂在在线列表上。

**修法**：三处撤销都走 `_revoke_after_commit(background_tasks, …)`（同 #312 删除用户：`CurrentSessionTransaction` 在响应之前提交，
后台任务之后才跑、回滚时不跑），停用先把旧状态抓成 `disabling`。`_purge_objects` 在事务里解析好存储、把删除挂到
`background_tasks`；`delete` / `purge` / `empty_recycle` 都要传它，定时任务 `purge_recycled_files` 每批自己建一个
`BackgroundTasks()`，`commit()` 之后 `await`。`attach` 的待插入列表用 `dict.fromkeys` 去重（保住顺序）。

**实测证据**（2026-11-21，PostgreSQL 私有库 + 一次性 Redis）：`tests/api_v1/test_revoke_after_commit.py` 6 条（三个动作 ×
「提交失败不踢」「提交之后才踢」），修之前 5 条红；只把 `if disabling:` 改回 `if user.status == 1:`，停用那条当场红
（`assert 'revoke' in ['commit']`）。`test_recycle.py::test_a_failed_commit_keeps_the_object` 三种入口（彻底删除 · 清空 · 不启用回收站的删除）
修之前全红（对象已删）。`test_file.py::test_attach_with_duplicate_ids_is_idempotent` 修之前 500 `UniqueViolationError … uk_sys_file_relation`。
定时清理那条路径由原有的 `test_purge_task_only_removes_expired` 守着（修后照绿）；真 S3 上没跑。

**评审跟进（同 PR）**：① 挪到提交之后的对象删除要**逐个**兜异常（`_delete_objects`）—— 那时记录已经提交成「已清除」，
一个对象抛了就停，同批剩下的成永久孤儿，Starlette 的 `BackgroundTasks` 还会把后面几批的任务一起跳过（`delete_object` 吞了存储错误，
但本地存储的 `Path.resolve()` 等仍会抛）。② 导出记录的删除（`export_service.delete`）是同一个「先删文件再提交」，一并改成提交后删。
③ `@cache_invalidate(atomic=False)` 在 key 没算出来时，提交后那次登记读未赋值的 `invalidate_key` → `UnboundLocalError` → 500 + 业务写入回滚。
**实测证据**：`test_recycle.py::test_one_failing_object_delete_does_not_strand_the_rest`（修前第二、三个对象没删）·
`test_export.py::test_a_failed_delete_commit_keeps_the_file`（修前文件已删）·
`test_dict_cache_after_commit.py::test_atomic_false_still_swallows_a_key_builder_error_when_a_session_is_passed`（修前 `UnboundLocalError`），
三条修前红、修后绿。`test_revoke_after_commit.py` 的先后断言改成记在最外层 `after_commit` 上（原来记在 `before_commit`，证明不了「提交成功之后」），修后照绿。

## 通行密钥（Passkey / WebAuthn）登录

`service/passkey_service.py` · `auth_service.passkey_login` · 表 `sys_user_passkey`（迁移 `av000000userpasskey`）· 依赖 `webauthn`（py_webauthn）。
前端：登录页 `apps/web/src/routes/_guest/-passkey-sign-in.tsx` · 个人中心 `pages/profile/passkey-block.tsx` · 用户管理「安全」抽屉的「清除全部通行密钥」（超管）·
浏览器侧 `packages/platform/src/auth/passkey.ts`（用原生的 WebAuthn L3 JSON 方法，不引 simplewebauthn）。

配置：`PASSKEY_RP_ID` + `PASSKEY_ORIGINS` 两项都配才启用（`.env`，不在参数配置里）；prod 启动检查要求正式域名 + https、来源主机属于 RP ID（`core/conf.py: _check_passkey`）。

| 设计 | 不这样做会怎样 |
|---|---|
| 只做**不先输用户名**的流程（可发现凭据，登录挑战不带 `allowCredentials`） | 先输用户名再要挑战，「这个账号有没有通行密钥」就从挑战里漏出去了（同手机登录的防枚举） |
| 注册和登录都**要求用户验证（UV）** | 捡到一把没锁的安全钥匙就能登 |
| 通行密钥登录**不再走二次验证**（`mfa_gate`），被强制开 MFA 的人也一样 | 带 UV 的通行密钥本身就是两个因素；再要动态码等于白做（这是刻意的） |
| 挑战存 Redis、`GETDEL` 一次性 | 截下来的断言在挑战有效期内能重放 |
| **添加前本人再确认一次**：有密码的要当前密码，只用第三方登录的号要这个会话刚用第三方账号验证过，开了二次验证的再要动态码（#457 评审） | 只凭一个泄露的 access token（30 分钟）就能添上攻击者自己的认证器 —— 通行密钥登录不走二次验证、改密码也不动它，等于长期后门。**实测证据**：`test_adding_a_passkey_needs_the_current_password` 三条 + 要动态码那条，去掉 `_reauth` 四条全红 |
| 失败对外一律「通行密钥无效」，原因只进日志；只计入 **IP** 失败，不计入账号 | 区分原因就是凭据核对器；按账号计等于谁都能把别人锁住 |
| 唯一键是凭据 ID 的 sha256，不是凭据 ID | 凭据 ID 最长 1364 字符，MySQL utf8mb4 下唯一索引超长 |
| RP ID / 来源**只从配置读**，不从请求头推 | 换个域名访问就是另一个站；钓鱼代理能改 Host |
| 审计单独登记成「通行密钥」对象（名称 + 所属用户），钥匙材料和计数类列全忽略 | 一对多没法像二次验证那样折叠成用户上的开关；计数每次登录都写，记了就是刷屏 |

### 🔴 本地开发要从 `localhost` 打开页面，不能用 `127.0.0.1`

RP ID 不能是 IP：从 `http://127.0.0.1:8888` 打开时浏览器直接 `SecurityError: This is an invalid domain.`，界面上是「当前网址不能使用通行密钥」。
而硬纪律里「浏览器要开 `127.0.0.1:8888`」（refresh cookie 跨站）那条依然成立 —— 所以开发 / 实测通行密钥时**前后端都换成 localhost**：
后端 `PASSKEY_RP_ID=localhost PASSKEY_ORIGINS='["http://localhost:8888"]'`，前端 `VITE_API_BASE=http://localhost:8088`，页面开 `http://localhost:8888`。
现有 E2E 全在 `127.0.0.1` 上，通行密钥没有进 E2E 套件（要单开一套 localhost 的配置）。

### 🔴 ego 浏览器测不了 WebAuthn，用 Playwright Chromium + CDP 虚拟认证器

ego（定制 Chromium）里 `navigator.credentials.create()` 3 毫秒就 `NotAllowedError`，加了 CDP 虚拟认证器、开了焦点模拟也一样 —— 它屏蔽了 WebAuthn。
Playwright 自带的 Chromium 正常：`ctx.newCDPSession(page)` → `WebAuthn.enable` → `WebAuthn.addVirtualAuthenticator`
（`ctap2` / `internal` / `hasResidentKey` / `hasUserVerification` / `isUserVerified` / `automaticPresenceSimulation`）。⚠️ 虚拟认证器按 CDP 会话生效，启用和使用要在同一个会话里。

### 🔴 注册时的用户句柄要读库，不能读登录快照（浏览器实测抓到的）

**症状**：个人中心「添加」成功，用它登录一律「通行密钥无效」，后端日志「userHandle 和它所属的用户对不上」。
**根因**：注册时用户句柄（`user.uuid`）取自 `request.user` —— Redis 里的登录快照；登录时按凭据查库里的用户、拿库里的 uuid 比。
本机几套库（`fba` / `fba_test` / 私有库）共用一个 Redis、管理员的雪花 ID 相同，快照里的 uuid 是别的库写进去的。正常部署不会两边不一致，但注册不该依赖缓存里的字段。
**修法**：`passkey_service._from_db` 注册时从库里重读用户，**必须包 `bypass_data_scope()`** —— 已登录请求里 DAO 套着当前用户的数据范围，
STAFF 这类「开了过滤、没有规则」的人连自己都查不到（同上面「用户快照」一节刷新 token 那条；第一版没包，测试成片 404）。
**实测证据**：`test_registration_uses_the_uuid_in_the_database_not_the_cached_snapshot`（篡改 Redis 快照里的 uuid 再注册、登录）：
改回用快照 → 这条红；去掉 `bypass_data_scope` → 18 条红。

**实测证据**（2026-11-26，PostgreSQL 私有库 + Redis）：
- `tests/api_v1/test_passkey.py` 28 条，浏览器那一侧是纯 Python 的软件认证器（P-256，按规范拼 authenticatorData / clientDataJSON / 签名），走真实接口和真的 py_webauthn 校验。
  变异 12 处各自红：登录不要 UV · 来源放行任意 · 不核对 userHandle · 挑战不作废 · 仍走二次验证 · 失败计入账号 · 查无凭据换一句话 · 注册不要 UV ·
  不查账号状态 · 公钥按普通列记审计 · 注册用快照 · 去掉 `bypass_data_scope`。
  ⚠️ 第一版有两处变异没红：「挑战只能用一次」第二次交的是同一份断言（计数没增长，本来就会被拒）；「查无 / 已删同一句」只两者互比（它们走同一个分支）—— 改成新签的断言、和固定文案比之后才红
- 浏览器（Playwright Chromium 1234 + CDP 虚拟认证器，真实前后端，localhost）9 步：登录页有按钮 → 密码登录 → 个人中心添加（认证器里多了一把 `rpId=localhost` 的可发现凭据）→
  同一台设备再加被拒「已经添加过了」→ 清掉会话后用通行密钥登录进工作台，refresh cookie 可用 → 认证器拒绝用户验证时提示「已取消，或者等太久超时了」→
  从 `127.0.0.1` 打开点按钮提示「当前网址不能使用通行密钥」→ 删除 → 删掉后再登录「通行密钥无效」
- 迁移在 PostgreSQL 私有库上 up → down → up；MySQL / SQL Server 没在真库上跑过迁移（CI 的 SQL Server job 会跑模型 ↔ 迁移的一致性检查）

**没验过**：真实平台认证器（Windows Hello / Touch ID / 安卓）· 手机扫码的跨设备（hybrid）流程 · Safari / Firefox · 桌面端和手机 App（入口隐藏：桌面端渲染层在 `app://local` 上，RP ID 对不上 —— 按规范推出，没实测）。

### 🔴 合进来之后扫出来的四条（#470）

| 症状 | 根因 | 修法 |
|---|---|---|
| 第三方登录建的号（没有密码）建号满 `USER_PASSWORD_EXPIRY_DAYS`（默认 365）后，通行密钥登录一律「密码已过期，请修改密码」；第三方登录照样能进。手机验证码登录同样（#171 起就有，通行密钥照抄了那一行） | 过期检查按 `last_password_changed_time` 算，而那一列在第三方建号时取 `default_factory` = 建号时刻 | `check_password_expiry_status(db, user)` **收用户、不收时间**，没有密码直接返回 None。❌ 别靠把那一列置空：函数里 `not password_changed_time` 那一支把空值当**已过期** |
| 断言的 `response` 是字符串 / 数组、而 rawId 命中库里一把真钥匙时：500，不计 IP 失败、不写登录日志；查无那把钥匙时却是 403 | 取 userHandle 的 `.get` 抛 AttributeError，不是业务异常，`passkey_login` 的两个 except 都接不住 | `_assertion_parts` 在**查库之前**校验形状，不对就「通行密钥无效」 |
| 添加时浏览器弹窗点了取消，再点「添加」（框里还是那个码）必报「动态码不对」；用恢复码的每试一次白烧一个，剩余数还不刷新 | 再确认（`POST /me/passkeys/options`）成功即提交：时间片记下、恢复码标已用 —— 而浏览器那一步还没开始 | 前端把这份挑战留到用掉或过期（`pages/profile/passkey-confirmation.ts`），重试直接拿它；交到服务端那一次失败才丢（注册接口一进来就 `GETDEL`）。取完挑战就清空密码 / 动态码框、作废二次验证状态 |
| 密码状态 / 二次验证状态取数失败时，「当前密码」「动态码」框直接不画，表单照样能交，后端回「当前密码不对」而界面上没地方填（硬纪律 9） | 按 `data?.has_password` / `data?.enabled` 条件渲染，没读 `.error`；`passwordStatusQuery` 还是 `retry:false` | 两条查询任一失败显示 `QueryError` + 重试、禁止提交；还在取时也禁止提交 |

⚠️ 第三条没改后端「取挑战时就消费码」：把消费挪到注册那一步，TOTP 码可能在用户磨蹭弹窗时过了窗口，注册时再验会失败（按 RFC 6238 的窗口推的，没实测）；留挑战不放宽任何校验。

**实测证据**（2026-11-30，PostgreSQL 私有库 + 一次性 Redis）：`test_passkey.py` 新增 4 条，连同认证 / 手机登录 / 二次验证共 77 条全绿。
变异：去掉「没有密码直接返回」→ `[no-password-200]` 红（`{'code': 403, 'msg': '密码已过期，请修改密码后重新登录'}`），有密码的对照组照绿；
去掉形状校验 → `[string]` `[array]` 两条红。`tests/test_password_expiry.py` 3 条直接测函数（手机验证码登录的夹具是 admin，不好清它的密码，靠这条守），去掉那一行时两条无密码用例红。
前端 `passkey-confirmation.test.ts` 8 条（留多久 · 交给浏览器的 `timeout` 是剩余时长 · 浏览器的错留、`ApiError` 丢，网络错误也是 `ApiError`）。
**没验过**：浏览器里「取消 → 再点添加」和「状态取数失败显示错误块」这两段交互（通行密钥不在 E2E 套件里，见上）。

## 🔴 SQL Server：删用户 × 用户导入提交互相死锁（1205），删两个不同的人也会（#455）

**症状**：SQL Server（RCSI 关着）上并发删用户、导入用户提交，其中一个 500：`(1205) … chosen as the deadlock victim`，
语句是 `SELECT sys_user_role.user_id, sys_user_role.role_id … WHERE user_id IN (?)` 或 `DELETE FROM sys_user_role WHERE user_id = ?`。
另一个等满死锁检测的周期（最长 5 秒）后成功（CI run 45802588036：导入被挡 4.4 秒）。PostgreSQL 上永远碰不到。
同一个形状不只这一对：**删两个不同的用户**、两个角色同时存权限矩阵，都会撞。

**根因**：四张关联表（`model/m2m.py`）的主键是 `(id, 父列, 成员列)`，以雪花 `id` 领头，按父列（`user_id` / `role_id` / `data_scope_id`）
删、查都用不上它，只能扫全表（实际扫的是 `ix_sys_user_role_id`，最窄的覆盖索引）。RCSI 关着时读也要加共享锁，扫描在**每一行**上要锁，
排在别的事务没提交的行后面。删用户、导入、改角色都往这张表里写行，数据变更审计又在语句之前、提交之前各按父列拍一次快照
（`common/data_change/capture.py: _snapshot`）—— 两个事务各攥着几行没提交的、又都去扫，就成环。

**修法**：两处，缺一处都不够。
- 四张关联表的父列建索引（迁移 `aw000000m2mparentidx`）。删除、`user_id = ?` 的查询改走 seek，只碰自己那几行
- 审计按键取行一律经 `capture._by_keys`，SQL Server 上加 `WITH (FORCESEEK)`：**只有索引不够** —— 小表上 `user_id IN (20 个值)`
  优化器宁可扫整个新索引也不做 20 次 seek（计划缓存里实测是 Index Scan），导入那条快照照样排在别人的行后面。
  只在这一列确实领头某个索引时才加，没有可 seek 的索引时 `FORCESEEK` 直接报 8622
- ❌ **没有做 1205 重试**（仓库里本来也没有，E2E 客户端那层重发是 #459 加的）：导入在提交前就 `GETDEL` 掉了令牌，整请求重放只会报「令牌过期」；
  删除的会话撤销挂在后台任务上。结构上不成环比事后重发干净
- ⚠️ 顺带看到的、**没改**：导入那批建号在保存点里，1205 时 SQL Server 已经回滚了整个事务，保存点退出时再报
  `Cannot roll back sa_savepoint_1 … (6401)`，盖住了原来的 1205；`_user_commit` 把它吞成每行「这一行没有写进去，详情见服务端日志」，日志里只看得见 6401

**实测证据**（2026-11-27，本机 SQL Server 2022，私有库 `fba_dlk_test`，真实的 `user_service.delete` / `USER_IMPORT.commit`，每方各一条连接）：

| | 修之前 | 只加索引 | 索引 + FORCESEEK |
|---|---|---|---|
| 删 × 导入混跑（3 对 × 4 轮） | 16 次 1205 | 7 | 0（再跑 10 轮也是 0） |
| 只删（6 个不同的人 × 4 轮） | 18 | 0 | 0 |
| 只导入（6 批 × 4 轮） | 10 | 7 | 0 |
| 4 个角色同时存权限 × 4 轮 | 7 | — | 0 |

死锁图（`system_health` 的 `xml_deadlock_report`）：修之前全是 `sys_user_role / ix_sys_user_role_id` 上的 keylock，X 持有 / S 或 U 等待；
只加索引之后变成 `ix_sys_user_role_user_id` 上的同一个形状。⚠️ 图里的 `inputbuf` 被打成 `*password---`（批里有 password 字样），
语句要从 Python 侧那条异常的 `statement` 取。
守卫是 `tests/api_v1/test_m2m_lock_contention.py` 4 条：两条行为测试（A 事务攥着没提交的行，B 在 `LOCK_TIMEOUT 3000` 下走真实的删除 /
导入并提交，只在 SQL Server 上跑）+ 两条静态守卫（审计登记过的关联表 / 子表的父列必须领头某个索引 · `FORCESEEK` 只在 mssql、只在有索引时加）。
变异：库和模型都撤掉索引 → 两条行为测试都红在 1222（`SELECT DISTINCT TOP 501 sys_user_role.user_id …` 和导入的 `IN (20 个参数)`），两条静态守卫也红；
只去掉 `FORCESEEK` → 导入那条在**新建的小库**（10 行）上两次都红在 1222，⚠️ 但在被复现脚本灌到 2458 行的库上**照样绿**（表大了优化器自己选 seek）。
迁移在 SQL Server / PostgreSQL 私有库上都是 up → down → up，四个索引按预期出现 / 消失；回归（审计 · 删用户 · 导入 · MFA · 第三方账号 · 迁移守卫）
SQL Server 231 条、PostgreSQL 86 条（两条 SQL Server 专属的跳过）全绿。**没验过**：MySQL（InnoDB 的 DELETE 走扫描时也会锁每一行，按理同样受益，没跑过）·
按 `role_id` 查 `sys_user_role`（给角色加人 / 摘人）这一侧没加索引，那条路径没复现过 —— 后来按锁顺序修掉了，见下一节（#472）。

## 🔴 改角色 / 菜单时，「清哪些人的缓存」那条查询要在写之前（SQL Server，#472）

**症状**：SQL Server 上，管理员 A 改角色 R 的名称 / 状态，同一时刻管理员 B 编辑一个用户、把 R 挂给他 —— 其中一个 500：`(1205) … deadlock victim`。
改菜单 M × 给某个角色存含 M 的权限矩阵，同一个结局。PostgreSQL 碰不到。
**根因**：`user_cache_manager.clear_by_role_id` / `clear_by_menu_id` / `clear_by_data_scope_id` / `clear_by_data_rule_id` 按**成员列**扫关联表，
而 service 里原来是先 UPDATE 角色 / 菜单行（排他锁持有到提交）再调它们。编辑用户那边刚写完他的角色行、接着要读这个角色（`crud_user.update`，
还有审计提交前解析角色名）—— 两边各攥着对方要的锁。上一节的父列索引管不到这里。
**修法**：四个 service 里所有 `clear_by_*` 挪到写之前（它们只查人、把 Redis 删除登记成提交后的后台任务，所以挪前面不改变「提交后才删」）。
扫描等别人的时候手里没有角色 / 菜单行的锁，就成不了环。❌ 只给成员列建索引不够：编辑用户是先删后插他自己的角色行，seek 也会撞上那一行（#472 issue 里记的对照实测）。
只有「这次写不改变谁是成员」的入口能这么挪（改 / 删角色、菜单、数据范围、数据规则，改角色的菜单 / 范围）；加人 / 摘人走 `clear()`，直接给出那几个人。
**实测证据**（2026-11-30，SQL Server 私有库）：`tests/api_v1/test_cache_clear_lock_order.py` 两条 —— A 写一行关联表不提交，B 走真实的 `role_service.update` /
`menu_service.update`，等 `sys.dm_exec_requests` 显示 B 被 A 挡住之后 A 去读那个角色 / 菜单。修后 A 读得到、B 随后提交；把两个 service 换回 main 的写法，
两条都红在 A 的 `Lock request time out`（B 攥着排他锁在等 A）。⚠️ 菜单那条要先给角色挂一个已提交的成员：清缓存的查询从 `sys_user_role` 出发按角色找
`sys_role_menu`，角色下没人时碰不到 A 那一行（第一版就是这样「前提不成立」的）。回归：admin 模块 + 通知 + 时区 1067 条，SQL Server 全绿；
PostgreSQL 上 1 条 `test_mfa.py` 的并发用例整套跑时红过一次，单独连跑 3 次都绿，那块代码这次没动。

## 🔴 密码策略的两个静默缺口：prod 最短长度被种子改回 6 · 新密码可以等于当前密码（#471）

| 症状 | 根因 | 修法 |
|---|---|---|
| `.env` 设了 8、prod 启动检查也过了，实际生效的最短长度是 6；超管在参数配置页还能改成 1 | 启动检查（`check_production_settings`）只看 `.env`；而每次校验密码前 `load_user_security_config` 都把参数配置表的值写回 settings，三个方言的种子都是 `'6'`，写入侧下界是 1 | `core/conf.py: PROD_PASSWORD_MIN_LENGTH`（8）一处定义：读取侧（`load_user_security_config`）在 prod 下比它松的静默按它算、写入侧（`check_dynamic_int_bounds(..., for_write=True)`，只有 schema 传）在 prod 下把这个键的下界抬到它。dev 不变，种子不改 |
| 新密码 = 当前密码时改密 / 重置都成功，还刷新了改密时间（等于给快过期的密码「续期」一次）。网页端前端拦着，移动端和直接调接口拦不住 | 「不许复用最近 N 个」只查 `sys_user_password_history`，而当前在用的那个要等下次被换掉才进历史 | `validate_new_password(..., current_hash=user.password)` 先和当前 hash 比，两个调用点（`reset_password` / `update_password`）都传；移动端改密页补同样的前端提示 |

⚠️ 已经在 prod 跑着的库，参数配置页上那一行仍显示种子的 `6`，实际按 8 生效；保存时会被拦下，要改成 ≥ 8 才存得进去。
🔴 **prod 下限只能加在写入侧**：`check_dynamic_int_bounds` 读写共用，读取侧的 `load_config` 也拿它卡范围。第一版读写一起收紧，
已上线库里的 `'6'` 每次登录（`check_password_expiry_status` 也会加载这组配置）都被判越界、记一条 ERROR，生效值还回落成 `.env` 的值，
那段兜底成了死代码（评审抓到的）。所以加了 `for_write` 参数，只有 schema 传。
没有改种子：测试和 E2E 里大量 6 位密码、dev 也没理由跟着收紧。

**实测证据**（2026-12-02）：`tests/test_password_policy.py` 10 条（只打桩取数 / 写库，不碰数据库；读取侧那条走真实的 `load_config`，只打桩 `config_service.get_all`）。修之前 5 条红：prod 生效值 `assert 6 == 8`、
写入侧 `check_dynamic_int_bounds(..., '6')` 返回 None、改密 / 重置在新旧相同时一路走到了写库（桩抛出 `stop after write`）；dev 和「换新密码照常写库」两条对照组绿。
变异各自打红：`update_password` 不传 `current_hash` · 写入侧不抬下界 · 读取侧不兜底 · schema 不传 `for_write` · 读取侧也收紧（红在「不该记 ERROR」，日志原文同上）。
回归：密码 / 动态配置 / 登录事件 / 改密 / 认证 / 导入 / 用户快照 / prod 配置检查 / i18n 共 119 条，PostgreSQL 私有库全绿。**没验过**：移动端真机上那条提示（只过了 typecheck 和 lint）。
