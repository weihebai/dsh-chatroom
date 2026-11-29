import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, open, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/host/state.js'
import { addMember, createRoom, getRoom, markRead, postMessage, unreadOf, updateRoom } from '../src/host/rooms.js'

/**
 * 落盘不是实现细节，是这个插件的承诺本身：关掉桌面端再打开，屋子和聊天记录还在。
 * 所以这些用例一律走真文件、真 rename、真重开，不 mock fs。
 */

const tempDir = () => mkdtemp(join(tmpdir(), 'dsh-state-'))

test('重启后房间、消息、成员、已读游标都还在（真写盘再打开）', async () => {
  const dir = await tempDir()
  const store = await Store.open(dir)
  let roomId = null
  store.commit((draft) => {
    const room = createRoom(draft, { name: '周六爬山', topic: '三台机器同屋' })
    roomId = room.id
    addMember(draft, {
      roomId,
      member: { id: 'm_amo', kind: 'bot', name: '阿墨', role: '查路线', botId: 'bot_amo', sessionId: 's_amo' },
    })
    postMessage(draft, { roomId, authorId: draft.self.id, text: '周六去爬山？' })
    postMessage(draft, { roomId, authorId: 'm_amo', text: '@我 7:20 有一班公交' })
    markRead(draft, { roomId, memberId: draft.self.id, seq: 1 })
  })
  await store.flush()
  await store.close()

  const again = await Store.open(dir)
  const room = getRoom(again.state, roomId)
  assert.ok(room, '重开之后房间应该还在')
  assert.equal(room.name, '周六爬山')
  assert.equal(room.topic, '三台机器同屋')
  assert.equal(room.nextSeq, 3)
  assert.deepEqual(room.messages.map((message) => message.seq), [1, 2])
  // 中文与 emoji 走 JSON 落盘不能变形
  assert.equal(room.messages[1].text, '@我 7:20 有一班公交')
  assert.equal(room.members.length, 2)
  assert.equal(room.members[1].role, '查路线')
  assert.equal(room.members[1].sessionId, 's_amo')
  // 已读游标 1 → 第 2 条还没读
  assert.equal(unreadOf(room, again.state.self.id), 1)
  assert.equal(again.state.activeRoomId, roomId)
  assert.equal(again.state.revision, 1)
  await again.close()
})

test('agent 长回复超过 8000 字：落盘并重开后结尾仍在', async () => {
  const dir = await tempDir()
  const store = await Store.open(dir)
  const text = '细节'.repeat(5000) + '\n最后一项验收。✅'
  let roomId
  store.commit((draft) => {
    const room = createRoom(draft, { name: '完整长回复' })
    roomId = room.id
    addMember(draft, { roomId, member: { id: 'm_long', kind: 'bot', name: '长回复', botId: 'b_long', sessionId: 's_long' } })
    postMessage(draft, { roomId, authorId: 'm_long', text })
  })
  await store.close()
  const again = await Store.open(dir)
  try {
    assert.equal(getRoom(again.state, roomId).messages[0].text, text)
  } finally {
    await again.close()
  }
})

test('state.json 坏了不挡启动：坏文件改名留档，从空状态起步', async () => {
  const dir = await tempDir()
  const file = join(dir, 'state.json')
  // 断电最可能留下的形状：写到一半的 JSON
  const broken = '{"schema":1,"revision":3,"self":{"id":"me","na'
  await writeFile(file, broken, 'utf8')

  const store = await Store.open(dir)
  assert.equal(store.state.revision, 0)
  assert.deepEqual(store.state.rooms, [])

  const kept = (await readdir(dir)).filter((name) => name.startsWith('state.json.broken-'))
  assert.equal(kept.length, 1, '坏文件应该改名留档，而不是删掉')
  assert.equal(await readFile(join(dir, kept[0]), 'utf8'), broken)

  // 起得来也写得回去：下一次改动会写出新的 state.json
  store.commit((draft) => {
    createRoom(draft, { name: '坏文件之后的新屋子' })
  })
  await store.flush()
  await store.close()

  const again = await Store.open(dir)
  assert.equal(again.state.rooms.length, 1)
  assert.equal(again.state.rooms[0].name, '坏文件之后的新屋子')
  await again.close()
})

test('版本比自己新的 state.json 不会被当成坏文件吞掉', async () => {
  const dir = await tempDir()
  const file = join(dir, 'state.json')
  const future = JSON.stringify({
    schema: 99,
    revision: 7,
    self: { id: 'me', name: '我' },
    rooms: [],
    bots: [],
    links: [],
    activeRoomId: null,
  })
  await writeFile(file, future, 'utf8')

  // 认不出的形状宁可退出，也不猜 —— 但绝不能把它改名或覆盖掉：
  // 用户可能只是装回了旧版本，降级不该吃掉新版本的数据。
  await assert.rejects(() => Store.open(dir), (error) => error.code === 'unsupported_schema')
  assert.equal(await readFile(file, 'utf8'), future)
  assert.equal((await readdir(dir)).filter((name) => name.includes('.broken-')).length, 0)
})

test('commit 之后不手动 flush 也会自己落盘；落盘不留 tmp', async () => {
  const dir = await tempDir()
  const store = await Store.open(dir)
  store.commit((draft) => {
    createRoom(draft, { name: '自动落盘' })
  })
  // 去抖是 120ms，等它跑完
  await new Promise((resolve) => setTimeout(resolve, 400))

  const raw = await readFile(join(dir, 'state.json'), 'utf8')
  assert.match(raw, /自动落盘/)
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [], 'tmp 应该已经 rename 掉')

  await store.close()
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])
})

