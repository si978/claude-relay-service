#!/usr/bin/env node
/**
 * OpenAI 账户自动登录导入工具
 * 支持邮箱验证码自动获取、隐私模式、M78代理自动切换、多Team独立授权
 *
 * 使用方法:
 *   node scripts/openai-auto-login-import.js
 *
 * ============================================================
 * 经验教训和最佳实践 (重要!)
 * ============================================================
 *
 * 1. 代理配置:
 *    - 浏览器登录需要代理访问 OpenAI
 *    - 但账户创建时不要保存代理到账户配置！
 *    - 原因: Docker 容器内 127.0.0.1 指向容器自己，不是宿主机
 *    - 解决: saveProxyToAccount 设为 false
 *
 * 2. 隐私模式:
 *    - 使用临时 userDataDir 实现真正的隐私模式
 *    - 每次启动浏览器使用独立的临时目录
 *    - 关闭浏览器后自动清理临时目录
 *    - 注意: puppeteer-extra 的 createBrowserContext() 不是真正的隐私模式
 *
 * 3. 命名规范:
 *    - 格式: TeamName-序号-邮箱前缀
 *    - 当 Team 名称是 "Personal" 时，使用邮箱前缀作为 Team 名称
 *    - 避免重复: 如果 TeamName 和邮箱前缀相同，简化为 邮箱前缀-序号
 *
 * 4. 常见失败原因:
 *    - "Oops, an error occurred!" - IP 被限制或需要人机验证
 *    - Cloudflare 验证超时 - 需要更换代理 IP
 *    - 验证码过期 - 邮件系统延迟，需要等待新验证码
 *    - "The verification code is required" - 验证码检测失败
 *
 * 5. M78 代理切换:
 *    - 通过 RESTful API (端口 39798) 自动切换节点
 *    - API: PUT http://127.0.0.1:39798/proxies/M78%E6%98%9F%E4%BA%91
 *    - 修改配置文件无效，M78 启动时会重置配置
 *    - 连续失败 switchProxyAfterFailures 次后自动切换
 *
 * 6. 多Team支持 (完整实现):
 *    - multiTeamMode: true - 为每个Team单独进行OAuth授权
 *    - 工作流程:
 *      1) 首次登录，在Team选择页面从DOM提取所有Team列表
 *      2) 为每个Team单独完成OAuth授权流程
 *      3) 每个Team获得独立的access_token和refresh_token
 *    - 同账户多Team: 复用浏览器实例，不清除缓存
 *    - 不同账户: 清除缓存，可切换代理
 *    - teamIndexes: [] - 指定要导入的Team索引（空数组表示全部）
 *
 * 7. Refresh Token:
 *    - Refresh Token 有有效期，过期后必须重新浏览器登录
 *    - 错误: "Could not validate your refresh token"
 *    - 建议: 导入成功后及时备份新的 refresh token
 *
 * 8. Cloudflare 验证:
 *    - 表现: 页面标题为 "Just a moment..." 且长时间无法通过
 *    - 解决: 更换代理节点（日本、美国节点成功率较高）
 *
 * 9. 账户被限制 (重要!):
 *    - 表现: 所有代理节点都显示 "Oops, an error occurred!"
 *    - 原因: 同一账户短时间内多次登录失败，被 OpenAI 标记为可疑
 *    - 触发条件:
 *      a) 频繁切换代理节点尝试登录
 *      b) 多次输入错误/过期的验证码
 *      c) 短时间内多次 OAuth 授权请求
 *    - 解决方案:
 *      a) 等待数小时（通常 2-6 小时）让限制自动解除
 *      b) 使用其他未被限制的账户
 *      c) 如果有有效的 refresh token，使用 openai-refresh-token-import.js
 *    - 预防措施:
 *      a) 每次登录失败后等待较长时间再重试（建议 5-10 分钟）
 *      b) 不要频繁切换代理节点
 *      c) 确保验证码获取逻辑正确，避免使用过期验证码
 *      d) 批量导入时，每个账户之间增加间隔时间
 *
 * 10. 多Team导入的限制:
 *    - Refresh Token 只包含当前选中 Team 的信息
 *    - 要导入多个 Team，必须通过浏览器登录方式
 *    - 每个 Team 需要单独完成 OAuth 授权流程
 *    - 如果账户被限制，只能等待限制解除后重试
 * ============================================================
 */

const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '../.env') })

const puppeteer = require('puppeteer-extra')
const StealthPlugin = require('puppeteer-extra-plugin-stealth')
const crypto = require('crypto')
const axios = require('axios')
const { exec } = require('child_process')

puppeteer.use(StealthPlugin())

const redis = require('../src/models/redis')
const openaiAccountService = require('../src/services/openaiAccountService')
const ProxyHelper = require('../src/utils/proxyHelper')

// ============================================================
// 待导入账户列表 (修改此处添加新账户)
// ============================================================

const ACCOUNTS = [
  // 格式: { email, password, emailPassword }
  // 示例: { email: 'user@outlook.com', password: 'OpenAI密码', emailPassword: '邮箱密码' },
]

// ============================================================
// 配置 (根据需要修改)
// ============================================================

const CONFIG = {
  // 浏览器和HTTP请求使用的代理（仅用于登录流程）
  proxy: {
    type: 'http',
    host: '127.0.0.1',
    port: 7897
  },

  // 【重要】不要将代理保存到账户！Docker 容器内 127.0.0.1 不可访问宿主机
  saveProxyToAccount: false,

  // 代理切换工具路径 (M78 加速器)
  proxyToolPath: 'C:\\Program Files\\m78jiasuqi\\M78加速器.exe',

  // 失败后是否自动切换代理
  autoSwitchProxy: true,

  // 连续失败多少次后切换代理
  switchProxyAfterFailures: 2,

  // 邮件验证码 API 地址
  emailApiBase: 'https://ms.lqqq.cc/web',

  // 是否使用无头模式 (false = 显示浏览器窗口，方便调试)
  headless: false,

  // 是否跳过已存在的邮箱/Team (false = 强制重新导入)
  skipExisting: false,

  // 账户类型和优先级
  accountType: 'shared',
  priority: 50,

  // 超时和重试
  timeout: 180000,
  maxRetries: 3,

  // ============================================================
  // 防止账户被限制的配置 (重要!)
  // ============================================================
  // 每次登录失败后等待的时间（毫秒）
  // 建议: 5-10分钟，避免频繁重试触发 OpenAI 的限制
  failureWaitMs: 5 * 60 * 1000, // 5分钟

  // 每个账户之间的间隔时间（毫秒）
  // 建议: 批量导入时增加间隔，避免被识别为自动化攻击
  accountIntervalMs: 30 * 1000, // 30秒

  // 同一账户多Team导入时，每个Team之间的间隔（毫秒）
  teamIntervalMs: 10 * 1000, // 10秒

  // ============================================================
  // 多Team支持配置
  // ============================================================
  // 是否启用真正的多Team支持（每个Team单独OAuth授权）
  // true: 为每个Team单独进行OAuth授权，获取独立的token
  // false: 只进行一次OAuth授权，所有Team共享同一个token
  multiTeamMode: true,

  // 指定要导入的Team索引列表（从0开始）
  // 空数组 [] 表示导入所有Team
  // 例如: [0, 2] 表示只导入第1个和第3个Team
  teamIndexes: [],

  // 指定要导入的Team名称列表
  // 空数组 [] 表示不按名称过滤
  // 例如: ['MyTeam', 'WorkTeam'] 表示只导入这两个Team
  teamNames: []
}

// ============================================================
// 从配置文件加载账户 (如果 ACCOUNTS 为空)
// ============================================================

function loadAccountsFromConfig() {
  if (ACCOUNTS.length > 0) {
    return ACCOUNTS
  }

  const configPath = path.join(__dirname, '../config/openai-accounts.json')
  const fs = require('fs')

  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      if (config.accounts && Array.isArray(config.accounts)) {
        console.log(`从配置文件加载了 ${config.accounts.length} 个账户`)
        return config.accounts
      }
    } catch (e) {
      console.error(`读取配置文件失败: ${e.message}`)
    }
  }

  console.log('提示: 在 ACCOUNTS 数组中添加账户，或创建 config/openai-accounts.json 配置文件')
  console.log('参考: config/openai-accounts.example.json')
  return []
}

// 全局失败计数器（用于代理切换）
let consecutiveFailures = 0

const OPENAI_CONFIG = {
  BASE_URL: 'https://auth.openai.com',
  CLIENT_ID: 'app_EMoamEEZ73f0CkXaXp7hrann',
  REDIRECT_URI: 'http://localhost:1455/auth/callback',
  SCOPE: 'openid profile email offline_access'
}

