# Agnes 中转服务

Cloudflare Workers 的出口 IP 是共享的，Agnes/Claude 前面的 WAF 会对其中一部分 IP 返回
`error 1015`。这不是一次性的超时，重试同一个 Worker 不会恢复。

这个中转服务跑在**非 Cloudflare** 的服务器上（例如现有的 Hetzner 机器）。Worker 把
Claude 请求先发给中转，Agnes 看到的是中转服务器的干净出口 IP，从而绕开 1015。
Worker 里已内置回退顺序：

1. `AGNES_RELAY_URL`（如果配置了）
2. `AGNES_BASE_URL`（如果配置了，支持逗号分隔多个）
3. `https://apihub.agnes-ai.cn/v1`、`https://apihub.agnes-ai.com/v1`

中转不可用时，Worker 仍会按原顺序直连 Agnes，不会让 Claude 模型整体不可用。

## 快速启动

要求 Node.js 18+，无第三方依赖。

```bash
export AGNES_RELAY_TOKEN='换成一串足够长的随机值'
export AGNES_UPSTREAM='https://apihub.agnes-ai.cn/v1'
export HOST='127.0.0.1'
export PORT='8787'
node relay/server.mjs
```

健康检查：

```bash
curl -s http://127.0.0.1:8787/healthz
# {"ok":true}
```

验证转发（需要真实 Key）：

```bash
curl -sN http://127.0.0.1:8787/v1/chat/completions \
  -H "X-Relay-Token: $AGNES_RELAY_TOKEN" \
  -H "Authorization: Bearer $AGNES_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"agnes-3.0-flash","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

## 在 Render 上运行（无需 VPS）

本目录已经包含 Render Blueprint 配置 `render.yaml` 和 `package.json`。Render 会以
`node server.mjs` 启动，并自动提供公网 HTTPS 地址。

### 1. 准备一个 GitHub 仓库

Render 需要从 Git 仓库部署。新建一个仓库，把**本 `relay` 目录里的内容**上传到仓库根目录：

```text
server.mjs
package.json
render.yaml
README.md
```

不要把上层的整个 `C:\huangrx` 仓库上传，除非你愿意让 Render 读取整个项目。

### 2. 在 Render 创建 Blueprint

1. 登录 <https://dashboard.render.com>。
2. 点击 **New → Blueprint**，连接 GitHub 并选择刚才的仓库。
3. Render 会读取 `render.yaml`，服务名默认是 `agnes-relay`。
4. 在环境变量提示中填写 `AGNES_RELAY_TOKEN`：
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
   把输出保存好，Worker 后面要填同一个值。
5. 选择 Free 或 Starter 计划并部署。

### 3. 检查 Render 服务

部署完成后，Render 会给出类似地址：

```text
https://agnes-relay-xxxx.onrender.com
```

先检查健康接口：

```bash
curl -s https://agnes-relay-xxxx.onrender.com/healthz
# {"ok":true}
```

> Free 计划闲置约 15 分钟后会休眠，第一次请求需要冷启动，可能等待几十秒。
> 想让 Agnes 始终可用，建议改成 `starter` 计划。

### 4. 配置 Worker

`AGNES_RELAY_URL` 必须带 `/v1` 后缀：

```bash
npx wrangler secret put AGNES_RELAY_TOKEN
# 粘贴 Render 里设置的同一个 Token

npx wrangler secret put AGNES_RELAY_URL
# 输入：https://agnes-relay-xxxx.onrender.com/v1

npx wrangler deploy
```

然后检查：

```bash
curl -s https://hrxai.pages.dev/api/health
```

返回中出现 `"agnesRelay": true` 即表示 Worker 已优先走 Render 中转。

### Render 注意事项

- 必须设置 `HOST=0.0.0.0`，否则 Render 的健康检查和公网代理无法访问服务。
- `PORT` 不需要手动设置，Render 会自动注入，`server.mjs` 会读取。
- 如果仍然遇到 `1015`，说明 Render 当前区域的出口 IP 也被 Agnes 拦截，可以尝试更换
  `region`（例如 `oregon`、`frankfurt`、`singapore`）后重新部署。
- 中转服务的公网地址可以公开，但 `AGNES_RELAY_TOKEN` 必须保密；泄露后立即在 Render
  和 Worker 两处同时更换。
- Render 免费服务可能因休眠导致首次请求很慢，关键业务请使用付费计划或自己的 VPS。

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `AGNES_RELAY_TOKEN` | 是 | Worker 与中转共享的密钥，通过 `X-Relay-Token` 发送。未设置时服务拒绝启动。 |
| `AGNES_UPSTREAM` | 否 | Agnes API 根地址，默认 `https://apihub.agnes-ai.cn/v1`。 |
| `AGNES_API_KEY` | 否 | 如果设置，中转使用这把 Key；否则透传 Worker 发来的 `Authorization`。 |
| `HOST` | 否 | 监听地址，默认 `127.0.0.1`。 |
| `PORT` | 否 | 监听端口，默认 `8787`。 |

## 配置 Worker

`AGNES_RELAY_TOKEN` 必须放在 Worker secret 里，不要写进仓库。以下命令需在**官方 `hrxai` 账号**的凭据下、于仓库根目录执行（`wrangler.jsonc` 已指向 `chat` Worker）：

```bash
npx wrangler secret put AGNES_RELAY_TOKEN
```

`AGNES_RELAY_URL` 指向中转的 `/v1` 根路径（Worker 会自行拼接 `/chat/completions`）：

```bash
npx wrangler secret put AGNES_RELAY_URL
# 输入：https://relay.example.com/v1
```

也可以在 `wrangler.jsonc` 的 `vars` 里配置非敏感的 `AGNES_RELAY_URL`，但推荐统一用
secret。修改后重新部署 Worker 才会生效。

## TLS 与反向代理

不要直接把 8787 暴露到公网。推荐 Caddy 自动签发证书：

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787 {
        flush_interval -1
    }
}
```

`flush_interval -1` 很重要，否则 Caddy 可能缓冲 SSE，聊天会变成一次性输出。

Nginx 等价配置：

```nginx
location /v1/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    chunked_transfer_encoding on;
}
```

## systemd

```ini
# /etc/systemd/system/agnes-relay.service
[Unit]
Description=Agnes relay for HRX AI
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=relay
WorkingDirectory=/opt/agnes-relay
EnvironmentFile=/etc/agnes-relay.env
ExecStart=/usr/bin/node /opt/agnes-relay/server.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

`/etc/agnes-relay.env`（权限 `600`，属主为运行用户）：

```bash
AGNES_RELAY_TOKEN=换成一串足够长的随机值
AGNES_UPSTREAM=https://apihub.agnes-ai.cn/v1
HOST=127.0.0.1
PORT=8787
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agnes-relay
sudo systemctl status agnes-relay
```

## 安全说明

- 中转只接受 `POST /v1/chat/completions`，其他路径返回 404。
- 未携带正确 `X-Relay-Token` 的请求返回 401；token 比较使用恒定时间比较。
- 请求体上限 8 MB，上游整体超时 5 分钟。
- 转发时不会把 `X-Relay-Token` 发给 Agnes。
- `AGNES_RELAY_TOKEN` 等同于中转的调用凭据，泄露后请立即轮换并重新部署 Worker secret。
- 如果中转也遇到 1015，说明该服务器的 IP 同样被拉黑，需要更换出口 IP 或联系 Agnes。
- 建议在防火墙上只放行反向代理端口，8787 仅监听 `127.0.0.1`。
