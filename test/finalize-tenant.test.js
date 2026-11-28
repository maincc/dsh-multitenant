/**
 * finalizeTenant 顺序与失败回滚测试
 *
 * 修复的缺陷（"假 running"窗口）：
 *   旧顺序 = 写 containerStatus:'running' + saveState → await waitReady（最长 120s）
 *            → tenantGateway.listen()
 *   这期间状态与接口都报 running 并给出端口，但网关还没监听 → 用户 302 过去是
 *   connection refused。且 waitReady 失败时容器已创建在跑，却不 stop/rm/回滚，
 *   留下"容器在跑、状态说在跑、网关没监听"的孤儿态。
 *
 *   新顺序 = await waitReady → listen（成功才算）→ 最后才写 running 并落盘。
 *
 * 另外覆盖 listen 的 Promise 化：bind 失败必须让调用方看见，而不是被吞成日志
 * 却照样写入 routes、照样落盘 running（那会给用户一个没人监听的 URL）。
 *
 * 隔离：mock 全部破坏性 docker 调用、listen 与 saveState，不触碰真实 Docker/state。
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { userService } from '../src/services/user.service.js'
import { dockerService } from '../src/services/docker.service.js'
import { dataService } from '../src/services/data.service.js'
import { tenantGateway } from '../src/services/tenant-proxy.service.js'

const ADDR = 'jndwretndumoqbt2uauclmfmx7xbqjykva'
const NAME = `dsh-swtc-${ADDR}`
const PORT = 31009
const INTERNAL_PORT = 41234

function injectUser(overrides = {}) {
  userService.state.swtcUsers[ADDR] = {
    port: PORT,
    tier: 1,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    containerStatus: 'stopped',
    ...overrides,
  }
  return userService.state.swtcUsers[ADDR]
}

beforeEach(() => {
  delete userService.state.swtcUsers[ADDR]
  // 隔离：这些用例与用量无关，但 state 是从**真实 state.json** 加载的，
  // 平台自己跑出来的「今日已用 120 分钟」（ADDR 就是真实租户地址）会让
  // ensureUsageAllowed 直接拒绝，导致用例无故失败。清掉继承来的用量。
  userService.state.usages = {}
  userService.state.usageLimit = { enabled: false }
  vi.spyOn(dataService, 'saveState').mockImplementation(() => {})
  vi.spyOn(dockerService, 'waitReady').mockResolvedValue(true)
  // 启动失败时要采集现场；stub 掉以免测试真的去 docker inspect/logs
  vi.spyOn(dockerService, 'containerDiagnostics').mockResolvedValue(
    '[诊断] status=exited exit=1 oom=false memLimit=536870912',
  )
  // 就绪后会 mkdir /root/workspace：stub 掉，别在测试里真跑 docker exec
  vi.spyOn(dockerService, 'ensureDshWorkspace').mockResolvedValue(true)
  // finalizeTenant 会记录镜像能力（网关据此决定放行/拒绝）：
  // 默认给"老版本、不需要认证"→ 让这些测试专注收尾顺序本身
  vi.spyOn(dockerService, 'imageCapability').mockResolvedValue({
    version: '0.1.1-rc.2',
    requiresToken: false,
    imageId: 'sha256:test',
    tokenAuthSince: '0.1.2-alpha.2',
  })
  vi.spyOn(dockerService, 'stopContainer').mockResolvedValue(undefined)
  vi.spyOn(dockerService, 'removeContainer').mockResolvedValue(undefined)
  // 也 spy 掉 removeVolume：回滚绝不能删数据卷，且万一回归也不会碰真实卷
  vi.spyOn(dockerService, 'removeVolume').mockResolvedValue(undefined)
  vi.spyOn(tenantGateway, 'listen').mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  delete userService.state.swtcUsers[ADDR]
})

describe('finalizeTenant：成功路径', () => {
  it('就绪 + 网关绑定都通过 → 才写 running 并落盘', async () => {
    injectUser()

    const result = await userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)

    expect(result).toBe(PORT)
    // 第三个参数带 containerName：让 waitReady 能在容器早退时快速失败
    expect(dockerService.waitReady).toHaveBeenCalledWith(INTERNAL_PORT, undefined, {
      containerName: NAME,
    })
    // 能力随路由交给网关（网关不 import user.service，避免循环依赖）
    expect(tenantGateway.listen).toHaveBeenCalledWith(
      PORT,
      INTERNAL_PORT,
      ADDR,
      { requiresToken: false, version: '0.1.1-rc.2', tokenAuthSince: '0.1.2-alpha.2' },
      null,
    )

    // 代际透传：换过容器的租户重绑时必须把 rebuildEpoch 递给网关（雷达自愈的根）
    userService.state.swtcUsers[ADDR].rebuildEpoch = 1234567890
    userService.state.swtcUsers[ADDR].containerStatus = 'starting'
    await userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)
    expect(tenantGateway.listen).toHaveBeenLastCalledWith(
      PORT,
      INTERNAL_PORT,
      ADDR,
      expect.objectContaining({ requiresToken: false }),
      1234567890,
    )
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('running')
    expect(userService.state.swtcUsers[ADDR].internalPort).toBe(INTERNAL_PORT)
    // 能力落盘：网关重启/恢复时不需重新探测镜像
    expect(userService.state.swtcUsers[ADDR].requiresToken).toBe(false)
    expect(userService.state.swtcUsers[ADDR].baseImageVersion).toBe('0.1.1-rc.2')
    expect(userService.state.swtcUsers[ADDR].stoppedAt).toBeUndefined()
    expect(dataService.saveState).toHaveBeenCalled()
    // 会话工作目录必须补建（缺它容器内所有 bash 命令都会以
    // `spawn bwrap ENOENT` 失败）
    expect(dockerService.ensureDshWorkspace).toHaveBeenCalledWith(NAME)
  })

  it('先 waitReady 再 listen 再落盘：顺序不可颠倒', async () => {
    injectUser()
    const order = []
    dockerService.waitReady.mockImplementation(async () => {
      order.push('waitReady')
      return true
    })
    tenantGateway.listen.mockImplementation(async () => {
      order.push('listen')
    })
    dataService.saveState.mockImplementation(() => {
      order.push('saveState')
    })

    await userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)

    // 关键断言：整个过程中不允许出现"先落盘 running、后 listen"
    expect(order).toEqual(['waitReady', 'listen', 'saveState'])
  })
})

describe('finalizeTenant：waitReady 失败 → 回滚容器', () => {
  it('回滚：删容器、保数据卷、状态置 destroyed、不写 running', async () => {
    injectUser()

    dockerService.waitReady.mockResolvedValue(false)

    // 失败时必须带上现场：状态/退出码/OOM/日志尾部（回滚会删容器，日志随之消失）
    await expect(userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)).rejects.toThrow(
      /did not become ready[\s\S]*\[诊断\] status=exited exit=1/,
    )
    // 采集必须发生在回滚之前才能拿到日志
    const diagOrder = dockerService.containerDiagnostics.mock.invocationCallOrder[0]
    const removeOrder = dockerService.removeContainer.mock.invocationCallOrder[0]
    expect(diagOrder).toBeLessThan(removeOrder)

    // 容器被停掉并移除（removeContainer 不删卷，用户数据保留）
    expect(dockerService.stopContainer).toHaveBeenCalledWith(NAME, 10)
    expect(dockerService.removeContainer).toHaveBeenCalledWith(NAME)
    expect(dockerService.removeVolume).not.toHaveBeenCalled()

    // 状态绝不能是 running
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('destroyed')
    expect(userService.state.swtcUsers[ADDR].usageStartedAt).toBeUndefined()
    expect(userService.state.swtcUsers[ADDR].stoppedAt).toBeUndefined()
    // 对外端口保留在记录里，供下次重连复用
    expect(userService.state.swtcUsers[ADDR].port).toBe(PORT)
  })

  it('就绪失败时不开放网关（端口不该被占用）', async () => {
    injectUser()
    dockerService.waitReady.mockResolvedValue(false)

    await expect(userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)).rejects.toThrow()

    expect(tenantGateway.listen).not.toHaveBeenCalled()
  })
})

describe('finalizeTenant：网关 bind 失败 → 保留容器但标记 stopped', () => {
  it('listen 拒绝 → 抛错、状态 stopped（绝不 running）、容器不被删除', async () => {
    injectUser()

    tenantGateway.listen.mockRejectedValue(new Error('EADDRINUSE'))

    await expect(userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)).rejects.toThrow(
      /绑定失败/,
    )

    // 容器本身是好的，只是对外端口绑不上 → 保留容器与卷
    expect(dockerService.removeContainer).not.toHaveBeenCalled()
    expect(dockerService.stopContainer).not.toHaveBeenCalled()

    const rec = userService.state.swtcUsers[ADDR]
    expect(rec.containerStatus).toBe('stopped')
    expect(rec.stoppedAt).toBeGreaterThan(0)
    // 2026-11 占用处理：绑败一律弃号（保号=重连永撞外部占用，死循环实锤过）。
    // 下次连接走 ensureContainer exists 分支：探号领号→卷不动，重建容器映射。
    expect(rec.port).toBeNull()
    expect(rec.internalPort).toBe(INTERNAL_PORT)
    expect(dataService.saveState).toHaveBeenCalled()
  })

  it('PORT_TAKEN（另一租户在服务该端口）→ 同样 stopped，但必须弃号（留号=重连永撞）', async () => {
    injectUser()

    const taken = new Error('端口正为另一租户服务')
    taken.code = 'PORT_TAKEN'
    tenantGateway.listen.mockRejectedValue(taken)

    await expect(userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)).rejects.toThrow(
      /另一租户/,
    )

    const rec = userService.state.swtcUsers[ADDR]
    expect(rec.containerStatus).toBe('stopped')
    expect(rec.port).toBeNull() // 弃号：下一次 ensureContainer 领新端口
  })
})

// ---------------------------------------------------------------------------
// 2026-10 全面审计：端口**领号即预占**（nextPort 同步推进）。
// 此前只在 createContainer 成功后才推进——并发开通的两个租户读到同一个号，
// 各自建容器都成功，撞点后移到网关 listen（旧 listen 无条件 close 抢占，
// 即跨租户劫持）。预占让发放本身原子。
// ---------------------------------------------------------------------------
describe('ensureContainer：nextPort 领号即预占', () => {
  function injectFresh(addr) {
    userService.state.swtcUsers[addr] = {
      tier: 1,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      containerStatus: 'destroyed',
    }
    return userService.state.swtcUsers[addr]
  }
  function mockCreatePaths() {
    vi.spyOn(dockerService, 'containerInfo').mockResolvedValue({ exists: false })
    vi.spyOn(dockerService, 'publishedPort').mockResolvedValue(INTERNAL_PORT)
    vi.spyOn(userService, 'allocateInternalPort').mockReturnValue(INTERNAL_PORT)
    vi.spyOn(dockerService, 'createContainer').mockResolvedValue(undefined)
    userService.state.availablePorts = []
  }

  it('create 挂起期间 nextPort 已推进（第二个领号者拿不到同号）', async () => {
    userService.state.nextPort = 31050
    injectFresh(ADDR)
    mockCreatePaths()
    let nextDuringCreate = null
    dockerService.createContainer.mockImplementation(async () => {
      nextDuringCreate = userService.state.nextPort // create 还没返回时观察
    })
    vi.spyOn(userService, 'finalizeTenant').mockResolvedValue(PORT)

    await userService.ensureContainer(ADDR, true)

    expect(nextDuringCreate).toBe(31051)
    expect(userService.state.nextPort).toBe(31051)
  })

  it('两个地址并发开通 → 领到的对外端口互不相同（劫持竞态的正面钉死）', async () => {
    const ADDR_B = 'jga9j9tkqtbcuohe2zqhvffbguved6o9or'
    userService.state.nextPort = 31060
    injectFresh(ADDR)
    injectFresh(ADDR_B)
    mockCreatePaths()
    // 让两次 create 真并发交叠（都会 await 过同一拍事件循环）
    dockerService.createContainer.mockImplementation(() => new Promise((r) => setTimeout(r, 5)))
    const fin = vi.spyOn(userService, 'finalizeTenant').mockResolvedValue(PORT)

    await Promise.all([
      userService.ensureContainer(ADDR, true),
      userService.ensureContainer(ADDR_B, true),
    ])

    const ports = fin.mock.calls.map((c) => c[2])
    expect(new Set(ports).size).toBe(2)
    delete userService.state.swtcUsers[ADDR_B]
  })

  it('复用原端口（own 存在）不推进 nextPort；回收池端口同样不推进', async () => {
    userService.state.nextPort = 31070
    injectFresh(ADDR)
    userService.state.swtcUsers[ADDR].port = 31009 // 老租户回归
    mockCreatePaths()
    vi.spyOn(userService, 'finalizeTenant').mockResolvedValue(PORT)

    await userService.ensureContainer(ADDR, true)
    expect(userService.state.nextPort).toBe(31070) // 领号路径都没走

    // 回收池分支
    userService.state.swtcUsers[ADDR].port = null
    userService.state.availablePorts = [31001]
    await userService.ensureContainer(ADDR, true)
    expect(userService.state.nextPort).toBe(31070) // 回收号不占新池
    userService.state.availablePorts = []
  })
})
// ---------------------------------------------------------------------------
// 租户镜像选择的关键断言：钉住的镜像必须在**重建时真的用上**
//
// 否则这个功能是假的 —— 界面显示"已钉：0.1.1-rc.2"，容器却照样跑 latest。
// 走的是容器不存在时的创建路径（ensureContainer → createContainer）。
// ---------------------------------------------------------------------------
describe('ensureContainer：沿用租户钉住的镜像', () => {
  it('state 里有 pinnedImage → createContainer 用它，而不是平台默认', async () => {
    injectUser({ containerStatus: 'destroyed', pinnedImage: 'dsh-multitenant:0.1.1-rc.2' })
    vi.spyOn(dockerService, 'containerInfo').mockResolvedValue({ exists: false })
    vi.spyOn(dockerService, 'publishedPort').mockResolvedValue(INTERNAL_PORT)
    vi.spyOn(userService, 'allocateInternalPort').mockReturnValue(INTERNAL_PORT)
    const create = vi.spyOn(dockerService, 'createContainer').mockResolvedValue(undefined)
    vi.spyOn(userService, 'finalizeTenant').mockResolvedValue(PORT)

    await userService.ensureContainer(ADDR, true)

    expect(create).toHaveBeenCalled()
    // 最后一个参数是 opts，其中 image 必须是钉住的那个
    const opts = create.mock.calls[0][5]
    expect(opts).toMatchObject({ image: 'dsh-multitenant:0.1.1-rc.2' })
  })

  it('没有 pinnedImage → image 为 null（走平台默认 latest，行为不变）', async () => {
    injectUser({ containerStatus: 'destroyed' })
    vi.spyOn(dockerService, 'containerInfo').mockResolvedValue({ exists: false })
    vi.spyOn(dockerService, 'publishedPort').mockResolvedValue(INTERNAL_PORT)
    vi.spyOn(userService, 'allocateInternalPort').mockReturnValue(INTERNAL_PORT)
    const create = vi.spyOn(dockerService, 'createContainer').mockResolvedValue(undefined)
    vi.spyOn(userService, 'finalizeTenant').mockResolvedValue(PORT)

    await userService.ensureContainer(ADDR, true)

    expect(create.mock.calls[0][5]).toMatchObject({ image: null })
  })

  it('显式传入的镜像优先于 pinnedImage（apply 指定版本时）', async () => {
    injectUser({ containerStatus: 'destroyed', pinnedImage: 'dsh-multitenant:0.1.1-rc.2' })
    vi.spyOn(dockerService, 'containerInfo').mockResolvedValue({ exists: false })
    vi.spyOn(dockerService, 'publishedPort').mockResolvedValue(INTERNAL_PORT)
    vi.spyOn(userService, 'allocateInternalPort').mockReturnValue(INTERNAL_PORT)
    const create = vi.spyOn(dockerService, 'createContainer').mockResolvedValue(undefined)
    vi.spyOn(userService, 'finalizeTenant').mockResolvedValue(PORT)

    await userService.ensureContainer(ADDR, true, 'dsh-multitenant:0.1.5-rc.2')

    expect(create.mock.calls[0][5]).toMatchObject({ image: 'dsh-multitenant:0.1.5-rc.2' })
  })
})

// ---------------------------------------------------------------------------
// 启动自愈：凭据文件损坏不该让整个租户进不去（线上故障的兜底）
//
// 线上实测：/dsh-home/.credentials.yaml 损坏 → DSH credentials-local 拒绝
// 加载 → 进程退出 1 → 3080 永不监听 → 平台只报"容器未能就绪"，用户完全
// 进不去（数据卷其实是好的）。这里隔离坏文件并再启一次。
//
// 关键约束：只对"凭据损坏"这一种原因自愈 —— 别的故障（OOM/端口占用）
// 若被误判，会白白丢掉用户已保存的 API Key。
// ---------------------------------------------------------------------------
describe('finalizeTenant：凭据文件损坏时的自愈', () => {
  const corruptDiag =
    'status=exited exit=1 oom=false memLimit=536870912\n--- 日志尾部(30 行) ---\n' +
    'Error: credentials-local: invalid document at /dsh-home/.credentials.yaml: ' +
    'MULTILINE_IMPLICIT_KEY at line 1, column 5'

  it('隔离坏文件 + 重启一次 → 成功，并记录隔离痕迹', async () => {
    injectUser()
    dockerService.waitReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    dockerService.containerDiagnostics.mockResolvedValue(corruptDiag)
    const quarantine = vi
      .spyOn(dockerService, 'quarantineVolumeFile')
      .mockResolvedValue('/dsh-home/.credentials.yaml.broken-2026-09-18')
    const start = vi.spyOn(dockerService, 'startContainer').mockResolvedValue(undefined)

    const result = await userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)

    expect(result).toBe(PORT)
    expect(quarantine).toHaveBeenCalledWith(`dsh-data-swtc-${ADDR}`, '.credentials.yaml')
    // B 案契约：启动必须透传 port（底层靠它派生静态 IP 重钉）——断言比旧形更严
    expect(start).toHaveBeenCalledWith(NAME, PORT)
    // 自愈成功 → 不能回滚删容器
    expect(dockerService.removeContainer).not.toHaveBeenCalled()
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('running')
    // 留下痕迹，便于界面提示"模型配置需重填"
    expect(userService.state.swtcUsers[ADDR].credentialsQuarantinedAt).toBeTypeOf('number')
    expect(userService.state.swtcUsers[ADDR].credentialsQuarantinedPath).toContain('broken-')
  })

  it('其它故障（OOM）不自愈：照旧回滚 + 抛错，绝不隔离用户凭据', async () => {
    injectUser()
    dockerService.waitReady.mockResolvedValue(false)
    dockerService.containerDiagnostics.mockResolvedValue(
      'status=exited exit=137 oom=true memLimit=536870912',
    )
    const quarantine = vi.spyOn(dockerService, 'quarantineVolumeFile')

    await expect(userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)).rejects.toThrow(
      /did not become ready[\s\S]*oom=true/,
    )

    expect(quarantine).not.toHaveBeenCalled()
    expect(dockerService.removeContainer).toHaveBeenCalledWith(NAME)
    expect(userService.state.swtcUsers[ADDR].credentialsQuarantinedAt).toBeUndefined()
  })

  it('隔离后仍不就绪 → 回滚 + 抛错（只自愈一次，不无限重试）', async () => {
    injectUser()
    dockerService.waitReady.mockResolvedValue(false)
    dockerService.containerDiagnostics.mockResolvedValue(corruptDiag)
    const quarantine = vi
      .spyOn(dockerService, 'quarantineVolumeFile')
      .mockResolvedValue('/dsh-home/.credentials.yaml.broken-x')
    vi.spyOn(dockerService, 'startContainer').mockResolvedValue(undefined)

    await expect(userService.finalizeTenant(ADDR, NAME, PORT, INTERNAL_PORT)).rejects.toThrow(
      /did not become ready/,
    )

    expect(quarantine).toHaveBeenCalledTimes(1)
    expect(dockerService.removeContainer).toHaveBeenCalledWith(NAME)
    expect(userService.state.swtcUsers[ADDR].containerStatus).toBe('destroyed')
  })
})
