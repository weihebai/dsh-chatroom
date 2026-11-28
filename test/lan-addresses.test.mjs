import test from 'node:test'
import assert from 'node:assert/strict'

import { lanAddresses } from '../src/host/lan.js'

/*
 * 邀请条上那句地址，是对方唯一要抄的东西。装了 WSL2 的 Windows 上，
 * vEthernet 常常排在 WLAN 前面（os.networkInterfaces 的顺序没有保证），
 * 只取 addresses[0] 就会把 172.22.x.x 递给对方 —— 抄过去一直超时，
 * 而人看着「地址明明写对了」。这几条钉住排序与标记。
 */

const nic = (address, family = 'IPv4', internal = false) => ({ address, family, internal })

test('地址排序：真实网卡在前，WSL / Hyper-V 这类虚拟网卡压到后面（带 virtual 标记）', () => {
  const fake = {
    'vEthernet (WSL (Hyper-V firewall))': [nic('172.22.80.1')],
    'vEthernet (Default Switch)': [nic('172.28.16.1')],
    WLAN: [nic('10.0.51.18')],
    以太网: [nic('192.168.1.7'), nic('fe80::1', 'IPv6')],
  }
  const list = lanAddresses(fake)
  assert.deepEqual(
    list.map((row) => row.address),
    ['192.168.1.7', '10.0.51.18', '172.22.80.1', '172.28.16.1'],
    '192.168 最优先，其次 10.x，虚拟网卡的 172.x 垫底',
  )
  assert.deepEqual(
    list.map((row) => row.virtual),
    [false, false, true, true],
  )
  assert.equal(list[0].name, '以太网', '要能告诉用户这个地址是哪张网卡')
  assert.deepEqual(lanAddresses(fake), list, '同一份网卡表反复调用，顺序必须一样（截图才可复现）')
})

test('地址候选：APIPA、0.0.0.0、回环都不算 —— 那些地址另一台机器到不了', () => {
  const fake = {
    'Loopback Pseudo-Interface 1': [nic('127.0.0.1', 'IPv4', true)],
    '以太网 2': [nic('169.254.31.4')],
    '本地连接* 1': [nic('0.0.0.0')],
    Tailscale: [nic('100.101.102.103')],
  }
  const list = lanAddresses(fake)
  assert.deepEqual(
    list.map((row) => row.address),
    ['100.101.102.103'],
    '只剩那个既不是 APIPA 也不是回环的地址',
  )
  assert.equal(list[0].virtual, true, 'Tailscale 也是虚拟网卡：能用，但要让界面标出来')
})

test('本机真实网卡表：虚拟网卡不会排在真实网卡前面', () => {
  const real = lanAddresses()
  assert.ok(Array.isArray(real))
  const firstVirtual = real.findIndex((row) => row.virtual)
  if (firstVirtual >= 0) {
    assert.ok(
      real.slice(firstVirtual).every((row) => row.virtual),
      '一旦出现虚拟网卡，后面就不许再有真实网卡',
    )
  }
  assert.ok(
    real.every((row) => !/^169\.254\./.test(row.address)),
    'APIPA 不该出现在候选里',
  )
})

/*
 * 对方地址怎么解析。
 *
 * 邀请条上抄来的多半是 IPv4 + 端口，但填自己的人会填错、也会填 IPv6：
 * `fe80::1` 以前会被拆成 host=`fe80:` port=`1`，然后一路走到 fetch failed；
 * `10.0.0.2:99999` 也一样 —— 越界端口能通过校验，报错却看不出所以然。
 */
test('地址解析：IPv4 / 主机名 / 带端口 / 裸 IPv6 / 方括号 IPv6', async () => {
  const { parseTarget, baseUrl } = await import('../src/host/lan.js')

  assert.deepEqual(parseTarget('127.0.0.1'), { host: '127.0.0.1', port: 4399 })
  assert.deepEqual(parseTarget('127.0.0.1:5000'), { host: '127.0.0.1', port: 5000 })
  assert.deepEqual(parseTarget('my-machine:5000'), { host: 'my-machine', port: 5000 })
  assert.deepEqual(parseTarget('http://10.0.0.2:5000/'), { host: '10.0.0.2', port: 5000 })

  // 端口参数优先于地址里写的那个
  assert.deepEqual(parseTarget('10.0.0.2:5000', 7000), { host: '10.0.0.2', port: 7000 })

  // 裸 IPv6：整段都是地址，不能按「最后一个冒号」切开
  assert.deepEqual(parseTarget('fe80::1'), { host: 'fe80::1', port: 4399 })
  assert.deepEqual(parseTarget('[fe80::1]:9000'), { host: 'fe80::1', port: 9000 })
  assert.deepEqual(parseTarget('[::1]'), { host: '::1', port: 4399 })

  // URL 里的 IPv6 必须带方括号
  assert.equal(baseUrl('fe80::1', 4399), 'http://[fe80::1]:4399')
  assert.equal(baseUrl('10.0.0.2', 4399), 'http://10.0.0.2:4399')
})

test('地址解析：端口越界要当场说清，不能一路传到 fetch 才炸', async () => {
  const { parseTarget } = await import('../src/host/lan.js')
  for (const [host, port] of [['10.0.0.2:99999'], ['10.0.0.2', 99999], ['10.0.0.2', 0], ['10.0.0.2', -1]]) {
    assert.throws(
      () => parseTarget(host, port),
      (error) => error.code === 'bad_port',
      `${host} ${port ?? ''} 应当报 bad_port`,
    )
  }
})

/*
 * 地址表要缓存：`status()` 每次投影都调它，而 `os.networkInterfaces()` 是一次系统调用。
 * 缓存生效时，连续调用返回的是**同一个数组**（不是内容相同的新数组）—— 这就是「一次系统调用」。
 */
test('地址表缓存：连续取十次只算一次；显式传网卡表时不缓存', () => {
  const first = lanAddresses()
  for (let i = 0; i < 10; i += 1) {
    assert.equal(lanAddresses(), first, '窗口内应当返回同一份结果（同一个数组）')
  }
  // 显式传表是纯函数：测试要的就是「给定输入给定输出」，不能拿缓存糊弄
  const fake = { WLAN: [{ address: '10.0.0.5', family: 'IPv4', internal: false }] }
  assert.notEqual(lanAddresses(fake), lanAddresses(fake))
  assert.deepEqual(lanAddresses(fake).map((row) => row.address), ['10.0.0.5'])
})