// ============================================================
// 代理切换功能
// ============================================================

// M78 可用节点列表（按优先级排序）
const M78_NODES = [
  '🇺🇸美国01', '🇺🇸美国02', '🇺🇸美国03',
  '🇯🇵日本01', '🇯🇵日本02', '🇯🇵日本03',
  '🇸🇬新加坡01', '🇸🇬新加坡02', '🇸🇬新加坡03',
  '🇭🇰香港01 家宽(推荐)', '🇭🇰香港02 家宽', '🇭🇰香港03 家宽',
  '🇨🇳台湾01', '🇨🇳台湾02', '🇨🇳台湾03',
  '🇰🇷韩国', '🇬🇧英国', '🇩🇪德国', '🇳🇱荷兰'
]
let currentNodeIndex = 0

async function switchProxy() {
  log('info', '正在通过 M78 API 切换代理节点...')
  
  // 尝试使用 M78 RESTful API 切换节点
  const http = require('http')
  
  // 获取下一个节点
  currentNodeIndex = (currentNodeIndex + 1) % M78_NODES.length
  const nextNode = M78_NODES[currentNodeIndex]
  
  return new Promise((resolve) => {
    const data = JSON.stringify({ name: nextNode })
    const options = {
      hostname: '127.0.0.1',
      port: 39798,  // M78 API 端口
      path: '/proxies/M78%E6%98%9F%E4%BA%91',
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 5000
    }
    
    const req = http.request(options, (res) => {
      if (res.statusCode === 204) {
        log('success', `代理切换成功: ${nextNode}`)
        resolve(true)
      } else {
        log('warn', `代理切换失败，状态码: ${res.statusCode}`)
        resolve(false)
      }
    })
    
    req.on('error', (e) => {
      log('warn', `M78 API 调用失败: ${e.message}`)
      // 回退到旧方法
      if (CONFIG.proxyToolPath) {
        exec(`start "" "${CONFIG.proxyToolPath}"`, (err) => {
          if (!err) {
            log('info', '已启动代理工具，请手动切换节点')
            setTimeout(() => resolve(true), 5000)
          } else {
            resolve(false)
          }
        })
      } else {
        resolve(false)
      }
    })
    
    req.on('timeout', () => {
      req.destroy()
      log('warn', 'M78 API 调用超时')
      resolve(false)
    })
    
    req.write(data)
    req.end()
  })
}

async function checkAndSwitchProxy() {
  if (!CONFIG.autoSwitchProxy) return false
  
  if (consecutiveFailures >= CONFIG.switchProxyAfterFailures) {
    log('warn', `连续失败 ${consecutiveFailures} 次，尝试切换代理...`)
    const switched = await switchProxy()
    if (switched) {
      consecutiveFailures = 0
      // 切换后等待一段时间让新代理生效
      log('info', '等待 10 秒让新代理生效...')
      await wait(10000)
      return true
    }
  }
  return false
}

// ============================================================
// 工具函数
// ============================================================

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function log(level, msg, data = null) {
  const icons = { info: '📋', success: '✅', warn: '⚠️', error: '❌', progress: '🔄', debug: '🔍' }
  const timestamp = new Date().toISOString()
  console.log(`[${timestamp}] ${icons[level] || '•'} ${msg}`)
  if (data) console.log('   ', JSON.stringify(data, null, 2))
}

function generatePKCE() {
  const codeVerifier = crypto.randomBytes(64).toString('hex')
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

function generateAuthUrl(codeChallenge, state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: OPENAI_CONFIG.CLIENT_ID,
    redirect_uri: OPENAI_CONFIG.REDIRECT_URI,
    scope: OPENAI_CONFIG.SCOPE,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true'
  })
  return `${OPENAI_CONFIG.BASE_URL}/oauth/authorize?${params.toString()}`
}

function parseJwt(token) {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString())
  } catch {
    return null
  }
}

// ============================================================
// 邮件验证码获取 (改进版：支持垃圾箱、时间过滤)
// ============================================================

async function getVerificationCode(email, emailPassword, maxWaitSeconds = 120) {
  log('info', `获取邮件验证码 (最多等待 ${maxWaitSeconds} 秒)...`)

  const apiUrl = `${CONFIG.emailApiBase}/${email}----${emailPassword}`
  
  // 记录开始时间，用于判断验证码是否是新发送的
  const requestStartTime = new Date()

  // 解析邮件列表，提取验证码和时间
  const parseEmailList = (html) => {
    const results = []
    
    // 匹配邮件主题中的验证码和时间
    // 格式: "Your ChatGPT code is XXXXXX" 或 "你的 OpenAI 代码为 XXXXXX"
    const emailPattern = /<div class="email-subject">[^<]*(?:code is|代码为)\s*(\d{6})[^<]*<\/div>[\s\S]*?<div class="email-date">([^<]+)<\/div>/gi
    
    let match
    while ((match = emailPattern.exec(html)) !== null) {
      const code = match[1]
      const dateStr = match[2].trim()
      try {
        // 解析时间 (格式: 2026-02-02 16:35:12)
        const emailTime = new Date(dateStr.replace(' ', 'T') + '+08:00') // 假设是北京时间
        results.push({ code, time: emailTime, dateStr })
      } catch (e) {
        results.push({ code, time: new Date(0), dateStr })
      }
    }
    
    // 按时间降序排序（最新的在前）
    results.sort((a, b) => b.time - a.time)
    return results
  }

  // 获取初始验证码列表
  let initialCodes = []
  try {
    const initialResponse = await axios.get(apiUrl, {
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache'
      }
    })
    const parsed = parseEmailList(initialResponse.data)
    initialCodes = parsed.map(p => p.code)
    if (parsed.length > 0) {
      log('debug', `已有验证码: ${parsed.map(p => `${p.code}(${p.dateStr})`).join(', ')}`)
    }
  } catch (e) {
    log('debug', `获取初始邮件列表失败: ${e.message}`)
  }

  // 等待新邮件到达（给邮件系统一些时间）
  log('info', '等待新验证码邮件到达...')
  await wait(15000)

  const startTime = Date.now()
  let lastCheckTime = 0

  while ((Date.now() - startTime) / 1000 < maxWaitSeconds) {
    // 避免请求过于频繁，至少间隔 5 秒
    const now = Date.now()
    if (now - lastCheckTime < 5000) {
      await wait(5000 - (now - lastCheckTime))
    }
    lastCheckTime = Date.now()

    try {
      const response = await axios.get(apiUrl, {
        timeout: 15000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache'
        }
      })

      const parsed = parseEmailList(response.data)
      
      if (parsed.length > 0) {
        // 查找新的验证码（不在初始列表中的）
        const newCodes = parsed.filter(p => !initialCodes.includes(p.code))
        if (newCodes.length > 0) {
          const newest = newCodes[0]
          log('success', `获取到新验证码: ${newest.code} (时间: ${newest.dateStr})`)
          return newest.code
        }
        
        // 查找最近 5 分钟内的验证码
        const recentCodes = parsed.filter(p => {
          const ageMinutes = (requestStartTime - p.time) / 1000 / 60
          return ageMinutes < 5
        })
        
        if (recentCodes.length > 0) {
          const newest = recentCodes[0]
          log('info', `找到最近的验证码: ${newest.code} (时间: ${newest.dateStr})`)
          return newest.code
        }
        
        // 如果等待超过 60 秒还没有新验证码，使用最新的一个
        if ((Date.now() - startTime) / 1000 > 60) {
          const newest = parsed[0]
          log('warn', `未找到新验证码，使用最新的: ${newest.code} (时间: ${newest.dateStr})`)
          return newest.code
        }
      }
    } catch (e) {
      log('debug', `获取邮件失败: ${e.message}`)
    }

    const elapsed = Math.floor((Date.now() - startTime) / 1000)
    if (elapsed % 15 === 0 && elapsed > 0) {
      log('info', `等待验证码... (${elapsed}/${maxWaitSeconds}秒)`)
    }
  }

  throw new Error('获取验证码超时')
}

// ============================================================
// Token 交换
// ============================================================

async function exchangeCodeForTokens(code, codeVerifier) {
  const tokenData = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: OPENAI_CONFIG.REDIRECT_URI,
    client_id: OPENAI_CONFIG.CLIENT_ID,
    code_verifier: codeVerifier
  }

  const axiosConfig = {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 30000
  }

  const proxyAgent = ProxyHelper.createProxyAgent(CONFIG.proxy)
  if (proxyAgent) {
    axiosConfig.httpAgent = proxyAgent
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
  }

  const response = await axios.post(
    `${OPENAI_CONFIG.BASE_URL}/oauth/token`,
    new URLSearchParams(tokenData).toString(),
    axiosConfig
  )

  return response.data
}

