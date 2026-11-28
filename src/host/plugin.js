import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Store } from './state.js'
import {
  addMember,
  assertCanAddMember,
  clearMessages,
  createRoom,
  dissolveRoom,
  getMember,
  getRoom,
  markRead,
  postMessage,
  removeMember,
  rotateSession,
  updateMember,
  updateRoom,
} from './rooms.js'
import { createBotRunner } from './turn.js'
import { createSpeaker } from './speak.js'
import { createGate, LEVELS } from './guard.js'
import { createLanBridge } from './lan-bridge.js'
import { markApplied } from './code.js'
import { isWhaleColor } from './palette.js'
import { createChatroomTool } from './tool.js'
import { pageMessages, project } from './project.js'

export { project } from './project.js'

export const name = 'dsh-chatroom'

/**
 * 只写「没有它这个插件就没有意义」的服务：
 *   connection   —— 客户端与 Host 之间唯一被鉴权的通道（/api 载体）
 *   profileContext —— 房间状态该落在哪个 profile 目录下
 * 其余的（agents / sessions / sessionPersistence / agentDefaultModel）用 ctx.get
 * 惰性取：缺一个不该让整个插件起不来，只是那部分能力暂时用不了。
 */
export const inject = ['connection', 'profileContext']

const MAX_BODY_BYTES = 9 * 1024 * 1024
const PUBLIC_CODE = /^[a-z][a-z0-9_]{0,79}$/

const log = (...args) => console.warn('[dsh-chatroom]', ...args)

/**
 * 把 agent 的工作目录规范化：留空 = null（用会话默认目录）。
 * 不是绝对路径、目录不存在、或者不是目录，都在这里拒绝 —— 存一个不存在的目录，
 * 到真正跑模型时才失败，排查会绕很远。
 */
function normalizeCwd(value) {
  if (value === undefined) return undefined
  const text = String(value ?? '').trim()
  if (!text) return null
  if (!isAbsolute(text)) {
    throw Object.assign(new Error('工作目录要填绝对路径，比如 D:\\Projects\\my-app。'), { code: 'cwd_not_absolute' })
  }
  let stat
  try {
    stat = statSync(text)
  } catch {
    throw Object.assign(new Error('找不到这个目录：' + text), { code: 'cwd_not_found' })
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error('这不是一个目录：' + text), { code: 'cwd_not_directory' })
  }
  return text
}

function publicError(error, signal) {
  const code = typeof error?.code === 'string' && PUBLIC_CODE.test(error.code)
    ? error.code
    : signal?.aborted
      ? 'cancelled'
      : 'internal_error'
  // details 不能省：核心的响应校验器要求错误里必须带一个 details 对象，
  // 少了它整条失败会被改写成 connection: invalid server-response failure，真实原因就丢了。
  return { code, message: error?.message ? String(error.message).slice(0, 400) : '操作未完成。', details: {} }
}

/** 从别的机器同步过来的房间：规则、成员、解散都得在那台机器上改。 */
function assertLocal(room, action) {
  if (!room?.remote) return room
  throw Object.assign(new Error(`这间屋子在 ${room.remote.machine || room.remote.host} 上，${action}要在那台机器上做。`), {
    code: 'remote_room',
  })
}

/**
 * 界面往回翻历史。
 *
 * 本机房间直接读自己的库；镜像房间（加入方的屋子）本机只存着宿主发过来的那 200 条，
 * 再往前的东西只有宿主有，所以要连着 LAN 问它要 —— 但**用这条链接自己的凭据**，
 * 而且宿主那边只认 peer 绑定的那个房间，请求里说的 roomId 只能用来做本地定位。
 */
async function messagesPage({ store, lan, payload }) {
  const room = store.state.rooms.find((row) => row.id === String(payload?.roomId ?? ''))
  if (!room) throw Object.assign(new Error('找不到这间屋子。'), { code: 'room_not_found' })
  if (!room.remote) return pageMessages(room, payload)
  if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
  return lan.page({ roomId: room.id, beforeSeq: payload?.beforeSeq, limit: payload?.limit })
}

