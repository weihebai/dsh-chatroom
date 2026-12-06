import { autoRoundLimit, botsOf, getMember, getRoom, isExternalMember, isRemoteMember, mentionedBots, postMessage, transcriptOf } from './rooms.js'
import { judgeDiscussion } from './decision.js'

/**
 * 三条发言规则并行存在 —— 这就是它们的调度器。
 *
 * 规则不是三选一，而是三个同时生效的开关：
 *   mention   被 @ 的 agent 一定回（永远开的兜底）
 *   chair     有主持人时，先把话交给主持人；主持人回复里 @ 了谁，就继续接给谁
 *   roundRobin 人发言后，所有 agent 依次各说一句（「让全员说一轮」走的也是这条）
 *
 * 三条同时开会撞车，所以有一个总预算：一条人消息最多引出 rules.maxSpeakers
 * 个 agent 回合，agent 之间接力最多 rules.maxDepth 层。预算烧完就停 ——
 * 这是防止一屋子 agent 互相客套把 token 烧光的唯一闸门。
 *
 * 另外两条硬规矩，都是从真实使用里踩出来的：
 *   · 一轮之内同一个人只说一次。主持人 @ 了 B，全员轮次的队列里也有 B，
 *     B 不该说两句、更不该把预算吃光让排在后面的人永远轮不到。
 *   · 正在发言时人又说了一句，那句不能丢。真实房间里一轮要好几秒，
 *     用户就是在这时候插话的；悄悄吞掉等于「@ 了没有反应」。
 */

const fail = (code, message) => {
  throw Object.assign(new Error(message ?? code), { code })
}

/**
 * 「这一轮是被叫停的」而不是「它回不上来」。
 *
 * 真 turn.js 被 abort 时抛 code: 'cancelled'；远程派发那边可能给 AbortError。
 * 两者都算用户自己按了停 —— 不是这个 agent 的失败，不该在屋里留红色占位。
 */
const isCancelled = (error) => {
  const code = String(error?.code ?? '')
  return code === 'cancelled' || code === 'aborted' || error?.name === 'AbortError'
}

/**
 * 派发出去等对面机器时也得能喊停：本机点「停下这一轮」就不要再等。
 * 宿主那边的 assignment 会在超时后自己收尾，所以这里丢下它不会留下半个回合。
 */
