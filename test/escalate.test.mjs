import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyState } from '../src/host/state.js'
import { addMember, createRoom, DEFAULT_RULES, postMessage, transcriptOf, updateRoom } from '../src/host/rooms.js'
import { createSpeaker } from '../src/host/speak.js'
import { judgeDiscussion } from '../src/host/decision.js'
import { setImmediate as nextTick } from 'node:timers/promises'

function fakeStore(state) {
  return {
    state,
    commit(mutate) {
      const result = mutate(state)
      state.revision += 1
      return result
    },
    inspect(read) {
      return read(state)
    },
    notify() {},
  }
}

function addBot(store, room, name, botId) {
  store.state.bots.push({
    id: botId,
    name,
    role: '',
    sessionId: 'sess-' + name,
    cwd: null,
    createdAt: '',
    lastError: null,
    lastSpokeAt: null,
  })
  return addMember(store.state, {
    roomId: room.id,
    member: { id: 'm_' + botId, kind: 'bot', name, botId, sessionId: 'sess-' + name, origin: { kind: 'local' } },
  })
}

const settle = async (store) => {
  for (let i = 0; i < 200 && store.state.rooms[0].activity; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('流式草稿：pushStream 写进 activity.streaming，endStream 清掉', () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '联调' })
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  speaker.beginStream('sess-x', 'A', room.id)
  speaker.pushStream('sess-x', '你')
  assert.equal(store.state.rooms[0].activity.streaming.text, '你')
  speaker.pushStream('sess-x', '好') // 250ms 内被节流
  assert.equal(store.state.rooms[0].activity.streaming.text, '你')
  speaker.endStream('sess-x')
  assert.ok(!store.state.rooms[0].activity || !store.state.rooms[0].activity.streaming)
})

test('房间规则：默认自动讨论 3 轮，可配置且被夹在 1..10', () => {
  assert.equal(DEFAULT_RULES.maxAutoRounds, 3)
  const state = emptyState()
  const room = createRoom(state, { name: '联调' })
  updateRoom(state, { roomId: room.id, rules: { maxAutoRounds: 2 } })
  assert.equal(room.rules.maxAutoRounds, 2)
  updateRoom(state, { roomId: room.id, rules: { maxAutoRounds: 99 } })
  assert.equal(room.rules.maxAutoRounds, 10)
  updateRoom(state, { roomId: room.id, rules: { maxAutoRounds: 0 } })
  assert.equal(room.rules.maxAutoRounds, 1)
})

test('自动讨论到顶：@ 房主拍板并停手，人说话后重新计数', async () => {
  const state = emptyState()
  const room = createRoom(state, { name: '联调' })
  const a = addBot(fakeStore(state), room, 'A', 'bot_a')
  const b = addBot(fakeStore(state), room, 'B', 'bot_b')
  updateRoom(state, { roomId: room.id, rules: { maxAutoRounds: 1 } })
  const store = fakeStore(state)
  let calls = 0
  const speaker = createSpeaker({
    store,
    runner: {
      async say() {
        calls += 1
        return { text: '我这边先这样。' }
      },
    },
  })

  // 第 1 条 agent 消息：还有 1 轮预算，正常开跑
  const first = postMessage(state, { roomId: room.id, authorId: a.id, text: '@B 你的方案呢' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: first.id })
  await settle(store)
  assert.equal(calls, 1)

  // 第 2 条 agent 消息：到顶，不再开跑，改为 @ 房主
  const beforeCount = state.rooms[0].messages.length
  const second = postMessage(state, { roomId: room.id, authorId: b.id, text: '我还是觉得不行。' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: second.id })
  await settle(store)
  assert.equal(calls, 1, '到顶之后不该再跑模型')
  const escalateMsg = state.rooms[0].messages.at(-1)
  assert.match(escalateMsg.text, /自动讨论已达 1 轮上限/)
  assert.match(escalateMsg.text, /你定/)
  assert.match(escalateMsg.text, /@我/, '应该 @ 房主')
  // 这是系统提醒，不是谁说过的话：存成 notice，且不能进给模型看的对话记录 ——
  // 否则下一轮模型会把「轮次到顶」当成那个 agent 刚说过的一句，接着往下演。
  assert.equal(escalateMsg.status, 'notice', '到顶提醒该按 notice 存')
  assert.equal(transcriptOf(room, { limit: 50 }).includes('自动讨论已达'), false, '系统提醒不该进模型对话记录')

  // 再来的 agent 消息不会重复提醒
  const third = postMessage(state, { roomId: room.id, authorId: a.id, text: '嗯。' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: third.id })
  await settle(store)
  assert.equal(state.rooms[0].messages.length, beforeCount + 3, '第三条 agent 消息照常落库，但不应再多出第二条提醒')
  const escalateCount = state.rooms[0].messages.filter((m) => /自动讨论已达/.test(m.text)).length
  assert.equal(escalateCount, 1, '同一串讨论只提醒一次')

  // 人说话：计数清零，可以重新讨论
  const human = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@A 你们继续' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: human.id })
  await settle(store)
  assert.equal(calls, 2, '人说话后应该重新开轮')
})

