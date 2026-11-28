/**
 * B 案（2026-11-27）：租户静态 IP 派生与 patch 绑定注入。
 * 背景：新版容器内 DSH 的 webserver 护栏拒绑 0.0.0.0，patch 又必须启动前烘好
 * ——IP 只能由「受管网段 + 端口偏移」确定性派生，本测钉死派生数学与三链注入。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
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
    expect(tenantIpFromSubnet('172.30.77.0/24', 1)).toBeNull() // gateway 位以下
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
