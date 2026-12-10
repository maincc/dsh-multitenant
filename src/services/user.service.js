/**
 * 用户服务模块
 * 管理用户状态、容器生命周期
 */

import { join, resolve } from 'node:path'
import http from 'node:http'
import {
  mkdirSync,
  statSync,
  writeFileSync,
  existsSync,
  readFileSync,
  accessSync,
  constants,
  rmSync,
  renameSync,
  readdirSync,
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CONFIG, getTierLimits } from '../config/config.js'
import { tenantAuthority } from '../utils/public-endpoint.js'
import { dockerService } from './docker.service.js'
import { dataService } from './data.service.js'
import { credentialService } from './credential.service.js'
import { stateStore } from './state.store.js'
import { tenantGateway } from './tenant-proxy.service.js'
import { portsMixin } from './user/ports.js'
import { usageMixin } from './user/usage.js'
import { queueMixin } from './user/queue.js'
import { resourcesMixin } from './user/resources.js'
import { queriesMixin } from './user/queries.js'
// 代激活 cookie 缓存（check-rpc 的 /api 调用也要带上，否则新版会 401）
import { authCookieCache } from './dsh-auth.service.js'
import { swtcContainerName, swtcVolumeName, normalizeAddress } from '../utils/address.js'
import { NotFoundError, BadRequestError } from '../utils/errors.js'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const PATCHES_DIR = join(ROOT, 'patches')

/**
 * 版本切换前卷快照的默认目录（平台自有、运行用户必然可写）。
 *
 * 真实故障：内置默认是 `/backup/dsh-multitenant`（为多机部署/独立备份盘设计），
 * 但在"平台以普通用户直接跑在宿主机"的常见形态下 `/backup` 根本不存在且根目录
 * 需要 root 才能创建 → 备份目录 EPERM → **「更新」按钮必然失败**（用户实测：
 * `✗ 备份目录不可用 /backup/dsh-multitenant: EPERM`）。
 *
 * 安全语义不变：备份依旧"失败即中止，绝不在没有退路的情况下动容器"，只是把
 * 退路放在平台自己管得着的地方，而不是一个可能要 root 才能创建的绝对路径。
 * 想放到独立备份盘/共享存储，改 config.json 的 dsh.backupDir 即可。
 */
const DEFAULT_BACKUP_DIR = join(ROOT, 'data', 'backups')

/**
 * 确认备份目录可用并返回最终路径。
 *
 * 顺序：显式配置 > 平台 data/backups。
 * 配置的目录不可写时**自动降级**到 data/backups 并显著告警，而不是让「更新」
 * 直接失败——对一个"保护性"步骤来说，换到可写的位置比拒绝执行更有价值。
 *
 * @returns {{ dir: string, fallbackFrom: string|null }}
 */
function ensureBackupDir() {
  const configured = CONFIG.dsh?.backupDir
  const candidates = configured ? [configured, DEFAULT_BACKUP_DIR] : [DEFAULT_BACKUP_DIR]
  let lastErr = null

  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true })
      return { dir, fallbackFrom: lastErr ? candidates[0] : null }
    } catch (err) {
      if (!lastErr) lastErr = err
    }
  }

  // 连平台自有目录都建不了（只读文件系统等）→ 此时必须明确报错
  throw new Error(`备份目录不可用 ${candidates.join(' / ')}: ${lastErr?.message ?? '未知错误'}`)
}

/**
 * 判断"能否在这个路径下创建目录"，**不产生任何副作用**。
 *
 * 做法：向上找到最近的已存在祖先，检查它是否可写（`accessSync(W_OK)`）。
 * 这与真正 `mkdirSync` 的成败高度一致（权限/只读文件系统），同时不会像
 * `mkdirSync` 那样真的把目录建出来 —— 预览必须零副作用。
 *
 * @param {string} dir
 * @returns {string|null} 可用返回 null，否则返回原因
 */
function checkDirWritable(dir) {
  let cur = resolve(dir)
  for (;;) {
    if (existsSync(cur)) {
      try {
        accessSync(cur, constants.W_OK)
        return null
      } catch (err) {
        return err.message
      }
    }
    const parent = resolve(cur, '..')
    if (parent === cur) return `路径不存在且无法回溯到可写祖先: ${dir}`
    cur = parent
  }
}

/**
 * 只探测备份目录是否可用，不创建任何目录（供 dryRun 预览报告）。
 * @returns {{ dir: string|null, ok: boolean, fallbackFrom: string|null, error: string|null }}
 */
function probeBackupDir() {
  const configured = CONFIG.dsh?.backupDir

  // 未显式配置 → 平台自有目录（必然随 data/ 可写）
  if (!configured) {
    const err = checkDirWritable(DEFAULT_BACKUP_DIR)
    return err
      ? { dir: null, ok: false, fallbackFrom: null, error: `${DEFAULT_BACKUP_DIR}: ${err}` }
      : { dir: DEFAULT_BACKUP_DIR, ok: true, fallbackFrom: null, error: null }
  }

  const configuredErr = checkDirWritable(configured)
  if (!configuredErr) {
    return { dir: configured, ok: true, fallbackFrom: null, error: null }
  }

  // 配置的目录不可写 → 报告"会降级"，让管理员提前知道（而不是等更新时才发现）
  const fallbackErr = checkDirWritable(DEFAULT_BACKUP_DIR)
  return fallbackErr
    ? {
        dir: null,
        ok: false,
        fallbackFrom: null,
        error: `${configured}: ${configuredErr}（备用目录 ${DEFAULT_BACKUP_DIR} 也不可用：${fallbackErr}）`,
      }
    : {
        dir: DEFAULT_BACKUP_DIR,
        ok: true,
        fallbackFrom: configured,
        error: null,
      }
}

/**
 * 当前要使用的 patch 目录。
 *
 * 生产上恒为 `<repo>/patches`。测试通过 `patchDirForTest` 指向临时目录，
 * 避免像 restContainer 这样的用例去动仓库里的真实 patch 文件。
 */
let patchDirForTest = null
/** @internal 仅供测试：把 patch 目录临时指向别处；传 null 还原 */
export function setPatchDirForTest(dir) {
  patchDirForTest = dir || null
}
function patchesDir() {
  return patchDirForTest ?? PATCHES_DIR
}
const SCRIPTS_DIR = join(ROOT, 'src', 'services')
// 确保 patches 目录存在（旧版入口在启动时创建，模块化版需自行保证）
mkdirSync(patchesDir(), { recursive: true })

/** 租户卷内 DSH 凭据文件（损坏会让 DSH 拒绝启动） */
const CREDENTIALS_BASENAME = '.credentials.yaml'

/**
 * 判断一次启动失败是否由**凭据文件损坏**引起。
 *
 * 用 DSH 自己的报错当判据（生产依赖里没有 YAML 库，写不出等价的解析器；
 * DSH 的 credentials-local 才是权威）。必须同时命中文件名与错误类型，
 * 否则会把 OOM、端口占用等无关故障误判成"凭据坏了" —— 那会白白隔离掉
 * 用户已保存的 API Key。
 * @param {string} text 诊断文本（containerDiagnostics 的输出）
 * @returns {boolean}
 */
/**
 * webserver host 形态与镜像 schema 的错配判据（B 案配套，export 供单测）：
 *  - 'legacy'  ：patch 烘了静态 IP 但镜像是旧 schema（只认字面量 127.0.0.1|0.0.0.0）
 *                → 应回落 0.0.0.0 旧形
 *  - 'wildcard'：patch 是 0.0.0.0 但镜像已禁 wildcard（只认本机具体地址）
 *                → 应升级静态 IP
 * 两条报错都来自 dsh-host-webserver 自己的校验输出，按原话特征匹配。
 */
export function classifyHostSchemaMismatch(text) {
  const s = String(text || '')
  if (/expected\s+"127\.0\.0\.1"\s*\|\s*"0\.0\.0\.0"/.test(s)) return 'legacy'
  if (/unspecified \(wildcard\) address/.test(s)) return 'wildcard'
  return null
}

function isCredentialsCorruption(text) {
  const s = String(text || '')
  if (!s.includes(CREDENTIALS_BASENAME)) return false
  return /invalid document|credentials-local|failed to parse/i.test(s)
}

export class UserService {
  /** 管理端列表的短 TTL 缓存：{ at, data }；由 _saveState 失效 */
  _usersCache = { at: 0, data: null }
  constructor() {
    this.state = dataService.loadState()
    this.state.usages = this.state.usages || {} // 每日使用时长记录 { address: { date, minutes } }
    this.waitQueue = [] // 等待队列
  }

  /**
   * 永久挂起·置位（方案 C，2026-12-09）：租户声明"容器有定时任务/常驻职责"，
   * 豁免闲置清理的停止与销毁两阶段。理由必填（≤200 字，供管理台审阅），
   * 置位即生效、无需审批——管理透明靠台账与 tab，不靠闸门。
   * 若容器此刻不在 running（stopped/destroyed），顺手走既有启动链拉回——
   * "挂起一个已停的容器"没有意义，用户的意图就是"它应该一直活着"。
   */
  async setKeepAlive(address, reason, by = 'user') {
    const user = this.state.swtcUsers?.[address]
    if (!user) throw new Error('用户不存在')
    const trimmed = String(reason || '')
      .trim()
      .slice(0, 200)
    if (!trimmed) {
      const err = new Error('永久挂起必须填写理由（供管理员审阅）')
      err.statusCode = 400
      err.code = 'KEEP_ALIVE_REASON_REQUIRED'
      throw err
    }
    // 资格闸（12-10 用户指正：只有 CWT 解限用户或管理员可挂起）：普通 did
    // 账户不该有"让平台无限期保机"的能力。判据与限时豁免同源 isExemptSync
    // （持 CWT=实名单解除），管理员另判 isAdmSync；服务端硬闸，UI 只是入口
    // 隐藏。解除不受此闸约束（收缩永远合法）。
    if (!credentialService.isExemptSync(address) && !credentialService.isAdmSync(address)) {
      const err = new Error('永久挂起需要 CWT 解限凭证或管理员身份')
      err.statusCode = 403
      err.code = 'KEEP_ALIVE_REQUIRES_CWT'
      throw err
    }
    user.keepAlive = true
    user.keepAliveReason = trimmed
    user.keepAliveAt = Date.now()
    user.keepAliveBy = by
    // 豁免计时从挂起起算：解除后若真闲置，重新攒满窗口才会被停
    user.lastSeenAt = Date.now()
    await this._saveState()
    // 容器不在跑 → 拉回（复用"进入容器"同一条编排链，失败不吞掉挂起记账：
    // 记账与运行态分开——管理台可见"已挂起但容器暂未起"，重试由用户/定时器完成）
    let booted = true
    if (user.containerStatus !== 'running') {
      try {
        await this.ensureContainer(address)
      } catch (err) {
        booted = false
        console.warn(
          `[keepalive] ${address.slice(0, 10)}… 挂起已记账但容器拉起失败（cleanup 定时器/下次进入重试）:`,
          err.message,
        )
      }
    }
    return { ok: true, keepAlive: true, reason: trimmed, booted }
  }

  /**
   * 永久挂起·解除：本人或管理员（路由层判权，此处只管账）。解除后容器回到
   * 正常闲置计时——从此刻起重新攒 stopTimeoutMs，不会被"历史空闲"立即补停。
   */
  async clearKeepAlive(address) {
    const user = this.state.swtcUsers?.[address]
    if (!user) throw new Error('用户不存在')
    const was = user.keepAlive === true
    delete user.keepAlive
    delete user.keepAliveReason
    delete user.keepAliveAt
    delete user.keepAliveBy
    user.lastSeenAt = Date.now() // 解除点=新空闲窗口的起点（同上对称语义）
    await this._saveState()
    return { ok: true, keepAlive: false, was }
  }