test('旧房间缺少轮数时使用 3 轮，且提醒只出现一次', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '旧房间' })
  delete room.rules.maxAutoRounds
  const a = addBot(store, room, '甲', 'a')
  addBot(store, room, '乙', 'b')
  let calls = 0
  const speaker = createSpeaker({ store, runner: { async say() { calls += 1; return { text: '收到' } } } })
  for (let index = 0; index < 5; index += 1) {
    const message = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '@乙 接着核对' })
    speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
    await settle(store)
  }
  assert.equal(calls, 3)
  const notices = room.messages.filter((row) => row.status === 'notice')
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /已达 3 轮上限/)
})

const decisionConfig = { enabled: true, url: 'https://model.example/v1', model: 'decision' }

function deferredDecision() {
  let resolve, reject
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

for (const outcome of [true, false, 'error']) {
  test('语义判断结束后才决定是否派发下一轮：' + outcome, async () => {
    const store = fakeStore(emptyState())
    const room = createRoom(store.state, { name: '语义决策' })
    const a = addBot(store, room, '甲', 'a')
    addBot(store, room, '乙', 'b')
    updateRoom(store.state, { roomId: room.id, rules: { decisionModel: decisionConfig } })
    const deferred = deferredDecision()
    const called = []
    const speaker = createSpeaker({
      store,
      judge: () => deferred.promise,
      runner: { async say(bot) { called.push(bot.name); return { text: '收到' } } },
    })
    const message = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '@乙 核对金额' })
    speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
    await nextTick()
    assert.equal(speaker.isBusy(room.id), true)
    assert.deepEqual(called, [])
    if (outcome === 'error') deferred.reject(new Error('provider offline'))
    else deferred.resolve(outcome)
    await nextTick()
    await settle(store)
    assert.deepEqual(called, outcome === true ? [] : ['乙'])
    const notices = room.messages.filter((row) => row.status === 'notice')
    if (outcome === true) {
      assert.match(notices[0].text, /决策模型判断.*@我/)
      const followup = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '@乙 再问一次' })
      speaker.afterHumanMessage({ roomId: room.id, messageId: followup.id })
      await nextTick()
      assert.deepEqual(called, [])
      assert.equal(room.messages.filter((row) => row.status === 'notice').length, 1)
    } else assert.equal(notices.length, 0)
  })
}

test('人发言会让正在等待的旧语义判断失效', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '语义决策' })
  const a = addBot(store, room, '甲', 'a')
  addBot(store, room, '乙', 'b')
  updateRoom(store.state, { roomId: room.id, rules: { decisionModel: decisionConfig } })
  const deferred = deferredDecision()
  const called = []
  let signal
  const speaker = createSpeaker({
    store,
    judge: (args) => { signal = args.signal; return deferred.promise },
    runner: { async say(bot) { called.push(bot.name); return { text: '收到' } } },
  })
  const automatic = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '@乙 上一件事' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: automatic.id })
  await nextTick()
  const queued = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '@乙 仍是上一件事' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: queued.id })
  const human = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: '@甲 开始新话题' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: human.id })
  assert.equal(signal.aborted, true)
  deferred.resolve(true)
  await settle(store)
  assert.deepEqual(called, ['甲'])
  assert.equal(room.messages.some((row) => row.status === 'notice'), false)
})