function withAbort(promise, signal) {
  if (!signal) return promise
  const aborted = new Promise((_, reject) => {
    const stop = () => reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
  return Promise.race([promise, aborted])
}

/** 成员在提示词里按哪台机器归组：本机是 'host'，LAN 进来的按来源地址。 */
function machineKeyOf(member) {
  return member.origin?.kind === 'lan' ? member.origin.peer || 'remote' : 'host'
}

export function promptFactsFor({ room, bot, at }) {
  const visible = room.messages.filter((message) => message.status !== 'error' && message.status !== 'notice')
  const waiting = visible.filter((message) => (message.mentions ?? []).includes(bot.id)).at(-1)
  const mineAt = visible.map((message) => message.authorId).lastIndexOf(bot.id)
  // 被 @ 的原文在下面单独完整给出；最近对话里去掉它，免得同一段话一份截断、一份完整地重复两次。
  const tail = visible
    .slice(Math.max(0, mineAt + 1))
    .filter((message) => !waiting || message.id !== waiting.id)
    .slice(-6)
  const transcript = tail
    .map((message, index) => {
      const human = message.authorKind === 'human'
      const body = message.text.length > 200 ? message.text.slice(0, 200) + '…' : message.text
      const origin = message.origin?.kind === 'lan' ? '〔远程〕' : ''
      return '#' + (index + 1) + ' ' + origin + message.authorName + '（' + (human ? '人' : 'agent') + '）：' + body
    })
    .join('\n')
  const mine = visible.filter((message) => message.authorId === bot.id).at(-1)
  // 当前交接原文完整保留；maxChars 只作为回复长度建议。
  const maxChars = Math.max(1, Number(room.rules.maxChars) || 1200)
  // 「这条消息在回应哪条」：人主动 @ 时如果带上了 replyTo（引用某条更早的消息），
  // 被引用那条要**完整**递给模型，而不是靠「最近 6 条」碰运气 —— 这正是
  // 「我 @ 我的 agent 去干上面说过的某件事，结果上下文里没有那件事」的根因。
  // 沿 replyTo 链往回追，最多 4 跳、去重、跳过失败/说明占位，防止环。
  const quoted = []
  {
    const seen = new Set()
    let cursorMessage = waiting ?? visible.at(-1) ?? null
    let hop = 0
    while (cursorMessage && hop < 4) {
      const ref = Number.isSafeInteger(cursorMessage.replyTo) ? cursorMessage.replyTo : null
      if (ref === null) break
      if (seen.has(ref)) break
      seen.add(ref)
      const target = visible.find((message) => message.seq === ref)
      if (!target) break
      quoted.unshift({
        authorName: target.authorName,
        authorKind: target.authorKind,
        origin: target.origin?.kind === 'lan' ? 'lan' : 'local',
        text: target.text,
        seq: target.seq,
      })
      cursorMessage = target
      hop += 1
    }
  }
  return {
    botName: bot.name,
    // 这个 agent 自己那台机器在 members[].machineKey 里叫什么。执行方拿它当 selfKey：
    // 加入方并不知道宿主用哪个值（来源 IP）标记它，用自己的 peerId 去比永远对不上。
    selfKey: machineKeyOf(bot),
    role: bot.role ? String(bot.role).slice(0, 80) : '',
    roomName: room.name,
    topic: room.topic || '',
    maxChars,
    at,
    overLimit: Boolean(mine && mine.text.length > maxChars),
    waiting: waiting ? { id: waiting.id, authorName: waiting.authorName, text: waiting.text } : null,
    quoted,
    members: room.members.map((member) => ({
      name: member.name,
      kind: member.kind === 'human' ? 'human' : 'agent',
      role: member.role ? String(member.role).slice(0, 40) : '',
      machineKey: machineKeyOf(member),
      machine: member.origin?.kind === 'lan' ? member.origin.machine || member.origin.peer || '远程' : '',
    })),
    transcript,
  }
}

/** 固定身份、房间、主题、职责、建议回复长度与成员名单的指纹。 */
export function factsFingerprint(facts) {
  return JSON.stringify({
    botName: facts.botName,
    role: facts.role,
    roomName: facts.roomName,
    topic: facts.topic,
    maxChars: facts.maxChars,
    members: facts.members,
  })
}

/** 第一次见到这份上下文（或成员变化）时发全量固定信息；否则用精简格式。 */
export function promptModeFor(facts, previousFingerprint) {
  const fingerprint = factsFingerprint(facts)
  return { fingerprint, compactMembers: previousFingerprint === fingerprint }
}

export function promptFromFacts(facts, { selfKey = 'host', compactMembers = false } = {}) {
  const memberLine = facts.members
    .map((member) => {
      const kind = member.kind === 'human' ? '人' : 'agent'
      const self = member.machineKey === selfKey
      const where = self
        ? (selfKey === 'host' ? '，本机' : '，本机（你这台机器）')
        : member.machineKey === 'host'
          ? '，宿主那台机器'
          : '，从 LAN 进来（' + (member.machine || '远程') + '）'
      const role = member.role ? '，' + member.role : ''
      return '- ' + member.name + '（' + kind + role + where + '）'
    })
    .join('\n')
  const identity = '你以「' + facts.botName + '」的身份在群聊「' + facts.roomName + '」里协作' +
    (facts.topic ? '，本屋主题：' + facts.topic : '') + '；你在这台机器上干活。'
  const ask = facts.at === 'chair'
    ? '你现在是主持人：一句话点明分歧，给出你的判断，需要谁补就 @ 谁。'
    : facts.at === 'round'
      ? '就上面的话题补一句你的结论或反驳，不要复述别人。'
      : [
          facts.waiting ? '「' + facts.waiting.authorName + '」等你处理（原文见下）。' : '有人等你回复。',
          '如果对方交给你核对、修改或验证的任务，先动手，在本轮用可用工具逐项完成并验证。',
          '途中需要联系其他成员时可以用 chatroom 工具；发出消息或收到回复后，继续处理剩余的核对和验证。',
          '只有需要明确交付或遇到实际阻塞时才 @ 其他成员，避免礼貌性接力；本轮只发一条最终结果。',
          '还有可执行的步骤就继续做，不能以「我会核对」之类的计划结束本轮。遇到实际卡点时，说明已完成的部分、剩余事项和具体原因。',
          '如果已经用 chatroom 工具交接，最终答复只写新增结果、验证证据或阻塞原因，不复述「已发送」「已回复」等工具操作。',
          '最终答复会自动发到房间，请直接写实际结果。',
        ].join('\n')
  // 被引用（这条消息在回应）的那些原文：完整给出，让模型知道「说的是哪件事」。
  const quotedBlock = (facts.quoted && facts.quoted.length)
    ? '被回复的原文（这条消息在回应下面的内容，完整给出）：\n' +
      facts.quoted.map((row) => {
        const who = row.authorName + '（' + (row.authorKind === 'human' ? '人' : 'agent') + '）'
        const origin = row.origin === 'lan' ? '〔远程〕' : ''
        return origin + who + '：' + row.text
      }).join('\n')
    : ''
  const lines = compactMembers
    ? [
        identity,
        '成员与上次相同。',
        '',
        '最近对话：',
        facts.transcript || '（还没有人说话）',
        '',
        quotedBlock,
        ask,
        facts.waiting && facts.at === 'mention' ? '要处理的原文：' + facts.waiting.text : '',
        '回复要求：中文；建议控制在 ' + facts.maxChars + ' 字左右，内容完整优先；只输出这一条消息。',
        '不要把「已回复」「消息已发到房间」「消息落在第几条」这类汇报再写成一条：你这一轮的正文本身会被当作一条消息发进房间，同一个结果说两遍只会刷屏。',
        facts.overLimit ? '（上一条较长，请精简重复说明，保留必要信息。）' : '',
      ]
    : [
        identity,
        facts.role ? '你的职责：' + facts.role : '',
        '',
        '成员（谁在哪台机器）：',
        memberLine,
        '',
        '最近对话：',
        facts.transcript || '（还没有人说话）',
        '',
        quotedBlock,
        ask,
        facts.waiting && facts.at === 'mention' ? '要处理的原文：' + facts.waiting.text : '',
        '回复要求：中文；第一句给结论或进展；写清改了什么、验证结果、下一步或卡点；不要寒暄、不要复述、不要只回「收到」；建议控制在 ' + facts.maxChars + ' 字左右，内容完整优先；只输出这一条消息。',
        '不要把「已回复」「消息已发到房间」「消息落在第几条」这类汇报再写成一条：你这一轮的正文本身会被当作一条消息发进房间，同一个结果说两遍只会刷屏。',
        facts.overLimit ? '（上一条较长，请精简重复说明，保留必要信息。）' : '',
      ]
  return lines.filter((line) => line !== '').join('\n')
}

function buildPrompt({ room, bot, at, viewerPeer = null }) {
  const facts = promptFactsFor({ room, bot, at })
  if (!viewerPeer) return promptFromFacts(facts, { selfKey: 'host' })
  // 兼容旧版加入方：它们没有 facts，只能收整段文本，按收件人视角渲染。
  return promptFromFacts(facts, { selfKey: viewerPeer })
}

export function createSpeaker({ store, runner, dispatchRemote = null, gate = null, log = () => {}, judge = judgeDiscussion }) {
  const running = new Set()
  const aborts = new Map()
  /** roomId → 这一轮的身份。用来分辨「收尾的是我吗」，避免旧回合把新回合收掉。 */
  const epochs = new Map()
  /** 发言中间收到的人消息：不丢，排到这一轮结束后接着处理。 */
  const pending = new Map()
  const PENDING_LIMIT = 8
  /**
   * 连续「由 agent 自己引出」的回合计数（roomId → 次数）。
   *
   * 人发的消息永远清零；agent 用 room 工具发的话才累加。到顶就不再自动开新一轮 ——
   * 没有这道闸，两个 agent 可以互相「收到」「好的」一直转下去，每一圈都是一次真实模型调用。
   */
  /**
   * roomId → (messageId|memberId → 派发时间)。
   * 同一条人消息对同一个 agent 只驱动一轮：重复提交、重试并发、LAN 重投递
   * 都不该让同一个问题被答两遍。
   */
  const dispatched = new Map()
  const DISPATCH_TTL = 60_000
  const autoRounds = new Map()
  /** roomId → 已经为这一串自动讨论发过「请房主拍板」的提醒（人一说话就清）。 */
  const escalated = new Set()
  const reviewing = new Map()

  /** sessionId → 上一次已经发给模型的固定提示词指纹（成员表等）。只在内存，重启后自然全量发一次。 */
  const promptFingerprints = new Map()
  /** sessionId → 正在生成的草稿。只在内存，不落库、不进历史；跑完由正式消息取代。 */
  const streams = new Map()
  /**
   * roomId → 这一刻正在被驱动的 sessionId。
   *
   * 房间工具 ask 要判一件事：调用它的会话，是不是正被这间屋的这一轮驱动着。
   * 如果是，等回复就是等自己 —— 那句「轮到你」只会排进 pending，而当前这一轮又卡在
   * 这次工具调用上，只能靠超时解开（实测最长卡满 180 秒，最后一句话也没有）。
   */
  const driving = new Map()

  function beginStream(sessionId, name, roomId) {
    if (!sessionId) return
    streams.set(sessionId, { roomId, name: name || '', text: '', at: 0 })
  }

  function endStream(sessionId) {
    const live = streams.get(sessionId)
    if (!live) return
    streams.delete(sessionId)
    // 与 pushStream 同一条规矩：activity 只在内存里。commit 会排一次全量写盘，而这份东西
    // 根本不进 state.json（见 state.js 的序列化），走 notify 就够了。
    clearStreaming(live.roomId)
    store.notify()
  }

  /** 把房间上的流式草稿抹掉（还回来的 speaking 等其它字段留着）。 */
  function clearStreaming(roomId) {
    const room = getRoom(store.state, roomId)
    if (!room || !room.activity) return
    const next = { ...room.activity }
    delete next.streaming
    room.activity = Object.keys(next).length ? next : null
  }

  /** 收一个 text-delta：攒着，最多 250ms 往房间推一次，别把长轮询刷爆。 */
  function pushStream(sessionId, text) {
    const live = streams.get(sessionId)
    if (!live || !text) return
    live.text = (live.text + text).slice(-2000)
    const now = Date.now()
    if (now - live.at < 250) return
    live.at = now
    // 草稿只活在内存里：直接改 state 再 notify，不走 commit。
    // 走 commit 的代价是每 250ms 排一次全量写盘（整份 state.json，最多 4000 条 × N 间屋），
    // 而 activity 本来就不该落盘 —— 一次流式回复能白写几十遍同样的文件。
    const room = getRoom(store.state, live.roomId)
    if (!room) return
    room.activity = { ...(room.activity ?? {}), streaming: { name: live.name, text: live.text } }
    store.notify()
  }

  /**
   * 这一轮是谁的话引出来的。
   *
   * 只关心一件事：它是不是从别的机器来的。非本机的指挥要过本机授权那道门
   * （见 guard.js）；本机的人自己说话、自己点重试、自己点全员轮次，都不问。
   */
  function triggerOf(message) {
    if (!message) return { kind: 'local', name: null, machine: null, authorKind: 'human' }
    const lan = message.origin?.kind === 'lan'
    return {
      kind: lan ? 'lan' : 'local',
      name: message.authorName ?? null,
      machine: lan ? message.origin.machine || message.origin.peer || null : null,
      authorKind: message.authorKind === 'bot' ? 'bot' : 'human',
      // 引出这一轮的原话：授权窗口里「对方说了什么」比整段 prompt 好读得多。
      text: String(message.text ?? '').slice(0, 400),
    }
  }

  /** 「这一轮没执行」的房间说明：不是失败占位，也不是谁说的话。 */
  const declineNote = (reason) =>
    reason === 'readonly'
      ? '本机授权是「只读」，这条远程指挥没有执行。要接受，在那台机器的成员列底部把「本机授权」改成「授权后执行」或「完全授权」。'
      : reason === 'timeout'
        ? '本机的人没有在时限内确认，这条远程指挥没有执行。'
        : '本机的人拒绝了这条远程指挥，没有执行。'

  function postDecline(roomId, botId, botName, reason) {
    store.commit((state) => {
      const room = getRoom(state, roomId)
      if (!room) return
      postMessage(state, {
        roomId,
        authorId: botId,
        text: `${botName}：${declineNote(reason)}`,
        status: 'notice',
      })
    })
  }

  function roomOrFail(roomId) {
    const room = store.inspect((state) => getRoom(state, roomId))
    if (!room) fail('room_not_found')
    return room
  }

  function setActivity(roomId, patch) {
    store.commit((state) => {
      const room = getRoom(state, roomId)
      if (!room) return
      room.activity = patch === null ? null : { ...(room.activity ?? {}), ...patch }
    })
  }

  /**
   * 驱动一次发言：本机授权 → 派发或本机执行 → 拿到文本。
   *
   * 返回 null 表示这一轮不该继续（授权被拒 / 被停 / 关插件）—— 调用方直接收手，
   * 不落消息、也不当失败。
   */
  async function driveTurn({ roomId, botId, bot, roomNow, remote, external, speakerBot, controller, trigger, facts, mode, prompt }) {
    // 本机授权：这句话是别的机器上的人/agent 引出来的，那就先问本机的人。
    // 本机的人自己 @、自己点重试、自己点全员轮次都不问 —— 否则每句都要点一次。
    if (!remote && gate && trigger?.kind === 'lan') {
      setActivity(roomId, { awaiting: bot.name })
      let verdict
      try {
        verdict = await gate.check({
          roomId,
          roomName: roomNow.name,
          agentName: bot.name,
          prompt,
          from: trigger,
          signal: controller.signal,
        })
      } finally {
        setActivity(roomId, { awaiting: null })
      }
      if (!verdict.ok) {
        if (verdict.reason === 'cancelled' || verdict.reason === 'closed') return null
        // 只读 / 拒绝 / 超时：屋里留一条说明（notice），不是失败占位 ——
        // 模型没坏、网络没坏，是这台机器没授权。
        postDecline(roomId, botId, bot.name, verdict.reason)
        return null
      }
    }
    // 授权过了才算「这份固定上下文已经发进这个会话」。
    if (!remote && speakerBot?.sessionId && mode) promptFingerprints.set(speakerBot.sessionId, mode.fingerprint)
    if (remote) {
      if (typeof dispatchRemote !== 'function') {
        fail('lan_unavailable', '这台机器没有连上局域网，无法请远程 agent 发言。')
      }
      const result = await withAbort(
        dispatchRemote({ roomId, member: bot, prompt, facts, from: trigger, signal: controller.signal }),
        controller.signal,
      )
      return result?.text
    }
    if (external) {
      return (
        await runner.say(
          { id: speakerBot.id, sessionId: speakerBot.sessionId, cwd: speakerBot.cwd ?? undefined, external: true },
          prompt,
          { signal: controller.signal },
        )
      ).text
    }
    return (await runner.say({ ...speakerBot, cwd: speakerBot.cwd ?? undefined }, prompt, { signal: controller.signal })).text
  }

  /** 这条回复 @ 了谁，就在层数与预算允许的范围内继续传给谁。 */
  async function relay({ roomId, fresh, created, depth, budget, spoke, token, trigger, stall }) {
    if (epochs.get(roomId) !== token || escalated.has(roomId)) return
    const targets = mentionedBots(fresh, created)
    // 接力出去的那一轮，是被「这条刚说出口的回复」@ 起来的：它的 replyTo 就是这条的 seq。
    const createdSeq = Number.isSafeInteger(created?.seq) ? created.seq : null
    if (depth < fresh.rules.maxDepth && budget.left > 0) {
      if (fresh.rules.decisionModel?.enabled && targets.some((target) => !spoke.has(target.id))) {
        const notifyOwner = await reviewDecision(fresh, created)
        if (notifyOwner === null || epochs.get(roomId) !== token) return
        if (notifyOwner) {
          escalate(roomId, created, null)
          return
        }
      }
      for (const target of targets) {
        if (budget.left <= 0) {
          if (stall) stall.budget = true
          break
        }
        // 这一轮已经被「停下」了：接力也别再往下传。
        if (epochs.get(roomId) !== token || escalated.has(roomId)) break
        await speakOne({ roomId, botId: target.id, at: 'mention', depth: depth + 1, budget, spoke, token, trigger, stall, triggerSeq: createdSeq })
      }
    } else if (targets.length && stall) {
      // 到了接力层数上限：还有 @ 没传下去，界面要能说清是「层数到顶」而不是没人理。
      stall.depth = true
    }
  }

  async function speakOne({ roomId, botId, at, depth, budget, spoke, token, trigger = null, stall = null, triggerSeq = null }) {
    if (budget.left <= 0) return
    // 一轮之内同一个人只说一次：主持人的 @ 和全员队列点到同一个人时，
    // 后到的那次直接跳过，把预算留给还没开口的人。
    if (spoke.has(botId)) return
    const room = roomOrFail(roomId)
    const bot = getMember(room, botId)
    if (!bot || bot.kind !== 'bot') return
    // 远程 agent 的目录不在本机：它的 session、模型、记忆都在它自己那台机器上，
    // 本机只负责「这一轮轮到你了」把 prompt 派过去。
    const remote = isRemoteMember(bot)
    const directoryBot = remote ? null : store.inspect((state) => state.bots.find((row) => row.id === bot.botId))
    // 房间绑定优先；未绑定时保留 agent 默认会话与旧版 external 路由。
    const roomBound = bot.sessionBound === true || isExternalMember(bot)
    const speakerBot = roomBound
      ? { ...directoryBot, id: directoryBot?.id ?? bot.id, sessionId: bot.sessionId, external: bot.external === true }
      : directoryBot
    const external = !remote && speakerBot?.external === true
    if (!remote && !speakerBot) {
      log('bot_missing', botId)
      return
    }
    const driveSession = !remote ? speakerBot?.sessionId : null
    if (driveSession) driving.set(roomId, driveSession)
    spoke.add(botId)
    budget.left -= 1
    setActivity(roomId, { speaking: [...(store.inspect((state) => getRoom(state, roomId)?.activity?.speaking) ?? []), bot.name] })
    if (driveSession) beginStream(driveSession, bot.name, roomId)
    const controller = new AbortController()
    aborts.set(roomId, controller)
    try {
      const roomNow = roomOrFail(roomId)
      // facts 只算一次：prompt 与 LAN assignment 共享这一份，不再各自遍历最多 4000 条消息。
      const facts = promptFactsFor({ room: roomNow, bot, at })
      const mode = !remote && driveSession
        ? promptModeFor(facts, promptFingerprints.get(driveSession))
        : { fingerprint: factsFingerprint(facts), compactMembers: false }
      const prompt = promptFromFacts(facts, {
        selfKey: remote ? facts.selfKey : 'host',
        compactMembers: !remote && mode.compactMembers,
      })
      const text = await driveTurn({
        roomId,
        botId,
        bot,
        roomNow,
        remote,
        external,
        speakerBot,
        controller,
        trigger,
        facts,
        mode,
        prompt,
      })
      // 被拒 / 被停：这一轮到此为止，不落消息。
      if (text === null) return
      const created = complete(roomId, directoryBot, botId, text, token, triggerSeq)
      if (!created || epochs.get(roomId) !== token) return
      await relay({ roomId, fresh: roomOrFail(roomId), created, depth, budget, spoke, token, trigger, stall })
    } catch (error) {
      // 对面的机器自己没过授权那道门：那是它的选择，不是「它坏了」。
      // 落一条说明，而不是红色失败占位 —— 否则重试按钮会一直在，点了也还是不过。
      if (error?.code === 'declined') {
        postDecline(roomId, botId, bot.name, String(error.reason ?? 'denied'))
        return
      }
      log('bot_turn_failed', { botId, error })
      const alive = store.inspect((state) => getRoom(state, roomId))
      // 屋子已经没了（被解散、或镜像那边收到解散），或者用户按了「停下这一轮」：
      // 这两种都不是它回不上来。既不该在屋里留一条红色占位，也不该把这个 agent 记成
      // 「上次失败」—— 那会让人以为是自己这边的模型坏了。
      if (!alive || isCancelled(error)) {
        log('turn_abandoned', { roomId, botId, error })
        return
      }
      postTurnFailure(roomId, bot, String(error?.code ?? error?.message ?? error))
    } finally {
      if (driveSession && driving.get(roomId) === driveSession) driving.delete(roomId)
      if (driveSession) endStream(driveSession)
      // 只清自己那一个：用户停下之后紧接着开的新一轮有它自己的 controller，
      // 旧回合收尾时不能把新回合的「停」按钮弄哑。
      if (aborts.get(roomId) === controller) aborts.delete(roomId)
      const speaking = store.inspect((state) => getRoom(state, roomId)?.activity?.speaking ?? [])
      const rest = speaking.filter((name) => name !== bot.name)
      if (rest.length) setActivity(roomId, { speaking: rest })
    }
  }

  /**
   * 这一轮失败：落一条「没回上来」占位。
   *
   * 同一个人连续失败（重试又失败、或一轮里被反复派发）只保留一条：一条派发只该有
   * 一份结果。上一条若还是这个人的失败占位，就地改写，不再追加 —— 否则重试几次
   * 就多几条一模一样的东西，看着像出了好几次事。
   */
  function postTurnFailure(roomId, bot, detail) {
    const text = `（${bot.name} 这次没回上来：${String(detail).slice(0, 120)}）`
    store.commit((state) => {
      const room = getRoom(state, roomId)
      const directory = state.bots.find((row) => row.id === bot.botId)
      if (directory) directory.lastError = String(detail).slice(0, 200)
      if (!room) return
      // 这个人已经不在屋里了（那台机器主动离开、或掉线被清掉）：屋里没有「谁没回上来」
      // 可指，硬发一条既是无主消息，postMessage 还会因为找不到发言人抛错。
      if (!room.members.some((member) => member.id === bot.id)) return
      for (let index = room.messages.length - 1; index >= 0; index -= 1) {
        const message = room.messages[index]
        if (message.authorId !== bot.id) continue
        if (message.status === 'error') {
          message.text = text
          message.at = new Date().toISOString()
          return
        }
        break
      }
      postMessage(state, { roomId, authorId: bot.id, text, status: 'error' })
    })
  }

  /**
   * 这一轮被上限截断（回复预算 / 接力层数）：说清是哪一个到顶了。
   * 用 notice —— 它解释「为什么没人再说话」，不是谁的发言，也不进模型上下文。
   */
  function postStallNotice(roomId, stall, cap, token) {
    if (!stall.budget && !stall.depth) return
    if (epochs.get(roomId) !== token) return
    const room = store.inspect((state) => getRoom(state, roomId))
    if (!room) return
    const parts = []
    if (stall.budget) parts.push(`本轮已达回复上限（一条消息最多 ${cap} 个 agent）`)
    if (stall.depth) parts.push('接力层数到顶')
    const text = `（${parts.join('，')}：后面还有 agent 没轮到，可以再发一句，或在「规则」里调高上限）`
    store.commit((state) => {
      const row = getRoom(state, roomId)
      if (!row) return
      const author =
        row.members.find((member) => member.id === row.ownerId) ??
        row.members.find((member) => member.kind === 'human')
      if (!author) return
      postMessage(state, { roomId, authorId: author.id, text, status: 'notice' })
    })
  }

  function complete(roomId, directoryBot, memberId, text, token, replyTo = null) {
    /**
     * 用户按过「停下这一轮」之后，旧回合才跑完：这句话不属于现在这一轮（可能已经开的新的一轮，
     * 甚至屋子被清空了）。落进房间就是「停了还在说」，清空之后又冒出来一句更莫名其妙。
     */
    if (token !== undefined && epochs.get(roomId) !== token) {
      log('turn_result_discarded', { roomId, memberId })
      return
    }
    return store.commit((state) => {
      const room = getRoom(state, roomId)
      if (!room) return
      if (directoryBot) {
        directoryBot.lastSpokeAt = new Date().toISOString()
        if (state.bots.includes(directoryBot)) directoryBot.lastError = null
      }
      // 不传 origin：postMessage 会用发言人自己的 origin，远程 agent 的话不会被标成本机。
      // replyTo：这一句是回应哪条消息（被它 @ 起来的）。只在指向本屋里真实存在的那条时才带上，
      // 免得清空历史后 seq 悬空，界面去引用一条不存在的消息。
      const target = Number.isSafeInteger(replyTo) && room.messages.some((row) => row.seq === replyTo) ? replyTo : null
      return postMessage(state, { roomId, authorId: memberId, text, replyTo: target })
    })
  }

  /**
   * 收尾：把 room.activity 归零，并且（自然跑完时）接上攒着的人消息。
   *
   * token 只有在「收尾的确实还是当前这一轮」时才动手：用户点过「停下」之后
   * 旧回合才姗姗收尾，不能把已经接手的新回合一起收掉。
   */
  function settle(roomId, { drain = false, token, spoke = null } = {}) {
    if (token !== undefined && epochs.get(roomId) !== token) return
    epochs.delete(roomId)
    setActivity(roomId, null)
    running.delete(roomId)
    if (drain) drainPending(roomId, spoke)
  }

  function queuePending(roomId, messageId) {
    const list = pending.get(roomId) ?? []
    if (!list.includes(messageId)) list.push(messageId)
    if (list.length > PENDING_LIMIT) {
      const dropped = list.splice(0, list.length - PENDING_LIMIT)
      // 攒不下就真的不会有人回那些话。静默丢掉等于「说了没人理」，得在屋里说一句。
      notePendingDropped(roomId, dropped.length)
    }
    pending.set(roomId, list)
  }

  /** 攒的话太多、最早那几条排不上了：说清发生了什么，别让人以为 agent 不理人。 */
  function notePendingDropped(roomId, count) {
    const room = store.inspect((state) => getRoom(state, roomId))
    if (!room) return
    const who = room.members.find((member) => member.id === room.ownerId) ?? room.members.find((member) => member.kind === 'human')
    if (!who) return
    store.commit((state) => {
      const row = getRoom(state, roomId)
      if (!row) return
      postMessage(state, {
        roomId,
        authorId: who.id,
        text: `（这一轮还在跑，攒着的话太多，最早的 ${count} 条没排上：可以再发一次，或等这一轮结束后点「全员一轮」。）`,
        status: 'notice',
      })
    })
    log('pending_dropped', { roomId, count })
  }

  function takePending(roomId) {
    const list = pending.get(roomId)
    if (!list?.length) return null
    const next = list.shift()
    if (!list.length) pending.delete(roomId)
    return next ?? null
  }

  /** 这一轮结束了，把排在后面的人消息依次接上。 */
  function drainPending(roomId, spoke = null) {
    for (;;) {
      if (isBusy(roomId)) return
      const next = takePending(roomId)
      if (!next) return
      try {
        // 只对**本轮里 agent 自己用工具发的**那句话跳过已发言的人：
        // 那种「A 用工具 @B、A 的回复里也 @B」才是同一件事说两遍。
        // 人在这期间插的话点名了谁，就必须照样叫谁 —— 那是新的一件事。
        const pendingRow = store.inspect((state) => getRoom(state, roomId)?.messages.find((row) => row.id === next))
        const skip = pendingRow && pendingRow.authorKind !== 'human' ? spoke : null
        if (start({ roomId, messageId: next, skip })) return
      } catch (error) {
        // 房间被解散之类：这条就没地方可说了，丢掉继续看下一条。
        log('pending_failed', { roomId, error })
      }
    }
  }

  /** 按当前规则决定这条消息该谁说话。有人接手或等待决策时返回 true。 */
  function start({ roomId, messageId, skip = null, reviewed = false }) {
    const room = roomOrFail(roomId)
    const message = room.messages.find((row) => row.id === messageId)
    if (!message) return false
    const automatic = message.authorKind === 'bot'
    if (automatic && escalated.has(roomId)) return false
    const rules = room.rules
    const queue = []
    const push = (member) => {
      if (member && member.kind === 'bot' && !queue.some((row) => row.id === member.id)) queue.push(member)
    }
    const directed = message.mentions.length > 0
    if (directed) {
      // 明确点名时只叫被点名的人；主持人和全员规则不额外插入成员。
      if (rules.mention) for (const member of mentionedBots(room, message)) push(member)
    } else {
      if (rules.chairId) push(getMember(room, rules.chairId))
      if (rules.roundRobin) for (const member of botsOf(room)) push(member)
    }
    const now = Date.now()
    const recent = dispatched.get(roomId) ?? new Map()
    for (const [key, at] of recent) if (now - at > DISPATCH_TTL) recent.delete(key)
    // 本轮已经说过话的人不再派发：agent 在回合里用工具 @ 了 B、自己的回复里又 @ 了 B 时，
    // 同一件事会被答两遍（一次在接力里，一次在收尾的 drain 里）。
    const fresh = queue.filter((member) => !recent.has(message.id + '|' + member.id) && !skip?.has(member.id))
    if (queue.length && !fresh.length) {
      log('duplicate_dispatch_skipped', { roomId, messageId })
      return false
    }
    if (automatic) {
      const limit = autoRoundLimit(rules.maxAutoRounds)
      const count = autoRounds.get(roomId) ?? 0
      if (count >= limit) {
        escalate(roomId, message, limit)
        return false
      }
      if (fresh.length && !reviewed && rules.decisionModel?.enabled) {
        void reviewDecision(room, message).then((notifyOwner) => {
          if (notifyOwner === null) return
          const current = store.inspect((state) => getRoom(state, roomId))
          if (current?.messages.some((row) => row.id === messageId)) {
            if (notifyOwner) escalate(roomId, message, null)
            else if (start({ roomId, messageId, skip, reviewed: true })) return
          }
          drainPending(roomId, skip)
        }).catch((error) => log('pending_failed', { roomId, error }))
        return true
      }
      if (fresh.length) autoRounds.set(roomId, count + 1)
    }
    if (!fresh.length) return false
    for (const member of fresh) recent.set(message.id + '|' + member.id, now)
    dispatched.set(roomId, recent)
    run(roomId, fresh, {
      kind: !directed && rules.chairId && fresh[0]?.id === rules.chairId ? 'chair' : 'mention',
      // 这条人消息是从哪台机器来的：别的机器来的话，本机 agent 的回合要先过授权门。
      trigger: triggerOf(message),
      // 这一轮每个人回的，都是对「这条人消息」的回应：replyTo 指向它。
      triggerSeq: Number.isSafeInteger(message.seq) ? message.seq : null,
    })
    return true
  }

  /** 暂停自动讨论，通知房主。同一串讨论只提醒一次。 */
  function escalate(roomId, message, limit) {
    if (escalated.has(roomId)) return
    const room = roomOrFail(roomId)
    const owner =
      room.members.find((member) => member.id === room.ownerId) ??
      room.members.find((member) => member.kind === 'human') ??
      null
    const who = owner ? '@' + owner.name : '@房主'
    const reason = limit === null
      ? '（决策模型判断当前讨论需要房主确认，自动讨论已暂停。）'
      : `（自动讨论已达 ${limit} 轮上限，先停在这里。）`
    const text = `${reason}${who} 要继续聊，还是按某个方案走，你定。`
    escalated.add(roomId)
    store.commit((draft) => {
      const row = getRoom(draft, roomId)
      if (!row) return
      const author = row.members.find((member) => member.id === message.authorId) ? message.authorId : row.ownerId
      // 这是系统的提醒，不是谁说过的话：用 notice，不进给模型看的对话记录 ——
      // 否则下一轮模型会把「轮次到顶」当成那个 agent 刚说过的一句，接着往下演。
      postMessage(draft, { roomId, authorId: author, text, status: 'notice' })
    })
    log(limit === null ? 'decision_model_escalated' : 'auto_round_escalated', { roomId, limit })
  }

  function cancelDecision(roomId) {
    const controller = reviewing.get(roomId)
    reviewing.delete(roomId)
    controller?.abort()
  }

  async function reviewDecision(room, message) {
    const { id: roomId, rules: { decisionModel: config } } = room
    const controller = new AbortController()
    reviewing.set(roomId, controller)
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const task = Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return judge({ config, room, message, signal: controller.signal })
      })
      const notifyOwner = await withAbort(task, controller.signal)
      if (reviewing.get(roomId) !== controller) return null
      const current = store.inspect((state) => getRoom(state, roomId))
      return current?.messages.some((row) => row.id === message.id) && current.rules.decisionModel === config && notifyOwner === true
    } catch {
      if (reviewing.get(roomId) !== controller) return null
      log('decision_model_failed', { roomId, timedOut: controller.signal.aborted })
      return false
    } finally {
      clearTimeout(timer)
      if (reviewing.get(roomId) === controller) reviewing.delete(roomId)
    }
  }

  function afterHumanMessage({ roomId, messageId }) {
    const room = roomOrFail(roomId)
    const message = room.messages.find((row) => row.id === messageId)
    if (!message) return
    if (message.authorKind === 'human') {
      autoRounds.delete(roomId)
      escalated.delete(roomId)
      if (reviewing.has(roomId)) {
        const waiting = pending.get(roomId) ?? []
        const humanMessages = waiting.filter((id) => room.messages.some((row) => row.id === id && row.authorKind === 'human'))
        if (humanMessages.length) pending.set(roomId, humanMessages)
        else pending.delete(roomId)
        cancelDecision(roomId)
      }
    }
    if (isBusy(roomId)) {
      // 别把用户插进来的话吞掉：攒着，等这一轮跑完再按规则处理。
      queuePending(roomId, messageId)
      return
    }
    if (!start({ roomId, messageId })) drainPending(roomId)
  }

  /** 「让全员说一轮」：不看 @，所有 agent 依次各说一句。 */
  function runRound({ roomId }) {
    const room = roomOrFail(roomId)
    const queue = botsOf(room)
    if (!queue.length) fail('no_agents')
    // 人手开启的新一轮也重新计算讨论预算。
    if (!running.has(roomId)) {
      autoRounds.delete(roomId)
      escalated.delete(roomId)
    }
    return run(roomId, queue, { kind: 'round', trigger: { kind: 'local', name: null, machine: null, authorKind: 'human' } })
  }

  /** 某条 agent 回复失败后重来一次 —— 只重跑那一个 agent，不惊动别人。 */
  function retryBot({ roomId, memberId }) {
    const room = roomOrFail(roomId)
    const member = getMember(room, memberId)
    if (!member || member.kind !== 'bot') fail('not_agent_message')
    // 同上：重试是本机的人点的，不是远程指挥。
    return run(roomId, [member], { kind: 'round', trigger: { kind: 'local', name: null, machine: null, authorKind: 'human' } })
  }

  function run(roomId, queue, { kind, trigger = null, triggerSeq = null }) {
    if (running.has(roomId)) fail('room_busy', '这间屋子正在发言，等这一轮结束。')
    cancelDecision(roomId)
    const cap = Math.max(1, roomOrFail(roomId).rules.maxSpeakers)
    const budget = { left: cap }
    // 这一轮被上限截断了吗：给界面一句能看懂的解释，而不是「突然没人说话了」。
    const stall = { budget: false, depth: false }
    const token = Symbol('round')
    const spoke = new Set()
    running.add(roomId)
    epochs.set(roomId, token)
    setActivity(roomId, { speaking: [], awaiting: null, kind, startedAt: new Date().toISOString() })
    const task = (async () => {
      try {
        for (const [index, member] of queue.entries()) {
          if (budget.left <= 0) {
            if (index < queue.length) stall.budget = true
            break
          }
          // 「停下这一轮」是停整轮，不是只停当前这个：epoch 不在了就别再叫下一个人。
          if (epochs.get(roomId) !== token || (trigger?.authorKind === 'bot' && escalated.has(roomId))) break
          await speakOne({
            roomId,
            botId: member.id,
            at: index === 0 ? kind : 'round',
            depth: 0,
            budget,
            spoke,
            token,
            trigger,
            stall,
            triggerSeq,
          })
        }
        postStallNotice(roomId, stall, cap, token)
      } finally {
        settle(roomId, { drain: true, token, spoke })
      }
    })().catch((error) => {
      // 收尾交给上面的 finally：这里只管把错误记下来，别再把可能已经接手的新回合收一遍。
      log('round_failed', { roomId, error })
    })
    return task
  }

  function stop(roomId) {
    // 用户点了「停下」，那就连攒着的那几句也一起放下 —— 不然一停就立刻又开一轮。
    pending.delete(roomId)
    cancelDecision(roomId)
    aborts.get(roomId)?.abort()
    settle(roomId)
  }

  /** 房间被清空时用：停掉这一轮、丢掉排队与自动讨论的计数，一切从头开始。 */
  function forget(roomId) {
    pending.delete(roomId)
    autoRounds.delete(roomId)
    escalated.delete(roomId)
    dispatched.delete(roomId)
    stop(roomId)
  }

  /** 这间屋此刻有没有一轮在跑（房间工具的 ask 靠它决定要不要等）。 */
  function isBusy(roomId) {
    return running.has(roomId) || reviewing.has(roomId)
  }

  /** 这个会话现在是不是正被这间屋的这一轮驱动着。 */
  function isDriving(roomId, sessionId) {
    return Boolean(sessionId) && driving.get(roomId) === sessionId
  }

  return {
    afterHumanMessage, runRound, retryBot, stop, buildPrompt, forget, beginStream, pushStream, endStream, isBusy, isDriving,
    buildFacts: (args) => promptFactsFor(args),
    promptFromFacts,
    promptModeFor,
  }
}
