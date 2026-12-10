<script setup>
/**
 * 管理台 · 永久挂起台账（方案 C，2026-12-09）
 *
 * 数据源 = /api/users 行（_computeAllUsers 已带 keepAlive 系四字段），
 * 本 tab 只筛 keepAlive 者：谁挂的机（keepAliveBy）、为什么挂（reason，
 * 必填项）、挂多久了（keepAliveAt）。撤销走管理员代操作签名纪律
 * （signAdminOperation('keep-alive') 三件套头，同 remove 先例——
 * 解除让容器重新暴露在闲置回收下，属打扰型代操作）。
 * 自管态组件（仿 AdminTabCred 零 prop），AdminPanel v-else-if 挂载。
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import axios from 'axios'
import { adminOpsApi } from '../../api/adminOps.js'
import { userSessionApi } from '../../api/userSession.js'
import { signAdminOperation } from '../../api/adminSign.js'
import { toast, askConfirm } from '../../composables/useDialog'
import { fmtTime, statusBadge } from './shared.js'
import { shortAddress } from '../../utils/format.js'

const { t } = useI18n()

const rows = ref([])
const loading = ref(false)
const busyAddr = ref('')

const keepAliveRows = computed(() => rows.value.filter((r) => r.keepAlive))

const load = async () => {
  loading.value = true
  try {
    const data = await adminOpsApi.users()
    rows.value = Array.isArray(data) ? data : data.users || []
  } catch (err) {
    toast(t('admin.kaLoadFail', { err: err?.response?.data?.error || err.message }))
  } finally {
    loading.value = false
  }
}

const revoke = (row) =>
  askConfirm({
    message: t('admin.kaConfirmRevoke', {
      addr: shortAddress(row.address),
      reason: row.keepAliveReason || '-',
    }),
    danger: true,
    confirmLabel: t('admin.kaRevoke'),
    run: async () => {
      busyAddr.value = row.address
      try {
        const headers = await signAdminOperation('keep-alive', { address: row.address })
        await userSessionApi.keepAliveClear(row.address, headers)
        toast(t('admin.kaRevoked'))
        await load()
      } catch (err) {
        toast(t('admin.kaRevokeFail', { err: err?.response?.data?.error || err.message }))
      } finally {
        busyAddr.value = ''
      }
    },
  })

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div>
    <div v-if="loading && !rows.length" class="ka-loading">{{ t('admin.kaLoading') }}</div>

    <div v-else-if="!keepAliveRows.length" class="ka-empty">
      {{ t('admin.kaEmpty') }}
      <button class="btn btn-small btn-secondary" @click="load">{{ t('common.refresh') }}</button>
    </div>

    <table v-else class="ka-table">
      <thead>
        <tr>
          <th>{{ t('admin.kaColUser') }}</th>
          <th>{{ t('admin.kaColReason') }}</th>
          <th>{{ t('admin.kaColSince') }}</th>
          <th>{{ t('admin.kaColBy') }}</th>
          <th>{{ t('admin.kaColStatus') }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in keepAliveRows" :key="row.address">
          <td class="mono">{{ shortAddress(row.address) }}</td>
          <td class="ka-reason">{{ row.keepAliveReason }}</td>
          <td>{{ fmtTime(row.keepAliveAt) }}</td>
          <td>{{ row.keepAliveBy === 'admin' ? t('admin.kaByAdmin') : t('admin.kaByUser') }}</td>
          <td>
            <span class="badge" :class="statusBadge(row.status)">{{ row.status }}</span>
          </td>
          <td>
            <button
              class="btn btn-small btn-danger"
              :disabled="busyAddr === row.address"
              @click="revoke(row)"
            >
              {{ busyAddr === row.address ? '…' : t('admin.kaRevoke') }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.ka-loading,
.ka-empty {
  padding: 1.5rem;
  opacity: 0.75;
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
.ka-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
}
.ka-table th,
.ka-table td {
  padding: 0.6rem 0.75rem;
  text-align: left;
  border-bottom: 1px solid rgba(107, 123, 219, 0.14);
  vertical-align: top;
}
.ka-reason {
  max-width: 420px;
  word-break: break-all;
}
</style>
