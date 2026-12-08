/**
 * dsh-select-explain 的配置 HTTP 接口。
 *
 * 浏览器半侧（client.js）在 DSH 设置页读取/保存应用配置；这里只暴露
 * 白名单字段，避免把任意 JSON 写进 config.json。配置写完后由宿主重启
 * 应用，使热键、模型等启动期配置生效。
 *
 * 所有路由挂在 DSH 的 webServer 上，随插件卸载自动摘除。
 *
 * @module dsh-select-explain/config-api
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 路由前缀；client.js 里的 API 常量必须与它一致。 */
export const API_SEGMENT = '/dsh-select-explain-api'

/** 允许从设置页修改的字段；systemPrompt 等长文本不在其中。 */
const CONFIG_KEYS = new Set([
  'hotkey',
  'quickHotkey',
  'shotHotkey',
  'model',
  'models',
  'maxTokens',
  'temperature',
  'bubbleMaxChars',
  'bubbleSpeak',
  'speakAnswer',
  'speakStreaming',
  'speakMaxChars',
  'speakRate',
  'voiceName',
  'autoPushPet',
  'documentContext',
  'documentContextMaxChars',
  'apiBase',
  'petBaseUrl',
  'petSegment',
  'petId',
  'petSurface',
  'hearProvider',
])

/** 单次请求体上限，防止误传大对象。 */
const MAX_BODY_BYTES = 64 * 1024

/**
 * 读取应用配置；文件缺失或损坏时退回包内默认配置，再不行返回空对象。
 *
 * @param {string} dataDir 运行数据目录
 * @param {string} defaultsPath 包内默认 config.json 路径
 * @returns {Record<string, unknown>}
 */
function readAppConfig(dataDir, defaultsPath) {
  for (const file of [path.join(dataDir, 'config.json'), defaultsPath]) {
    try {
      if (!existsSync(file)) continue
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // 损坏的配置不应让设置页整体不可用，继续尝试下一份。
    }
  }
  return {}
}

/**
 * 把白名单字段合并进现有配置并原子写回。
 *
 * @param {string} dataDir 运行数据目录
 * @param {string} defaultsPath 包内默认配置路径
 * @param {Record<string, unknown>} patch 设置页提交的字段
 * @returns {Record<string, unknown>} 写入后的完整配置
 */
function writeAppConfig(dataDir, defaultsPath, patch) {
  const current = readAppConfig(dataDir, defaultsPath)
  const next = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (!CONFIG_KEYS.has(key)) continue
    if (value === undefined) continue
    next[key] = value
  }
  mkdirSync(dataDir, { recursive: true })
  const target = path.join(dataDir, 'config.json')
  const temp = target + '.tmp'
  writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(temp, target)
  return next
}

/**
 * 读取请求体并解析 JSON；超限或格式错误时抛出带 status 的错误。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体太大'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/**
 * 发送 JSON 响应。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @returns {void}
 */
function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * 注册配置接口。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @param {{
 *   dataDir: string,
 *   defaultsPath: string,
 *   restart: () => void,
 *   log: { info: Function, warn: Function, error: Function },
 * }} options
 * @returns {void}
 */
export function registerConfigApi(ctx, options) {
  if (!ctx.webServer || typeof ctx.webServer.register !== 'function') {
    options.log.warn('[select-explain] 当前宿主没有 webServer，设置页接口不可用')
    return
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_SEGMENT,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url || '/', 'http://localhost')
            const rest = url.pathname.slice(API_SEGMENT.length).replace(/^\/+/, '')

            if (rest === 'ping') {
              sendJson(res, 200, { ok: true })
              return
            }

            if (rest === 'config' && (req.method === 'GET' || req.method === 'HEAD')) {
              sendJson(res, 200, {
                ok: true,
                config: readAppConfig(options.dataDir, options.defaultsPath),
              })
              return
            }

            if (rest === 'config' && (req.method === 'POST' || req.method === 'PUT')) {
              const raw = await readJsonBody(req)
              const patch = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.config : null
              if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
                sendJson(res, 400, { ok: false, error: 'config 必须是一个对象' })
                return
              }
              const saved = writeAppConfig(options.dataDir, options.defaultsPath, patch)
              options.log.info('[select-explain] 设置页已保存配置，准备重启应用')
              sendJson(res, 200, { ok: true, config: saved, restarted: true })
              options.restart()
              return
            }

            sendJson(res, 404, { ok: false, error: 'not found' })
          } catch (error) {
            const status = Number(error && error.status) || 500
            options.log.warn('[select-explain] 设置页接口失败：' + (error && error.message ? error.message : String(error)))
            sendJson(res, status, { ok: false, error: status === 500 ? '内部错误' : error.message })
          }
        },
      }),
    'select-explain: config api',
  )
}