// ============================================================
// 在已登录页面上选择Team并完成授权
// ============================================================

async function selectTeamAndAuthorize(page, browser, teamIndex, teamList) {
  log('info', `在当前页面选择Team ${teamIndex}...`)
  
  // 生成新的 PKCE（每次授权都需要新的）
  const pkce = generatePKCE()
  const state = crypto.randomBytes(32).toString('hex')
  const authUrl = generateAuthUrl(pkce.codeChallenge, state)
  
  // 设置请求拦截来捕获重定向
  let redirectUrl = null
  
  // 创建新页面（避免请求拦截冲突）
  const newPage = await browser.newPage()
  
  await newPage.setRequestInterception(true)
  newPage.on('request', (request) => {
    const url = request.url()
    if (url.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
      redirectUrl = url
    }
    request.continue()
  })
  
  // 设置 User-Agent
  await newPage.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  )
  
  // 访问授权页面（由于浏览器已登录，应该直接跳到 Team 选择页面）
  log('info', '访问授权页面（已登录状态）...')
  await newPage.goto(authUrl, { waitUntil: 'networkidle2', timeout: 60000 })
  await wait(3000)
  
  const pageUrl = newPage.url()
  const pageTitle = await newPage.title()
  log('debug', `当前URL: ${pageUrl}`)
  log('debug', `页面标题: ${pageTitle}`)
  
  // 检查是否已经重定向（只有一个 Team 或自动选择）
  if (redirectUrl) {
    const urlObj = new URL(redirectUrl)
    const code = urlObj.searchParams.get('code')
    if (code) {
      log('success', '直接获取到授权码')
      return { code, codeVerifier: pkce.codeVerifier, page: newPage, browser }
    }
  }
  
  // 检查是否需要重新登录（session 过期）
  if (pageTitle.toLowerCase().includes('welcome back') || 
      pageTitle.toLowerCase().includes('log in') ||
      pageTitle.toLowerCase().includes('sign in')) {
    // Session 过期，需要重新登录
    log('warn', 'Session 已过期，需要重新登录')
    await newPage.close()
    throw new Error('Session 已过期，需要重新登录')
  }
  
  // 检查是否是错误页面
  if (pageTitle.toLowerCase().includes('error') || pageTitle.toLowerCase().includes('oops')) {
    log('error', '检测到错误页面')
    await newPage.close()
    throw new Error('OpenAI 返回错误页面')
  }
  
  // 等待 Team 选择页面
  const startTime = Date.now()
  const timeout = 60000
  
  while (Date.now() - startTime < timeout) {
    // 检查重定向
    if (redirectUrl) {
      const urlObj = new URL(redirectUrl)
      const code = urlObj.searchParams.get('code')
      if (code) {
        log('success', '获取到授权码')
        return { code, codeVerifier: pkce.codeVerifier, page: newPage, browser }
      }
    }
    
    // 检查当前 URL
    const currentUrl = newPage.url()
    if (currentUrl.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
      const urlObj = new URL(currentUrl)
      const code = urlObj.searchParams.get('code')
      if (code) {
        log('success', '获取到授权码')
        return { code, codeVerifier: pkce.codeVerifier, page: newPage, browser }
      }
    }
    
    // 尝试选择 Team
    const content = await newPage.content()
    if (content.includes('workspace') || content.includes('organization') || content.includes('Select')) {
      log('debug', '检测到 Team 选择页面')
      
      // 展开下拉菜单
      try {
        const dropdownTriggers = await newPage.$$('[class*="select"], [class*="dropdown"], [aria-haspopup="true"], [aria-haspopup="listbox"], button[aria-expanded]')
        for (const trigger of dropdownTriggers) {
          const text = await trigger.evaluate(el => el.textContent?.trim() || '')
          if (text.toLowerCase().includes('select') || text.toLowerCase().includes('workspace') || text.includes(teamList[0]?.name || '')) {
            await trigger.click()
            log('debug', `点击了下拉触发器: ${text.substring(0, 40)}`)
            await wait(1500)
            break
          }
        }
      } catch (e) {
        log('debug', `展开下拉菜单失败: ${e.message}`)
      }
      
      // 选择指定的 Team
      const teamSelectors = [
        '[role="option"]',
        '[role="listitem"]',
        '[role="menuitem"]',
        'li[class*="option"]',
        'div[class*="option"]',
      ]
      
      for (const selector of teamSelectors) {
        try {
          const teamOptions = await newPage.$$(selector)
          if (teamOptions.length > 0 && teamIndex < teamOptions.length) {
            const selectedText = await teamOptions[teamIndex].evaluate(el => el.textContent?.trim().substring(0, 50) || '')
            await teamOptions[teamIndex].click()
            log('info', `选择了Team ${teamIndex}: ${selectedText}`)
            await wait(2000)
            break
          }
        } catch (e) {
          // continue
        }
      }
    }
    
    // 尝试点击 Continue 按钮
    try {
      const buttons = await newPage.$$('button')
      for (const btn of buttons) {
        const text = await btn.evaluate((el) => el.textContent || '')
        const isVisible = await btn.evaluate((el) => {
          const style = window.getComputedStyle(el)
          return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null
        })
        
        if (!isVisible) continue
        
        if (text.includes('Continue') || text.includes('Allow') || text.includes('Authorize')) {
          await btn.click()
          log('info', `点击了按钮: "${text.trim().substring(0, 30)}"`)
          await wait(3000)
          break
        }
      }
    } catch (e) {
      // ignore
    }
    
    await wait(2000)
  }
  
  await newPage.close()
  throw new Error('Team 选择超时')
}

// ============================================================
// 浏览器自动登录
// ============================================================

// 关闭浏览器并清理临时目录
async function closeBrowserAndCleanup(browser) {
  if (!browser) return
  
  const tempDir = browser._tempUserDataDir
  try {
    await browser.close()
  } catch (e) {
    // ignore
  }
  
  // 清理临时目录
  if (tempDir) {
    try {
      const fs = require('fs')
      fs.rmSync(tempDir, { recursive: true, force: true })
      log('debug', `已清理临时目录: ${tempDir}`)
    } catch (e) {
      // ignore
    }
  }
}

