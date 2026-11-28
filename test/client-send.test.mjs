import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

/**
 * 发消息这条路：pending 气泡与失败后的草稿。
 *
 * 两件事以前都是「按 action 类型整批处理」，不是「按这一条」：
 *   1. 一次发送失败会清掉**所有房间**的 pending —— 连发两句时，前一句的成功后响应
 *      也会把后一句的气泡删掉，那句要等快照回来才重新出现（中间那一下像消息没了）；
 *   2. 失败之后草稿已经被清空（发送前就清了），原文就此丢掉，人得重打一遍。
 *
 * 这里对着真 store 跑，只把 RPC 换成可控的假实现。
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

const room = (id, name, messages) => ({ id: id, name: name, unread: 0, messages: messages, members: [], nextSeq: messages.length + 1 })

/**
 * 起一个只连着假 RPC 的客户端。
 * `behaviors` 按命令到达顺序取：{ delay, reject } —— 用来控制「哪一条成功、哪一条失败」。
 */
async function boot(first) {
  const exports = await loadClient()
  const registered = []
  const disposers = []
  const stage = { snapshot: first, commands: [], behaviors: [] }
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
        call: async (channel, method, payload) => {
          if (method === 'dsh.chatroom/snapshot') return { ok: true, value: stage.snapshot }
          if (method === 'dsh.chatroom/watch') return new Promise(() => {})
          if (method === 'dsh.chatroom/command') {
            stage.commands.push(payload)
            const behavior = stage.behaviors.shift() || {}
            if (behavior.delay) await new Promise((resolve) => setTimeout(resolve, behavior.delay))
            if (behavior.reject) throw new Error(behavior.reject)
            return { ok: true, value: stage.snapshot }
          }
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
  assert.ok(store, '侧栏入口应该把 store 传下来')
  return { store: store, stage: stage, dispose: () => disposers.forEach((run) => run()) }
}

test('连发两句：前一句成功不会把后一句的气泡删掉', async () => {
  const first = snapshot(5, [room('ra', '早会', [])], 'ra')
  const client = await boot(first)
  try {
    // 第一句 20ms 就回来，第二句 80ms —— 中间那段时间正是气泡会被误删的窗口。
    client.stage.behaviors.push({ delay: 20 }, { delay: 80 })
    const one = client.store.send('ra', '第一句', [])
    const two = client.store.send('ra', '第二句', [])

    await tick(45)
    const midway = client.store.get().pending
    assert.equal(midway.length, 1, `第一句成功后应当只剩第二句的气泡，实际 ${midway.length} 个`)
    assert.equal(midway[0].text, '第二句')

    await Promise.all([one, two])
    assert.equal(client.store.get().pending.length, 0, '两句都回来了，气泡该清空')
  } finally {
    client.dispose()
  }
})

test('发送失败：原文回到草稿，别的房间的 pending 不受影响', async () => {
  const first = snapshot(
    5,
    [room('ra', '早会', []), room('rb', '退货复盘', [])],
    'ra',
  )
  const client = await boot(first)
  try {
    // 先塞一条别的房间的 pending（模拟「另一间屋还有一句在路上」）
    client.store.set({ pending: [{ opKey: 'k_other', action: 'msg.send', roomId: 'rb', text: '别处那句' }] })

    client.stage.behaviors.push({ delay: 10, reject: '网络抖了一下' })
    // 真实流程：输入框在发送前就把草稿清了（Composer 的 send 里先 setDraft(roomId, '')）。
    client.store.setDraft('ra', '这句话不能丢')
    client.store.setDraft('ra', '')
    const sending = client.store.send('ra', '这句话不能丢', [])
    await sending
    await tick(20)

    const state = client.store.get()
    assert.equal(state.pending.filter((row) => row.roomId === 'ra').length, 0, '失败那条的气泡要收掉')
    assert.equal(
      state.pending.filter((row) => row.roomId === 'rb').length,
      1,
      '另一个房间的 pending 不该被这次失败连坐清掉',
    )
    assert.equal(client.store.draftOf('ra'), '这句话不能丢', '失败之后原文要回到草稿，不能让人重打一遍')
    assert.match(String(state.error ?? ''), /网络抖了一下/, '错误也要说清楚')
  } finally {
    client.dispose()
  }
})
