import { randomUUID } from 'node:crypto'

/**
 * Bot 回合驱动：把「某个 agent 说一句话」变成一个可等待的函数。
 *
 * 走的是 DSH 自己的原生会话，不是另起一个模型调用：
 *   1. 拿到（或建出）这个 Bot 的原生 Session 对应的 Agent；
 *   2. `agent.followup(createUserMessage(...))` 把房间里的上下文作为一条用户消息递进去；
 *   3. `agent.whenIdle()` 等这一轮跑完；
 *   4. 从会话持久化里读回最后一条 assistant 消息的文本。
 *
 * 这么做换来两件事：每个 Bot 的记忆天然就是它自己的会话历史（关掉 DSH 也在），
 * 以及消息、用量、审批都还归 DSH 自己管——插件不绕过宿主的权限模型。
 */

/**
 * 用户消息的形状与 @deepseek-ai/dsh-llm 的 createUserMessage 完全一致：
 *   { id, role:'user', content:[{type:'text',text}], source }
 * 自己拼而不 import 那个包，理由同 plugin.js 里的信封校验：插件必须自包含。
 */
function userMessage({ content, source }) {
  return { id: randomUUID(), role: 'user', content, source }
}

const textOf = (event) =>
  event?.data?.message?.content
    ?.filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim() ?? ''

const replyOf = (events) =>
  events
    .filter((event) => event.type === 'assistant/message' && !event?.data?.interrupted && textOf(event))
    .at(-1) ?? null

const fail = (code, message) => {
  throw Object.assign(new Error(message ?? code), { code })
}