test('回复正文中的自动接力也先判断是否需要房主确认', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '接力决策' })
  addBot(store, room, '甲', 'a')
  addBot(store, room, '乙', 'b')
  updateRoom(store.state, { roomId: room.id, rules: { decisionModel: decisionConfig } })
  const called = []
  const speaker = createSpeaker({
    store,
    judge: async ({ message }) => {
      assert.match(message.text, /@乙/)
      return true
    },
    runner: { async say(bot) { called.push(bot.name); return { text: '@乙 等房主确认方案' } } },
  })
  const message = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: '@甲 开始' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
  await settle(store)
  assert.deepEqual(called, ['甲'])
  assert.match(room.messages.at(-1).text, /决策模型判断.*@我/)
})

test('已停止回合的迟到回复不会抢占新回合的语义决策', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '停止旧回合' })
  addBot(store, room, '甲', 'a')
  addBot(store, room, '乙', 'b')
  addBot(store, room, '丙', 'c')
  updateRoom(store.state, { roomId: room.id, rules: { decisionModel: decisionConfig } })
  const oldTurn = deferredDecision()
  const newDecision = deferredDecision()
  const judgments = []
  const called = []
  const speaker = createSpeaker({
    store,
    judge: ({ message }) => { judgments.push(message.text); return newDecision.promise },
    runner: { async say(bot) {
      called.push(bot.name)
      if (bot.name === '甲') return oldTurn.promise
      return { text: bot.name === '乙' ? '@丙 新回合接力' : '接到新回合' }
    } },
  })
  const send = (text) => {
    const message = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text })
    speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
  }
  send('@甲 开始')
  assert.deepEqual(called, ['甲'])
  speaker.stop(room.id)
  send('@乙 重新开始')
  await nextTick()
  assert.deepEqual(judgments, ['@丙 新回合接力'])
  oldTurn.resolve({ text: '@丙 迟到的旧回复' })
  await nextTick()
  assert.deepEqual(judgments, ['@丙 新回合接力'])
  newDecision.resolve(false)
  await settle(store)
  assert.deepEqual(called, ['甲', '乙', '丙'])
})

test('决策模型只接收当前讨论并严格读取布尔字段', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '模型协议', topic: '确认范围' })
  const a = addBot(store, room, '甲', 'a')
  postMessage(store.state, { roomId: room.id, authorId: a.id, text: '旧话题标记' })
  postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: '新话题' })
  const message = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '当前任务' })
  postMessage(store.state, { roomId: room.id, authorId: a.id, text: '后续消息标记' })
  const config = { ...decisionConfig, apiKey: 'test-key' }
  const response = (content) => Response.json({ choices: [{ message: { content } }] })
  const decision = await judgeDiscussion({ config, room, message, fetchImpl: async (url, init) => {
    assert.equal(url, 'https://model.example/v1/chat/completions')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.authorization, 'Bearer test-key')
    const input = JSON.parse(init.body).messages[1].content
    assert.match(input, /确认范围[\s\S]*新话题[\s\S]*当前任务/)
    assert.doesNotMatch(input, /旧话题标记|后续消息标记/)
    return response('{"notifyOwner":false}')
  } })
  assert.equal(decision, false)
  await assert.rejects(judgeDiscussion({ config, room, message, fetchImpl: async () => response('无需通知房主') }), /invalid_response/)
})

for (const targetKind of ['local', 'lan', 'human']) {
  test('明确点名优先于主持人与全员规则：' + targetKind, async () => {
    const state = emptyState()
    const room = createRoom(state, { name: '点名' })
    const store = fakeStore(state)
    const chair = addBot(store, room, '主持人', 'chair')
    const target = targetKind === 'local' ? addBot(store, room, '目标', 'target') :
      addMember(state, { roomId: room.id, member: {
        id: 'target', name: '目标', kind: targetKind === 'human' ? 'human' : 'bot',
        owner: targetKind === 'lan' ? 'peer' : 'local', origin: { kind: targetKind === 'lan' ? 'lan' : 'local' },
      } })
    updateRoom(state, { roomId: room.id, rules: { chairId: chair.id, roundRobin: true } })
    const called = []
    const speaker = createSpeaker({ store,
      runner: { async say(bot) { called.push(bot.name); return { text: '收到' } } },
      dispatchRemote: async ({ member }) => { called.push(member.name); return { text: '收到' } },
    })
    const message = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@目标 在吗' })
    speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
    await settle(store)
    assert.deepEqual(called, targetKind === 'human' ? [] : ['目标'])
  })
}

