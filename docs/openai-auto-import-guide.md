# OpenAI 账户自动导入工具

> 自动化导入 OpenAI (Codex) 账户，支持邮箱验证码自动获取、强制隐私模式、代理自动切换

## 目录

- [快速开始](#快速开始)
- [配置说明](#配置说明)
- [使用方法](#使用方法)
- [账户命名规则](#账户命名规则)
- [常见问题](#常见问题)
- [经验教训](#经验教训)

---

## 快速开始

### 前置条件

1. 确保代理已启动（如 M78 加速器、Clash 等）
2. 确保 Redis 服务正在运行
3. 准备好 OpenAI 账户信息（邮箱、密码、邮箱密码）

### 三步导入

```bash
# 1. 复制配置模板
cp config/openai-accounts.example.json config/openai-accounts.json

# 2. 编辑配置文件，添加账户（见下方格式）
# 使用任意编辑器打开 config/openai-accounts.json

# 3. 运行导入脚本
node scripts/openai-auto-login-import.js
```

---

## 配置说明

### 账户配置文件格式

编辑 `config/openai-accounts.json`：

```json
{
  "accounts": [
    {
      "email": "user1@outlook.com",
      "password": "OpenAI登录密码",
      "emailPassword": "邮箱密码(用于获取验证码)"
    },
    {
      "email": "user2@outlook.com",
      "password": "OpenAI登录密码",
      "emailPassword": "邮箱密码"
    }
  ]
}
```

| 字段 | 说明 |
|------|------|
| `email` | OpenAI 账户邮箱 |
| `password` | OpenAI 登录密码 |
| `emailPassword` | 邮箱密码，用于通过 API 获取验证码 |

### 脚本配置项

在 `scripts/openai-auto-login-import.js` 中修改 `CONFIG` 对象：

```javascript
const CONFIG = {
  // 代理配置（仅用于登录流程）
  proxy: {
    type: 'http',      // http 或 socks5
    host: '127.0.0.1',
    port: 7897
  },

  // 【重要】必须为 false，否则 Docker 环境无法使用账户
  saveProxyToAccount: false,

  // 代理切换工具路径
  proxyToolPath: 'C:\\Program Files\\m78jiasuqi\\M78加速器.exe',

  // 自动切换代理
  autoSwitchProxy: true,
  switchProxyAfterFailures: 2,  // 连续失败 2 次后切换

  // 邮件验证码 API
  emailApiBase: 'https://ms.lqqq.cc/web',

  // 浏览器模式
  headless: false,  // false = 显示浏览器窗口

  // 跳过已存在的账户
  skipExisting: false,

  // 账户属性
  accountType: 'shared',
  priority: 50
}
```

### 关键配置说明

| 配置项 | 推荐值 | 说明 |
|--------|--------|------|
| `saveProxyToAccount` | `false` | **必须为 false**，Docker 容器内 127.0.0.1 不可访问宿主机 |
| `headless` | `false` | 建议 false，方便观察登录过程和调试 |
| `autoSwitchProxy` | `true` | 遇到 IP 限制时自动切换代理 |
| `skipExisting` | `false` | false = 强制重新导入，true = 跳过已存在的账户 |

---

## 使用方法

### 方式一：使用配置文件（推荐）

```bash
# 创建配置文件
cp config/openai-accounts.example.json config/openai-accounts.json

# 编辑配置文件添加账户
notepad config/openai-accounts.json

# 运行导入
node scripts/openai-auto-login-import.js
```

### 方式二：直接修改脚本

编辑 `scripts/openai-auto-login-import.js`，在 `ACCOUNTS` 数组中添加账户：

```javascript
const ACCOUNTS = [
  {
    email: 'user1@outlook.com',
    password: 'OpenAI密码',
    emailPassword: '邮箱密码'
  },
  {
    email: 'user2@outlook.com',
    password: 'OpenAI密码',
    emailPassword: '邮箱密码'
  }
]
```

然后运行：

```bash
node scripts/openai-auto-login-import.js
```

---

## 账户命名规则

导入的账户会自动命名：

| 场景 | 命名格式 | 示例 |
|------|----------|------|
| Team 为 Personal | `邮箱前缀-序号` | `laoxue206418-1` |
| 有真实 Team 名称 | `TeamName-序号-邮箱前缀` | `myteem-1-user123` |
| 同邮箱多次导入 | 序号自动递增 | `laoxue206418-2` |

---

## 常见问题

### 1. "Oops, an error occurred!" 错误

**原因**：IP 被 OpenAI 限制或需要人机验证

**解决**：
- 脚本会自动切换代理（如果配置了 `autoSwitchProxy: true`）
- 手动切换代理 IP 后重试
- 等待一段时间后重试

### 2. Cloudflare 验证超时

**原因**：代理 IP 被 Cloudflare 标记

**解决**：更换代理 IP

### 3. 验证码获取失败

**原因**：邮件系统延迟

**解决**：脚本会自动等待最多 120 秒，通常会自动获取到

### 4. Docker 环境账户无法使用（500 错误）

**原因**：代理配置保存到了账户中，Docker 容器内无法访问 127.0.0.1

**解决**：确保 `saveProxyToAccount: false`

### 5. 账户创建成功但 API 调用失败

**检查步骤**：
1. 确认账户没有保存代理配置
2. 检查 Redis 中账户的 `proxy` 字段是否为空
3. 重新导入账户（设置 `skipExisting: false`）

---

## 经验教训

### 必须遵守的规则

1. **不要保存代理到账户**
   ```javascript
   saveProxyToAccount: false  // 必须为 false
   ```
   原因：Docker 容器内 127.0.0.1 指向容器自己，不是宿主机

2. **隐私模式实现**
   - 使用临时 `userDataDir` 实现真正的隐私模式
   - 每次启动浏览器使用独立的临时目录
   - 关闭浏览器后自动清理临时目录
   - **注意**：`puppeteer-extra` 的 `createBrowserContext()` 不是真正的隐私模式

3. **M78 代理切换**
   - 通过 RESTful API（端口 39798）自动切换节点
   - API: `PUT http://127.0.0.1:39798/proxies/M78%E6%98%9F%E4%BA%91`
   - **重要**：修改配置文件无效，M78 启动时会重置配置
   - 日本、美国节点成功率较高

4. **验证码检测**
   - 检测关键词：verification、code、verify、OTP、one-time
   - 同时检测 `input[name="code"]` 选择器
   - 超时等待最多 120 秒

5. **账户被限制（重要！）**
   - **表现**：所有代理节点都显示 "Oops, an error occurred!"
   - **原因**：同一账户短时间内多次登录失败，被 OpenAI 标记为可疑
   - **触发条件**：
     - 频繁切换代理节点尝试登录
     - 多次输入错误/过期的验证码
     - 短时间内多次 OAuth 授权请求
   - **解决方案**：
     - 等待数小时（通常 2-6 小时）让限制自动解除
     - 使用其他未被限制的账户
     - 如果有有效的 refresh token，使用 `openai-refresh-token-import.js`
   - **预防措施**：
     - 每次登录失败后等待较长时间再重试（建议 5-10 分钟）
     - 不要频繁切换代理节点
     - 确保验证码获取逻辑正确，避免使用过期验证码
     - 批量导入时，每个账户之间增加间隔时间

6. **多Team导入的限制**
   - Refresh Token 只包含当前选中 Team 的信息
   - 要导入多个 Team，必须通过浏览器登录方式
   - 每个 Team 需要单独完成 OAuth 授权流程
   - 如果账户被限制，只能等待限制解除后重试

### 最佳实践

- 每次导入前确保代理正常工作
- 使用 `headless: false` 观察登录过程
- 批量导入时保持网络稳定
- 导入完成后验证账户可用性
- 同账户多 Team 时复用浏览器实例，不同账户间清除缓存
- **失败后等待**：配置 `failureWaitMs` 避免频繁重试
- **账户间隔**：配置 `accountIntervalMs` 避免被识别为自动化攻击

---

## 文件结构

```
laude-relay-service/
├── config/
│   ├── openai-accounts.example.json  # 账户配置模板
│   └── openai-accounts.json          # 实际账户配置（需创建）
├── scripts/
│   └── openai-auto-login-import.js   # 主导入脚本
└── docs/
    └── openai-auto-import-guide.md   # 本文档
```

---

## 相关命令

```bash
# 导入账户
node scripts/openai-auto-login-import.js

# 查看账户数量
node -e "
require('dotenv').config();
const redis = require('./src/models/redis');
redis.connect().then(async () => {
  const keys = await redis.getClientSafe().keys('openai:account:*');
  console.log('账户数量:', keys.filter(k => !k.includes('index')).length);
  redis.disconnect();
});
"
```
