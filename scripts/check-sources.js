const fs = require('fs')
const path = require('path')
const vm = require('vm')
const crypto = require('crypto')
const zlib = require('zlib')

const SOURCES_DIR = path.join(__dirname, '..', 'sources')
const MANIFEST_PATH = path.join(SOURCES_DIR, 'manifest.json')

const PLATFORMS = [
  { id: 'tx', label: 'QQ音乐' },
  { id: 'wy', label: '网易云' },
  { id: 'kg', label: '酷狗' },
  { id: 'kw', label: '酷我' },
  { id: 'mg', label: '咪咕' },
]

const OTHER_PLATFORM_PATTERNS = {
  tx: [/kuwo\.cn/i, /126\.net/i, /163\.com/i, /kugou\.com/i, /migu\.cn/i],
  wy: [/kuwo\.cn/i, /qq\.com/i, /y\.gtimg\.cn/i, /kugou\.com/i, /migu\.cn/i],
  kg: [/kuwo\.cn/i, /qq\.com/i, /126\.net/i, /163\.com/i, /migu\.cn/i],
  kw: [/qq\.com/i, /126\.net/i, /163\.com/i, /kugou\.com/i, /migu\.cn/i],
  mg: [/kuwo\.cn/i, /qq\.com/i, /126\.net/i, /163\.com/i, /kugou\.com/i],
}

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { ...options, signal: controller.signal })
    const text = await res.text()
    return JSON.parse(text)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function buildTestSongs() {
  const songs = {
    tx: {
      songmid: '0039MnYb0qxYhV',
      name: '晴天',
      singer: '周杰伦',
      albumName: '叶惠美',
      interval: '04:29',
    },
    wy: {
      songmid: 1901371647,
      name: '孤勇者',
      singer: '陈奕迅',
      albumName: '孤勇者',
      interval: '04:16',
    },
    kw: {
      songmid: '440613',
      name: '稻香',
      singer: '周杰伦',
      albumName: '魔杰座',
      interval: '03:43',
    },
    kg: {
      songmid: '10142515',
      hash: 'cb7ee97f4cc11c4ea7a1fa4b516a5d97',
      name: '晴天',
      singer: '周杰伦',
      albumName: '叶惠美',
      interval: '04:29',
    },
    mg: {
      songmid: '60054701934',
      copyrightId: '60054701934',
      name: '晴天',
      singer: '周杰伦',
      albumName: '叶惠美',
      interval: '04:29',
    },
  }

  // Try fetching fresh kg hash so it's always valid
  try {
    const kgRes = await fetchJson('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=%E5%AD%A4%E5%8B%87%E8%80%85&page=1&pagesize=1')
    const item = kgRes?.data?.info?.[0]
    if (item && (item.sqhash || item.hash)) {
      songs.kg = {
        songmid: String(item.audio_id || item.hash),
        hash: item.sqhash || item.hash,
        name: item.songname || '孤勇者',
        singer: item.singername || '陈奕迅',
        albumName: item.album_name || '',
        interval: '04:16',
      }
    }
  } catch {}

  return songs
}

function detectMagic(bytes) {
  if (!bytes || bytes.length < 4) return 'unknown'
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac'
  if ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'mp3'
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'm4a'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'wav'
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'ogg'
  return 'unknown'
}

async function probeAudioUrl(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Range: 'bytes=0-63',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: controller.signal,
    })
    if (!res.ok && res.status !== 206) {
      return { ok: false, reason: `HTTP ${res.status}` }
    }
    const cr = res.headers.get('content-range')
    const cl = res.headers.get('content-length')
    let totalBytes = 0
    if (cr) {
      const m = /\/(\d+)$/.exec(cr)
      if (m) totalBytes = parseInt(m[1], 10)
    } else if (cl && res.status === 200) {
      totalBytes = parseInt(cl, 10)
    }
    const buf = new Uint8Array(await res.arrayBuffer())
    const fmt = detectMagic(buf)
    const mb = totalBytes > 0 ? `${(totalBytes / 1048576).toFixed(1)}MB` : '?MB'
    return { ok: true, fmt, mb, totalBytes }
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? '连接超时' : '连接失败' }
  } finally {
    clearTimeout(timer)
  }
}

