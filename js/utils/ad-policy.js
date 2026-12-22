/**
 * 广告频控与奖励策略（与平台 API 解耦，方便单测）
 *
 * 为什么不把次数写在各个场景里：
 *   - 插屏是「全局节奏」问题：要看累计通关数、距上次插屏的时间、当天次数、
 *     距上次激励视频的时间。分散在 game.js / result-scene 里必然算不一致；
 *   - 商城看广告领雪花币是「每日限额」问题，存档要跨启动保留。
 *   统一收在这里，场景层只问「能不能」和「记一笔」。
 *
 * 存档：`adPolicy`（一个对象，跨天只清每日计数，累计通关数保留）。
 */

const STORAGE_KEY = 'adPolicy'

/**
 * 插屏广告频控（硬约束，别随手调大）
 *
 * 本游戏单局 30~90 秒、节奏短，插屏只能放在「通关结算离场」这一个停顿点：
 *   - 前 3 次通关不弹：新玩家先建立「这游戏不烦人」的印象；
 *   - 每 3 次通关最多 1 次：避免每关都弹；
 *   - 两次至少隔 3 分钟：防止连点「下一关」连续触发；
 *   - 每日最多 2 次：护栏，超过会招差评并影响推荐权重；
 *   - 看完激励视频 60 秒内不弹：刚主动看完视频，紧接着弹插屏观感极差。
 * 失败局、复活后、局中、启动时一律不弹。
 */
export const INTERSTITIAL_POLICY = {
  skipFirstWins: 3,
  winsPerShow: 3,
  minIntervalMs: 3 * 60 * 1000,
  dailyLimit: 2,
  rewardedCooldownMs: 60 * 1000
}

/**
 * 商城「看广告领雪花币」
 *
 * 给 10❄、每日 1 次：P2 已经把雪花币产出砍半（商城 15 件可买合计 3260❄，
 * 一周活跃 60~90❄），广告这条线必须限次，否则「一两周添一件」的收集节奏
 * 会被打穿。10❄ 对玩家有感知，每日 1 次又不至于变成刷币机器。
 */
export const SHOP_COIN_AD = {
  reward: 10,
  dailyLimit: 1
}

export default class AdPolicy {
  constructor() {
    this.state = this.createState()
    this.load()
  }

  /**
   * 本地日期字符串（与体力 / 签到 / 免费补给同一套口径）
   * @returns {string}
   */
  getTodayDate() {
    const now = new Date()
    return `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  }

  createState() {
    return {
      date: this.getTodayDate(),
      /** 累计通关次数（只增，用于「前 3 局不弹」的新手保护） */
      totalWins: 0,
      /** 距上次插屏后通关了几局（展示一次后清零） */
      winsSinceInterstitial: 0,
      /** 今日插屏展示次数 */
      interstitialCount: 0,
      /** 上次插屏时间戳（毫秒） */
      lastInterstitialAt: 0,
      /** 上次激励视频关闭时间戳（毫秒） */
      lastRewardedAt: 0,
      /** 今日商城看广告领币次数 */
      shopCoinCount: 0
    }
  }

  load() {
    try {
      const saved = wx.getStorageSync(STORAGE_KEY)
      if (!saved || typeof saved !== 'object') return

      const fresh = this.createState()
      const num = (v) => {
        const n = Number(v)
        return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
      }

      fresh.totalWins = num(saved.totalWins)
      fresh.winsSinceInterstitial = num(saved.winsSinceInterstitial)
      fresh.lastInterstitialAt = num(saved.lastInterstitialAt)
      fresh.lastRewardedAt = num(saved.lastRewardedAt)

      // 每日计数只在同一天恢复；跨天留给 checkDate() 清零
      if (saved.date === fresh.date) {
        fresh.interstitialCount = num(saved.interstitialCount)
        fresh.shopCoinCount = num(saved.shopCoinCount)
      }
      this.state = fresh
    } catch (e) {
      console.warn('[AdPolicy] 读取广告频控失败:', e)
    }
  }

  save() {
    try {
      wx.setStorageSync(STORAGE_KEY, this.state)
    } catch (e) {
      console.warn('[AdPolicy] 保存广告频控失败:', e)
    }
  }

  /**
   * 跨天重置每日计数（累计通关数、上次展示时间不重置）
   * @returns {boolean} 是否发生了跨天重置
   */
  checkDate() {
    const today = this.getTodayDate()
    if (this.state.date === today) return false

    this.state.date = today
    this.state.interstitialCount = 0
    this.state.shopCoinCount = 0
    this.save()
    return true
  }

  /**
   * 记录一次通关（在通关结算展示时调用）
   * @param {number} [now]
   */
  recordWin(now = Date.now()) {
    this.checkDate()
    this.state.totalWins += 1
    this.state.winsSinceInterstitial += 1
    this.save()
  }

  /**
   * 记录一次激励视频关闭（无论是否看完，都算刚看过广告）
   * @param {number} [now]
   */
  recordRewardedShown(now = Date.now()) {
    this.state.lastRewardedAt = Math.max(0, Math.floor(now))
    this.save()
  }

  /**
   * 当前是否允许展示插屏
   * @param {number} [now]
   * @returns {boolean}
   */
  canShowInterstitial(now = Date.now()) {
    this.checkDate()

    const s = this.state
    const p = INTERSTITIAL_POLICY

    if (s.totalWins <= p.skipFirstWins) return false
    if (s.winsSinceInterstitial < p.winsPerShow) return false
    if (s.interstitialCount >= p.dailyLimit) return false
    if (s.lastInterstitialAt > 0 && now - s.lastInterstitialAt < p.minIntervalMs) return false
    if (s.lastRewardedAt > 0 && now - s.lastRewardedAt < p.rewardedCooldownMs) return false

    return true
  }

  /**
   * 记录一次插屏已展示（在广告关闭后调用）
   * @param {number} [now]
   */
  markInterstitialShown(now = Date.now()) {
    this.checkDate()
    this.state.interstitialCount += 1
    this.state.lastInterstitialAt = Math.max(0, Math.floor(now))
    this.state.winsSinceInterstitial = 0
    this.save()
  }

  /**
   * 今日商城看广告领雪花币还剩几次
   * @returns {number}
   */
  getShopCoinAdLeft() {
    this.checkDate()
    return Math.max(0, SHOP_COIN_AD.dailyLimit - this.state.shopCoinCount)
  }

  /**
   * 消耗一次商城看广告领币次数
   * @returns {boolean} 次数已用完时返回 false
   */
  claimShopCoinAd() {
    this.checkDate()
    if (this.state.shopCoinCount >= SHOP_COIN_AD.dailyLimit) return false
    this.state.shopCoinCount += 1
    this.save()
    return true
  }

  /**
   * 当前状态快照（调试 / 测试用）
   * @returns {Object}
   */
  getState() {
    this.checkDate()
    return { ...this.state }
  }

  /**
   * 清空（调试 / 测试用）
   */
  reset() {
    this.state = this.createState()
    this.save()
  }
}