async function loginAndAuthorize(account, targetTeamIndex = null, options = {}) {
  const { email, password, emailPassword } = account
  const selectSpecificTeam = targetTeamIndex !== null
  
  // 选项：是否清除缓存（同账户多Team时不清除）
  const clearCache = options.clearCache !== false
  // 选项：复用已有的浏览器实例
  const existingBrowser = options.browser || null
  const existingPage = options.page || null
  // 选项：是否只提取Team列表而不选择（用于多Team模式第一步）
  const extractTeamList = options.extractTeamList || false

  const pkce = generatePKCE()
  const state = crypto.randomBytes(32).toString('hex')
  const authUrl = generateAuthUrl(pkce.codeChallenge, state)

  const proxyUrl = `${CONFIG.proxy.type}://${CONFIG.proxy.host}:${CONFIG.proxy.port}`

  let browser = existingBrowser
  let page = existingPage
  let shouldCloseBrowser = !existingBrowser // 只有自己创建的浏览器才关闭

  if (!browser) {
    log('info', '启动浏览器 (隐私模式)...')
    
    // 使用临时用户数据目录实现真正的隐私模式
    const tempUserDataDir = path.join(require('os').tmpdir(), `puppeteer-${Date.now()}-${Math.random().toString(36).slice(2)}`)

    browser = await puppeteer.launch({
      headless: CONFIG.headless ? 'new' : false,
      userDataDir: tempUserDataDir,  // 使用临时目录，确保干净的会话
      args: [
        `--proxy-server=${proxyUrl}`,
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--window-size=1280,800',
        '--incognito',  // 隐私模式
        '--disable-extensions',
        '--disable-plugins',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-translate',
        '--metrics-recording-only',
        '--no-first-run',
        '--disable-client-side-phishing-detection',
        '--disable-component-update',
        '--disable-domain-reliability',
        '--disable-features=AudioServiceOutOfProcess',
        '--disable-hang-monitor',
        '--disable-ipc-flooding-protection',
        '--disable-popup-blocking',
        '--disable-prompt-on-repost',
        '--disable-renderer-backgrounding',
        '--force-color-profile=srgb',
        '--disable-breakpad'
      ],
      ignoreDefaultArgs: ['--enable-automation'],
      defaultViewport: { width: 1280, height: 800 }
    })
    
    // 保存临时目录路径，以便后续清理
    browser._tempUserDataDir = tempUserDataDir
  }

  try {
    // 总是创建新页面（避免请求拦截冲突）
    if (existingBrowser) {
      // 复用浏览器时，创建新页面
      log('debug', '复用浏览器，创建新页面...')
      page = await browser.newPage()
    } else if (!page) {
      // 新浏览器，获取默认页面或创建新页面
      const pages = await browser.pages()
      page = pages.length > 0 ? pages[0] : await browser.newPage()
      log('debug', '使用浏览器页面')
    }

    // 只在需要时清理缓存（不同账户之间清理，同账户多Team不清理）
    if (clearCache) {
      const client = await page.createCDPSession()
      
      // 清理 cookies
      await client.send('Network.clearBrowserCookies')
      log('debug', '已清理浏览器 cookies')
      
      // 清理缓存
      await client.send('Network.clearBrowserCache')
      log('debug', '已清理浏览器缓存')
      
      // 清理存储
      await client.send('Storage.clearDataForOrigin', {
        origin: 'https://auth.openai.com',
        storageTypes: 'all'
      }).catch(() => {})
      
      await client.send('Storage.clearDataForOrigin', {
        origin: 'https://openai.com',
        storageTypes: 'all'
      }).catch(() => {})
      
      log('debug', '已清理所有存储数据')
    } else {
      log('debug', '保持登录状态，不清理缓存（同账户多Team模式）')
    }

    // 设置真实的浏览器环境
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    )

    /* eslint-disable no-undef */
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
      delete navigator.__proto__.webdriver
      window.chrome = { runtime: {} }
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] })
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] })
    })
    /* eslint-enable no-undef */

    // 设置请求拦截
    let redirectUrl = null
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const url = request.url()
      if (url.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
        redirectUrl = url
      }
      request.continue()
    })

    // 访问授权页面
    log('info', '访问授权页面...')
    await page.goto(authUrl, { waitUntil: 'networkidle2', timeout: 60000 })
    await wait(5000) // 增加等待时间

    // 打印当前URL和页面标题用于调试
    let pageUrl = page.url()
    let pageTitle = await page.title()
    log('debug', `当前URL: ${pageUrl}`)
    log('debug', `页面标题: ${pageTitle}`)

    // 等待 Cloudflare 验证通过
    if (pageTitle.toLowerCase().includes('just a moment') || pageTitle.toLowerCase().includes('checking')) {
      log('info', '检测到 Cloudflare 验证，等待通过...')
      for (let i = 0; i < 30; i++) {
        await wait(2000)
        pageTitle = await page.title()
        pageUrl = page.url()
        if (!pageTitle.toLowerCase().includes('just a moment') && !pageTitle.toLowerCase().includes('checking')) {
          log('success', `Cloudflare 验证通过，当前页面: ${pageTitle}`)
          break
        }
        if (i % 5 === 0) {
          log('info', `等待 Cloudflare... (${i * 2}秒)`)
        }
      }
      // 再次检查
      pageTitle = await page.title()
      if (pageTitle.toLowerCase().includes('just a moment')) {
        throw new Error('Cloudflare 验证超时，请稍后重试或更换 IP')
      }
    }

    // 检查是否已经重定向（已登录状态）
    if (redirectUrl) {
      const urlObj = new URL(redirectUrl)
      const code = urlObj.searchParams.get('code')
      if (code) {
        log('success', '已登录状态，直接获取授权码')
        if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
        // 如果是提取模式，返回空的 teamList
        if (extractTeamList) {
          return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page, teamList: [] }
        }
        return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page }
      }
    }

    // 检查当前URL是否已经是回调URL
    const currentUrlCheck = page.url()
    if (currentUrlCheck.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
      const urlObj = new URL(currentUrlCheck)
      const code = urlObj.searchParams.get('code')
      if (code) {
        log('success', '已登录状态，直接获取授权码')
        if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
        if (extractTeamList) {
          return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page, teamList: [] }
        }
        return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page }
      }
    }

    // === 步骤1: 输入邮箱 ===
    log('info', '输入邮箱...')
    
    // 打印页面上所有input元素用于调试
    const inputsInfo = await page.evaluate(() => {
      const inputs = document.querySelectorAll('input')
      return Array.from(inputs).map(input => ({
        type: input.type,
        name: input.name,
        placeholder: input.placeholder,
        visible: input.offsetParent !== null
      }))
    })
    log('debug', `页面上的input元素: ${JSON.stringify(inputsInfo)}`)
    
    // 等待页面完全加载
    try {
      await page.waitForSelector('input', { timeout: 30000 })
    } catch (e) {
      // 可能已经登录，检查是否有授权按钮
      log('info', '未找到输入框，检查是否已登录...')
      
      // 打印页面上所有按钮
      const buttonsInfo = await page.evaluate(() => {
        const buttons = document.querySelectorAll('button')
        return Array.from(buttons).map(btn => ({
          text: btn.textContent?.trim().substring(0, 50),
          visible: btn.offsetParent !== null
        }))
      })
      log('debug', `页面上的按钮: ${JSON.stringify(buttonsInfo)}`)
      
      const buttons = await page.$$('button')
      for (const btn of buttons) {
        const text = await btn.evaluate((el) => el.textContent || '')
        if (text.includes('Allow') || text.includes('Continue') || text.includes('Authorize')) {
          log('info', '发现授权按钮，尝试点击...')
          await btn.click()
          await wait(5000)
          
          // 检查是否重定向
          if (redirectUrl) {
            const urlObj = new URL(redirectUrl)
            const code = urlObj.searchParams.get('code')
            if (code) {
              log('success', '获取到授权码')
              if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
              return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page }
            }
          }
          break
        }
      }
    }
    
    await wait(2000)

    // 查找邮箱输入框
    const emailSelectors = [
      'input[name="email"]',
      'input[type="email"]',
      'input[autocomplete="email"]',
      'input[autocomplete="username"]',
      'input[placeholder*="email"]',
      'input[placeholder*="Email"]'
    ]

    let emailInput = null
    for (const selector of emailSelectors) {
      emailInput = await page.$(selector)
      if (emailInput) break
    }

    if (!emailInput) {
      const inputs = await page.$$('input')
      for (const input of inputs) {
        const type = await input.evaluate((el) => el.type)
        const visible = await input.evaluate((el) => el.offsetParent !== null)
        if (visible && (type === 'text' || type === 'email')) {
          emailInput = input
          break
        }
      }
    }

    if (!emailInput) {
      await page.screenshot({
        path: path.join(__dirname, `debug-no-email-${email.split('@')[0]}.png`),
        fullPage: true
      })
      throw new Error('找不到邮箱输入框')
    }

    await emailInput.click({ clickCount: 3 })
    await emailInput.type(email, { delay: 80 })
    await wait(1000)

    // 点击继续按钮
    log('info', '点击继续...')
    const continueBtn = await page.$('button[type="submit"]')
    if (continueBtn) {
      await continueBtn.click()
    } else {
      await page.keyboard.press('Enter')
    }

    await wait(5000)

    // === 步骤2: 检查页面状态 ===
    log('info', '检查页面状态...')

    // 等待页面加载完成
    await wait(3000)
    
    // 打印当前页面状态用于调试
    const currentPageUrl = page.url()
    const currentPageTitle = await page.title()
    log('debug', `当前URL: ${currentPageUrl}`)
    log('debug', `页面标题: ${currentPageTitle}`)

    // 检查是否是错误页面
    if (currentPageTitle.toLowerCase().includes('error') || currentPageTitle.toLowerCase().includes('oops')) {
      log('error', '检测到错误页面，可能需要人机验证或账户被限制')
      
      // 保存错误页面截图
      await page.screenshot({
        path: path.join(__dirname, `debug-error-${email.split('@')[0]}.png`),
        fullPage: true
      })
      
      // 尝试刷新页面
      log('info', '尝试刷新页面...')
      await page.reload({ waitUntil: 'networkidle2', timeout: 30000 })
      await wait(5000)
      
      const newTitle = await page.title()
      if (newTitle.toLowerCase().includes('error') || newTitle.toLowerCase().includes('oops')) {
        throw new Error('OpenAI 返回错误页面，可能需要人机验证或更换IP')
      }
    }

    // 先检查是否需要密码（优先级最高）
    let passwordInput = await page.$('input[type="password"]')
    
    // 如果没找到密码输入框，等待一下再试
    if (!passwordInput) {
      await wait(2000)
      passwordInput = await page.$('input[type="password"]')
    }
    
    if (passwordInput) {
      log('info', '检测到密码输入框，输入密码...')
      await passwordInput.click()
      await passwordInput.type(password, { delay: 80 })
      await wait(1000)

      const loginBtn = await page.$('button[type="submit"]')
      if (loginBtn) {
        await loginBtn.click()
      } else {
        await page.keyboard.press('Enter')
      }

      await wait(5000)
    } else {
      log('debug', '未检测到密码输入框')
    }

    // 再次检查页面状态
    let pageContent = await page.content()
    let needsCode =
      pageContent.toLowerCase().includes('enter the code') ||
      pageContent.toLowerCase().includes('verification') ||
      pageContent.toLowerCase().includes('verify your email') ||
      pageContent.toLowerCase().includes('verification code') ||
      pageContent.toLowerCase().includes('code is required') ||
      pageContent.includes('emailed to') ||
      pageContent.includes('input[name="code"]') ||
      await page.$('input[name="code"]') !== null

    if (needsCode) {
      log('info', '检测到需要验证码...')

      // 清除旧的验证码缓存，强制获取新的
      const code = await getVerificationCode(email, emailPassword, 120)
      const inputSuccess = await inputVerificationCode(page, code)
      
      if (!inputSuccess) {
        log('warn', '验证码输入可能失败')
      }
      
      await wait(2000)

      const submitBtn = await page.$('button[type="submit"]')
      if (submitBtn) {
        await submitBtn.click()
      } else {
        await page.keyboard.press('Enter')
      }

      await wait(5000)
      
      // 检查是否有错误
      const errorCheck = await page.$('[class*="error"], [role="alert"]')
      if (errorCheck) {
        const errorText = await errorCheck.evaluate((el) => el.textContent || '')
        if (errorText.toLowerCase().includes('incorrect') || errorText.toLowerCase().includes('invalid')) {
          log('warn', `验证码可能错误: ${errorText.trim()}`)
          // 尝试重新获取验证码
          log('info', '尝试重新获取验证码...')
          await wait(5000)
          const newCode = await getVerificationCode(email, emailPassword, 60)
          if (newCode !== code) {
            await inputVerificationCode(page, newCode)
            await wait(1000)
            const btn = await page.$('button[type="submit"]')
            if (btn) await btn.click()
            await wait(5000)
          }
        }
      }
    } else {
      // 再次检查是否需要密码（可能在输入邮箱后才显示）
      passwordInput = await page.$('input[type="password"]')

      if (passwordInput) {
        log('info', '输入密码...')
        await passwordInput.click()
        await passwordInput.type(password, { delay: 80 })
        await wait(1000)

        const loginBtn = await page.$('button[type="submit"]')
        if (loginBtn) {
          await loginBtn.click()
        } else {
          await page.keyboard.press('Enter')
        }

        await wait(5000)

        // 密码后可能还需要验证码
        pageContent = await page.content()
        needsCode =
          pageContent.toLowerCase().includes('enter the code') ||
          pageContent.toLowerCase().includes('verification') ||
          pageContent.toLowerCase().includes('verify your email') ||
          pageContent.toLowerCase().includes('verification code') ||
          pageContent.toLowerCase().includes('code is required') ||
          pageContent.includes('emailed to') ||
          pageContent.includes('input[name="code"]') ||
          await page.$('input[name="code"]') !== null

        if (needsCode) {
          log('info', '检测到需要验证码...')

          const code = await getVerificationCode(email, emailPassword)
          await inputVerificationCode(page, code)
          await wait(2000)

          const submitBtn = await page.$('button[type="submit"]')
          if (submitBtn) {
            await submitBtn.click()
          } else {
            await page.keyboard.press('Enter')
          }

          await wait(5000)
        }
      }
    }

    // === 步骤3: 等待授权完成 ===
    log('info', '等待授权完成...')
    const startTime = Date.now()
    let authButtonClicked = false
    let teamSelected = false

    while (Date.now() - startTime < CONFIG.timeout) {
      // 检查重定向URL
      if (redirectUrl) {
        const urlObj = new URL(redirectUrl)
        const code = urlObj.searchParams.get('code')
        if (code) {
          log('success', '获取到授权码')
          if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
          // 如果是提取模式，返回空的 teamList（表示没有 Team 选择页面）
          if (extractTeamList) {
            return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page, teamList: [] }
          }
          return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page }
        }
      }

      // 检查当前URL
      const currentUrl = page.url()
      if (currentUrl.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
        const urlObj = new URL(currentUrl)
        const code = urlObj.searchParams.get('code')
        if (code) {
          log('success', '获取到授权码')
          if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
          // 如果是提取模式，返回空的 teamList（表示没有 Team 选择页面）
          if (extractTeamList) {
            return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page, teamList: [] }
          }
          return { code, codeVerifier: pkce.codeVerifier, browser: shouldCloseBrowser ? null : browser, page }
        }
      }

      // 检查是否有 Team 选择页面
      if (!teamSelected) {
        try {
          const content = await page.content()
          const pageUrl = page.url()
          // 更精确的检测：检查 URL 或页面内容
          const isTeamSelectPage = pageUrl.includes('authorize') || 
                                   content.includes('Select a workspace') ||
                                   content.includes('Choose a workspace') ||
                                   (content.includes('workspace') && content.includes('Continue'))
          
          if (isTeamSelectPage) {
            log('info', `检测到Team选择页面${extractTeamList ? '，提取Team列表...' : (selectSpecificTeam ? `，选择第 ${targetTeamIndex + 1} 个Team...` : '，选择第一个Team...')}`)
            
            // 等待页面完全加载
            await wait(2000)
            
            // 首先尝试展开下拉菜单
            log('debug', '尝试展开Team下拉菜单...')
            let dropdownOpened = false
            try {
              // 更多的下拉触发器选择器
              const dropdownSelectors = [
                '[class*="select"]',
                '[class*="dropdown"]',
                '[aria-haspopup="true"]',
                '[aria-haspopup="listbox"]',
                'button[aria-expanded]',
                '[class*="combobox"]',
                '[role="combobox"]',
                'button[class*="workspace"]'
              ]
              
              for (const selector of dropdownSelectors) {
                const triggers = await page.$$(selector)
                for (const trigger of triggers) {
                  const text = await trigger.evaluate(el => el.textContent?.trim() || '')
                  const isVisible = await trigger.evaluate(el => el.offsetParent !== null)
                  if (isVisible && (text.toLowerCase().includes('select') || 
                                    text.toLowerCase().includes('workspace') ||
                                    text.toLowerCase().includes('choose'))) {
                    await trigger.click()
                    log('debug', `点击了下拉触发器: ${text.substring(0, 40)}`)
                    dropdownOpened = true
                    await wait(2000)
                    break
                  }
                }
                if (dropdownOpened) break
              }
              
              // 如果没找到明确的触发器，尝试点击任何看起来像下拉的元素
              if (!dropdownOpened) {
                const allButtons = await page.$$('button')
                for (const btn of allButtons) {
                  const text = await btn.evaluate(el => el.textContent?.trim() || '')
                  if (text && !text.includes('Continue') && !text.includes('Back')) {
                    await btn.click()
                    log('debug', `尝试点击按钮: ${text.substring(0, 40)}`)
                    await wait(1500)
                    break
                  }
                }
              }
            } catch (e) {
              log('debug', `展开下拉菜单失败: ${e.message}`)
            }
            
            // 尝试获取所有Team选项
            const teamSelectors = [
              // 下拉菜单选项
              '[role="option"]',
              '[role="listitem"]',
              '[role="menuitem"]',
              // 列表项
              'li[class*="option"]',
              'div[class*="option"]',
              // 工作区相关
              '[class*="workspace-item"]',
              '[class*="workspace"] button',
              '[class*="workspace"] [role="button"]',
              // 通用选择器
              '[data-testid*="workspace"]',
              '[data-testid*="org"]',
            ]
            
            for (const selector of teamSelectors) {
              try {
                const teamOptions = await page.$$(selector)
                if (teamOptions.length > 0) {
                  // 提取所有Team信息
                  const teamList = []
                  log('debug', `找到 ${teamOptions.length} 个Team选项 (选择器: ${selector})`)
                  for (let i = 0; i < teamOptions.length; i++) {
                    const text = await teamOptions[i].evaluate(el => el.textContent?.trim().substring(0, 50) || '')
                    log('debug', `  Team ${i}: ${text}`)
                    teamList.push({ index: i, text, name: text.split('\n')[0].trim() })
                  }
                  
                  // 如果是提取模式，返回Team列表
                  if (extractTeamList) {
                    log('success', `提取到 ${teamList.length} 个Team`)
                    // 不关闭浏览器，返回浏览器实例和Team列表
                    return { 
                      teamList, 
                      browser, 
                      page, 
                      codeVerifier: pkce.codeVerifier,
                      code: null  // 没有完成授权
                    }
                  }
                  
                  // 选择指定索引的Team，或默认选择第一个
                  const indexToSelect = selectSpecificTeam ? targetTeamIndex : 0
                  if (indexToSelect < teamOptions.length) {
                    const selectedText = await teamOptions[indexToSelect].evaluate(el => el.textContent?.trim().substring(0, 50) || '')
                    await teamOptions[indexToSelect].click()
                    log('info', `点击了Team选项 ${indexToSelect}: ${selectedText}`)
                    teamSelected = true
                    await wait(2000)
                    break
                  } else {
                    log('warn', `指定的Team索引 ${indexToSelect} 超出范围 (共 ${teamOptions.length} 个)`)
                  }
                }
              } catch (e) {
                // continue
              }
            }
            
            // 如果是提取模式但没找到Team选项，返回空列表
            if (extractTeamList) {
              log('warn', '未找到Team选项，可能只有一个Team')
              return { 
                teamList: [], 
                browser, 
                page, 
                codeVerifier: pkce.codeVerifier,
                code: null
              }
            }
          }
        } catch (e) {
          // ignore
        }
      }

      // 尝试点击授权按钮
      if (!authButtonClicked) {
        try {
          const buttons = await page.$$('button')
          for (const btn of buttons) {
            const text = await btn.evaluate((el) => el.textContent || '')
            const isVisible = await btn.evaluate((el) => {
              const style = window.getComputedStyle(el)
              return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null
            })
            
            if (!isVisible) continue
            
            // 检查各种可能的按钮文本
            if (text.includes('Allow') || text.includes('Continue') || text.includes('Authorize') ||
                text.includes('Accept') || text.includes('Agree') || text.includes('Confirm') ||
                text.includes('Submit') || text.includes('Next')) {
              await btn.click()
              log('info', `点击了按钮: "${text.trim().substring(0, 30)}"`)
              authButtonClicked = true
              await wait(3000)
              break
            }
          }
        } catch (e) {
          // ignore
        }
      }

      // 如果点击了授权按钮但还没重定向，可能需要再次点击
      if (authButtonClicked && (Date.now() - startTime) > 30000) {
        authButtonClicked = false // 重置，允许再次点击
        
        // 保存中间状态截图用于调试
        const elapsed = Math.floor((Date.now() - startTime) / 1000)
        if (elapsed % 60 === 0) {
          await page.screenshot({
            path: path.join(__dirname, `debug-waiting-${email.split('@')[0]}-${elapsed}s.png`),
            fullPage: true
          })
          log('debug', `保存等待状态截图 (${elapsed}秒)`)
        }
      }

      // 检查是否有错误消息
      try {
        const errorElement = await page.$('[class*="error"], [class*="Error"], .alert-danger, [role="alert"]')
        if (errorElement) {
          const errorText = await errorElement.evaluate((el) => el.textContent || '')
          if (errorText && errorText.length < 200) {
            log('warn', `页面错误: ${errorText.trim()}`)
          }
        }
      } catch (e) {
        // ignore
      }

      // 检查是否还需要输入验证码
      const content = await page.content()
      if (content.toLowerCase().includes('enter the code') || content.includes('emailed to')) {
        log('info', '重新尝试输入验证码...')
        try {
          const code = await getVerificationCode(email, emailPassword)
          await inputVerificationCode(page, code)
          await wait(1000)
          const btn = await page.$('button[type="submit"]')
          if (btn) await btn.click()
          authButtonClicked = false
        } catch (e) {
          log('warn', `获取验证码失败: ${e.message}`)
        }
      }

      await wait(3000)
    }

    // 超时，保存截图
    await page.screenshot({
      path: path.join(__dirname, `debug-timeout-${email.split('@')[0]}.png`),
      fullPage: true
    })
    if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
    throw new Error('授权超时')
  } catch (error) {
    try {
      if (shouldCloseBrowser) await closeBrowserAndCleanup(browser)
    } catch (e) {
      // ignore
    }
    throw error
  }
}

