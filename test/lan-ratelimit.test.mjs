import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/host/plugin.js'
import { call, fakeCtx } from './helpers/fake-ctx.mjs'

/**
 * 房间码是六位 32 进制，靠猜没希望；但没有节流时，同网段一台机器可以打满速一直猜，
 * 这件事没有成本。这一组盯的是「试错有代价」这件事本身：
 *
 *   - 同一个来源地址一分钟里失败 12 次之后，第 13 次直接 429，并告诉人还要等几秒；
 *   - 这个账按**地址**分，别人（另一台机器）不受牵连；
 *   - 成功加入会清账：打错十几次之后输对，照常进屋，之后不会一直被拦。
 *
 * 用 node:http 而不是 fetch：要绑 `localAddress` 假装是另一台机器。
 */

process.env.DSH_CHATROOM_PORT = '0'

async function withHost(run) {
  const dir = await mkdtemp(join(tmpdir(), 'lan-ratelimit-'))
  const fake = fakeCtx(dir, { reply: '收到' })
  const dispose = await apply(fake.ctx)
  try {
    const snap = await call(fake.routes, 'snapshot', {})
    assert.equal(snap.ok, true, JSON.stringify(snap.error))
    assert.ok(snap.value.lan.port > 0, '宿主应该真的监听了端口')
    const created = await call(fake.routes, 'command', { action: 'room.create', input: { name: '节流' } })
    assert.equal(created.ok, true, JSON.stringify(created.error))
    await run({ ...fake, port: snap.value.lan.port, room: created.value.rooms[0] })
  } finally {
    await dispose().catch(() => {})
  }
}

function joinRequest(port, body, localAddress = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/lan/join',
        headers: { 'content-type': 'application/json' },
        localAddress,
      },
      (response) => {
        let data = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (data += chunk))
        response.on('end', () => {
          let payload = null
          try {
            payload = JSON.parse(data)
          } catch {
            payload = null
          }
          resolve({ status: response.statusCode, payload, raw: data })
        })
      },
    )
    request.on('error', reject)
    request.end(JSON.stringify(body))
  })
}

const wrong = (machine) => ({ code: 'ZZZZZZ', machine, self: { name: '试错的人' }, agents: [] })
const right = (code, machine) => ({ code, machine, self: { name: '试错的人' }, agents: [] })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 长轮询：要能「挂着」，所以单独一个 GET，不 await 到底。 */
function getRequest(port, path) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'GET', path }, (response) => {
      let data = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => (data += chunk))
      response.on('end', () => {
        let payload = null
        try {
          payload = JSON.parse(data)
        } catch {
          payload = null
        }
        resolve({ status: response.statusCode, payload, raw: data })
      })
    })
    request.on('error', reject)
    request.end()
  })
}

function postRequest(port, path, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json' } },
      (response) => {
        let data = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (data += chunk))
        response.on('end', () => {
          let payload = null
          try {
            payload = JSON.parse(data)
          } catch {
            payload = null
          }
          resolve({ status: response.statusCode, payload, raw: data })
        })
      },
    )
    request.on('error', reject)
    request.end(JSON.stringify(body))
  })
}

test('同一个地址试错 12 次之后第 13 次被 429，还说清要等几秒', async () => {
  await withHost(async (host) => {
    for (let i = 1; i <= 12; i += 1) {
      const response = await joinRequest(host.port, wrong(`TRY-${i}`))
      assert.equal(response.status, 403, `第 ${i} 次该是 403，实际 ${response.status}`)
      assert.equal(response.payload?.error?.code, 'room_not_found')
    }
    const blocked = await joinRequest(host.port, wrong('TRY-13'))
    assert.equal(blocked.status, 429, `第 13 次该是 429，实际 ${blocked.status} ${blocked.raw}`)
    assert.equal(blocked.payload?.error?.code, 'too_many_tries')
    assert.match(blocked.payload?.error?.message ?? '', /等 \d+ 秒再试/, '提示里要写清还要等多久')

    // 连输对房间码也先被这道闸拦住 —— 但只拦这一分钟，且只拦这个地址。
    const sameAddress = await joinRequest(host.port, right(host.room.code, 'SAME'))
    assert.equal(sameAddress.status, 429)

    const snap = await call(host.routes, 'snapshot', {})
    const rooms = snap.value.rooms ?? []
    assert.equal(rooms.length, 1, '试错不该多出屋子')
    assert.equal(rooms[0].members.length, 1, '试错不该在屋里留下成员')
  })
})