  /**
   * 重启容器（用于安装插件后重启 DSH 服务）
   */
  async restartContainer(address) {
    address = normalizeAddress(address)
    const name = swtcContainerName(address)
    const info = await dockerService.containerInfo(name)

    // 容器不在了 ≠ 报错（线上故障：「重启 DSH」抛 Container ... not found）。
    // 界面停留期间清理定时器可能把已停止 >60min 的容器销毁（或有人手工
    // docker rm）—— 状态漂移。用户点"重启"的意图是"让我的 DSH 跑起来"，
    // 所以这里降级为"启动"：委托 ensureContainer（停止→start、缺失→重建，
    // 且沿用该租户 pinnedImage）。数据卷一直保留，重建是无损的。
    if (!info.exists) {
      if (!this.state.swtcUsers?.[address]) {
        // 平台没有这个租户的任何记录：不能凭空给未知地址造容器
        throw new NotFoundError(`租户不存在: ${address}`)
      }
      console.warn(`[restart] ${address.slice(0, 10)}… 容器不存在（状态漂移），降级为启动/重建`)
      const port = await this.ensureContainer(address)
      return { ok: true, recreated: true, port }
    }

    // 绑定挂载源必须是"文件"：若 patch 缺失/被误删，Docker 会把源补建成"目录"，
    // 挂载到镜像内的文件挂载点时报 exit 127（directory onto file，容器起不来）。
    // 这里用重启前的对外端口显式重建 patch 文件（避免再次启动失败）。
    //
    // 注意是**每次重启都重建**，不只是文件缺失时：patch 里的 trustedHosts 由
    // 当前 PUBLIC_HOST 推导，而 patch 是创建容器时烘死的（宿主机文件 bind-mount
    // 进容器 /patches/tenant.patch.yml，DSH 启动时读取）。改完 config.json 的
    // server.publicHost 后若不重建，容器仍只信任旧 IP：DSH 的 /api fence 对
    // "非回环且不在 trustedHosts"的 authority 直接 403（`forbidden`），表现为
    // directoryPicker 等宿主管道报 `transport failure ... HTTP 403`。
    // 详见 test/tenant-patch-refresh.test.js。
    const patchFile = join(patchesDir(), `swtc-${address}.yml`)
    const portForPatch = this.state.swtcUsers?.[address]?.port
    if (portForPatch != null) {
      let patchIsFile = false
      let current = null
      try {
        patchIsFile = statSync(patchFile).isFile()
      } catch {
        patchIsFile = false
      }
      if (patchIsFile) {
        try {
          current = readFileSync(patchFile, 'utf8')
        } catch {
          current = null
        }
      }
      const hostIp = await this._tenantPatchHostIp(address, portForPatch)
      const next = this.tenantPatch(portForPatch, hostIp)
      if (next !== current) {
        mkdirSync(patchesDir(), { recursive: true })
        writeFileSync(patchFile, next)
        console.log(
          patchIsFile
            ? `[restart] ${address} refreshed patch (trustedHosts/publicHost) for :${portForPatch}`
            : `[restart] ${address} rebuilt missing/typed patch file for :${portForPatch}`,
        )
      }
    }

    // 重启容器（B 案 retag 已收口进 dockerService.restartContainer 底层）。
    // A1 刀（2026-11-28 审核）：heal 只挂在 finalize 链（waitReady false →
    // 诊断），管理台"重启"路径里 docker restart 直接抛错时原样上抛——形态错配
    // 的租户既不翻转、管理员还撞裸 docker 错误。现在重启失败先过同一道诊断
    // 自愈（host 翻转/凭据隔离都复用），救不回来才抛原错（对外语义不变）。
    try {
      await dockerService.restartContainer(name, portForPatch)
    } catch (err) {
      let mapped = null
      try {
        mapped = await dockerService.publishedPort(name)
      } catch {}
      const heal = await this._healStartupFailure(address, name, mapped)
      if (!heal.ready) throw err
      console.warn(
        `[restart] ${address} 重启报错已经自愈重试救回（原始: ${String(err && err.message).slice(0, 120)}）`,
      )
    }

    // 等待容器就绪（实际宿主映射 = 内部回环端口）
    const internalPort = await dockerService.publishedPort(name)
    if (internalPort === null) {
      throw new Error(`Container ${name} has no port mapping after restart`)
    }

    // 更新状态。对外口只认「记账值且InRange」——旧兜底 `?? internalPort` 把
    // 回环映射口当对外口写账（2026-11-28 实录：heal 翻转震荡期 port 字段丢失，
    // 49256 顶了 31000，UI 给出的链接直连 docker -p 裸容器、绕过网关代激活，
    // 用户撞见 "dsh web authentication required"）。记账残缺 → findFreePublicPort
    // 重新领号，回环口永不入账。
    if (!this.state.swtcUsers) this.state.swtcUsers = {}
    const recorded = this.state.swtcUsers[address]?.port ?? null
    let port =
      recorded != null && this.portInRange(recorded) && recorded !== internalPort ? recorded : null
    if (port === null) {
      port = await this.findFreePublicPort(null, address, internalPort)
      console.warn(
        `[restart] ${address} 对外口记账缺失/越界(${recorded}) → 重新领号 :${port}` +
          `（内部回环口 ${internalPort} 永不顶替）`,
      )
    }
    this.state.swtcUsers[address] = {
      ...(this.state.swtcUsers[address] ?? {}),
      port,
      internalPort,
      lastSeenAt: Date.now(),
      containerStatus: 'running',
    }
    await this._saveState()

    // 等待容器完全就绪
    const ready = await dockerService.waitReady(internalPort, undefined, {
      containerName: name,
    })
    if (!ready) {
      // 自愈：凭据文件损坏就隔离后重启一次；其它原因带着现场原样上报
      const heal = await this._healStartupFailure(address, name, internalPort)
      if (!heal.ready) {
        throw new Error(`Container ${name} did not become ready after restart\n${heal.diagnostics}`)
      }
    }

    // 确保 DSH 会话的默认工作目录存在（同 finalizeTenant：缺它 bash 全线失败）
    await dockerService.ensureDshWorkspace(name)

    // 恢复网关监听（进程重启后外部端口需要重新接管）
    // bind 可能失败（端口被宿主其他程序占用）——必须上报，否则用户拿到连不上的 URL
    try {
      await tenantGateway.listen(
        port,
        internalPort,
        address,
        await this.resolveTenantCapability(address),
        this.state.swtcUsers?.[address]?.rebuildEpoch ?? null,
      )
    } catch (err) {
      // bind 失败不能把状态留在 running（2026-10 审计：与创建路径同纪律，
      // 假绿=网关没人监听而面板/门禁都当活着）。PORT_TAKEN 额外弃端口：
      // 那是"另一租户在服务这个号"，留着重连会永远撞同一占位。
      const takenByOther = err?.code === 'PORT_TAKEN'
      const rec = this.state.swtcUsers?.[address]
      if (rec) {
        rec.containerStatus = 'stopped'
        rec.stoppedAt = Date.now()
        if (takenByOther) rec.port = null
        await this._saveState()
      }
      throw new Error(
        takenByOther
          ? `restart 后对外端口 ${port} 正为另一租户服务（已弃号，重连将分配新端口）：${err.message}`
          : `restart 后网关端口 ${port} 绑定失败：${err.message}`,
      )
    }

    console.log(
      `[restart] ${address} container restarted successfully (gateway :${port} -> :${internalPort})`,
    )
    // 版本应用/管理台重启可能带进围栏断层（换镜像=换代际），同点冒烟
    this._verifyTenantFence(address, internalPort)
    return { ok: true, address, port, status: 'restarted' }
  }

  /**
   * 启动时修复"patch 配置漂移"：让已有租户的 trustedHosts 跟上当前 PUBLIC_HOST。
   *
   * 为什么需要：patch 里的 trustedHosts 由 PUBLIC_HOST 推导，而它在**创建容器时**
   * 就烘死了（宿主机文件 bind-mount 进容器 /patches/tenant.patch.yml，DSH 启动时
   * 读取，实测**不会热重载**）。运维把 config.json 的 server.publicHost 从 .118 改成
   * .121 后，老容器仍只信任 .118 —— DSH 的 /api fence 对"非回环且不在 trustedHosts"
   * 的 authority 直接 403 `forbidden`，前端表现为
   *   client api: directoryPicker/list failed: transport failure ... HTTP 403
   * 而且这个错误只在用到宿主管道时暴露，普通页面照常打开，极难自查。
   *
   * 这里在启动时对比"磁盘上的 patch"与"按当前配置应生成的 patch"：
   *   - 有漂移 → 重写文件，并重启**正在运行**的容器让 DSH 重新读取；
   *   - 容器已停 → 只重写文件，等它下次启动自然生效（不在这里捞起来跑）。
   * 一个容器失败不影响其它租户，只记录可见的错误。
   *
   * @returns {Promise<{checked:number, refreshed:string[], failed:string[]}>}
   */
  async syncTenantPatches() {
    const users = this.state.swtcUsers ?? {}
    const addresses = Object.keys(users)
    const refreshed = []
    const failed = []

    for (const address of addresses) {
      const user = users[address]
      const port = user?.port
      if (port == null) continue

      const patchFile = join(patchesDir(), `swtc-${address}.yml`)
      const hostIp = await this._tenantPatchHostIp(address, port)
      const next = this.tenantPatch(port, hostIp)
      let current = null
      try {
        current = readFileSync(patchFile, 'utf8')
      } catch {
        current = null
      }
      // 字符级比较：patch 是"当前配置的纯函数"，不一致就是漂移
      if (next === current) continue

      try {
        mkdirSync(patchesDir(), { recursive: true })
        writeFileSync(patchFile, next)
      } catch (err) {
        console.error(`[startup] ${address} 写 patch 失败:`, err.message)
        failed.push(address)
        continue
      }

      // 只有正在运行的容器才值得重启（停了的下次启动会读到新文件）
      const name = swtcContainerName(address)
      let running = false
      try {
        const info = await dockerService.containerInfo(name)
        running = info.exists && info.status === 'running'
      } catch {
        running = false
      }

      if (!running) {
        console.log(`[startup] ${address} patch 已刷新（容器未运行，下次启动生效）`)
        refreshed.push(address)
        continue
      }

      // 先把新 patch 落盘再重启：万一下面的重启抛错，状态也要如实记为"未生效"，
      // 否则 next === current 会让我们误以为已经修好（restartContainer 不写 state）。
      try {
        const prev = this.state.swtcUsers?.[address] ?? {}
        this.state.swtcUsers = this.state.swtcUsers ?? {}
        this.state.swtcUsers[address] = {
          ...prev,
          port,
          internalPort: prev.internalPort ?? null,
          containerStatus: 'running',
        }
        await this._saveState()
      } catch (err) {
        console.error(`[startup] ${address} 保存状态失败:`, err.message)
      }

      try {
        console.log(
          `[startup] ${address} 检测到 patch 配置漂移（trustedHosts 跟不上 publicHost），重启容器使其生效`,
        )
        await this.restartContainer(address)
        refreshed.push(address)
      } catch (err) {
        console.error(`[startup] ${address} 漂移修复重启失败:`, err.message)
        failed.push(address)
      }
    }

    return { checked: addresses.length, refreshed, failed }
  }

  /**
   * 重置容器（删除数据卷并重建，放弃当前配置重新开始）
   */
  async resetContainer(address) {
    address = normalizeAddress(address)
    const name = swtcContainerName(address)
    const volume = swtcVolumeName(address)
    const info = await dockerService.containerInfo(name)

    // 1. 停止并删除容器
    if (info.exists) {
      try {
        await dockerService.stopContainer(name)
      } catch {
        // stop 失败不阻塞：rm 才是终结判定（已停/无响应都直接摘除）
      }
      try {
        await dockerService.removeContainer(name)
      } catch (err) {
        // 2026-10 审计：旧实现把 rm 失败整个吞掉——旧容器还活着却继续删记录、
        // 回收端口，结果容器成孤儿（占着数据卷，后续 removeVolume 必失败），
        // 用户界面"重置成功"实为假动作。删不掉就中止抛错（可重试），
        // "已经没了"则放行。
        if (!/no such container|not found/i.test(String(err?.message || err))) {
          throw new Error(
            `reset 中止：无法移除旧容器（${String(err?.message || err).slice(0, 120)}），请稍后重试`,
          )
        }
      }
    }

    // 2. 删除数据卷
    try {
      await dockerService.removeVolume(volume)
      this._purgeWorkspaceSnapshots(address)
      await this._clearInstallsSafe(address, 'reset')
      console.log(`[reset] Volume ${volume} deleted`)
    } catch (err) {
      const msg = String(err?.message || err)
      // "卷不存在"合法（从未建卷/已清）；其它失败必须中止——卷没删成而记录被删，
      // 下次重建会原样挂回旧卷：用户以为重置了，实际拿到旧数据（重置语义破产）。
      if (!/not found|does not exist|no such volume/i.test(msg)) {
        throw new Error(`reset 中止：无法删除数据卷（${msg.slice(0, 120)}），请稍后重试`)
      }
    }

    // 3. 删除用户记录（保留端口分配）
    const user = this.state.swtcUsers?.[address]
    const port = user?.port
    const tier = user?.tier ?? 1

    // 重置 = 全新开始：结算并清除当日时长记录
    this.settleUsage(address)
    delete this.state.usages[address]

    if (this.state.swtcUsers?.[address]) {
      // 关闭旧网关监听（重置后内部端口会重新分配）
      if (this.state.swtcUsers[address].port) {
        tenantGateway.close(this.state.swtcUsers[address].port)
      }
      delete this.state.swtcUsers[address]
    }

    // 4. 回收端口
    if (port) {
      if (!this.state.availablePorts) this.state.availablePorts = []
      if (!this.state.availablePorts.includes(port)) {
        this.state.availablePorts.push(port)
        this.state.availablePorts.sort((a, b) => a - b)
      }
    }

    await this._saveState()

    // 5. 立即重建全新容器（重置 = 清空后重新开始，一步到位；返回新端口供前端直接跳转）
    let newPort = null
    try {
      newPort = await this.ensureContainer(address)
      console.log(`[reset] ${address} fresh container rebuilt on port ${newPort}`)
    } catch (err) {
      console.error(`[reset] ${address} rebuild failed after reset:`, err.message)
      throw new Error(`容器已清空但重建失败：${err.message}`)
    }

    console.log(
      `[reset] ${address} container & volume deleted, port ${port} recycled, rebuilt on ${newPort}`,
    )
    return {
      ok: true,
      address,
      portRecycled: port,
      volumeDeleted: volume,
      port: newPort,
      rebuilt: true,
    }
  }

  /**
   * 用户主动停止自己的容器：结算当前运行段（保全每日额度），优雅停止
   */
  async stopContainerForUser(address) {
    address = normalizeAddress(address)
    const name = swtcContainerName(address)
    const info = await dockerService.containerInfo(name)
    if (!info.exists) {
      // 状态漂移（清理定时器已销毁/手工 rm）：用户要的"停"已达成了。
      // 照常结算运行段（额度保全不能丢）并把状态对齐，绝不 404。
      this.settleUsage(address)
      const driftUser = this.state.swtcUsers?.[address]
      if (driftUser && driftUser.containerStatus !== 'destroyed') {
        driftUser.containerStatus = 'stopped'
        driftUser.stoppedAt = Date.now()
        await this._saveState()
      }
      console.log(`[user-stop] ${address} container already absent (state aligned)`)
      return { ok: true, address, status: 'already_stopped' }
    }

    // 2026-10 审计：停成功才结算——先结算后停止若失败抛 500，表针已清而容器
    // 照常运行，用户后续使用全部免计（额度保全反被绕过）。
    if (info.status === 'running') {
      const grace =
        this.state.cleanupPolicy?.stopGraceSeconds ?? CONFIG.cleanup.stopGraceSeconds ?? 60
      await dockerService.stopContainer(name, grace)
      this.settleUsage(address)
    } else {
      // 存在但未在跑（paused/exited）：残段就地结算（容器没有"未来"可计费）
      this.settleUsage(address)
    }

    const user = this.state.swtcUsers?.[address]
    if (user) {
      user.containerStatus = 'stopped'
      user.stoppedAt = Date.now()
      await this._saveState()
    }
    console.log(`[user-stop] ${address} container stopped by user (data preserved)`)
    return { ok: true, address, status: 'stopped' }
  }

  /**
   * 强制下线容器（停止容器，保留数据卷）
   */
  async forceStopContainer(address) {
    address = normalizeAddress(address)
    const name = swtcContainerName(address)
    const info = await dockerService.containerInfo(name)

    if (!info.exists) {
      // 漂移：容器本就不在，"强制下线"的目标状态已达成 —— 对齐状态即可。
      // （已销毁的记录别改回 stopped，否则会把清理定时器的结论覆盖掉）
      const driftUser = this.state.swtcUsers?.[address]
      if (driftUser && driftUser.containerStatus !== 'destroyed') {
        driftUser.containerStatus = 'stopped'
        driftUser.stoppedAt = Date.now()
        await this._saveState()
      }
      return { ok: true, address, status: 'already_stopped' }
    }

    if (info.status === 'stopped' || info.status === 'exited') {
      // 已经停止了，直接更新状态
      if (this.state.swtcUsers?.[address]) {
        this.state.swtcUsers[address].containerStatus = 'stopped'
        await this._saveState()
      }
      return { ok: true, address, status: 'already_stopped' }
    }

    // 停止容器
    await dockerService.stopContainer(name)

    // 结算本次运行段（管理端强停也计入当日时长）
    this.settleUsage(address)

    // 更新状态
    if (this.state.swtcUsers?.[address]) {
      this.state.swtcUsers[address].containerStatus = 'stopped'
      this.state.swtcUsers[address].stoppedAt = Date.now()
      await this._saveState()
    }

    console.log(`[force-stop] ${address} container stopped by admin`)
    return { ok: true, address, status: 'stopped' }
  }

