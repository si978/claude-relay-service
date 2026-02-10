#!/usr/bin/env node
require('dotenv').config({ path: require('path').join(__dirname, '../.env') })
const redis = require('../src/models/redis')
const crypto = require('crypto')
const config = require('../config/config')
const fs = require('fs')
const path = require('path')

// 直接实现解密
const ALGORITHM = 'aes-256-cbc'
const IV_LENGTH = 16

function decrypt(text, salt = 'openai-account-salt') {
  if (!text || !text.includes(':')) return text
  try {
    const key = crypto.scryptSync(config.security.encryptionKey, salt, 32)
    const [ivHex, encrypted] = text.split(':')
    const iv = Buffer.from(ivHex, 'hex')
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
    let decrypted = decipher.update(encrypted, 'hex', 'utf8')
    decrypted += decipher.final('utf8')
    return decrypted
  } catch (e) {
    return text
  }
}

async function main() {
  await redis.connect()
  const client = redis.getClientSafe()
  const keys = await client.keys('openai:account:*')
  const accountKeys = keys.filter(k => !k.includes('index'))
  
  for (const key of accountKeys) {
    const data = await client.hgetall(key)
    if (data.name === 'hengya46063-3' && data.openaiOauth) {
      const decrypted = decrypt(data.openaiOauth)
      const oauth = JSON.parse(decrypted)
      // 写入文件避免脱敏
      fs.writeFileSync(path.join(__dirname, 'temp-token.txt'), oauth.refreshToken)
      console.log('Token 已写入 scripts/temp-token.txt')
      break
    }
  }
  
  await redis.disconnect()
}

main().catch(console.error)