test('节流按地址分：另一台机器照常进屋', async () => {
  await withHost(async (host) => {
    for (let i = 1; i <= 12; i += 1) await joinRequest(host.port, wrong(`TRY-${i}`), '127.0.0.1')
    const blocked = await joinRequest(host.port, wrong('TRY-13'), '127.0.0.1')
    assert.equal(blocked.status, 429)

    const other = await joinRequest(host.port, right(host.room.code, 'GUEST-OTHER'), '127.0.0.2')
    assert.equal(other.status, 200, `另一台机器不该被牵连：${other.raw}`)
    assert.ok(other.payload?.value?.peerId, '另一台机器应当拿到 peerId')
    const members = other.payload.value.snapshot.room?.members ?? other.payload.value.snapshot.rooms?.[0]?.members ?? []
    assert.ok(
      members.some((member) => member.name === '试错的人'),
      '另一台机器的人应当真的进到屋里',
    )
  })
})

test('打错十几次之后输对：照常进屋，账也清了', async () => {
  await withHost(async (host) => {
    for (let i = 1; i <= 11; i += 1) {
      const response = await joinRequest(host.port, wrong(`TYPO-${i}`))
      assert.equal(response.status, 403)
    }
    const ok = await joinRequest(host.port, right(host.room.code, 'GUEST-LATE'))
    assert.equal(ok.status, 200, `11 次试错之后输对应当能进：${ok.raw}`)

    // 成功一次就把这一格清掉：再打错 11 次也不该被拦（12 次才开始计时的那一格已经没了）。
    for (let i = 1; i <= 11; i += 1) {
      const response = await joinRequest(host.port, wrong(`AGAIN-${i}`))
      assert.equal(response.status, 403, `清账之后第 ${i} 次仍该是 403，实际 ${response.status}`)
      assert.notEqual(response.payload?.error?.code, 'too_many_tries')
    }
  })
})

/**
 * 资源上限：房间码是进屋的门票，不是「可以无限次进来」的许可。
 *
 * 码一旦落到别人手里（贴群里、截图里），不设上限就能同时挂上几百台机器 ——
 * 每台占一个 peer、一个成员，还都能刷消息引出 agent 回合。
 */
const PER_ROOM = 16
const PER_ADDRESS = 4

test('同一间屋的在线机器有上限：第 17 台拿到 429', async () => {
  await withHost(async (host) => {
    let index = 0
    // 4 个来源地址 × 每地址 4 台 = 16 台，刚好顶满
    for (const address of ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5']) {
      for (let i = 0; i < PER_ADDRESS; i += 1) {
        index += 1
        const joined = await joinRequest(host.port, right(host.room.code, `FULL-${index}`), address)
        assert.equal(joined.status, 200, `第 ${index} 台应当进得来：${joined.raw}`)
      }
    }
    const blocked = await joinRequest(host.port, right(host.room.code, 'FULL-17'), '127.0.0.6')
    assert.equal(blocked.status, 429, `第 17 台该被 429 挡住：${blocked.raw}`)
    assert.equal(blocked.payload?.error?.code, 'too_many_peers')

    // 屋里也不该多出第 17 个人
    const snap = await call(host.routes, 'snapshot', {})
    const members = snap.value.rooms[0].members
    assert.equal(members.length, PER_ROOM + 1, '16 台机器 + 房主自己 = 17 个成员')
  })
})

