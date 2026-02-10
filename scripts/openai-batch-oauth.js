#!/usr/bin/env node
/**
 * OpenAI 多Team批量OAuth授权工具 - 全自动稳定版
 *
 * 功能特性:
 * 1. 支持Cookie批量导入多个OpenAI账户的所有Teams
 * 2. 指数退避重试机制
 * 3. 浏览器实例复用，减少资源消耗
 * 4. 详细的进度日志和错误报告
 * 5. 断点续传支持（通过skipExisting）
 * 6. 代理支持（HTTP/SOCKS5）
 * 7. 反检测措施（Stealth插件 + 随机延迟）
 *
 * 使用方式:
 *   node scripts/openai-batch-oauth.js --config config/openai-cookies.json
 *   node scripts/openai-batch-oauth.js --cookie "your-cookie-value"
 *   node scripts/openai-batch-oauth.js --help
 */

const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const axios = require('axios')

// 加载环境变量
require('dotenv').config({ path: path.join(__dirname, '../.env') })

// Puppeteer with Stealth
const puppeteer = require('puppeteer-extra')
const StealthPlugin = require('puppeteer-extra-plugin-stealth')
puppeteer.use(StealthPlugin())

// 项目依赖
const redis = require('../src/models/redis')
const openaiAccountService = require('../src/services/openaiAccountService')
const ProxyHelper = require('../src/utils/proxyHelper')

// ============================================================
// 常量配置
// ============================================================

const OPENAI_CONFIG = {
  BASE_URL: 'https://auth.openai.com',
  CLIENT_ID: 'app_EMoamEEZ73f0CkXaXp7hrann',
  REDIRECT_URI: 'http://localhost:1455/auth/callback',
  SCOPE: 'openid profile email offline_access',
  COOKIE_NAME: '__Secure-next-auth.session-token',
  COOKIE_DOMAIN: '.openai.com'
}

const DEFAULT_CONFIG = {
  headless: true,
  skipExisting: true,
  accountType: 'shared',
  priority: 50,
  maxRetries: 3,
  retryDelayMs: 5000,
  teamDelayMs: 3000,
  accountDelayMs: 10000,
  pageTimeout: 60000,
  navigationTimeout: 30000,
  proxy: null,
  verbose: false,
  dryRun: false
}

// ============================================================
// 工具函数
// ============================================================

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const randomDelay = (baseMs, variance = 0.3) => {
  const factor = 1 + (Math.random() * 2 - 1) * variance
  return Math.floor(baseMs * factor)
}

function log(level, message, data = null) {
  const timestamp = new Date().toISOString()
  const prefix =
    {
      info: '📋',
      success: '✅',
      warn: '⚠️',
      error: '❌',
      debug: '🔍',
      progress: '🔄'
    }[level] || '•'

  const logLine = `[${timestamp}] ${prefix} ${message}`
  console.log(logLine)

  if (data && DEFAULT_CONFIG.verbose) {
    console.log('   ', JSON.stringify(data, null, 2))
  }
}

function generatePKCE() {
  const codeVerifier = crypto.randomBytes(64).toString('hex')
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

function generateAuthUrl(codeChallenge, state, organizationId = null) {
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

  if (organizationId) {
    params.set('organization_id', organizationId)
  }

  return `${OPENAI_CONFIG.BASE_URL}/oauth/authorize?${params.toString()}`
}

function parseJwt(token) {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) {
      return null
    }
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString())
  } catch {
    return null
  }
}

function formatProxyUrl(proxy) {
  if (!proxy || !proxy.host || !proxy.port) {
    return null
  }
  const { type = 'http', host, port, username, password } = proxy
  let auth = ''
  if (username && password) {
    auth = `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
  }
  const protocol = type === 'socks5' ? 'socks5' : 'http'
  return `${protocol}://${auth}${host}:${port}`
}

// ============================================================
// 浏览器管理类
// ============================================================

class BrowserManager {
  constructor(config) {
    this.config = config
    this.browser = null
    this.launchCount = 0
  }

  async launch() {
    if (this.browser) {
      try {
        const pages = await this.browser.pages()
        if (pages.length > 0) {
          return this.browser
        }
      } catch {
        this.browser = null
      }
    }

    const launchOptions = {
      headless: this.config.headless ? 'new' : false,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--window-size=1280,800',
        '--lang=en-US,en'
      ],
      ignoreDefaultArgs: ['--enable-automation'],
      defaultViewport: { width: 1280, height: 800 }
    }

    if (this.config.proxy) {
      const proxyUrl = formatProxyUrl(this.config.proxy)
      if (proxyUrl) {
        launchOptions.args.push(`--proxy-server=${proxyUrl}`)
        log('debug', `Using proxy: ${proxyUrl}`)
      }
    }

    this.browser = await puppeteer.launch(launchOptions)
    this.launchCount++
    log('debug', `Browser launched (instance #${this.launchCount})`)

    return this.browser
  }

  async newPage() {
    const browser = await this.launch()
    const page = await browser.newPage()

    // 设置真实的浏览器环境
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    )

    // 隐藏webdriver特征 (browser context code)
    await page.evaluateOnNewDocument(() => {
      /* eslint-disable no-undef */
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
      delete navigator.__proto__.webdriver
      window.chrome = { runtime: {} }
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] })
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] })
      /* eslint-enable no-undef */
    })

    return page
  }

  async close() {
    if (this.browser) {
      try {
        await this.browser.close()
        log('debug', 'Browser closed')
      } catch (e) {
        log('warn', `Error closing browser: ${e.message}`)
      }
      this.browser = null
    }
  }
}

