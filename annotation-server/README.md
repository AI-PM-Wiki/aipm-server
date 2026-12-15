# AI-PM 批注模块

站内 wikiAgent 的操作记录、本人查询与用户许可规则参见 [操作记录与许可约定](docs/operation-record.md)。

本模块为 [AI-PM Server](../README.md) 提供 GitHub OAuth、公开与私有批注、评论、模型管理和智能高亮。
完整站点从仓库根目录启动。以下模块级开发命令和独立服务配置用于单独调试批注功能。

## 批注的三态与数据边界

| 形态 | 存哪 | 谁能读 | 谁写得了 |
|---|---|---|---|
| **公开** | 本服务 | **任何访客,不登录也能读** | 需 GitHub 登录;只有作者本人能改/删(版主可删) |
| **私有** | 本服务 | **只有作者本人**(换设备登录同一账号可见) | 需 GitHub 登录;只有本人 |
| **仅本机** | 浏览器 localStorage | 只有那台设备 | 匿名即可,**不经过本服务** |

**全页评论**(`target.scope: "page"`)是与上面三态**正交**的第二维:它讲的是锚定粒度,
不是可见范围 —— 一条全页评论同样可以是公开/私有/仅本机。它不锚定正文任何一段文字,
`target.selectors` 为空数组,导出成 hypothes.is 时按 page note 惯例只留 `target.source`。

「私有」与「仅本机」是两件事:前者跨设备(登录同账号就能看到),后者换设备/清缓存即丢。
**本服务没有「仅本机」的写入路径** —— 前端提交 `visibility: "local"` 会被 400 拒绝,
这条边界由 `src/annotations.ts` 的 `normalizeVisibility` 与主仓库的契约测试一起锁住。

几条刻意为之的约束:

- 他人读我的私有批注一律返回 **404 而不是 403** —— 不泄露「这里有一条你看不到的批注」。
- **版主(`MODERATOR_LOGINS`)只多一项「删除公开批注」的能力**:不能读他人私有批注,
  也不能改写任何人的内容。治理能力与阅读权限是两回事。
- 统一服务通过 `ADMIN_GITHUB_IDS` 识别站点管理员，可管理模型并重新生成智能高亮。版主与管理员分别配置。
- 列表接口按登录身份过滤:未登录只能拿 `scope=public`,`scope=mine` 必须登录。

## 鉴权

GitHub OAuth(Web Application Flow,scope 只要 `read:user`,不取 email):

```
GET  /api/auth/github/start?return=<站点 URL>   # 302 → GitHub 授权页
GET  /api/auth/github/callback?code=&state=     # 换 token → 建会话 → 302 回站点
POST /api/auth/session                          # {code} 一次性 code 换 bearer token
GET  /api/auth/me                               # 当前用户
POST /api/auth/logout                           # 吊销会话
```

- **会话是不透明 bearer token**(256 bit 随机),前端存 localStorage、请求带
  `Authorization: Bearer`。**不用跨站 Cookie** —— 站点与后端跨源,第三方 Cookie 会被
  Safari ITP / Chrome 拦掉。
- `client_secret` 只在服务端;OAuth 回跳用**一次性 state(10 分钟)+ 一次性
  `aipm_auth_code`(60 秒)**,于是 token 不出现在 URL、浏览器历史或任何日志里。
- 服务端只存 token 的 sha256;`return` 走来源白名单(开放重定向防护)。
- 本地开发不想建 OAuth App:`DEV_AUTH_BYPASS=true` + `HOST` 为回环地址,
  用 `POST /api/auth/dev` 直接拿 token。**非回环地址上这个开关强制关闭**,
  生产把 HOST 配成 `0.0.0.0` 也不会开后门(见 `src/config.ts` 的 `resolveDevAuthBypass`)。

## 批注 API

