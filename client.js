/**
 * dsh-workspace-switch — Client 半边。
 *
 * 输入框左侧一个「切换工作区」按钮；点开是一个表单：
 *   - 本地目录：填路径（或点已有工作区）
 *   - 远程工作区：选一条已有连接 + 填远程目录；也可以直接填新机器的 host/端口/用户/口令
 * 提交后 Host 会把当前会话的目录换过去，会话历史不动。
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-switch',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    var Modal = primitives && primitives.Modal
    var ReactDOM = null
    try { ReactDOM = require('react-dom') } catch (error) { ReactDOM = null }

    /** 表头动作区会裁剪溢出内容，弹窗必须挂到 body 上才不会被切掉。 */
    function portal(node) {
      try {
        if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined') {
          return ReactDOM.createPortal(node, document.body)
        }
      } catch (error) {}
      return node
    }

    function h(tag, props) {
      var args = [tag, props]
      for (var i = 2; i < arguments.length; i += 1) args.push(arguments[i])
      return React.createElement.apply(React, args)
    }

    var CSS =
      '.wss-btn{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 7px 0 5px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s}' +
      '.wss-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}' +
      '.wss-btn:active{background:var(--dsw-alias-button-ghost-active-fill)}' +
      '.wss-dialog{width:580px!important;max-width:92vw!important;max-height:84vh!important;overflow:auto!important}' +
      '.wss-form{display:flex;flex-direction:column;gap:12px;min-width:0}' +
      '.wss-seg{display:flex;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;overflow:hidden}' +
      '.wss-seg>button{flex:1;padding:7px 10px;border:none;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}' +
      '.wss-seg>button.active{background:var(--dsw-alias-state-business-primary);color:#fff}' +
      '.wss-field{display:flex;flex-direction:column;gap:3px}' +
      '.wss-field>label{font-size:11px;color:var(--dsw-alias-label-caption)}' +
      '.wss-field>input,.wss-field>select{width:100%;box-sizing:border-box;padding:5px 7px;font-size:12px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary)}' +
      '.wss-row{display:flex;gap:8px}.wss-row>.wss-field{flex:1}' +
      '.wss-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.5}' +
      '.wss-pills{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}' +
      '.wss-pill{padding:2px 7px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;cursor:pointer;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.wss-pill:hover{background:var(--dsw-alias-interactive-bg-hover)}' +
      '.wss-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}' +
      '.wss-primary{padding:5px 14px;border-radius:6px;border:1px solid transparent;background:var(--dsw-alias-state-business-primary);color:#fff;font-size:12px;cursor:pointer}' +
      '.wss-primary:disabled{opacity:.5;cursor:default}' +
      '.wss-ghost{padding:5px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}' +
      '.wss-ok{color:var(--dsw-alias-state-success-primary);font-size:12px;white-space:pre-wrap;line-height:1.5}' +
      '.wss-err{color:var(--dsw-alias-state-error-primary);font-size:12px;white-space:pre-wrap;line-height:1.5}'

    async function api(method, body) {
      var response = await fetch('/workspace-switch/api/' + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify(body || {})
      })
      var text = await response.text()
      try {
        return JSON.parse(text)
      } catch {
        return { ok: false, error: 'HTTP ' + response.status + ': ' + text.slice(0, 200) }
      }
    }

    function field(label, input) {
      return h('div', { className: 'wss-field' }, h('label', null, label), input)
    }

    function SwitchDialog(props) {
      var sessionId = props.sessionId
      var onClose = props.onClose
      var [mode, setMode] = React.useState('local')
      var [path, setPath] = React.useState('')
      var [profileId, setProfileId] = React.useState('')
      var [remotePath, setRemotePath] = React.useState('~/autodl-tmp')
      var [host, setHost] = React.useState('')
      var [port, setPort] = React.useState('22')
      var [user, setUser] = React.useState('root')
      var [password, setPassword] = React.useState('')
      var [showNew, setShowNew] = React.useState(false)
      var [linkOld, setLinkOld] = React.useState(true)
      var [state, setState] = React.useState({ local: [], profiles: [], remoteWorkspaces: [], cwd: '' })
      var [busy, setBusy] = React.useState(false)
      var [error, setError] = React.useState('')
      var [result, setResult] = React.useState(null)

      React.useEffect(function () {
        var alive = true
        api('state', { sessionId: sessionId }).then(function (data) {
          if (!alive) return
          if (data && data.ok) {
            setState(data)
            setPath(data.cwd || '')
            if (data.currentRemote) {
              setMode('remote')
              if (data.currentRemote.profileId) setProfileId(data.currentRemote.profileId)
              if (data.currentRemote.remotePath) setRemotePath(data.currentRemote.remotePath)
            } else if (data.profiles && data.profiles.length > 0) {
              setProfileId(data.profiles[0].id)
            }
          }
        })
        return function () { alive = false }
      }, [sessionId])

      function submit() {
        setBusy(true)
        setError('')
        var payload = mode === 'remote'
          ? {
              kind: 'remote',
              sessionId: sessionId,
              profileId: showNew ? '' : profileId,
              host: showNew ? host : '',
              port: showNew ? Number(port) || 22 : 0,
              user: showNew ? user : '',
              password,
              remotePath
            }
          : { kind: 'local', sessionId: sessionId, path: path, linkOldPath: linkOld }
        api('switch', payload).then(function (data) {
          setBusy(false)
          if (data && data.ok) setResult(data)
          else setError((data && data.error) || '切换失败')
        }).catch(function (err) {
          setBusy(false)
          setError(String(err && err.message ? err.message : err))
        })
      }

      var recentLocal = (state.local || []).filter(function (item) { return item.path !== state.cwd })
      var remotePills = mode === 'remote'
        ? (state.remoteWorkspaces || []).filter(function (item) {
            return !profileId || item.profileId === profileId
          })
        : []

      return h('div', { className: 'wss-form' },
        h('div', { className: 'wss-seg' },
          h('button', { className: mode === 'local' ? 'active' : '', onClick: function () { setMode('local'); setResult(null); setError('') } }, '本地目录'),
          h('button', { className: mode === 'remote' ? 'active' : '', onClick: function () { setMode('remote'); setResult(null); setError('') } }, '远程工作区')
        ),

        mode === 'local'
          ? h('div', null,
              h('div', { className: 'wss-hint', style: state.currentWorkspace && state.currentWorkspace.exists === false ? { color: 'var(--dsw-alias-state-error-primary)' } : undefined },
                state.currentWorkspace
                  ? '这条会话属于工作区「' + (state.currentWorkspace.title || state.currentWorkspace.path) + '」。改工作目录不会改变工作区归属，文件页仍然看它。' +
                    (state.currentWorkspace.exists === false
                      ? ' ⚠️ 该目录已不存在，文件页会提示「这个目录不在了」——把目录恢复（或建一个指向现位置的目录联接）即可修复。'
                      : '')
                  : '选择本地目录后，会话的当前目录会切过去。'),
              state.currentWorkspace && state.currentWorkspace.exists === false
                ? h('label', { className: 'wss-hint', style: { display: 'flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } },
                    h('input', { type: 'checkbox', checked: linkOld, onChange: function (event) { setLinkOld(event.target.checked) } }),
                    '在原路径建一个目录联接指向目标目录（修复文件页，不改任何文件）'
                  )
                : null,
              field('目录路径（绝对路径，或 ~/ 开头）',
                h('input', {
                  value: path,
                  placeholder: 'D:\\Project\\MyProject\\xxx  或  ~/work/xxx',
                  onChange: function (event) { setPath(event.target.value) }
                })
              ),
              recentLocal.length > 0
                ? h('div', null,
                    h('div', { className: 'wss-hint' }, '或选一个已有工作区（灰掉的目录已经不存在）：'),
                    h('div', { className: 'wss-pills' },
                      recentLocal.map(function (item) {
                        return h('button', {
                          key: item.id,
                          className: 'wss-pill',
                          disabled: item.exists === false,
                          style: item.exists === false ? { opacity: 0.5, cursor: 'default', textDecoration: 'line-through' } : undefined,
                          title: item.exists === false ? item.path + '（目录不存在）' : item.path,
                          onClick: function () { if (item.exists !== false) setPath(item.path) }
                        }, (item.title || item.path) + (item.exists === false ? '（目录不存在）' : ''))
                      })
                    )
                  )
                : null
            )
          : h('div', null,
              h('div', { className: 'wss-hint' }, state.currentRemote
                ? '当前会话已在这个远程工作区里：切换会原地改绑连接，镜像目录和会话都不动。'
                : '会话还不在远程工作区里：切换会把会话移到新的镜像目录。'),
              h('div', { className: 'wss-row' },
                h('div', { className: 'wss-field' },
                  h('label', null, '连接'),
                  h('select', {
                    value: showNew ? '' : profileId,
                    disabled: showNew,
                    onChange: function (event) { setProfileId(event.target.value) }
                  },
                    (state.profiles || []).length === 0 ? h('option', { value: '' }, '（还没有连接）') : null,
                    (state.profiles || []).map(function (item) {
                      return h('option', { key: item.id, value: item.id },
                        (item.name || item.host) + '（' + item.user + '@' + item.host + ':' + item.port + '）')
                    })
                  )
                )
              ),
              h('label', { className: 'wss-hint', style: { display: 'flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: showNew, onChange: function (event) { setShowNew(event.target.checked) } }),
                '换成新机器（填登录信息）'
              ),
              showNew
                ? h('div', null,
                    h('div', { className: 'wss-row' },
                      field('主机 host', h('input', { value: host, placeholder: 'connect.bjb1.seetacloud.com', onChange: function (e) { setHost(e.target.value) } })),
                      field('端口 port', h('input', { value: port, placeholder: '22', onChange: function (e) { setPort(e.target.value) } }))
                    ),
                    h('div', { className: 'wss-row' },
                      field('用户名 user', h('input', { value: user, onChange: function (e) { setUser(e.target.value) } })),
                      field('口令 password', h('input', { type: 'password', value: password, onChange: function (e) { setPassword(e.target.value) } }))
                    )
                  )
                : null,
              field('远程目录 remotePath',
                h('input', {
                  value: remotePath,
                  placeholder: '~/autodl-tmp 或 /root/autodl-fs/proj',
                  onChange: function (event) { setRemotePath(event.target.value) }
                })
              ),
              remotePills.length > 0
                ? h('div', null,
                    h('div', { className: 'wss-hint' }, '这条连接下已有的远程工作区：'),
                    h('div', { className: 'wss-pills' },
                      remotePills.map(function (item) {
                        return h('button', {
                          key: item.id,
                          className: 'wss-pill',
                          title: item.mirrorPath,
                          onClick: function () { setRemotePath(item.remotePath) }
                        }, item.title || item.remotePath)
                      })
                    )
                  )
                : null,
              h('div', { className: 'wss-hint' }, '连接读写的是 Remote-SSH 插件的配置；切换只改会话所在目录，不复制文件。')
            ),

        error ? h('div', { className: 'wss-err' }, error) : null,
        result
          ? h('div', { className: 'wss-ok' },
              '已切换：' + (result.title || '') + '\n' + (result.path || '') + '\n' + (result.hint || ''))
          : null,
        h('div', { className: 'wss-actions' },
          h('button', { className: 'wss-ghost', onClick: onClose }, result ? '关闭' : '取消'),
          result
            ? h('button', { className: 'wss-primary', onClick: function () { window.location.reload() } }, '刷新页面')
            : h('button', { className: 'wss-primary', disabled: busy, onClick: submit }, busy ? '切换中…' : '切换')
        )
      )
    }

    function SwitchControl(props) {
      var sessionId = props.sessionId
      var [open, setOpen] = React.useState(false)
      var button = h('button', {
        className: 'wss-btn',
        title: '切换工作区',
        onClick: function () { setOpen(true) }
      },
        h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M2.2 4.6c0-.6.5-1.1 1.1-1.1h2.3l1.15 1.35h5.8c.6 0 1.1.5 1.1 1.1v5.4c0 .6-.5 1.1-1.1 1.1H3.3c-.6 0-1.1-.5-1.1-1.1V4.6z' }),
          h('path', { d: 'M6.1 9.5h3.9' }),
          h('path', { d: 'M8.6 8l1.5 1.5-1.5 1.5' })
        ),
        h('span', null, '工作区')
      )
      if (!open) return h('span', null, h('style', null, CSS), button)
      if (!Modal) return h('span', null, h('style', null, CSS), button)
      return h('span', null,
        h('style', null, CSS),
        button,
        portal(h(Modal, {
          open: true,
          onClose: function () { setOpen(false) },
          title: '切换工作区',
          closeLabel: '关闭',
          className: 'wss-dialog'
        },
          h(SwitchDialog, { sessionId: sessionId, onClose: function () { setOpen(false) } })
        ))
      )
    }

    function apply(ctx) {
      var slots = ctx.slots
      if (!slots) return
      ctx.effect(function () {
        return slots.inject('conversation.session.header.actions', function () {
          return slots.register({ name: 'conversation.session.header.actions', id: 'workspace-switch', order: 30 }, SwitchControl)
        })
      }, 'dsh-workspace-switch: header action')
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  }
})
