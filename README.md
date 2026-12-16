# 青荷乘车码多用户服务

支持 Node.js、Docker Compose 和 Cloudflare Workers，管理多名用户的市民卡/人才系统凭据，并为每名用户提供独立的调用 Token。接口自动检查和恢复人才 Token，最后返回剩余金额、过期时间以及官方乘车码 URL。

## 仓库与目录

```sh
git clone https://github.com/cr4n5/qinghe-ride.git
cd qinghe-ride
```

| 文件 | 用途 |
| --- | --- |
| `worker.mjs` | 核心接口和管理页面，供 Workers 与本地服务共用 |
| `local-server.mjs` | Node.js HTTP 服务和本地文件存储适配 |
| `test.mjs` | 使用模拟上游接口的自动化测试 |
| `.dev.vars.example` | 环境变量模板，不含真实凭据 |
| `docker-compose.yml` / `nginx.conf` | 容器启动配置与 Nginx 反向代理示例 |
| `wrangler.jsonc` | Cloudflare Workers 部署配置 |
| [docs/GUIDE.md](docs/GUIDE.md) | 凭据录入、手机调用和排错指南 |
| `LICENSE` | Apache License 2.0 许可证 |

真实配置 `.dev.vars`、用户数据 `.local-users.json`、日志和 `ssl/` 证书目录均保留在本机，不提交到 Git。

## 工作流程

调用方请求 `POST /api/ride` 并携带自己的用户 Token：

1. Worker 使用已保存的 `HZRCK Token` 请求 `getUserCouponList`；成功时同时完成 Token 校验、余额和过期时间查询。
2. 失败时，使用 `SMK Token` 依次调用 `changeToken`、`getHzrckToken`，再查询权益。
3. `SMK Token` 也失效时，使用保存的 `validPwdLogin` 请求体重新登录，再执行 Token 转换和权益查询。
4. 返回余额、过期时间及只带 `token` 参数的官方乘车码 URL。

上游网络故障不会触发密码登录降级，避免因临时故障重复提交登录凭据。

## 管理页面

访问 Worker 根地址，输入 `ADMIN_PASSWORD` 后可以添加、编辑和删除用户。每个用户包含：

- 名称。
- 用户 Token：调用本 Worker 时使用，与市民卡 Token 无关。
- 人才系统 Token，可选。
- 市民卡 SMK Token，可选。
- `validPwdLogin` 的完整 JSON 请求体，可选。

至少填写后三项中的一项。动态用户数据使用 `DATA_KEY` 经 AES-GCM 加密后保存，用户 Token 仅以 SHA-256 索引进行查找。

## 本地运行

需要 Node.js 24 或更新版本。复制 `.dev.vars.example` 为 `.dev.vars`：

```powershell
Copy-Item .dev.vars.example .dev.vars
```

随后填入实际配置：

```env
ADMIN_PASSWORD=非空管理密码
DATA_KEY=非空且保持不变的字符串
HOST=0.0.0.0
PORT=8787
```

启动：

```powershell
npm start
```

本地 Node 服务使用 `.local-users.json` 模拟 Workers KV。该文件和 `.dev.vars` 已被 Git 忽略。手机与电脑连接同一局域网后访问 `http://电脑局域网IP:8787`。

管理密码、数据密钥和用户 Token 均不限制长度，但必须非空。`DATA_KEY` 变更后，已经保存的用户数据将无法解密。请妥善备份该值，不要提交到仓库。

## Cloudflare 部署

先通过锁文件安装开发和部署工具，再创建 Workers KV 命名空间，并在 Worker 中增加绑定：

```powershell
npm ci
```

```text
变量名：USER_STORE
类型：KV Namespace
```

可以通过 Cloudflare 控制台创建，也可以使用 Wrangler：

```powershell
npx wrangler kv namespace create USER_STORE
```

