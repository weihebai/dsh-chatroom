import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { freeWhale, isWhaleColor } from './palette.js'

/**
 * 持久化状态。
 *
 * 为什么是自己写一个 JSON 文件、而不是用 ctx.storage 的 kv：
 * 房间状态是一份整体快照（房间 + 成员 + 消息 + 未读游标），读写都是全量，
 * 用 kv 反而要自己拼表。文件放在 profile 目录下
 * （`<profile>/dsh-chatroom/state.json`），profile 备份/迁移会一起带走。
 *
 * 原子性：先写 `state.json.tmp` 再 rename —— Windows 上 rename 覆盖是原子的，
 * 断电最多留一个 tmp，不会写出半个 state.json。
 */

export const SCHEMA = 1

/** 一个全新的状态。self 代表坐在键盘前的这个人。 */
export function emptyState() {
  return {
    schema: SCHEMA,
    revision: 0,
    createdAt: new Date().toISOString(),
    // 人本身不带颜色：虎鲸的色是「在这间屋里坐哪一档」，存在 room.members 上。
    self: { id: 'me', name: '我' },
    // 本机授权：另一台机器派过来的回合要不要执行。三档见 guard.js。
    // 默认只读 —— 新装的机器不替别人的话动本机的工具权限。
    auth: { level: 'readonly' },
    rooms: [],
    bots: [],
    // 加入过的局域网房间。宿主那边的 peerId 每次握手都换，所以这里只留
    // 「连哪里、用哪个房间码」——重启后拿它重新握手，而不是沿用旧身份。
    links: [],
    activeRoomId: null,
  }
}

/** 只认自己认识的形状；坏文件宁可退出也不猜。 */
export function validateState(value) {
  const fail = (code) => {
    throw Object.assign(new Error(code), { code })
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('malformed_state')
  if (value.schema !== SCHEMA) fail('unsupported_schema')
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) fail('malformed_state')
  if (!value.self || typeof value.self.name !== 'string') fail('malformed_state')
  if (!Array.isArray(value.rooms) || !Array.isArray(value.bots)) fail('malformed_state')
  // links 是后加的字段：旧 state.json 没有它，读成空数组即可，不必升 schema。
  if (value.links === undefined) value.links = []
  if (!Array.isArray(value.links)) fail('malformed_state')
  // auth 也是后加的：老 state.json 没有它，按最保守的「只读」补上，绝不默认放行。
  if (value.auth === undefined || value.auth === null || typeof value.auth !== 'object') {
    value.auth = { level: 'readonly' }
  }
  if (!['readonly', 'ask', 'full'].includes(value.auth.level)) value.auth.level = 'readonly'
  // 虎鲸颜色是后加的，而且一开始是「身份」：存在 self 与 bots 上，再映到屋里。
  // 现在它改成「每间屋里的一个座位」：真源只有 room.members[].color。
  // 这两处旧字段留着只会变成第二个真相（改了一处另一处不动），所以读进来就抹掉。
  delete value.self.color
  delete value.self.colorPicked
  for (const bot of value.bots) {
    if (!bot) continue
    delete bot.color
    delete bot.colorPicked
  }
  for (const room of value.rooms) {
    /**
     * activity 是「此刻谁在发言 / 正在打字的草稿」，纯瞬时事实：重启之后那一轮早就不在了，
     * 留着只会让界面一直显示「某某正在发言」而永远等不到收尾（进程里已经没有对应回合）。
     * 落盘时也排除了它（见 Store#save 的 replacer），这里再兜一次旧版本写下的存档。
     */
    if (room && typeof room === 'object') room.activity = null
    if (!room || !Array.isArray(room.members)) continue
    const used = new Set()
    for (const member of room.members) {
      if (!member) continue
      // 老存档里的成员色是上一个版本写的，认得就照原样留着 —— 那是当时的选择。
      // 认不出来（更老的存档、手改过的 state.json）才按屋里第几个铺一种，
      // 一屋子人不会全是同一个色。
      if (!isWhaleColor(member.color)) member.color = freeWhale(used)
      used.add(member.color)
    }
  }
  return value
}

/** 落盘失败的重试节奏。Windows 上 rename 撞上杀毒/索引器是常见的**瞬时**错误。 */
const SAVE_RETRY_MS = [200, 1000, 3000]

/** 哪些错误值得重试：文件被占用（EPERM/EBUSY/EACCES）、句柄用光（EMFILE/ENFILE/EAGAIN）。 */
const RETRYABLE_SAVE = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE', 'EAGAIN'])

const nodeFs = { mkdir, open, readFile, rename }

export class Store {
  #file
  #state
  #fs
  #retryMs
  #log
  #listeners = new Set()
  #timer = null
  #saving = null
  #closed = false

  constructor(file, state, { fs = nodeFs, retryMs = SAVE_RETRY_MS, log = () => {} } = {}) {
    this.#file = file
    this.#state = state
    this.#fs = fs
    this.#retryMs = retryMs
    this.#log = log
  }