export async function dispatch({ store, speaker, gate = null, lan = null, command }) {
  const action = String(command?.action ?? '')
  const input = command?.input && typeof command.input === 'object' ? command.input : {}
  const state = store.state
  const roomOf = (roomId) => getRoom(state, roomId)

  switch (action) {
    case 'room.create': {
      // 颜色是这间屋里的座位，建屋时就定下起房间的人自己挑的那一档。
      store.commit((draft) => createRoom(draft, { name: input.name, topic: input.topic, color: input.color }))
      break
    }
    case 'room.update': {
      assertLocal(roomOf(input.roomId), '改规则')
      store.commit((draft) =>
        updateRoom(draft, { roomId: input.roomId, name: input.name, topic: input.topic, rules: input.rules }),
      )
      break
    }
    case 'room.clear': {
      assertLocal(roomOf(input.roomId), '清空聊天记录')
      store.commit((draft) => clearMessages(draft, { roomId: input.roomId }))
      // 正在跑的那一轮随它去：记录都清了，它再吐出来的话也没地方落。
      speaker?.forget?.(input.roomId)
      break
    }
    case 'room.dissolve': {
      assertLocal(roomOf(input.roomId), '解散')
      store.commit((draft) => dissolveRoom(draft, { roomId: input.roomId }))
      // 屋子都没了，还在跑的那一轮不用再等下去：模型/远程那边能停就停，
      // 省掉一段没人会看见的等待，也不会在它收尾时把 agent 标成「上次失败」。
      speaker?.stop(input.roomId)
      break
    }
    case 'room.activate': {
      const room = getRoom(state, input.roomId)
      if (!room) throw Object.assign(new Error('room_not_found'), { code: 'room_not_found' })
      store.commit((draft) => {
        draft.activeRoomId = room.id
      })
      break
    }
    case 'bot.create': {
      /**
       * 建一个 agent，但不绑定房间。
       *
       * 为什么需要它：加入别人的屋子时，能带进屋的只有**加入前就已经存在**的 agent。
       * 新装的机器上一个都没有，人只能先在自己屋里建一个再退出来加入 —— 这一步没人猜得到。
       * 所以面板上给一个「我的 agent」，建完就报给宿主（这台机器如果正在别人的屋里）。
       * 顺手能带房间：在本地房间里点新建，本来就期待它马上出现在屋里。
       */
      const botCwd = normalizeCwd(input.cwd) ?? null
      const bot = {
        id: `bot_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        name: String(input.name ?? '').trim().slice(0, 60) || '新 agent',
        role: String(input.role ?? '').trim().slice(0, 200),
        sessionId: randomUUID(),
        cwd: botCwd,
        createdAt: new Date().toISOString(),
        lastError: null,
        lastSpokeAt: null,
      }
      /**
       * 先校验再改状态：commit 不是事务。下面 push 完 bot 再让 addMember 抛 room_full，
       * 这个 bot 就留在内存里了（revision 没涨，下一次落盘照样写进去）—— 界面上多一个
       * 不属于任何房间、也删不掉的幽灵 agent。
       */
      const botTarget = input.roomId ? getRoom(state, input.roomId) : null
      if (botTarget && !botTarget.remote) assertCanAddMember(botTarget)
      store.commit((draft) => {
        draft.bots.push(bot)
        if (!input.roomId) return
        const room = getRoom(draft, input.roomId)
        // 镜像房间的成员在宿主那边：这里补不进去，交给 announceAgents 报上去。
        if (!room || room.remote) return
        addMember(draft, {
          roomId: room.id,
          member: {
            id: `m_${bot.id}`,
            kind: 'bot',
            name: bot.name,
            role: bot.role,
            // 颜色是这间屋里的座位：人挑过就用，没挑就让 addMember 找一档空的。
            color: input.color,
            botId: bot.id,
            sessionId: bot.sessionId,
          },
        })
      })
      if (lan && (state.links ?? []).length) await lan.announceAgents()
      break
    }
    case 'member.createBot': {
      const createTarget = roomOf(input.roomId)
      // 镜像房间：在本机建 agent，再报到这间屋里（宿主按名单收人）。成员真身在宿主那边，本机不落成员。
      if (createTarget?.remote) {
        // LAN 不可用要在 push 之前拦：push 完再抛，这个 bot 就留在内存里了。
        if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
        const mirrorBotCwd = normalizeCwd(input.cwd) ?? null
        let createdBot = null
        store.commit((draft) => {
          createdBot = {
            id: `bot_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            name: String(input.name ?? '').trim().slice(0, 60) || '新 agent',
            role: String(input.role ?? '').trim().slice(0, 200),
            sessionId: randomUUID(),
            cwd: mirrorBotCwd,
            createdAt: new Date().toISOString(),
            lastError: null,
            lastSpokeAt: null,
          }
          draft.bots.push(createdBot)
        })
        await lan.setAgentInRoom(createTarget.id, createdBot.id, true)
        break
      }
      assertLocal(createTarget, '加 agent')
      // 同上：房间坐满时要在 push 之前就报错，否则留下一个孤儿 bot。
      assertCanAddMember(createTarget)
      const memberBotCwd = normalizeCwd(input.cwd) ?? null
      store.commit((draft) => {
        const bot = {
          id: `bot_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          name: String(input.name ?? '').trim().slice(0, 60) || '新 agent',
          role: String(input.role ?? '').trim().slice(0, 200),
          sessionId: randomUUID(),
          cwd: memberBotCwd,
          createdAt: new Date().toISOString(),
          lastError: null,
          lastSpokeAt: null,
        }
        draft.bots.push(bot)
        addMember(draft, {
          roomId: input.roomId,
          member: {
            id: `m_${bot.id}`,
            kind: 'bot',
            name: bot.name,
            role: bot.role,
            // 人在这间屋里给它挑的那一档；没挑就是屋里空着的那一档。
            color: input.color,
            botId: bot.id,
            sessionId: bot.sessionId,
          },
        })
      })
      break
    }
    case 'member.addBot': {
      const addTarget = roomOf(input.roomId)
      if (addTarget?.remote) {
        const addBot = state.bots.find((row) => row.id === input.botId)
        if (!addBot) throw Object.assign(new Error('bot_not_found'), { code: 'bot_not_found' })
        if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
        await lan.setAgentInRoom(addTarget.id, addBot.id, true)
        break
      }
      assertLocal(addTarget, '加 agent')
      store.commit((draft) => {
        const bot = draft.bots.find((row) => row.id === input.botId)
        if (!bot) throw Object.assign(new Error('bot_not_found'), { code: 'bot_not_found' })
        addMember(draft, {
          roomId: input.roomId,
          member: { id: `m_${bot.id}`, kind: 'bot', name: bot.name, role: bot.role, botId: bot.id, sessionId: bot.sessionId },
        })
      })
      break
    }
    case 'member.addHuman': {
      assertLocal(roomOf(input.roomId), '加人')
      store.commit((draft) => {
        addMember(draft, {
          roomId: input.roomId,
          member: {
            id: input.id ?? `h_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
            kind: 'human',
            name: input.name,
            role: input.role,
            color: input.color,
            origin: input.origin,
            reach: input.origin?.kind === 'lan' ? 'lan' : 'here',
          },
        })
      })
      break
    }
    case 'member.update': {
      assertLocal(roomOf(input.roomId), '改成员')
      store.commit((draft) =>
        updateMember(draft, { roomId: input.roomId, memberId: input.memberId, patch: input.patch }),
      )
      break
    }
    case 'session.switch': {
      const target = roomOf(input.roomId)
      if (!target) throw Object.assign(new Error('找不到这间屋子。'), { code: 'room_not_found' })
      const targetRow = target.members.find((member) => member.id === input.memberId)
      const targetBot = state.bots.find((item) => item.id === targetRow?.botId)
      // 镜像房间的成员归宿主管，但「我这台机器带上去的 agent」的会话只存在本机，
      // 换会话不碰宿主任何状态：允许在本机换，否则加入方永远换不了自己 agent 的会话。
      const ownLocalBot = Boolean(targetRow && targetRow.origin?.kind === 'local' && targetBot)
      if (target.remote && !ownLocalBot) {
        throw Object.assign(
          new Error(`这间屋子在 ${target.remote.machine || target.remote.host} 上，切换会话要在那台机器上做。`),
          { code: 'remote_room' },
        )
      }
      let changed = false
      store.commit((draft) => {
        const room = getRoom(draft, input.roomId)
        const row = room?.members.find((member) => member.id === input.memberId)
        const bot = draft.bots.find((item) => item.id === row?.botId)
        changed = rotateSession(row, bot, String(input.mode ?? 'new'))
      })
      if (!changed) throw Object.assign(new Error('这个成员没有上一个会话可以回。'), { code: 'no_previous_session' })
      break
    }
    case 'member.remove': {
      const removeTarget = roomOf(input.roomId)
      if (removeTarget?.remote) {
        const row = removeTarget.members.find((member) => member.id === input.memberId)
        const bot = row?.botId ? state.bots.find((item) => item.id === row.botId) : null
        // 只能移出自己的（本机带上去的）agent；别人的 agent 得去他那台机器上移。
        if (!row || row.origin?.kind === 'lan' || !bot) {
          throw Object.assign(
            new Error(`这间屋子在 ${removeTarget.remote.machine || removeTarget.remote.host} 上，只能移出你自己带上去的 agent。`),
            { code: 'remote_room' },
          )
        }
        if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
        await lan.setAgentInRoom(removeTarget.id, bot.id, false)
        break
      }
      assertLocal(removeTarget, '移出成员')
      store.commit((draft) => removeMember(draft, { roomId: input.roomId, memberId: input.memberId }))
      break
    }
    case 'msg.send': {
      const target = roomOf(input.roomId)
      if (target?.remote) {
        // 镜像房间的消息必须落回宿主，否则两台机器各有一份「我说过的话」。
        if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
        await lan.send({
          roomId: target.id,
          text: input.text,
          mentions: input.mentions,
          replyTo: input.replyTo,
          opKey: input.opKey,
        })
        break
      }
      let posted = null
      let added = false
      store.commit((draft) => {
        // 判「是不是新的一条」要用 nextSeq，不能用 messages.length：房间到 LIMITS.messages
        // 之后每 push 一条就裁掉一条，前后长度一样，长度判据恒为 false —— 4000 条之后
        // 人说什么都派发不出去。nextSeq 只在真的新增时前进（opKey 命中已有那条时不动），
        // 正好也是这条消息自己的 seq。
        const beforeSeq = getRoom(draft, input.roomId)?.nextSeq ?? 0
        posted = postMessage(draft, {
          roomId: input.roomId,
          authorId: draft.self.id,
          text: input.text,
          mentions: input.mentions,
          replyTo: input.replyTo,
          origin: { kind: 'local' },
          opKey: input.opKey,
        })
        // opKey 重复时 postMessage 返回已有的那条：不能再触发一轮，否则同一句话会被答两遍。
        added = (getRoom(draft, input.roomId)?.nextSeq ?? 0) > beforeSeq
      })
      if (added && posted) speaker.afterHumanMessage({ roomId: input.roomId, messageId: posted.id })
      break
    }
    case 'msg.retry': {
      const retryRoom = assertLocal(roomOf(input.roomId), '重试')
      const message = retryRoom.messages.find((row) => row.seq === input.seq)
      if (!message) throw Object.assign(new Error('message_not_found'), { code: 'message_not_found' })
      if (message.authorKind !== 'bot') throw Object.assign(new Error('只能让 agent 重说'), { code: 'not_agent_message' })
      speaker.retryBot({ roomId: input.roomId, memberId: message.authorId })
      break
    }
    case 'round.run': {
      assertLocal(roomOf(input.roomId), '发起全员发言')
      speaker.runRound({ roomId: input.roomId })
      break
    }
    case 'round.stop': {
      speaker.stop(input.roomId)
      break
    }
    case 'auth.set': {
      /**
       * 本机授权三档：只读 / 授权后执行 / 完全授权。
       *
       * 只影响这台机器：别的机器派过来的回合要不要执行，是每台机器自己的事。
       * 所以它不跟着房间投影走，也不许在镜像房间那边替宿主改（那是另一台机器的安全设置）。
       */
      if (!gate) throw Object.assign(new Error('授权服务不可用'), { code: 'gate_unavailable' })
      const level = String(input.level ?? '')
      if (!LEVELS.includes(level)) throw Object.assign(new Error('未知的授权档位'), { code: 'bad_level' })
      gate.setLevel(level)
      break
    }
    case 'auth.answer': {
      if (!gate) throw Object.assign(new Error('授权服务不可用'), { code: 'gate_unavailable' })
      const decided = gate.answer({ id: input.id, allow: Boolean(input.allow) })
      // 已经超时或被另一处点掉：不是错误，界面上那张卡本来就该自己消失。
      if (!decided) throw Object.assign(new Error('这条请求已经结束了'), { code: 'approval_expired' })
      break
    }
    case 'read.mark': {
      const target = roomOf(input.roomId)
      if (target?.remote) {
        if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
        await lan.read({ roomId: target.id, seq: Number(input.seq) })
        break
      }
      store.commit((draft) => markRead(draft, { roomId: input.roomId, memberId: draft.self.id, seq: input.seq }))
      break
    }
    case 'lan.join': {
      if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
      // color 是加入表单里自己挑的那一档：宿主会拒绝「抢别人那一档」。
      await lan.join({
        host: input.host,
        port: input.port,
        code: input.code,
        machine: input.machine,
        color: input.color,
      })
      break
    }
    case 'lan.leave': {
      if (!lan) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
      await lan.leave(input.linkId)
      break
    }
    case 'self.rename': {
      store.commit((draft) => {
        const label = String(input.name ?? '').trim().slice(0, 60)
        if (!label) throw Object.assign(new Error('名字不能为空'), { code: 'name_required' })
        draft.self.name = label
        for (const room of draft.rooms) {
          if (room.remote) continue
          const member = getMember(room, draft.self.id)
          if (member) member.name = label
        }
      })
      // 镜像房间里「我」这个名字在宿主那边：改完得告诉它，否则对面看到的还是旧名字。
      // 颜色不跟着走：颜色是每间屋里的一个座位，见下面的 self.color。
      if (lan && (state.links ?? []).length) await lan.rename(state.self.name)
      break
    }
    case 'self.color': {
      /**
       * 换我在这间屋里的那一档虎鲸。
       *
       * 颜色跟着房间走：同一个我在 A 屋可以是天蓝、在 B 屋是琥珀。
       * 所以这个动作必须带 roomId（界面传当前屋子），改的也只是那间屋里的成员。
       *
       * 被同屋别人占着的颜色不能抢：宿主回 color_taken，界面把话说清楚让他换一档 ——
       * 悄悄换成另一档的话，他挑的就不是他这个颜色了。
       *
       * 镜像房间（加入方的屋子）里，我这一档在宿主那边：转给 /lan/self，再用它回的
       * 新投影把本地镜像刷一遍，两边不会各显示一个颜色。
       */
      const roomId = String(input.roomId ?? state.activeRoomId ?? '')
      const room = getRoom(state, roomId)
      if (!room) throw Object.assign(new Error('找不到这间屋子。'), { code: 'room_not_found' })
      if (!isWhaleColor(input.color)) throw Object.assign(new Error('颜色不在可选范围内'), { code: 'bad_color' })
      if (room.remote) {
        const link = lan?.linkByRoom?.(room.id)
        if (!lan || !link) throw Object.assign(new Error('LAN 不可用'), { code: 'lan_unavailable' })
        await lan.setColor(link.id, input.color)
        break
      }
      store.commit((draft) =>
        updateMember(draft, { roomId: room.id, memberId: draft.self.id, patch: { color: input.color } }),
      )
      break
    }
    case 'bot.update': {
      const nextCwd = normalizeCwd(input.cwd)
      store.commit((draft) => {
        const bot = draft.bots.find((row) => row.id === input.botId)
        if (!bot) throw Object.assign(new Error('bot_not_found'), { code: 'bot_not_found' })
        if (input.name !== undefined) bot.name = String(input.name).trim().slice(0, 60) || bot.name
        if (input.role !== undefined) bot.role = String(input.role).trim().slice(0, 200)
        if (nextCwd !== undefined && nextCwd !== (bot.cwd ?? null)) {
          bot.cwd = nextCwd
          // 工作目录是会话创建时定下的；换目录就得换一个新会话，
          // 否则 resume 回来的还是旧目录，模型照样找不到项目。
          bot.sessionId = randomUUID()
          bot.lastSpokeAt = null
        }
        for (const room of draft.rooms) {
          if (room.remote) continue
          const member = room.members.find((row) => row.botId === bot.id)
          if (member) {
            member.name = bot.name
            member.role = bot.role
            // 颜色不跟着 bot 走：颜色是每间屋里的座位，改它走 member.update。
          }
        }
      })
      // 名字/职责改了也要让宿主那边跟着变，否则对面看到的还是旧名字。
      if (lan && (state.links ?? []).length) await lan.announceAgents()
      break
    }
    case 'bot.remove': {
      /**
       * 删掉一个 agent（连同它在本地房间里的成员身份）。
       *
       * 只在「我的 agent」里给入口：成员列的「移出房间」只是把它从这一间屋子挪走，
       * agent 本身还在，别的屋子还用得上。删掉之后如果这台机器正在别人的屋里，
       * 也得让宿主知道 —— 否则对面会一直留着一个不回话的成员。
       */
      store.commit((draft) => {
        const bot = draft.bots.find((row) => row.id === input.botId)
        if (!bot) throw Object.assign(new Error('bot_not_found'), { code: 'bot_not_found' })
        draft.bots = draft.bots.filter((row) => row.id !== bot.id)
        for (const room of draft.rooms) {
          if (room.remote) continue
          for (const member of room.members.filter((row) => row.botId === bot.id)) {
            removeMember(draft, { roomId: room.id, memberId: member.id })
          }
        }
      })
      if (lan && (state.links ?? []).length) await lan.announceAgents()
      break
    }
    default:
      throw Object.assign(new Error(`未知操作：${action}`), { code: 'unknown_action' })
  }

  return lan ? lan.view() : project(store.state)
}