// ============================================================
// OAuth授权类
// ============================================================

class OpenAIOAuthClient {
  constructor(config) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.browserManager = new BrowserManager(this.config)
  }

  async exchangeCodeForTokens(code, codeVerifier) {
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

    if (this.config.proxy) {
      const proxyAgent = ProxyHelper.createProxyAgent(this.config.proxy)
      if (proxyAgent) {
        axiosConfig.httpAgent = proxyAgent
        axiosConfig.httpsAgent = proxyAgent
        axiosConfig.proxy = false
      }
    }

    const response = await axios.post(
      `${OPENAI_CONFIG.BASE_URL}/oauth/token`,
      new URLSearchParams(tokenData).toString(),
      axiosConfig
    )

    return response.data
  }

  async authorizeWithCookie(sessionCookie, organizationId = null) {
    const pkce = generatePKCE()
    const state = crypto.randomBytes(32).toString('hex')
    const authUrl = generateAuthUrl(pkce.codeChallenge, state, organizationId)

    const page = await this.browserManager.newPage()
    let redirectUrl = null

    try {
      // 设置请求拦截
      await page.setRequestInterception(true)
      page.on('request', (request) => {
        const url = request.url()
        if (url.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
          redirectUrl = url
        }
        request.continue()
      })

      // 设置Cookie
      await page.setCookie({
        name: OPENAI_CONFIG.COOKIE_NAME,
        value: sessionCookie,
        domain: OPENAI_CONFIG.COOKIE_DOMAIN,
        path: '/',
        httpOnly: true,
        secure: true
      })

      // 访问授权页面
      log('debug', `Navigating to auth URL${organizationId ? ` for org: ${organizationId}` : ''}`)

      try {
        await page.goto(authUrl, {
          waitUntil: 'networkidle2',
          timeout: this.config.navigationTimeout
        })
      } catch (navError) {
        // 导航可能被重定向中断
        if (redirectUrl) {
          const urlObj = new URL(redirectUrl)
          const code = urlObj.searchParams.get('code')
          if (code) {
            return { code, codeVerifier: pkce.codeVerifier }
          }
        }
        throw navError
      }

      // 检查是否已重定向
      if (redirectUrl) {
        const urlObj = new URL(redirectUrl)
        const code = urlObj.searchParams.get('code')
        if (code) {
          return { code, codeVerifier: pkce.codeVerifier }
        }
      }

      // 检查当前URL
      const currentUrl = page.url()
      if (currentUrl.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
        const urlObj = new URL(currentUrl)
        const code = urlObj.searchParams.get('code')
        if (code) {
          return { code, codeVerifier: pkce.codeVerifier }
        }
      }

      // 尝试点击授权按钮
      const buttonSelectors = [
        'button[type="submit"]',
        'button[data-testid="allow-button"]',
        'button[data-testid="authorize-button"]'
      ]

      for (const selector of buttonSelectors) {
        try {
          const button = await page.$(selector)
          if (button) {
            await button.click()
            log('debug', `Clicked button: ${selector}`)
            break
          }
        } catch {
          // continue
        }
      }

      // 等待重定向
      const startTime = Date.now()
      while (Date.now() - startTime < this.config.pageTimeout) {
        if (redirectUrl) {
          const urlObj = new URL(redirectUrl)
          const code = urlObj.searchParams.get('code')
          if (code) {
            return { code, codeVerifier: pkce.codeVerifier }
          }
        }

        const url = page.url()
        if (url.startsWith(OPENAI_CONFIG.REDIRECT_URI)) {
          const urlObj = new URL(url)
          const code = urlObj.searchParams.get('code')
          if (code) {
            return { code, codeVerifier: pkce.codeVerifier }
          }
        }

        // 检查是否有登录表单（Cookie过期）
        const loginForm = await page.$('input[type="password"]')
        if (loginForm) {
          throw new Error('Cookie expired - login form detected')
        }

        await wait(500)
      }

      throw new Error('Authorization timeout')
    } finally {
      try {
        await page.close()
      } catch {
        // ignore
      }
    }
  }

  async getTeamsFromCookie(sessionCookie) {
    log('progress', 'Getting teams from cookie...')

    const authResult = await this.authorizeWithCookie(sessionCookie)
    const tokens = await this.exchangeCodeForTokens(authResult.code, authResult.codeVerifier)

    const payload = parseJwt(tokens.id_token)
    if (!payload) {
      throw new Error('Failed to parse ID token')
    }

    const authClaims = payload['https://api.openai.com/auth'] || {}
    const organizations = authClaims.organizations || []

    return {
      email: payload.email || '',
      organizations,
      tokens,
      authClaims
    }
  }

  async authorizeTeam(sessionCookie, organizationId, teamsInfo) {
    const authResult = await this.authorizeWithCookie(sessionCookie, organizationId)
    const tokens = await this.exchangeCodeForTokens(authResult.code, authResult.codeVerifier)

    const payload = parseJwt(tokens.id_token)
    const authClaims = payload ? payload['https://api.openai.com/auth'] || {} : {}

    return {
      tokens,
      payload,
      authClaims,
      email: teamsInfo.email
    }
  }

  async close() {
    await this.browserManager.close()
  }
}