for (const remote of [false, true]) {
  test(`${remote ? 'LAN' : '本机'} 回复超过建议字数及 8000 字：正文和结尾完整保留`, async () => {
    const state = emptyState()
    const room = createRoom(state, { name: '长文' })
    const store = fakeStore(state)
    const bot = remote
      ? addMember(state, { roomId: room.id, member: {
          id: 'remote_long', name: '后端', kind: 'bot', owner: 'peer', origin: { kind: 'lan', peer: 'peer' },
        } })
      : addBot(store, room, '后端', 'bot_long')
    updateRoom(state, { roomId: room.id, rules: { maxChars: 120 } })
    const long = '结论：可以。\n' + '细节'.repeat(5000) + '\n验证通过，下一步：完整交接。✅'
    const speaker = createSpeaker({
      store,
      runner: { async say() { return { text: long } } },
      dispatchRemote: async () => ({ text: long }),
    })
    await speaker.runRound({ roomId: room.id })
    const posted = state.rooms[0].messages.find((message) => message.authorId === bot.id)
    assert.equal(posted.text, long)
    assert.doesNotMatch(posted.text, /已截断/)
    const facts = speaker.buildFacts({ room, bot, at: 'mention' })
    for (const compactMembers of [false, true]) {
      const prompt = speaker.promptFromFacts(facts, { compactMembers })
      assert.match(prompt, /建议控制在 120 字左右，内容完整优先/)
      assert.doesNotMatch(prompt, /务必压缩|不超过 120 字/)
    }
  })
}

test('同一条人消息重复进来，只驱动同一个 agent 一轮', async () => {
  const state = emptyState()
  const room = createRoom(state, { name: '去重' })
  const store = fakeStore(state)
  addBot(store, room, '后端', 'bot_dup')
  updateRoom(state, { roomId: room.id, rules: { roundRobin: true } })
  const called = []
  const speaker = createSpeaker({ store, runner: { async say(bot) { called.push(bot.name); return { text: '收到' } } } })
  const message = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '在吗' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
  speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
  await settle(store)
  assert.deepEqual(called, ['后端'])
})

test('提示词：远程派发按收件人视角标「本机」，并要求先执行再回复', () => {
  const state = emptyState()
  const room = createRoom(state, { name: '视角' })
  const store = fakeStore(state)
  addBot(store, room, '本机agent', 'b_local')
  addMember(state, {
    roomId: room.id,
    member: { id: 'm_remote', kind: 'bot', name: '远程agent', role: '前端', botId: 'b_remote', origin: { kind: 'lan', peer: 'peer-1', machine: 'hm' } },
  })
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  const prompt = speaker.buildPrompt({
    room: state.rooms[0],
    bot: { id: 'm_remote', name: '远程agent' },
    at: 'mention',
    viewerPeer: 'peer-1',
  })
  assert.match(prompt, /远程agent（agent，前端，本机（你这台机器）/)
  assert.match(prompt, /本机agent（agent，宿主那台机器/)
  assert.match(prompt, /先动手|要处理的原文/)
})

test('提示词只带自己上次发言之后的记录，不带整间房的历史', () => {
  const state = emptyState()
  const room = createRoom(state, { name: '裁剪' })
  const store = fakeStore(state)
  const bot = addBot(store, room, '后端', 'b_clip')
  postMessage(state, { roomId: room.id, authorId: state.self.id, text: '很早以前的一句话' })
  postMessage(state, { roomId: room.id, authorId: bot.id, text: '我上次的答复' })
  postMessage(state, { roomId: room.id, authorId: state.self.id, text: '交给你的新任务' })
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  const prompt = speaker.buildPrompt({ room: state.rooms[0], bot: { id: bot.id, name: '后端' }, at: 'mention' })
  assert.match(prompt, /交给你的新任务/)
  assert.doesNotMatch(prompt, /很早以前的一句话/)
})