export function createBotRunner(ctx, { log = () => {} } = {}) {
  /** sessionId → agent：同一进程里复用，避免每次都 resume。 */
  const agents = new Map()
  /** sessionId → 最近一次真正发进房间的那条回复的消息 id，用来分辨「这一轮到底有没有新话」。 */
  const posted = new Map()
  /** sessionId → 正在建/恢复这个 agent 的 Promise：并发首次调用不该各建一份会话。 */
  const pendingAgents = new Map()
  /** sessionId → 串行锁：同一个会话同一时刻只递一句话，否则两句会挤进同一轮。 */
  const locks = new Map()

  const idOf = (reply) => reply?.data?.message?.id ?? null

  // 建会话、挂 preset 必须走 root 上下文：走插件自己的 fiber 时 preset 的激活审计
  // 会失败（隔离域不同），会话建出来能用但没有工具。
  // DSH 0.3 / Cordis 4 removed ctx.root (reading it throws in a plugin context).
  // Plain JS can reach the root context through the shared symbol.
  const ROOT = Symbol.for('cordis.root')
  const rootCtx = () => ctx[ROOT] ?? ctx

  function requireService(key) {
    const root = rootCtx()
    const service = root.get?.(key) ?? root[key] ?? ctx.get?.(key) ?? ctx[key]
    if (!service) fail(`${key}_unavailable`, `DSH 服务 ${key} 不可用，无法让 agent 发言。`)
    return service
  }

  function modelSelection() {
    const service = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel
    try {
      const selection = service?.currentSelection?.()
      if (selection && typeof selection === 'object') return selection
    } catch (error) {
      log('model-selection-failed', error)
    }
    return {}
  }

  /**
   * 把新建的会话挂到它目录所属的工作区。
   *
   * 侧边栏的分组存在 workspace 记录的 sessionIds 上，不是会话头的字段：
   * 网页端每打开一个会话都会挂一次，而 `agents.create` 不会自己走这一步，
   * 于是会话的 cwd 明明是对的，侧边栏里却留在「未分组」。
   */
  async function attachToWorkspace(sessionId, directory) {
    if (!directory) return
    let registry
    try {
      registry = rootCtx().get?.('workspaceRegistry')
    } catch (error) {
      log('workspace_registry_unavailable', error)
      return
    }
    if (!registry || typeof registry.resolveByPath !== 'function') return
    try {
      const workspace = (await registry.resolveByPath(directory)) ?? (await registry.create(directory))
      await workspace.attachSession(sessionId)
    } catch (error) {
      // 分组只是侧边栏归类，失败不该让这一轮发言失败。
      log('workspace_attach_failed', { sessionId, directory, error })
    }
  }

  async function ensureAgent(bot) {
    const live = agents.get(bot.sessionId)
    if (live) return live
    // 同一个会话被两处同时首次使用（同一 agent 在两个房间被 @）：只建一次，
    // 否则两边各 resume/create 一遍，会话落盘可能互相踩。
    const inflight = pendingAgents.get(bot.sessionId)
    if (inflight) return inflight
    const task = ensureAgentOnce(bot)
    pendingAgents.set(bot.sessionId, task)
    try {
      return await task
    } finally {
      pendingAgents.delete(bot.sessionId)
    }
  }

  async function ensureAgentOnce(bot) {
    const registry = requireService('agents')
    const already = registry.get?.(bot.sessionId)
    if (already) {
      agents.set(bot.sessionId, already)
      return already
    }
    const selection = modelSelection()
    const agentOptions = {}
    if (selection.provider) agentOptions.provider = selection.provider
    if (selection.model) agentOptions.model = selection.model
    if (Number.isSafeInteger(selection.maxTokens)) agentOptions.maxTokens = selection.maxTokens
    const meta = { cwd: bot.cwd || defaultCwd() }
    // 只给 cwd 不够：工具（终端、文件、检索）和系统提示都在 agent preset 里，
    // 不挂 preset 的会话能说话、但没有任何工具，就会回「没有可用的命令执行能力」。
    let setup
    const presets = rootCtx().get?.('agentPresets') ?? rootCtx().agentPresets
    if (presets && typeof presets.resolve === 'function') {
      try {
        const resolved = await presets.resolve()
        if (resolved?.broken) {
          // 解析失败时照旧建会话，会得到一个「能说话但没有工具」的 agent：
          // 它在屋里回的每一句都是「我没有执行能力」，人还以为是自己机器坏了。
          const why = typeof resolved.broken === 'string' ? resolved.broken : (resolved.broken?.message ?? '原因不明')
          fail('preset_unavailable', 'agent preset 没能加载：' + String(why).slice(0, 160))
        }
        if (resolved?.id) {
          meta.agentPreset = resolved.id
          setup = async (agentCtx) => {
            await presets.mount(agentCtx, resolved.id)
          }
        }
      } catch (error) {
        if (error?.code === 'preset_unavailable') throw error
        log('preset_resolve_failed', error)
        fail('preset_unavailable', 'agent preset 没能加载：' + String(error?.message ?? error).slice(0, 160))
      }
    }
    let agent
    try {
      const handle = await registry.resume({ resumeSessionId: bot.sessionId, agentOptions })
      agent = handle.agent ?? handle
    } catch (error) {
      /**
       * 只有「这个会话确实不存在」才该新建一个同 id 的。
       *
       * 以前任何错误都回落 create：模型服务没配好、权限不足、磁盘忙这些临时错误也会走到
       * 那一步，而 create 会拿同一个 sessionId 再建一份 —— 对一份还在的会话来说，那是
       * 两份记忆互相覆盖，比这一轮失败糟得多。
       */
      if (!isMissingSession(error)) {
        log('resume-failed', { sessionId: bot.sessionId, error })
        fail('resume_failed', '这个 agent 的会话没能恢复：' + String(error?.message ?? error).slice(0, 160))
      }
      log('resume-missed', error)
      // 外部成员代表的是一个已存在的会话；找不到就不能凭空造一个同 id 的，
      // 那会变成两份记忆。让调用方看到明确的原因。
      if (bot.external === true) fail('session_unavailable', '这个成员对应的会话当前不在本机，无法发言。')
      const handle = await registry.create({ sessionId: bot.sessionId, meta, agentOptions, setup })
      agent = handle.agent ?? handle
      await attachToWorkspace(bot.sessionId, meta.cwd)
    }
    agents.set(bot.sessionId, agent)
    return agent
  }

  /**
   * 这个错误是不是「会话不存在」。
   *
   * 认错误码与文案里那几种写法：新建 agent 时 resume 必然失败（磁盘上还没有它的日志），
   * 这条路径一天要走上百次，认漏了的后果是「新建 agent 直接报错」。
   * 反过来的代价更大（把临时错误当不存在，就会覆盖一份真会话），所以宁可只认这几种。
   */
  function isMissingSession(error) {
    const code = String(error?.code ?? '')
    if (/^(session_)?not[_-]?found$/i.test(code) || code === 'ENOENT') return true
    if (code === 'session_unavailable') return true
    return /no such (session|file)|session .*not found|找不到.*会话/i.test(String(error?.message ?? ''))
  }

  function defaultCwd() {
    const directory = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
    try {
      if (directory?.defaultDirectory) return directory.defaultDirectory
    } catch {
      /* 取不到就退回进程目录 */
    }
    return process.cwd()
  }

  /**
   * 读这个会话的事件。
   *
   * `fromSeq` 是这一轮的起点（进这次回合之前会话有多少事件）：只读之后的部分就够了 ——
   * 会话越聊越长，每轮都从 0 读一遍，开销是随历史线性涨的（几百轮的会话读一次要几百毫秒）。
   * 基线（上一次真正发进房间的那句）另有 baselineOf() 拿一次全量，只发生在进程内第一次。
   */
  async function readReply(sessionId, fromSeq = 0) {
    const persistence = requireService('sessionPersistence')
    const handle = await persistence.open(sessionId, 'read')
    try {
      const { events } = await handle.read(fromSeq, undefined, {})
      return { reply: replyOf(events ?? []), events: events ?? [] }
    } finally {
      await handle.close?.()
    }
  }

  /**
   * 这个会话里「上一次真正发进房间的那句话」是谁。
   *
   * 读回的最后一句未必属于这一轮：用户点了「停下这一轮」、或者模型这一轮只调了工具
   * 没出文本时，会话里没有新台词，`replyOf` 拿到的还是上一轮那句。不知道基线的话，
   * 那句旧台词就会被当成新话再发一遍——房间里凭空多出一条重复消息，还白占一次发言预算。
   */
  async function baselineOf(sessionId) {
    if (posted.has(sessionId)) return posted.get(sessionId)
    // 第一次接上这个会话（含进程重启后）：先把已有的最后一句记成基线。
    let id = null
    try {
      id = idOf((await readReply(sessionId)).reply)
    } catch (error) {
      // 新建的会话还没有落盘文件：本来就没有上一句。
      log('reply_baseline_missed', error)
    }
    posted.set(sessionId, id)
    return id
  }

  /**
   * 让一个 Bot 说一句话。
   * @returns {Promise<{text: string, sessionId: string}>}
   */
  async function say(bot, prompt, options = {}) {
    return withSessionLock(bot.sessionId, () => sayOnce(bot, prompt, options))
  }

  /**
   * 同一个会话一次只跑一句话。
   *
   * 同一个 agent 可以在两间屋里被同时 @ —— 两边各自 followup，两句会挤进同一轮，
   * 而 say 读回来的「最后一条 assistant 消息」两边会拿到同一句：一个房间看到的是
   * 另一个房间的回答。串行之后，第二句等第一句收尾再递。
   */
  function withSessionLock(sessionId, run) {
    const previous = locks.get(sessionId) ?? Promise.resolve()
    const next = previous.then(run, run)
    const guard = next.catch(() => {})
    locks.set(sessionId, guard)
    guard.then(() => {
      if (locks.get(sessionId) === guard) locks.delete(sessionId)
    })
    return next
  }

  async function sayOnce(bot, prompt, { signal } = {}) {
    const agent = await ensureAgent(bot)
    // 外部成员背后是用户正在用的那个会话，它可能还在跑自己的回合。
    // 先等它闲下来再递话 —— 否则那句「轮到你」会被塞进正在进行的回合里，
    // 跑完读回来的其实是这一轮原本的回答，而不是对房间那句话的回应。
    // 递话之前必须先确认这个会话空闲：它还在跑的时候 followup，那句话会被塞进正在进行的回合，
    // 读回来的其实是那一轮原本的回答。外部成员（用户正在用的会话）一直是这样；
    // 插件自己驱动的 agent 也一样 —— 点过「停下」之后它的回合可能还在跑。
    if (agent.status === 'running' && typeof agent.whenIdle === 'function') {
      await agent.whenIdle(signal)
    }
    const baseline = await baselineOf(bot.sessionId)
    const message = userMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'dsh-chatroom', botId: bot.id, sessionId: bot.sessionId },
    })
    const before = agent.session?.seq ?? 0
    if (typeof agent.followup === 'function') agent.followup(message)
    else if (typeof agent.prompt === 'function') agent.prompt(message)
    else fail('agent_drive_unsupported', '这个 DSH 版本的 Agent 没有 followup/prompt，无法驱动发言。')

    if (typeof agent.whenIdle === 'function') await agent.whenIdle(signal)
    else await waitStatus(agent, signal)

    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    await sessions?.flush?.(agent.session)

    const { reply } = await readReply(bot.sessionId, before)
    const text = textOf(reply)
    if (!text) {
      const after = agent.session?.seq ?? 0
      fail('empty_reply', after === before ? '模型这一轮没有产生任何事件。' : '这一轮没有可用的文本回复。')
    }
    const replyId = idOf(reply)
    if (replyId !== null && replyId === baseline) {
      fail('empty_reply', '这一轮没有新的话（被中断或只做了工具调用），不把上一句再发一遍。')
    }
    posted.set(bot.sessionId, replyId)
    return { text, sessionId: bot.sessionId }
  }

  async function waitStatus(agent, signal) {
    for (let i = 0; i < 600; i += 1) {
      if (signal?.aborted) fail('cancelled')
      if (agent.status !== 'running') return
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    fail('turn_timeout')
  }

  return { say, ensureAgent, readReply }
}