```
GET    /api/annotations?page=<path>&scope=<public|mine>   # public 匿名可读;mine 需登录
POST   /api/annotation-permits                             # 需登录;完整创建请求与 requestId
POST   /api/annotations                                   # 需登录 + 一次性许可;body.visibility: public|private
GET    /api/annotations/:id                               # 无权读 → 404
PATCH  /api/annotations/:id                               # 需登录 + 仅作者
DELETE /api/annotations/:id                               # 需登录 + 仅作者(版主可删公开)
POST   /api/reply-permits                                  # 需登录 + 能读目标;body:{annotationId,body,parentId?}
POST   /api/annotations/:id/replies                       # 需登录 + 一次性许可;body:{body,parentId?}
DELETE /api/annotations/:id/replies/:replyId              # 回复作者,或批注作者
PUT    /api/annotations/:id/like                          # 需登录;幂等
DELETE /api/annotations/:id/like                          # 需登录;幂等
GET    /api/annotations/export?page=<path>                # hypothes.is JSON 兼容导出
```

存储形状按 W3C Web Annotation:`target.selector` 是数组,三种 selector
(`TextQuoteSelector` / `TextPositionSelector` / `RangeSelector`),前端按三级回退锚定,
锚不到时进「孤儿批注」而不是静默丢失。归属按 `author.githubId`(数字 id)判定 ——
不拿 login 当键,login 可以改。

界面统一使用 GitHub 登录 ID `login`，保留 GitHub 返回的大小写。每次 GitHub 登录
成功后，服务按 `githubId` 更新该用户在历史批注、评论、回复和已有会话中的
登录 ID 与头像。内容、发布时间、编辑时间、点赞和归属保持原值。
登录 ID 更新在下一次登录时同步，大小写变更同样参与同步。

`target.scope: "page"` 标记全页评论(见上表后的说明)。**空 selector 默认仍然被拒绝**:
只有显式声明了 `scope: "page"` 才放行 ——「忘了带锚点」与「就是要整页评论」必须分开,
这道判断在 `src/server.ts` 的 `CreateAnnotationSchema` 与 `normalizeSelectors` 的
`allowEmpty` 两处,主仓库与子仓库各有测试锁住。

### 回复

回复存在批注文档的 `replies` 数组里。新增回复经 `POST /api/reply-permits` 取得许可，然后由同一会话携带 `X-Annotation-Permit` 请求 `POST /api/annotations/:id/replies`。

- `POST /api/annotations/:id/replies` 允许有权限读取目标批注的登录用户发表回复，每次使用一份绑定目标与正文的许可。
- `PATCH /api/annotations/:id` 的 `replies`(**整数组**语义)—— 仅批注作者,按
  `mergeReplies` 的规则更新已有回复。回复作者可编辑自己的内容，批注作者可删除回复，新增标识须走独立的许可入口。

`DELETE .../replies/:replyId` 允许回复作者与批注作者删除有权管理的回复。

回复可以互相回复:新回复带 `parentId` 指向同一条批注下的另一条回复,父回复必须已存在
(否则 `reply_not_found`)。**删父回复不级联删子回复** —— 别人在它下面的发言不该被连带
抹掉;前端把「找不到父级」的按顶层渲染。

批注的**画法** `style` 与颜色 `color` 正交:`underline`(只画下划线)/ `highlight`
(只铺底色)/ `both`(两者都画)。缺省 `highlight` —— 这也是引入这个字段之前的行为,
所以不带 `style` 的老客户端照常工作;带了但认不出来的才报 `invalid_style`。

### 点赞

点赞保存在 `store.json` 的独立 `likes` 集合中，每份记录包含批注标识、作者账号与
点赞账号。批注内容通过相同标识关联点赞，对外只返回 `likeCount` 和 `likedByMe`。
启动时自动迁移原有批注中的 `likes` 数组。

