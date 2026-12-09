/**
 * 管理端破坏性操作的"每次操作重新签名"守卫（P0 加固）。
 *
 * ## 为什么要加这层
 *
 * 管理侧的登录会话（user_session，判例 2026-10-30 单源化前叫 admin_session）是 **12 小时有效的 bearer token**：
 * `requireAdmin` 只做 `sha256(token)` 查表 + 过期判断，不验签。而租户网关会把
 * 浏览器带来的 cookie 原样转发进租户容器（`path=/` 的 cookie 不按端口隔离，
 * `SameSite` 也不判端口），于是"管理员访问过的那个租户"能拿到这串 token ——
 * 拿到它的人就继承了管理员登录时那次签名的成果，自己不用签任何名，
 * 12 小时内可随意重放（实测：仅凭 cookie 可 promote/force-stop 成功）。
 *
 * 钱包侧（`tenant-config.configure` / skill 安装 / `/connect`）本来就有正确的
 * 样板：**每次数据操作当场签一个新的 nonce**，用完即毁、5 分钟过期，所以被
 * 拦截也没有价值。这里把那套样板搬到管理侧的破坏性操作上。
 *
 * 登录会话的设计（避免管理员每点一下都弹钱包）保持不变，只是给
 * **会改变平台状态**的操作再加一道当场签名。纯读取接口不要求，日常查看
 * 不会被弹窗打断。
 *
 * ## 签名内容由服务端推导，且真正参与签名
 *
 * 让前端传"我要签什么"是不可接受的（前端可被篡改）。这里的做法：
 *   ① 挑战接口收到 (operation, payload) → 服务端推导 `binding` → **签的就是
 *      `${nonce}|${binding}`**，并把这个串原样回给前端（钱包弹窗里能看到内容）
 *   ② 执行接口重新推导 binding，从自己的挑战记录里取回当时的 binding，
 *      断言两者一致后才验签
 *
 * 于是"签了 A 却执行 B"不可能成功：nonce 是为 binding A 专发的，执行 B 时
 * 推导出的 binding B ≠ A → 直接拒绝；而且 nonce 已被消费，没有第二次机会。
 */

import {
  tenantConfigService,
  SIGN_PURPOSE,
  buildSignedMessage,
} from '../services/tenant-config.service.js'

/** 允许签名的操作名（白名单；未知操作一律拒绝，不做兜底） */
export const ADMIN_SIGNED_OPERATIONS = Object.freeze([
  'promote',
  // v1.5：撤销管理员=没收凭证+重签降格（持久化权限动作，与 promote 对称必须当场签名）
  'demote',
  'force-stop',
  'remove',
  'delete-volume',
  'reset',
  'cleanup-orphan-volumes',
  'dsh/apply',
  'dsh/prune-images',
  'dsh/select',
  // v1.4 凭证体系：批准=签发 CWT 解除凭证（改变用户限制语义），签目标地址绑定
  'cwt/approve',
  'cwt/reject',
  // 2026-10 全面审计：补齐"代他人"的破坏性/打扰型操作。
  // 治理原则=对称性：remove/force-stop 要签名，而更重的 leave（销毁他人容器）、
  // 夺默认镜像的 dsh/image、停他人服务的 upgrade/downgrade/restart/stop 却免签——
  // 白名单覆盖不完整时，攻击面恰好挑走最重的那几个（同站 CSRF 场景浏览器可代发）。
  'leave',
  'restart',
  'stop',
  // 永久挂起（方案 C，2026-12-09）：代他人挂起=让平台为他的容器无限期占资源
  // （端口/内存不回收），代撤=替他恢复回收暴露面——与 restart 同打扰等级，入签。
  'keep-alive',
  'user-upgrade',
  'user-downgrade',
  'dsh/build-image',
  // ── 补齐（2026-11 P1 拆分现行发现）：以下 7 op buildBinding 早已生效、路由一直在签，
  // 但本数组漏登——数组此前无消费方所以未爆；P1 注册表把 signOp 校验指向本数组后，
  // 漏登=env 域注册即抛。真闸=buildBinding switch（未知 op 返 null 拒签），本数组=
  // 声明面；两面一致性由 test/binding-coverage.test.js 双向钉死（判例 58"三兄弟漏一个"现行案）。
  'env-commit',
  'env-publish',
  'env-revoke',
  'env-apply',
  'env-scan',
  'env-reject',
  'skill-hide',
])

/** 待执行的管理操作挑战（地址 → 记录）。与 tenantConfigService 的挑战池同样是一次性 */
const pending = new Map()
/** 与 tenantConfigService 的挑战 TTL 保持一致（5 分钟） */
const TTL_MS = 5 * 60 * 1000