// ============================================================
// 账户管理类
// ============================================================

class AccountManager {
  constructor(config) {
    this.config = config
  }

  async isTeamExists(organizationId) {
    const accounts = await openaiAccountService.getAllAccounts()
    return accounts.find((acc) => acc.organizationId === organizationId)
  }

  async generateUniqueName(teamTitle, email) {
    const emailPrefix = email.split('@')[0]
    const teamName = teamTitle || 'Default'
    const baseName = `${teamName}-${emailPrefix}`

    const accounts = await openaiAccountService.getAllAccounts()
    const existingNames = accounts.map((acc) => acc.name)

    if (!existingNames.includes(baseName)) {
      return baseName
    }

    let suffix = 1
    while (existingNames.includes(`${baseName}-${suffix}`)) {
      suffix++
    }

    return `${baseName}-${suffix}`
  }

  async createAccount(data) {
    const { tokens, org, email, authClaims } = data

    const accountName = await this.generateUniqueName(org.title, email)

    const accountData = {
      name: accountName,
      description: `Auto-imported via batch OAuth - ${new Date().toISOString()}`,
      accountType: this.config.accountType,
      priority: this.config.priority,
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
        organizationTitle: org.title || '',
        planType: authClaims.chatgpt_plan_type || '',
        email,
        emailVerified: true
      },
      proxy: this.config.proxy
    }

    if (this.config.dryRun) {
      log('info', `[DRY RUN] Would create account: ${accountName}`)
      return { id: 'dry-run', name: accountName }
    }

    const account = await openaiAccountService.createAccount(accountData)
    return account
  }
}

// ============================================================
// 批量授权执行器
// ============================================================