  /**
   * 删除用户数据卷（容器必须已停止并删除）
   */
  async deleteUserVolume(address) {
    address = normalizeAddress(address)
    const name = swtcContainerName(address)
    const volume = swtcVolumeName(address)
    const info = await dockerService.containerInfo(name)

    // 如果容器还在运行，先停止
    if (info.exists && info.status === 'running') {
      await dockerService.stopContainer(name)
      console.log(`[delete-volume] ${address} container stopped before volume deletion`)
    }

    // 删除容器（如果存在）
    if (info.exists) {
      try {
        await dockerService.removeContainer(name)
        console.log(`[delete-volume] Container ${name} removed`)
      } catch (err) {
        throw new Error(`Failed to remove container: ${err.message}`)
      }
    }

    // 删除数据卷
    try {
      await dockerService.removeVolume(volume)
      this._purgeWorkspaceSnapshots(address)
      await this._clearInstallsSafe(address, 'volume_deleted')
      console.log(`[delete-volume] Volume ${volume} deleted for ${address}`)
    } catch (err) {
      // 卷已被"移除用户"流程删过 → 重复点清除数据应静默成功，不该弹 500
      if (/no such volume/i.test(err.message)) {
        console.log(`[delete-volume] Volume ${volume} already absent for ${address}`)
      } else {
        throw new Error(`Failed to delete volume: ${err.message}`)
      }
    }

    // 更新状态：关闭网关监听 + 容器销毁
    if (this.state.swtcUsers?.[address]) {
      if (this.state.swtcUsers[address].port) {
        tenantGateway.close(this.state.swtcUsers[address].port)
      }
      this.state.swtcUsers[address].containerStatus = 'destroyed'
      delete this.state.swtcUsers[address].internalPort // 重建时会分配新的内部端口
      await this._saveState()
    }

    return { ok: true, address, volumeDeleted: volume }
  }

  /**
   * 获取用户信息
   */
  /**
   * 判断该地址的容器是否已存在（/connect 所有权口径 B 用：
   * 已存在免签名直连，需要创建时才要求钱包签名）
   * @param {string} address
   * @returns {Promise<boolean>}
   */
  async containerExists(address) {
    const info = await dockerService.containerInfo(swtcContainerName(normalizeAddress(address)))
    return info.exists
  }

  /**
   * 状态落盘 + 列表缓存失效。所有 saveState 统一走这里 ——
   * 少挂一处就会让管理员点完按钮看到旧状态。
   * {session}：加入外部事务（审批多表写共用事务，§5.2 边界①）；缺省自开单事务。
   */
  async _saveState(opts = {}) {
    this.invalidateUsersCache()
    await stateStore.save(this.state, opts)
  }

  /**
   * M2-1：provider='mongodb' 时启动从库整读、原地水合缓存（server 迁移钩子后调）。
   * json = no-op。失败必须拦启动：缓存带着文件旧数上活，之后每次存盘都会把
   * 库里真数抹成旧镜像——静默数据回退，不可逆。
   */
  async init() {
    if ((CONFIG.storage?.provider || 'json') === 'json') return
    const fresh = await stateStore.load()
    this.state.swtcUsers = fresh.swtcUsers ?? {}
    this.state.nextPort = fresh.nextPort ?? 31000
    this.state.availablePorts = fresh.availablePorts ?? []
    this.state.cleanupPolicy = fresh.cleanupPolicy ?? this.state.cleanupPolicy
    this.state.usages = fresh.usages ?? {}
    this.invalidateUsersCache()
    console.log(
      '[state] 已从 MongoDB 水合用户域状态：租户 ' +
        Object.keys(this.state.swtcUsers).length +
        ' 个',
    )
  }

  /**
   * 确保用户容器存在并运行
   * @param {boolean} skipQueueCheck - 跳过队列检查（队列处理时调用）
   */
  async ensureContainer(address, skipQueueCheck = false, image = null) {
    address = normalizeAddress(address)

    // 每日使用时限额度检查（超限抛 USAGE_LIMIT_REACHED）
    this.ensureUsageAllowed(address)

    const name = swtcContainerName(address)
    const volume = swtcVolumeName(address)

    // 1) 容器已存在：启动（若停止）→ 读取实际映射端口（内部回环）→ 等待就绪
    const info = await dockerService.containerInfo(name)
    if (info.exists) {
      if (info.status !== 'running') {
        await dockerService.startContainer(name, this.state.swtcUsers?.[address]?.port ?? null)
        // 等待容器完全启动
        await new Promise((r) => setTimeout(r, 3000))
      }

      // 获取端口映射（可能需要重试）；宿主实际映射的就是内部回环端口
      let internalPort = await dockerService.publishedPort(name)

      // 如果端口映射丢失，尝试重启容器
      if (internalPort === null) {
        console.warn(`[user] Container ${name} has no port mapping, restarting...`)
        await dockerService.restartContainer(name, this.state.swtcUsers?.[address]?.port ?? null)
        await new Promise((r) => setTimeout(r, 5000))
        internalPort = await dockerService.publishedPort(name)
      }

      if (internalPort === null) {
        throw new Error(`SWTC container ${name} has no readable port mapping`)
      }
      // 对外端口以**记账**为准（旧兜底 `?? internalPort` 会把内部回环号当对外号
      // 绑上 0.0.0.0——绕过段纪律，弃号场景重连必踩）。记账缺失/越界/被外人占
      // → findFreePublicPort 换号 → 拆容器（卷保留）按新映射重建。
      const recorded = this.state.swtcUsers?.[address]?.port ?? null
      // 旧容器未拆，其 127.0.0.1 映射口探针必撞——豁免记账（见 findFreePublicPort）
      const port = await this.findFreePublicPort(recorded, address, internalPort)
      if (port === recorded) {
        return await this.finalizeTenant(address, name, port, internalPort)
      }
      console.log(
        `[port] ${address.slice(0, 8)}… 对外端口 ${recorded ?? '缺失'} → ${port}（弃号/越界/外部占用），重建容器换新映射，卷数据保留`,
      )
      await dockerService.removeContainer(name)
      // 清记账：下方创建路径经"回收池→nextPort→探针改派"重新领号
      if (this.state.swtcUsers?.[address]) this.state.swtcUsers[address].port = null
      // fall through 到创建路径
    }

    // 2) 资源预检（队列处理时跳过）
    if (!skipQueueCheck) {
      const tier = this.state.swtcUsers?.[address]?.tier ?? 1
      const check = await this.preflightCheck(tier)
      if (!check.ok && this.preflightMode() === 'enforce') {
        // 资源不足，添加到等待队列
        const queueResult = this.addToWaitQueue(address, tier)
        if (queueResult.full) {
          const error = new Error('等待队列已满，请稍后再试')
          error.code = 'QUEUE_FULL'
          throw error
        }
        const error = new Error('资源不足，已进入等待队列')
        error.code = 'RESOURCE_EXHAUSTED'
        error.queuePosition = queueResult.position
        error.failedResources = check.failed
        throw error
      }
      if (!check.ok) {
        console.warn(
          `[preflight] 资源不足: ${check.failed.join(', ')} —— preflightMode=warn，照常放行（上线观察期行为）`,
        )
      }
    }

    // 3) 容器不存在：创建新容器
    //
    // 镜像优先级：显式传入 > 该租户钉住的镜像 > 平台默认（latest）。
    // 「钉住」必须在这里也生效：租户被销毁后下次连接会走这条路径重建，
    // 若忽略它，pin 会被悄悄重置回 latest —— 那这个功能就是假的。
    if (!image) {
      const pinned = this.state.swtcUsers?.[address]?.pinnedImage ?? null
      if (pinned) image = pinned
    }

    // 优先使用回收的对外端口，其次使用 nextPort；内部回环端口双段配对/随机。
    // 端口段纪律（2026-11，方案 B 配套）：对外端口一律以 [basePort, maxPort]
    // 为界（唯一对外段；2026-11-14 去掉了与它同义的 public* 重复键）——回收池
    // 越界旧号就地丢弃，own 越界视为无号重发，nextPort 越界走征用/耗尽既有路径。
    // 段值由 config 收口，隧道映射段与发号段同源。
    const { pub } = this.tenantPortRanges()
    let port = null
    while (this.state.availablePorts?.length > 0 && port === null) {
      const candidate = this.state.availablePorts.shift()
      if (this.portInRange(candidate)) {
        port = candidate
        console.log(`[port] using recycled port ${port} for ${address}`)
      } else {
        console.log(
          `[port] discarding out-of-range recycled port ${candidate} (range ${pub.base}..${pub.max})`,
        )
      }
    }
    if (port === null) {
      const ownRaw = this.state.swtcUsers?.[address]?.port ?? null
      const own = ownRaw !== null && this.portInRange(ownRaw) ? ownRaw : null
      if (ownRaw !== null && own === null) {
        console.log(
          `[port] ${address.slice(0, 8)}… stale port ${ownRaw} out of range (range ${pub.base}..${pub.max}), reassigning`,
        )
      }
      port = own ?? this.state.nextPort ?? pub.base
      // 2026-10 审计：领号即推进 nextPort（同步原子，两个 await 之间不插队）。
      // 此前只在 createContainer 成功后才推进——并发开通的两个租户读到同一个
      // nextPort，各自建容器都成功，撞点在网关 listen（见 tenant-proxy 的
      // owner 门）：第二个会关掉第一个的监听=跨租户劫持。预推进让端口发放
      // 本身就是原子的；创建失败多跳的号作废不用回收（跳号无害，重排有洞）。
      if (own === null) this.state.nextPort = port + 1
      // 端口即将耗尽：把「容器已销毁（destroyed）、记录还占着端口」的闲置端口
      // 一次性征用进回收池，供新用户使用（征用时按端口段纪律滤掉越界号）
      if (!this.portInRange(port) && (await this.reclaimDestroyedPorts(address)) > 0) {
        const reclaimedPort = this.state.availablePorts.shift()
        if (reclaimedPort !== undefined) {
          port = reclaimedPort
          console.log(`[port] reclaimed destroyed tenants' ports, using ${port} for ${address}`)
        }
      }
    }
    // 对外占用探号（40xxx 混段部署的常态）：候选号被外部程序监听 → 段内改派。
    // 回收池号被占不回池（"洞"是别人的，回池下次照撞）；destroyed 记录的号已由
    // 弃号清账，下次连接由本函数重新领号。
    port = await this.findFreePublicPort(port, address)
    const tier = this.state.swtcUsers?.[address]?.tier ?? 1
    const limits = getTierLimits(tier)
    // 双段配对模式：内部回环口由对外口推导（一一对应，findFreePublicPort
    // 已两端探过）；旧模式维持随机分配。
    let internalPort = this.internalForPublic(port) ?? this.allocateInternalPort()
    const excludedInternal = new Set() // 本次创建已尝试过的内部端口（冲突时换新）

    for (let attempt = 0; attempt < 64; attempt++) {
      if (attempt > 0) {
        port = port + 1
        // 跳号重试同样先占后建（与领号处同一纪律，见上方注释）
        if (port >= (this.state.nextPort ?? 0)) this.state.nextPort = port + 1
        // 双段模式：整对换号——对外口 +1，配对回环口跟着平移
        const paired = this.internalForPublic(port)
        if (paired !== null) internalPort = paired
      }
      if (!this.portInRange(port)) {
        throw new Error(`exhausted host port range for SWTC tenant ${address}`)
      }

      const patchFile = join(patchesDir(), `swtc-${address}.yml`)
      // B 案：webserver.host=受管静态 IP（与 createContainer --ip 同源）；
      // 拿不到段=降级旧形，新版 DSH 镜像会拒启——告警要响（判例：静默半死最难查）
      const hostIp = await this._tenantPatchHostIp(address, port)
      if (!hostIp)
        console.warn(
          `[create] ${address} 受管租户网段不可得，webserver.host 落回 0.0.0.0——` +
            '新版 DSH（拒绑 wildcard 的镜像）将启动失败，请检查 dsh-tenant-net 状态',
        )
      writeFileSync(patchFile, this.tenantPatch(port, hostIp)) // patch 里 trustedHosts 用对外端口

      try {
        await dockerService.createContainer(name, internalPort, volume, patchFile, limits, {
          image,
          ip: hostIp,
        })
        // 换容器是"代际事件"：记入 rebuildEpoch，网关雷达据此让旧页面自愈
        if (this.state.swtcUsers[address]) this.state.swtcUsers[address].rebuildEpoch = Date.now()
        // 审查 F6：立刻落盘。旧顺序要等 finalize 的 _saveState——崩在那之前就
        // 等于 epoch 回拨，重启后重绑的网关揣着旧代号，旧页面雷达永不再刷
        try {
          await this._saveState()
        } catch {}
        this.state.nextPort = Math.max(this.state.nextPort ?? pub.base, port + 1)
        // 新容器 = 可还原画面：active 快照合回（不覆盖已有文件；判例 2026-10-29）
        await this._restoreWorkspace(address, name)
        return await this.finalizeTenant(address, name, port, internalPort)
      } catch (err) {
        const msg = String(err.stderr)
        // 容器已存在（并发连接）：直接接管
        if (msg.includes('already in use')) {
          const info2 = await dockerService.containerInfo(name)
          if (info2.exists) {
            if (info2.status !== 'running') {
              await dockerService.startContainer(name, port)
            }
            const p2 = await dockerService.publishedPort(name)
            if (p2 !== null) {
              const p2public = this.state.swtcUsers?.[address]?.port ?? p2
              return await this.finalizeTenant(address, name, p2public, p2)
            }
          }
          continue
        }
        // 内部回环端口冲突（Bind for 127.0.0.1:xxxxx / port is already allocated）：
        // 对外端口现在由网关监听、docker 不再发布，故 docker 层只会因内部端口冲突报错。
        // 旧模式：换一个新的内部端口重试（对外端口不动）。
        // 双段模式：记占用账（探针后被人抢绑，TOCTOU 实锤），整对换号——
        // 循环顶部 port+1 会重算配对回环口，一一对应不破坏。
        if (msg.includes('port is already allocated') || msg.includes('Bind for 127.0.0.1')) {
          if (this.internalForPublic(port) !== null) this.recordOccupation(internalPort, 'internal')
          excludedInternal.add(internalPort)
          internalPort = this.allocateInternalPort(excludedInternal)
          continue
        }
        throw err
      }
    }
    throw new Error(`could not allocate a host port for SWTC tenant ${address}`)
  }

