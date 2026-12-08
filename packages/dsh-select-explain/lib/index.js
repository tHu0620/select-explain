/**
 * dsh-select-explain 的宿主半侧（Host plugin）。
 *
 * 职责只有一件事：把随包分发的 select-explain 应用同步到 DSH profile 目录，
 * 再用本机 Electron 运行时拉起来。应用的数据（config/terms/history）留在
 * profile 目录，升级包时不会被覆盖。
 *
 * 约束：
 * - 只依赖 Node 内置模块，不引入任何第三方包；
 * - 不内置 Electron：复用 ~/.dsh/electron/electron.exe；
 * - 不读写 API key：密钥仍由应用自己从 profile 配置里取；
 * - 所有资源挂在 ctx.effect 上，dispose 时杀干净子进程。
 *
 * @module dsh-select-explain
 */

import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerConfigApi } from './config-api.js'

/** 本包根目录（lib/ 的上一级）。 */
const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** 设置页接口需要宿主 webServer；不声明 inject 时 ctx.webServer 是 undefined。 */
export const inject = ['webServer']

/** 同步应用代码时跳过的条目：这些是用户数据或构建产物。 */
const APP_COPY_SKIP = new Set([
  'config.json',
  'terms.jsonl',
  'history.jsonl',
  '术语本.md',
  'dist',
  'release',
  'node_modules',
  '.git',
  '.gitignore',
])

/** 当前由本插件拉起的子进程；同进程内只保留一个。 */
let child = null

/**
 * 解析 DSH profile 目录。
 *
 * 文档口径：DSH_PROFILE_DIR 是 profile 目录，DSH_PROFILE 是 profile 名
 * （references/plugin-development.md:26）。环境变量缺失时退回到
 * DSH_HOME（默认 ~/.dsh）/profiles/<profile>。
 *
 * @returns {string} profile 目录绝对路径
 */
function resolveProfileDir() {
  const explicit = process.env.DSH_PROFILE_DIR?.trim()
  if (explicit) return explicit
  const home = process.env.DSH_HOME?.trim() || path.join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE?.trim() || 'desktop'
  return path.join(home, 'profiles', profile)
}

/**
 * 应用运行目录：<profile>/select-explain/，代码与用户数据同目录。
 *
 * @returns {string} 运行目录绝对路径
 */
function resolveRunDir() {
  return path.join(resolveProfileDir(), 'select-explain')
}

/**
 * 包内应用源目录：配置优先，默认本包下的 app/。
 *
 * @param {Record<string, unknown>} config 插件行配置
 * @returns {string} 应用源目录绝对路径
 */
function resolveAppDir(config) {
  const configured = typeof config?.appDir === 'string' ? config.appDir.trim() : ''
  return configured || path.join(PKG_DIR, 'app')
}

/**
 * Electron 可执行文件：配置优先，默认 ~/.dsh/electron/electron.exe。
 *
 * @param {Record<string, unknown>} config 插件行配置
 * @returns {string} electron.exe 绝对路径
 */
function resolveElectron(config) {
  const configured = typeof config?.electronPath === 'string' ? config.electronPath.trim() : ''
  return configured || path.join(homedir(), '.dsh', 'electron', 'electron.exe')
}

/**
 * 把包内应用同步到 <profile>/select-explain/ 并返回该目录。
 *
 * 应用把 config.json / terms.jsonl / history.jsonl 写在 __dirname，
 * 因此运行目录必须独立于包目录；同步时跳过这些数据文件，升级只覆盖代码。
 *
 * @param {string} sourceDir 包内应用源目录
 * @returns {string} profile 内运行目录
 */
function prepareRunDir(sourceDir) {
  const runDir = resolveRunDir()
  mkdirSync(runDir, { recursive: true })
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (APP_COPY_SKIP.has(entry.name) || entry.name.endsWith('.log')) continue
    cpSync(path.join(sourceDir, entry.name), path.join(runDir, entry.name), {
      recursive: true,
      force: true,
    })
  }
  return runDir
}

/**
 * 构造子进程环境：必须删掉 ELECTRON_RUN_AS_NODE，否则 Electron 会以纯
 * Node 模式启动、不开窗口。
 *
 * @param {string} appDir 运行目录
 * @returns {NodeJS.ProcessEnv} 干净的子进程环境
 */