function prunePending() {
  const now = Date.now()
  for (const [addr, rec] of pending) {
    if (rec.expiresAt < now) pending.delete(addr)
  }
}

/**
 * 从操作名与入参推导"这次操作到底改什么"的规范化描述。
 *
 * 必须覆盖所有会改变行为的入参，否则"签了 apply 却传入不同 address"这类偷换
 * 就会漏过去。未知操作/缺目标返回 null（调用方按拒绝处理）。
 *
 * @param {string} operation
 * @param {object} payload 请求体（URL 里的目标地址须由调用方并入 payload.address）
 * @returns {string|null}
 */
export function buildBinding(operation, payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const addr = typeof p.address === 'string' ? p.address.toLowerCase() : ''
  switch (operation) {
    case 'promote':
    case 'demote':
    case 'force-stop':
    case 'delete-volume':
    case 'reset':
      return addr ? `${operation}:address=${addr}` : null
    // 2026-10 审计补：代他人操作的容器控制（仅"管理员对他人"路径要求签名，
    // 本人对自己的操作在路由层直接放行，不到这里）
    case 'leave':
    case 'restart':
    case 'stop':
    case 'keep-alive':
      return addr ? `${operation}:address=${addr}` : null
    case 'user-upgrade':
    case 'user-downgrade': {
      // tier 决定"重启成什么配额"，不签进去就成了"签 1 档执行 3 档"的偷换面
      const tier =
        p.tier !== undefined && p.tier !== null && String(p.tier).trim()
          ? String(p.tier).trim()
          : ''
      return addr && tier ? `${operation}:address=${addr}:tier=${tier}` : null
    }
    case 'dsh/build-image': {
      // 构建产物直接夺平台默认镜像 tag（影响之后所有新租户）——version 必须签进去。
      // 与 dshVersionService.isInstallable 同口径：这里只做字符面收敛，语义校验在路由。
      const v = p.version ? String(p.version).trim() : ''
      return v && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) ? `dsh/build-image:version=${v}` : null
    }
    case 'remove':
      // keepVolume 会改变"数据卷是否保留"这一破坏性语义，必须签进去
      return addr ? `remove:address=${addr}:keepVolume=${p.keepVolume === true ? '1' : '0'}` : null
    // 环境模板（2026-10-27 PR1）：定格"谁的环境"、上下架"哪个模板"、
    // 分发"到哪个人"都是改变世界的动作——slug/id/address 全部进签名面，
    // 签 A 执行 B 直接拒（promote/remove 同款纪律）。
    case 'env-commit': {
      // 审查 H4（2026-11-06）：勾选集合是"包里装什么"的正身——skills/plugins/folders
      // 不签进去就是"签空勾选、执行全随行"的偷换面（folders 还直接决定 scrubKeep）；
      // wsExcludes 是摘除清单，同进。两侧（挑战领取/执行校验）都吃客户端原样 payload，
      // 各自不改动地规范化：逐项串化+排序，与顺序无关；缺位/坏形记空。
      const inc = p.include && typeof p.include === 'object' ? p.include : {}
      const canon = (v) => (Array.isArray(v) ? v.map(String).sort().join(',') : '')
      return addr && p.slug
        ? `env-commit:address=${addr}:slug=${String(p.slug)}:inc=${canon(inc.skills)}|${canon(inc.plugins)}|${canon(inc.folders)}|${canon(inc.wsExcludes)}`
        : null
    }
    // 审查 H3（2026-11-06）：管理员下架他人技能=移走作者正文，入双门禁白名单
    case 'skill-hide': {
      const n = typeof p.name === 'string' ? p.name.trim() : ''
      return n ? `skill-hide:name=${n}` : null
    }
    case 'env-publish':
    case 'env-revoke':
    case 'env-reject':
    case 'env-scan':
      return p.id ? `${operation}:id=${String(p.id)}` : null
    case 'env-apply':
      return addr && p.id ? `env-apply:id=${String(p.id)}:address=${addr}` : null
    case 'cleanup-orphan-volumes': {
      // 批量删卷：删哪几个必须签进去（同 prune-images 的规范化：去重+排序，
      // 稳定可比对）。与 prune 不同，**空列表一律拒**——"不签任何东西"不该
      // 演化成一次可被误放的批量删除入口。
      const names = Array.isArray(p.volumes) ? p.volumes : []
      const norm = [...new Set(names.map((s) => String(s).trim()).filter(Boolean))].sort()
      return norm.length ? `cleanup-orphan-volumes:names=${norm.join(',')}` : null
    }
    case 'dsh/apply': {
      // 必须把"钉到哪个镜像"也签进去：否则一个针对 latest 的签名可以被改成
      // 装任意本地镜像（越权通道）。image 为空 = 平台默认，binding 保持不变，
      // 这样现有调用方（不传 image）的签名内容完全不受影响。
      const img = p.image ? String(p.image).trim().toLowerCase() : ''
      const suffix = img ? `|image=${img}` : ''
      if (p.all === true) return `dsh/apply:all=1${suffix}`
      return addr ? `dsh/apply:address=${addr}${suffix}` : null
    }
    case 'dsh/prune-images': {
      // 必须把"删哪几个镜像"签进去：否则一个针对 A 的签名可以被改成删 B。
      // 规范化（短 ID + 去重 + 排序）保证同一组镜像的 binding 稳定可比对。
      // 注意空列表也是合法签名目标（即"不删任何东西"），不会退化成"删全部"。
      const ids = Array.isArray(p.ids) ? p.ids : []
      const norm = [
        ...new Set(
          ids
            .map((s) =>
              String(s)
                .replace(/^sha256:/, '')
                .slice(0, 12)
                .toLowerCase(),
            )
            .filter(Boolean),
        ),
      ].sort()
      return `dsh/prune-images:ids=${norm.join(',')}`
    }
    case 'dsh/select': {
      // 钦定平台默认镜像：必须把"哪一个镜像"签进去（签 A 指 B 是越权通道）。
      // docker 的 tag 区分大小写（仓库名段才强制小写），所以这里**不**做
      // lower-case 规范化——一规范化就会把合法的大小写差异误判成偷换。
      // 空 ref 与含非法字符的 ref 一律拒发挑战（路由层还会查存在性）。
      const ref = p.ref ? String(p.ref).trim() : ''
      return ref && /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(ref) ? `dsh/select:ref=${ref}` : null
    }
    case 'cwt/approve':
    case 'cwt/reject': {
      // 批准=给用户签发解除限制凭证。签"哪一张申请单 + 批准给谁"双绑定，
      // 防签 A 单批 B 单（路由层从库里取申请人地址并入 payload，前端伪造无效）。
      const id = p.id ? String(p.id).trim() : ''
      return id && addr ? `${operation}:id=${id}:address=${addr}` : null
    }
    default:
      return null
  }
}