  /**
   * 租户收尾：写入 state（含内部回环端口）→ 等待容器就绪 → 开放网关监听
   * @param {string} address
   * @param {string} name 容器名
   * @param {number} port 对外端口（网关监听，用户 URL 用）
   * @param {number} internalPort 内部回环端口（容器实际映射）
   */
  /**
   * 取某租户的 DSH 版本能力，用于网关分岔（放行 / 明确拒绝）。
   *
   * 为什么不直接用 state 里的 `requiresToken`：
   *   该字段是 finalizeTenant 写的，但 restoreFromDocker / restart 等路径下
   *   租户记录可能是平台升级前留下的（没有这个字段）。此时回退到
   *   `imageCapability()`（按镜像 ID 缓存，命中零 docker 开销），
   *   而不是把"未知"当"老版本可直通"——后者会让用户撞上英文 401。
   *
   * @returns {Promise<{requiresToken:boolean|null, version:string|null,
   *                    tokenAuthSince?:string}>} 永不抛：读不到就返回未知能力
   */
  async resolveTenantCapability(address) {
    address = normalizeAddress(address)
    const recorded = this.state.swtcUsers?.[address]

    // ------------------------------------------------------------------
    // 唯一权威依据：**租户容器实际在用的那个镜像**
    //
    // 这里曾经用 `dockerService.imageId()`（= 当前平台镜像）去判断，那是错的：
    // 租户容器固定引用创建时的镜像，管理员之后切换镜像并不会改变已存在的容器。
    // 用平台当前镜像的结论去描述旧容器，会得出与容器真实情况相反的判定：
    //   实测 09:52 用 0.1.0-rc.2 建好容器（可进），09:55 管理端切到 0.1.5-rc.1，
    //   于是平台把"当前镜像 0.1.5-rc.1 需要认证"套到了这个跑 0.1.0-rc.2 的
    //   容器上，把它拦下来并声称"该容器使用的 DSH 0.1.5-rc.1"——既拦错了，
    //   报出的版本也是假的。
    //
    // 因此：先读容器真实镜像 ID，按该 ID 查能力（按镜像 ID 缓存，命中零开销）。
    // ------------------------------------------------------------------
    let containerImageId = null
    try {
      containerImageId = await dockerService.containerImageId(swtcContainerName(address))
    } catch {
      // 容器不存在/查询失败 → 落到记录或当前镜像兜底
    }

    if (containerImageId) {
      // 平台当前镜像的版本：只用于让拒绝信息能区分
      // "容器落后于平台镜像"（→ 重建容器）与"平台镜像本身就要认证"（→ 回退镜像）。
      // 读不到就算了（null），不影响主判定。
      let platformVersion = null
      try {
        platformVersion = (await dockerService.imageCapability())?.version ?? null
      } catch {
        // 忽略：仅影响错误信息的措辞
      }

      // 记录里的快照恰好就是"这个容器的镜像"→ 最省，直接采纳（内容必然一致）
      if (
        recorded &&
        typeof recorded.requiresToken === 'boolean' &&
        recorded.imageId === containerImageId
      ) {
        return {
          requiresToken: recorded.requiresToken,
          version: recorded.baseImageVersion ?? null,
          platformVersion,
        }
      }
      // 否则按容器真实镜像探测（结果按镜像 ID 缓存）
      try {
        const cap = await dockerService.imageCapability(containerImageId)
        return {
          requiresToken: cap.requiresToken,
          version: cap.version,
          tokenAuthSince: cap.tokenAuthSince,
          platformVersion,
        }
      } catch (err) {
        console.error(`[capability] ${address} 查询容器镜像能力失败:`, err.message)
        return { requiresToken: null, version: null }
      }
    }

    // 容器不存在：此时该租户还没有可进入的容器，用记录快照或当前镜像兜底
    if (recorded && typeof recorded.requiresToken === 'boolean') {
      try {
        const platformImageId = await dockerService.imageId()
        if (platformImageId && platformImageId === recorded.imageId) {
          return {
            requiresToken: recorded.requiresToken,
            version: recorded.baseImageVersion ?? null,
          }
        }
      } catch {
        // 继续走下面的探测
      }
    }

    try {
      const cap = await dockerService.imageCapability()
      return {
        requiresToken: cap.requiresToken,
        version: cap.version,
        tokenAuthSince: cap.tokenAuthSince,
      }
    } catch (err) {
      console.error(`[capability] ${address} 查询镜像能力失败:`, err.message)
      // 返回未知（null）→ 网关保守拒绝，不会误放行
      return { requiresToken: null, version: null }
    }
  }

  async finalizeTenant(address, name, port, internalPort) {
    if (!this.state.swtcUsers) this.state.swtcUsers = {}
    const prev = this.state.swtcUsers[address] ?? {}
    const tier = prev.tier ?? 1
    const startedAt = prev.usageStartedAt ?? Date.now()

    // 顺序很重要（修复"假 running"窗口）：
    //   ① 等容器真正就绪 → ② 网关 bind 成功 → ③ 才写 running 并落盘。
    // 修复前是"先写 running 落盘、再等就绪（最长 120s）、最后才 listen"，
    // 期间状态/接口都报 running 并给出端口，用户 302 过去是 connection refused；
    // 且 waitReady 失败时容器已创建在跑，却不回滚 → 孤儿容器 + 状态不一致。

    // ① 就绪探测（失败 → 自愈一次，仍失败则回滚容器，不留下半启动态）
    const ready = await dockerService.waitReady(internalPort, undefined, {
      containerName: name,
    })
    if (!ready) {
      // _healStartupFailure 会先采集现场（回滚会删容器，日志随之永久消失），
      // 仅在确认是凭据文件损坏时才隔离并重启；其它故障原样走回滚。
      const heal = await this._healStartupFailure(address, name, internalPort)
      if (!heal.ready) {
        await this._rollbackFailedContainer(address, name, internalPort, {
          reason: `did not become ready on port ${internalPort} within ${CONFIG.docker.startupTimeoutMs}ms`,
        })
        throw new Error(
          `SWTC container ${name} did not become ready on port ${internalPort} within ` +
            `${CONFIG.docker.startupTimeoutMs}ms\n${heal.diagnostics}`,
        )
      }
    }

    // ①″ 确保 DSH 会话的默认工作目录存在（/root/workspace）。
    //     缺它会让 bash 沙箱的 spawn 因 cwd 不存在抛 ENOENT，且报错被误写成
    //     `spawn bwrap ENOENT`（容器内所有 bash 命令都会失败）。
    await dockerService.ensureDshWorkspace(name)

    // ①′ 记录该容器所用镜像的 DSH 版本与能力（缓存过，命中不产生 docker 开销）。
    //    为什么在收尾时记录：容器一旦创建就固定引用某个镜像，版本随之固定；
    //    网关据此决定"放行即进"还是"该版本需要认证（明确报错）"，
    //    check-rpc 也据此决定要不要带认证 cookie。
    const cap = await dockerService.imageCapability()
    const capFields = {
      baseImageVersion: cap.version ?? null,
      imageId: cap.imageId ?? null,
      requiresToken: cap.requiresToken, // true/false/null(未知)
    }

    // 自愈留下的隔离痕迹要带到最终记录里：下面的 `...prev` 是函数入口的快照，
    // 早于 _healStartupFailure 写入，不显式合并就会被覆盖掉。
    const cur = this.state.swtcUsers?.[address]
    const healFields = cur?.credentialsQuarantinedAt
      ? {
          credentialsQuarantinedAt: cur.credentialsQuarantinedAt,
          credentialsQuarantinedPath: cur.credentialsQuarantinedPath ?? null,
        }
      : {}

    // ② 开放网关：外部只能经 0.0.0.0:port 进入，且必须先过会话门禁
    //    bind 失败必须让调用方看见（旧实现吞成日志却照样记 routes + 写 running）
    //    能力随路由一起交给网关：网关据此决定"放行即进"还是"明确拒绝"，
    //    网关刻意不 import 本模块（会成环），只保留这一份快照。
    try {
      await tenantGateway.listen(
        port,
        internalPort,
        address,
        {
          requiresToken: cap.requiresToken,
          version: cap.version,
          tokenAuthSince: cap.tokenAuthSince,
        },
        this.state.swtcUsers?.[address]?.rebuildEpoch ?? null,
      )
    } catch (err) {
      // 绑败一律弃号（2026-11，配合 ensureContainer 的探号领号）：
      // PORT_TAKEN=账内另一租户在册 / EADDRINUSE=宿主外部程序占用 / 其余 bind 错误。
      // 保号=下次重连永撞同号（restart 路径照记录 port 重绑，实测死循环）；
      // 弃号后 ensureContainer 会探号领号、重建容器映射（卷数据不动）。
      // 探针到这里的竞态窗口（发号时空闲、listen 时被抢）由本分支同样兜住。
      // 容器本身是好的，只是对外端口绑不上：保留容器与卷，标记 stopped。
      this.state.swtcUsers[address] = {
        ...prev,
        port: null,
        internalPort,
        tier,
        createdAt: prev.createdAt ?? Date.now(),
        lastSeenAt: Date.now(),
        containerStatus: 'stopped',
        stoppedAt: Date.now(),
        ...capFields,
        ...healFields,
      }
      await this._saveState()
      throw new Error(
        err?.code === 'PORT_TAKEN'
          ? `对外端口 ${port} 正被另一租户服务（状态竞态已自愈：稍后重连将自动分配新端口）`
          : `网关端口 ${port} 绑定失败（该端口可能被宿主其他程序占用，已弃号，重连将自动换号）：${err.message}`,
      )
    }

    // ③ 就绪 + 门禁都通了，才对外宣告 running
    this.state.swtcUsers[address] = {
      ...prev,
      port,
      internalPort,
      tier,
      createdAt: prev.createdAt ?? Date.now(),
      lastSeenAt: Date.now(),
      containerStatus: 'running',
      usageStartedAt: startedAt,
      ...capFields,
      ...healFields,
    }
    delete this.state.swtcUsers[address].stoppedAt
    await this._saveState()
    // ④ 发布冒烟（12-10 围栏自检刀）：创建/重建链当场验对外 Host 过容器围栏，
    //    不等用户踩（league 403 断层曾让用户连撞一天而平台日志全绿）
    this._verifyTenantFence(address, internalPort)
    return port
  }

  /**
   * 回滚一个"创建成功但没能就绪"的容器：删容器、保数据卷、状态置 destroyed。
   * 修复前这条路径不存在，导致 waitReady 超时后容器继续运行却无人管理
   * （状态还写着 running），只能等 15 分钟后的空闲清理碰运气。
   * @private
   */
  async _rollbackFailedContainer(address, name, internalPort, { reason } = {}) {
    console.error(`[finalize] rolling back ${name} (${reason ?? 'unknown'})`)
    try {
      await dockerService.stopContainer(name, 10)
    } catch (err) {
      console.error(`[finalize] rollback stop failed for ${name}:`, err.message)
    }
    try {
      await dockerService.removeContainer(name) // 不删卷：用户数据保留
    } catch (err) {
      console.error(`[finalize] rollback remove failed for ${name}:`, err.message)
    }
    const prev = this.state.swtcUsers?.[address]
    if (prev) {
      this.state.swtcUsers[address] = {
        ...prev,
        internalPort,
        containerStatus: 'destroyed',
        lastSeenAt: Date.now(),
      }
      delete this.state.swtcUsers[address].stoppedAt
      delete this.state.swtcUsers[address].usageStartedAt
      await this._saveState()
    }
  }

  /**
   * 启动未就绪时的自愈：若失败原因是**凭据文件损坏**，隔离该文件并再启一次。
   *
   * 背景（线上故障）：`/dsh-home/.credentials.yaml` 一旦损坏，DSH 的
   * credentials-local 会在启动时拒绝加载 → 进程退出 1 → 3080 永不监听 →
   * 平台只能报"容器未能就绪"，用户完全进不去（数据卷其实是好的）。
   * 这里把坏文件改名为 `.credentials.yaml.broken-<时间戳>`（留档不删），
   * DSH 便能用默认值起来；代价是已保存的 API Key 需要重填，因此
   * 在租户记录里留下 `credentialsQuarantinedAt/Path` 以便界面提示。
   *
   * 判据来自 DSH 自己的报错（见 isCredentialsCorruption）：只对这一种
   * 故障自愈，其它原因照旧走回滚，绝不误伤用户凭据。
   *
   * @returns {Promise<{ready:boolean, quarantined:string|null, diagnostics:string}>}
   */
  /**
   * 该租户 patch 该用哪种 host：mode='legacy'（旧 schema 镜像）→ null（0.0.0.0）；
   * 其余（未记/新镜像）→ 受管静态 IP（拿不到段也落 null，即旧形+创建链告警）。
   */
  async _tenantPatchHostIp(address, port) {
    if (this.state.swtcUsers?.[address]?.patchHostMode === 'legacy') return null
    return (await dockerService.tenantStaticIp?.(port)) ?? null
  }