async function inputVerificationCode(page, code) {
  log('info', `输入验证码: ${code}`)

  // 方式1: 单个输入框
  const singleInputSelectors = [
    'input[name="code"]',
    'input[autocomplete="one-time-code"]',
    'input[inputmode="numeric"]',
    'input[type="text"][maxlength="6"]',
    'input[placeholder*="code"]',
    'input[placeholder*="Code"]'
  ]

  for (const selector of singleInputSelectors) {
    try {
      const input = await page.$(selector)
      if (input) {
        await input.click({ clickCount: 3 })
        await input.type(code, { delay: 100 })
        log('success', `使用选择器输入: ${selector}`)
        return true
      }
    } catch (e) {
      // continue
    }
  }

  // 方式2: OTP输入框
  try {
    const otpInputs = await page.$$('input[type="text"][maxlength="1"]')
    if (otpInputs.length >= 6) {
      for (let i = 0; i < 6 && i < otpInputs.length; i++) {
        await otpInputs[i].type(code[i], { delay: 50 })
      }
      log('success', '使用OTP输入框输入')
      return true
    }
  } catch (e) {
    // continue
  }

  // 方式3: 键盘直接输入
  try {
    await page.keyboard.type(code, { delay: 100 })
    log('success', '使用键盘直接输入')
    return true
  } catch (e) {
    // continue
  }

  return false
}