`POST /api/annotations/:id/local` 仅允许作者调用，移除服务端内容并保留点赞记录，
返回 `{ likeId, likeCount, likedByMe }`。浏览器保存内容与计数快照，本机点赞在浏览器
更新。重新上传时，创建请求及确认许可携带 `likeId` 与 `likedByMe`，服务端核验作者、
沿用原标识与已有点赞账号，并同步作者自己的点赞状态。公开与私有之间的切换只更新
可见范围。普通删除同时移除内容和点赞记录。

`PUT` / `DELETE` 都**幂等**:已赞再赞、未赞再取消都返回成功且不改变计数,客户端重试与
连点不必自己去重。点赞不碰 `updatedAt` —— 点个赞不该让这条显示成「刚编辑过」。
未登录一律 401;读不到的批注(他人的私有)是 **404 而不是 403**,与读权限同规矩。

批注自身的 `body` **允许为空** —— 智能高亮的产出就是「一段被划了线的话」,那本身
就是一个完整的批注,强制写文字会让「采纳建议」变成「必须先写点什么」。回复的正文
仍然不许为空(没有内容的回复没有意义)。

## 智能高亮

```
POST /api/highlight/suggest
  { page, title, palette:[{id,label,when}], blocks:[{id,text}], judge?:"auto"|"jev"|"llm",
    density?:"sparse"|"balanced"|"detailed", refresh?:boolean }
→ { judge, fallbackFrom?, model?, suggestions[], degraded[], usage?, cached? }
```

普通高亮允许匿名使用。请求中每个正文块都有唯一编号，正文空白连续时合并为一个空格。
服务返回的每条建议包含 `id`、`quote`、`prefix`、`suffix`、`color`、`importance` 和 `worth`。
同一个正文块可以有多条互不重叠的建议。每条引文逐字取自对应正文，前后文分别保留最多 32 个字符。
服务按照重要性与价值选择重复引文中最有代表性的一处，并允许整篇文章没有建议。
阅读密度默认为 `sparse`。模型给原文片段标记重要程度，精简显示 3，适中显示 2 和 3，详细显示 1 至 3。每个级别均可为空。

- 每 IP 滑窗限流 + 并发信号量 + 排队 + 请求体上限与体读超时 + Origin 白名单
  (无 Origin 走 `X-API-Key`)+ `TRUST_PROXY` 取真实 IP;
- judge 专属:**每请求块数与字符数硬上限**;`page` 必须是本站路径,且用站内索引
  (`search_index.json`)抽样校验 `blocks` 文本确属该页 —— **防端点被当免费 LLM 代理**;
  两个 provider 各自的每日调用次数上限;每日预算(预占-结算,失败也把已产生的用量算进去);
  429 带 `Retry-After`(前端据此做按钮冷却);每次调用的 provider、块数、token、
  费用写进服务端日志便于对账;同页结果缓存(重复点击不重复计费)。
- 服务返回建议，由本机浏览器决定如何展示和保存。
  **批注主功能(选中高亮、写批注)在任何情况下都不依赖 judge。**

### 重新生成(站长)

站点模型以页面、索引正文哈希、正文编号与文本、色板、模型服务和策略版本区分缓存。
同一组引文可以切换密度，并发请求共享一次生成。个人模型仅在当前浏览器标签页复用最近一次的引文，费用单独统计。
管理员发送 `refresh: true` 时跳过缓存读取，仍受并发、频率和预算限制。
全部分片成功后才写入共享缓存，生成失败时保留已有记录。

### 两个 provider

服务过滤过短、纯符号、代码、导航和重复内容后，默认由 LLM 提取引文。
可用 `HIGHLIGHT_JUDGE_PRIMARY=jev` 为站点模型增加 Jev 候选评分。
配置 `HIGHLIGHT_JUDGE_FALLBACK=llm` 时，若 Jev 评分失败，提取模型独立选取引文。
最终短语必须通过原文匹配和 `HIGHLIGHT_WORTH_THRESHOLD` 校验。

## 开发