test('派发只传事实，由执行方自己拼提示词（加入方视角正确）', () => {
  const state = emptyState()
  const room = createRoom(state, { name: '事实' })
  const store = fakeStore(state)
  addBot(store, room, '宿主agent', 'b_host')
  addMember(state, {
    roomId: room.id,
    member: { id: 'm_peer', kind: 'bot', name: '对方agent', role: '前端', botId: 'b_peer', origin: { kind: 'lan', peer: 'peer-1', machine: 'hm' } },
  })
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  const facts = speaker.buildFacts({ room: state.rooms[0], bot: { id: 'm_peer', name: '对方agent', role: '前端' }, at: 'mention' })
  const own = speaker.promptFromFacts(facts, { selfKey: 'peer-1' })
  assert.match(own, /对方agent（agent，前端，本机（你这台机器）/)
  assert.match(own, /宿主agent（agent，宿主那台机器/)
  const hostView = speaker.promptFromFacts(facts, { selfKey: 'host' })
  assert.match(hostView, /宿主agent（agent，本机/)
})
/**
 * 流式草稿不能每次 delta 都 commit。
 *
 * commit 会排一次「整份 state.json 全量写盘」，而一次回复的流式 delta 是几百个、
 * 每 250ms 至少推一次 —— 走 commit 就是几秒钟里反复重写同一个文件（屋里 4000 条 × N 间屋）。
 * 草稿本来也不该落盘，所以它只改内存 + notify（叫醒界面），不 commit。
 */
test('流式草稿只 notify 不 commit：一次回复不该反复重写 state.json', async () => {
  const state = emptyState()
  let commits = 0
  let notifies = 0
  const store = {
    state,
    commit(mutate) {
      commits += 1
      const result = mutate(state)
      state.revision += 1
      return result
    },
    notify() {
      notifies += 1
      state.revision += 1
    },
    inspect(read) {
      return read(state)
    },
  }
  const room = createRoom(state, { name: '流式草稿' })
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  speaker.beginStream('sess-stream', '阿甲', room.id)
  // 20 次 delta，间隔 40ms：跨过 250ms 的节流窗口，真的会推好几次
  for (let i = 0; i < 20; i += 1) {
    speaker.pushStream('sess-stream', '字')
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  speaker.endStream('sess-stream')

  assert.ok(notifies >= 2, `推草稿要叫醒界面，实际只 notify 了 ${notifies} 次`)
  assert.equal(commits, 0, `推草稿不该 commit（那会排一次全量写盘），实际 ${commits} 次`)
})

/**
 * 同一个 agent 对同一件事只答一遍。
 *
 * agent 在回合里用房间工具发了一句 @B，它自己的回复里又 @ 了 B —— 前者进 pending，
 * 后者在本轮里直接接力。两处都派发的话，B 会把同一件事答两遍（还各占一次预算）。
 * 收尾 drain 必须知道「这一轮谁已经说过了」。
 */
test('回合内工具 @ 了 B、回复里又 @ 了 B：B 只说一次', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '联调' })
  const a = addBot(store, room, '阿甲', 'bot_a')
  addBot(store, room, '阿乙', 'bot_b')
  const seen = []
  let speaker = null
  const runner = {
    async say(bot) {
      seen.push(bot.name)
      if (bot.name === '阿甲') {
        // 模拟「回合内用房间工具发了一句 @阿乙」
        const posted = postMessage(store.state, { roomId: room.id, authorId: a.id, text: '@阿乙 你来' })
        speaker.afterHumanMessage({ roomId: room.id, messageId: posted.id })
        return { text: '@阿乙 我也叫你一声' }
      }
      return { text: '收到' }
    },
  }
  speaker = createSpeaker({ store, runner })
  const message = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: '@阿甲 开始' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
  await settle(store)
  assert.deepEqual(seen, ['阿甲', '阿乙'], `阿乙不该被派发两次，实际 ${JSON.stringify(seen)}`)
})

