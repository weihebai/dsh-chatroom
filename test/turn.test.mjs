import assert from 'node:assert/strict'
import test from 'node:test'
import { createBotRunner } from '../src/host/turn.js'

/**
 * Bot 回合的驱动本身（`turn.js`）。
 *
 * 这一层以前没有专门的用例：它埋在「发一句话 → agent 回一句」的端到端里，而端到端的
 * 假模型是瞬时返回的 —— 「会话还在跑的时候不能往里塞话」「同一个会话不能同时跑两轮」
 * 这两种只有真模型才会撞上的事，在那儿永远测不出来。
 *
 * 这里用一个能被测试按住/放开的假 agent 来钉它们。
 */

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

/** 一个可以手动控制的假 agent：followup 之后进入 running，由测试决定什么时候收尾。 */
function makeAgent({ autoFinish = true, replyDelay = 20 } = {}) {
  const events = []
  const state = { running: false, followups: [], concurrent: 0, maxConcurrent: 0, waiters: [] }

  const finish = () => {
    state.concurrent -= 1
    state.running = false
    const waiters = state.waiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  const agent = {
    session: { id: 'sess-turn', seq: 0 },
    get status() {
      return state.running ? 'running' : 'idle'
    },
    followup(message) {
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      state.followups.push(text)
      state.running = true
      state.concurrent += 1
      state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent)
      const push = () => {
        events.push({
          seq: events.length + 1,
          type: 'assistant/message',
          data: {
            interrupted: false,
            message: {
              id: `a${events.length + 1}`,
              role: 'assistant',
              content: [{ type: 'text', text: `回：${text}` }],
            },
          },
        })
        agent.session.seq = events.length
        finish()
      }
      if (autoFinish) setTimeout(push, replyDelay)
      else state.release = push
    },
    whenIdle() {
      if (!state.running) return Promise.resolve()
      return new Promise((resolve) => state.waiters.push(resolve))
    },
  }
  return { agent, events, state, finish }
}

function makeCtx(agent, events, counters = {}) {
  const services = {
    agents: {
      get: () => undefined,
      resume: async () => {
        counters.resume = (counters.resume ?? 0) + 1
        await tick(5)
        return { agent }
      },
      create: async () => {
        counters.create = (counters.create ?? 0) + 1
        return { agent }
      },
    },
    sessions: { flush: async () => {} },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({ events }),
        close: async () => {},
      }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    workingDirectory: { defaultDirectory: process.cwd() },
  }
  const ctx = { get: (key) => services[key] }
  ctx.root = ctx
  return ctx
}

test('会话还在跑的时候不递话：先等它闲下来', async () => {
  const { agent, events, state } = makeAgent({ autoFinish: false })
  const runner = createBotRunner(makeCtx(agent, events))
  // 先让它进入 running（模拟「上一次的回合还没收尾」，例如用户点过「停下」但模型还在跑）
  agent.followup({ content: [{ type: 'text', text: '旧的一轮' }] })
  await tick(10)
  assert.equal(agent.status, 'running')

  const saying = runner.say({ id: 'm_a', sessionId: 'sess-turn', name: '阿甲' }, '新的这一句')
  await tick(30)
  assert.deepEqual(state.followups, ['旧的一轮'], '上一轮没结束时不该把新的一句塞进去')

  // 放行第一轮：新的这一句这时才该真的递进去，然后再放行它。
  state.release()
  await tick(30)
  assert.deepEqual(state.followups, ['旧的一轮', '新的这一句'])
  state.release()
  await saying
})

test('同一个会话不会同时跑两句：第二句等第一句收尾', async () => {
  const { agent, events, state } = makeAgent({ autoFinish: true, replyDelay: 40 })
  const runner = createBotRunner(makeCtx(agent, events))
  const bot = { id: 'm_a', sessionId: 'sess-turn', name: '阿甲' }

  const [first, second] = await Promise.all([
    runner.say(bot, '第一句'),
    runner.say(bot, '第二句'),
  ])

  assert.equal(state.maxConcurrent, 1, '同一个会话同一时刻只能有一轮在跑')
  assert.deepEqual(state.followups, ['第一句', '第二句'], '顺序要保住')
  // 两边各自拿到自己那一轮的回答，不能读到同一句
  assert.match(first.text, /第一句/)
  assert.match(second.text, /第二句/)
})

test('并发首次使用时只建一次会话', async () => {
  const { agent, events } = makeAgent({ autoFinish: true, replyDelay: 5 })
  const counters = {}
  const runner = createBotRunner(makeCtx(agent, events, counters))
  const bot = { id: 'm_a', sessionId: 'sess-turn', name: '阿甲' }

  await Promise.all([runner.say(bot, '一'), runner.say(bot, '二')])
  assert.equal(counters.resume, 1, `会话只该恢复一次，实际 ${counters.resume} 次`)
  assert.equal(counters.create ?? 0, 0)
})