function waitForChange(store, since, signal, timeoutMs = 25_000) {
  if (store.state.revision !== since) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      unsubscribe()
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    const unsubscribe = store.subscribe(finish)
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

async function readEnvelope(request) {
  const declared = Number(request.headers.get('content-length'))
  if (declared > MAX_BODY_BYTES) return new Response('request too large', { status: 413 })
  const reader = request.body?.getReader()
  if (!reader) return new Response('body is not JSON', { status: 400 })
  const chunks = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel()
        return new Response('request too large', { status: 413 })
      }
      chunks.push(value)
    }
    const body = new Uint8Array(bytes)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
    // 信封形状由 @deepseek-ai/dsh-client-connection 定义：
    // {type:'client-request', rpcId:string, method:string, payload:unknown}。
    // 这里只做形状校验而不 import 那个包 —— 装了插件的机器上不一定能解析到 DSH 内部包，
    // 插件必须自带这套校验才装得进任何 profile。
    const valid =
      parsed &&
      typeof parsed === 'object' &&
      parsed.type === 'client-request' &&
      typeof parsed.rpcId === 'string' &&
      typeof parsed.method === 'string'
    return valid ? parsed : new Response('invalid request envelope', { status: 400 })
  } catch {
    return new Response('body is not JSON', { status: 400 })
  } finally {
    reader.releaseLock()
  }
}

