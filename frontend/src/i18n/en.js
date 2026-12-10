/**
 * i18n 英文文案（预留骨架，未启用）
 *
 * 当前 locale 固定为 zh（src/i18n/index.js），本文件仅作为切换功能上线时的
 * 翻译起点：把 common.* 与 home.* 逐条翻译，其余视图文案随滚动迁移补齐。
 */
export default {
  common: {
    brand: '🔗 DSH Multitenant',
    nav: {
      skills: 'Skill Market',
      admin: 'Admin',
      user: 'User Center',
    },
    confirmOk: 'OK',
    confirmCancel: 'Cancel',
    confirmDelete: 'Delete',
    goTier: 'Change tier',
    goResetContainer: 'Reset container',
    goPruneImages: 'Delete images',
    goDeleteVolume: 'Delete volume',
    goKeepAliveOff: 'Unpin keep-alive',
    confirmBusy: 'Working…',
  },
  home: {},
  user: {},
  admin: {},
  env: {},
  skills: {},
}
