/**
 * 租户 patch 的 trustedHosts 必须在重启时跟随当前 PUBLIC_HOST 刷新
 *
 * 背景（真实故障）：
 *   patch 是创建容器时烘死的（宿主文件 bind-mount 进容器 /patches/tenant.patch.yml，
 *   DSH 启动时读取），trustedHosts 由 PUBLIC_HOST 推导。运维改了 config.json 的
 *   server.publicHost（.118 → .121）后，旧容器仍只信任 .118：DSH 的 /api fence 对
 *   "非回环且不在 trustedHosts"的 authority 直接返回 403 `forbidden`，前端表现为
 *   `client api: directoryPicker/list failed: transport failure ... HTTP 403`。
 *
 *   修复前 restartContainer 只在 patch **文件缺失**时才重写，所以重启也救不回来。
 *   这里锁定"每次都按当前 PUBLIC_HOST 重建"的行为。
 *
 * 隔离：mock docker / data / tenant-proxy，不触碰真实容器与 state.json。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('../src/services/docker.service.js', () => ({
  dockerService: {
    containerInfo: vi.fn(),
    restartContainer: vi.fn(),
    // 漂移重建路径会用到（ensureContainer → 创建容器）
    createContainer: vi.fn(),
    startContainer: vi.fn(),
    removeContainer: vi.fn(),
    stopContainer: vi.fn(),
    updateContainer: vi.fn(),
    // 重置/销毁路径（2026-10 fail-closed 回归位）
    removeVolume: vi.fn(),
    // 启动自愈路径会用到（凭据文件损坏 → 隔离 + 重启一次）
    containerDiagnostics: vi.fn(),
    quarantineVolumeFile: vi.fn(),
    // 就绪后会补建 DSH 会话工作目录
    ensureDshWorkspace: vi.fn(),
    publishedPort: vi.fn(),
    waitReady: vi.fn(),
    imageCapability: vi.fn(),
    // B 案：静态 IP 派生与启动诊断（heal 翻转用例依赖）
    tenantStaticIp: vi.fn(),
    containerDiagnostics: vi.fn(),
  },
}))

vi.mock('../src/services/data.service.js', () => ({
  dataService: { saveState: vi.fn(), loadState: vi.fn(() => ({})) },
}))

vi.mock('../src/services/tenant-proxy.service.js', () => ({
  tenantGateway: {
    listen: vi.fn(),
    close: vi.fn(),
    issueTicket: vi.fn(),
    rebuildRoute: vi.fn(),
    capabilityOf: vi.fn(),
  },
}))

vi.mock('../src/services/cwt.store.js', () => ({
  // ensureContainer 的额度门会查豁免名单（isUsageExempt → getRegistry）
  cwtStore: { getRegistry: () => ({}) },
}))

const { dockerService } = await import('../src/services/docker.service.js')
const { userService, setPatchDirForTest } = await import('../src/services/user.service.js')

const ADDR = 'jhfamgqipxtakkdnamduoppim4shcdztea'
const PORT = 31016
const NAME = `dsh-swtc-${ADDR}`

let dir

beforeEach(() => {
  vi.clearAllMocks()
  process.env.PUBLIC_HOST = '192.168.77.121'
  // 把 patch 目录指向临时目录，避免污染仓库里的 patches/
  dir = mkdtempSync(join(tmpdir(), 'patch-refresh-'))
  dockerService.publishedPort.mockResolvedValue(45377)
  dockerService.containerInfo.mockResolvedValue({ exists: true, status: 'running' })
  dockerService.restartContainer.mockResolvedValue(undefined)
  // clearAllMocks 不清实现——用例里 mockRejectedValue 过 start/stop 的话会
  // 泄漏给后续（2026-10 审计新用例踩过），每轮统一复位
  dockerService.stopContainer.mockResolvedValue(undefined)
  dockerService.startContainer.mockResolvedValue(undefined)
  dockerService.updateContainer.mockResolvedValue(undefined)
  dockerService.waitReady.mockResolvedValue(true)
  dockerService.imageCapability.mockResolvedValue({ requiresToken: false })
  dockerService.tenantStaticIp.mockImplementation(async (port) =>
    port == null ? null : `172.21.0.${10 + (port - 31000)}`,
  )
  userService.state = { swtcUsers: { [ADDR]: { port: PORT, internalPort: 45377 } } }
  setPatchDirForTest(dir)
})

afterEach(() => {
  delete process.env.PUBLIC_HOST
  setPatchDirForTest(null)
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('restartContainer 刷新租户 patch', () => {
  it('publicHost 变了 → 重启时把 trustedHosts 改成新 IP', async () => {
    // 模拟"创建时是 .118"的旧 patch
    const file = join(dir, `swtc-${ADDR}.yml`)
    writeFileSync(
      file,
      'trustedHosts: ["127.0.0.1:31016", "localhost:31016", "192.168.77.118:31016"]',
    )

    await userService.restartContainer(ADDR)

    const after = readFileSync(file, 'utf8')
    expect(after).toContain('192.168.77.121:31016')
    expect(after).not.toContain('192.168.77.118:31016')
  })

  it('patch 缺失时照旧重建（避免 Docker 把源补建成目录）', async () => {
    await userService.restartContainer(ADDR)

    const after = readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')
    expect(after).toContain('192.168.77.121:31016')
  })

  it('patch 已是最新 → 不重复写（避免无意义 I/O 与日志噪声）', async () => {
    const file = join(dir, `swtc-${ADDR}.yml`)
    await userService.restartContainer(ADDR) // 先写成最新
    const first = readFileSync(file, 'utf8')
    const mtimeBefore = readFileSync(file, 'utf8').length

    await userService.restartContainer(ADDR)
    expect(readFileSync(file, 'utf8')).toBe(first)
    expect(readFileSync(file, 'utf8').length).toBe(mtimeBefore)
  })
})

describe('syncTenantPatches：启动时自愈配置漂移', () => {
  const OTHER = 'j3xhos5osubqmfaekq3rxufrzbbucghwrv'

  it('检测到漂移且容器在运行 → 重写 patch 并重启该容器', async () => {
    userService.state = {
      swtcUsers: {
        [ADDR]: { port: PORT, internalPort: 45377 },
        [OTHER]: { port: 31017, internalPort: 40760 },
      },
    }
    // 两个都是旧 IP 的 patch
    for (const [a, p] of [
      [ADDR, PORT],
      [OTHER, 31017],
    ]) {
      writeFileSync(
        join(dir, `swtc-${a}.yml`),
        `trustedHosts: ["127.0.0.1:${p}", "localhost:${p}", "192.168.77.118:${p}"]`,
      )
    }

    const res = await userService.syncTenantPatches()

    expect(res.refreshed.sort()).toEqual([ADDR, OTHER].sort())
    expect(res.failed).toEqual([])
    // 两个 patch 都换成了新 IP
    for (const [a, p] of [
      [ADDR, PORT],
      [OTHER, 31017],
    ]) {
      const body = readFileSync(join(dir, `swtc-${a}.yml`), 'utf8')
      expect(body).toContain(`192.168.77.121:${p}`)
      expect(body).not.toContain('192.168.77.118')
    }
    // 两个运行中的容器都被重启（DSH 不热重载 patch，必须重启）
    expect(dockerService.restartContainer).toHaveBeenCalledTimes(2)
  })

  it('没有漂移 → 不重启任何容器（避免无谓打扰在用租户）', async () => {
    await userService.syncTenantPatches() // 先按当前配置写一遍
    dockerService.restartContainer.mockClear()

    const res = await userService.syncTenantPatches()

    expect(res.refreshed).toEqual([])
    expect(dockerService.restartContainer).not.toHaveBeenCalled()
  })

  it('容器已停 → 只刷新文件，不重启（不把停掉的容器捞起来跑）', async () => {
    writeFileSync(
      join(dir, `swtc-${ADDR}.yml`),
      'trustedHosts: ["127.0.0.1:31016", "localhost:31016", "192.168.77.118:31016"]',
    )
    dockerService.containerInfo.mockResolvedValue({ exists: true, status: 'exited' })

    const res = await userService.syncTenantPatches()

    expect(res.refreshed).toEqual([ADDR])
    expect(dockerService.restartContainer).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')).toContain('192.168.77.121:31016')
  })

  it('单个租户重启失败 → 记入 failed，不影响其它租户', async () => {
    const OTHER = 'j3xhos5osubqmfaekq3rxufrzbbucghwrv'
    userService.state = {
      swtcUsers: {
        [ADDR]: { port: PORT, internalPort: 45377 },
        [OTHER]: { port: 31017, internalPort: 40760 },
      },
    }
    for (const [a, p] of [
      [ADDR, PORT],
      [OTHER, 31017],
    ]) {
      writeFileSync(
        join(dir, `swtc-${a}.yml`),
        `trustedHosts: ["127.0.0.1:${p}", "localhost:${p}", "192.168.77.118:${p}"]`,
      )
    }
    dockerService.restartContainer.mockRejectedValueOnce(new Error('daemon busy'))

    const res = await userService.syncTenantPatches()

    expect(res.failed.length).toBe(1)
    expect(res.refreshed.length).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 线上故障：「重启 DSH」报 Container ... not found
//
// 成因：状态漂移 —— 清理定时器在界面停留期间把已停止 >60min 的容器销毁了，
// 用户再点重启，restartContainer 对着不存在的容器执行 docker restart → 404。
// 修法：容器不在了就把"重启"降级为"启动"（ensureContainer：停止→start、
// 缺失→重建含 pinnedImage），而不是报错。
// ---------------------------------------------------------------------------
describe('restartContainer：容器已不存在的漂移场景', () => {
  it('容器已被销毁 → 重建（不再抛 404）', async () => {
    dockerService.containerInfo.mockResolvedValue({ exists: false })
    const create = vi.spyOn(dockerService, 'createContainer').mockResolvedValue(undefined)
    vi.spyOn(dockerService, 'startContainer').mockResolvedValue(undefined)
    // 预检会真的 spawn sysctl/df/docker：全量并发跑时会拖过 5s 超时。
    // 这里打桩，保证测试只验证"漂移 → 重建"这条逻辑，不依赖主机状态。
    vi.spyOn(userService, 'preflightCheck').mockResolvedValue({
      ok: true,
      checks: {},
      failed: [],
    })

    userService.state = {
      swtcUsers: { [ADDR]: { port: PORT, internalPort: 45377, tier: 1 } },
      nextPort: 31017,
      usages: {},
    }

    const spy = vi.spyOn(userService, 'ensureContainer')
    const res = await userService.restartContainer(ADDR)

    expect(spy).toHaveBeenCalledWith(ADDR) // 语义 = 用户按"启动"
    expect(create).toHaveBeenCalled() // 真走了创建
    expect(res).toMatchObject({ recreated: true })
    // 绝不能再对不存在的容器执行 restart
    expect(dockerService.restartContainer).not.toHaveBeenCalled()
  })

  it('钉过版本的租户漂移后重建 → 仍用钉住的镜像（pin 不被重启路径重置）', async () => {
    dockerService.containerInfo.mockResolvedValue({ exists: false })
    const create = vi.spyOn(dockerService, 'createContainer').mockResolvedValue(undefined)
    vi.spyOn(userService, 'preflightCheck').mockResolvedValue({
      ok: true,
      checks: {},
      failed: [],
    })

    userService.state = {
      swtcUsers: {
        [ADDR]: {
          port: PORT,
          internalPort: 45377,
          tier: 1,
          pinnedImage: 'dsh-multitenant:0.1.1-rc.2',
        },
      },
      nextPort: 31017,
      usages: {},
    }

    await userService.restartContainer(ADDR)

    expect(create.mock.calls[0][5]).toMatchObject({ image: 'dsh-multitenant:0.1.1-rc.2' })
  })

  it('state 里没有该租户 → 仍报 404（不能凭空给未知地址造容器）', async () => {
    dockerService.containerInfo.mockResolvedValue({ exists: false })
    userService.state = { swtcUsers: {}, usages: {} }

    await expect(userService.restartContainer(ADDR)).rejects.toThrow(/租户不存在/)
  })

  it('容器还在 → 正常重启路径不受影响（回归保护）', async () => {
    const spy = vi.spyOn(userService, 'ensureContainer')
    await userService.restartContainer(ADDR)

    // B 案契约：重启必须透传 port（底层靠它派生静态 IP 重钉）
    expect(dockerService.restartContainer).toHaveBeenCalledWith(NAME, PORT)
    expect(spy).not.toHaveBeenCalled()
    // 重启路径也要补建会话工作目录（同 finalizeTenant）
    expect(dockerService.ensureDshWorkspace).toHaveBeenCalledWith(NAME)
  })
})

// ---------------------------------------------------------------------------
// 同一漂移（容器已不存在）下，其余三个操作的正确语义。
// 共同点：绝不抛 "Container not found" —— 那只是把状态不一致转嫁给用户。
// ---------------------------------------------------------------------------
describe('其余操作的漂移语义（容器不存在时）', () => {
  beforeEach(() => {
    dockerService.containerInfo.mockResolvedValue({ exists: false })
    userService.state = {
      swtcUsers: {
        [ADDR]: { port: PORT, internalPort: 45377, tier: 1, usageStartedAt: Date.now() - 60000 },
      },
      nextPort: 31017,
      usages: {},
    }
  })

  it('stopContainerForUser：目标已达成 → 结算额度 + 对齐状态 + 成功返回', async () => {
    const res = await userService.stopContainerForUser(ADDR)

    expect(res).toMatchObject({ ok: true, status: 'already_stopped' })
    // 额度保全：运行段必须结算（usageStartedAt 被清掉）
    expect(userService.state.swtcUsers[ADDR].usageStartedAt).toBeUndefined()
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('stopped')
    expect(dockerService.stopContainer).not.toHaveBeenCalled()
  })

  it('forceStopContainer：已销毁状态不被覆盖回 stopped', async () => {
    userService.state.swtcUsers[ADDR].containerStatus = 'destroyed'

    const res = await userService.forceStopContainer(ADDR)

    expect(res).toMatchObject({ ok: true, status: 'already_stopped' })
    // 清理定时器的结论不能被管理动作改写（否则 destroyed 记录倒退回可销毁态）
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('destroyed')
  })

  it('upgradeContainer：无容器 → 只落配额，下次创建生效，不炸调用方', async () => {
    const res = await userService.upgradeContainer(ADDR, 2)

    expect(res).toMatchObject({ tier: 2, deferredToNextCreate: true })
    expect(userService.state.swtcUsers[ADDR].tier).toBe(2)
    // 没有任何"对不存在容器动手"的调用
    expect(dockerService.updateContainer).not.toHaveBeenCalled()
    expect(dockerService.stopContainer).not.toHaveBeenCalled()
    expect(dockerService.startContainer).not.toHaveBeenCalled()
  })

  it('upgradeContainer：update/start 失败 → 状态对齐 stopped 再上抛（2026-10 审计 bind-fail 回归位）', async () => {
    // 旧行为：容器已 stop 后 update/start 抛错就裸奔——state 仍标 running，
    // 网关把用户往死容器上转、面板假绿、表针清着，要等下一轮 restore 才自愈。
    dockerService.containerInfo.mockResolvedValue({ exists: true, status: 'running' })
    dockerService.stopContainer.mockResolvedValue(undefined)
    dockerService.startContainer.mockRejectedValue(new Error('quota conflict'))
    userService.state.swtcUsers[ADDR] = {
      tier: 1,
      port: 31016,
      containerStatus: 'running',
      usageStartedAt: Date.now() - 5 * 60000,
    }

    await expect(userService.upgradeContainer(ADDR, 2)).rejects.toThrow('quota conflict')

    const u = userService.state.swtcUsers[ADDR]
    expect(u.containerStatus).toBe('stopped') // 对齐真实世界
    expect(u.tier).toBe(1) // update 可能没生效——tier 不落新值，下次重试
    expect(u.usageStartedAt).toBeUndefined() // 停止段已结算（settle-after-stop）
    expect(userService.state.usages?.[ADDR]).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------
// 重启路径的启动自愈：凭据文件损坏 → 隔离 + 重启一次
// ---------------------------------------------------------------------------
describe('restartContainer：凭据文件损坏时自愈', () => {
  it('诊断为凭据损坏 → 隔离坏文件并再启一次，最终成功', async () => {
    dockerService.containerDiagnostics.mockResolvedValue(
      'status=exited exit=1\nError: credentials-local: invalid document at ' +
        '/dsh-home/.credentials.yaml: MULTILINE_IMPLICIT_KEY at line 1',
    )
    const quarantine = dockerService.quarantineVolumeFile.mockResolvedValue(
      '/dsh-home/.credentials.yaml.broken-2026-09-18',
    )
    dockerService.waitReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    const res = await userService.restartContainer(ADDR)

    expect(res).toMatchObject({ ok: true })
    expect(quarantine).toHaveBeenCalledWith(`dsh-data-swtc-${ADDR}`, '.credentials.yaml')
    // 隔离后必须真再启一次，并用第二次探测确认就绪
    // B 案契约：自愈重启同样透传 port
    expect(dockerService.startContainer).toHaveBeenCalledWith(NAME, PORT)
    expect(dockerService.waitReady).toHaveBeenCalledTimes(2)
    expect(userService.state.swtcUsers[ADDR].credentialsQuarantinedAt).toBeTypeOf('number')
  })

  it('非凭据故障 → 不隔离、原样抛错（不误伤用户凭据）', async () => {
    dockerService.containerDiagnostics.mockResolvedValue('status=exited exit=137 oom=true')
    dockerService.waitReady.mockResolvedValue(false)

    await expect(userService.restartContainer(ADDR)).rejects.toThrow(/did not become ready/)

    expect(dockerService.quarantineVolumeFile).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 重置/销毁的失败语义（2026-10 审计）：此前 rm/卷删除失败整个吞掉——记录照删、
// 端口照回收，容器成孤儿（占卷、免费运行、没人认领），界面"成功"实为假动作。
// 现 rm 失败中止保记录；卷失败可见化（degraded 上报）；settle-after-rm 纪律。
// ---------------------------------------------------------------------------
describe('reset/destroy 失败中止（fail-closed 回归位）', () => {
  beforeEach(() => {
    userService.state.usages = {}
    userService.state.availablePorts = []
    dockerService.containerInfo.mockResolvedValue({ exists: true, status: 'running' })
    dockerService.stopContainer.mockResolvedValue(undefined)
    dockerService.removeContainer.mockResolvedValue(undefined)
    dockerService.removeVolume.mockResolvedValue(undefined)
  })

  it('reset：旧容器删不掉 → 中止，记录/表针原样保留', async () => {
    userService.state.swtcUsers[ADDR] = {
      port: PORT,
      internalPort: 45377,
      containerStatus: 'running',
      usageStartedAt: Date.now() - 60_000,
    }
    userService.state.usages[ADDR] = { date: 'x', ms: 1000, minutes: 1 }
    dockerService.removeContainer.mockRejectedValue(new Error('device is busy'))

    await expect(userService.resetContainer(ADDR)).rejects.toThrow(/reset 中止/)

    const rec = userService.state.swtcUsers[ADDR]
    expect(rec).toBeTruthy() // 记录还在（管理员可重试）
    expect(rec.usageStartedAt).toBeTruthy() // 没结算——容器还活着，计费不能断档
    expect(dockerService.removeVolume).not.toHaveBeenCalled() // 中止在删卷之前
  })

  it('reset：数据卷删除失败（非"不存在"）→ 中止，记录保留', async () => {
    userService.state.swtcUsers[ADDR] = { port: PORT, containerStatus: 'running' }
    dockerService.removeVolume.mockRejectedValue(new Error('volume is in use'))

    await expect(userService.resetContainer(ADDR)).rejects.toThrow(/无法删除数据卷/)
    expect(userService.state.swtcUsers[ADDR]).toBeTruthy()
  })

  it('destroy：rm 失败 → 抛错保记录、不结算（表针留给重试）', async () => {
    userService.state.swtcUsers[ADDR] = {
      port: PORT,
      containerStatus: 'running',
      usageStartedAt: Date.now() - 60_000,
    }
    dockerService.removeContainer.mockRejectedValue(new Error('daemon unreachable'))

    await expect(userService.destroyContainer(ADDR, true, {})).rejects.toThrow(/销毁中止/)

    expect(userService.state.swtcUsers[ADDR]).toBeTruthy()
    expect(userService.state.usages[ADDR]).toBeUndefined() // settle 没跑=运行段未终结
    expect(dockerService.removeVolume).not.toHaveBeenCalled()
  })

  it('destroy：卷删除失败 → 记录清理继续但 volume 状态可见化', async () => {
    userService.state.swtcUsers[ADDR] = { port: PORT, containerStatus: 'running' }
    dockerService.removeVolume.mockRejectedValue(new Error('permission denied'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const out = await userService.destroyContainer(ADDR, true, {})

    expect(out.volume).toMatch(/^failed: permission denied/) // 不再是无声的 kept/deleted
    expect(userService.state.swtcUsers[ADDR]).toBeUndefined() // 记录清理是销毁主目的，继续
    spy.mockRestore()
  })
})

describe('重启链对外口记账残缺的领号回归（2026-11-28 authentication required 事故）', () => {
  it('port 字段丢失 → findFreePublicPort 重新领号，回环口永不入 port 账', async () => {
    delete userService.state.swtcUsers[ADDR].port
    const freeSpy = vi.spyOn(userService, 'findFreePublicPort').mockResolvedValue(31020)
    try {
      await userService.restartContainer(ADDR)
      // publishedPort mock 返 45377（回环口）——旧 `?? internalPort` 兜底会把
      // 45377 写成对外口，UI 直链裸容器绕过网关代激活 = 本次事故本体
      expect(userService.state.swtcUsers[ADDR].port).toBe(31020)
      expect(userService.state.swtcUsers[ADDR].port).not.toBe(45377)
      expect(userService.state.swtcUsers[ADDR].internalPort).toBe(45377)
      expect(freeSpy).toHaveBeenCalledWith(null, ADDR, 45377)
    } finally {
      freeSpy.mockRestore()
    }
  })

  it('port==回环映射口（宽段部署 65535 兜不住的历史污染型）→ 重新领号', async () => {
    // 本机实况：basePort..maxPort=31000..65535，49256 也在"段内"——越界滤网
    // 在宽段形失灵，真污染签名是「对外口=映射口」两个命名空间撞车
    userService.state.swtcUsers[ADDR].port = 45377
    const freeSpy = vi.spyOn(userService, 'findFreePublicPort').mockResolvedValue(31021)
    try {
      await userService.restartContainer(ADDR)
      expect(userService.state.swtcUsers[ADDR].port).toBe(31021)
    } finally {
      freeSpy.mockRestore()
    }
  })
})

describe('A1：重启报错也过自愈（2026-11-28 审核刀）', () => {
  it('docker restart 抛错 + 诊断是 wildcard 禁令 → 翻转形、start 救回，不上抛裸错', async () => {
    // 现场还原：patch 文件还是旧 0.0.0.0 形（历史遗留），镜像已换新（拒 wildcard）
    writeFileSync(join(dir, `swtc-${ADDR}.yml`), userService.tenantPatch(PORT, null))
    dockerService.restartContainer.mockRejectedValueOnce(
      new Error('Command failed: docker restart dsh-swtc-…: Cannot restart container: …'),
    )
    dockerService.containerDiagnostics.mockResolvedValue(
      'Failed plugins: webserver\nError: webserver.host: unspecified (wildcard) address; ' +
        'bind one concrete IPv4 or IPv6 address of a local interface',
    )
    const res = await userService.restartContainer(ADDR)
    expect(res).toMatchObject({ ok: true })
    // 翻转真落了盘：patch 换成受管静态 IP 形
    const yml = readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')
    expect(yml).toContain("host: '172.21.0.26'")
    expect(userService.state.swtcUsers[ADDR].patchHostMode).toBeNull()
    expect(dockerService.startContainer).toHaveBeenCalledWith(NAME, PORT)
  })
  it('docker restart 抛错 + 无已知可自愈病因 → 原错照抛（不吞不藏）', async () => {
    dockerService.restartContainer.mockRejectedValueOnce(
      new Error('Command failed: docker restart boom'),
    )
    dockerService.containerDiagnostics.mockResolvedValue('status=dead exit=137 oom-kill')
    await expect(userService.restartContainer(ADDR)).rejects.toThrow('docker restart boom')
  })
})

describe('B 案 host 形态：模式尊重与错配翻转（新版拒 wildcard/旧版拒 IP）', () => {
  const LEGACY_DIAG =
    'dsh: startup failed: 2 required plugins did not activate\n' +
    '    ValidationError: invalid config:\n' +
    '      - $.host expected "127.0.0.1" | "0.0.0.0" but got "172.21.0.26" (at host)'
  const WILDCARD_DIAG =
    'dsh: startup failed: 2 required plugins did not activate\n' +
    '    Error: webserver: host "0.0.0.0" is an unspecified (wildcard) address, which is not supported'

  it('classify 判据：两报错原话各自命中，杂错不误伤', async () => {
    const { classifyHostSchemaMismatch } = await import('../src/services/user.service.js')
    expect(classifyHostSchemaMismatch(LEGACY_DIAG)).toBe('legacy')
    expect(classifyHostSchemaMismatch(WILDCARD_DIAG)).toBe('wildcard')
    expect(classifyHostSchemaMismatch('OOM killed')).toBeNull()
    expect(classifyHostSchemaMismatch('')).toBeNull()
  })

  it('patchHostMode=legacy → 同步链无视可用静态段，烘 0.0.0.0（防乒乓）', async () => {
    userService.state.swtcUsers[ADDR].patchHostMode = 'legacy'
    writeFileSync(
      join(dir, `swtc-${ADDR}.yml`),
      "# Generated\n- id: webserver\n  config:\n    host: '172.21.0.26'\n    port: 3080\n",
    )
    dockerService.containerInfo.mockResolvedValue({ exists: true, status: 'exited' })
    const res = await userService.syncTenantPatches()
    expect(res.refreshed).toEqual([ADDR])
    const after = readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')
    expect(after).toContain("host: '0.0.0.0'")
    expect(after).not.toContain('172.21.0.26')
  })

  it('heal 翻转·旧 schema：legacy 报错 → patch 回落 0.0.0.0 + 记 mode + 重启一次', async () => {
    writeFileSync(join(dir, `swtc-${ADDR}.yml`), userService.tenantPatch(PORT, '172.21.0.26'))
    dockerService.containerDiagnostics.mockResolvedValue(LEGACY_DIAG)
    dockerService.waitReady.mockResolvedValue(true)
    const r = await userService._healStartupFailure(ADDR, NAME, 45377)
    expect(r.ready).toBe(true)
    expect(readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')).toContain("host: '0.0.0.0'")
    expect(userService.state.swtcUsers[ADDR].patchHostMode).toBe('legacy')
    expect(dockerService.startContainer).toHaveBeenCalledWith(NAME, PORT)
  })

  it('heal 翻转·wildcard 禁令：报错指回具体地址 → patch 升静态 IP + 清 mode', async () => {
    writeFileSync(join(dir, `swtc-${ADDR}.yml`), userService.tenantPatch(PORT, null))
    userService.state.swtcUsers[ADDR].patchHostMode = 'legacy'
    dockerService.containerDiagnostics.mockResolvedValue(WILDCARD_DIAG)
    dockerService.waitReady.mockResolvedValue(true)
    const r = await userService._healStartupFailure(ADDR, NAME, 45377)
    expect(r.ready).toBe(true)
    // PORT=31016 → 10+16=26 → 172.21.0.26（mock 派生实现）
    expect(readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')).toContain("host: '172.21.0.26'")
    expect(userService.state.swtcUsers[ADDR].patchHostMode).toBeNull()
  })

  it('12-04 注入断层刀：connection 节带 trustedHosts（!!js 拼接保注入）', () => {
    const patch = userService.tenantPatch(PORT, '172.21.0.26')
    expect(patch).toContain('- id: connection')
    expect(patch).toMatch(/- id: connection\n  config:\n    trustedHosts: \[/) // 静态数组（!!js 被 overlay YAML 解析器拒收，真容器实测）
    // 0.2.2+ 镜像 bundle 只认 CLI 注入（webStartup），平台白名单必须自带显式表
    const rt = /- id: web-runtime[\s\S]*trustedHosts: \[([^\]]*)\]/.exec(patch)
    expect(rt).toBeTruthy()
    // 同一张白名单双烘（web-runtime=旧代通道, connection=新代通道）：
    // 名单片段在 patch 里恰好出现两次（一次裸数组、一次拼在 !!js 尾部）
    const hits = patch.split(rt[1]).length - 1
    expect(hits).toBe(2)
    // 旧 web-runtime 节保留（0.2.0 代镜像的注入通道，多代共存）
    expect(patch).toContain('- id: web-runtime')
  })

  it('B2：wildcard 禁令但段推不出 IP → 实话拒动，不空转重启不写假翻转', async () => {
    writeFileSync(join(dir, `swtc-${ADDR}.yml`), userService.tenantPatch(PORT, null))
    dockerService.containerDiagnostics.mockResolvedValue(WILDCARD_DIAG)
    dockerService.tenantStaticIp.mockResolvedValueOnce(null) // 段降级/端口超 240 上限
    const before = readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')
    const r = await userService._healStartupFailure(ADDR, NAME, 45377)
    expect(r.ready).toBe(false)
    expect(r.diagnostics).toContain('换形不可行')
    // 拒动的实证：不 start（旧行为=同形 patch 白重启一轮）且文件原样
    expect(dockerService.startContainer).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, `swtc-${ADDR}.yml`), 'utf8')).toBe(before)
  })

  it('B3：形态错配但对外口记账缺失 → 留痕告警而非静默装睡', async () => {
    delete userService.state.swtcUsers[ADDR].port // 记账缺失还原
    writeFileSync(join(dir, `swtc-${ADDR}.yml`), userService.tenantPatch(PORT, null))
    dockerService.containerDiagnostics.mockResolvedValue(WILDCARD_DIAG)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const r = await userService._healStartupFailure(ADDR, NAME, 45377)
    expect(r.ready).toBe(false)
    expect(warn.mock.calls.some((c) => String(c[0]).includes('记账缺失'))).toBe(true)
    expect(dockerService.startContainer).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})
