<script setup>
/**
 * 移动端 · 永久挂起台账（方案 C 2026-12-10）
 *
 * 桌面 AdminTabKeepAlive 的移动镜像：列 keepAlive 用户（地址/理由/发起人/
 * 状态），管理员撤销走签名三件套（signAdminOperation('keep-alive')）。
 * 数据源同 /api/users（_computeAllUsers 已带 keepAlive 系字段）。
 */
import { ref, onMounted } from 'vue'
import { adminOpsApi } from '../../api/adminOps.js'
import { userSessionApi } from '../../api/userSession.js'
import { signAdminOperation } from '../../api/adminSign.js'
import { toast, askConfirm } from '../../composables/useDialog'
import { shortAddress } from '../../utils/format.js'

const rows = ref([])
const loading = ref(false)
const busy = ref('')

async function load() {
  loading.value = true
  try {
    const data = await adminOpsApi.users(true)
    const list = Array.isArray(data) ? data : data.users || []
    rows.value = list.filter((r) => r.keepAlive)
  } catch (e) {
    toast('加载失败: ' + (e?.response?.data?.error || e.message))
  } finally {
    loading.value = false
  }
}

async function revoke(row) {
  const ok = await askConfirm({
    message: `撤销后 ${shortAddress(row.address)} 将重新参与闲置回收（空转满阈值会被停止/销毁，定时任务中断）。理由备查：${row.keepAliveReason || '-'}。确认撤销？`,
    danger: true,
    confirmLabel: '解除挂起',
  })
  if (!ok) return
  busy.value = row.address
  try {
    const headers = await signAdminOperation('keep-alive', { address: row.address })
    await userSessionApi.keepAliveClear(row.address, headers)
    toast('已撤销永久挂起')
    await load()
  } catch (e) {
    toast('撤销失败: ' + (e?.response?.data?.error || e.message))
  } finally {
    busy.value = ''
  }
}

onMounted(load)
</script>

<template>
  <div class="ka-page">
    <div class="ka-top">
      <h2 class="ka-h">🧘 永久挂起台账</h2>
      <button class="btn btn-g ka-refresh" :disabled="loading" @click="load">
        {{ loading ? '刷新中…' : '刷新' }}
      </button>
    </div>
    <div class="ka-sub">申请了"不被闲置回收"的租户。撤销后重新进入闲置回收节奏（需签名）。</div>

    <div v-if="loading && !rows.length" class="ka-empty">加载中…</div>
    <div v-else-if="!rows.length" class="ka-empty">当前没有永久挂起的容器</div>

    <div v-for="row in rows" :key="row.address" class="ka-row">
      <div class="ka-row-top">
        <span class="mono ka-addr">{{ shortAddress(row.address) }}</span>
        <span class="ka-status" :class="`s-${row.status}`">{{ row.status }}</span>
      </div>
      <div class="ka-reason">{{ row.keepAliveReason }}</div>
      <div class="ka-meta">
        {{ row.keepAliveBy === 'admin' ? '管理员代挂' : '本人申请' }} ·
        {{ row.keepAliveAt ? new Date(row.keepAliveAt).toLocaleString() : '' }}
      </div>
      <button class="btn btn-r ka-revoke" :disabled="busy === row.address" @click="revoke(row)">
        {{ busy === row.address ? '撤销中…' : '撤销挂起' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.ka-page {
  padding: 4px 0;
}
.ka-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ka-h {
  margin: 0;
  font-size: 18px;
}
.ka-refresh {
  flex: none;
}
.ka-sub {
  margin: 6px 0 12px;
  font-size: 12.5px;
  opacity: 0.7;
  line-height: 1.5;
}
.ka-empty {
  padding: 24px;
  text-align: center;
  opacity: 0.6;
}
.ka-row {
  background: var(--m-card, #fff);
  border: 1px solid rgba(16, 185, 129, 0.22);
  border-radius: 14px;
  padding: 12px 14px;
  margin-bottom: 10px;
}
.ka-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ka-addr {
  font-weight: 600;
}
.ka-status {
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #eee;
}
.ka-status.s-running {
  background: rgba(16, 185, 129, 0.16);
  color: #0d9668;
}
.ka-reason {
  margin-top: 8px;
  font-size: 13px;
  word-break: break-all;
}
.ka-meta {
  margin-top: 6px;
  font-size: 12px;
  opacity: 0.6;
}
.ka-revoke {
  margin-top: 10px;
  width: 100%;
}
</style>