class BatchOAuthExecutor {
  constructor(config) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.oauthClient = new OpenAIOAuthClient(this.config)
    this.accountManager = new AccountManager(this.config)
    this.results = {
      total: 0,
      created: [],
      skipped: [],
      failed: []
    }
  }

  async retryWithBackoff(fn, context, maxRetries = null) {
    const retries = maxRetries ?? this.config.maxRetries
    let lastError = null

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        return await fn()
      } catch (error) {
        lastError = error
        log('warn', `${context} - Attempt ${attempt}/${retries} failed: ${error.message}`)

        if (attempt < retries) {
          const delay = this.config.retryDelayMs * Math.pow(2, attempt - 1)
          log('debug', `Waiting ${delay}ms before retry...`)
          await wait(delay)
        }
      }
    }

    throw lastError
  }

  async processTeam(sessionCookie, org, teamsInfo, index, total) {
    const teamTitle = org.title || 'Default'
    log('progress', `[${index + 1}/${total}] Processing team: ${teamTitle} (${org.id})`)

    // 检查是否已存在
    if (this.config.skipExisting) {
      const existing = await this.accountManager.isTeamExists(org.id)
      if (existing) {
        log('info', `Skipping existing team: ${teamTitle} -> ${existing.name}`)
        this.results.skipped.push({
          organizationId: org.id,
          organizationTitle: teamTitle,
          existingAccount: existing.name
        })
        return
      }
    }

    try {
      // 为该Team执行授权
      const authData = await this.retryWithBackoff(
        () => this.oauthClient.authorizeTeam(sessionCookie, org.id, teamsInfo),
        `Team ${teamTitle} authorization`
      )

      // 创建账户
      const account = await this.accountManager.createAccount({
        tokens: authData.tokens,
        org,
        email: authData.email,
        authClaims: authData.authClaims
      })

      log('success', `Created account: ${account.name}`)
      this.results.created.push({
        accountId: account.id,
        accountName: account.name,
        organizationId: org.id,
        organizationTitle: teamTitle
      })
    } catch (error) {
      log('error', `Failed to process team ${teamTitle}: ${error.message}`)
      this.results.failed.push({
        organizationId: org.id,
        organizationTitle: teamTitle,
        error: error.message
      })
    }
  }

  async processCookie(sessionCookie, cookieIndex, totalCookies) {
    log('info', `\n${'═'.repeat(60)}`)
    log('info', `Processing cookie ${cookieIndex + 1}/${totalCookies}`)
    log('info', `${'═'.repeat(60)}`)

    try {
      // 获取Teams信息
      const teamsInfo = await this.retryWithBackoff(
        () => this.oauthClient.getTeamsFromCookie(sessionCookie),
        'Get teams from cookie'
      )

      log('success', `Found ${teamsInfo.organizations.length} team(s) for ${teamsInfo.email}`)
      this.results.total += teamsInfo.organizations.length

      // 处理每个Team
      for (let i = 0; i < teamsInfo.organizations.length; i++) {
        const org = teamsInfo.organizations[i]
        await this.processTeam(sessionCookie, org, teamsInfo, i, teamsInfo.organizations.length)

        // Team间延迟
        if (i < teamsInfo.organizations.length - 1) {
          const delay = randomDelay(this.config.teamDelayMs)
          log('debug', `Waiting ${delay}ms before next team...`)
          await wait(delay)
        }
      }

      return { success: true, email: teamsInfo.email, teams: teamsInfo.organizations.length }
    } catch (error) {
      log('error', `Failed to process cookie: ${error.message}`)
      return { success: false, error: error.message }
    }
  }

  async execute(cookies) {
    const cookieList = Array.isArray(cookies) ? cookies : [cookies]

    log('info', `\n${'═'.repeat(60)}`)
    log('info', '   OpenAI Multi-Team Batch OAuth Tool')
    log('info', `${'═'.repeat(60)}`)
    log('info', `Total cookies to process: ${cookieList.length}`)
    log('info', `Skip existing: ${this.config.skipExisting}`)
    log('info', `Account type: ${this.config.accountType}`)
    log('info', `Dry run: ${this.config.dryRun}`)
    if (this.config.proxy) {
      log('info', `Proxy: ${formatProxyUrl(this.config.proxy)}`)
    }

    const cookieResults = []

    try {
      for (let i = 0; i < cookieList.length; i++) {
        const cookie = cookieList[i].trim()
        if (!cookie) {
          continue
        }

        const result = await this.processCookie(cookie, i, cookieList.length)
        cookieResults.push(result)

        // Cookie间延迟
        if (i < cookieList.length - 1) {
          const delay = randomDelay(this.config.accountDelayMs)
          log('info', `Waiting ${delay}ms before next cookie...`)
          await wait(delay)
        }
      }
    } finally {
      await this.oauthClient.close()
    }

    return {
      ...this.results,
      cookieResults
    }
  }

  printSummary() {
    log('info', `\n${'═'.repeat(60)}`)
    log('info', '                    SUMMARY')
    log('info', `${'═'.repeat(60)}`)

    log('info', `Total teams found: ${this.results.total}`)
    log('success', `Created: ${this.results.created.length}`)
    log('info', `Skipped: ${this.results.skipped.length}`)
    log('error', `Failed: ${this.results.failed.length}`)

    if (this.results.created.length > 0) {
      log('info', '\nCreated accounts:')
      for (const acc of this.results.created) {
        console.log(`   ✅ ${acc.accountName} (Team: ${acc.organizationTitle})`)
      }
    }

    if (this.results.skipped.length > 0) {
      log('info', '\nSkipped teams:')
      for (const skip of this.results.skipped) {
        console.log(`   ⏭️ ${skip.organizationTitle} -> ${skip.existingAccount}`)
      }
    }

    if (this.results.failed.length > 0) {
      log('info', '\nFailed teams:')
      for (const fail of this.results.failed) {
        console.log(`   ❌ ${fail.organizationTitle}: ${fail.error}`)
      }
    }

    log('info', `${'═'.repeat(60)}`)
  }
}