  async _healStartupFailure(address, name, internalPort) {
    const diagnostics = await dockerService.containerDiagnostics(name)

    // B 案翻转：host 形态与镜像 schema 错配 → 按报错原话换形重写 patch，重启一次。
    // 单次 finalize 只自愈一次（沿用凭据分支同款预算），跨启动幂等（形已对则不再命中）。
    const hostIssue = classifyHostSchemaMismatch(diagnostics)
    if (hostIssue) {
      const port = this.state.swtcUsers?.[address]?.port ?? null
      if (port == null) {
        // B3 刀（2026-11-28 审核）：看见病因却因记账缺失无法开方——旧实现静默
        // 落到下面（容器 crash-loop 时日志零线索）。如实留痕，重启链会重新领号，
        // 下次 heal 就有账可翻。
        console.warn(
          `[heal] ${address} 检出 webserver host 形态错配（${hostIssue}）但对外口记账缺失——` +
            '无法换形；等重启链重新领号后再自愈',
        )
      } else {
        const wantLegacy = hostIssue === 'legacy'
        const hostIp = wantLegacy ? null : ((await dockerService.tenantStaticIp?.(port)) ?? null)
        if (!wantLegacy && !hostIp) {
          // B2 刀（2026-11-28 审核）：镜像要具体 IP、受管段却推不出号（段降级/
          // 端口超出 basePort+240 上限）——无形可换。旧实现在同内容 patch 上
          // 空转重启（每次连接白炸一轮）还打印"翻转"假日志。改为实话拒动。
          console.warn(
            `[heal] ${address} 镜像要求 webserver 绑具体 IP，但端口 :${port} 推不出静态 IP` +
              '（受管网降级？端口段超 240 口上限？）——无形状可换，跳过空转重启，需人工修段或收窄端口',
          )
          return {
            ready: false,
            quarantined: null,
            diagnostics: `${diagnostics}\nhost 换形不可行：受管段推不出端口 ${port} 的静态 IP`,
          }
        }
        const patchFile = join(patchesDir(), `swtc-${address}.yml`)
        try {
          const next = this.tenantPatch(port, hostIp)
          if (readFileSync(patchFile, 'utf8') !== next) writeFileSync(patchFile, next)
          this.state.swtcUsers[address] = {
            ...(this.state.swtcUsers[address] ?? {}),
            patchHostMode: wantLegacy ? 'legacy' : null,
          }
          console.warn(
            `[heal] ${address} webserver host 形态翻转 → ${wantLegacy ? '0.0.0.0（旧 schema 镜像）' : hostIp}，重启重试`,
          )
          await dockerService.startContainer(name, port)
          const ready = await dockerService.waitReady(internalPort, undefined, {
            containerName: name,
          })
          return { ready, quarantined: null, diagnostics }
        } catch (err) {
          return {
            ready: false,
            quarantined: null,
            diagnostics: `${diagnostics}\nhost 翻转重试失败: ${err.message}`,
          }
        }
      }
    }

    if (!isCredentialsCorruption(diagnostics)) {
      return { ready: false, quarantined: null, diagnostics }
    }

    let quarantined = null
    try {
      quarantined = await dockerService.quarantineVolumeFile(
        swtcVolumeName(address),
        CREDENTIALS_BASENAME,
      )
    } catch (err) {
      console.error(`[heal] ${address} 隔离凭据文件失败：${err.message}`)
      return { ready: false, quarantined: null, diagnostics }
    }
    console.warn(
      `[heal] ${address} 凭据文件无法解析，已隔离为 ${quarantined ?? '(文件不存在)'}；` +
        '重启容器重试（已保存的 API Key 需在「模型配置」重填）',
    )

    // 记录以便界面提示；调用方随后会 saveState
    if (!this.state.swtcUsers) this.state.swtcUsers = {}
    this.state.swtcUsers[address] = {
      ...(this.state.swtcUsers[address] ?? {}),
      credentialsQuarantinedAt: Date.now(),
      credentialsQuarantinedPath: quarantined,
    }

    try {
      await dockerService.startContainer(name, this.state.swtcUsers?.[address]?.port ?? null)
    } catch (err) {
      return {
        ready: false,
        quarantined,
        diagnostics: `${diagnostics}\n隔离后重启失败: ${err.message}`,
      }
    }

    const ready = await dockerService.waitReady(internalPort, undefined, { containerName: name })
    return { ready, quarantined, diagnostics }
  }

  // ---------------------------------------------------------------------------
  // DSH 版本：把镜像版本应用到租户容器
  // ---------------------------------------------------------------------------

  /**
   * 查询某租户容器的 DSH 版本归属
   * @returns {Promise<{exists:boolean, status:string, imageId:string|null,
   *                    containerImageId:string|null, stale:boolean, dshVersion:string|null}>}
   */
  async getTenantDshVersion(address) {
    address = normalizeAddress(address)
    const name = swtcContainerName(address)
    const info = await dockerService.containerInfo(name)
    if (!info.exists) {
      return {
        exists: false,
        status: 'missing',
        imageId: null,
        containerImageId: null,
        stale: false,
        dshVersion: this.state.swtcUsers?.[address]?.baseImageVersion ?? null,
      }
    }
    const imageId = await dockerService.imageId()
    const containerImageId = await dockerService.containerImageId(name)
    return {
      exists: true,
      status: info.status,
      imageId,
      containerImageId,
      // 容器记录的是创建时的镜像 ID；与当前镜像不同即"还在旧镜像上"
      stale: Boolean(imageId) && containerImageId !== imageId,
      dshVersion: this.state.swtcUsers?.[address]?.baseImageVersion ?? null,
    }
  }

  /**
   * 把当前租户镜像应用到某个租户容器（重建容器以换镜像，保留数据卷）。
   *
   * 与 /reset 的区别：reset 删数据卷（全新开始），本方法**只重建容器**，
   * 用户数据、配置、技能全部保留，对外 URL（port）也不变。
   *
   * 为什么必须重建容器而不是原地升级：Docker 容器记录的是创建时的镜像 ID，
   * 换 `latest` 标签对已有容器无效（见 docs 讨论）；镜像层要生效只能重建容器。
   *
   * 安全约束（版本切换是**破坏性**操作，可能踩存储格式差异）：
   *   ① 先备份数据卷（唯一可能真丢东西的风险点）
   *   ② 目标镜像必须存在（否则停容器才发现 → 白白停机）
   *   ③ 端口保留（URL 稳定），并防止该端口在重建窗口内被分配给别的租户
   *   ④ 重建失败时回报备份路径，便于人工恢复
   *
   * @param {string} address
   * @param {{mode?: 'rebuild'|'inplace', dryRun?: boolean, backup?: boolean,
   *          skipQueueCheck?: boolean}} opts
   */
  // ═══ 工作目录快照（判例 2026-10-29：workspace 在镜像层，任何拆建都连坐丢文件）═══
  _snapDir() {
    const d = join(dataService.dataDir, 'workspace-snapshots')
    mkdirSync(d, { recursive: true })
    return d
  }

  _snapActive(address) {
    return join(this._snapDir(), `ws-${address}.tar`)
  }

  // 默认进 active 槽（下次容器创建时自动合回）；archiveOnly=true 只进存档槽并
  // 清空 active——**回退语义 = 干净默认**：个人文件存档可寻，但不塞回新容器
  async _snapshotWorkspace(address, name, { archiveOnly = false } = {}) {
    try {
      const dir = this._snapDir()
      const active = this._snapActive(address)
      if (archiveOnly) {
        const arch = join(dir, `ws-${address}-${Date.now()}.archived.tar`)
        const r = await dockerService.exportWorkspaceDir(name, '/root/workspace', arch)
        if (!r.ok) {
          try {
            rmSync(arch, { force: true }) // 半截档/0 字节壳都别留垃圾（审查 F4）
          } catch {}
          if (!r.missing)
            console.warn(`[ws] ${address} 回退前存档失败（回退照常，active 槽保留）：${r.error}`)
          return null
        }
        try {
          rmSync(active, { force: true }) // 新档落定才拆旧档——绝不让两次失败清零唯一留存
        } catch {}
        return arch
      }
      // 审查 F7：同地址并发快照（闲置销毁 vs 管理员 apply 撞车）共用 .tmp 会
      // 交织写坏 tar——tmp 名唯一化，rename 覆盖仍是原子
      const tmp = join(dir, `ws-${address}.${process.pid}-${Date.now()}.tar.tmp`)
      const r = await dockerService.exportWorkspaceDir(name, '/root/workspace', tmp)
      if (!r.ok) {
        try {
          rmSync(tmp, { force: true })
        } catch {}
        if (!r.missing)
          console.warn(`[ws] ${address} 快照失败（重建照常，下次合并的可能是旧快照）：${r.error}`)
        return null
      }
      renameSync(tmp, active)
      return active
    } catch (err) {
      console.warn(
        `[ws] ${address} 快照异常（不阻塞重建）：${String(err?.message || err).slice(0, 160)}`,
      )
      return null
    }
  }

  async _restoreWorkspace(address, name) {
    try {
      const active = this._snapActive(address)
      if (!existsSync(active)) return null
      const r = await dockerService.importWorkspaceMerge(name, active, '/root/workspace')
      if (!r.ok)
        console.warn(
          `[ws] ${address} 快照恢复失败（容器照常可用，画面为新镜像的文件态）：${r.error}`,
        )
      else console.log(`[ws] ${address} 工作文件已从快照合回（不覆盖，已有文件优先）`)
      return r.ok
    } catch (err) {
      console.warn(
        `[ws] ${address} 恢复异常（不阻塞）：${String(err?.message || err).slice(0, 160)}`,
      )
      return null
    }
  }

  /** 拆卷后销安装账（异步容错：账清失败只吼不动主流程——实物已随卷离场，
   *  幽灵行等下次对账/重装自愈；绝不为销账失败回滚已完成的卷删除） */
  async _clearInstallsSafe(address, reason) {
    try {
      const { skillService } = await import('./skill.service.js')
      const n = await skillService.clearInstalls(address, reason)
      if (n) console.log(`[ledger] ${address} 安装账本销记 ${n} 行（${reason}）`)
    } catch (err) {
      console.error(`[ledger] ${address} 销账失败（${reason}）：`, err?.message || err)
    }
  }

  _purgeWorkspaceSnapshots(address) {
    // 审查 F8：地址是变长 base32（30~35 位），`ws-<A>` 裸前缀理论上连坐
    // `ws-<A>x…` 的 B 档——边界字符必须紧跟 . 或 -；单文件抛错也别中断整轮
    try {
      const dir = this._snapDir()
      const base = `ws-${address}`
      for (const f of readdirSync(dir)) {
        if (!f.startsWith(base)) continue
        const rest = f.slice(base.length)
        if (rest && rest[0] !== '.' && rest[0] !== '-') continue
        try {
          rmSync(join(dir, f), { force: true })
        } catch {}
      }
    } catch {
      // 尽力清理
    }
  }

  /**
   * 定格完结账（2026-10-30 判例）：作者把自己容器定格成模板的那一刻，
   * 他"当前用的"就是这套定格物——物理容器内容一字不差（快照正是从它
   * 导出的），只是镜像引用还是母镜像；按 pin 认账即真话。换钉即迁账
   * （与 apply 面同款纪律）：从旧钉模板的引用账里摘掉自己。
   */
  async adoptCommitAsOwn(address, templateId) {
    const rec = this.state.swtcUsers?.[address]
    if (!rec) return { skipped: true, reason: '无该租户记录' }
    const prev = rec.pinnedImage ?? null
    if (prev && prev !== templateId) {
      const envs = await dataService.listEnvironments()
      const old = envs.find((e) => String(e._id) === String(prev))
      if (old && Array.isArray(old.pinnedBy) && old.pinnedBy.includes(address)) {
        old.pinnedBy = old.pinnedBy.filter((x) => x !== address)
        await dataService.putEnvironment(old)
      }
    }
    this.state.swtcUsers[address] = { ...rec, pinnedImage: templateId }
    await this._saveState()
    dataService.logOperation('env_adopt_on_commit', {
      address,
      from: prev,
      to: templateId,
    })
    return { from: prev, to: templateId }
  }

  /**
   * 驳回解钉：镜像即弃之后，钉必须跟着卸——被吊空引用的人下次重建容器
   * 会直接炸。驳回不同于撤板（撤板不驱逐在用者，对象还在；驳回对象物理
   * 消失，吊着的钉是断头账）。返回解绑地址清单，审计如实留痕。
   */
  async unpinHolders(templateId, reason = 'env_reject') {
    const holders = Object.keys(this.state.swtcUsers || {}).filter(
      (a) => String(this.state.swtcUsers[a]?.pinnedImage) === String(templateId),
    )
    for (const a of holders) {
      this.state.swtcUsers[a] = { ...this.state.swtcUsers[a], pinnedImage: null }
    }
    if (holders.length) await this._saveState()
    dataService.logOperation('env_unpin_on_reject', {
      id: String(templateId),
      count: holders.length,
      reason,
    })
    return holders
  }

  /**
   * 下架/撤板时作者回落默认（裁定 2026-10-30）：作者不该继续"住进下架物"。
   * 只动作者本人且只当他当前钉的正是这张模板；其他在用者的钉一律不动
   * （撤板不驱逐在用者的判例保持原样）。文件零风险——重建保文件靠工作目录
   * 快照三件套（拆前存建后合），与 pin 归属无关；变的只是重连不再"回滚到
   * 定格点"，下次定格直接定现在的样子。
   */
  async unpinAuthorOnOffshelf(address, templateId, via = 'offshelf') {
    const rec = this.state.swtcUsers?.[address]
    if (!rec || String(rec.pinnedImage) !== String(templateId)) return { skipped: true }
    this.state.swtcUsers[address] = { ...rec, pinnedImage: null }
    await this._saveState()
    const fresh = await dataService.getEnvironment(String(templateId))
    if (fresh && Array.isArray(fresh.pinnedBy) && fresh.pinnedBy.includes(address)) {
      await dataService.patchEnvironment(String(templateId), {
        pinnedBy: fresh.pinnedBy.filter((a) => a !== address),
      })
    }
    dataService.logOperation('env_offshelf_unpin', {
      address,
      id: String(templateId),
      via,
    })
    return { unpinned: true }
  }

