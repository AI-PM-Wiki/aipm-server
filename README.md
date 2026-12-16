# AI-PM Server

[AI-PM Wiki](https://github.com/AI-PM-Wiki/AIPM/tree/dev) 的统一后端。运行根目录的 [main.ts](main.ts) 即可启动全部站点 API，默认监听 `127.0.0.1:8787`。本仓库保留了问答和批注两个原仓库的 Git 提交历史。所有模块都随本仓库检出。

## 代码导航

| 关注的功能 | 代码入口 |
| --- | --- |
| HTTP 路由、启动、索引加载、健康检查与关闭 | [main.ts](main.ts) |
| AI 助手、文章总结、站内检索和联网查询 | [agent-server](agent-server/README.md) |
| GitHub 登录、批注、评论、回复和个人书架 | [annotation-server](annotation-server/README.md) · [library.ts](annotation-server/src/library.ts) |
| 智能高亮和引文评分 | [highlight](annotation-server/src/highlight) · [scoring.ts](scoring.ts) |
| 模型选择、权限、密钥存储与费用统计 | [models.ts](models.ts) · [platform.ts](annotation-server/src/platform.ts) |
| 自动获取模型和同步价格 | [model-catalog.ts](annotation-server/src/model-catalog.ts) · [model-pricing.ts](annotation-server/src/model-pricing.ts) |
| Anthropic Messages 和 OpenAI Chat Completions 协议适配 | [bridge](bridge/README.md) |
| 本地验证、真实服务验收 | [test](test) · [preview.ts](preview.ts) |
| 容器部署与环境配置 | [Dockerfile](Dockerfile) · [docker-compose.yml](docker-compose.yml) · [.env.example](.env.example) |

```mermaid
flowchart TD
    client["Wiki 前端 / API 客户端"] --> api["main.ts · 统一入口"]
    api --> agent["agent-server · 问答与总结"]
    api --> account["annotation-server · 账号、阅读与讨论"]
    account --> highlight["智能高亮"]
    agent --> models["models.ts · 模型调用"]
    highlight --> models
    account --> platform["platform.ts · 配置与用量"]
    models --> platform
    models --> bridge["bridge · 模型协议适配"]
    bridge --> provider["模型服务"]
```

## 启动

使用 Node.js 24.12 或更高版本，在仓库根目录执行以下命令。

```bash
npm run setup
npm run typecheck
npm test
```

参照 `.env.example` 配置 `.env`，填写 GitHub OAuth 应用的 Client ID、Client Secret 和授权回调地址。开发站点的 `SITE_BASE`、`RETURN_ORIGINS`、`ALLOWED_ORIGINS` 必须包含正确的端口。将 `SEARCH_INDEX_URL` 指向该站点的 `/search/search_index.json`。运行 `npm start` 后，访问 `/healthz` 可以查看索引状态。

### 容器部署

宿主机的 `data/` 目录需要允许容器内的 `node` 用户读写。配置文件默认使用 `.env`，可用 `AIPM_ENV_FILE` 指定路径。运行 `docker compose up -d --build`。容器端口只映射到宿主机回环地址。反向代理使用 `127.0.0.1:8787`，为助手保留 SSE 流式响应，禁用响应缓冲。启用代理 IP 识别时，按实际网桥网关设置 `TRUSTED_PROXY_IPS`，并由可信代理覆盖客户端 IP 请求头。

问答、总结与相关内容接口可使用 `AGENT_` 前缀单独配置 `API_KEY`、`ALLOWED_ORIGINS`、`RATE_LIMIT_MAX`、`RATE_LIMIT_WINDOW_MS`、`CONCURRENCY_LIMIT`、`QUEUE_LIMIT`、`QUEUE_WAIT_MS`、`BODY_LIMIT_BYTES` 和 `BODY_TIMEOUT_MS`。未单独设置时沿用同名基础配置。批注接口及服务内部的批注读取使用基础配置。迁移两套服务时请保留各自的访问限制。包含图片的问答请求建议保留 4 MiB 的请求体空间。

### 数据迁移

1. 记录当前生效的模型、服务地址、预算、OAuth 回调、代理与可信来源。停止批注写入，等待存储刷新，备份原批注数据目录和总结缓存卷。
2. 将批注数据目录挂载到统一服务的 `/app/data`。服务直接读取 `store.json`，保留批注、评论、点赞、会话、请求记录和用户资料。单个目录只能有一个写入进程。
3. 将旧问答服务的模型相关环境变量与批注服务的 GitHub 配置写入统一服务的环境文件。可用 `HIGHLIGHT_MODEL` 和 `SUMMARY_MODEL` 指定各自的初始模型。若原服务使用不同的接口或密钥，在用户中心添加服务并指定对应功能。配置首次保存后，管理页面负责后续变更。
4. 保留原 GitHub 回调域名，将 API 路由指向统一服务。旧问答域名可以同时指向同一进程以兼容缓存页面。检查现有账号登录、私有批注隔离、公开评论和模型服务，再启用新站点资源。
5. 新引文缓存与文章摘要按正文、生成策略和模型配置区分。此前的整段高亮和旧摘要不参与新结果生成。用户编辑过的本机批注仍然保留。

## 管理

点击批注面板头像，选择「站点管理」。`ADMIN_GITHUB_IDS` 接受逗号分隔的 GitHub 数字 ID，本站默认值为 `213062039`。权限由服务端根据有效会话校验。修改管理员名单需要重启进程。

- **站点模型服务**支持 Anthropic Messages、OpenAI Chat Completions 与 Jev 评分。服务地址需要使用公网 HTTPS。管理台显示实际请求地址、模型列表与密钥末尾标记。修改地址或协议需要重新输入密钥。测试连接会发出真实请求。
- **功能配置**分别设置智能高亮、AI 总结和 AI 助手的默认模型。摘要、精读和导图可分别指定服务。个人选择优先于站点默认值，管理员可以按功能关闭模型选择或个人 API。
- **智能高亮**逐字定位原文，由模型根据文章内容选择数量，允许整篇没有高亮。默认的精简模式只显示全文核心，适中加入关键条件，详细再补充需要回查的数字和例外。切换密度时复用同一次生成的引文。可启用多个 Jev 服务，每个服务可添加多个模型。在「功能配置」中选择一个辅助评分模型或关闭评分，实际引文由文本模型提取。
- **联网搜索**提供自动、始终联网和仅站内三种模式。默认查询论文与百科，设置 `TAVILY_API_KEY` 可使用通用网页检索。查询词取自站内公开内容。摘要的拓展阅读单独展示站外来源。
- **用量管理**按 UTC 日期统计调用与费用。站点服务按输入、输出每百万 Token 的美元单价估算费用，管理台测试连接也使用填写的费率。进行中的请求会预留金额。服务商返回用量后按实际 Token 结算，未发出或被明确拒绝的请求释放预留金额。响应中断且无法确定费用时，预留金额标记为待核对，重启后仍计入当日预算。最终费用以服务商账单为准。每日预算为 0 时关闭金额限制。调用明细保留 30 天，页面显示最近 100 条。个人服务费用由用户自行承担。

### 模型目录与价格

在「站点模型服务」中点击「获取模型」可搜索并批量添加。启用「每天检查可用模型」后，服务启动时读取一次目录，此后每天检查。管理台列出尚未添加和目录中缺少的模型。只有管理员保存的模型可以供读者选择，目录变化不会更改默认模型。

添加服务时选择「Nvc」或「Nvc Jev」可自动读取对应协议的公开目录。选择模型后自动预览渠道单价。公开目录仅说明服务列出了这些模型，使用密钥获取模型和测试连接可以核对账号权限。快捷选择列表按名称去重，保留当前选中的服务。同名服务可在用户中心的 AI 设置中区分。

单独定价优先，其次使用指定来源的同名模型价格。参考目录会忽略输入、输出同时为零的套餐价格。未匹配的模型沿用服务输入和输出单价。手动单价支持单独指定缓存读写价格，留空时按输入单价计算。

| 价格来源 | 计价规则 |
| --- | --- |
| DeepSeek 官网 | 读取分时输入、输出与缓存命中价格。按请求开始时间区分工作日高峰和低峰，周末和中国法定节假日使用低峰价格。节假日数据来自 `chinese-days`。 |
| OpenRouter 官方目录 | 将每个 Token 的美元单价换算为每百万 Token，使用目录中的时段和长上下文分级。 |
| New API 服务 | 读取同域 `/api/pricing`。倍率计价时输入单价为 `model_ratio × 2`，输出单价为输入单价乘以 `completion_ratio`。支持标准 Token 公式、上下文两级定价、DeepSeek 的工作日高峰时段和 TypeSafe 的输入计费。特殊缓存时长、图片、按次费用和分组折扣需另行核对。 |
| BaseLLM | 使用 New API 预设同源的结构化厂商数据及美元汇率表。按模型识别厂商，保留上下文区间。 |
| models.dev | 按模型识别厂商，使用公开美元参考单价。存在多个无法区分的报价时，可手动指定厂商。 |

公共价格目录缓存一小时。服务每小时检查一次更新时间，启用的价格来源满 24 小时后刷新。点击「同步价格」会立即重新请求来源。价格读取失败或已匹配模型缺失时保留上次有效记录并显示错误。价格同步不传模型密钥、文章、对话或批注。

## 调用接口

客户端通过 `GET /api/models` 查询各功能的站点默认模型、允许的选择方式和服务目录。使用默认模型时省略对应请求头。自选模型时，把 UTF-8 JSON 编码为无填充的 Base64URL 字符串，写入对应请求头。

| 请求 | 模型选择请求头 | 主要参数 |
| --- | --- | --- |
| `POST /api/highlight/suggest` | `X-Aipm-Highlight` | `page`、`title`、`blocks`、`palette`、`density` |
| `GET /api/summary` | `X-Aipm-Summary` | `page` |
| `POST /api/chat` | `X-Aipm-Assistant`，可同时提供 `X-Aipm-Summary` | `message`、`page`、`webMode`、`summaryRevision` |
| `GET /api/related` | 无 | `page` |

站点选择包含 `providerId` 和 `model`。个人选择包含 `protocol`、`baseUrl`、`model` 和 `apiKey`。编码只用于传输，反向代理应禁用以上请求头和请求正文的日志。聊天可设置 `allowSummary: false` 停用本轮总结生成。联网模式 `auto`、`always`、`off` 分别表示按需检索、主动检索、仅使用站内资料。

个人互动接口使用当前用户的 Bearer 会话，按 GitHub 数字 ID 确定作者。

- `GET /api/me/annotations?kind=annotation` 返回本人针对选中文字创建的批注，包含只划线、未填写正文的记录。`kind=comment` 返回本人对整篇文章发表的评论。分类查询返回 `annotations` 数组，其中包含 `target` 和 `replyCount`。省略 `kind` 时返回两类记录及其完整回复。
- `GET /api/me/replies` 返回本人在当前可读讨论下发表的 `replies`，包含本人在其他作者的公开讨论中发表的回复。每项提供回复 `id`、所属讨论 `annotationId`、文章路径、可见范围、正文、时间和直接回复对象 `replyTo`。上级回复被删除后 `replyTo` 为 `null`。讨论删除或转为其他作者的私有内容后，相关回复不再出现在列表中。
- `DELETE /api/annotations/:id/replies/:replyId` 单独删除回复并保留后续回复。`DELETE /api/annotations/:id` 删除整个讨论。

`GET /api/admin/config` 和 `POST /api/admin/config` 要求管理员会话。保存时提交读取到的 `version`，版本冲突返回 409。修改后需要重新获取公开模型目录。使用 `POST /api/models/test` 进行真实连接测试，测试站点密钥要求管理员会话。

- 管理配置的 `scorer` 包含 `providerId` 和 `model`，传入 `null` 关闭辅助评分。省略该字段会保留当前选择。
- `POST /api/models/discover` 传入 `protocol`、`baseUrl` 和 `apiKey`，返回模型条目和请求地址。管理员可用 `publicPricing: true` 替代密钥读取 New API 公开目录，或传 `providerId` 使用站点凭据。附加 `cached: true` 可以使用近期自动获取的目录。目录查询不发起生成请求。
- `POST /api/admin/prices` 传入 `protocol`、`baseUrl`、`models` 和 `priceSync` 预览价格，单独传入 `providerId` 则执行同步。`priceSync.source` 支持 `deepseek`、`openrouter`、`newapi`、`basellm`、`modelsdev`。后两者可选填 `vendor` 限定厂商，使用 `GET /api/admin/prices/vendors?source=basellm` 或 `source=modelsdev` 查询。
- `GET /api/me/library` 按当前会话返回文章记录，附加 `?saved=1` 仅返回收藏路径。`POST /api/me/library` 的 `action` 可以是 `read`、`save`、`unsave`、`remove`、`clear`。单篇操作需要 `page`，阅读与收藏需要 `title`，阅读还需要最高百分比 `progress`、当前位置比例 `position` 与浏览器的 `getTimezoneOffset()` 分钟数 `offset`。删除阅读记录保留收藏和批注。

## 数据与凭据

登录账号的书架由 `data/library/reading.sqlite` 按 GitHub 数字 ID 保存。单篇文章保存最近 730 个阅读日。备份时需要一并保存该数据库。访客书架只保存在当前浏览器，登录后保持独立。前台阅读满 8 秒后记录，用户可以在「阅读记录」中暂停当前浏览器的进度记录。

站点配置使用 AES-256-GCM 加密，存放在 `data/platform/platform.sqlite`。首次启动可配置至少 32 字节的 `PLATFORM_ENCRYPTION_KEY` 并在独立的密钥管理服务中保存。未配置时生成本机 `data/platform/platform.key`，请将密钥与数据库分别备份。重启时需要相同的密钥。切勿提交或分享数据目录、密钥及环境文件。

用户的个人模型名称和地址保存在本机，个人密钥只保存在当前标签页会话中。调用时由本站后端转发给指定的模型服务，管理台只统计匿名用量。删除个人服务或退出登录时清除对应凭据。访客和各 GitHub 账号分别保留本机对话，未标明归属的历史记录保留在浏览器中，不自动发送给模型。登录前主动选择的批注草稿需在原标签页恢复并由用户确认。服务地址解析、流式协议和测试细节见 [模型接口](bridge/README.md)。

## 真实验收

运行 `node --env-file="$HOME/.config/ai-pm-wiki/test.env" --test test/catalog-live.ts` 可使用已授权的 DeepSeek 和 Jev 配置检查模型目录、价格及评分模型选择。该检查只查询模型目录和价格，Jev 凭据仅用于本机配置检查。

在 Wiki 工作树中启动 MkDocs，设置 `PREVIEW_SITE` 指向回环地址，默认端口为 8036。以下命令在后端目录运行，使用项目授权的测试配置。测试会调用真实模型并消耗配额。

```bash
node --env-file="$HOME/.config/ai-pm-wiki/test.env" --test test/platform-live.ts
```

验收会启动独立服务，验证站点配置、越权访问、个人服务、引文定位、并发总结、联网检索、后续问答、用量与重启。需要保留服务进行界面验收时，在 Wiki 工作树根目录执行下列命令。

```bash
node --env-file="$HOME/.config/ai-pm-wiki/test.env" aipm-server/preview.ts
```