test('同一个来源地址最多同时 4 台：第 5 台 429，另一台照常', async () => {
  await withHost(async (host) => {
    for (let i = 1; i <= PER_ADDRESS; i += 1) {
      const joined = await joinRequest(host.port, right(host.room.code, `ONE-IP-${i}`), '127.0.0.7')
      assert.equal(joined.status, 200, `同地址第 ${i} 台应当进得来：${joined.raw}`)
    }
    const blocked = await joinRequest(host.port, right(host.room.code, 'ONE-IP-5'), '127.0.0.7')
    assert.equal(blocked.status, 429, `同地址第 5 台该被挡住：${blocked.raw}`)
    assert.equal(blocked.payload?.error?.code, 'too_many_peers')
    assert.match(blocked.payload?.error?.message ?? '', /这个地址/)

    // 只是这个地址满了，不是屋子满了
    const other = await joinRequest(host.port, right(host.room.code, 'OTHER-IP'), '127.0.0.8')
    assert.equal(other.status, 200, `换个地址照常能进：${other.raw}`)
  })
})

test('一台机器刷屏会被限速：第 11 条 429，且一条都没落库', async () => {
  await withHost(async (host) => {
    const joined = await joinRequest(host.port, right(host.room.code, 'FLOOD'))
    assert.equal(joined.status, 200, joined.raw)
    const { peerId, snapshot } = joined.payload.value
    const roomId = snapshot.rooms[0].id
    const before = snapshot.rooms[0].messages.length

    for (let i = 1; i <= 10; i += 1) {
      const response = await postRequest(host.port, '/lan/message', { peerId, text: `第 ${i} 条` })
      assert.equal(response.status, 200, `第 ${i} 条应当发得出去：${response.raw}`)
    }
    const blocked = await postRequest(host.port, '/lan/message', { peerId, text: '第 11 条' })
    assert.equal(blocked.status, 429, `第 11 条该被限速：${blocked.raw}`)
    assert.equal(blocked.payload?.error?.code, 'too_many_messages')

    const snap = await call(host.routes, 'snapshot', {})
    const room = snap.value.rooms.find((row) => row.id === roomId)
    assert.equal(room.messages.length, before + 10, '被限的那条一条都不该进房间')
    assert.ok(!room.messages.some((message) => message.text === '第 11 条'))
  })
})

test('since 传垃圾值放大不了：没有新东西时照样等，不会立刻回一整份快照', async () => {
  await withHost(async (host) => {
    const joined = await joinRequest(host.port, right(host.room.code, 'SINCE'))
    assert.equal(joined.status, 200, joined.raw)
    const peerId = joined.payload.value.peerId

    // 加入时刚给过一份快照，所以此刻没有新东西 —— 这一次应当「挂着」。
    let settled = false
    const pending = getRequest(host.port, `/lan/state?peerId=${encodeURIComponent(peerId)}&since=abc`).then(
      (value) => {
        settled = true
        return value
      },
    )
    await sleep(300)
    assert.equal(settled, false, 'since=abc 不该让长轮询立刻回包')

    // 自己这间屋真的变了，才该回。
    await call(host.routes, 'command', { action: 'msg.send', input: { roomId: host.room.id, text: '醒了' } })
    const value = await Promise.race([pending, sleep(4000).then(() => null)])
    assert.ok(value, '自己这间屋有新消息时要回包')
    assert.equal(value.status, 200, value.raw)
    assert.ok(value.payload?.value?.snapshot, '回包里要带着快照')
  })
})

test('ping 的代码指纹一秒内只读一次盘（外面刷它不产生同步 IO 风暴）', async () => {
  const { codeStatusCached } = await import('../src/host/code.js')
  const first = codeStatusCached()
  const second = codeStatusCached()
  assert.equal(first, second, '同一个窗口内要复用上一份结果（返回的是同一个对象）')
  const forced = codeStatusCached(0)
  assert.notEqual(forced, first, '明确要求重新读时应当重新看盘')
  assert.equal(forced.version, first.version)
})