// ============================================================
// 账户管理
// ============================================================

async function generateUniqueAccountName(teamTitle, email) {
  const emailPrefix = email.split('@')[0]
  const teamName = teamTitle || 'Default'

  const existingAccounts = await openaiAccountService.getAllAccounts()
  const existingNames = existingAccounts.map((acc) => acc.name)

  // 如果 teamName 和 emailPrefix 相同，只用一个
  const baseName = teamName === emailPrefix ? emailPrefix : teamName

  let sequence = 1
  for (const name of existingNames) {
    const match = name.match(new RegExp(`^${baseName}-(\\d+)-`))
    if (match) {
      const num = parseInt(match[1])
      if (num >= sequence) sequence = num + 1
    }
  }

  // 命名格式: TeamName-序号-邮箱前缀
  // 如果 TeamName 和邮箱前缀相同，格式为: 邮箱前缀-序号
  const accountName = teamName === emailPrefix 
    ? `${emailPrefix}-${sequence}`
    : `${teamName}-${sequence}-${emailPrefix}`

  if (existingNames.includes(accountName)) {
    let suffix = 1
    while (existingNames.includes(`${accountName}-${suffix}`)) suffix++
    return `${accountName}-${suffix}`
  }

  return accountName
}

async function isTeamAlreadyExists(organizationId) {
  const existingAccounts = await openaiAccountService.getAllAccounts()
  return existingAccounts.find((acc) => acc.organizationId === organizationId)
}

async function isEmailAlreadyExists(email) {
  const existingAccounts = await openaiAccountService.getAllAccounts()
  return existingAccounts.find((acc) => acc.email === email)
}

// ============================================================
// 导入单个账户
// ============================================================

