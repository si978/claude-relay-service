#!/usr/bin/env node
/**
 * OpenAI Refresh Token 多Team导入工具
 * 使用 refresh token 直接获取 access token，无需浏览器登录
 * 支持多Team独立授权
 */

const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '../.env') })

const axios = require('axios')
const redis = require('../src/models/redis')
const openaiAccountService = require('../src/services/openaiAccountService')
const ProxyHelper = require('../src/utils/proxyHelper')

// ============================================================
// 待导入账户列表
// ============================================================
const ACCOUNTS = [
  // 格式: { email, password, emailPassword, refreshToken }
  // 示例: { email: 'user@outlook.com', password: 'OpenAI密码', emailPassword: '邮箱密码', refreshToken: 'rt_xxx...' },
]

// ============================================================
// 配置
// ============================================================
const CONFIG = {
  proxy: {
    type: 'http',
    host: '127.0.0.1',
    port: 7897
  },
  saveProxyToAccount: false,
  skipExisting: false,
  accountType: 'shared',
  priority: 50,
  // 多Team模式：为每个Team创建独立账户
  multiTeamMode: true,
  // 指定要导入的Team索引（空数组表示全部）
  teamIndexes: [],
  // 指定要导入的Team名称（空数组表示不过滤）
  teamNames: []
}