/**
 * 钱包里实际签的字符串。
 *
 * 把**用途（admin-op）+ 操作语义（binding）**一起拼进被签内容，而不是只签
 * 一个与操作/用途无关的随机 nonce —— 这样：
 *   ① 为其它用途（login / connect / gateway-verify …）取得的签名在这里
 *      验签必然失败；
 *   ② 钱包弹窗展示的内容本身就能让管理员看出"正在授权什么"。
 *
 * 实现复用 `buildSignedMessage`：它会把规范化串 **hex 编码**（因为
 * @swtc/keypairs 内部按 hex 解码消息，直接喂 ASCII 会碰撞）。
 *
 * @param {string} address 管理员地址
 * @param {string} nonce 一次性挑战
 * @param {string} binding 服务端从 (operation, payload) 推导的操作绑定
 */
export function signedMessage(address, nonce, binding) {
  return buildSignedMessage(SIGN_PURPOSE.ADMIN_OP, address, nonce, binding)
}

/**
 * 为一次破坏性操作发放一次性挑战。
 *
 * 复用 `tenantConfigService.issueChallenge`（按 `admin-op` 用途**独立分池**——
 * 为登录/连容器/技能市场发放的 nonce 在这里取不到），因此天然一次性 + 5 分钟
 * 过期；这里额外记下"这次 nonce 绑定的是哪个操作"。
 *
 * @param {string} address 管理员地址（会话地址；挑战池也按它索引）
 * @param {string} operation
 * @param {object} payload
 * @returns {{nonce: string, binding: string, message: string}|null}
 */
export function issueAdminSignatureChallenge(address, operation, payload = {}) {
  const binding = buildBinding(operation, payload)
  if (!binding) return null
  // 挑战按 ADMIN_OP 用途分池：为登录/连容器/技能市场发的 nonce 在这里取不到
  const challenge = tenantConfigService.issueChallenge(address, SIGN_PURPOSE.ADMIN_OP)
  if (!challenge) return null // 挑战池满
  const message = signedMessage(address, challenge.nonce, binding)
  prunePending()
  pending.set(String(address).toLowerCase(), {
    nonce: challenge.nonce,
    binding,
    expiresAt: Date.now() + TTL_MS,
  })
  return { nonce: challenge.nonce, binding, message }
}