  static async open(dir, options = {}) {
    const fs = options.fs ?? nodeFs
    const file = join(dir, 'state.json')
    await fs.mkdir(dir, { recursive: true })
    let state
    try {
      const raw = await fs.readFile(file, 'utf8')
      state = validateState(JSON.parse(raw))
    } catch (error) {
      if (error && error.code === 'ENOENT') state = emptyState()
      else if (error instanceof SyntaxError) {
        // 坏文件不静默丢弃：改名留档，再从空状态起步，用户还能自己捞回来。
        await fs.rename(file, `${file}.broken-${Date.now()}`).catch(() => {})
        state = emptyState()
      } else throw error
    }
    return new Store(file, state, options)
  }

  get state() {
    return this.#state
  }

  /** 每次真正改动状态后调用：revision +1 是给客户端做「有没有变化」的唯一凭据。 */
  commit(mutate) {
    if (this.#closed) throw Object.assign(new Error('closed'), { code: 'closed' })
    const before = this.#state.revision
    const result = mutate(this.#state)
    this.#state.revision = before + 1
    this.#scheduleSave()
    for (const listener of this.#listeners) {
      try {
        listener(this.#state.revision)
      } catch {
        /* 监听器自己的错误不该破坏写入 */
      }
    }
    return result
  }

  /** 只读事务：不改 revision、不落盘。 */
  inspect(read) {
    return read(this.#state)
  }

  /**
   * 叫醒等着的界面：有新情况（有人要本机授权），但状态本身没变。
   *
   * 授权队列只活在内存里，不写 state.json —— 一条待授权是「此刻」的事，
   * 重启之后那个回合早就不在了，落盘只会让界面重启后挂着一张点不动的卡片。
   * 但客户端的 watch 只认 revision，所以这里把 revision 推一格：不落盘、
   * 不触发保存，纯粹是给长轮询一个「现在去看看」的信号。
   */
  notify() {
    if (this.#closed) return
    this.#state.revision += 1
    for (const listener of this.#listeners) {
      try {
        listener(this.#state.revision)
      } catch {
        /* 监听器自己的错误不该破坏通知 */
      }
    }
  }

  subscribe(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #scheduleSave() {
    if (this.#timer) return
    this.#timer = setTimeout(() => {
      this.#timer = null
      void this.#save()
    }, 120)
    this.#timer.unref?.()
  }

  async flush() {
    if (this.#timer) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    await this.#save()
  }

  #save() {
    /**
     * 一次真正的写盘：开 tmp → 写 → fsync → 关 → rename。
     *
     * fsync 不能省：不落盘就 rename 的话，断电之后可能是「文件在、内容是空的」——
     * 那比「文件不存在」难查得多（空文件会被当成坏 JSON 改名留档，用户以为数据没了）。
     * 缩进也去掉：这份东西没人读，只有 JSON.parse 读；每多一个空格都是白写的字节。
     */
    const write = async () => {
      const body = JSON.stringify(this.#state, (key, value) => (key === 'activity' ? undefined : value))
      const tmp = `${this.#file}.tmp`
      const handle = await this.#fs.open(tmp, 'w')
      try {
        await handle.writeFile(body, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await this.#fs.rename(tmp, this.#file)
    }
    /**
     * 失败要退避重试，而且**绝不能把拒绝抛出去**。
     *
     * 这条链有两个入口：`flush()`（有人 await）和 120ms 去抖的定时器（`void this.#save()`）。
     * 定时器那条路没人接返回值 —— 一次 EPERM 就变成未处理的拒绝，而 Node 把它当未捕获
     * 异常，进程直接退出。所以这里把错误吞在内部、只记日志，并给出最终失败这一次的日志。
     */
    const run = async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await write()
          return
        } catch (error) {
          const wait = this.#retryMs[attempt]
          const retryable = RETRYABLE_SAVE.has(error?.code)
          if (!retryable || wait === undefined) {
            this.#log('state_save_failed', { attempt, error: String(error?.message ?? error) })
            return
          }
          this.#log('state_save_retry', { attempt, wait, error: String(error?.message ?? error) })
          await new Promise((resolve) => setTimeout(resolve, wait))
        }
      }
    }
    // 串行化写入：后一次一定读到前一次的结果。
    const next = (this.#saving ?? Promise.resolve()).then(run, run)
    this.#saving = next.catch(() => {})
    return next
  }

  async close() {
    this.#closed = true
    this.#listeners.clear()
    await this.flush()
    await this.#saving?.catch(() => {})
  }
}

export const newId = (prefix) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`

/**
 * 房间码：去掉容易看错的 0/O/1/I，6 位，念得出来、抄得下来。
 *
 * 它是进屋的凭据，所以用 `crypto.randomInt` 取，不用 `Math.random` —— 后者是可预测的
 * 伪随机，猜码的人本来就已经能对着 4399 打满速。兜底那一档也走同一个字母表：
 * `randomUUID` 的十六进制只有 16 个字符可选，取 6 位比正式路径少 64 倍的取值空间。
 */
export function newRoomCode(taken = new Set()) {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
  const pick = () => Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const code = pick()
    if (!taken.has(code)) return code
  }
  return pick()
}