const OPENAI_CONFIG = {
  BASE_URL: 'https://auth.openai.com',
  CLIENT_ID: 'app_EMoamEEZ73f0CkXaXp7hrann'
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
// 使用 Refresh Token 获取新的 Access Token
// ============================================================

async function refreshAccessToken(refreshToken) {
  const tokenData = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: OPENAI_CONFIG.CLIENT_ID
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
// 账户管理
// ============================================================

async function generateUniqueAccountName(teamTitle, email) {
  const emailPrefix = email.split('@')[0]
  const teamName = teamTitle || 'Default'

  const existingAccounts = await openaiAccountService.getAllAccounts()
  const existingNames = existingAccounts.map((acc) => acc.name)

  const baseName = teamName === emailPrefix ? emailPrefix : teamName

  let sequence = 1
  for (const name of existingNames) {
    const match = name.match(new RegExp(`^${baseName}-(\\d+)`))
    if (match) {
      const num = parseInt(match[1])
      if (num >= sequence) sequence = num + 1
    }
  }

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
  return existingAccounts.find((acc) => acc.accountInfo?.organizationId === organizationId)
}

// ============================================================
// 导入单个账户
// ============================================================

async function importAccount(account, index, total) {
  const { email, refreshToken } = account

  log('progress', `\n${'═'.repeat(60)}`)
  log('progress', `[${index + 1}/${total}] 处理账户: ${email}`)

  if (!refreshToken) {
    log('error', '缺少 refreshToken')
    return { success: false, email, error: '缺少 refreshToken' }
  }

  const getTeamName = (org) => {
    if (org.name && org.name !== 'Personal' && org.name.trim()) {
      return org.name.trim()
    }
    if (org.title && org.title !== 'Personal' && org.title.trim()) {
      return org.title.trim()
    }
    return null
  }

  const shouldImportTeam = (org, teamIndex) => {
    if (CONFIG.teamIndexes && CONFIG.teamIndexes.length > 0) {
      if (!CONFIG.teamIndexes.includes(teamIndex)) return false
    }
    if (CONFIG.teamNames && CONFIG.teamNames.length > 0) {
      const teamName = getTeamName(org) || ''
      const teamTitle = org.title || ''
      if (!CONFIG.teamNames.includes(teamName) && !CONFIG.teamNames.includes(teamTitle)) return false
    }
    return true
  }

  try {
    // 步骤1: 使用 refresh token 获取 access token
    log('info', '步骤1: 使用 refresh token 获取 access token...')
    const tokens = await refreshAccessToken(refreshToken)
    log('success', 'Token 刷新成功')

    // 步骤2: 解析 Token 获取用户信息
    log('info', '步骤2: 解析用户信息...')
    const payload = parseJwt(tokens.id_token)
    
    if (!payload) {
      throw new Error('无法解析 id_token')
    }

    const authClaims = payload['https://api.openai.com/auth'] || {}
    const organizations = authClaims.organizations || []
    const userEmail = payload.email || email

    log('success', `获取到 ${organizations.length} 个Team(s)`)

    // 显示所有Team
    if (organizations.length > 0) {
      log('info', 'Team列表:')
      for (let i = 0; i < organizations.length; i++) {
        const org = organizations[i]
        const teamName = getTeamName(org) || userEmail.split('@')[0]
        const willImport = shouldImportTeam(org, i)
        log('info', `  [${i}] ${org.id} - ${teamName} (${org.title || 'N/A'}) - ${willImport ? '将导入' : '跳过'}`)
      }
    }

    // 步骤3: 创建账户
    const results = { created: [], skipped: [], failed: [] }

    if (organizations.length === 0) {
      // 没有 organization
      const emailPrefix = userEmail.split('@')[0]
      const accountName = await generateUniqueAccountName(emailPrefix, userEmail)

      const accountData = {
        name: accountName,
        description: `Refresh token import - ${new Date().toISOString()}`,
        accountType: CONFIG.accountType,
        priority: CONFIG.priority,
        openaiOauth: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token || refreshToken,
          idToken: tokens.id_token,
          expires_in: tokens.expires_in
        },
        accountInfo: { email: userEmail, emailVerified: payload.email_verified || false }
      }

      const createdAccount = await openaiAccountService.createAccount(accountData)
      results.created.push({ name: accountName, team: emailPrefix, id: createdAccount.id })
      log('success', `创建成功: ${accountName}`)
    } else {
      // 有多个 Team
      for (let teamIndex = 0; teamIndex < organizations.length; teamIndex++) {
        const org = organizations[teamIndex]
        const teamName = getTeamName(org) || userEmail.split('@')[0]
        const teamTitle = org.title || teamName

        // 检查是否应该导入
        if (!shouldImportTeam(org, teamIndex)) {
          log('info', `跳过Team ${teamIndex}: ${teamName} (不在导入列表中)`)
          results.skipped.push({ team: teamName, reason: '不在导入列表中' })
          continue
        }

        // 检查是否已存在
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
          description: `Refresh token import (Team ${teamIndex}) - ${new Date().toISOString()}`,
          accountType: CONFIG.accountType,
          priority: CONFIG.priority,
          openaiOauth: {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token || refreshToken,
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
            selectedTeamIndex: teamIndex,
            organizations
          }
        }

        const createdAccount = await openaiAccountService.createAccount(accountData)
        results.created.push({ name: accountName, team: teamName, id: createdAccount.id, teamIndex })
        log('success', `创建成功: ${accountName} (Team ${teamIndex}: ${teamName})`)
      }
    }

    return { success: true, email, ...results }
  } catch (error) {
    log('error', `导入失败: ${error.message}`)
    if (error.response) {
      log('debug', `响应状态: ${error.response.status}`)
      log('debug', `响应数据: ${JSON.stringify(error.response.data)}`)
    }
    return { success: false, email, error: error.message }
  }
}

// ============================================================
// 主函数
// ============================================================

async function main() {
  console.log('═'.repeat(60))
  console.log('   OpenAI Refresh Token 多Team导入工具')
  console.log('═'.repeat(60))

  if (ACCOUNTS.length === 0) {
    console.log('\n❌ 没有待导入的账户')
    process.exit(0)
  }

  console.log(`\n待导入账户数: ${ACCOUNTS.length}`)
  console.log(`代理配置: ${CONFIG.proxy.type}://${CONFIG.proxy.host}:${CONFIG.proxy.port}`)
  console.log(`多Team模式: ${CONFIG.multiTeamMode ? '启用' : '禁用'}`)
  console.log(`跳过已存在: ${CONFIG.skipExisting}`)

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
    for (let i = 0; i < ACCOUNTS.length; i++) {
      const result = await importAccount(ACCOUNTS[i], i, ACCOUNTS.length)
      allResults.push(result)

      if (i < ACCOUNTS.length - 1) {
        log('info', '等待5秒后处理下一个账户...')
        await wait(5000)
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
          console.log(`   ⏭️ 跳过: ${skip.team} - ${skip.reason || skip.existingAccount}`)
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