/**
 * 校验破坏性操作的当场签名。
 *
 * 顺序（每步失败都明确拒绝，且 ③ 早于 ④/⑤：nonce 一旦拿来用就作废，
 * 验签失败也不给第二次机会）：
 *   ① 有登录会话（user_session 单源）
 *   ② 该操作可签名（白名单 + 目标齐全）
 *   ③ 存在与之匹配的待执行挑战，且**这次请求推导出的 binding 与发放时一致**
 *   ④ nonce 未过期未使用 → 先消费
 *   ⑤ 签名有效，且公钥推导地址 === 会话地址
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} operation
 * @param {object} payload 必须已并入 URL 里的目标地址
 * @returns {boolean} true = 通过；false = 已写出 400/403，调用方直接 return
 */
export function requireAdminSignature(req, res, operation, payload = {}, sessionAddress = null) {
  const deny = (error, code, status = 403) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error, code }))
    return false
  }

  // ① 身份仍要有管理员会话（requireAdmin 已校验过地址在管理员列表里）
  if (!sessionAddress) return deny('需要管理员权限', 'FORBIDDEN')

  // ② 操作可签名
  const binding = buildBinding(operation, payload)
  if (!binding) {
    return deny(`不支持的签名操作或缺少目标：${operation}`, 'SIGNATURE_NOT_APPLICABLE', 400)
  }

  const sig = req.__adminSignature
  if (!sig || !sig.nonce || !sig.signature || !sig.publicKey) {
    // 拒因入日志（只记三个头名的在场性，不记任何值）：区分"前端没发"与
    // "发了被半路丢"（2026-11-02 降级案：插件回 undefined、axios 静默丢头）
    const h = req.headers || {}
    console.warn(
      `[sig-gate] SIGNATURE_REQUIRED ${req.method} ${req.url} · nonce:${h['x-admin-nonce'] ? '有' : '无'} signature:${h['x-admin-signature'] ? '有' : '无'} pubkey:${h['x-admin-pubkey'] ? '有' : '无'}`,
    )
    return deny('该操作需要钱包签名确认（请对本次操作签名后重试）', 'SIGNATURE_REQUIRED')
  }

  // ③ 挑战必须是为**同一个操作**发放的
  prunePending()
  const rec = pending.get(String(sessionAddress).toLowerCase())
  if (!rec || rec.nonce !== sig.nonce) {
    return deny('签名挑战无效或已过期，请重新签名', 'CHALLENGE_INVALID')
  }
  if (rec.binding !== binding) {
    // 签的是 A、执行的是 B —— 直接拒，且下面会把 nonce 一起作废
    pending.delete(String(sessionAddress).toLowerCase())
    return deny('签名内容与本次操作不一致，已拒绝执行', 'SIGNATURE_MISMATCH')
  }

  // ④ 一次性消费（先作废再验签）：必须是 ADMIN_OP 用途发放的挑战
  pending.delete(String(sessionAddress).toLowerCase())
  if (!tenantConfigService.consumeChallenge(sessionAddress, sig.nonce, SIGN_PURPOSE.ADMIN_OP)) {
    return deny('签名挑战无效或已过期，请重新签名', 'CHALLENGE_INVALID')
  }

  // ⑤ 验签 + 地址归属：验的是**用途 + 操作绑定**后的消息
  const message = signedMessage(sessionAddress, sig.nonce, binding)
  if (!tenantConfigService.verifySignature(sessionAddress, message, sig.signature, sig.publicKey)) {
    return deny('签名验证失败：无法确认该操作由您本人授权', 'SIGNATURE_INVALID')
  }

  return true
}

/**
 * 从请求头取出签名材料，挂到 `req.__adminSignature`。
 *
 * 为什么走请求头而不是请求体：破坏性端点里有的（force-stop / remove）**根本不读
 * body**，用请求体就得为验签额外消费一次 request stream，容易和业务解析互相
 * 干扰。请求头无副作用，且与"这是对本次请求的授权"语义一致。
 *
 * 缺任何一个都只是"没带签名"，由 `requireAdminSignature` 统一报 SIGNATURE_REQUIRED。
 *
 * @param {import('node:http').IncomingMessage} req
 */
export function attachAdminSignature(req) {
  const h = req.headers || {}
  const nonce = h['x-admin-nonce']
  const signature = h['x-admin-signature']
  const publicKey = h['x-admin-pubkey']
  if (typeof nonce === 'string' && typeof signature === 'string' && typeof publicKey === 'string') {
    req.__adminSignature = { nonce, signature, publicKey }
  }
}

/** @internal 仅供测试：清空待执行挑战 */
export function _clearPendingForTest() {
  pending.clear()
}