  async applyImageVersion(address, opts = {}) {
    address = normalizeAddress(address)
    const { mode = 'rebuild', dryRun = false, skipQueueCheck = true } = opts
    // 指定要钉到哪个镜像（租户镜像选择）。null = 平台默认（latest）
    const targetImage = opts.image ? String(opts.image) : null
    const backupRequested = opts.backup ?? CONFIG.dsh?.backupBeforeApply !== false

    const name = swtcContainerName(address)
    const volume = swtcVolumeName(address)
    const user = this.state.swtcUsers?.[address]

    if (!user) throw new NotFoundError(`租户不存在: ${address}`)

    const info = await dockerService.containerInfo(name)

    // 容器不存在：没有可重建的对象，交由 /connect 自然创建。
    //
    // 但**指定镜像时必须先把 pin 记下来**，否则"选择镜像"对已销毁的租户
    // 完全无效（下次连接会照旧用平台默认，而界面却提示"已选择"）。
    // 同时也要校验镜像：指定了一个不存在的镜像却报"无需重建"，会骗过管理员。
    if (!info.exists) {
      if (targetImage) {
        const exists = await dockerService.imageId(targetImage)
        if (!exists) {
          throw new BadRequestError(`租户镜像不存在：${targetImage}（请先在第 1/2 步构建该版本）`)
        }
        const ver = await dockerService.imageDshVersion(targetImage)
        if (!ver) {
          throw new BadRequestError(`目标镜像不是可用的 DSH 镜像：${targetImage}`)
        }
        if (!dryRun) {
          this.state.swtcUsers[address] = { ...user, pinnedImage: targetImage }
          await this._saveState()
          // ops 留痕：钉版是"改变世界的动作"，进审计（尽力轨：写失败内部
          // 已 catch 记日志，不反炸调用方；dryRun 预览不改世界所以不留痕）
          dataService.logOperation('dsh_version_pin', {
            address,
            from: user.pinnedImage ?? null,
            to: targetImage,
            dshVersion: ver,
            note: '容器不存在，仅记下钉版（下次创建生效）',
          })
        }
        return {
          skipped: true,
          // 容器本来就不存在 → 不留停机窗口，只是把"下次用哪个镜像"记下来
          reason: `容器不存在，已记住该租户下次创建时使用 ${targetImage}`,
          pinnedImage: targetImage,
          dshVersion: ver,
        }
      }
      return {
        skipped: true,
        reason: '容器不存在（下次连接时会用当前镜像新建，无需重建）',
        dshVersion: user.baseImageVersion ?? null,
      }
    }

    // 目标镜像必须存在——否则要等到停掉容器才发现，白白制造停机。
    // targetImage 非空表示"钉到指定镜像"（租户镜像选择），否则用平台默认 latest。
    const imageId = targetImage
      ? await dockerService.imageId(targetImage)
      : await dockerService.imageId()
    if (!imageId) {
      throw new BadRequestError(
        `租户镜像不存在：${targetImage || CONFIG.docker.image}（请先在第 1/2 步构建该版本）`,
      )
    }
    // 指定镜像时，必须确认它确实是本项目的 DSH 镜像：否则可能把租户指向
    // 任意一个本地镜像（别的项目的 / 完全无关的镜像），容器会起不来。
    // 读版本号同时兼作这个校验 —— 读不到就不是我们的 DSH 镜像。
    const targetVersion = targetImage
      ? await dockerService.imageDshVersion(targetImage)
      : await dockerService.imageDshVersion()
    if (targetImage && !targetVersion) {
      throw new BadRequestError(`目标镜像不是可用的 DSH 镜像：${targetImage}（读不到 DSH 版本号）`)
    }

    const containerImageId = await dockerService.containerImageId(name)
    if (containerImageId === imageId) {
      // 判例（2026-10 用户报"切换后画面没更新还是默认环境"）：容器实际已
      // 在目标镜像上（imageId 相等即证），但账本 pin 停在历史脏值——界面
      // 按 pin 渲染"当前环境"，于是永远显示默认。already-current 必须把
      // pin 自愈成实物：pin 是"我现在用的是哪个模板"的语义指针，真相优先。
      const wantPin = targetImage ?? null
      if ((user.pinnedImage ?? null) !== wantPin) {
        this.state.swtcUsers[address] = { ...user, pinnedImage: wantPin }
        await this._saveState()
        dataService.logOperation('dsh_version_pin', {
          address,
          from: user.pinnedImage ?? null,
          to: wantPin,
          image: wantPin,
          port: user.port ?? null,
          note: '容器已在目标镜像上，pin 按实物自愈（画面与真相收敛）',
        })
      }
      return {
        skipped: true,
        reason: 'already-current',
        containerImageId,
        imageId,
        pinnedImage: wantPin,
        dshVersion: user.baseImageVersion ?? null,
      }
    }

    if (dryRun) {
      // 只探测，绝不写盘（dryRun 的语义是"零副作用"）。
      // 但必须把备份目录可写性报出来：否则用户点了「更新」才发现 EPERM，
      // 白白停一次容器。
      const backupProbe = backupRequested ? probeBackupDir() : null
      return {
        dryRun: true,
        address,
        containerStatus: info.status,
        fromImageId: containerImageId,
        toImageId: imageId,
        targetVersion,
        mode,
        backup: backupRequested,
        backupDir: backupProbe?.dir ?? null,
        // 配置的目录不可写、已自动降级到平台自有目录时要让管理员知道
        backupDirFallback: backupProbe?.fallbackFrom ?? null,
        backupDirError: backupProbe?.error ?? null,
      }
    }

    if (mode === 'inplace') {
      throw new BadRequestError('原地换包模式尚未实现（当前仅支持 rebuild）')
    }

    // ① 备份数据卷（失败即中止，绝不在没有退路的情况下动容器）
    let backupPath = null
    if (backupRequested) {
      const { dir: backupDir, fallbackFrom } = ensureBackupDir()
      if (fallbackFrom) {
        // 显著告警：管理员可能以为备份落在独立盘上，实际落在了平台数据目录
        console.warn(
          `[apply] 备份目录 ${fallbackFrom} 不可写，已自动改用 ${backupDir}（如需指定请设 config.json 的 dsh.backupDir）`,
        )
      }
      const safeVer = String(user.baseImageVersion ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_')
      const fileName = `vol-${volume}-${safeVer}-${Date.now()}.tgz`
      try {
        backupPath = await dockerService.backupVolume(volume, backupDir, fileName)
        console.log(`[apply] ${address} volume backed up to ${backupPath}`)
      } catch (err) {
        throw new Error(`数据卷备份失败，已中止（未改动容器）：${err.message}`)
      }
    }

    // ② 意图先入账（判例 2026-10-29 真机第八案的**字面补全**，审查 F10：原实现
    // 把这段落在 rm 之后——崩溃落在 rm~入账之间时旧 pin 复活、回退意图丢）。
    // 定规：**动手改世界之前，意图先入账**。记录此刻宣告新代；stop/rm 失败留
    // "记录 stopped + 容器犹活"的半态，connect 时按实物自愈（takeover 路径）。
    const keptPort = user.port ?? null
    this.state.swtcUsers[address] = {
      ...user,
      port: keptPort,
      pinnedImage: targetImage,
      containerStatus: 'stopped',
      stoppedAt: Date.now(),
      lastDshVersion: user.baseImageVersion ?? null,
    }
    delete this.state.swtcUsers[address].usageStartedAt
    await this._saveState()

    // ③ 停容器（失败被吞：下面的快照对仍在跑的容器照样可导，行为不比旧版差）
    try {
      await dockerService.stopContainer(name, 30)
    } catch (err) {
      console.error(`[apply] ${address} stop failed:`, err.message)
    }

    // ③.5 拆前必存（判例：不存就重建 = 抹文件）。挪到 stop 之后取**停机定格**
    //（审查 F3：热导运行中目录会捞到撕裂文件，下次代 merge 回新容器）
    await this._snapshotWorkspace(address, name, {
      archiveOnly: opts.workspaceSnapshot === 'archive-only',
    })

    // ④ 删容器（保数据卷）；rm 成功 = 运行段确定终结，此刻结算最准（审计判例：
    // stop 被吞 + remove 中止时清表针 = 旧容器还活却从此不计费）
    try {
      await dockerService.removeContainer(name) // 不删卷
    } catch (err) {
      throw new Error(`移除旧容器失败，已中止：${err.message}`)
    }
    this.settleUsage(address)

    // 保护对外端口：重建窗口内不能被回收池分给别的租户（否则 URL 会变）
    if (keptPort !== null && Array.isArray(this.state.availablePorts)) {
      this.state.availablePorts = this.state.availablePorts.filter((p) => p !== keptPort)
    }

    // ⑤ 重建容器（ensureContainer 会复用记录里的 port → 对外 URL 不变）
    let newPort
    try {
      newPort = await this.ensureContainer(address, skipQueueCheck, targetImage)
    } catch (err) {
      // 容器已重建失败：状态保持 stopped（与"容器已删除"一致），并回报备份路径
      console.error(`[apply] ${address} rebuild failed:`, err.message)
      const e = new Error(
        `容器已移除但重建失败：${err.message}` +
          (backupPath ? `（数据卷备份在 ${backupPath}）` : ''),
      )
      e.backupPath = backupPath
      throw e
    }

    // ⑥ 记录版本变更（用于管理端"当前版本 / 上一次版本"与回退依据）
    const rec = this.state.swtcUsers[address] ?? {}
    this.state.swtcUsers[address] = {
      ...rec,
      baseImageVersion: targetVersion ?? rec.baseImageVersion ?? null,
      imageId,
      // 记住"钉到哪个镜像"：下次重建/恢复都按它走，而不是悄悄回到 latest。
      // null = 不钉，跟随平台默认（这样默认行为与改动前一致）
      pinnedImage: targetImage,
      versionChangedAt: Date.now(),
    }
    await this._saveState()
    // ops 留痕：钉版并实际重建完成——旧→新版本进审计（rec 是赋值前快照，
    // from 取旧值安全；尽力轨写失败内部记日志，不影响已完成的升级）
    dataService.logOperation('dsh_version_pin', {
      address,
      from: rec.baseImageVersion ?? null,
      to: targetVersion ?? null,
      image: targetImage,
      port: newPort,
    })

    console.log(
      `[apply] ${address} rebuilt on image ${imageId} (dsh ${targetVersion ?? 'unknown'}), port ${newPort}`,
    )
    return {
      applied: true,
      address,
      port: newPort,
      imageId,
      dshVersion: targetVersion,
      previousVersion: this.state.swtcUsers[address].lastDshVersion ?? null,
      backupPath,
    }
  }

  /**
   * 升级用户配额
   */
  async upgradeContainer(address, tier) {
    const limits = getTierLimits(tier)
    if (!limits) throw new BadRequestError(`Invalid tier: ${tier}`)

    const name = swtcContainerName(address)
    const info = await dockerService.containerInfo(name)
    if (!info.exists) {
      // 漂移：没有容器可"重启升级"。但 tier 是租户记录上的字段，
      // 新限额在下次创建时生效（limits 在 createContainer 读取），
      // 所以这里落配额、不动容器 —— 绝不 404（资源监控循环里会炸日志）。
      if (!this.state.swtcUsers) this.state.swtcUsers = {}
      this.state.swtcUsers[address] = {
        ...(this.state.swtcUsers[address] ?? {}),
        tier,
        lastUpgradeAt: Date.now(),
      }
      await this._saveState()
      console.log(
        `[upgrade] ${address} container absent: tier ${tier} (${limits.label}) 已记录，下次创建生效`,
      )
      return { tier, limits, deferredToNextCreate: true }
    }

    // 2026-10 审计：停成功再结算——stop 抛错则整体失败、表针保留（容器还在跑，
    // 计费不断档）；update/start 阶段的中断不再制造"已清表针的免费运行段"
    if (info.status === 'running') {
      await dockerService.stopContainer(name)
      this.settleUsage(address)
    }

    // 更新容器配置 + 重启（2026-10 审计：此前任一步抛错就裸奔——容器已停、
    // 状态却仍标 running：网关继续把用户往死容器上转、管理面板假绿、额度
    // 表针也清着，要等下一轮 restore 对账才自愈。现先对齐 stopped 再上抛；
    // tier 不写（update 可能失败，写新值会与容器实况不符——下次升级重试）
    try {
      await dockerService.updateContainer(name, limits)
      await dockerService.startContainer(name, this.state.swtcUsers?.[address]?.port ?? null)
    } catch (err) {
      const u = this.state.swtcUsers?.[address]
      if (u && u.containerStatus !== 'destroyed') {
        u.containerStatus = 'stopped'
        u.stoppedAt = Date.now()
        await this._saveState()
      }
      throw err
    }

    // 更新状态
    if (!this.state.swtcUsers) this.state.swtcUsers = {}
    this.state.swtcUsers[address] = {
      ...(this.state.swtcUsers[address] ?? {}),
      tier,
      lastUpgradeAt: Date.now(),
      containerStatus: 'running',
      lastSeenAt: Date.now(),
      usageStartedAt: Date.now(), // 升级重启 = 新的运行段
    }
    await this._saveState()

    console.log(
      `[upgrade] ${address} upgraded to tier ${tier} (${limits.label}), container restarted`,
    )
    return { tier, limits }
  }

  /**
   * 停止并销毁容器（可选删除数据卷）
   * @param {boolean} removeRecord - 是否彻底删除用户记录并释放端口
   * @param {{keepVolume?: boolean}} options - removeRecord=true 时：keepVolume=true 保留数据卷
   *   （管理员主动留档/审计），默认删除（用户数据与平台记录一并清除，不产生孤儿卷）
   */
  async destroyContainer(address, removeRecord = false, options = {}) {
    const user = this.state.swtcUsers?.[address]
    if (!user) throw new NotFoundError('User not found')

    const name = swtcContainerName(address)
    // 2026-10 审计两处纠偏：
    // ① settle-after-stop 纪律（与 checkUsageLimit/stop/apply 同款）：旧代码先
    //    结算再 stop——stop/rm 全失败被吞时容器还活着但表针已清，记录又被删除，
    //    孤儿容器从此**免费运行**且没人认领。
    // ② rm 失败不再吞：容器删不掉而记录照删 = 孤儿。中止抛错、记录保留，
    //    管理员可重试（"容器已不在"则正常放行）。
    try {
      await dockerService.stopContainer(name)
    } catch (err) {
      // 停不下来继续尝试 rm（rm -f 语义由 removeContainer 的 force 承担）
      console.warn(
        `[destroy] ${address} stop 失败，继续 rm:`,
        String(err?.message || err).slice(0, 120),
      )
    }
    try {
      await dockerService.removeContainer(name)
    } catch (err) {
      const msg = String(err?.message || err)
      if (!/no such container|not found/i.test(msg)) {
        throw new Error(`销毁中止：无法移除容器（${msg.slice(0, 120)}），记录已保留，请稍后重试`)
      }
    }
    // 容器确认离场（删除成功/本就不在）才清表针：此刻运行段才真正终结
    this.settleUsage(address)

    if (removeRecord) {
      const keepVolume = Boolean(options?.keepVolume)
      // 彻底删除：关闭网关、移除记录，释放端口
      const port = user.port
      // 网关监听随容器一并关闭（重建时会重新 listen）
      if (port) tenantGateway.close(port)

      // 数据卷：默认一并删除，不留孤儿卷；管理员选择保留则留在磁盘（可后续手动清理）
      let volumeStatus = 'kept'
      if (!keepVolume) {
        try {
          await dockerService.removeVolume(swtcVolumeName(address))
          volumeStatus = 'deleted'
          console.log(`[destroy] volume ${swtcVolumeName(address)} deleted (${address})`)
        } catch (err) {
          const msg = String(err?.message || err)
          // 卷不存在合法；其它失败**可见化**（2026-10 审计：旧版全吞，管理员以为
          // 删净了，磁盘上留着含用户数据的孤儿卷）。记录清理仍继续——卷可事后
          // 用「孤儿扫描」补删，回滚整个销毁反而把已消失的租户卡死。
          volumeStatus = /not found|does not exist|no such volume/i.test(msg)
            ? 'absent'
            : `failed: ${msg.slice(0, 100)}`
          if (volumeStatus !== 'absent') {
            console.error(
              `[destroy] ${address} 数据卷删除失败（将进孤儿扫描补删）: ${msg.slice(0, 140)}`,
            )
          }
        }
      }

      delete this.state.swtcUsers[address]
      if (volumeStatus === 'deleted' || volumeStatus === 'absent') {
        // 卷没了（或被证实本来就没有）→ 账本跟葬；管理员选择留卷则账也留着
        await this._clearInstallsSafe(address, 'tenant_removed')
        // 快照槽同理（审查 F2）：户籍与卷都没了还留个人文件存档 = 磁盘泄漏+隐私面
        this._purgeWorkspaceSnapshots(address)
      }

      // 将端口回收到可用端口池
      if (!this.state.availablePorts) this.state.availablePorts = []
      if (!this.state.availablePorts.includes(port)) {
        this.state.availablePorts.push(port)
        this.state.availablePorts.sort((a, b) => a - b)
      }

      await this._saveState()
      console.log(
        `[destroy] ${address} completely removed, port ${port} recycled, volume ${volumeStatus}`,
      )
      return {
        ok: true,
        address,
        status: 'removed',
        portRecycled: port,
        volume: volumeStatus,
      }
    } else {
      // 仅销毁容器，保留记录
      // 容器没了 → 网关转发无上游：关闭网关监听，重建时重新开放
      if (user.port) tenantGateway.close(user.port)
      user.containerStatus = 'destroyed'
      delete user.internalPort // 重建时会分配新的内部端口
      await this._saveState()
      return { ok: true, address, status: 'destroyed', volume: swtcVolumeName(address) }
    }
  }

  /**
   * 租户的"对外 authority"：用户浏览器经网关访问时的 Host 头。
   * 网关透传不改 Host，所以这就是 DSH 看到的 authority，也是 dsh-auth cookie
   * 必须绑定的那个值（本机访问时返回 null = 不显式列入 trustedHosts）。
   * @returns {string|null}
   */
  /**
   * 发布时冒烟·租户围栏自检（12-10 刀，league 403 断层的事后防线）：
   * 从网关视角用**真实对外 authority** 打一发 /api 探针——403+`forbidden`
   * =容器 Host 围栏在拒外部域名。该断层（镜像把 trustedHosts 注入源从
   * webRuntime 挪到 webStartup）曾让用户连踩一天而平台日志全绿；本探针把
   * 同型故障从"用户踩到"提前到"发布/重启当场可见"。
   * 纪律：
   *  - 用 http.request 而非 fetch——Node fetch 会吞自定义 Host 头
   *    （check-rpc.mjs 三坑判例之二，Host 一变围栏就白测）。
   *  - 401/404/303/200 全算过（围栏在路由认证之前，拒状只有 403 forbidden；
   *    打到不存在的 /api/__fence_probe__ 也恰说明 Host 关已经放行）。
   *  - 纯环回入口（无模板无 publicHost）没有此病形态，跳过防噪音。
   *  - 只**可见化**不阻断（宁可漏报不误杀健康租户）：warn + 录像 + 台账
   *    fenceDeniedAt/fenceDeniedHost；探针恢复通过时自动销账。
   */
  async _verifyTenantFence(address, internalPort) {
    try {
      const user = this.state.swtcUsers?.[address]
      const port = user?.port
      if (!port || !internalPort) return 'skip'
      const authority = tenantAuthority(port) || this.externalAuthority(port)
      if (!authority || /^127\.|^localhost|^::1/i.test(authority)) return 'skip'
      const probe = await new Promise((resolveProbe) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: internalPort,
            path: '/api/__fence_probe__',
            method: 'POST',
            headers: { Host: authority, 'content-type': 'application/json' },
            timeout: 5000,
          },
          (res) => {
            let body = ''
            res.on('data', (c) => {
              if (body.length < 128) body += c
            })
            res.on('end', () => resolveProbe({ status: res.statusCode, body }))
          },
        )
        req.on('error', () => resolveProbe(null))
        req.on('timeout', () => {
          req.destroy()
          resolveProbe(null)
        })
        req.end('{}')
      })
      if (!probe) return 'unknown'
      const denied = probe.status === 403 && /forbidden/i.test(probe.body)
      if (denied) {
        console.warn(
          `[fence] ${address.slice(0, 12)}… 对外 Host "${authority}" 被容器围栏拒（403 forbidden）——` +
            'trustedHosts 注入又断了？核对 patch 的 web-runtime/connection 双节与镜像代际，该租户用户进容器将撞 forbidden',
        )
        user.fenceDeniedAt = Date.now()
        user.fenceDeniedHost = authority
        await this._saveState()
        dataService.logOperation('tenant_fence_denied', {
          address,
          operator: 'system',
          authority,
          status: probe.status,
        })
        return 'denied'
      }
      if (user.fenceDeniedAt) {
        delete user.fenceDeniedAt
        delete user.fenceDeniedHost
        await this._saveState()
        console.log(`[fence] ${address.slice(0, 12)}… 围栏探针恢复通过，销账`)
      }
      return 'ok'
    } catch (err) {
      console.warn(`[fence] ${address.slice(0, 12)}… 探针自身异常（忽略）：`, err.message)
      return 'error'
    }
  }

  externalAuthority(port) {
    const PUBLIC_HOST = process.env.PUBLIC_HOST || CONFIG.server.publicHost
    if (!PUBLIC_HOST || ['127.0.0.1', 'localhost'].includes(PUBLIC_HOST.toLowerCase())) {
      return null
    }
    return `${PUBLIC_HOST}:${port}`
  }

  /**
   * 为容器内 RPC 调用（check-rpc.mjs）准备认证信息。
   *
   * 只有"需要 token 认证"的 DSH 版本才需要 cookie；老版本返回空即可
   * （脚本不带认证照样通）。
   *
   * authority 的选择必须与网关代激活时用的一致，否则签名校验不过：
   * 优先用对外 authority（用户浏览器实际用的 Host，也已列入 trustedHosts），
   * 其次退回回环 authority。
   *
   * @returns {Promise<{authority: string|null, cookie: string|null}>} 永不抛
   */
  async rpcAuthFor(address) {
    try {
      const user = this.state.swtcUsers?.[address]
      if (!user?.port || !user?.internalPort) return { authority: null, cookie: null }

      // 用 state 里记录的能力，**不在这里探测镜像**：
      // cleanup 每分钟跑一轮，探测会引入不必要的 docker 调用（实测会让
      // 空闲检测明显变慢甚至超时）。记录缺失时按"老版本"处理——真的需要
      // 认证的话脚本会回 authRequired:true，上游有保守分支兜底。
      if (user.requiresToken !== true) {
        return { authority: null, cookie: null }
      }

      const authority = this.externalAuthority(user.port) || `127.0.0.1:${user.internalPort}`
      // 优先用网关已经激活好的 cookie（命中零开销）；没有才现场激活一次。
      // 必须按 authority 取：cookie 绑定 authority，用别个 authority 的会 401。
      let cookie = authCookieCache.peek(user.port, authority)
      if (!cookie) {
        cookie = await authCookieCache.get(user.port, {
          internalPort: user.internalPort,
          host: authority,
          containerName: swtcContainerName(address),
        })
      }
      return { authority, cookie }
    } catch (err) {
      console.error(`[cleanup] ${address} 准备 RPC 认证失败:`, err.message)
      return { authority: null, cookie: null }
    }
  }

  /**
   * 生成租户 cordis patch 内容
   */
  /**
   * 租户 patch（webserver 绑定 + trustedHosts）——**当前配置的纯函数**。
   * hostIp（B 案，2026-11-27）：新版容器内 DSH 拒绑 0.0.0.0（wildcard 安全护栏），
   * 由 dockerService.tenantStaticIp(port) 与 createContainer --ip 同源派生；
   * null=受管网不可得（建网降级/老环境），落回旧形并告警——新版镜像届时起不来
   * 属显式已知态，比静默错烘好。
   */
  tenantPatch(port, hostIp = null) {
    const PUBLIC_TRUST = (process.env.PUBLIC_TRUST || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    // 对外 authority：用户浏览器经网关访问时的 Host 头（网关透传不改 Host），
    // 显式列入 trustedHosts，保证将来关闭"局域网自动信任"后也能过 DSH 的 fence。
    const externalAuthority = this.externalAuthority(port)
    // 子域模板形态（泛域名反代部署，2026-11-26）：patch 烘死时不分辨入口，
    // 传统 authority 与子域 authority 并列入 trustedHosts（去重）——同一容器
    // 局域网 IP 直连与公网子域进都合法。模板改了 patch 必重建=本函数所在的
    // 每次重启重建链（见上方漂移注释块），无第二本账。
    const tplAuthority = tenantAuthority(port)
    const trusted = [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      ...(externalAuthority ? [externalAuthority] : []),
      ...(tplAuthority && tplAuthority !== externalAuthority ? [tplAuthority] : []),
      ...PUBLIC_TRUST,
    ]
    return (
      `# Generated by dsh-multitenant entry server for tenant ${port}.\n` +
      `- id: webserver\n` +
      `  config:\n` +
      `    host: '${hostIp || '0.0.0.0'}'\n` +
      `    port: 3080\n` +
      `- id: web-runtime\n` +
      `  config:\n` +
      `    printUrl: true\n` +
      `    surfaceContext: true\n` +
      `    trustedHosts: [${trusted.map((t) => JSON.stringify(t)).join(', ')}]\n` +
      // 注入断层修复（2026-12-04，league "0.2.2+ 进容器 403 forbidden" 根因）：
      // 0.2.2-rc.x 起镜像 bundle 把 connection.trustedHosts 的来源从
      // ctx.webRuntime.trustedHosts（正吃上面这节）改成 ctx.webStartup.trustedHosts
      // （= CLI --trusted-host，entrypoint 从不传）——新代镜像里上面那节沦为装饰，
      // /api 围栏收空表，子域/公网 Host 只剩环回/绑定地址两条出路，一律 403。
      // connection 节两代 bundle 同 id，patch 的整行 config 覆盖语义直接喂中；
      // 静态数组不依赖 !!js 上下文（旧代上覆盖 webStartup 源无损——本平台从不
      // 用 --trusted-host），0.1.x 无此 id 时未知节被容忍。
      `- id: connection\n` +
      `  config:\n` +
      // 注意用**静态数组**：overlay patch 的 YAML 解析器吃不进 !!js 里 `?? []`
      // 的嵌套方括号（真容器实测 fatal YAMLParseError）；覆盖 bundle 的
      // webStartup 注入行无损——平台 entrypoint 从不传 --trusted-host。
      `    trustedHosts: [${trusted.map((t) => JSON.stringify(t)).join(', ')}]\n`
    )
  }

  /**
   * 网关路由自愈：给"已运行但平台侧没有路由"的租户补上监听。
   *
   * 为什么需要：`restoreFromDocker()` 只在**平台启动那一刻**检查容器状态。
   * 但容器可以在平台运行期间被重建（清理机制先销毁 → 用户再连接时新建），
   * 于是出现"容器 running、state.port 有值、平台却没有该端口的路由"的状态。
   * 用户此时访问容器 URL 会拿到网关的
   *   `该租户容器需要登录会话才能访问，请回到平台重新连接`（403），
   * 而容器本身其实是好的 —— 实测踩过（平台重启才恢复）。
   *
   * 幂等且只补不拆：已有正确路由就跳过；端口被无关进程占用只记日志，不影响
   * 其它租户。定时器周期调用，可自愈"路由在运行期丢失"。
   *
   * @returns {Promise<{checked:number, restored:number, failed:number}>}
   */
  async ensureGatewayRoutes() {
    let checked = 0
    let restored = 0
    let failed = 0

    for (const [address, user] of Object.entries(this.state.swtcUsers || {})) {
      if (user.containerStatus !== 'running') continue
      if (!user.port) continue
      checked++

      if (tenantGateway.hasRoute(user.port, address)) continue

      const internalPort = await dockerService.publishedPort(swtcContainerName(address))
      if (internalPort === null) {
        failed++
        console.error(`[gateway-heal] ${address.slice(0, 10)}... 容器运行中但读不到映射端口`)
        continue
      }

      try {
        await tenantGateway.listen(
          user.port,
          internalPort,
          address,
          await this.resolveTenantCapability(address),
          this.state.swtcUsers?.[address]?.rebuildEpoch ?? null,
        )
        restored++
        console.log(
          `[gateway-heal] 补回路由 :${user.port} -> 127.0.0.1:${internalPort} (${address.slice(0, 10)}...)`,
        )
      } catch (err) {
        failed++
        // 绑定失败=这号对本租户已不可用（外部程序占用/他租户在册）。保号则
        // 每 60s 撞一次刷日志、永不自愈；弃号后下次"连接"走 ensureContainer
        // exists 分支的探号领号路径重建映射（卷数据不动）。
        const lostPort = user.port
        user.port = null
        await this._saveState() // 弃号落盘：否则进程重启后账又带上老号，每轮 heal 白撞一次
        console.error(
          `[gateway-heal] ${address.slice(0, 10)}... 端口 ${lostPort} 绑定失败，已弃号（重连自动换号）：${err.message}`,
        )
      }
    }

    return { checked, restored, failed }
  }

  /**
   * 从 Docker 恢复状态
   */
  async restoreFromDocker() {
    const names = await dockerService.listSwtcContainers()
    const running = new Set(names)
    for (const name of names) {
      const address = name.replace(/^dsh-swtc-/, '').toLowerCase()
      const saved = this.state.swtcUsers?.[address]

      // 只恢复"运行中"的容器：Exited/暂停一律结算残留运行段并标记 stopped
      // （docker ps -a 会列出已停止容器；之前无条件标 running 且恢复网关监听，
      //   导致 state 与 docker 长期不一致、已停止容器的端口仍被网关占用）
      const info = await dockerService.inspectContainer(name)
      if (info?.State?.Status !== 'running') {
        this.settleUsage(address)
        this.state.swtcUsers[address] = {
          ...(saved ?? {}),
          containerStatus: 'stopped',
          stoppedAt: saved?.stoppedAt ?? Date.now(),
        }
        console.log(
          `[restore] ${address.slice(0, 10)}... 容器不在运行（${info?.State?.Status ?? 'inspect 失败'}）→ stopped，不恢复网关`,
        )
        continue
      }

      // 宿主实际映射端口 = 内部回环端口；对外端口从 state 保留（缺省退化为同端口）
      const internalPort = await dockerService.publishedPort(name)
      if (internalPort === null) continue
      const port = saved?.port ?? internalPort

      // 从 Docker 容器检查实际配额（info 已在上面成功获取）
      let actualTier = 1
      try {
        if (info) {
          const memory = info.HostConfig?.Memory || 0
          const nanoCPUs = info.HostConfig?.NanoCPUs || 0
          if (memory >= 2147483648 || nanoCPUs >= 4000000000) {
            actualTier = 3
          } else if (memory >= 1073741824 || nanoCPUs >= 2000000000) {
            actualTier = 2
          } else {
            actualTier = 1
          }
        }
      } catch (err) {
        console.warn(`[restore] failed to inspect ${name}:`, err.message)
      }

      if (!this.state.swtcUsers) this.state.swtcUsers = {}
      const savedTier = this.state.swtcUsers[address]?.tier
      const targetTier = savedTier ?? actualTier

      this.state.swtcUsers[address] = {
        ...(saved ?? {}),
        port,
        internalPort,
        tier: targetTier,
        createdAt: saved?.createdAt ?? Date.now(),
        lastSeenAt: saved?.lastSeenAt ?? Date.now(),
        containerStatus: 'running',
        // 恢复运行中的容器：保留原运行段起点；缺失（新记录）则从恢复时刻开始计时
        usageStartedAt: saved?.usageStartedAt ?? Date.now(),
      }

      // 如果 tier 不匹配，更新 Docker 容器
      if (savedTier && savedTier !== actualTier) {
        console.log(
          `[restore] ${address} tier mismatch: state=${savedTier}, docker=${actualTier}, updating to ${targetTier}`,
        )
        try {
          const limits = getTierLimits(targetTier)
          await dockerService.updateContainer(name, limits)
        } catch (err) {
          console.error(`[restore] failed to update ${name}:`, err.message)
        }
      }

      // 对外端口回收基线只沿用"有对外端口记录"的容器（新恢复的 40000+ 内部端口不推高 nextPort）
      if (saved?.port) {
        this.state.nextPort = Math.max(
          this.state.nextPort ?? this.tenantPortRanges().pub.base,
          port + 1,
        )
      }

      // 重新开放网关监听（进程重启后外部端口需要接管）
      // 单个租户 bind 失败不应中断整轮恢复：记日志、标记该租户异常，继续处理其余
      try {
        await tenantGateway.listen(
          port,
          internalPort,
          address,
          await this.resolveTenantCapability(address),
          this.state.swtcUsers?.[address]?.rebuildEpoch ?? null,
        )
      } catch (err) {
        console.error(`[restore] gateway bind failed for ${address} :${port}:`, err.message)
        this.state.swtcUsers[address] = {
          ...(this.state.swtcUsers[address] ?? {}),
          containerStatus: 'stopped',
          stoppedAt: Date.now(),
        }
      }
    }

    // 对齐每日时长：Docker 中已不在运行的记录，结算残留运行段并校正状态
    // （进程重启前崩溃 / 容器被外部停止时，usageStartedAt 可能残留）
    for (const [address, user] of Object.entries(this.state.swtcUsers || {})) {
      if (running.has(swtcContainerName(address))) continue
      this.settleUsage(address)
      if (user.containerStatus === 'running') {
        user.containerStatus = 'stopped'
        user.stoppedAt = user.stoppedAt ?? Date.now()
      }
    }
    await this._saveState()
  }

  /**
   * 判断租户容器是否真的在活动（三层检测，全部从宿主侧完成）：
   *   1) DSH 内部活动：卷内 sessions/ 会话文件最近有写入
   *      （对话流/工具调用/agent 任务都会 append 事件，文件在动 = 在干活）
   *   2) 外部程序：docker top 进程数超过基线
   *      （shell 命令、代码执行等 fork 出的额外进程）
   *   3) 活跃连接：容器内非回环 ESTABLISHED 连接 > 0
   *      （浏览器开着 DSH 页面 = WebSocket 长连；LLM 出站请求）
   * 全部安静才算空闲。
   * @param {string} address SWTC 地址
   * @param {string} name 容器名
   */
  async isContainerActive(address, name) {
    const policy = this.state.cleanupPolicy || {}
    const windowMs = policy.activityWindowMs ?? CONFIG.cleanup.activityWindowMs ?? 180000
    const baseline = policy.processBaseline ?? CONFIG.cleanup.processBaseline ?? 2
    const diag = {}

    // 1) 会话文件活动
    try {
      const out = await dockerService.runVolumeScript(
        swtcVolumeName(address),
        join(SCRIPTS_DIR, 'check-activity.mjs'),
        'check-activity.mjs',
        ['/dsh-home/sessions'],
      )
      const parsed = JSON.parse(out)
      const ageMs = parsed?.latestSessionMtime ? Date.now() - parsed.latestSessionMtime : null
      diag.session = {
        mtime: parsed?.latestSessionMtime ?? 0,
        ageMs,
        windowMs,
        active: ageMs !== null && ageMs < windowMs,
      }
      if (diag.session.active) return true
    } catch (err) {
      diag.session = { error: err.message }
    }

    // 2) 外部进程
    try {
      const count = await dockerService.topProcessCount(name)
      diag.process = { count, baseline, active: count > baseline }
      if (diag.process.active) return true
    } catch (err) {
      diag.process = { error: err.message }
    }

    // 3) 活跃连接（共享租户容器网络命名空间看连接表）
    try {
      const out = await dockerService.runVolumeScript(
        swtcVolumeName(address),
        join(SCRIPTS_DIR, 'check-connections.mjs'),
        'check-connections.mjs',
        [],
        { networkContainer: name },
      )
      const parsed = JSON.parse(out)
      diag.connection = {
        established: parsed?.established ?? 0,
        active: (parsed?.established ?? 0) > 0,
      }
      if (diag.connection.active) return true
    } catch (err) {
      diag.connection = { error: err.message }
    }

    // 4) DSH 任务状态：session.list 存在 running 会话
    try {
      // 新版 DSH（≥0.1.2-alpha.2）给 /api 也加了浏览器认证：不带 cookie 会 401，
      // 于是"正在跑任务的会话"被误判为空闲并停掉。这里把代激活得到的
      // authority + cookie 传进脚本，让空闲检测在新版本上依然准确。
      const rpcAuth = await this.rpcAuthFor(address)
      const out = await dockerService.runVolumeScript(
        swtcVolumeName(address),
        join(SCRIPTS_DIR, 'check-rpc.mjs'),
        'check-rpc.mjs',
        [
          ...(rpcAuth.authority ? [`--authority=${rpcAuth.authority}`] : []),
          ...(rpcAuth.cookie ? [`--cookie=${rpcAuth.cookie}`] : []),
        ],
        { networkContainer: name },
      )
      const parsed = JSON.parse(out)
      const sessions = parsed?.runningSessions
      diag.rpc = {
        ok: parsed?.ok === true,
        runningSessions: typeof sessions === 'number' ? sessions : null,
        active: parsed?.ok === true && typeof sessions === 'number' && sessions > 0,
        // 401 = 认证没带上/失效。**绝不能因此判空闲**：那会停掉正在跑任务的容器。
        // 认证问题应当"保守地认为可能活跃"，让上游走别的判据。
        authRequired: parsed?.authRequired === true,
      }
      if (diag.rpc.active) return true
      // 2026-10 审计·形状漂移三态：RPC 应答成功（ok:true）却拿不到数值化的
      // runningSessions（字段被镜像升级改掉/丢失）——"读不到"不等于"没有"。
      // 此前 `?? 0` 把未知折叠成空闲，会误停正在跑任务的容器。保守判活跃。
      if (parsed?.ok === true && typeof sessions !== 'number') {
        console.warn(
          `[cleanup] ${address} check-rpc 应答缺少 runningSessions 数值（脚本/镜像形状漂移）：无法确认无任务，保守判活跃`,
        )
        return true
      }
      if (diag.rpc.authRequired) {
        console.warn(
          `[cleanup] ${address} check-rpc 认证失败（HTTP 401）：已保守跳过 RPC 判据，避免误停正在跑任务的容器`,
        )
        return true // 保守：认证类失败不判空闲
      }
    } catch (err) {
      diag.rpc = { error: err.message }
      // 2026-10 审计·探测失败铁律：超时/exec 失败/输出非 JSON = **未知**，
      // 不是"没有任务"——DSH 忙到没回包恰恰是最不该停的时刻。容器确在运行
      // 时保守判活跃；容器其实已不在（状态漂移的僵尸）才放行下游判据，
      // 以免僵尸容器因"永远保守"而清不掉、白占端口。
      const info = await dockerService.containerInfo(name)
      if (info?.exists && info.status === 'running') {
        console.warn(
          `[cleanup] ${address} check-rpc 探测失败（${err.message}）：容器在运行，无法确认无任务，保守判活跃`,
        )
        return true
      }
    }

    // 全部安静：记录诊断，便于排查"为何判空闲"
    console.log(`[cleanup] ${address} judged idle: ${JSON.stringify(diag)}`)
    return false
  }

  /**
   * 清理空闲容器
   * 运行中的容器空闲超时 → 先做活动检测（会话文件 + 进程数），
   * 确认空闲才优雅停止（SIGTERM 宽限）；停止超时 → 销毁（数据卷保留）。
   * 防重入：docker stop -t 的宽限等待可能超过检查间隔，重复触发会对同一
   * 容器并发 stop，因此正在执行的本轮直接跳过（不做任何事）。
   */
  async cleanupIdleContainers() {
    if (this._cleanupRunning) return
    this._cleanupRunning = true
    try {
      await this._cleanupIdleContainersInner()
    } finally {
      this._cleanupRunning = false
    }
  }

  async _cleanupIdleContainersInner() {
    const now = Date.now()
    let changed = false

    for (const [address, user] of Object.entries(this.state.swtcUsers || {})) {
      const idle = now - user.lastSeenAt
      const name = swtcContainerName(address)
      const status = user.containerStatus ?? 'running'

      // 永久挂起（方案 C）：跳过停止与销毁两阶段。running 时滚动 lastSeenAt，
      // 使"解除挂起"成为空闲窗口的唯一起点——挂起期间不积攒停账，解除后
      // 按完整窗口重新计时（用户说停就停的前提是"真的闲满了"）。
      if (user.keepAlive) {
        if (status === 'running' && idle > this.state.cleanupPolicy.stopTimeoutMs) {
          user.lastSeenAt = now
          changed = true
        }
        continue
      }

      // 阶段 1：运行中的容器空闲超过阈值 → 先检测真实活动，确认空闲再停止
      if (status === 'running' && idle > this.state.cleanupPolicy.stopTimeoutMs) {
        // 容器内还有真实活动（会话在写 / 有额外进程）→ 刷新 lastSeenAt，跳过本次清理
        let active = false
        try {
          active = await this.isContainerActive(address, name)
        } catch (err) {
          console.error(`[cleanup] activity check failed for ${address}:`, err.message)
        }
        if (active) {
          user.lastSeenAt = now
          changed = true
          console.log(
            `[cleanup] ${address} is still active, skipping (idle ${(idle / 60000).toFixed(0)}min)`,
          )
          continue
        }
        try {
          const grace =
            this.state.cleanupPolicy.stopGraceSeconds ?? CONFIG.cleanup.stopGraceSeconds ?? 60
          // 2026-10 审计：停成功才结算（与限时/用户停止路径同一顺序纪律；
          // 原"先结后停"在 stop 抛错时留下"在跑却无表针"的免计费窗口）
          await dockerService.stopContainer(name, grace)
          this.settleUsage(address) // 结算本次运行段（空闲停止同样累计当日时长）
          user.containerStatus = 'stopped'
          user.stoppedAt = now
          // 清理不相关字段
          delete user.lastUpgradeAt
          const idleMin = (idle / 60000).toFixed(0)
          console.log(
            `[cleanup] stopped idle container: ${address} (idle ${idleMin}min, grace ${grace}s)`,
          )
          // 系统动作也进录像：机器改变世界同样要可追溯（actor 拉平成 system）
          dataService.logOperation('system_idle_stop', {
            address,
            operator: 'system',
            idleMinutes: Number(idleMin),
          })
          changed = true
        } catch (err) {
          if (String(err.stderr).includes('No such container')) {
            user.containerStatus = 'destroyed'
            delete user.stoppedAt
            delete user.lastUpgradeAt
            if (user.port) tenantGateway.close(user.port)
            changed = true
          } else {
            console.error(`[cleanup] failed to stop ${address}:`, err.message)
          }
        }
      }
      // 阶段 2：停止的容器超过阈值 → 销毁
      else if (status === 'stopped') {
        const stoppedDuration = now - (user.stoppedAt || user.lastSeenAt)
        if (stoppedDuration > this.state.cleanupPolicy.destroyTimeoutMs) {
          try {
            // 闲置销毁也要先存工作目录——否则"销毁保卷"名不副实（卷里没有 workspace）
            await this._snapshotWorkspace(address, name)
            await dockerService.removeContainer(name)
            user.containerStatus = 'destroyed'
            // 清理不相关字段
            delete user.stoppedAt
            delete user.lastUpgradeAt
            // 关闭网关监听：容器已销毁，端口闲置但保留在记录中供重建复用；
            // 不关的话僵尸监听会占用端口并持续转发失败（EADDRINUSE/502）
            if (user.port) tenantGateway.close(user.port)
            const stoppedMin = (stoppedDuration / 60000).toFixed(0)
            console.log(
              `[cleanup] destroyed stopped container: ${address} (stopped ${stoppedMin}min, data preserved)`,
            )
            dataService.logOperation('system_idle_destroy', {
              address,
              operator: 'system',
              stoppedMinutes: Number(stoppedMin),
              note: '容器已销毁，数据卷保留',
            })
            changed = true
          } catch (err) {
            if (String(err.stderr).includes('No such container')) {
              user.containerStatus = 'destroyed'
              delete user.stoppedAt
              delete user.lastUpgradeAt
              if (user.port) tenantGateway.close(user.port)
              changed = true
            } else {
              console.error(`[cleanup] failed to destroy ${address}:`, err.message)
            }
          }
        }
      }
      // 修复：running 状态不应有 stoppedAt
      else if (status === 'running' && user.stoppedAt) {
        delete user.stoppedAt
        changed = true
      }
    }

    if (changed) {
      await this._saveState()
    }
  }
}

// P2 域拆装配（refactor-giant-files §三）：域 mixin 逐字节搬运，this 语义不变——
// state 仍在实例上；跨域互借（如端口回收调 this._saveState）为 §3.2 过渡允许丑线。
// P2 审查整改：弃用 Object.assign——它把 mixin 方法以 **enumerable** 描述符写上
// prototype（Object.keys(UserService.prototype) 基线 0 → assign 后 29），与 class 体
// 方法的非枚举语义有偏差；改 defineProperty 循环，描述符与 class 方法完全一致
// （writable/configurable true、enumerable false）。结构闸见 test/p2-assembly.test.js。
for (const mixin of [portsMixin, usageMixin, queueMixin, resourcesMixin, queriesMixin]) {
  for (const [name, fn] of Object.entries(mixin)) {
    Object.defineProperty(UserService.prototype, name, {
      value: fn,
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
}

export const userService = new UserService()