export function apply(ctx) {
  /**
   * 会话工具的锚点。
   *
   * store / speaker 是在下面那个 effect 里异步建出来的，而工具的注册可能先于它们完成；
   * 所以工具只拿一个「随时读当前实例」的引用，execute 时才看有没有 —— 缺了就说还没准备好，
   * 不让注册顺序把整个插件拖死（和 todo_board 用 ctx.inject 是同一个理由）。
   */
  const runtime = { store: null, speaker: null, lan: null }
  const registerTool = (toolsCtx) => {
    const tools = toolsCtx?.get?.('tools') ?? toolsCtx?.tools
    if (!tools || typeof tools.register !== 'function') return
    ctx.effect(() => tools.register(createChatroomTool(runtime, { log })), 'dsh-chatroom: chatroom tool')
  }
  // 真宿主上 tools 可能比这里晚一步出现，所以走 inject；测试用的最小 ctx 没有 inject，
  // 也没有 tools 服务，直接跳过即可（工具本身另有单测）。
  if (typeof ctx.inject === 'function') ctx.inject(['tools'], registerTool)
  else if (ctx.get?.('tools')) registerTool(ctx)
  return ctx.effect(async () => {
    const profile = ctx.profileContext ?? ctx.get?.('profileContext')
    const dir = join(profile.dir, 'dsh-chatroom')
    const store = await Store.open(dir, { log })
    const runner = createBotRunner(ctx, { log })
    // store.notify()：待授权队列只在内存里，界面靠 revision 变化被叫醒（见 state.js）。
    const gate = createGate({ store, notify: () => store.notify(), log })
    // 先有 bridge 才有「远程成员的回合该怎么派出去」；speaker 反过来要交给 bridge，
    // 这样宿主收到局域网消息时走的还是同一个调度器（三条规则的预算只有一份）。
    const lan = createLanBridge({ store, runner, gate, log })
    const speaker = createSpeaker({ store, runner, gate, dispatchRemote: lan.enqueue, log })
    lan.setSpeaker(speaker)
    // 工具从这里开始才真正能用；插件一卸载就清掉，避免拿着已经关闭的 store 继续写。
    runtime.store = store
    runtime.speaker = speaker
    runtime.lan = lan
    const disposers = []
    let closed = false
    // 实时增量：本机 agent 的 token 流，喂给房间的"正在输入"草稿（不落库）。
    if (typeof ctx.on === 'function') {
      disposers.push(
        ctx.on('agent/assistant-stream', (payload) => {
          const frame = payload && payload.frame
          if (!frame || typeof frame.attemptId !== 'string') return
          const sessionId = frame.attemptId.split(':')[0]
          if (frame.type === 'chunk' && frame.chunk && frame.chunk.type === 'text-delta') {
            speaker.pushStream?.(sessionId, String(frame.chunk.text ?? ''))
          } else if (frame.type === 'end') {
            speaker.endStream?.(sessionId)
          }
        }),
      )
    }

    const serviceFor = (key) => {
      const service = ctx.get?.(key) ?? ctx[key]
      if (!service) throw Object.assign(new Error('connection_unavailable'), { code: 'connection_unavailable' })
      return service
    }

    async function handle(endpoint, request) {
      if (request.method !== 'POST') return new Response('not found', { status: 404 })
      const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim()?.toLowerCase()
      if (contentType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }
      const message = await readEnvelope(request)
      if (message instanceof Response) return message
      const method = `dsh.chatroom/${endpoint}`
      let result
      try {
        if (message.method !== method) throw Object.assign(new Error('invalid_endpoint'), { code: 'invalid_endpoint' })
        if (closed) throw Object.assign(new Error('disabled'), { code: 'disabled' })
        request.signal?.throwIfAborted?.()
        const payload = message.payload ?? {}
        if (endpoint === 'snapshot') {
          result = { ok: true, value: lan.view() }
        } else if (endpoint === 'messages') {
          result = { ok: true, value: await messagesPage({ store, lan, payload }) }
        } else if (endpoint === 'command') {
          result = { ok: true, value: await dispatch({ store, speaker, gate, lan, command: payload }) }
        } else if (endpoint === 'watch') {
          await waitForChange(store, Number(payload.since ?? -1), request.signal)
          result = { ok: true, value: lan.view() }
        } else {
          throw Object.assign(new Error('invalid_endpoint'), { code: 'invalid_endpoint' })
        }
      } catch (error) {
        const normalized = publicError(error, request.signal)
        result = { ok: false, error: normalized }
      }
      return Response.json({ type: 'server-response', rpcId: message.rpcId, result })
    }

    try {
      for (const endpoint of ['snapshot', 'command', 'messages', 'watch']) {
        const connection = serviceFor('connection')
        disposers.push(
          connection.fetch.register({
            path: `/api/dsh.chatroom/${endpoint}`,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: (request) => handle(endpoint, request),
          }),
        )
      }
      await store.flush()
      // LAN 监听起不来（端口被占）不该让整个插件失败：本机房间照常能用，
      // 只是「加入 / 邀请」栏会显示具体原因。
      await lan.start()
      // 这一份实例从此刻起在跑：探针要拿这个时间去比磁盘，别用模块自己的求值时间
      // （热重载只重新求值改过的文件，没改的模块时间会一直停在老地方）。
      markApplied()
      return async () => {
        closed = true
        runtime.store = null
        runtime.speaker = null
        runtime.lan = null
        // 还在等本机点按钮的那几条，随插件一起作废：留着只会让回合收不干净。
        gate.dispose()
        await lan.dispose()
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            await dispose()
          } catch (error) {
            log('dispose failed', error)
          }
        }
        await store.close()
      }
    } catch (error) {
      gate.dispose()
      await lan.dispose()
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          await dispose()
        } catch {
          /* 已经失败的路上不再制造第二个错误 */
        }
      }
      await store.close()
      throw error
    }
  })
}
