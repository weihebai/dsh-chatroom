import { networkInterfaces } from 'node:os'

/**
 * LAN 两半共用的东西：常量、局域网地址、一个能看懂 {ok,value} 的 HTTP 小客户端。
 *
 * 为什么不用 DSH 自己那条 connection 通道跨机器：
 * 它是 loopback + cookie + 每进程随机 token，天生不能给局域网用（见 ARCHITECTURE §2）。
 * 所以宿主自己开一个 node:http 监听，凭据是房间码 —— 威胁模型是「同一 WiFi 下可信的人」。
 */

export const DEFAULT_PORT = 4399
export const WAIT_MS = 25_000
export const ASSIGN_TIMEOUT = 45_000
export const PEER_IDLE = 45_000
export const MAX_BODY = 256 * 1024

export const fail = (code, message) => {
  throw Object.assign(new Error(message ?? code), { code })
}

/**
 * 我这份插件有哪些接口能力。跟着 /lan/join 上报给宿主。
 *
 * 老版本不会带这个字段，而它既没有「加入之后补报 agent」的接口、也没有那个界面 ——
 * 于是那台机器进来时屋里就是只有一个人。宿主拿到能力位就能直接说清
 * 「这台是旧版本，重启它的桌面端」，而不是让人对着一张缺了 agent 的成员列猜。
 */
export const BUILD = { agents: 1 }

/**
 * 虚拟网卡的名字特征：这些地址本机自己通，隔壁那台物理机器到不了。
 *
 * 踩过的坑：Windows 上 os.networkInterfaces() 的返回顺序没有保证，装了 WSL2 的机器
 * 里 `vEthernet (WSL (Hyper-V firewall))` 经常排在 WLAN/以太网前面。界面只取
 * addresses[0] 的话，递给对方的邀请地址就是 172.22.x.x —— 抄过去只会一直超时，
 * 而人看着「地址明明是对的」。所以排序时把虚拟网卡压到后面，并带一个 virtual 标记
 * 让界面能直说「这张是虚拟网卡」。
 */
const VIRTUAL_NIC =
  /(vethernet|hyper-v|wsl|vmware|virtualbox|vbox|docker|podman|br-|veth|tap|tun|npcap|loopback|hamachi|tailscale|zerotier|utun)/i

/** 真正的局域网地址排在前面：私网按「最常见」排，其余靠后。 */
function rank(name, address) {
  let score = 0
  if (VIRTUAL_NIC.test(name)) score += 10
  if (/^192\.168\./.test(address)) score += 0
  else if (/^10\./.test(address)) score += 1
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 2
  else score += 3
  return score
}

/**
 * 缓存窗口。`status()` 每次投影都会调它，而 `os.networkInterfaces()` 是一次系统调用 ——
 * 长轮询每 25 秒一轮、每次快照都算一遍，纯属白花。地址变动是「插拔网线」级别的事件，
 * 5 秒的旧值不会误导任何人（界面上也没人指望它实时跟着 DHCP 跳）。
 */
const ADDRESS_TTL_MS = 5000
let addressCache = { at: 0, value: null }

/**
 * 本机在局域网里的 IPv4 地址，按「对方最可能连得上」的顺序排好。
 *
 * 169.254.x.x（APIPA：没拿到 DHCP 时自己编的地址）进不了另一台机器，直接不算候选。
 */
export function lanAddresses(nets) {
  // 显式传了网卡表（测试）就照它算，不缓存：那是「给定输入给定输出」的纯函数。
  if (nets) return computeAddresses(nets)
  const now = Date.now()
  if (addressCache.value && now - addressCache.at < ADDRESS_TTL_MS) return addressCache.value
  const value = computeAddresses(networkInterfaces())
  addressCache = { at: now, value }
  return value
}

function computeAddresses(nets) {
  const out = []
  let index = 0
  for (const [name, list] of Object.entries(nets ?? {})) {
    for (const net of list ?? []) {
      if (net.family !== 'IPv4' || net.internal) continue
      if (/^169\.254\./.test(net.address) || net.address === '0.0.0.0') continue
      out.push({ address: net.address, name, virtual: VIRTUAL_NIC.test(name), at: index++ })
    }
  }
  // 稳定排序：同分保留系统给的顺序，测试与截图才可复现。
  out.sort((a, b) => rank(a.name, a.address) - rank(b.name, b.address) || a.at - b.at)
  return out.map(({ address, name, virtual }) => ({ address, name, virtual }))
}

/**
 * 「地址[:端口]」→ { host, port }。
 *
 * 三种写法都要认：
 *   127.0.0.1:4399 / my-machine:4399 / [fe80::1]:4399 —— 带端口；
 *   fe80::1 —— 裸 IPv6，整段都是地址（冒号多，不能按「最后一个冒号」切开）；
 *   127.0.0.1 —— 只有地址，端口用默认值。
 *
 * 以前只认 `(.*):(\d{1,5})`：`fe80::1` 会被拆成 host=`fe80:` port=`1`，
 * 而且 99999 这种越界端口能一路传下去，最后的报错是一句看不出所以然的 fetch failed。
 */
