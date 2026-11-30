// 弹窗谎报契约（2026-11-28 用户报修：租户镜像"更新"弹窗确认按钮写着"删除"）。
// 病根：GlobalDialog 对 danger:true 的默认按钮文案是 confirmDelete——凡靠默认
// 说话的危险弹窗，动作若不是删除就在说谎。本轮 9 处已逐一补 confirmLabel，
// 本测试把纪律钉成闸：**每个 danger 弹窗必须自declare动词**，新增违规必红。
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'

const SRC = join(__dirname, '../frontend/src')
const DOC_ONLY = ['useDialog.js'] // 该文件只有用法注释，非调用点

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.(vue|js)$/.test(name)) out.push(p)
  }
  return out
}

describe('danger 确认弹窗必须显式 confirmLabel', () => {
  const files = walk(SRC).filter((f) => !DOC_ONLY.some((d) => f.endsWith(d)))
  it.each(files.map((f) => [f.slice(SRC.length + 1)]))('%s 无谎报现场', (rel) => {
    const src = readFileSync(join(SRC, rel), 'utf8')
    const offenders = []
    for (const m of src.matchAll(/danger: true/g)) {
      const head = src.lastIndexOf('askConfirm(', m.index)
      if (head === -1 || m.index - head > 800) continue // 非 askConfirm 对象（CSS 类名等）
      const block = src.slice(head, m.index + 120)
      if (!block.includes('confirmLabel')) {
        const line = (src.slice(0, m.index).match(/\n/g) || []).length + 1
        offenders.push(line)
      }
    }
    expect(offenders, `danger:true 缺 confirmLabel（行 ${offenders.join(',')})`).toEqual([])
  })
})