function childEnv(appDir, petBase) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.SELECT_EXPLAIN_HOME = appDir
  if (petBase) env.SELECT_EXPLAIN_PET_BASE = petBase
  return env
}

/**
 * 拉起应用。
 *
 * @param {Record<string, unknown>} config 插件行配置
 * @param {{ info: Function, warn: Function, error: Function }} log 日志器
 * @returns {import('node:child_process').ChildProcess | null} 子进程句柄
 */
function start(config, log, petBase) {
  if (child && child.exitCode === null && !child.killed) return child

  const electron = resolveElectron(config)
  if (!existsSync(electron)) {
    log.warn(`[select-explain] 找不到 Electron：${electron}`)
    return null
  }

  const sourceDir = resolveAppDir(config)
  if (!existsSync(path.join(sourceDir, 'main.js'))) {
    log.warn(`[select-explain] appDir 下没有 main.js：${sourceDir}`)
    return null
  }

  const appDir = prepareRunDir(sourceDir)
  const spawned = spawn(electron, [appDir], {
    cwd: appDir,
    env: childEnv(appDir, petBase),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  spawned.stdout?.on('data', (chunk) => log.info(String(chunk).trimEnd()))
  spawned.stderr?.on('data', (chunk) => log.warn(String(chunk).trimEnd()))
  spawned.on('error', (error) => log.error(`[select-explain] 启动失败：${error.message}`))
  spawned.on('exit', (code, signal) => {
    log.info(`[select-explain] 已退出 code=${code} signal=${signal}`)
    if (child === spawned) child = null
  })

  child = spawned
  log.info(`[select-explain] 已启动：${electron} ${appDir}（源 ${sourceDir}）`)
  return spawned
}

/**
 * 停止子进程；Windows 上额外用 taskkill 清进程树，避免留下孤儿渲染进程。
 *
 * @param {{ info: Function, warn: Function, error: Function }} log 日志器
 * @returns {void}
 */
function stop(log) {
  const spawned = child
  child = null
  if (!spawned || spawned.exitCode !== null) return

  try {
    spawned.kill()
  } catch (error) {
    log.warn(`[select-explain] kill 失败：${error.message}`)
  }

  if (process.platform === 'win32' && spawned.pid) {
    try {
      // 同步清进程树：停用后立刻重新启用时，不能让旧实例继续占着单实例锁。
      spawnSync('taskkill', ['/pid', String(spawned.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      })
    } catch (error) {
      log.warn(`[select-explain] taskkill 失败：${error.message}`)
    }
  }
}

/**
 * 插件入口。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @param {Record<string, unknown>} config 插件行配置
 * @returns {void}
 */
export function apply(ctx, config) {
  const logger = ctx.logger?.('select-explain')
  const log = {
    info: (message) => (logger ? logger.info(message) : console.log(message)),
    warn: (message) => (logger ? logger.warn(message) : console.warn(message)),
    error: (message) => (logger ? logger.error(message) : console.error(message)),
  }

  // 设置保存后是延迟重启；插件若在这 1.2 秒内被停用，定时器必须取消，
  // 否则会在插件卸载后把应用重新拉起来，留下一个没人管的孤儿进程。
  let disposed = false
  let restartTimer = null

  const webPort = typeof ctx.webServer?.port === 'number' ? ctx.webServer.port : 0
  const petBase = webPort > 0 ? `http://127.0.0.1:${webPort}` : ''

  ctx.effect(() => {
    disposed = false
    if (config?.autoStart !== false) {
      try {
        start(config, log, petBase)
      } catch (error) {
        log.error(`[select-explain] 启动流程失败：${error.message}`)
      }
    }
    return () => {
      disposed = true
      if (restartTimer) {
        clearTimeout(restartTimer)
        restartTimer = null
      }
      stop(log)
    }
  })

  const runDir = resolveRunDir()
  const restart = () => {
    if (disposed) return
    stop(log)
    if (restartTimer) clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (disposed) return
      try {
        start(config, log, petBase)
      } catch (error) {
        log.error(`[select-explain] 设置保存后重启失败：${error.message}`)
      }
    }, 1200)
  }

  try {
    registerConfigApi(ctx, {
      dataDir: runDir,
      defaultsPath: path.join(PKG_DIR, 'app', 'config.json'),
      restart,
      log,
    })
  } catch (error) {
    // 设置页接口不可用不应影响应用本身启动。
    log.warn(`[select-explain] 注册设置页接口失败：${error.message}`)
  }
}
