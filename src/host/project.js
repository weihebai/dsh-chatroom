import { autoRoundLimit, unreadOf } from './rooms.js'
import { isWhaleColor } from './palette.js'

/**
 * 给客户端的投影：只给面板需要的字段，消息截到最近 200 条。
 *
 * 两个额外的入参都不是状态，而是「此刻谁在看」和「这台机器现在的 LAN 情况」：
 *   viewerId —— 未读游标要按看的人算。LAN 那台机器看的是它自己成员的游标，
 *               而不是本机 self 的游标（否则每台机器都会显示别人的未读数）。
 *   lan      —— 监听端口、局域网地址、在线 peer。存在内存里，不落盘：
 *               在线与否是瞬时事实，写进 state.json 只会让重启后显示假在线。
 *
 * 导出是给 QA 渲染工具用的：它要在没有 DSH 外壳的情况下复用同一份投影与分发。
 */

export const PROJECTION_MESSAGES = 200
/** 往回翻一页的默认条数与上限。上限就是投影窗口：一页从不超过屏幕上能显示的那一整屏。 */
export const PAGE_DEFAULT = 100
export const PAGE_MAX = 200

/**
 * 往回翻一页历史。
 *
 * 投影只带最近 200 条，房间能存 4000 条。没有这一步，说满 200 句之后那些话在界面上
 * 就等于不存在了 —— 界面上只留一句「只显示最近 200 条」，用户既翻不回去，
 * 也不知道到底还留着多少。这里只读、不改状态：给的是「严格早于 beforeSeq 的最后 limit 条」，
 * 外加「还有没有更早的」。
 */
export function pageMessages(room, { beforeSeq, limit } = {}) {
  const rows = room.messages
  const requested = Number(beforeSeq)
  // 不给 beforeSeq 就当作「从最新一条往前翻」：这样调用方少一个必须传的参数。
  const before = Number.isFinite(requested) ? requested : rows.length ? rows[rows.length - 1].seq + 1 : 1
  const size = Math.max(1, Math.min(PAGE_MAX, Math.trunc(Number(limit)) || PAGE_DEFAULT))
  const older = rows.filter((row) => row.seq < before)
  const page = older.slice(-size)
  return {
    messages: page,
    hasMore: older.length > page.length,
    firstSeq: page.length ? page[0].seq : null,
    // 这间屋子现在存着多少条：界面据此能说清「翻到的位置」而不只是「还有」。
    total: rows.length,
  }
}

/**
 * 给**加入方**的投影：只含它所在的那一间屋，别人的 peerId 一个都不带。
 *
 * 为什么不能直接复用 project()：那份投影是给本机界面用的，里面有全部房间（连着房间码）、
 * links（宿主自己当加入方时用的房间码）、bots（含 cwd 与 sessionId）。而 peerId 是
 * 除 /lan/join 外所有 LAN 端点的唯一凭据 —— 把它发给别人，等于把「冒充他发言、
 * 领走他的派发、把他踢出屋子」的能力一起发出去。所以这里按查看者裁一遍：
 *
 *   - rooms 只留 peer.roomId 这一间，其余（连同它们的 code）不出现；
 *   - links / bots 不出现：加入方的镜像只读 rooms，用不上这两样；
 *   - 成员的 owner：本人那组仍是自己的 peerId（他自己的凭据，他本来就知道），
 *     本机的人仍是 'local'，其余机器一律折成 'other' —— 也就分得出「是不是我这组的」；
 *   - lan.peers 去掉 id：在线列表只用于显示有几台机器，不需要凭据。
 */
export function projectForPeer(state, peer, extra = {}) {
  const room = state.rooms.find((row) => row.id === peer?.roomId) ?? null
  // 先裁状态再走同一份投影：镜像需要的字段（unread/truncated/activity 的算法）只有一处。
  const scoped = { ...state, rooms: room ? [room] : [], activeRoomId: room ? room.id : null }
  const view = project(scoped, { ...extra, viewerId: extra.viewerId ?? peer?.selfMemberId })
  view.links = []
  view.bots = []
  for (const row of view.rooms) {
    delete row.rules.decisionModel
    row.members = row.members.map((member) => {
      if (member.owner === peer?.id || member.owner === 'local') return member
      return { ...member, owner: 'other' }
    })
  }
  if (view.lan && Array.isArray(view.lan.peers)) {
    view.lan = {
      ...view.lan,
      peers: view.lan.peers.map(({ id: _id, ...row }) => row),
    }
  }
  return view
}

