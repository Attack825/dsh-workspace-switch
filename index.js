/**
 * dsh-workspace-switch — Host 半边。
 *
 * 目标：把「当前会话」切到另一个工作区，而会话本身继续用。
 *
 * 做法分三步，都不需要新建会话、不需要重启 DSH：
 *   1. 目标目录：本地目录直接校验；远程目录用 Remote-SSH 那边的连接配置 + 镜像目录。
 *   2. 工作区归属：workspaceRegistry.create(目录) 拿到（或复用）工作区实体。
 *   3. 会话目录：workingDirectory.set(agent, 目录) 把这条会话的 cwd 换过去。
 *
 * Remote-SSH 的连接与远程工作区仍然是它自己的 settings 条目（`remote-ssh`）里的数据，
 * 这里只按它的数据形状读写，不修改它的代码。
 */

import { mkdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const API_BASE = '/workspace-switch/api/'
const REMOTE_ENTRY = 'remote-ssh'
const SNAPSHOT = '.remote-ssh.json'

// ---------------------------------------------------------------- 小工具

function writeJson(res, status, body) {
  const text = JSON.stringify(body)
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    })
    res.end(text)
  } catch {
    // 连接已断开：忽略
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1024 * 1024) {
        resolve({})
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text ? JSON.parse(text) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

function expandHome(input) {
  const text = String(input || '').trim()
  if (!text) return ''
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2))
  return text
}

