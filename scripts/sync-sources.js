const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execSync } = require('child_process')

const SOURCES_DIR = path.join(__dirname, '..', 'sources')
const REGISTRY_PATH = path.join(SOURCES_DIR, 'registry.json')
const MANIFEST_PATH = path.join(SOURCES_DIR, 'manifest.json')

function isValidScript(text) {
  if (!text) return false
  const trimmed = text.trim()
  if (!trimmed.startsWith('/*')) return false
  if (/^<!doctype|^<html/i.test(trimmed)) return false
  return /^\/\*[\S\s]+?\*\//.test(trimmed) && (/@name\s+/i.test(trimmed) || trimmed.includes('EVENT_NAMES') || trimmed.includes('globalThis.lx'))
}

function parseMeta(text) {
  const headerMatch = /^\/\*[\S\s]+?\*\//.exec(text)
  const meta = { name: '', version: '' }
  if (!headerMatch) return meta
  for (const line of headerMatch[0].split(/\r?\n/)) {
    const m = /^\s?\*\s?@(\w+)\s+(.+)$/.exec(line)
    if (!m) continue
    if (m[1] === 'name') meta.name = m[2].trim()
    if (m[1] === 'version') meta.version = m[2].trim()
  }
  return meta
}

async function fetchText(url, timeoutMs = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function checkXinghaiUpdate(xinghaiFile) {
  try {
    if (!fs.existsSync(xinghaiFile)) return
    const text = fs.readFileSync(xinghaiFile, 'utf8')
    const meta = parseMeta(text)
    const ver = meta.version || 'v0'
    const respText = await fetchText(`https://yy.kxwa.top/lx/versionh2.php?ver=${encodeURIComponent(ver)}`, 8000)
    if (!respText) return
    const info = JSON.parse(respText)
    if (!info || !info.version) return
    const remoteVer = String(info.version).trim().replace(/^v/i, '')
    const localVer = String(ver).trim().replace(/^v/i, '')
    if (!remoteVer || remoteVer === localVer) return

    const updateUrl = String(info.update_url || '').trim()
    if (updateUrl && /\.js(\?.*)?$/i.test(updateUrl)) {
      const newScript = await fetchText(updateUrl, 15000)
      if (newScript && isValidScript(newScript)) {
        fs.writeFileSync(xinghaiFile, newScript, 'utf8')
        console.log(`Auto-updated xinghai.js to ${info.version}`)
        return
      }
    }

    if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) return
    const issueTitle = `[音源更新提醒] 星海音乐源发现新版本 ${info.version}`
    const existing = execSync(`gh issue list --state open --search "${info.version}" --json title`, { encoding: 'utf8' })
    const parsed = JSON.parse(existing || '[]')
    if (parsed.some(i => i.title && i.title.includes(info.version))) {
      console.log(`Issue for Xinghai ${info.version} already exists.`)
      return
    }
    const body = [
      `检测到 **星海音乐源** 发布新版本：**${info.version}**（当前仓库版本：${ver}）`,
      '',
      `**更新日志**：${info.changelog || info.message || '无'}`,
      `**下载地址**：${updateUrl || 'https://yy.kxwa.top/lx/vers.php'}`,
      '',
      '下载新版脚本后，重命名为 `xinghai.js` 并上传覆盖 `sources/xinghai.js` 即可自动同步到所有客户端。',
    ].join('\n')
    execSync(`gh issue create --title ${JSON.stringify(issueTitle)} --body ${JSON.stringify(body)}`, { stdio: 'inherit' })
  } catch (err) {
    console.log('Xinghai update check skipped/failed:', err.message)
  }
}

async function main() {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'))
  const manifestSources = []

  for (const item of registry) {
    if (!item || !item.key || !item.file) continue
    const filePath = path.join(SOURCES_DIR, item.file)

    if (item.upstream) {
      console.log(`Fetching upstream for ${item.key}: ${item.upstream}`)
      const fetched = await fetchText(item.upstream)
      if (fetched && isValidScript(fetched)) {
        const old = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''
        if (old !== fetched) {
          fs.writeFileSync(filePath, fetched, 'utf8')
          console.log(`Updated ${item.file} from upstream`)
        }
      } else {
        console.log(`Failed or invalid upstream for ${item.key}, keeping existing file`)
      }
    }

    if (item.key === 'xinghai') {
      await checkXinghaiUpdate(filePath)
    }

    if (!fs.existsSync(filePath)) {
      console.log(`Warning: ${item.file} does not exist, skipping from manifest`)
      continue
    }

    const script = fs.readFileSync(filePath, 'utf8')
    const meta = parseMeta(script)
    const hash = crypto.createHash('sha256').update(script, 'utf8').digest('hex').slice(0, 16)

    manifestSources.push({
      key: item.key,
      file: item.file,
      name: meta.name || item.key,
      version: meta.version || '',
      hash,
    })
  }

  const nextManifest = {
    sources: manifestSources,
  }
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(nextManifest, null, 2) + '\n', 'utf8')
  console.log(`Generated manifest.json with ${manifestSources.length} sources`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