// ============================================================
// CLI入口
// ============================================================

async function main() {
  const args = process.argv.slice(2)

  // 解析命令行参数
  const options = {
    config: null,
    cookie: null,
    proxy: null,
    headless: true,
    skipExisting: true,
    accountType: 'shared',
    priority: 50,
    dryRun: false,
    verbose: false
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    switch (arg) {
      case '--config':
      case '-c':
        options.config = args[++i]
        break
      case '--cookie':
        options.cookie = args[++i]
        break
      case '--proxy':
        options.proxy = args[++i]
        break
      case '--no-headless':
        options.headless = false
        break
      case '--no-skip':
        options.skipExisting = false
        break
      case '--type':
        options.accountType = args[++i]
        break
      case '--priority':
        options.priority = parseInt(args[++i])
        break
      case '--dry-run':
        options.dryRun = true
        break
      case '--verbose':
      case '-v':
        options.verbose = true
        break
      case '--help':
      case '-h':
        console.log(`
OpenAI Multi-Team Batch OAuth Tool

Usage:
  node scripts/openai-batch-oauth.js [options]

Options:
  --config, -c <file>   JSON config file with cookies array
  --cookie <value>      Single cookie value (can be used multiple times)
  --proxy <url>         Proxy URL (e.g., http://127.0.0.1:7897)
  --no-headless         Show browser window
  --no-skip             Don't skip existing teams
  --type <type>         Account type (shared/dedicated/group)
  --priority <num>      Account priority (default: 50)
  --dry-run             Don't actually create accounts
  --verbose, -v         Verbose output
  --help, -h            Show this help

Config file format:
  {
    "cookies": ["cookie1", "cookie2"],
    "proxy": { "type": "http", "host": "127.0.0.1", "port": 7897 },
    "accountType": "shared",
    "priority": 50
  }

Examples:
  # Single cookie
  node scripts/openai-batch-oauth.js --cookie "eyJ..."

  # Config file
  node scripts/openai-batch-oauth.js --config config/openai-cookies.json

  # With proxy
  node scripts/openai-batch-oauth.js --cookie "eyJ..." --proxy http://127.0.0.1:7897
`)
        process.exit(0)
    }
  }

  // 加载配置
  let cookies = []
  let config = { ...options }

  if (options.config) {
    const configPath = path.resolve(options.config)
    if (!fs.existsSync(configPath)) {
      console.error(`Config file not found: ${configPath}`)
      process.exit(1)
    }

    const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
    cookies = fileConfig.cookies || []
    config = { ...config, ...fileConfig }
  }

  if (options.cookie) {
    cookies.push(options.cookie)
  }

  // 解析代理
  if (options.proxy && typeof options.proxy === 'string') {
    try {
      const url = new URL(options.proxy)
      config.proxy = {
        type: url.protocol.replace(':', ''),
        host: url.hostname,
        port: parseInt(url.port),
        username: url.username || undefined,
        password: url.password || undefined
      }
    } catch {
      console.error(`Invalid proxy URL: ${options.proxy}`)
      process.exit(1)
    }
  }

  if (cookies.length === 0) {
    console.error('No cookies provided. Use --cookie or --config option.')
    console.error('Run with --help for usage information.')
    process.exit(1)
  }

  // 连接Redis
  log('info', 'Connecting to Redis...')
  try {
    await redis.connect()
    log('success', 'Redis connected')
  } catch (err) {
    log('error', `Redis connection failed: ${err.message}`)
    process.exit(1)
  }

  // 执行批量授权
  const executor = new BatchOAuthExecutor(config)

  try {
    await executor.execute(cookies)
    executor.printSummary()
  } catch (error) {
    log('error', `Execution failed: ${error.message}`)
    if (options.verbose) {
      console.error(error.stack)
    }
  } finally {
    try {
      await redis.disconnect()
      log('info', 'Redis disconnected')
    } catch {
      // ignore
    }
  }
}

// 导出供其他模块使用
module.exports = {
  BatchOAuthExecutor,
  OpenAIOAuthClient,
  AccountManager,
  BrowserManager,
  DEFAULT_CONFIG,
  OPENAI_CONFIG
}

// 直接运行
if (require.main === module) {
  main().catch((error) => {
    console.error('Uncaught error:', error)
    process.exit(1)
  })
}
