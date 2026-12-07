import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const SESSION = 'session-1'

function fakeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(text) { this.body = text }
  }
}

function fakeReq(url, body) {
  const listeners = {}
  const req = {
    method: 'POST',
    url,
    headers: { 'x-requested-with': 'XMLHttpRequest', host: '127.0.0.1:53577' },
    on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); return req },
    destroy() {}
  }
  queueMicrotask(() => {
    const text = JSON.stringify(body || {})
    ;(listeners.data || []).forEach((fn) => fn(Buffer.from(text)))
    ;(listeners.end || []).forEach((fn) => fn())
  })
  return req
}

async function call(route, body, headers) {
  const res = fakeRes()
  const req = fakeReq('/workspace-switch/api/' + route, body)
  if (headers) Object.assign(req.headers, headers)
  await routeHandler(req, res)
  return { status: res.status, data: JSON.parse(res.body) }
}

let routeHandler

function mount({ settings, registry, workingDirectory, agents } = {}) {
  const ctx = {
    effect(fn) { fn(); return () => {} },
    webServer: {
      register(definition) { routeHandler = definition.handler; return () => {} }
    },
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'settings') return settings
      if (name === 'workspaceRegistry') return registry
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'agents') return agents
      return undefined
    }
  }
  apply(ctx)
  return ctx
}

function fakeRegistry(paths) {
  const created = []
  const workspaces = (paths || []).map((item) => ({
    id: item.id, title: item.title, path: item.path, sessionIds: item.sessionIds || [],
    attachSession: async (id) => { item.attached = id },
    detachSession: async (id) => { item.detached = id }
  }))
  return {
    created,
    list() { return workspaces },
    async create(path, title) {
      created.push({ path, title })
      const hit = workspaces.find((item) => item.path === path)
      if (hit) return hit
      const next = {
        id: 'w-' + workspaces.length, title: title || path, path, sessionIds: [],
        attachSession: async (id) => { next.attached = id },
        detachSession: async (id) => { next.detached = id }
      }
      workspaces.push(next)
      return next
    }
  }
}

function fakeWorkingDirectory(current) {
  const calls = []
  return {
    calls,
    get() { return current || '/old' },
    async set(agent, path) { calls.push({ agent, path }); return path }
  }
}

function fakeAgents(cwd) {
  const header = { cwd: cwd || '/old' }
  return { get: (id) => (id === SESSION ? { id, session: { header } } : undefined) }
}

const REMOTE_PROFILE = {
  id: 'pmx07y4sfv8ai', name: 'autodl', host: 'connect.bjb1.seetacloud.com', port: 51595,
  user: 'root', authMethod: 'password', keyPath: '', password: 'old', remoteRoot: '~', proxyJump: ''
}

function fakeSettings(initial) {
  const calls = []
  let value = initial
  return {
    calls,
    describe() { return [{ ns: 'remote-ssh', value }] },
    async update(ns, patch) {
      calls.push({ ns, patch })
      value = Object.assign({}, value, patch)
    }
  }
}

test('本地切换：注册/复用工作区，并把会话目录换过去', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wss-local-'))
  const registry = fakeRegistry([])
  const workingDirectory = fakeWorkingDirectory()
  mount({ registry, workingDirectory, agents: fakeAgents() })

  const { status, data } = await call('switch', { kind: 'local', sessionId: SESSION, path: dir })

  assert.equal(status, 200)
  assert.equal(data.ok, true)
  assert.equal(data.kind, 'local')
  assert.equal(registry.created.length, 1)
  assert.equal(workingDirectory.calls.length, 1)
  assert.equal(workingDirectory.calls[0].path, dir)
})

test('本地切换：目录不存在时明确报错且不移动会话', async () => {
  const registry = fakeRegistry([])
  const workingDirectory = fakeWorkingDirectory()
  mount({ registry, workingDirectory, agents: fakeAgents() })

  const { data } = await call('switch', { kind: 'local', sessionId: SESSION, path: join(tmpdir(), 'wss-nope-' + Date.now()) })

  assert.equal(data.ok, false)
  assert.match(data.error, /不存在/)
  assert.equal(workingDirectory.calls.length, 0)
})