export function parseTarget(host, port) {
  let raw = String(host ?? '').trim()
  if (!raw) fail('host_required', '要填对方的地址。')
  raw = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '')

  const validPort = (value) => Number.isSafeInteger(value) && value >= 1 && value <= 65535
  const explicit = port === undefined || port === null || port === '' ? null : Number(port)

  let hostPart = raw
  let fromString = null
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw)
  if (bracketed) {
    hostPart = bracketed[1]
    if (bracketed[2] !== undefined) fromString = Number(bracketed[2])
  } else if (/^[^:]+:\d+$/.test(raw)) {
    // 一个冒号：主机名/IPv4 + 端口
    const at = raw.lastIndexOf(':')
    hostPart = raw.slice(0, at)
    fromString = Number(raw.slice(at + 1))
  }
  // 其余情况（含裸 IPv6）整段当地址，不加端口

  if (explicit !== null) {
    if (!validPort(explicit)) fail('bad_port', `端口 ${String(port)} 不在 1–65535 之间。`)
    return { host: hostPart, port: explicit }
  }
  if (fromString !== null) {
    if (!validPort(fromString)) fail('bad_port', `端口 ${fromString} 不在 1–65535 之间。`)
    return { host: hostPart, port: fromString }
  }
  return { host: hostPart, port: DEFAULT_PORT }
}

/** URL 里的 IPv6 必须带方括号，否则 `http://fe80::1:4399` 会被当成别的东西。 */
export function baseUrl(host, port) {
  const name = String(host ?? '')
  const bracketed = name.startsWith('[') || !name.includes(':') ? name : `[${name}]`
  return `http://${bracketed}:${port}`
}

function unwrap(payload) {
  if (payload && payload.ok === true) return payload.value
  const error = (payload && payload.error) || {}
  throw Object.assign(new Error(error.message || 'LAN 请求没成功'), { code: error.code || 'lan_failed' })
}

/**
 * `fetch` 把真正的原因藏在 `cause` 里：连一个没人监听的端口时，它是一个 AggregateError，
 * `code` 在 `errors[0]` 里。只读 `error.message` 得到的是一句 `fetch failed` ——
 * 对用户等于没说，所以这里把常见的几种翻成人话，其余原样带上 code。
 */
const REASONS = {
  ECONNREFUSED: '对面那台没在监听这个端口',
  ECONNRESET: '连接被对面断掉了',
  EHOSTUNREACH: '网络到不了那台机器',
  ENETUNREACH: '网络到不了那台机器',
  ENOTFOUND: '这个地址查不到',
  EAI_AGAIN: '这个地址暂时解析不出来',
  ETIMEDOUT: '连接超时了',
  EPIPE: '连接断了',
  UND_ERR_CONNECT_TIMEOUT: '连接超时了',
  UND_ERR_SOCKET: '连接中途断了',
}

function reasonOf(error) {
  const seen = new Set()
  let node = error
  while (node && typeof node === 'object' && !seen.has(node)) {
    seen.add(node)
    if (typeof node.code === 'string' && node.code) return REASONS[node.code] ?? node.code
    if (Array.isArray(node.errors)) {
      const inner = node.errors.find((row) => row && typeof row.code === 'string' && row.code)
      if (inner) return REASONS[inner.code] ?? inner.code
    }
    // 没有 code 的时候 `cause.message` 往往还有信息（例如端口被 undici 拦掉时的 `bad port`）；
    // 但 `fetch failed` 本身等于没说，不用它。
    if (node !== error && typeof node.message === 'string' && node.message && node.message !== 'fetch failed') {
      return node.message
    }
    node = node.cause
  }
  return null
}

async function request(url, { method = 'GET', body, timeoutMs = 20_000, signal } = {}) {
  const init = { method, headers: {} }
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  init.signal = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') {
      fail('lan_timeout', '对方的机器没有按时回应。')
    }
    // 报给用户看的是「哪台、为什么」，不是内部端点路径：写全 URL 会把人带到 /lan/join 上。
    const target = new URL(url)
    const reason = reasonOf(error)
    fail('lan_unreachable', `连不上 ${target.host}${reason ? `（${reason}）` : ''}。`)
  }
  // 老版本没有这个端点：404 归成「对方插件版本太旧」，上层才能说清原因，
  // 而不是报一句笼统的 lan_bad_response。
  if (response.status === 404) fail('not_found', '对方那台机器的插件版本没有这个接口。')
  let payload
  try {
    payload = await response.json()
  } catch {
    fail('lan_bad_response', `对方的回应不是 JSON（HTTP ${response.status}）。`)
  }
  return unwrap(payload)
}

export const getJson = (url, options) => request(url, options)
export const postJson = (url, body, options = {}) => request(url, { ...options, method: 'POST', body })