```bash
npm install
npm run typecheck     # 类型检查
npm run unit-check    # 纯函数与本地 HTTP 权限检查
npm run durability-check
npm run model-check -- llm
npm run model-check -- jev
npm run build         # 产出 dist/
npm run dev           # tsx 直跑,读 .env
```

`unit-check` 使用 Node.js 内置测试框架，覆盖配置、正文校验、回复归属、隐私导出、
分块与规则、响应归一化、预算、限流和真实 HTTP 许可。索引来自主仓库构建产物
`../../site/search/search_index.json`，也可以用 `AIPM_SEARCH_INDEX_FILE` 指定索引文件。
数据保存在主仓库忽略的 `meta/unit-check/` 中。
HTTP 权限检查通过服务自身的会话签发功能建立本地会话。
缓存检查验证全部有效记录的读取、持久化和重启后的复用。

`durability-check` 验证持久化、并发、重启与操作记录。`model-check` 使用明确授权的
HTTPS 服务检查实际模型响应、token 计费和缓存覆盖、重复读取、重启及重新生成。
LLM 组要求 `AIPM_REAL_MODEL_API_KEY`、`AIPM_REAL_MODEL_BASE_URL`、
`AIPM_REAL_MODEL_NAME`；Jev 组要求 `AIPM_REAL_JEV_API_KEY`、
`AIPM_REAL_JEV_BASE_URL`、`AIPM_REAL_JEV_MODEL`。缺少配置的项目记录为
`not_run`，命令返回非零退出码。

实际模型限流、形状失败、低置信度、provider 切换和 GitHub OAuth 往返需独立的
真实请求验收。主仓库 `test/browser/run.py --group oauth` 提供 OAuth 浏览器检查。

## 配置

见 `.env.example`。要点:

- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`:必填(本地开发可用 `DEV_AUTH_BYPASS`)。
  OAuth App 的回调地址必须与 `OAUTH_CALLBACK_URL` 完全一致。
- `TYPESAFE_API_KEY` 用于可选的 Jev 评分，`ANTHROPIC_API_KEY` 用于默认引文提取服务。
  未配置引文提取模型时返回 503 `highlight_not_configured`，手动批注仍可使用。
  模型服务临时不可用时返回 503 `highlight_unavailable`，可按 `Retry-After` 指定的时间重试。
- LLM 提取支持两种端点。
  - 官方 `api.anthropic.com`(留空 `ANTHROPIC_BASE_URL`):走 `output_config.format`
    结构化输出,`HIGHLIGHT_LLM_MODE` 默认 `structured`。
  - Anthropic 兼容端点默认使用 `json` 模式，通过 `JSON.parse` 和 Zod 校验输出。
  - 走第三方时把 `LLM_INPUT_COST_PER_MTOK` / `LLM_OUTPUT_COST_PER_MTOK` 按它的
    价目表改,否则日预算护栏会算错账。
- `JEV_INPUT_COST_PER_MTOK`:Jev 的公开费率 `$42/Btok = $0.042/Mtok`(输出免费,
  见 <https://docs.typesafe.ai/models.md>)。它进成本日志与日预算预占;填 0 会让
  金额护栏对 Jev 完全失效,只剩调用次数上限兜底。
- `ALLOWED_ORIGINS`(站点与本地预览)、`RETURN_ORIGINS`(OAuth 回跳白名单,留空同上)。
- `TRUST_PROXY`:隧道部署必须为 `true`,**且 `TRUSTED_PROXY_IPS` 必须包含 docker
  网桥网关**。容器内看到的直连来源是网桥网关(本服务 compose 固定为 `172.30.0.1`),
  不是 `127.0.0.1`;只写回环的话 `cf-connecting-ip` 被整条忽略、回落到 socket 地址,
  于是**所有请求算同一个 IP**,每 IP 限流退化成全站共享一个桶。自查:`docker logs`
  里出现 `untrusted_proxy_ignored` 就是没配上。
- `DATA_DIR`:存储目录,必须持久化(compose 里挂 `./data:/data`)。
- `ADMIN_LOGINS`:站长名单(逗号分隔,默认 `huangyincan`),决定谁能重新生成智能高亮。
  它与 `MODERATOR_LOGINS` 是两份独立名单。
- `HIGHLIGHT_DAILY_BUDGET_USD` / `HIGHLIGHT_DAILY_CALLS_*`:预算与调用上限,`0` = 关闭。
  注意**调用次数按片计**:最长页面 17 片 = 17 次调用,所以日上限要按片数而不是按
  点击数来估。
- `HIGHLIGHT_MAX_BLOCKS` / `HIGHLIGHT_MAX_CHARS` / `HIGHLIGHT_CHUNK_CONCURRENCY`:
  每请求块数与字符数硬上限、片间并发。取值依据见 `.env.example` 的注释(实测 601 页
  最长 654 块 / 29,639 字符,按两倍留冗余)。**片间并发不是性能优化而是可用性要求**:
  串行跑 17 片会超过 Cloudflare ~100s 的代理超时,而那几页正是抬上限要覆盖的对象。

## 单独调试批注模块

1. `cp .env.example .env` 并填密钥。
2. `.env` 里 **`HOST` 必须是容器内可绑定的地址**。`.env.example` 给的是
   `HOST=0.0.0.0`(容器内有意义,宿主仍只绑回环):容器内若绑自身回环,compose 的
   `127.0.0.1:8788` 端口映射连不进去,表现为「容器内 healthz 健康、外面 502」。
3. `docker compose up -d --build`(绑回环 `127.0.0.1:8788`,数据落 `./data`)。
4. Cloudflare Zero Trust 隧道 ingress 加一条 public hostname 指向 `http://127.0.0.1:8788`
   (线上用 `anno-api.nvc.ac`;前端 `annotation-store.js` 里写死了这个域名,
   换域名要连它一起改)。
