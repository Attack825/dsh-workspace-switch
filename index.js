/**
 * dsh-workspace-switch — Host 半边。
 *
 * 目标：把「当前会话」切到另一个工作区，而会话本身继续用。
 *
 * 两种切换方式，取决于会话现在在哪个工作区：
 *
 *   1) 会话已经在远程工作区里 → **原地改绑**：保留镜像目录（会话的 cwd 不变），
 *      只改 settings 里这条远程工作区的 profileId / remotePath，并重写镜像里的
 *      `.remote-ssh.json`。Remote-SSH 的所有工具都按会话头的 cwd（不可变）去匹配
 *      `workspaces[].mirrorPath`，所以只有这条路能让远程工具一起跟到新机器。
 *
 *   2) 会话不在远程工作区里（本地目录/还没绑定）→ 建好远程工作区镜像，再用
 *      workingDirectory.set 把会话的目录换过去。DSH 自己的文件工具会跟过去；
 *      Remote-SSH 的工具仍按会话头 cwd 路由，需要在结果里的提示中说明。
 */

import { mkdir, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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

/** Windows 路径比较：忽略大小写、斜杠方向与末尾分隔符。 */
function samePath(a, b) {
  const norm = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) !== '' && norm(a) === norm(b)
}

/** 目录还在不在（登录界面里要标出已经失效的工作区）。 */
async function dirExists(path) {
  if (!path) return false
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

/**
 * 在会话原来的工作区路径上放一个指向新目录的联接。
 * 文件夹被剪切走之后，这条工作区就失效了（文件页报「这个目录不在了」）；
 * 旧路径重新「存在」后，会话不需要换工作区就能继续用。
 */
async function linkOldPath(boundPath, target) {
  if (!boundPath) return { ok: false, error: '这条会话没有记录原始目录。' }
  if (samePath(boundPath, target)) return { ok: false, error: '目标就是原目录，不需要联接。' }
  if (await dirExists(boundPath)) return { ok: false, error: '原路径仍然存在，没有覆盖它。' }
  const parent = dirname(boundPath)
  if (!(await dirExists(parent))) return { ok: false, error: '原路径的上级目录不存在：' + parent }
  try {
    await symlink(target, boundPath, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
  return { ok: true, path: boundPath, target }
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

// ---------------------------------------------------------------- 会话与环境

function agentOf(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return undefined
  return agents.get(sessionId)
}

function requireAgent(ctx, sessionId) {
  const agent = agentOf(ctx, sessionId)
  if (!agent) throw new Error('这条会话不在运行中（可能已结束），找不到对应 Agent。')
  return agent
}

/** 会话当前的目录：优先读 workingDirectory；读不到就退回会话头。 */
function sessionDirectory(ctx, agent) {
  try {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory && typeof workingDirectory.get === 'function') {
      const value = workingDirectory.get(agent.session)
      if (value) return String(value)
    }
  } catch {}
  const header = agent && agent.session && agent.session.header
  return header && header.cwd ? String(header.cwd) : ''
}

/** 把会话的当前目录换过去（不动工作区归属：DSH 里会话的工作区由会话头 cwd 固定）。 */
async function moveSession(ctx, sessionId, targetDirectory, title) {
  const registry = ctx.get('workspaceRegistry')
  const workingDirectory = ctx.get('workingDirectory')
  const agent = requireAgent(ctx, sessionId)
  if (!workingDirectory || typeof workingDirectory.set !== 'function') {
    throw new Error('workingDirectory 服务不可用，无法切换会话目录。')
  }
  if (!registry || typeof registry.create !== 'function') {
    throw new Error('workspaceRegistry 服务不可用，无法切换工作区。')
  }

  const workspace = await registry.create(targetDirectory, title)
  const committed = await workingDirectory.set(agent, workspace.path)
  return { workspace, committed: committed || workspace.path }
}

/**
 * 自愈：会话没归属任何工作区时，按会话头 cwd 找回来。
 * 曾经切换过又被删掉工作区的会话会落到这个状态，文件页会因为找不到工作区而打不开。
 */
async function healSessionWorkspace(ctx, agent) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') return null
  const sessionId = String(agent.id)
  const owned = (registry.list() || []).find((item) => (item.sessionIds || []).includes(sessionId))
  if (owned) return owned
  const header = agent.session && agent.session.header
  const cwd = header && header.cwd ? String(header.cwd) : ''
  if (!cwd) return null
  const target = (registry.list() || []).find((item) => samePath(item.path, cwd))
  if (!target || typeof target.attachSession !== 'function') return null
  try {
    await target.attachSession(sessionId)
    return target
  } catch {
    return null
  }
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

function profileLabel(profile) {
  return String(profile.user || '') + '@' + String(profile.host || '') + ':' + String(profile.port || 22)
}

/** 写镜像目录里的连接快照（Remote-SSH 的文件面板与终端都读它）。 */
async function writeSnapshot(mirrorPath, profile, remotePath, keepProxyJump) {
  const snapshot = {
    profileId: profile.id,
    host: profile.host,
    port: Number(profile.port) || 22,
    user: profile.user,
    keyPath: profile.keyPath || '',
    proxyJump: profile.proxyJump || keepProxyJump || '',
    remotePath
  }
  await mkdir(mirrorPath, { recursive: true })
  await writeFile(join(mirrorPath, SNAPSHOT), JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
  return snapshot
}

function profilesWith(profiles, profile, created) {
  return created ? profiles.concat([profile]) : profiles.map((item) => (item && item.id === profile.id ? profile : item))
}

/**
 * 原地改绑：会话已经在这个远程工作区的镜像目录里，只换连接与远端目录。
 * 这是唯一能让 Remote-SSH 的工具也一起切过去的方式（它按会话头 cwd 匹配镜像）。
 */
async function rebindRemote(ctx, settings, data, current, args) {
  const { profile, created } = resolveProfile(data.profiles, args)
  const remotePath = String(args.remotePath || '').trim() || current.remotePath
  if (!remotePath) throw new Error('请填写远程目录。')

  const title = titleOf(remotePath, String(profile.name || profile.host))
  const record = Object.assign({}, current, {
    profileId: profile.id,
    remotePath,
    title
  })
  if (record.shellWorkspaceId === undefined) record.shellWorkspaceId = ''

  await writeSnapshot(current.mirrorPath, profile, remotePath)
  await settings.update(REMOTE_ENTRY, {
    profiles: profilesWith(data.profiles, profile, created),
    workspaces: data.workspaces.map((item) => (item && item.id === current.id ? record : item))
  })

  const registry = ctx.get('workspaceRegistry')
  if (registry && typeof registry.create === 'function') {
    try {
      const native = await registry.create(current.mirrorPath, title)
      if (native && native.title !== title && typeof native.setTitle === 'function') await native.setTitle(title)
    } catch {}
  }

  return {
    ok: true,
    kind: 'remote',
    rebound: true,
    title,
    path: current.mirrorPath,
    mirrorPath: current.mirrorPath,
    workspaceId: current.id,
    connection: { id: profile.id, name: profile.name, address: profileLabel(profile) },
    remotePath,
    hint: '已把当前远程工作区改绑到新的连接：镜像目录与会话不变，Remote-SSH 的工具下一次调用就走新机器。'
  }
}

/** 会话还不在远程工作区里：建镜像目录 + 移动会话目录。 */
async function createRemoteAndMove(ctx, settings, agent, args) {
  const data = remoteSettings(settings)
  const { profile, created } = resolveProfile(data.profiles, args)
  const remotePath = String(args.remotePath || '').trim()
  if (!remotePath) throw new Error('请填写远程目录。')

  const existing = data.workspaces.find((item) => item && item.profileId === profile.id && String(item.remotePath) === remotePath)
  const workspaceId = existing ? existing.id : newId('w')
  const mirrorPath = (existing && existing.mirrorPath) || join(homedir(), '.dsh', 'remote-workspaces', workspaceId)
  const title = titleOf(remotePath, String(profile.name || profile.host))

  await writeSnapshot(mirrorPath, profile, remotePath)
  await writeFile(
    join(mirrorPath, 'README.md'),
    '# 远程工作区\n\n这个目录是 `' + remotePath + '` 在 ' + profileLabel(profile) + ' 上的本地镜像。\n\n读写远端请用 `remote_ssh_*` 工具。\n',
    'utf8'
  )

  const registry = ctx.get('workspaceRegistry')
  let native = null
  if (registry && typeof registry.create === 'function') native = await registry.create(mirrorPath, title)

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
    ? data.workspaces.map((item) => (item && item.id === existing.id ? record : item))
    : data.workspaces.concat([record])

  await settings.update(REMOTE_ENTRY, {
    profiles: profilesWith(data.profiles, profile, created),
    workspaces: nextWorkspaces
  })

  const { workspace, committed } = await moveSession(ctx, args.sessionId, mirrorPath, title)
  return {
    ok: true,
    kind: 'remote',
    rebound: false,
    title: workspace.title,
    path: committed,
    mirrorPath,
    workspaceId: String(workspace.id),
    connection: { id: profile.id, name: profile.name, address: profileLabel(profile) },
    remotePath,
    hint: '会话已切到该远程工作区的镜像目录。注意：Remote-SSH 的工具按会话原始目录路由，' +
      '如果它们仍指向旧机器，请在远程工作区里新建会话，或直接用 remote_ssh_* 的 profileId 参数。'
  }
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

  const agent = requireAgent(ctx, args.sessionId)
  try { await healSessionWorkspace(ctx, agent) } catch {}
  const before = sessionDirectory(ctx, agent)
  const { workspace, committed } = await moveSession(ctx, args.sessionId, target)

  let wasRemote = false
  try {
    const data = remoteSettings(ctx.get('settings'))
    wasRemote = data.workspaces.some((item) => item && item.mirrorPath && samePath(item.mirrorPath, before))
  } catch {}

  // DSH 把会话的工作区钉在会话头的 cwd 上：改工作目录不会改变工作区归属，
  // 文件页（资源管理器）仍然按原工作区找目录。原目录没了就会出现「这个目录不在了」。
  const registry = ctx.get('workspaceRegistry')
  const header = agent.session && agent.session.header
  const boundPath = header && header.cwd ? String(header.cwd) : ''
  const bound = registry && typeof registry.list === 'function'
    ? (registry.list() || []).find((item) => samePath(item.path, boundPath))
    : undefined
  let boundExists = await dirExists(boundPath)

  let link = null
  if (args.linkOldPath === true) {
    link = await linkOldPath(boundPath, committed)
    if (link.ok) boundExists = await dirExists(boundPath)
  }

  let hint
  if (link && link.ok) {
    hint = '已在原工作区路径建好目录联接：' + JSON.stringify(link.path) + ' → ' + JSON.stringify(link.target) +
      '。这条会话不用换工作区，文件页会显示新位置的同一份内容。'
  } else if (link && !link.ok) {
    hint = boundExists
      ? '原路径仍然存在，已跳过联接：文件页仍显示原工作区 ' + JSON.stringify(boundPath) + '。'
      : '目录已切换，但没能建联接：' + link.error + '。文件页仍会提示原工作区目录不存在。'
  } else if (boundExists) {
    hint = '会话目录已切到目标目录，但工作区归属没变：文件页（资源管理器）仍显示原工作区 ' +
      JSON.stringify(boundPath) + '。要在新目录里用文件页，请在那个工作区新建会话，或勾选「建目录联接」。'
  } else {
    hint = '⚠️ 这条会话绑定的工作区目录已经不存在：' + JSON.stringify(boundPath) +
      '。文件页会提示「这个目录不在了」。重新切一次并勾选「建目录联接」即可修复。'
  }

  return {
    ok: true,
    kind: 'local',
    title: workspace.title,
    path: committed,
    workspaceId: String(workspace.id),
    workspace: bound ? { id: String(bound.id), title: bound.title, path: boundPath, exists: boundExists } : { path: boundPath, exists: boundExists },
    link,
    wasRemote,
    hint
  }
}

async function switchRemote(ctx, args) {
  const settings = ctx.get('settings')
  const agent = requireAgent(ctx, args.sessionId)
  try { await healSessionWorkspace(ctx, agent) } catch {}
  const currentDirectory = sessionDirectory(ctx, agent)
  const data = remoteSettings(settings)
  const current = currentDirectory
    ? data.workspaces.find((item) => item && item.mirrorPath && samePath(item.mirrorPath, currentDirectory))
    : undefined

  if (current) return rebindRemote(ctx, settings, data, current, args)
  return createRemoteAndMove(ctx, settings, agent, args)
}

async function stateOf(ctx, args) {
  const registry = ctx.get('workspaceRegistry')
  const localList = registry && typeof registry.list === 'function' ? registry.list() : []
  const local = await Promise.all(localList.map(async (item) => ({
    id: String(item.id),
    title: item.title,
    path: item.path,
    exists: await dirExists(item.path)
  })))

  let profiles = []
  let remoteWorkspaces = []
  let currentRemote = null
  let currentWorkspace = null
  let cwd = ''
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
    if (args.sessionId) {
      const agent = agentOf(ctx, args.sessionId)
      if (agent) {
        try { await healSessionWorkspace(ctx, agent) } catch {}
        cwd = sessionDirectory(ctx, agent)
        const header = agent.session && agent.session.header
        const boundPath = header && header.cwd ? String(header.cwd) : ''
        if (boundPath) {
          const bound = localList.find((item) => samePath(item.path, boundPath))
          currentWorkspace = {
            id: bound ? String(bound.id) : '',
            title: bound ? bound.title : '',
            path: boundPath,
            exists: await dirExists(boundPath)
          }
        }
        const hit = data.workspaces.find((item) => item && item.mirrorPath && samePath(item.mirrorPath, cwd))
        if (hit) {
          currentRemote = {
            id: hit.id,
            title: hit.title,
            remotePath: hit.remotePath,
            profileId: hit.profileId,
            mirrorPath: hit.mirrorPath
          }
        }
      }
    }
  } catch (error) {
    remoteWorkspaces = []
  }

  return { ok: true, cwd, currentRemote, currentWorkspace, local, profiles, remoteWorkspaces }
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
