/**
 * 永久挂起（方案 C，2026-12-09）回归位
 *
 * 覆盖三块：
 *   1) service 语义：理由必填、记账四字段、解除清账、空闲时钟重置、
 *      置位时非 running 容器顺手拉起（复用 ensureContainer 编排链）
 *   2) cleanup 豁免：挂起的租户 running 不被停、stopped 不被销毁，
 *      且滚动 lastSeenAt（解除后按完整窗口重新计时）
 *   3) 白名单契约：keepAlive 系字段必须在 USER_OWNED_FIELDS——
 *      漏登曾被 $unset 抹掉 patchHostMode 酿成乒乓（判例 2026-11-28），
 *      挂起账丢失=用户以为挂着、半夜照样被 idle-destroy，更阴
 *
 * 隔离同 cleanup.test.js 判例：清历史用户 + mock 销毁调用，绝不碰真 Docker。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { userService } from '../src/services/user.service.js'
import { dockerService } from '../src/services/docker.service.js'
import { dataService } from '../src/services/data.service.js'
import { credentialService } from '../src/services/credential.service.js'
import { USER_OWNED_FIELDS } from '../src/services/state.store.js'
import { isolateOpsLog } from './ops-log-isolation.js'

isolateOpsLog(dataService)

const ADDR = 'jndwretndumoqbt2uauclmfmx7xbqjykva'
const NAME = `dsh-swtc-${ADDR}`

function seedUser(extra = {}) {
  userService.state.swtcUsers[ADDR] = {
    port: 31000,
    lastSeenAt: Date.now(),
    containerStatus: 'running',
    ...extra,
  }
}

describe('永久挂起·service 语义', () => {
  beforeEach(() => {
    Object.keys(userService.state.swtcUsers || {}).forEach((a) => {
      delete userService.state.swtcUsers[a]
    })
    vi.spyOn(userService, '_saveState').mockResolvedValue(undefined)
    vi.spyOn(dockerService, 'stopContainer').mockResolvedValue(undefined)
    vi.spyOn(dockerService, 'removeContainer').mockResolvedValue(undefined)
    // 资格默认 CWT 持有（12-10 资格闸后显式钉住，不吃真实台账）
    vi.spyOn(credentialService, 'isExemptSync').mockReturnValue(true)
    vi.spyOn(credentialService, 'isAdmSync').mockReturnValue(false)
  })
  afterEach(() => vi.restoreAllMocks())

  it('无 CWT 非管理员 → 403 拒挂起，账不动（12-10 用户指正的资格面）', async () => {
    seedUser()
    credentialService.isExemptSync.mockReturnValue(false)
    await expect(userService.setKeepAlive(ADDR, '想挂机')).rejects.toMatchObject({
      statusCode: 403,
      code: 'KEEP_ALIVE_REQUIRES_CWT',
    })
    expect(userService.state.swtcUsers[ADDR].keepAlive).toBeUndefined()
  })

  it('管理员身份（非 CWT）也可挂 → 过闸', async () => {
    seedUser()
    credentialService.isAdmSync.mockReturnValue(true)
    const r = await userService.setKeepAlive(ADDR, '值守巡检任务')
    expect(r.keepAlive).toBe(true)
  })

  it('理由缺失/全空格 → 400 拒，账不动', async () => {
    seedUser()
    for (const bad of ['', '   ', null, undefined]) {
      await expect(userService.setKeepAlive(ADDR, bad)).rejects.toMatchObject({
        statusCode: 400,
        code: 'KEEP_ALIVE_REASON_REQUIRED',
      })
    }
    expect(userService.state.swtcUsers[ADDR].keepAlive).toBeUndefined()
  })

  it('置位：四字段落账 + 空闲时钟重置 + 超长理由截 200', async () => {
    seedUser({ lastSeenAt: Date.now() - 99 * 60000 })
    const r = await userService.setKeepAlive(ADDR, '每天凌晨 3 点有定时报告任务'.padEnd(260, 'x'))
    const u = userService.state.swtcUsers[ADDR]
    expect(r).toMatchObject({ ok: true, keepAlive: true })
    expect(u.keepAlive).toBe(true)
    expect(u.keepAliveReason.length).toBe(200)
    expect(u.keepAliveAt).toBeGreaterThan(0)
    expect(u.keepAliveBy).toBe('user')
    expect(Date.now() - u.lastSeenAt).toBeLessThan(5000)
  })

  it('置位时容器不在跑 → 顺手拉起（ensureContainer）；running 则不打扰', async () => {
    seedUser({ containerStatus: 'destroyed' })
    const ensure = vi.spyOn(userService, 'ensureContainer').mockResolvedValue(undefined)
    await userService.setKeepAlive(ADDR, '定时任务')
    expect(ensure).toHaveBeenCalledWith(ADDR)
    ensure.mockClear()
    seedUser({ containerStatus: 'running' })
    await userService.setKeepAlive(ADDR, '定时任务')
    expect(ensure).not.toHaveBeenCalled()
  })

  it('拉起失败不吞挂起账（记账与运行态分离，管理台可见真相）', async () => {
    seedUser({ containerStatus: 'stopped' })
    vi.spyOn(userService, 'ensureContainer').mockRejectedValue(new Error('port full'))
    const r = await userService.setKeepAlive(ADDR, '定时任务')
    expect(r).toMatchObject({ ok: true, keepAlive: true, booted: false })
    expect(userService.state.swtcUsers[ADDR].keepAlive).toBe(true)
  })

  it('解除：四字段全清 + 时钟重置（解除点=新窗口起点）', async () => {
    seedUser({ keepAlive: true, keepAliveReason: '旧理由', keepAliveAt: 1, keepAliveBy: 'user' })
    const r = await userService.clearKeepAlive(ADDR)
    const u = userService.state.swtcUsers[ADDR]
    expect(r).toMatchObject({ ok: true, keepAlive: false, was: true })
    for (const f of ['keepAlive', 'keepAliveReason', 'keepAliveAt', 'keepAliveBy']) {
      expect(u[f]).toBeUndefined()
    }
  })
})

describe('永久挂起·cleanup 豁免', () => {
  beforeEach(() => {
    Object.keys(userService.state.swtcUsers || {}).forEach((a) => {
      delete userService.state.swtcUsers[a]
    })
    userService.state.cleanupPolicy = { stopTimeoutMs: 15 * 60000, destroyTimeoutMs: 60 * 60000 }
    vi.spyOn(userService, '_saveState').mockResolvedValue(undefined)
    vi.spyOn(dockerService, 'stopContainer').mockResolvedValue(undefined)
    vi.spyOn(dockerService, 'removeContainer').mockResolvedValue(undefined)
    vi.spyOn(userService, '_snapshotWorkspace').mockResolvedValue(undefined)
    // 活动探测：一律判"无活动"（若豁免失效，挂起租户会被正常停掉——正好测出来）
    vi.spyOn(userService, 'isContainerActive').mockResolvedValue(false)
  })
  afterEach(() => vi.restoreAllMocks())

  it('挂起 + running + 远超空闲阈值 → 不停止，且滚动 lastSeenAt', async () => {
    const old = Date.now() - 24 * 3600000 // 24h 没露面
    seedUser({ keepAlive: true, lastSeenAt: old })
    await userService.cleanupIdleContainers()
    expect(dockerService.stopContainer).not.toHaveBeenCalled()
    expect(userService.state.swtcUsers[ADDR].lastSeenAt).toBeGreaterThan(old)
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('running')
  })

  it('挂起 + stopped + 超销毁阈值 → 不销毁', async () => {
    seedUser({
      keepAlive: true,
      containerStatus: 'stopped',
      stoppedAt: Date.now() - 24 * 3600000,
      lastSeenAt: Date.now() - 24 * 3600000,
    })
    await userService.cleanupIdleContainers()
    expect(dockerService.removeContainer).not.toHaveBeenCalled()
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('stopped')
  })

  it('对照组：没挂起的同样空闲 → 照停（豁免不是全局放松）', async () => {
    seedUser({ lastSeenAt: Date.now() - 24 * 3600000 })
    await userService.cleanupIdleContainers()
    expect(dockerService.stopContainer).toHaveBeenCalledWith(NAME, expect.any(Number))
  })

  it('解除挂起后回到正常回收（下一轮空闲即停）', async () => {
    seedUser({ keepAlive: true, lastSeenAt: Date.now() - 24 * 3600000 })
    await userService.cleanupIdleContainers()
    expect(dockerService.stopContainer).not.toHaveBeenCalled()
    await userService.clearKeepAlive(ADDR) // lastSeenAt 被重置到现在
    await userService.cleanupIdleContainers() // 窗口未满 → 还不停
    expect(dockerService.stopContainer).not.toHaveBeenCalled()
    userService.state.swtcUsers[ADDR].lastSeenAt = Date.now() - 24 * 3600000 // 模拟又闲满
    await userService.cleanupIdleContainers()
    expect(dockerService.stopContainer).toHaveBeenCalled()
  })
})

describe('永久挂起·限时豁免（2026-12-10 补丁：挂机户不被额度击毙）', () => {
  beforeEach(() => {
    Object.keys(userService.state.swtcUsers || {}).forEach((a) => {
      delete userService.state.swtcUsers[a]
    })
    userService.state.usageLimit = { enabled: true, dailyMinutes: 120, checkIntervalMs: 60000 }
    userService.state.usages = {}
    vi.spyOn(userService, '_saveState').mockResolvedValue(undefined)
    vi.spyOn(dockerService, 'stopContainer').mockResolvedValue(undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  it('挂起 + 用量远超限额 → 限时检查不停它（否则 24h 常驻goal落空）', async () => {
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
    userService.state.swtcUsers[ADDR] = {
      port: 31000,
      lastSeenAt: Date.now(),
      containerStatus: 'running',
      keepAlive: true,
    }
    userService.state.usages[ADDR] = { date: today, ms: 300 * 60000, minutes: 300 }
    await userService.checkUsageLimitAndStop()
    expect(dockerService.stopContainer).not.toHaveBeenCalled()
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('running')
  })

  it('没挂起的超限额户 → 照停（豁免是挂起的特权，不是普惠）', async () => {
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
    userService.state.swtcUsers[ADDR] = {
      port: 31000,
      lastSeenAt: Date.now(),
      containerStatus: 'running',
    }
    userService.state.usages[ADDR] = { date: today, ms: 300 * 60000, minutes: 300 }
    expect(() => userService.ensureUsageAllowed(ADDR)).toThrow(/已达上限/)
    // 挂起后同用量直接放行（启动前闸的豁免面）
    userService.state.swtcUsers[ADDR].keepAlive = true
    expect(() => userService.ensureUsageAllowed(ADDR)).not.toThrow()
    delete userService.state.swtcUsers[ADDR].keepAlive
    await userService.checkUsageLimitAndStop()
    expect(dockerService.stopContainer).toHaveBeenCalled()
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('stopped')
  })
})

import http2 from 'node:http'

describe('围栏冒烟探针（12-10 刀）', () => {
  let server = null
  let mode = 'deny'

  beforeAll(async () => {
    server = http2.createServer((req, res) => {
      req.resume() // 必须排空 POST body，否则 'end' 不触发（探针干等的真因）
      req.on('end', () => {
        if (mode === 'deny') {
          res.writeHead(403, { 'cache-control': 'no-store' })
          res.end('forbidden')
        } else {
          res.writeHead(401)
          res.end('unauthorized')
        }
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
  })
  afterAll(() => server?.close())
  beforeEach(() => {
    Object.keys(userService.state.swtcUsers || {}).forEach((a) => {
      delete userService.state.swtcUsers[a]
    })
    vi.spyOn(userService, '_saveState').mockResolvedValue(undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  const internalPort = () => server.address().port

  it('对外 Host 被 403 forbidden 拒 → denied：台账留痕 + Host 记名', async () => {
    mode = 'deny'
    userService.state.swtcUsers[ADDR] = { port: 31000, containerStatus: 'running' }
    vi.spyOn(userService, 'externalAuthority').mockReturnValue('tenant.example.test:8550')
    const r = await userService._verifyTenantFence(ADDR, internalPort())
    expect(r).toBe('denied')
    const u = userService.state.swtcUsers[ADDR]
    expect(u.fenceDeniedAt).toBeGreaterThan(0)
    expect(u.fenceDeniedHost).toBe('tenant.example.test:8550')
  })

  it('401（围栏已过差登录态）→ ok 且自动销旧账', async () => {
    mode = 'allow'
    userService.state.swtcUsers[ADDR] = {
      port: 31000,
      containerStatus: 'running',
      fenceDeniedAt: 1,
      fenceDeniedHost: 'x',
    }
    vi.spyOn(userService, 'externalAuthority').mockReturnValue('tenant.example.test:8550')
    const r = await userService._verifyTenantFence(ADDR, internalPort())
    expect(r).toBe('ok')
    expect(userService.state.swtcUsers[ADDR].fenceDeniedAt).toBeUndefined()
  })

  it('纯环回入口（无对外 authority）→ skip，不打探针不写账', async () => {
    userService.state.swtcUsers[ADDR] = { port: 31000, containerStatus: 'running' }
    vi.spyOn(userService, 'externalAuthority').mockReturnValue('127.0.0.1:31000')
    expect(await userService._verifyTenantFence(ADDR, internalPort())).toBe('skip')
    expect(userService.state.swtcUsers[ADDR].fenceDeniedAt).toBeUndefined()
  })
})

describe('永久挂起·记账契约', () => {
  it('keepAlive 系四字段都在 USER_OWNED_FIELDS 白名单（漏登=$unset 抹账判例复发面）', () => {
    for (const f of ['keepAlive', 'keepAliveReason', 'keepAliveAt', 'keepAliveBy']) {
      expect(USER_OWNED_FIELDS).toContain(f)
    }
  })
})