/**
 * 一间屋「有没有值得让加入方醒一次」的指纹。
 *
 * 长轮询以前比的是全局 revision：宿主上**任何**一间屋有动静，所有加入方都被叫醒，
 * 各自拉一遍跟自己无关的投影。指纹只取这一间屋里界面上会变的东西，别人那间屋
 * 怎么变都不影响它。error 占位是就地改写的（seq 不变），所以带上最后一条的
 * 状态与长度，否则「对面没回上来」这类改写不会让界面刷新。
 */
export function roomSignature(room, viewerId) {
  if (!room) return 'absent'
  const members = room.members
    .map((member) => [member.id, member.name, member.role ?? '', member.color ?? '', member.owner ?? ''].join(':'))
    .join('|')
  const { decisionModel: _decisionModel, ...sharedRules } = room.rules
  const last = room.messages.at(-1)
  const activity = room.activity
    ? Object.keys(room.activity).sort().join(',') + ':' + (room.activity.streaming?.text?.length ?? 0)
    : ''
  return [
    room.nextSeq,
    room.messages.length,
    last ? `${last.seq}:${last.status ?? ''}:${last.text?.length ?? 0}` : '',
    unreadOf(room, viewerId),
    JSON.stringify(sharedRules),
    members,
    activity,
  ].join('~')
}

function projectRules(room) {
  const { decisionModel, ...rules } = room.rules
  rules.maxAutoRounds = autoRoundLimit(rules.maxAutoRounds)
  if (!room.remote && decisionModel) {
    const { apiKey, enabled, url, model } = decisionModel
    rules.decisionModel = { enabled, url, model, hasApiKey: Boolean(apiKey) }
  }
  return rules
}

export function project(state, extra = {}) {
  const viewerId = extra.viewerId ?? state.self.id
  const active = state.rooms.find((room) => room.id === state.activeRoomId) ?? null
  const mine = active?.members.find((member) => member.id === state.self.id) ?? null
  return {
    revision: state.revision,
    // 我的虎鲸颜色是「当前这间屋里的这一档」：换屋子就换成那间屋里我的颜色。
    // colorScope 是能力位：旧宿主把颜色当身份存（没有这个字段），界面据此把
    // 所有选颜色的入口整块收起来 —— 画出来点了也不会按「每间屋一个座位」生效。
    self: {
      id: state.self.id,
      name: state.self.name,
      color: isWhaleColor(mine?.color) ? mine.color : null,
      colorScope: 'room',
    },
    activeRoomId: state.activeRoomId,
    lan: extra.lan ?? { serving: false, port: null, addresses: [], peers: [], error: null },
    links: (state.links ?? []).map((link) => ({
      id: link.id,
      host: link.host,
      port: link.port,
      code: link.code,
      machine: link.machine ?? null,
      hostMachine: link.hostMachine ?? null,
      roomId: link.roomId,
      localRoomId: link.localRoomId,
      status: link.status ?? 'online',
      error: link.error ?? null,
      // 对面是旧版本（没有 /lan/agents）：界面要说清「agent 名单报不过去，得重启那台」。
      hostOld: link.hostOld === true,
    })),
    bots: state.bots.map((bot) => ({
      id: bot.id,
      name: bot.name,
      role: bot.role,
      cwd: bot.cwd ?? null,
      sessionId: bot.sessionId,
      lastError: bot.lastError ?? null,
      lastSpokeAt: bot.lastSpokeAt ?? null,
    })),
    rooms: state.rooms.map((room) => ({
      id: room.id,
      code: room.code,
      name: room.name,
      topic: room.topic,
      createdAt: room.createdAt,
      ownerId: room.ownerId,
      remote: room.remote ?? null,
      rules: projectRules(room),
      activity: room.activity ?? null,
      nextSeq: room.nextSeq,
      // 镜像房间的未读由宿主按「我们这个 peer」算好随投影带过来，本地不重算：
      // 本地没有宿主的 reads 表，重算只会得到「全都没读」。
      unread: room.remote && typeof room.unread === 'number' ? room.unread : unreadOf(room, viewerId),
      // 席位是宿主内部用来认「哪台机器是哪个人」的（那条 link 的 id），
      // 不必也不该推给任何一台加入方：投影里删掉。
      members: room.members.map((member) => {
        const row = { ...member }
        delete row.seat
        return row
      }),
      messages: room.messages.slice(-PROJECTION_MESSAGES),
      // 镜像房间的「还有更早的」由宿主说了算：本机只存着它发来的那 200 条，
      // 按本地条数重算永远是 false —— 加入方就会永远翻不回更早的历史。
      truncated: room.remote ? room.truncated === true : room.messages.length > PROJECTION_MESSAGES,
    })),
  }
}