/**
 * 点过「停下」之后，旧回合才跑完 —— 那句话不属于现在这一轮。
 *
 * 以前只 abort 了等待，回合本身还在跑；跑完照样 complete 落库。于是「停了还在说」，
 * 屋子被清空之后又凭空多一句更莫名其妙。判据是本轮 token：不在了就丢掉。
 */
test('「停下」之后旧回合跑完的回复不落进房间', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '联调' })
  addBot(store, room, '阿甲', 'bot_a')
  let release = null
  const runner = {
    say: () => new Promise((resolve) => {
      release = () => resolve({ text: '晚到的这一句' })
    }),
  }
  const speaker = createSpeaker({ store, runner })
  const message = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: '@阿甲 干活' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: message.id })
  await new Promise((resolve) => setTimeout(resolve, 20))

  speaker.stop(room.id)
  release()
  await new Promise((resolve) => setTimeout(resolve, 60))

  assert.ok(
    !store.state.rooms[0].messages.some((row) => row.text.includes('晚到的这一句')),
    '停下之后旧回合的回复不该落库',
  )
  assert.equal(store.state.rooms[0].activity, null, '也不该还挂着「正在发言」')
})

/**
 * 攒着的话太多时不能静默丢。
 *
 * 一轮还在跑时插进来的话会排队（上限 8 条）。以前超了就把最早那条悄悄删掉：
 * 人明明说了，屋里再没人理，看起来像 agent 不理人。现在要在屋里留一句说明。
 */
test('排队溢出：屋里留一条说明，说清刚才那几句没排上', async () => {
  const store = fakeStore(emptyState())
  const room = createRoom(store.state, { name: '联调' })
  addBot(store, room, '阿甲', 'bot_a')
  let release = null
  const runner = {
    say: () => new Promise((resolve) => {
      release = () => resolve({ text: '慢的那一句' })
    }),
  }
  const speaker = createSpeaker({ store, runner })
  const first = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: '@阿甲 第一句' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: first.id })
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 这一轮还在跑，后面 9 句都只能排队（上限 8）
  for (let index = 0; index < 9; index += 1) {
    const queued = postMessage(store.state, { roomId: room.id, authorId: store.state.self.id, text: `插话 ${index}` })
    speaker.afterHumanMessage({ roomId: room.id, messageId: queued.id })
  }

  const notice = store.state.rooms[0].messages.find((row) => row.status === 'notice')
  assert.ok(notice, '排队溢出要留一条说明')
  assert.match(notice.text, /没排上/)

  release()
  await settle(store)
})

/* ---- D3：提示词瘦身与固定信息去重 ---- */

test('提示词：同一会话第二轮不再重复成员表，只留一行「成员与上次相同」', async () => {
  const state = emptyState()
  const room = createRoom(state, { name: '瘦身' })
  const store = fakeStore(state)
  addBot(store, room, '阿甲', 'bot_d3')
  const prompts = []
  const speaker = createSpeaker({
    store,
    runner: { async say(bot, prompt) { prompts.push(prompt); return { text: '收到' } } },
  })
  const first = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@阿甲 第一句' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: first.id })
  await settle(store)
  assert.match(prompts[0], /成员（谁在哪台机器）：/, '第一次要发全量成员表')

  const second = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@阿甲 第二句' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: second.id })
  await settle(store)
  assert.equal(prompts.length, 2)
  assert.doesNotMatch(prompts[1], /成员（谁在哪台机器）：/, '第二轮不该再贴一遍成员表')
  assert.match(prompts[1], /成员与上次相同/)
})

test('提示词：成员表变了，下一轮要重新发全量', async () => {
  const state = emptyState()
  const room = createRoom(state, { name: '变化' })
  const store = fakeStore(state)
  const a = addBot(store, room, '阿甲', 'bot_a3')
  const prompts = []
  const speaker = createSpeaker({
    store,
    runner: { async say(bot, prompt) { prompts.push(prompt); return { text: '收到' } } },
  })
  const first = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@阿甲 一' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: first.id })
  await settle(store)

  addBot(store, room, '阿乙', 'bot_b3')
  const third = postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@阿甲 二' })
  speaker.afterHumanMessage({ roomId: room.id, messageId: third.id })
  await settle(store)
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /成员（谁在哪台机器）：/, '成员变了就要重新发')
  assert.match(prompts[1], /阿乙/)
  assert.ok(a)
})