async function importAccount(account, index, total) {
  const { email, forceName } = account

  log('progress', `\n${'═'.repeat(60)}`)
  log('progress', `[${index + 1}/${total}] 处理账户: ${email}`)

  // 如果指定了 forceName，检查该名称是否已存在
  if (forceName) {
    const existingAccounts = await openaiAccountService.getAllAccounts()
    const existingByName = existingAccounts.find((acc) => acc.name === forceName)
    if (existingByName) {
      log('info', `账户名称已存在，跳过: ${forceName}`)
      return { success: true, skipped: true, email, existingAccount: forceName }
    }
  }

  // 检查邮箱是否已存在
  if (CONFIG.skipExisting && !forceName) {
    const existingByEmail = await isEmailAlreadyExists(email)
    if (existingByEmail) {
      log('info', `邮箱已存在，跳过: ${existingByEmail.name}`)
      return { success: true, skipped: true, email, existingAccount: existingByEmail.name }
    }
  }

  // 获取真正的 Team 名称（优先使用 name，其次 title，最后用邮箱前缀）
  const getTeamName = (org) => {
    if (org.name && org.name !== 'Personal' && org.name.trim()) {
      return org.name.trim()
    }
    if (org.title && org.title !== 'Personal' && org.title.trim()) {
      return org.title.trim()
    }
    return null
  }

  // 检查Team是否应该被导入（根据索引过滤）
  const shouldImportTeamByIndex = (teamIndex) => {
    // 如果指定了索引列表，检查索引
    if (CONFIG.teamIndexes && CONFIG.teamIndexes.length > 0) {
      return CONFIG.teamIndexes.includes(teamIndex)
    }
    // 没有指定索引列表，导入所有
    return true
  }

  // 检查Team是否应该被导入（根据配置过滤，用于单次授权模式）
  const shouldImportTeam = (org, teamIndex) => {
    // 如果指定了索引列表，检查索引
    if (CONFIG.teamIndexes && CONFIG.teamIndexes.length > 0) {
      if (!CONFIG.teamIndexes.includes(teamIndex)) {
        return false
      }
    }
    // 如果指定了名称列表，检查名称
    if (CONFIG.teamNames && CONFIG.teamNames.length > 0) {
      const teamName = getTeamName(org) || ''
      const teamTitle = org.title || ''
      if (!CONFIG.teamNames.includes(teamName) && !CONFIG.teamNames.includes(teamTitle)) {
        return false
      }
    }
    return true
  }

  try {
    // ============================================================
    // 多Team模式：为每个Team单独进行OAuth授权
    // ============================================================
    if (CONFIG.multiTeamMode) {
      log('info', '【多Team模式】为每个Team单独进行OAuth授权...')
      
      // 首先进行一次登录，在 Team 选择页面提取所有 Team 列表
      log('info', '步骤1: 登录并提取Team列表...')
      const firstAuthResult = await loginAndAuthorize(account, null, { 
        clearCache: true,
        extractTeamList: true  // 提取Team列表而不是直接选择
      })
      
      // 如果返回了 teamList，说明有多个 Team 可选
      const teamList = firstAuthResult.teamList || []
      
      // 保存浏览器和页面实例（关键：保持登录状态）
      let sharedBrowser = firstAuthResult.browser
      let sharedPage = firstAuthResult.page
      
      if (teamList.length <= 1) {
        // 只有一个或没有 Team，使用单次授权模式
        log('info', `只有 ${teamList.length} 个Team，使用单次授权模式`)
        
        // 如果已经完成了授权（没有 Team 选择页面），直接使用结果
        if (firstAuthResult.code) {
          const tokens = await exchangeCodeForTokens(firstAuthResult.code, firstAuthResult.codeVerifier)
          const payload = parseJwt(tokens.id_token)
          if (sharedBrowser) {
            try { await sharedBrowser.close() } catch (e) {}
          }
          return await importAccountSingleAuth(account, tokens, payload, email)
        }
        
        // 否则需要重新授权（复用浏览器）
        const authResult = await loginAndAuthorize(account, 0, { 
          clearCache: false,
          browser: sharedBrowser
        })
        const tokens = await exchangeCodeForTokens(authResult.code, authResult.codeVerifier)
        const payload = parseJwt(tokens.id_token)
        if (authResult.browser) {
          try { await authResult.browser.close() } catch (e) {}
        }
        return await importAccountSingleAuth(account, tokens, payload, email)
      }
      
      // 显示所有 Team
      log('success', `从页面提取到 ${teamList.length} 个Team(s)`)
      log('info', 'Team列表:')
      for (let i = 0; i < teamList.length; i++) {
        const team = teamList[i]
        const willImport = shouldImportTeamByIndex(i)
        log('info', `  [${i}] ${team.name || team.text} - ${willImport ? '将导入' : '跳过'}`)
      }
      
      const results = { created: [], skipped: [], failed: [] }
      const userEmail = email

      try {
        // 为每个需要导入的 Team 单独进行 OAuth 授权
        for (let teamIndex = 0; teamIndex < teamList.length; teamIndex++) {
          const team = teamList[teamIndex]
          const teamName = team.name || team.text || `Team${teamIndex}`

          // 检查是否应该导入这个 Team
          if (!shouldImportTeamByIndex(teamIndex)) {
            log('info', `跳过Team ${teamIndex}: ${teamName} (不在导入列表中)`)
            results.skipped.push({ team: teamName, reason: '不在导入列表中' })
            continue
          }

          log('info', `\n--- 为Team ${teamIndex} (${teamName}) 进行OAuth授权 ---`)

          try {
            // 关键改进：在同一个页面上直接选择Team并完成授权
            // 而不是重新访问授权URL
            const authResult = await selectTeamAndAuthorize(sharedPage, sharedBrowser, teamIndex, teamList)
            
            // 更新页面引用（可能创建了新页面）
            if (authResult.page) sharedPage = authResult.page
            if (authResult.browser) sharedBrowser = authResult.browser
            
            const tokens = await exchangeCodeForTokens(authResult.code, authResult.codeVerifier)
            const payload = parseJwt(tokens.id_token)
            const authClaims = payload['https://api.openai.com/auth'] || {}
            const organizations = authClaims.organizations || []
            
            // 从 token 中获取选中的 organization 信息
            const selectedOrg = organizations.length > 0 ? organizations[0] : null
            const orgId = selectedOrg?.id || `team-${teamIndex}`
            const orgTitle = selectedOrg?.title || teamName
            
            // 检查 Team 是否已存在
            if (CONFIG.skipExisting && selectedOrg) {
              const existing = await isTeamAlreadyExists(selectedOrg.id)
              if (existing) {
                results.skipped.push({ team: teamName, existingAccount: existing.name })
                log('info', `跳过: ${teamName} -> ${existing.name}`)
                continue
              }
            }

            // 创建账户
            const accountName = forceName && results.created.length === 0 
              ? forceName 
              : await generateUniqueAccountName(teamName, userEmail)

            const accountData = {
              name: accountName,
              description: `Auto-imported (Team ${teamIndex}) - ${new Date().toISOString()}`,
              accountType: CONFIG.accountType,
              priority: CONFIG.priority,
              openaiOauth: {
                accessToken: tokens.access_token,
                refreshToken: tokens.refresh_token,
                idToken: tokens.id_token,
                expires_in: tokens.expires_in
              },
              accountInfo: {
                accountId: authClaims.chatgpt_account_id || '',
                chatgptUserId: authClaims.chatgpt_user_id || '',
                organizationId: orgId,
                organizationRole: selectedOrg?.role || '',
                organizationTitle: orgTitle,
                planType: authClaims.chatgpt_plan_type || '',
                email: payload.email || userEmail,
                emailVerified: payload.email_verified || false,
                selectedTeamIndex: teamIndex
              }
            }

            if (CONFIG.saveProxyToAccount && CONFIG.proxy) {
              accountData.proxy = CONFIG.proxy
            }

            const createdAccount = await openaiAccountService.createAccount(accountData)
            results.created.push({ name: accountName, team: teamName, id: createdAccount.id, teamIndex })
            log('success', `创建成功: ${accountName} (Team ${teamIndex}: ${teamName})`)

          } catch (teamError) {
            log('error', `Team ${teamIndex} (${teamName}) 授权失败: ${teamError.message}`)
            results.failed.push({ team: teamName, teamIndex, error: teamError.message })
          }

          // Team 之间等待一下
          if (teamIndex < teamList.length - 1) {
            log('info', '等待3秒后处理下一个Team...')
            await wait(3000)
          }
        }
      } finally {
        // 关闭浏览器
        if (sharedBrowser) {
          try {
            await sharedBrowser.close()
            log('debug', '已关闭浏览器')
          } catch (e) {
            // ignore
          }
        }
      }

      return { success: results.failed.length === 0, email, ...results }
    }

    // ============================================================
    // 单次授权模式（原有逻辑）
    // ============================================================
    log('info', '步骤1: 登录并授权...')
    const authResult = await loginAndAuthorize(account)
    const tokens = await exchangeCodeForTokens(authResult.code, authResult.codeVerifier)
    
    return await importAccountSingleAuth(account, tokens, parseJwt(tokens.id_token), email)

  } catch (error) {
    log('error', `导入失败: ${error.message}`)
    return { success: false, email, error: error.message }
  }
}

