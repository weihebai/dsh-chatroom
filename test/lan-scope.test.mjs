import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/host/plugin.js'
import { call, fakeCtx } from './helpers/fake-ctx.mjs'

/**
 * 加入方看得见什么。
 *
 * 这里挡的是两件在局域网里最难自己发现的事：
 *
 *   1. **别人的 peerId 被发出去**。peerId 是除 /lan/join 之外所有端点的唯一凭据，
 *      拿到就能冒充他发言、领走他的派发、把他踢出屋子。所以任何一份回包里都不该
 *      出现「不是我自己」的 peerId。
 *   2. **整份本机投影被发出去**。本机那份带了所有房间（连着房间码）、links（宿主
 *      自己当加入方时用的房间码）和 bots（含 cwd、sessionId）。加入方只需要它加入
 *      的那一间屋。
 *
 * 还有一条不是安全而是开销：长轮询的唤醒判据必须是「我这间屋有没有变」。
 * 以前比的是全局 revision，宿主上别的房间说一句话，所有加入方都被叫起来拉一遍
 * 跟自己无关的快照。
 */

process.env.DSH_CHATROOM_PORT = '0'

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
        response.on('end', () => resolve({ status: response.statusCode, text, json: safeJson(text) }))
      },
    )
    req.on('error', reject)
    req.end(payload ?? undefined)
  })
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const post = (port, path, body) => request(port, 'POST', path, body)
const get = (port, path) => request(port, 'GET', path)

const joinBody = (code, extra = {}) => ({
  code,
  machine: '范围测试机',
  instance: 'scope-a',
  self: { name: '阿甲' },
  agents: [{ id: 'a1', name: '甲agent', role: '核数字' }],
  build: { agents: 1 },
  ...extra,
})

/** 起一台宿主，建两间屋：一间给加入方，一间只属于本机（用来验证「别的房间看不见」）。 */
async function withHost(run) {
  const dir = await mkdtemp(join(tmpdir(), 'lan-scope-'))
  const fake = fakeCtx(dir, { reply: '收到' })
  const dispose = await apply(fake.ctx)
  try {
    const snap = await call(fake.routes, 'snapshot', {})
    assert.equal(snap.ok, true, JSON.stringify(snap.error))
    const port = snap.value.lan.port
    assert.ok(port > 0, '宿主应该真的监听了端口')

    const shared = await call(fake.routes, 'command', { action: 'room.create', input: { name: '共享屋' } })
    assert.equal(shared.ok, true, JSON.stringify(shared.error))
    const room = shared.value.rooms.find((row) => row.name === '共享屋')

    const other = await call(fake.routes, 'command', { action: 'room.create', input: { name: '本机屋' } })
    assert.equal(other.ok, true, JSON.stringify(other.error))
    const otherRoom = other.value.rooms.find((row) => row.name === '本机屋')

    await run({ ...fake, port, code: room.code, roomId: room.id, otherRoom })
  } finally {
    await dispose().catch(() => {})
  }
}

test('加入方只拿到自己那一间屋：别的房间、它们的房间码、links 与 bots 都不出现', async () => {
  await withHost(async ({ port, code, roomId, otherRoom, routes }) => {
    const joined = await post(port, '/lan/join', joinBody(code))
    assert.equal(joined.status, 200, joined.text)
    const value = joined.json.value

    assert.deepEqual(
      value.snapshot.rooms.map((room) => room.id),
      [roomId],
      '快照里只该有他加入的那一间屋',
    )
    assert.deepEqual(value.snapshot.links, [], '加入方不该看到宿主自己当加入方时的链接')
    assert.deepEqual(value.snapshot.bots, [], '加入方不该看到宿主机器上的 agent（含 cwd、sessionId）')

    assert.ok(!joined.text.includes(otherRoom.code), '别的房间的房间码不能出现在回包里')
    assert.ok(!joined.text.includes(otherRoom.id), '别的房间的 id 不该出现')

    // 本机自己的界面照旧看得见两间屋：这次裁剪只针对 LAN 那面。
    const local = await call(routes, 'snapshot', {})
    assert.equal(local.value.rooms.length, 2)
  })
})