test('远程切换：补齐连接与远程工作区，写快照，再移动会话', async () => {
  const settings = fakeSettings({ profiles: [], workspaces: [] })
  const registry = fakeRegistry([])
  const workingDirectory = fakeWorkingDirectory()
  mount({ settings, registry, workingDirectory, agents: fakeAgents() })

  const { data } = await call('switch', {
    kind: 'remote',
    sessionId: SESSION,
    host: 'connect.westb.seetacloud.com',
    port: 30123,
    user: 'root',
    password: 'secret',
    remotePath: '~/autodl-fs/proj'
  })

  assert.equal(data.ok, true)
  assert.equal(data.kind, 'remote')
  assert.equal(settings.calls.length, 1)
  const patch = settings.calls[0].patch
  assert.equal(patch.profiles.length, 1)
  assert.equal(patch.profiles[0].host, 'connect.westb.seetacloud.com')
  assert.equal(patch.profiles[0].port, 30123)
  assert.equal(patch.profiles[0].password, 'secret')
  assert.equal(patch.workspaces.length, 1)
  assert.equal(patch.workspaces[0].profileId, patch.profiles[0].id)
  assert.equal(patch.workspaces[0].remotePath, '~/autodl-fs/proj')

  const snapshot = JSON.parse(await readFile(join(patch.workspaces[0].mirrorPath, '.remote-ssh.json'), 'utf8'))
  assert.equal(snapshot.host, 'connect.westb.seetacloud.com')
  assert.equal(snapshot.remotePath, '~/autodl-fs/proj')
  assert.equal(workingDirectory.calls[0].path, patch.workspaces[0].mirrorPath)
})