// 单次授权模式的账户创建逻辑
async function importAccountSingleAuth(account, tokens, payload, email) {
  const { forceName } = account
  const authClaims = payload['https://api.openai.com/auth'] || {}
  const organizations = authClaims.organizations || []
  const userEmail = payload.email || email

  log('info', '步骤2: 解析用户信息...')
  log('success', `获取到 ${organizations.length} 个Team(s)`)
  
  if (organizations.length > 0) {
    log('debug', 'Organizations 详情:')
    for (const org of organizations) {
      log('debug', `  - id: ${org.id}, title: ${org.title}, name: ${org.name || 'N/A'}, role: ${org.role}`)
    }
  }

  const results = { created: [], skipped: [], failed: [] }

  const getTeamName = (org) => {
    if (org.name && org.name !== 'Personal' && org.name.trim()) {
      return org.name.trim()
    }
    if (org.title && org.title !== 'Personal' && org.title.trim()) {
      return org.title.trim()
    }
    return null
  }

  if (organizations.length === 0) {
    const emailPrefix = userEmail.split('@')[0]
    const accountName = forceName || await generateUniqueAccountName(emailPrefix, userEmail)

    const accountData = {
      name: accountName,
      description: `Auto-imported - ${new Date().toISOString()}`,
      accountType: CONFIG.accountType,
      priority: CONFIG.priority,
      openaiOauth: {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        idToken: tokens.id_token,
        expires_in: tokens.expires_in
      },
      accountInfo: { email: userEmail, emailVerified: payload.email_verified || false }
    }
    if (CONFIG.saveProxyToAccount && CONFIG.proxy) {
      accountData.proxy = CONFIG.proxy
    }

    const createdAccount = await openaiAccountService.createAccount(accountData)
    results.created.push({ name: accountName, team: emailPrefix, id: createdAccount.id })
    log('success', `创建成功: ${accountName}`)
  } else {
    if (forceName) {
      const org = organizations[0]
      const teamName = getTeamName(org) || userEmail.split('@')[0]
      const teamTitle = org.title || teamName

      const accountData = {
        name: forceName,
        description: `Auto-imported - ${new Date().toISOString()}`,
        accountType: CONFIG.accountType,
        priority: CONFIG.priority,
        openaiOauth: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          idToken: tokens.id_token,
          expires_in: tokens.expires_in
        },
        accountInfo: {
          accountId: authClaims.chatgpt_account_id || '',
          chatgptUserId: authClaims.chatgpt_user_id || '',
          organizationId: org.id,
          organizationRole: org.role || '',
          organizationTitle: teamTitle,
          planType: authClaims.chatgpt_plan_type || '',
          email: userEmail,
          emailVerified: payload.email_verified || false,
          organizations
        }
      }
      if (CONFIG.saveProxyToAccount && CONFIG.proxy) {
        accountData.proxy = CONFIG.proxy
      }

      const createdAccount = await openaiAccountService.createAccount(accountData)
      results.created.push({ name: forceName, team: teamName, id: createdAccount.id })
      log('success', `创建成功: ${forceName} (Team: ${teamName})`)
    } else {
      for (const org of organizations) {
        const teamName = getTeamName(org) || userEmail.split('@')[0]
        const teamTitle = org.title || teamName

        if (CONFIG.skipExisting) {
          const existing = await isTeamAlreadyExists(org.id)
          if (existing) {
            results.skipped.push({ team: teamName, existingAccount: existing.name })
            log('info', `跳过: ${teamName} -> ${existing.name}`)
            continue
          }
        }

        const accountName = await generateUniqueAccountName(teamName, userEmail)

        const accountData = {
          name: accountName,
          description: `Auto-imported - ${new Date().toISOString()}`,
          accountType: CONFIG.accountType,
          priority: CONFIG.priority,
          openaiOauth: {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            idToken: tokens.id_token,
            expires_in: tokens.expires_in
          },
          accountInfo: {
            accountId: authClaims.chatgpt_account_id || '',
            chatgptUserId: authClaims.chatgpt_user_id || '',
            organizationId: org.id,
            organizationRole: org.role || '',
            organizationTitle: teamTitle,
            planType: authClaims.chatgpt_plan_type || '',
            email: userEmail,
            emailVerified: payload.email_verified || false,
            organizations
          }
        }
        if (CONFIG.saveProxyToAccount && CONFIG.proxy) {
          accountData.proxy = CONFIG.proxy
        }

        const createdAccount = await openaiAccountService.createAccount(accountData)
        results.created.push({ name: accountName, team: teamName, id: createdAccount.id })
        log('success', `创建成功: ${accountName} (Team: ${teamName})`)
      }
    }
  }

  return { success: true, email, ...results }
}

// ============================================================
// 主函数
// ============================================================

async function main() {
  console.log('═'.repeat(60))
  console.log('   OpenAI 账户自动登录导入工具')
  console.log('   (强制隐私模式 + 强制清除Cookie + 代理切换)')
  console.log('═'.repeat(60))

  // 加载账户列表
  const accounts = loadAccountsFromConfig()

  if (accounts.length === 0) {
    console.log('\n❌ 没有待导入的账户')
    console.log('请在脚本中的 ACCOUNTS 数组添加账户，或创建 config/openai-accounts.json 配置文件')
    process.exit(0)
  }

  console.log(`\n待导入账户数: ${accounts.length}`)
  console.log(`代理配置: ${CONFIG.proxy.type}://${CONFIG.proxy.host}:${CONFIG.proxy.port}`)
  console.log(`保存代理到账户: ${CONFIG.saveProxyToAccount} (重要: Docker环境必须为false)`)
  console.log(`跳过已存在: ${CONFIG.skipExisting}`)
  console.log(`无头模式: ${CONFIG.headless}`)
  console.log(`自动切换代理: ${CONFIG.autoSwitchProxy}`)
  console.log(`连续失败切换阈值: ${CONFIG.switchProxyAfterFailures}`)
  
  // 多Team模式配置
  console.log(`\n【多Team模式】: ${CONFIG.multiTeamMode ? '启用 (每个Team单独OAuth授权)' : '禁用 (所有Team共享token)'}`)
  if (CONFIG.multiTeamMode) {
    if (CONFIG.teamIndexes && CONFIG.teamIndexes.length > 0) {
      console.log(`  - 指定Team索引: [${CONFIG.teamIndexes.join(', ')}]`)
    }
    if (CONFIG.teamNames && CONFIG.teamNames.length > 0) {
      console.log(`  - 指定Team名称: [${CONFIG.teamNames.join(', ')}]`)
    }
    if ((!CONFIG.teamIndexes || CONFIG.teamIndexes.length === 0) && 
        (!CONFIG.teamNames || CONFIG.teamNames.length === 0)) {
      console.log(`  - 将导入所有Team`)
    }
  }
  
  if (CONFIG.proxyToolPath) {
    console.log(`代理工具: ${CONFIG.proxyToolPath}`)
  }

  // 连接Redis
  log('info', '连接Redis...')
  try {
    await redis.connect()
    log('success', 'Redis连接成功')
  } catch (err) {
    log('error', `Redis连接失败: ${err.message}`)
    process.exit(1)
  }

  const allResults = []

  try {
    for (let i = 0; i < accounts.length; i++) {
      // 检查是否需要切换代理
      await checkAndSwitchProxy()

      const result = await importAccount(accounts[i], i, accounts.length)
      allResults.push(result)
      
      // 更新失败计数器
      if (!result.success) {
        consecutiveFailures++
        log('warn', `连续失败次数: ${consecutiveFailures}`)
        
        // 失败后等待较长时间，避免触发 OpenAI 限制
        if (CONFIG.failureWaitMs && i < accounts.length - 1) {
          const waitMinutes = Math.round(CONFIG.failureWaitMs / 60000)
          log('info', `失败后等待 ${waitMinutes} 分钟，避免触发限制...`)
          await wait(CONFIG.failureWaitMs)
        }
      } else {
        consecutiveFailures = 0
      }

      // 账户之间的间隔
      if (i < accounts.length - 1) {
        const intervalMs = CONFIG.accountIntervalMs || 15000
        const intervalSec = Math.round(intervalMs / 1000)
        log('info', `等待 ${intervalSec} 秒后处理下一个账户...`)
        await wait(intervalMs)
      }
    }
  } finally {
    try {
      await redis.disconnect()
      log('info', 'Redis已断开')
    } catch (e) {
      // ignore
    }
  }

  // 汇总结果
  console.log('\n' + '═'.repeat(60))
  console.log('                    导入结果汇总')
  console.log('═'.repeat(60))

  let totalCreated = 0
  let totalSkipped = 0
  let totalFailed = 0

  for (const result of allResults) {
    console.log(`\n📧 ${result.email}:`)

    if (result.skipped === true) {
      totalSkipped++
      console.log(`   ⏭️ 整个账户跳过: ${result.existingAccount}`)
      continue
    }

    if (result.success) {
      if (result.created) {
        for (const acc of result.created) {
          totalCreated++
          console.log(`   ✅ ${acc.name} (Team: ${acc.team})`)
        }
      }
      if (result.skipped) {
        for (const skip of result.skipped) {
          totalSkipped++
          console.log(`   ⏭️ 跳过: ${skip.team} -> ${skip.existingAccount}`)
        }
      }
      if (result.failed) {
        for (const fail of result.failed) {
          totalFailed++
          console.log(`   ❌ 失败: ${fail.team} - ${fail.error}`)
        }
      }
    } else {
      totalFailed++
      console.log(`   ❌ 失败: ${result.error}`)
    }
  }

  console.log('\n' + '─'.repeat(60))
  console.log(`总计: 创建 ${totalCreated} | 跳过 ${totalSkipped} | 失败 ${totalFailed}`)
  console.log('═'.repeat(60))

  process.exit(totalFailed > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error('未捕获的错误:', error)
  process.exit(1)
})