test('不把别的机器的 peerId 发出去：它只能看见自己那组的 owner', async () => {
  await withHost(async ({ port, code }) => {
    const a = await post(port, '/lan/join', joinBody(code, { machine: '甲机', instance: 'scope-a' }))
    const b = await post(
      port,
      '/lan/join',
      joinBody(code, { machine: '乙机', instance: 'scope-b', self: { name: '阿乙' } }),
    )
    assert.equal(a.status, 200, a.text)
    assert.equal(b.status, 200, b.text)

    const peerA = a.json.value.peerId
    const peerB = b.json.value.peerId
    assert.notEqual(peerA, peerB)

    // 甲再拉一次快照：这里的回包里此刻同时包含两台机器的成员。
    const stateA = await get(port, `/lan/state?peerId=${encodeURIComponent(peerA)}&since=-1`)
    assert.equal(stateA.status, 200, stateA.text)
    assert.ok(!stateA.text.includes(peerB), '甲的任何一个回包里都不该出现乙的 peerId')

    const room = stateA.json.value.snapshot.rooms[0]
    const mine = room.members.filter((member) => member.owner === peerA)
    const others = room.members.filter((member) => member.owner === 'other')
    assert.ok(mine.some((member) => member.kind === 'human'), '自己的人该还是自己的 owner，才分得出「我们这组」')
    assert.ok(mine.some((member) => member.kind === 'bot'), '自己带的 agent 同理')
    assert.ok(others.length >= 2, '乙的人与 agent 都该折成 other')
    assert.ok(
      room.members.every((member) => member.owner !== 'local' || member.kind === 'human'),
      '本机的人保持 local，但它不是任何一个 peerId',
    )

    // 在线列表只用来显示「几台机器」，不需要凭据。
    for (const peer of stateA.json.value.snapshot.lan.peers) {
      assert.equal(Object.hasOwn(peer, 'id'), false, '在线列表里不该带 peerId')
    }
  })
})

test('别的房间有动静不叫醒长轮询：只有自己这间屋变了才回包', async () => {
  await withHost(async ({ port, code, roomId, otherRoom, routes }) => {
    const joined = await post(port, '/lan/join', joinBody(code))
    assert.equal(joined.status, 200, joined.text)
    const peerId = joined.json.value.peerId

    // 加入时回的 snapshot 已经把这间屋的现状交给他了，所以这一次它应该是「等着」。
    let settled = false
    const waiting = get(port, `/lan/state?peerId=${encodeURIComponent(peerId)}&since=-1`).then((value) => {
      settled = true
      return value
    })

    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(settled, false, '刚加入过，没有新东西时不该立刻回包')

    // 往「本机屋」说话：那间屋跟甲没有关系，不该把他叫醒。
    const noise = await call(routes, 'command', {
      action: 'msg.send',
      input: { roomId: otherRoom.id, text: '本机屋的一句话' },
    })
    assert.equal(noise.ok, true, JSON.stringify(noise.error))
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(settled, false, '别的房间有人说话，不该唤醒这台的長轮询')

    // 自己这间屋有新消息：这次必须回，并且带回那条新消息。
    const mine = await call(routes, 'command', {
      action: 'msg.send',
      input: { roomId, text: '共享屋的一句话' },
    })
    assert.equal(mine.ok, true, JSON.stringify(mine.error))

    const value = await Promise.race([
      waiting,
      new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ])
    assert.ok(value, '自己这间屋变了，长轮询必须回包')
    const room = value.json.value.snapshot.rooms[0]
    assert.ok(
      room.messages.some((message) => message.text === '共享屋的一句话'),
      '回包要带上自己这间屋的新消息',
    )
    assert.ok(
      !JSON.stringify(value.json).includes('本机屋的一句话'),
      '别的房间的消息一句都不该跟过来',
    )
  })
})