for (const authorKind of ['human', 'bot']) {
  test(`提示词：${authorKind} 被 @ 原文超过建议长度仍完整交接且不重复`, () => {
    const state = emptyState()
    const room = createRoom(state, { name: '长文' })
    const store = fakeStore(state)
    const bot = addBot(store, room, '阿甲', 'bot_long')
    const author = authorKind === 'human' ? state.self : addBot(store, room, '阿乙', 'bot_sender')
    const long = '需'.repeat(authorKind === 'human' ? 6000 : 10000) + '最后一项要求✅'
    const text = '@阿甲 ' + long
    postMessage(state, { roomId: room.id, authorId: author.id, text })
    const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
    const facts = speaker.buildFacts({ room, bot, at: 'mention' })
    assert.equal(facts.waiting.text, text)
    for (const compactMembers of [false, true]) {
      const prompt = speaker.promptFromFacts(facts, { selfKey: 'host', compactMembers })
      assert.ok(prompt.includes(long), '当前交接原文必须完整出现在提示词里')
      assert.equal(prompt.split('最后一项要求✅').length - 1, 1, '不要在最近对话里重复附上原文')
    }
  })
}

test('提示词：交接任务需要继续执行，最终结果由房间自动发送', () => {
  const state = emptyState()
  const room = createRoom(state, { name: '不汇报' })
  const store = fakeStore(state)
  const bot = addBot(store, room, '阿甲', 'bot_recap')
  postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@阿甲 看下这条' })
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  const facts = speaker.buildFacts({ room: state.rooms[0], bot: { id: bot.id, name: '阿甲' }, at: 'mention' })
  for (const compactMembers of [false, true]) {
    const prompt = speaker.promptFromFacts(facts, { selfKey: 'host', compactMembers })
    assert.match(prompt, /不要把「已回复」/, '两种格式都要说清别再汇报一次')
    assert.match(prompt, /正文本身会被当作一条消息发进房间/, '要说清为什么会重复')
    assert.match(prompt, /先动手，在本轮用可用工具逐项完成并验证/)
    assert.match(prompt, /发出消息或收到回复后，继续处理剩余的核对和验证/)
    assert.match(prompt, /只有需要明确交付或遇到实际阻塞时才 @ 其他成员/)
    assert.match(prompt, /不能以「我会核对」之类的计划结束本轮/)
    assert.match(prompt, /最终答复只写新增结果、验证证据或阻塞原因/)
    assert.match(prompt, /最终答复会自动发到房间/)
    assert.doesNotMatch(prompt, /结果用 chatroom 工具发回房间/)
  }
})

test('提示词：没写主题时不硬塞一句写死的目标', () => {
  const state = emptyState()
  const room = createRoom(state, { name: '无主题' })
  const store = fakeStore(state)
  const bot = addBot(store, room, '阿甲', 'bot_topic')
  const speaker = createSpeaker({ store, runner: { async say() { return { text: '' } } } })
  postMessage(state, { roomId: room.id, authorId: state.self.id, text: '@阿甲 在吗' })
  const facts = speaker.buildFacts({ room: state.rooms[0], bot: { id: bot.id, name: '阿甲' }, at: 'mention' })
  const prompt = speaker.promptFromFacts(facts, { selfKey: 'host' })
  assert.doesNotMatch(prompt, /目标是把两边的代码改完、功能跑通/, '不该再写死目标')
  assert.doesNotMatch(prompt, /本屋主题：/)

  updateRoom(state, { roomId: room.id, topic: '核对退货率' })
  const facts2 = speaker.buildFacts({ room: state.rooms[0], bot: { id: bot.id, name: '阿甲' }, at: 'mention' })
  assert.match(speaker.promptFromFacts(facts2, { selfKey: 'host' }), /本屋主题：核对退货率/)
})