test('远程切换：复用已有连接，不新建、不改口令', async () => {
  const settings = fakeSettings({ profiles: [REMOTE_PROFILE], workspaces: [] })
  const registry = fakeRegistry([])
  mount({ settings, registry, workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const { data } = await call('switch', {
    kind: 'remote', sessionId: SESSION, profileId: REMOTE_PROFILE.id, remotePath: '~/data'
  })

  assert.equal(data.ok, true)
  const patch = settings.calls[0].patch
  assert.equal(patch.profiles.length, 1)
  assert.equal(patch.profiles[0].password, 'old')
  assert.equal(patch.workspaces[0].profileId, REMOTE_PROFILE.id)
})

test('远程切换：Remote-SSH 未安装时给出可读错误', async () => {
  const settings = { describe: () => [], update: async () => {} }
  mount({ settings, registry: fakeRegistry([]), workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const { data } = await call('switch', { kind: 'remote', sessionId: SESSION, host: 'h', remotePath: '~/x' })

  assert.equal(data.ok, false)
  assert.match(data.error, /Remote-SSH/)
})

test('缺少 sessionId 时拒绝执行', async () => {
  mount({ registry: fakeRegistry([]), workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const { data } = await call('switch', { kind: 'local', path: tmpdir() })

  assert.equal(data.ok, false)
  assert.match(data.error, /sessionId/)
})

test('会话不在运行中时拒绝切换', async () => {
  const registry = fakeRegistry([])
  const workingDirectory = fakeWorkingDirectory()
  mount({ registry, workingDirectory, agents: { get: () => undefined } })

  const { data } = await call('switch', { kind: 'local', sessionId: 'session-dead', path: tmpdir() })

  assert.equal(data.ok, false)
  assert.match(data.error, /运行中/)
  assert.equal(workingDirectory.calls.length, 0)
})

test('state 返回本地工作区与远程连接（不泄露口令）', async () => {
  const settings = fakeSettings({ profiles: [REMOTE_PROFILE], workspaces: [] })
  const registry = fakeRegistry([{ id: 'w1', title: 'demo', path: '/demo' }])
  mount({ settings, registry, workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const { data } = await call('state', { sessionId: SESSION })

  assert.equal(data.ok, true)
  assert.equal(data.local[0].id, 'w1')
  assert.equal(data.local[0].title, 'demo')
  assert.equal(data.local[0].path, '/demo')
  assert.equal(typeof data.local[0].exists, 'boolean')
  assert.equal(data.profiles[0].host, REMOTE_PROFILE.host)
  assert.equal(JSON.stringify(data).includes('"old"'), false)
})

test('远程切换：会话已在该远程工作区时原地改绑，不移动会话', async () => {
  const mirror = await mkdtemp(join(tmpdir(), 'wss-rebind-'))
  const record = {
    id: 'w1', profileId: REMOTE_PROFILE.id, title: 'autodl-tmp',
    remotePath: '~/autodl-tmp', mirrorPath: mirror, shellWorkspaceId: ''
  }
  const settings = fakeSettings({ profiles: [REMOTE_PROFILE], workspaces: [record] })
  const registry = fakeRegistry([])
  const workingDirectory = fakeWorkingDirectory(mirror)
  mount({ settings, registry, workingDirectory, agents: fakeAgents() })

  const { data } = await call('switch', {
    kind: 'remote', sessionId: SESSION,
    host: 'connect.westb.seetacloud.com', port: 2222, user: 'root', password: 'new', remotePath: '~/autodl-tmp'
  })

  assert.equal(data.ok, true)
  assert.equal(data.rebound, true)
  assert.equal(workingDirectory.calls.length, 0, '改绑不应该移动会话')
  assert.equal(registry.created.length, 1, '只复用/补登记原镜像目录，不新建')
  assert.equal(registry.created[0].path, mirror)

  const patch = settings.calls[0].patch
  assert.equal(patch.workspaces.length, 1)
  assert.equal(patch.workspaces[0].id, 'w1')
  assert.equal(patch.workspaces[0].mirrorPath, mirror)
  const target = patch.profiles.find((item) => item.id === patch.workspaces[0].profileId)
  assert.ok(target, '工作区要指向一条实际存在的连接')
  assert.equal(target.host, 'connect.westb.seetacloud.com')
  assert.equal(target.port, 2222)

  const snapshot = JSON.parse(await readFile(join(mirror, '.remote-ssh.json'), 'utf8'))
  assert.equal(snapshot.profileId, target.id)
  assert.equal(snapshot.port, 2222)
  assert.equal(snapshot.remotePath, '~/autodl-tmp')
})

test('state 指出当前会话所在的远程工作区', async () => {
  const mirror = await mkdtemp(join(tmpdir(), 'wss-current-'))
  const settings = fakeSettings({
    profiles: [REMOTE_PROFILE],
    workspaces: [{ id: 'w1', profileId: REMOTE_PROFILE.id, title: 'autodl-tmp', remotePath: '~/autodl-tmp', mirrorPath: mirror }]
  })
  mount({ settings, registry: fakeRegistry([]), workingDirectory: fakeWorkingDirectory(mirror), agents: fakeAgents() })

  const { data } = await call('state', { sessionId: SESSION })

  assert.equal(data.ok, true)
  assert.equal(data.currentRemote.id, 'w1')
  assert.equal(data.currentRemote.mirrorPath, mirror)
})

test('本地切换：切完后说明工作区归属没变，并标出原目录是否还在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wss-local-info-'))
  const registry = fakeRegistry([{ id: 'w-old', title: 'old', path: '/old' }])
  mount({ registry, workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const { data } = await call('switch', { kind: 'local', sessionId: SESSION, path: dir })

  assert.equal(data.ok, true)
  assert.equal(data.workspace.path, '/old')
  assert.equal(data.workspace.exists, false, '会话绑定的原工作区目录不在时要标出来')
  assert.match(data.hint, /工作区归属没变|目录已经不存在/)
})

test('state 标出已失效的本地工作区目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wss-state-exists-'))
  const registry = fakeRegistry([
    { id: 'w1', title: 'alive', path: dir },
    { id: 'w2', title: 'gone', path: join(tmpdir(), 'wss-missing-' + Date.now()) }
  ])
  mount({ registry, workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const { data } = await call('state', { sessionId: SESSION })

  const alive = data.local.find((item) => item.id === 'w1')
  const gone = data.local.find((item) => item.id === 'w2')
  assert.equal(alive.exists, true)
  assert.equal(gone.exists, false)
})

test('本地切换：原工作区目录不存在时，可在原路径建目录联接', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'wss-link-'))
  const oldPath = join(parent, 'old-project')
  const target = await mkdtemp(join(tmpdir(), 'wss-link-target-'))
  const registry = fakeRegistry([{ id: 'w-old', title: 'old', path: oldPath }])
  const workingDirectory = fakeWorkingDirectory(oldPath)
  mount({ registry, workingDirectory, agents: fakeAgents(oldPath) })

  const { data } = await call('switch', { kind: 'local', sessionId: SESSION, path: target, linkOldPath: true })

  assert.equal(data.ok, true)
  assert.equal(data.link.ok, true)
  assert.equal(data.workspace.exists, true, '建好联接后原路径重新存在')
  const info = await stat(oldPath)
  assert.equal(info.isDirectory(), true)
  assert.equal(await realpath(oldPath), await realpath(target))
  assert.match(data.hint, /目录联接/)
})

test('本地切换：原路径还在时不覆盖，明确报告', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wss-link-skip-'))
  const bound = await mkdtemp(join(tmpdir(), 'wss-link-bound-'))
  const registry = fakeRegistry([{ id: 'w-old', title: 'old', path: bound }])
  mount({ registry, workingDirectory: fakeWorkingDirectory(bound), agents: fakeAgents(bound) })

  const { data } = await call('switch', { kind: 'local', sessionId: SESSION, path: dir, linkOldPath: true })

  assert.equal(data.ok, true)
  assert.equal(data.link.ok, false)
  assert.match(data.link.error, /仍然存在/)
})

test('没有 x-requested-with 的请求被拒绝', async () => {
  mount({ registry: fakeRegistry([]), workingDirectory: fakeWorkingDirectory(), agents: fakeAgents() })

  const res = fakeRes()
  const req = fakeReq('/workspace-switch/api/state', {})
  req.headers = { host: '127.0.0.1:53577' }
  await routeHandler(req, res)

  assert.equal(res.status, 403)
})