5. `curl https://anno-api.nvc.ac/healthz` 验证。

`/healthz` 会返回索引状态、批注/会话条数、并发水位,以及判分路由与当日预算水位。

## 本地联调

```bash
# 站点自己起(任意端口,记得加进 ALLOWED_ORIGINS)
uv run mkdocs serve -a 127.0.0.1:8010
# .env 里:HOST=127.0.0.1、DEV_AUTH_BYPASS=true、ALLOWED_ORIGINS 含站点 origin
npm start
```

浏览器控制台里换一个会话(不用注册 GitHub OAuth App):

```js
await fetch('http://127.0.0.1:8788/api/auth/dev', { method: 'POST' })
  .then(r => r.json()).then(d => { localStorage.setItem('aipm-anno-auth', JSON.stringify(d)); location.reload() });
```

登出:`localStorage.removeItem('aipm-anno-auth')`。

## 已知限制

- 单实例:预算与调用次数计数是**进程内**状态,重启清零;多实例需要换共享存储。
- 频率限流同样是进程内的;多实例下每实例各算一份。
- 会话与批注落同一个 JSON 文件(原子写 + 进程内索引);批注量级到十万条以上时
  需要换真正的数据库。
- 不做批注分享/协作(私有批注只做「本人跨设备可见」)、不做通知订阅、不做
  hypothes.is 历史数据迁移(只提供兼容导出)。
- `MODERATOR_LOGINS` 只能删**公开**批注,看不到也不动私有批注 —— 版主权限不越
  隐私边界。`ADMIN_LOGINS` 只在智能高亮那条路上多一项重新生成。
- `/healthz` 是监控端点,刻意不带 CORS 头(它是给探测用的,不该被页面脚本读)。
  真实登录走 `/api/auth/github/start` 的整页跳转,不受影响。
- 独立模块使用 `DATA_DIR/highlight-cache.json` 保存分级引文，统一服务使用
  `DATA_DIR/highlight-quotes.json`。重启后会校验正文与块编号，读取与当前模型匹配的缓存。
