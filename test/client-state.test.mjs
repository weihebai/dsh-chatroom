import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

/**
 * 客户端状态机里几条「迟到的、乱序的」规矩。
 *
 * 这一侧是手写 bundle，没有可单独 import 的内部函数，所以两类断言：
 *   1. 能对着 store 真跑的，就真跑（快照回退）；
 *   2. 只能通过渲染才能触发的（规则数字框、断线提示、卸载清理），用源码结构断言 ——
 *      和 `protocol.test.mjs` 对客户端源码做正则校验是同一个路数。
 */

const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  // memo 原样返回组件：这些桩验的是「注册了什么/状态怎么走」，不是渲染细节。
  memo: (component) => component,
}

function makeDocument() {
  return {
    title: 'DSH',
    head: { appendChild: () => {} },
    createElement: () => ({ setAttribute: () => {}, remove: () => {}, textContent: '' }),
  }
}

let captured = null

async function loadClient() {
  globalThis.window = {
    __ModuleLoader__: {
      load: (definition) => {
        captured = definition
      },
    },
  }
  globalThis.document = makeDocument()
  await import(pathToFileURL(join(process.cwd(), 'lib', 'client.js')).href)
  return captured.factory((name) => {
    if (name === 'react') return reactStub
    throw new Error('unexpected require: ' + name)
  })
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

const snapshot = (revision, rooms, activeRoomId) => ({
  revision: revision,
  self: { id: 'me', name: '我' },
  rooms: rooms,
  activeRoomId: activeRoomId,
  bots: [],
  links: [],
  lan: { serving: false },
})

const room = (id, name, text) => ({
  id: id,
  name: name,
  unread: 0,
  members: [],
  nextSeq: 2,
  messages: [
    { id: 'm1', seq: 1, authorId: 'me', authorName: '我', authorKind: 'human', text: text, at: '2026-11-18T00:00:00.000Z' },
  ],
})

async function boot(first) {
  const exports = await loadClient()
  const registered = []
  const disposers = []
  const stage = { snapshot: first }
  const ctx = {
    effect(fn) {
      const disposer = typeof fn === 'function' ? fn() : undefined
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject(name, factory) {
        factory()
      },
      register(options, component) {
        registered.push({ options: options, component: component })
        return () => {}
      },
    },
    get: () => undefined,
    connection: {
      rpc: {
        call: async (channel, method) => {
          if (method === 'dsh.chatroom/snapshot') return { ok: true, value: stage.snapshot }
          if (method === 'dsh.chatroom/watch') return new Promise(() => {})
          if (method === 'dsh.chatroom/command') return { ok: true, value: stage.snapshot }
          if (method === 'dsh.chatroom/messages') return { ok: true, value: { messages: [], hasMore: false, total: 0 } }
          throw new Error('unexpected method: ' + method)
        },
      },
    },
  }
  exports.apply(ctx)
  await tick()
  const nav = registered.find((row) => row.options.name === 'sidebar.panellist')
  const store = nav.component().props.store
  return { store: store, stage: stage, dispose: () => disposers.forEach((run) => run()) }
}

test('迟到的旧快照不把界面改回去', async () => {
  const first = snapshot(5, [room('ra', '早会', '第五版')], 'ra')
  const client = await boot(first)
  try {
    assert.equal(client.store.get().snapshot.revision, 5)

    // 并发通道（command 回执）有时比长轮询晚到，带着更旧的 revision。
    client.stage.snapshot = snapshot(4, [room('ra', '早会', '第四版')], 'ra')
    await client.store.refresh()
    assert.equal(client.store.get().snapshot.revision, 5, '旧快照必须被丢掉')
    assert.equal(client.store.get().snapshot.rooms[0].messages[0].text, '第五版', '正文不该退回旧版本')

    // 新的照常应用
    client.stage.snapshot = snapshot(6, [room('ra', '早会', '第六版')], 'ra')
    await client.store.refresh()
    assert.equal(client.store.get().snapshot.revision, 6)
    assert.equal(client.store.get().snapshot.rooms[0].messages[0].text, '第六版')
  } finally {
    client.dispose()
  }
})

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('规则数字框：输入时不发 RPC，失焦/回车才提交并按范围夹住', () => {
  // 以前每敲一个键就 onRules：打 "12" 会先发 1 再发 12，清空时 Number('') 是 0。
  // 现在只有 RuleNumber 里有数字输入框，而它提交走 onBlur / Enter。
  assert.equal(
    (source.match(/type: 'number'/g) || []).length,
    1,
    '数字输入框只该出现在 RuleNumber 里',
  );
  assert.equal(
    (source.match(/h\(RuleNumber/g) || []).length,
    2,
    '两条数字规则（每条最多引出几个回复、自动讨论几轮）都要走 RuleNumber',
  );
  assert.match(source, /function RuleNumber\(props\)/, '数字框应当收在一个组件里')
  assert.match(source, /onBlur: commit/, '失焦时提交')
  assert.match(source, /function clampRuleInt\(text, min, max, fallback\)/, '夹取逻辑抽成纯函数')
})

test('断线要看得出来：长轮询失败挂提示、连上就撤掉，卸载时真的取消', () => {
  assert.match(source, /reconnecting:\s*'连接中断，正在重连…'/, '中文提示')
  assert.match(source, /offline: true/, '长轮询失败要置位')
  assert.match(source, /offline: false/, '连上之后要撤掉')
  assert.match(source, /cr-offline-bar/, '提示要挂到界面上')
  // 卸载插件时把在飞的长轮询取消，否则它还要挂到 60 秒超时。
  assert.match(source, /watchCancel\.abort\(\)/, 'store.stop() 要取消长轮询')
  assert.match(source, /rpc\('watch', \{ since: since \}, 60000, cancel\.signal\)/, '长轮询要能接收取消信号')
})

test('首屏失败给重试按钮，而不是只留一行红字', () => {
  assert.match(source, /retryConnect:/, '要有「重试」这个词条')
  assert.match(source, /store\.refresh\(\)\.catch\(\(\) => \{\}\)/, '重试按钮要能再拉一次快照')
})

test('打字不惊动整条消息流：草稿留在本地、消息行 memo、回调稳定', () => {
  // 草稿以前每敲一个字就写进 store：store 一变，整条消息流（200 行）全部重渲染。
  assert.match(source, /var \[draftText, setDraftText\] = React\.useState\(props\.draft\)/, '草稿要放在 Composer 本地')
  assert.match(source, /setDraftText\(value\)/, '输入时只改本地')
  assert.doesNotMatch(source, /onDraft\(value\)/, '输入框的 onChange 不该再写回 store')
  // 消息行要 memo，且传给它的回调必须稳定，否则 memo 形同虚设。
  assert.match(source, /var MessageRowMemo = React\.memo\(MessageRow\)/, '消息行要 memo')
  assert.match(source, /var retry = React\.useCallback\(/, 'retry 要 useCallback')
  // 拖动浮窗时只有浮窗自己在动，不该每次都写 store。
  assert.match(source, /var \[dragPos, setDragPos\] = React\.useState\(null\)/, '拖动坐标放本地 state')
})
