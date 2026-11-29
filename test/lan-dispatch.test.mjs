import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/host/plugin.js'
import { call, fakeCtx, until } from './helpers/fake-ctx.mjs'

/**
 * 跨机派发的生命周期：领取、计时、收尾。
 *
 * 三件事都只有「真的有人在长轮询」时才会暴露，所以都用真 HTTP 去演一台加入方：
 *
 *   1. 领取途中连接断了 —— 那条派发没投递出去，必须能被下一次轮询领到。
 *      旧写法让它在后台被领走、然后无处投递，只能等超时，屋里落一句「对面没回应」。
 *   2. 计时从「真的交给它」开始 —— 排队期间（还没人领走）不算它跑得慢。
 *   3. 那台机器离开 —— 它名下那一轮要立刻收尾，不能吊着等 45 秒（上限 30 分钟）。
 */

process.env.DSH_CHATROOM_PORT = '0'

async function withHost(run, { assignTimeout = null } = {}) {
  if (assignTimeout) process.env.DSH_CHATROOM_ASSIGN_TIMEOUT = String(assignTimeout)
  const dir = await mkdtemp(join(tmpdir(), 'lan-dispatch-'))
  const fake = fakeCtx(dir, { reply: '宿主这半边的话' })
  const dispose = await apply(fake.ctx)
  try {
    const snap = await call(fake.routes, 'snapshot', {})
    assert.equal(snap.ok, true, JSON.stringify(snap.error))
    const port = snap.value.lan.port
    assert.ok(port > 0, '宿主应该真的监听了端口')
    const created = await call(fake.routes, 'command', { action: 'room.create', input: { name: '派发' } })
    assert.equal(created.ok, true, JSON.stringify(created.error))
    const room = created.value.rooms[0]
    await run({ ...fake, port, room })
  } finally {
    delete process.env.DSH_CHATROOM_ASSIGN_TIMEOUT
    await dispose().catch(() => {})
  }
}

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: payload === null ? {} : { 'content-type': 'application/json' },
      },
      (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => {
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolve({ status: response.statusCode, json, raw: text })
        })
      },
    )
    req.on('error', reject)
    req.end(payload ?? undefined)
  })
}

const post = (port, path, body) => request(port, 'POST', path, body)
const get = (port, path) => request(port, 'GET', path)

/** 一台加入方（除这里演的这几条 HTTP 调用之外，它不轮询）。 */
const joinBody = (code, extra = {}) => ({
  code,
  machine: 'GUEST-D',
  instance: 'dispatch-1',
  self: { name: '阿丁' },
  agents: [{ id: 'a1', name: '阿乙', role: '接活' }],
  build: { agents: 1 },
  ...extra,
})

