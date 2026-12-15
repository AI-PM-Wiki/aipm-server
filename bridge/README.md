# 模型接口

统一服务调用 `forward(req, res, config)`，传入已授权的 Anthropic Messages 请求和平台解析出的模型配置。调用方负责身份验证、请求数量和费用管理。请求完成后返回输入与输出 Token 数，流式请求还返回首个内容增量的等待时间。失败时接口发送脱敏错误并抛出异常，调用方需要记录失败状态。

## 模型服务设置

- Anthropic Messages 支持服务根地址、版本路径和完整的 Messages 端点。请求使用站点选定的模型和密钥。
- OpenAI Chat Completions 支持服务根地址、版本路径和完整的 Chat Completions 端点。流式服务需要支持 `stream_options.include_usage` 并返回用量。助手需要工具调用能力，上传图片需要模型支持图像输入。
- 所有端点需要支持公网 HTTPS。每次建立连接都会校验解析结果，固定连接地址并使用原域名进行 TLS 校验。接口不跟随重定向。
- 默认使用系统 DNS。在本机代理将域名解析到保留地址时，可设置 `AIPM_PROVIDER_DNS=cloudflare`。此时会向 Cloudflare 的加密 DNS 服务提交模型服务的域名。

## 验证

在后端仓库根目录安装依赖并运行本地检查。使用 Node.js 26。

```bash
npm --prefix agent-server ci
npm --prefix annotation-server ci
npm --prefix bridge ci
npm --prefix bridge run typecheck
npm --prefix bridge test
```

真实模型检查通过 SDK 执行两次调用，验证普通回答、流式工具调用、工具参数转换与用量。每次检查均会消耗供应商配额。使用已授权环境文件，保持密钥仅供当前测试进程读取。

| 协议 | 环境变量 |
| --- | --- |
| Anthropic Messages | `AIPM_REAL_MODEL_BASE_URL`、`AIPM_REAL_MODEL_API_KEY`、`AIPM_REAL_MODEL_NAME` |
| OpenAI Chat Completions | `AIPM_REAL_CHAT_BASE_URL`、`AIPM_REAL_CHAT_API_KEY`、`AIPM_REAL_CHAT_NAME` |

存在 `AIPM_REAL_CHAT_BASE_URL` 时选择 Chat Completions，两个协议分别读取对应的地址和密钥。

```bash
node --env-file="$HOME/.config/ai-pm-wiki/test.env" --test bridge/test/live.ts
```