async function runSourceCheck(sourceItem, testSongs) {
  const scriptPath = path.join(SOURCES_DIR, sourceItem.file)
  const code = fs.readFileSync(scriptPath, 'utf8')

  let requestHandler = null
  let initedResolve = null
  const initedPromise = new Promise(resolve => { initedResolve = resolve })
  const requestLogs = []

  const lx = {
    EVENT_NAMES: {
      inited: 'inited',
      request: 'request',
      updateAlert: 'updateAlert',
    },
    env: 'mobile',
    version: '1.9.4',
    on(event, handler) {
      if (event === 'request') requestHandler = handler
    },
    send(event, data) {
      if (event === 'inited' && initedResolve) {
        initedResolve(data)
        initedResolve = null
      }
    },
    request(url, options, cb) {
      if (typeof options === 'function') {
        cb = options
        options = {}
      }
      options = options || {}
      requestLogs.push(String(url))
      const controller = new AbortController()
      const timeout = options.timeout || 10000
      const timer = setTimeout(() => controller.abort(), timeout)

      const fetchOpts = {
        method: (options.method || 'GET').toUpperCase(),
        headers: { 'User-Agent': 'Mozilla/5.0', ...(options.headers || {}) },
        signal: controller.signal,
      }
      if (fetchOpts.method !== 'GET' && fetchOpts.method !== 'HEAD') {
        if (options.form) {
          fetchOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded'
          fetchOpts.body = new URLSearchParams(options.form).toString()
        } else if (options.body) {
          if (typeof options.body === 'object') {
            fetchOpts.headers['Content-Type'] = fetchOpts.headers['Content-Type'] || 'application/json'
            fetchOpts.body = JSON.stringify(options.body)
          } else {
            fetchOpts.body = options.body
          }
        }
      }

      fetch(url, fetchOpts)
        .then(async res => {
          const rawBuf = Buffer.from(await res.arrayBuffer())
          const rawText = rawBuf.toString('utf8')
          let body = rawText
          try { body = JSON.parse(rawText) } catch {}
          const headersObj = {}
          res.headers.forEach((v, k) => { headersObj[k] = v })
          cb(null, { statusCode: res.status, headers: headersObj, body, raw: rawBuf })
        })
        .catch(err => cb(err))
        .finally(() => clearTimeout(timer))

      return () => controller.abort()
    },
    utils: {
      crypto: {
        md5: str => crypto.createHash('md5').update(str).digest('hex'),
        randomBytes: len => crypto.randomBytes(len),
        aesEncrypt: (b64, mode, keyB64, ivB64) => {
          const cipher = crypto.createCipheriv(mode, Buffer.from(keyB64, 'base64'), Buffer.from(ivB64 || '', 'base64'))
          return Buffer.concat([cipher.update(Buffer.from(b64, 'base64')), cipher.final()]).toString('base64')
        },
        rsaEncrypt: (b64, key) => {
          return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_NO_PADDING }, Buffer.from(b64, 'base64')).toString('base64')
        },
      },
      buffer: {
        from: (data, enc) => Buffer.from(data, enc),
        bufToString: (buf, enc) => Buffer.from(buf).toString(enc),
      },
      zlib: {
        inflate: buf => Promise.resolve(zlib.inflateSync(buf)),
        deflate: buf => Promise.resolve(zlib.deflateSync(buf)),
      },
    },
  }

  const sandbox = {
    globalThis: null,
    console: { log() {}, warn() {}, error() {}, info() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    fetch,
    lx,
  }
  sandbox.globalThis = sandbox

  try {
    vm.runInNewContext(code, sandbox, { timeout: 5000 })
  } catch (err) {
    return Object.fromEntries(PLATFORMS.map(p => [p.id, `❌ 加载失败`]))
  }

  const initData = await Promise.race([
    initedPromise,
    new Promise(resolve => setTimeout(() => resolve({ status: false, errorMessage: '初始化超时' }), 10000)),
  ])

  if (!initData || !initData.status || !requestHandler) {
    return Object.fromEntries(PLATFORMS.map(p => [p.id, `❌ 初始化失败`]))
  }

  const sourcesMeta = initData.sources || initData.info?.sources || {}
  const results = {}

  for (const p of PLATFORMS) {
    const meta = sourcesMeta[p.id]
    if (!meta || !meta.actions?.includes('musicUrl') || !meta.qualitys?.includes('flac')) {
      results[p.id] = '➖ 不支持flac'
      continue
    }

    requestLogs.length = 0
    try {
      const musicUrl = await Promise.race([
        requestHandler({
          source: p.id,
          action: 'musicUrl',
          info: { type: 'flac', musicInfo: testSongs[p.id] },
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('请求超时')), 12000)),
      ])

      if (!musicUrl || typeof musicUrl !== 'string' || !/^https?:\/\//i.test(musicUrl)) {
        results[p.id] = '❌ 无有效链接'
        continue
      }

      const patterns = OTHER_PLATFORM_PATTERNS[p.id]
      const crossUrl = patterns.some(re => re.test(musicUrl))
      const crossSearch = requestLogs.some(u => patterns.some(re => re.test(u)))
      if (crossUrl || crossSearch) {
        results[p.id] = '❌ 跨平台兜底'
        continue
      }

      const probe = await probeAudioUrl(musicUrl)
      if (!probe.ok) {
        results[p.id] = `❌ 链接失效(${probe.reason})`
      } else if (probe.fmt === 'flac') {
        results[p.id] = `✅ 真FLAC(${probe.mb})`
      } else if (probe.fmt === 'mp3' || probe.fmt === 'm4a' || probe.fmt === 'ogg') {
        results[p.id] = `⚠️ 假无损(${probe.fmt.toUpperCase()} ${probe.mb})`
      } else {
        results[p.id] = `⚠️ 未知格式(${probe.mb})`
      }
    } catch (err) {
      const msg = String(err?.message || err || '失败').slice(0, 18)
      results[p.id] = `❌ ${msg}`
    }
  }

  return results
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'))
  const testSongs = await buildTestSongs()

  const lines = [
    `## 音源 FLAC 实时测活报告 (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
    '',
    '> 判定规则：仅检测原平台直出 `flac`；若跨平台搜索/返回其他平台 CDN 链接（跨平台兜底）一律判为 `❌ 跨平台兜底`；若返回有损 MP3/M4A 判为 `⚠️ 假无损`。',
    '',
    '| 音源名称 | 版本 | QQ音乐 | 网易云 | 酷狗 | 酷我 | 咪咕 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ]

  for (const item of manifest.sources) {
    console.log(`Checking ${item.name} (${item.file})...`)
    const res = await runSourceCheck(item, testSongs)
    lines.push(`| ${item.name} | ${item.version || '-'} | ${res.tx} | ${res.wy} | ${res.kg} | ${res.kw} | ${res.mg} |`)
  }

  const report = lines.join('\n')
  console.log('\n' + report)
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n', 'utf8')
  }
  process.exit(0)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
