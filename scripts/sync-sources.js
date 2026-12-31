const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execSync } = require('child_process')

const SOURCES_DIR = path.join(__dirname, '..', 'sources')
const REGISTRY_PATH = path.join(SOURCES_DIR, 'registry.json')
const MANIFEST_PATH = path.join(SOURCES_DIR, 'manifest.json')
const ANHE_STATUS_URL = 'https://anhe-player.loc.cc/sources-status.json'
const ANHE_SOURCE_BASE = 'https://anhe-player.loc.cc/sources'

function isValidScript(text) {
  if (!text) return false
  const trimmed = text.trim()
  if (!trimmed.startsWith('/*')) return false
  if (/^<!doctype|^<html/i.test(trimmed)) return false
  if (!(/^\/\*[\S\s]+?\*\//.test(trimmed) && (/@name\s+/i.test(trimmed) || trimmed.includes('EVENT_NAMES') || trimmed.includes('globalThis.lx')))) {
    return false
  }
  if (/\beval\s*\(/.test(trimmed) || /\bnew\s+Function\b/.test(trimmed)) {
    console.warn('SECURITY WARNING: Rejected script containing eval() or new Function')
    return false
  }
  return true
}

function parseMeta(text) {
  const headerMatch = /^\/\*[\S\s]+?\*\//.exec(text)
  const meta = { name: '', version: '', description: '', changelog: '' }
  if (!headerMatch) return meta
  const header = headerMatch[0]
  let inChangelog = false
  const changelogLines = []
  for (const line of header.split(/\r?\n/)) {
    const m = /^\s?\*\s?@(\w+)\s*(.*)$/.exec(line)
    if (m) {
      inChangelog = m[1] === 'changelog'
      if (m[1] === 'name') meta.name = m[2].trim()
      else if (m[1] === 'version') meta.version = m[2].trim()
      else if (m[1] === 'description') meta.description = m[2].trim()
      else if (m[1] === 'changelog' && m[2].trim()) changelogLines.push(m[2].trim())
    } else if (inChangelog) {
      const cleaned = line.replace(/^\s*\*?\s?/, '').replace(/\*\/$/, '').trim()
      if (cleaned) changelogLines.push(cleaned)
    }
  }
  meta.changelog = changelogLines.join('\n')
  return meta
}

function extractVersionComparable(ver) {
  if (!ver) return null
  const s = String(ver).trim()
  // Date embedded in version string, e.g. "橘子·最后更新·2026-11-19"
  const dateMatch = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (dateMatch) {
    return {
      kind: 'num',
      parts: [parseInt(dateMatch[1], 10), parseInt(dateMatch[2], 10), parseInt(dateMatch[3], 10)],
    }
  }
  // Standard numeric/semver, e.g. "v3.2.23", "2.4.9", "11.11 接口满编版", "1.10.8"
  const numMatch = /(?:^|[^\d])v?(\d+(?:\.\d+)*)/i.exec(s)
  if (numMatch) {
    return {
      kind: 'num',
      parts: numMatch[1].split('.').map(n => parseInt(n, 10)),
    }
  }
  return null
}

/**
 * Returns:
 *   1 if a > b
 *   0 if a == b
 *  -1 if a < b
 * null if incomparable (e.g. "春·谷雨" vs "夏·立夏")
 */
function compareVersions(a, b) {
  const sa = String(a || '').trim()
  const sb = String(b || '').trim()
  if (sa === sb) return 0
  const pa = extractVersionComparable(sa)
  const pb = extractVersionComparable(sb)
  if (!pa || !pb) return null
  const len = Math.max(pa.parts.length, pb.parts.length)
  for (let i = 0; i < len; i++) {
    const va = pa.parts[i] || 0
    const vb = pb.parts[i] || 0
    if (va > vb) return 1
    if (va < vb) return -1
  }
  return 0
}

function hasQualityDowngradeHint(text) {
  if (!text) return false
  return /锁\s*320k|无损档.{0,8}锁|仅保留.{0,12}320k|魔改|降级/i.test(text)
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

async function fetchAnheStatus() {
  const raw = await fetchText(ANHE_STATUS_URL, 15000)
  if (!raw) {
    console.log('Warning: failed to fetch anhe-player sources-status.json')
    return []
  }
  try {
    const data = JSON.parse(raw)
    const list = Array.isArray(data?.sources) ? data.sources : []
    console.log(`Loaded ${list.length} sources from anhe-player sources-status.json`)
    return list
  } catch (err) {
    console.log('Warning: invalid JSON from anhe-player sources-status.json:', err.message)
    return []
  }
}

function findBestAnheMatch(anheList, anheName) {
  if (!anheName || !anheList.length) return null
  const target = String(anheName).trim().toLowerCase()
  const matches = anheList.filter(s => s && s.id && String(s.name || '').trim().toLowerCase() === target)
  if (!matches.length) return null
  // Prefer highest numeric version, then non-remote local entry (stable /sources/${id}.js)
  matches.sort((a, b) => {
    const cmp = compareVersions(b.version, a.version)
    if (cmp !== null && cmp !== 0) return cmp
    const aLocal = !String(a.id).startsWith('remote-')
    const bLocal = !String(b.id).startsWith('remote-')
    if (aLocal !== bLocal) return aLocal ? -1 : 1
    return 0
  })
  return matches[0]
}

function openReminderIssue(title, dedupeToken, body) {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    console.log(`[dry-run reminder] ${title}`)
    return
  }
  try {
    const query = JSON.stringify(dedupeToken)
    const existing = execSync(`gh issue list --state all --search ${query} --json title`, { encoding: 'utf8' })
    const parsed = JSON.parse(existing || '[]')
    if (parsed.some(i => i.title && i.title.includes(dedupeToken))) {
      console.log(`Reminder issue already exists for: ${dedupeToken}`)
      return
    }
    execSync(`gh issue create --title ${JSON.stringify(title)} --body ${JSON.stringify(body)}`, { stdio: 'inherit' })
  } catch (err) {
    console.log(`Failed to create reminder issue (${dedupeToken}):`, err.message)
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
    const cmp = compareVersions(info.version, ver)
    if (cmp !== 1) return

    const updateUrl = String(info.update_url || '').trim()
    if (updateUrl && /\.js(\?.*)?$/i.test(updateUrl)) {
      const newScript = await fetchText(updateUrl, 15000)
      if (newScript && isValidScript(newScript)) {
        const newMeta = parseMeta(newScript)
        if (compareVersions(newMeta.version, ver) === 1) {
          fs.writeFileSync(xinghaiFile, newScript, 'utf8')
          console.log(`Auto-updated xinghai.js to ${newMeta.version}`)
          return
        }
      }
    }

    const title = `[音源更新提醒] 星海音乐源发现新版本 ${info.version}`
    const body = [
      `检测到 **星海音乐源** 发布新版本：**${info.version}**（当前仓库版本：${ver}）`,
      '',
      `**更新日志**：${info.changelog || info.message || '无'}`,
      `**下载地址**：${updateUrl || 'https://yy.kxwa.top/lx/vers.php'}`,
      '',
      '下载新版脚本后，重命名为 `xinghai.js` 并上传覆盖 `sources/xinghai.js` 即可自动同步到所有客户端。',
    ].join('\n')
    openReminderIssue(title, `星海音乐源发现新版本 ${info.version}`, body)
  } catch (err) {
    console.log('Xinghai update check skipped/failed:', err.message)
  }
}

async function main() {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'))
  const anheList = await fetchAnheStatus()
  const manifestSources = []

  for (const item of registry) {
    if (!item || !item.key || !item.file) continue
    const filePath = path.join(SOURCES_DIR, item.file)
    const localScript = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''
    const localMeta = parseMeta(localScript)
    const localVer = localMeta.version || ''

    const candidates = []
    if (item.upstream) {
      candidates.push({ kind: 'upstream', url: item.upstream, hintedVersion: '' })
    }

    let anheMatch = null
    if (item.anheName) {
      anheMatch = findBestAnheMatch(anheList, item.anheName)
      if (anheMatch) {
        const anheUrl = `${ANHE_SOURCE_BASE}/${anheMatch.id}.js`
        console.log(`Matched anhe-player for ${item.key}: id=${anheMatch.id}, ver=${anheMatch.version}`)
        // Only add anhe-player as an auto-update candidate when the source has a fixed upstream
        // OR explicitly enables anheAutoUpdate; otherwise open a reminder Issue for review.
        if (item.upstream || item.anheAutoUpdate || !localScript) {
          const cmpHint = localVer ? compareVersions(anheMatch.version, localVer) : 1
          if (cmpHint === 1 || !localScript) {
            candidates.push({ kind: 'anhe', url: anheUrl, hintedVersion: anheMatch.version || '', anheMatch })
          } else {
            console.log(`Skipping anhe-player ${item.key} (remote=${anheMatch.version}, local=${localVer}, cmp=${cmpHint})`)
          }
        }
      } else {
        console.log(`No anhe-player match for ${item.key} (anheName=${item.anheName})`)
      }
    }

    // For sources without a fixed direct link (e.g. yuzhou/xingchen/qixian/xinghai/shiguang),
    // notify via GitHub Issue if anhe-player has a newer or differently versioned release.
    if (!item.upstream && !item.anheAutoUpdate && localScript && anheMatch) {
      const remoteVer = String(anheMatch.version || '').trim()
      const cmp = localVer ? compareVersions(remoteVer, localVer) : 1
      if (remoteVer && remoteVer !== localVer && (cmp === 1 || cmp === null)) {
        const anheUrl = `${ANHE_SOURCE_BASE}/${anheMatch.id}.js`
        const title = `[音源更新提醒] ${localMeta.name || item.key} 在 anhe-player 发现新版本 ${remoteVer}`
        const body = [
          `检测到 **${localMeta.name || item.key}** 在 \`anhe-player\` 上有新版本/变更版本：**${remoteVer}**（当前仓库版本：${localVer || '未知'}）`,
          '',
          `- **anhe-player ID**：\`${anheMatch.id}\``,
          `- **脚本地址**：${anheUrl}`,
          `- **说明**：${anheMatch.description || '无'}`,
          '',
          '因该源无固定自动更新直链（或需人工确认是否含魔改/降级），未自动覆盖；确认可用后覆盖 `sources/' + item.file + '` 即可同步到所有客户端。',
        ].join('\n')
        openReminderIssue(title, `${item.key} ${remoteVer}`, body)
      }
    }

    // Fetch and pick the highest-version valid candidate strictly newer than localVer
    let bestCandidate = null
    for (const cand of candidates) {
      console.log(`Fetching candidate (${cand.kind}) for ${item.key}: ${cand.url}`)
      const fetched = await fetchText(cand.url)
      if (!fetched || !isValidScript(fetched)) {
        console.log(`Failed or invalid script from ${cand.kind} for ${item.key}`)
        continue
      }
      const remoteMeta = parseMeta(fetched)
      const remoteVer = remoteMeta.version || cand.hintedVersion || ''

      if (localScript && localVer) {
        const cmp = compareVersions(remoteVer, localVer)
        if (cmp === -1) {
          console.log(`Rejecting older version from ${cand.kind} for ${item.key}: remote=${remoteVer} < local=${localVer}`)
          continue
        }
        if (cmp === 0) {
          console.log(`Candidate ${cand.kind} for ${item.key} matches current version (${remoteVer}), skipping`)
          continue
        }
        if (cmp === null && remoteVer !== localVer) {
          const title = `[音源更新提醒] ${localMeta.name || item.key} 发现不可自动比较的新版本 ${remoteVer}`
          const body = [
            `检测到 **${localMeta.name || item.key}** 来自 \`${cand.kind}\` 的版本标签变化：**${remoteVer}**（当前：${localVer}）`,
            `- **地址**：${cand.url}`,
            '- **原因**：版本号不含可比较数字，已暂停自动覆盖，请人工确认。',
          ].join('\n')
          openReminderIssue(title, `${item.key} ${remoteVer}`, body)
          continue
        }
      }

      if (!bestCandidate) {
        bestCandidate = { ...cand, script: fetched, meta: remoteMeta, version: remoteVer }
      } else {
        const cmpBest = compareVersions(remoteVer, bestCandidate.version)
        if (cmpBest === 1) {
          bestCandidate = { ...cand, script: fetched, meta: remoteMeta, version: remoteVer }
        }
      }
    }

    if (bestCandidate) {
      const downgradeFlag = hasQualityDowngradeHint(bestCandidate.meta.description) || hasQualityDowngradeHint(bestCandidate.meta.changelog)
      const localHadDowngrade = hasQualityDowngradeHint(localMeta.description) || hasQualityDowngradeHint(localMeta.changelog)
      if (bestCandidate.kind === 'anhe' && downgradeFlag && !localHadDowngrade && item.reviewOnDowngrade !== false) {
        const title = `[音源更新提醒] ${bestCandidate.meta.name || item.key} ${bestCandidate.version} 含音质锁定/魔改提示`
        const body = [
          `检测到 **${bestCandidate.meta.name || item.key}** 在 \`anhe-player\` 有新版 **${bestCandidate.version}**（当前：${localVer || '未知'}），但说明中包含音质锁定/魔改关键词：`,
          '',
          `- **脚本地址**：${bestCandidate.url}`,
          `- **说明**：${bestCandidate.meta.description || '无'}`,
          '',
          '为避免误伤无损音质体验，暂未自动覆盖，请人工确认后更新。',
        ].join('\n')
        openReminderIssue(title, `${item.key} ${bestCandidate.version} 音质锁定`, body)
      } else {
        fs.writeFileSync(filePath, bestCandidate.script, 'utf8')
        console.log(`Updated ${item.file} from ${bestCandidate.kind}: ${localVer || '(new)'} -> ${bestCandidate.version}`)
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
