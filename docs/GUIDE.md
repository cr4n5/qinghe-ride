# 青荷乘车码多用户服务使用指南

项目入口、Node.js 版本要求及三种部署方式见 [README](../README.md)。

## 1. 凭据类型

| 名称 | 含义 | 用途 |
| --- | --- | --- |
| 用户 Token | 本项目自行生成的调用凭据 | 调用 `/api/ride` |
| HZRCK Token | 人才系统登录态 | 打开官方乘车页及查询权益 |
| SMK Token | 市民卡账号登录态 | 换取 HZRCK Token |
| 登录请求体 | `validPwdLogin` 的 JSON Body | SMK Token 失效后重新登录 |

用户 Token 与三个上游凭据没有关系，建议使用管理页面的“随机生成”按钮创建。

## 2. 自动恢复顺序

```text
用户 Token
   ↓ 查找加密用户记录
使用 HZRCK Token 查询权益
   ├─ 成功 → 同时确认 Token 有效并取得余额、有效期
   └─ 失效 → 尝试 SMK Token
                    ├─ 有效 → 换取并校验 HZRCK Token
                    └─ 失效 → validPwdLogin
                                  ↓
                               新 SMK Token
                                  ↓
                               新 HZRCK Token
                                  ↓
                               查询权益并确认 Token
```

`getUserCouponList` 同时用于人才 Token 校验和余额查询，因此有效 Token 的正常路径只有一个上游请求。网络超时、上游 5xx 或响应格式异常会直接返回错误，不会继续密码登录。只有上游正常响应但 Token 被业务码判定为无效，或返回 400/401/403 时，才进入下一层。

## 3. 本地配置

把 `.dev.vars.example` 复制为 `.dev.vars`：

```env
ADMIN_PASSWORD=非空管理密码
DATA_KEY=非空且保持不变的字符串
HOST=0.0.0.0
PORT=8787
```

执行：

```powershell
npm start
```

浏览器访问 `http://127.0.0.1:8787`。手机测试时，将 `127.0.0.1` 换成电脑局域网 IP。

本地用户保存在 `.local-users.json`。记录已使用 `DATA_KEY` 加密，但仍应保护文件和 `.dev.vars`，不要上传或发送给他人。

## 4. 添加用户

1. 使用 `ADMIN_PASSWORD` 登录管理页。
2. 填写用户名称。
3. 点击“随机生成”创建用户 Token，也可以自行填写任意非空字符串。
4. 填写当前已有的 HZRCK Token、SMK Token 或登录请求体，至少一项。
5. 保存。

### 抓包获取登录请求体和 SMK Token

只需抓取市民卡 App 密码登录时 `validPwdLogin` 接口的一次成功请求及其响应，即可填写“登录请求体”和“市民卡 SMK Token”，无需另外抓取 HZRCK Token。

1. 在自己的设备上开启 HTTPS 抓包，然后在市民卡 App 中使用自己的账号进行密码登录。
2. 找到 `POST https://open.iconntech.com/unifyUser/validPwdLogin`，确认响应表示登录成功。
3. 将该请求的完整 JSON 请求体（Request Body）原样复制到管理页的“validPwdLogin 请求体 JSON”。不要复制 curl 命令或请求头，也不要修改其中的登录密文和设备参数。
4. 在同一次请求的 JSON 响应体（Response Body）中找到 `accessToken` 或 `token` 字段，将它的字符串值填写到“市民卡 SMK Token”。只填写 Token 值，不包含 JSON 引号、字段名或 `Bearer` 前缀。
5. “人才系统 Token”可以留空，保存后由服务使用 SMK Token 自动换取。

例如，若登录响应体为下面的结构，SMK Token 应填写 `YOUR_SMK_TOKEN` 对应的实际值：

```json
{
  "data": {
    "accessToken": "YOUR_SMK_TOKEN"
  }
}
```

响应中的 Token 字段层级以实际抓包结果为准。请求体和响应体均包含敏感凭据，只在本机查看并录入管理页，不要上传到仓库。

### 登录请求体示例

登录请求体只填写 JSON Body，不填写 curl 命令和请求头。例如：

```json
{
  "mobile": "手机号",
  "deviceId": "设备ID",
  "appVersion": "App版本",
  "deviceType": "设备型号",
  "base64EncryptedRc": "加密值",
  "appId": "App ID",
  "loginPwd": "加密后的登录密码",
  "touristId": "游客或设备ID"
}
```

这些字段具有登录能力，应视为密码。不要使用文档中的占位符进行真实调用。

## 5. 调用乘车接口

请求：

```http
POST https://YOUR_WORKER_HOST/api/ride
Authorization: Bearer YOUR_USER_TOKEN
```

PowerShell 示例：

```powershell
$headers = @{ Authorization = 'Bearer YOUR_USER_TOKEN' }
Invoke-RestMethod -Method Post -Uri 'https://YOUR_WORKER_HOST/api/ride' -Headers $headers
```

返回内容：

```json
{
  "remainingAmount": "18.50",
  "couponTitle": "剩余18.50元",
  "expireEndTime": "2026-12-31",
  "url": "https://talent.hzrcm.cn/exthtml/youngTalentCard/freeCoderide/#/byBus?token=..."
}
```

手机快捷指令可以依次执行：

1. “获取 URL 内容”，方法选择 POST，添加 `Authorization` 请求头。
2. 从返回字典读取 `remainingAmount`、`expireEndTime` 和 `url`。
3. 显示余额与有效期。
4. 使用“打开 URL”打开 `url`。

## 6. Cloudflare KV

线上 Worker 必须绑定名为 `USER_STORE` 的 KV Namespace。管理页面保存的每个用户记录会使用 AES-GCM 加密，另以用户 Token 的 SHA-256 值建立查询索引。

`ADMIN_PASSWORD` 和 `DATA_KEY` 应配置为 Worker Secret：

```powershell
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put DATA_KEY
```

不要把它们直接写进 `wrangler.jsonc`。

## 7. 排错

- “请绑定 USER_STORE”：线上 Worker 缺少 KV 绑定。
- “用户数据无法解密”：当前 `DATA_KEY` 与保存记录时不同。
- “用户 Token 无效”：Authorization 值错误、用户已删除或用户 Token 已修改。
- “现有 Token 均已失效”：没有可用 Token，且该用户未保存登录请求体。
- “权益查询失败”：人才 Token 虽通过校验，但权益接口返回了非成功业务码。
- “未查询到可用权益”：响应中没有 `couponUseType === "subway"` 的券。

由于上游接口和响应结构可能变化，真实使用前应在官方 App 中确认账号、权益和乘车码状态正常。