按照命令输出把 KV 绑定写入 `wrangler.jsonc`，在现有配置中增加以下字段，并将占位符替换成实际命名空间 ID：

```json
"kv_namespaces": [
  { "binding": "USER_STORE", "id": "YOUR_KV_NAMESPACE_ID" }
]
```

然后设置两个 Secret：

```powershell
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put DATA_KEY
npx wrangler deploy
```

凭据均从管理页面录入，不再使用全局 `SMK_TOKEN`、`HZRCK_TOKEN`、`COUPON_ID` 或 `USER_COUPON_ID`。

## Docker Compose + 已有 Nginx

Compose 只启动 Node 服务，并把当前目录挂载到容器的 `/app`。Node 直接读取当前目录中的 `.dev.vars`，用户记录继续保存在当前目录的 `.local-users.json`。

启动：

```powershell
docker compose up -d
```

应用只映射到宿主机回环地址 `127.0.0.1:8787`，不会直接暴露到公网。已有 Nginx 使用：

```nginx
proxy_pass http://127.0.0.1:8787;
```

Nginx 在标准 `443` 端口提供 HTTPS，并将 `80` 端口的 HTTP 请求重定向到 HTTPS。示例同时监听 IPv4 和 IPv6，仅启用 TLS 1.2 / 1.3：

仓库中的 `nginx.conf` 仅作为示例，应通过主配置的 `http` 上下文加载（例如放入 `/etc/nginx/conf.d/`）。使用前将 `example.com` 和证书路径替换为自己的配置；示例证书路径采用 Let's Encrypt 常见目录结构，需提前准备有效证书。访问时无需填写端口：

```text
https://example.com/
```

保存配置后，执行 `nginx -t` 检查配置，通过后执行 `nginx -s reload` 重新加载。

查看日志或停止：

```powershell
docker compose logs -f
docker compose down
```

停止容器不会删除当前目录中的 `.local-users.json`。

## 调用接口

```http
POST /api/ride
Authorization: Bearer YOUR_USER_TOKEN
```

成功响应示例：

```json
{
  "remainingAmount": "18.50",
  "couponTitle": "剩余18.50元",
  "expireEndTime": "2026-12-31",
  "url": "https://talent.hzrcm.cn/exthtml/youngTalentCard/freeCoderide/#/byBus?token=..."
}
```

`remainingAmount` 是从 `couponTitle` 展示文案中提取的数字；原始文案也会一并返回。

## 上游接口

| 用途 | 接口 |
| --- | --- |
| 市民卡 Token 转换 | `https://open.iconntech.com/unifyUser/changeToken` |
| 获取人才 Token | `.../home/getHzrckToken` |
| 市民卡密码登录 | `https://open.iconntech.com/unifyUser/validPwdLogin` |
| 查询余额与有效期 | `.../qinghe/getUserCouponList` |

权益查询的业务成功码按 `PY0000` 判断，它同时承担人才 Token 校验。`validPwdLogin` 的响应必须能找到 `accessToken` 或 `token` 字段，之后还会通过转换和权益接口确认其有效性。

## 安全说明

- 管理页面使用 HttpOnly、SameSite Cookie；生产环境必须通过 HTTPS 访问。
- `validPwdLogin` 请求体包含可重放的敏感凭据，只应保存自己的账号。
- 不要在聊天、日志、代码或公开仓库中粘贴真实手机号、设备 ID、登录密文或 Token。
- 泄露用户 Token 后，应在管理页面重新生成并保存。
- 泄露 `ADMIN_PASSWORD` 或 `DATA_KEY` 后应立即轮换；轮换 `DATA_KEY` 前需重新录入全部用户。

## 测试

```powershell
npm run check
npm test
```

测试覆盖管理登录、加密存储、用户增删改、三层 Token 恢复、余额查询、跨站限制和错误脱敏。所有上游请求都使用模拟响应，不包含真实凭据。GitHub Actions 会在推送和 Pull Request 时执行语法检查及测试。