function isLoopback(hostHeader) {
  const host = String(hostHeader || '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function trustedHostsOf(ctx) {
  const pick = (value) => Array.isArray(value) ? value : (value && Array.isArray(value.hosts) ? value.hosts : [])
  try {
    const webStartup = ctx.get('webStartup')
    const fromStartup = pick(webStartup && webStartup.trustedHosts)
    if (fromStartup.length > 0) return fromStartup
  } catch {}
  try {
    const webRuntime = ctx.get('webRuntime')
    const fromRuntime = pick(webRuntime && webRuntime.trustedHosts)
    if (fromRuntime.length > 0) return fromRuntime
  } catch {}
  return []
}

/** `/workspace-switch/api` 只接受本插件页面发来的请求：带 x-requested-with，且 Host 可信。 */
function requestTrusted(ctx, req) {
  if (String(req.headers['x-requested-with'] || '').trim() !== 'XMLHttpRequest') return false
  if (isLoopback(req.headers.host)) return true
  const host = String(req.headers.host || '').toLowerCase()
  return trustedHostsOf(ctx).some((item) => String(item).toLowerCase() === host)
}

// ---------------------------------------------------------------- 工作区

function agentOf(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return undefined
  return agents.get(sessionId)
}

/** 把会话从旧工作区摘下来、挂到新工作区，再把 cwd 换过去。 */
async function moveSession(ctx, sessionId, targetDirectory, title) {
  const registry = ctx.get('workspaceRegistry')
  const workingDirectory = ctx.get('workingDirectory')
  const agent = agentOf(ctx, sessionId)
  if (!agent) throw new Error('这条会话不在运行中（可能已结束），找不到对应 Agent。')
  if (!workingDirectory || typeof workingDirectory.set !== 'function') {
    throw new Error('workingDirectory 服务不可用，无法切换会话目录。')
  }
  if (!registry || typeof registry.create !== 'function') {
    throw new Error('workspaceRegistry 服务不可用，无法切换工作区。')
  }

  const workspace = await registry.create(targetDirectory, title)
  const previous = (registry.list() || []).find((item) => item.id !== workspace.id && (item.sessionIds || []).includes(sessionId))
  if (previous && typeof previous.detachSession === 'function') {
    try { await previous.detachSession(sessionId) } catch {}
  }

  const committed = await workingDirectory.set(agent, workspace.path)
  if (typeof workspace.attachSession === 'function') {
    try { await workspace.attachSession(sessionId) } catch {}
  }
  return { workspace, committed: committed || workspace.path }
}

// ---------------------------------------------------------------- 远程

function remoteSettings(settings) {
  if (!settings || typeof settings.describe !== 'function' || typeof settings.update !== 'function') {
    throw new Error('settings 服务不可用：无法读写 Remote-SSH 的连接配置。')
  }
  const rows = settings.describe()
  const row = Array.isArray(rows) ? rows.find((item) => item && item.ns === REMOTE_ENTRY) : undefined
  if (!row) {
    throw new Error('没有找到 Remote-SSH 的配置条目：要切到远程工作区，请先安装并启用 Remote-SSH 插件。')
  }
  const value = row && typeof row.value === 'object' && row.value ? row.value : {}
  return {
    profiles: Array.isArray(value.profiles) ? value.profiles : [],
    workspaces: Array.isArray(value.workspaces) ? value.workspaces : []
  }
}

function newId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * 写入（或更新）Remote-SSH 的一条连接，返回最终记录。
 * host 为空表示沿用 profileId 指向的那条。
 */
function resolveProfile(current, args) {
  const host = String(args.host || '').trim()
  if (!host) {
    if (!args.profileId) throw new Error('请选择一条连接，或者填写主机地址。')
    const hit = current.find((item) => item && item.id === args.profileId)
    if (!hit) throw new Error('找不到这条连接：' + String(args.profileId))
    return { profile: hit, created: false }
  }
  const port = Number(args.port) || 22
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口不合法：' + String(args.port))
  const user = String(args.user || '').trim() || 'root'
  const target = current.find((item) => item && item.id === args.profileId)
    || current.find((item) => item && String(item.host) === host && Number(item.port || 22) === port)
  if (target) {
    return {
      profile: Object.assign({}, target, {
        host,
        port,
        user,
        password: typeof args.password === 'string' && args.password !== '' ? args.password : target.password
      }),
      created: false
    }
  }
  return {
    profile: {
      id: newId('p'),
      name: String(args.name || '').trim() || (host + ':' + port),
      host,
      port,
      user,
      authMethod: 'password',
      keyPath: '',
      password: typeof args.password === 'string' ? args.password : '',
      remoteRoot: '~',
      proxyJump: ''
    },
    created: true
  }
}

function titleOf(remotePath, fallback) {
  const last = String(remotePath || '').replace(/\/+$/, '').split('/').pop()
  return last && last !== '~' ? last : fallback
}

/** 在 Remote-SSH 的数据里补齐「连接 + 远程工作区」，返回镜像目录。 */
async function ensureRemoteWorkspace(ctx, settings, args) {
  const { profiles, workspaces } = remoteSettings(settings)
  const { profile, created } = resolveProfile(profiles, args)

  const remotePath = String(args.remotePath || '').trim()
  if (!remotePath) throw new Error('请填写远程目录。')

  const nextProfiles = created
    ? profiles.concat([profile])
    : profiles.map((item) => (item && item.id === profile.id ? profile : item))

  const existing = workspaces.find((item) => item && item.profileId === profile.id && String(item.remotePath) === remotePath)
  const workspaceId = existing ? existing.id : newId('w')
  const mirrorPath = (existing && existing.mirrorPath) || join(homedir(), '.dsh', 'remote-workspaces', workspaceId)

  await mkdir(mirrorPath, { recursive: true })
  const title = titleOf(remotePath, String(profile.name || profile.host))
  const snapshot = {
    profileId: profile.id,
    host: profile.host,
    port: Number(profile.port) || 22,
    user: profile.user,
    keyPath: profile.keyPath || '',
    proxyJump: profile.proxyJump || '',
    remotePath
  }
  await writeFile(join(mirrorPath, SNAPSHOT), JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
  await writeFile(
    join(mirrorPath, 'README.md'),
    '# 远程工作区\n\n这个目录是 `' + String(remotePath) + '` 在 ' + String(profile.user) + '@' + String(profile.host) +
      ':' + String(profile.port || 22) + ' 上的本地镜像。\n\n读写远端请用 `remote_ssh_*` 工具。\n',
    'utf8'
  )

  const registry = ctx.get('workspaceRegistry')
  let native = null
  if (registry && typeof registry.create === 'function') {
    native = await registry.create(mirrorPath, title)
  }

  const record = {
    id: workspaceId,
    profileId: profile.id,
    title,
    remotePath,
    mirrorPath,
    shellWorkspaceId: native ? String(native.id) : (existing && existing.shellWorkspaceId) || '',
    syncPaths: (existing && existing.syncPaths) || [],
    syncExclude: (existing && existing.syncExclude) || [],
    syncMaxBytes: (existing && existing.syncMaxBytes) || 0
  }
  if (existing && existing.writeBack !== undefined) record.writeBack = existing.writeBack
  if (existing && existing.writeBackExclude !== undefined) record.writeBackExclude = existing.writeBackExclude

  const nextWorkspaces = existing
    ? workspaces.map((item) => (item && item.id === existing.id ? record : item))
    : workspaces.concat([record])

  await settings.update(REMOTE_ENTRY, { profiles: nextProfiles, workspaces: nextWorkspaces })
  return { profile, mirrorPath, title, workspaceId }
}

// ---------------------------------------------------------------- 动作

async function switchLocal(ctx, args) {
  const raw = String(args.path || '').trim()
  if (!raw) throw new Error('请填写本地目录。')
  const target = expandHome(raw)
  let info
  try {
    info = await stat(target)
  } catch {
    throw new Error('目录不存在：' + target)
  }
  if (!info.isDirectory()) throw new Error('不是目录：' + target)
  const { workspace, committed } = await moveSession(ctx, args.sessionId, target)
  return {
    ok: true,
    kind: 'local',
    title: workspace.title,
    path: committed,
    workspaceId: String(workspace.id),
    hint: '会话已切到该目录；侧栏工作区列表如果没刷新，重开这个会话即可看到。'
  }
}

async function switchRemote(ctx, args) {
  const settings = ctx.get('settings')
  const ensured = await ensureRemoteWorkspace(ctx, settings, args)
  const { workspace, committed } = await moveSession(ctx, args.sessionId, ensured.mirrorPath, ensured.title)
  return {
    ok: true,
    kind: 'remote',
    title: workspace.title,
    path: committed,
    mirrorPath: ensured.mirrorPath,
    workspaceId: String(workspace.id),
    connection: {
      id: ensured.profile.id,
      name: ensured.profile.name,
      address: String(ensured.profile.user) + '@' + String(ensured.profile.host) + ':' + String(ensured.profile.port || 22)
    },
    remotePath: String(args.remotePath || ''),
    hint: '会话已切到该远程工作区；这条连接之后可以直接复用，下次换机器只改连接即可。'
  }
}

async function stateOf(ctx, args) {
  const registry = ctx.get('workspaceRegistry')
  const local = (registry && typeof registry.list === 'function' ? registry.list() : []).map((item) => ({
    id: String(item.id),
    title: item.title,
    path: item.path
  }))
  let profiles = []
  let remoteWorkspaces = []
  try {
    const settings = ctx.get('settings')
    const data = remoteSettings(settings)
    profiles = data.profiles.map((item) => ({
      id: item.id,
      name: item.name,
      host: item.host,
      port: Number(item.port) || 22,
      user: item.user
    }))
    remoteWorkspaces = data.workspaces.map((item) => ({
      id: item.id,
      title: item.title,
      remotePath: item.remotePath,
      profileId: item.profileId,
      mirrorPath: item.mirrorPath
    }))
  } catch (error) {
    remoteWorkspaces = []
  }
  const agent = args.sessionId ? agentOf(ctx, args.sessionId) : undefined
  let cwd = ''
  try {
    const workingDirectory = ctx.get('workingDirectory')
    if (agent && workingDirectory && typeof workingDirectory.get === 'function') {
      cwd = workingDirectory.get(agent.session)
    }
  } catch {}
  return { ok: true, cwd, local, profiles, remoteWorkspaces }
}

function apply(ctx) {
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/workspace-switch/api',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        if (!requestTrusted(ctx, req)) {
          writeJson(res, 403, { ok: false, error: 'forbidden' })
          return
        }
        const pathname = new URL(req.url || '/', 'http://dsh.internal').pathname
        if (!pathname.startsWith(API_BASE)) {
          writeJson(res, 404, { ok: false, error: 'not-found' })
          return
        }
        const method = pathname.slice(API_BASE.length)
        if (!method || method.includes('/')) {
          writeJson(res, 404, { ok: false, error: 'not-found' })
          return
        }
        const args = await readBody(req)
        try {
          if (method === 'state') {
            writeJson(res, 200, await stateOf(ctx, args))
            return
          }
          if (method === 'switch') {
            if (!args.sessionId) throw new Error('缺少 sessionId：无法确定要切换哪条会话。')
            const result = args.kind === 'remote' ? await switchRemote(ctx, args) : await switchLocal(ctx, args)
            try {
              ctx.logger?.info?.('[workspace-switch] 已切换会话 ' + String(args.sessionId) + ' → ' + result.path)
            } catch {}
            writeJson(res, 200, result)
            return
          }
          writeJson(res, 404, { ok: false, error: 'unknown api method: ' + method })
        } catch (error) {
          writeJson(res, 200, { ok: false, error: String((error && error.message) || error) })
        }
      }
    })
  , 'dsh-workspace-switch: api')
}

export const inject = ['webServer']

export { apply }