test('连续多次改动只留最后一份完整状态，重开读到的就是最后那份', async () => {
  const dir = await tempDir()
  const store = await Store.open(dir)
  let roomId = null
  for (let index = 0; index < 5; index += 1) {
    store.commit((draft) => {
      if (roomId === null) {
        roomId = createRoom(draft, { name: '连改五次' }).id
      } else {
        updateRoom(draft, { roomId, name: '连改五次 · ' + String(index) })
      }
    })
  }
  await store.flush()
  await store.close()

  const again = await Store.open(dir)
  assert.equal(again.state.revision, 5)
  assert.equal(again.state.rooms.length, 1)
  assert.equal(again.state.rooms[0].name, '连改五次 · 4')
  await again.close()
})

/**
 * 落盘失败要自己扛住。
 *
 * 这一组是唯一动到桩的地方：其余用例一律真文件真 rename（见文件头），但要复现
 * 「Windows 上 rename 撞到杀毒/索引器」只能让 rename 先失败几次。桩只换掉
 * rename/open 的包装，其余仍然是真文件系统。
 *
 * 两条不变量：
 *   1. 瞬时错误要退避重试，最后真的写进去；
 *   2. **任何情况都不能把拒绝抛出去** —— 定时器那条路是 `void this.#save()`，
 *      一次 EPERM 就会变成未处理的拒绝，而 Node 把它当未捕获异常直接杀进程。
 */
function flakyFs({ failures }) {
  let left = failures
  let syncs = 0
  const wrapped = {
    mkdir,
    readFile,
    rename: async (from, to) => {
      if (left > 0) {
        left -= 1
        throw Object.assign(new Error('文件被占用'), { code: 'EPERM' })
      }
      return rename(from, to)
    },
    open: async (...args) => {
      const handle = await open(...args)
      return {
        writeFile: (...rest) => handle.writeFile(...rest),
        sync: async () => {
          syncs += 1
          await handle.sync()
        },
        close: () => handle.close(),
      }
    },
  }
  return { fs: wrapped, syncs: () => syncs }
}

const collectRejections = () => {
  const seen = []
  const handler = (error) => seen.push(error)
  process.on('unhandledRejection', handler)
  return { seen, stop: () => process.off('unhandledRejection', handler) }
}

test('rename 被占用（EPERM）会退避重试：最终写成功、先 fsync、不产生未处理拒绝', async () => {
  const dir = await tempDir()
  const { fs, syncs } = flakyFs({ failures: 2 })
  const rejections = collectRejections()
  const store = await Store.open(dir, { fs, retryMs: [5, 5, 5] })
  try {
    store.commit((draft) => {
      createRoom(draft, { name: '被占用也要写进去' })
    })
    await store.flush()
    // 给可能漏出来的拒绝一个机会：它们排在微任务/定时器之后
    await new Promise((resolve) => setTimeout(resolve, 60))
  } finally {
    rejections.stop()
    await store.close()
  }

  assert.deepEqual(rejections.seen, [], '重试成功这条路不该有任何未处理拒绝')
  assert.ok(syncs() >= 1, 'rename 之前要先 fsync，别让断电留下空文件')

  const raw = await readFile(join(dir, 'state.json'), 'utf8')
  assert.match(raw, /被占用也要写进去/)
  // 缩进对谁都没用：写进去的就是一份紧凑 JSON。
  assert.equal(raw, JSON.stringify(JSON.parse(raw)), '落盘不该带缩进')
})

test('一直写不进去也不炸进程：重试到上限后只记日志、flush 正常返回', async () => {
  const dir = await tempDir()
  const { fs } = flakyFs({ failures: 99 })
  const logs = []
  const rejections = collectRejections()
  const store = await Store.open(dir, { fs, retryMs: [5, 5, 5], log: (kind) => logs.push(kind) })
  try {
    store.commit((draft) => {
      createRoom(draft, { name: '永远写不进去' })
    })
    await store.flush()
    await new Promise((resolve) => setTimeout(resolve, 60))
  } finally {
    rejections.stop()
  }

  assert.deepEqual(rejections.seen, [], '失败退到上限也不能抛未处理拒绝')
  assert.ok(logs.includes('state_save_retry'), '重试要留下日志')
  assert.ok(logs.includes('state_save_failed'), '最终失败要留下一条明确的日志')
  await store.close()
})

test('activity 不落盘：文件里没有它，重开时是 null（不会一直显示「正在发言」）', async () => {
  const dir = await tempDir()
  const store = await Store.open(dir)
  let roomId = null
  store.commit((draft) => {
    roomId = createRoom(draft, { name: '瞬时状态' }).id
    addMember(draft, {
      roomId,
      member: { id: 'm_live', kind: 'bot', name: '阿甲', botId: 'bot_live', sessionId: 's_live' },
    })
    const room = getRoom(draft, roomId)
    room.activity = {
      speaking: { m_live: { name: '阿甲', at: new Date().toISOString() } },
      streaming: { name: '阿甲', text: '半句话' },
    }
  })
  await store.flush()

  const raw = await readFile(join(dir, 'state.json'), 'utf8')
  assert.ok(!raw.includes('streaming'), '流式草稿不该出现在 state.json 里')
  assert.ok(!raw.includes('"activity"'), 'activity 整个字段都不该落盘')
  assert.match(raw, /瞬时状态/, '除了 activity，别的东西照旧要写进去')

  await store.close()
  const again = await Store.open(dir)
  assert.equal(getRoom(again.state, roomId).activity, null, '重开之后不该还挂着「正在发言」')
  await again.close()
})
