/**
 * B 案（2026-11-27）：租户静态 IP 派生与 patch 绑定注入。
 * 背景：新版容器内 DSH 的 webserver 护栏拒绑 0.0.0.0，patch 又必须启动前烘好
 * ——IP 只能由「受管网段 + 端口偏移」确定性派生，本测钉死派生数学与三链注入。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A2/A3 用例要驱动 docker.service 的真实建网/inspect 流程——mock 掉 CLI 层，
// 纯函数用例不碰它（顶层 mock 对静态 import 的纯函数无副作用）
vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

import { tenantIpFromSubnet } from '../src/services/docker.service.js'

describe('tenantIpFromSubnet（受管网段 → 静态 IP 派生）', () => {
  it('/24 基址偏移：offset 10 → x.x.x.10', () => {
    expect(tenantIpFromSubnet('172.30.77.0/24', 10)).toBe('172.30.77.10')
    expect(tenantIpFromSubnet('172.30.77.0/24', 14)).toBe('172.30.77.14')
  })

  it('/16 也能算（daemon 自动派段的退让形）', () => {
    expect(tenantIpFromSubnet('172.20.0.0/16', 10)).toBe('172.20.0.10')
    expect(tenantIpFromSubnet('172.20.0.0/16', 300)).toBe('172.20.1.44')
  })

  it('非零基址的段按网络地址起算', () => {
    expect(tenantIpFromSubnet('10.11.12.0/24', 11)).toBe('10.11.12.11')
  })

  it('越界/非法输入 → null（宁缺毋错烘）', () => {
    expect(tenantIpFromSubnet('172.30.77.0/24', 255)).toBeNull() // 广播位不可取
    // A4 改判（2026-11-28）：offset=1 是网关的合法位——旧断言 toBeNull 正是
    // "建网从未带 --subnet"的帮凶（gw 恒 null），现在钉回正面契约
    expect(tenantIpFromSubnet('172.30.77.0/24', 1)).toBe('172.30.77.1')
    expect(tenantIpFromSubnet('172.30.77.0/24', 0)).toBeNull()
    expect(tenantIpFromSubnet('172.30.77.5/24', 10)).toBe('172.30.77.15') // 基址带尾数仍单调
    expect(tenantIpFromSubnet('not-a-cidr', 10)).toBeNull()
    expect(tenantIpFromSubnet('', 10)).toBeNull()
    expect(tenantIpFromSubnet(undefined, 10)).toBeNull()
    expect(tenantIpFromSubnet('172.30.77.0/8', 10)).toBeNull() // /8 超管（误配拒算）
    expect(tenantIpFromSubnet('172.30.77.0/31', 10)).toBeNull() // 太小的段
    expect(tenantIpFromSubnet('999.1.1.0/24', 10)).toBeNull()
    expect(tenantIpFromSubnet('fd00::/64', 10)).toBeNull() // 只支持 v4
  })
})

describe('tenantPatch(port, hostIp) 注入', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('hostIp 给定 → patch 写具体 IP；null → 落回 0.0.0.0（降级旧形）', async () => {
    const { userService } = await import('../src/services/user.service.js')
    const withIp = userService.tenantPatch(40002, '172.30.77.10')
    expect(withIp).toContain("host: '172.30.77.10'")
    expect(withIp).not.toContain("host: '0.0.0.0'")
    const fallback = userService.tenantPatch(40002, null)
    expect(fallback).toContain("host: '0.0.0.0'")
    // trustedHosts 不受影响（两形同含子域 authority 派生逻辑）
    expect(withIp).toContain('trustedHosts:')
  })
})

describe('A2/A3：tenantStaticIp 建网自愈与派段逃生门（2026-11-28 审核刀）', () => {
  // 模块级 _tenantNet/_tenantSubnet/TENANT_SUBNET 常量都是首次 import 定死——
  // 每例 resetModules + 动态 import 取干净实例，杜绝跨例污染
  async function freshService(env = {}) {
    vi.resetModules()
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
    const mod = await import('../src/services/docker.service.js')
    const { execFile } = await import('node:child_process')
    execFile.mockReset()
    return { dockerService: mod.dockerService, execFile }
  }
  const run = (execFile, impl) =>
    execFile.mockImplementation((cmd, args, opts, cb) => impl(args, cb))
  const isNet = (args, verb) => args[0] === 'network' && args[1] === verb

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('A2：网段探不到 → 主动建网后再探，不再落回 0.0.0.0 旧形', async () => {
    const { dockerService, execFile } = await freshService()
    let inspected = 0
    run(execFile, (args, cb) => {
      if (isNet(args, 'inspect')) {
        inspected++
        if (inspected === 1) return cb(new Error('Error: No such network: dsh-tenant-net'))
        return cb(null, '172.30.77.0/24\n', '')
      }
      if (isNet(args, 'create')) return cb(null, 'deadbeef\n', '')
      cb(new Error('unexpected: ' + args.join(' ')))
    })
    const ip = await dockerService.tenantStaticIp(31005)
    expect(ip).toBe('172.30.77.15') // 段基址+10+(31005-31000)
    const created = execFile.mock.calls.filter((c) => isNet(c[1], 'create'))
    expect(created.length).toBe(1) // 建网确被触发（旧行为：只探不建，直接 null）
    expect(created[0][1]).toContain('--subnet')
  })

  it('A3：DSH_TENANT_SUBNET=空串 → 建网不带 --subnet 交给 daemon，段按实际派生', async () => {
    const { dockerService, execFile } = await freshService({ DSH_TENANT_SUBNET: '' })
    let inspected = 0
    run(execFile, (args, cb) => {
      if (isNet(args, 'create')) return cb(null, 'cafef00d\n', '')
      if (isNet(args, 'inspect')) {
        inspected++
        if (inspected === 1) return cb(new Error('Error: No such network: dsh-tenant-net'))
        return cb(null, '172.18.0.0/16\n', '') // daemon 无 --subnet 自派的段
      }
      cb(new Error('unexpected: ' + args.join(' ')))
    })
    const ip = await dockerService.tenantStaticIp(31001)
    expect(ip).toBe('172.18.0.11') // daemon 派的段照样可用
    const createArgs = execFile.mock.calls.find((c) => isNet(c[1], 'create'))[1]
    expect(createArgs).not.toContain('--subnet') // 空串逃生门真的生效（旧 || 链会被默认段顶回）
  })

  it('A3：建网失败（daemon 不给力）→ 返回 null 落旧形，且下轮会再试（失败不缓存死）', async () => {
    const { dockerService, execFile } = await freshService({ DSH_TENANT_SUBNET: '172.30.77.0/24' })
    let creates = 0
    run(execFile, (args, cb) => {
      if (isNet(args, 'inspect')) return cb(new Error('No such network'))
      if (isNet(args, 'create')) {
        creates++
        return cb(new Error('Error response from daemon: operation not permitted'))
      }
      cb(new Error('unexpected: ' + args.join(' ')))
    })
    expect(await dockerService.tenantStaticIp(31002)).toBeNull()
    expect(await dockerService.tenantStaticIp(31002)).toBeNull()
    expect(creates).toBe(2) // 每轮重试——降级是暂时的，真相追得上
  })

  it('B1：retag 遇第三方联网关系 → 整体拒动，一条 disconnect 都不发', async () => {
    const { dockerService, execFile } = await freshService({ DSH_TENANT_SUBNET: '172.30.77.0/24' })
    dockerService._tenantSubnet = '172.30.77.0/24' // 跳过建网探测前置
    run(execFile, (args, cb) => {
      if (args[0] === 'inspect') return cb(null, 'my-internal=10.9.9.9 ' + 'bridge=172.17.0.5 ', '')
      cb(new Error('不该有第二条命令: ' + args.join(' ')))
    })
    const r = await dockerService.retagTenantIp('dsh-swtc-x', '172.30.77.10')
    expect(r).toBe('skip')
    // 拒动的实证：没有任何 disconnect/connect 落 CLI
    const mutators = execFile.mock.calls.filter(
      (c) => c[1]?.[0] === 'network' && ['disconnect', 'connect'].includes(c[1]?.[1]),
    )
    expect(mutators).toEqual([])
  })

  it('B1 回归：只在 bridge 的存量容器照常迁入并钉 IP（收窄不误伤正题）', async () => {
    const { dockerService, execFile } = await freshService({ DSH_TENANT_SUBNET: '172.30.77.0/24' })
    dockerService._tenantSubnet = '172.30.77.0/24'
    run(execFile, (args, cb) => {
      if (args[0] === 'inspect') return cb(null, 'bridge=172.17.0.6 ', '')
      cb(null, '', '')
    })
    const r = await dockerService.retagTenantIp('dsh-swtc-y', '172.30.77.11')
    expect(r).toBe('retagged')
    const args = execFile.mock.calls.map((c) => c[1])
    expect(args.some((a) => a[1] === 'disconnect' && a[2] === 'bridge')).toBe(true)
    expect(
      args.some((a) => a[1] === 'connect' && a.includes('--ip') && a.includes('172.30.77.11')),
    ).toBe(true)
  })
})