/** 挂上一条长轮询但不等它回来：用来演「那台机器正等着领任务」。 */
function openPoll(port, path) {
  const req = http.request({ host: '127.0.0.1', port, method: 'GET', path }, (response) => response.resume())
  req.on('error', () => {})
  req.end()
  return req
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

for (const mode of ['normal', 'late-replace', 'late-append']) {
  test(`LAN 长回复 ${mode}：超过 8000 字仍完整回传`, async () => {
    await withHost(async ({ port, room, routes }) => {
      const joined = await post(port, '/lan/join', joinBody(room.code))
      assert.equal(joined.status, 200, joined.raw)
      const peerId = joined.json.value.peerId
      await call(routes, 'command', { action: 'msg.send', input: { roomId: room.id, text: '@阿乙 干活' } })
      const claimed = await get(port, `/lan/assignments?peerId=${encodeURIComponent(peerId)}`)
      assert.equal(claimed.status, 200, claimed.raw)
      const assignment = claimed.json.value.assignment
      assert.ok(assignment)

      if (mode !== 'normal') {
        await until(async () => {
          const view = await call(routes, 'snapshot', {})
          return view.value.rooms.find((row) => row.id === room.id).messages.some((m) => m.authorName === '阿乙' && m.status === 'error')
        }, { label: '超时占位已写入', timeoutMs: 3000 })
        if (mode === 'late-append') {
          const extra = await post(port, '/lan/message', { peerId, authorBotId: 'a1', text: '另一次补充', silent: true })
          assert.equal(extra.status, 200, extra.raw)
        }
      }

      const text = '结论：已完成。\n' + '细节'.repeat(5000) + '\n下一步：完整保留结尾。✅'
      const replied = await post(port, '/lan/reply', { peerId, assignmentId: assignment.id, text })
      assert.equal(replied.status, 200, replied.raw)
      if (mode !== 'normal') assert.equal(replied.json.value.late, 'delivered')
      const live = await until(async () => {
        const view = await call(routes, 'snapshot', {})
        const row = view.value.rooms.find((item) => item.id === room.id)
        return row.messages.some((m) => m.text === text) ? row : null
      }, { label: '完整长回复入库', timeoutMs: 2000 })
      const messages = live.messages.filter((m) => m.authorName === '阿乙')
      assert.equal(messages.at(-1).text, text)
      assert.equal(messages.length, mode === 'late-append' ? 3 : 1)
      assert.equal(messages.at(-1).status, 'sent')
      assert.equal(messages.at(-1).origin.kind, 'lan')
    }, { assignTimeout: 500 })
  })
}

test('领取途中连接断了：那条派发没丢，下一次轮询还能领到', async () => {
  await withHost(async ({ port, room, routes }) => {
    const joined = await post(port, '/lan/join', joinBody(room.code))
    assert.equal(joined.status, 200, joined.raw)
    const peerId = joined.json.value.peerId

    // 先挂上等待，再把它断掉 —— 此刻它还没有任何派发可领。
    const waiting = openPoll(port, `/lan/assignments?peerId=${encodeURIComponent(peerId)}`)
    await sleep(60)
    waiting.destroy()
    await sleep(60)

    // 现在才产生派发：那条已经断掉的等待不该把它领走。
    await call(routes, 'command', { action: 'msg.send', input: { roomId: room.id, text: '@阿乙 说一句' } })

    const claimed = await get(port, `/lan/assignments?peerId=${encodeURIComponent(peerId)}`)
    assert.equal(claimed.status, 200, claimed.raw)
    const assignment = claimed.json?.value?.assignment
    assert.ok(assignment, '断线之后重连必须还能领到这条派发')
    assert.equal(assignment.memberName, '阿乙')
  })
})

test('计时从领取那一刻开始：排队期间不算它跑得慢', async () => {
  // 窗口压到 800ms：入队后先晾 500ms 再去领，然后比窗口更晚一点续期。
  await withHost(
    async ({ port, room, routes }) => {
      const joined = await post(port, '/lan/join', joinBody(room.code))
      assert.equal(joined.status, 200, joined.raw)
      const peerId = joined.json.value.peerId

      await call(routes, 'command', { action: 'msg.send', input: { roomId: room.id, text: '@阿乙 干活' } })

      // 晾一会儿再领：此时离入队已经过去 500ms，窗口总共 800ms。
      await sleep(500)
      const claimed = await get(port, `/lan/assignments?peerId=${encodeURIComponent(peerId)}`)
      const assignment = claimed.json?.value?.assignment
      assert.ok(assignment, `应当能领到这一条：${claimed.raw}`)

      // 再等 500ms：从入队算已经 1000ms（超过窗口），从领取算才 500ms。
      await sleep(500)
      const hold = await post(port, '/lan/hold', { peerId, assignmentId: assignment.id, ms: 1000 })
      assert.equal(hold.status, 200, `领取之后窗口要重新开始，续期不该报过期：${hold.raw}`)
      assert.equal(hold.json?.value?.extended > 0, true)
    },
    { assignTimeout: 800 },
  )
})

test('那台机器离开：它名下的那一轮立刻收尾，不用等超时', async () => {
  await withHost(async ({ port, room, routes }) => {
    const joined = await post(port, '/lan/join', joinBody(room.code))
    assert.equal(joined.status, 200, joined.raw)
    const peerId = joined.json.value.peerId

    await call(routes, 'command', { action: 'msg.send', input: { roomId: room.id, text: '@阿乙 说一句' } })
    // 让派发真的进入「已交给那台机器」的状态
    await get(port, `/lan/assignments?peerId=${encodeURIComponent(peerId)}`)

    const before = Date.now()
    await post(port, '/lan/leave', { peerId })

    // 它名下的派发立刻以 peer_left 结束 → 这一轮当场收尾（活动态清空）。
    // 旧写法要等到 45 秒的派发窗口到点。
    await until(
      async () => {
        const view = await call(routes, 'snapshot', {})
        const live = view.value.rooms.find((row) => row.id === room.id)
        return live?.activity === null || live?.activity === undefined ? true : null
      },
      { label: '离开之后这一轮立刻收尾', timeoutMs: 2000 },
    )
    const spent = Date.now() - before
    assert.ok(spent < 1500, `不该等派发窗口到点，实际用了 ${spent}ms`)
  })
})
