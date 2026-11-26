import Button from './button'
import {
  COLORS,
  drawGlassPanel,
  drawOceanCached,
  drawOceanMotion,
  drawStickerText,
  drawStar,
  fillRoundRect,
  font,
  roundRectPath,
  strokeRoundRect
} from './theme'
import { CENTER_X, computeBoardLayout, stage } from './layout'
import { viewport } from '../env'
import { DEFAULT_MAINLINE_TOTAL } from '../utils/level-progress'

/**
 * 选关页（关卡地图）
 *
 * 为什么需要它：主线只能一路向前（首页主按钮永远是「下一关」），
 * 一旦通过某一关就再也回不去了 —— 而三星线是 `步数 ≤ par`，
 * 玩家第一次往往是 1~2 星，想补三星只能「重玩当前关」。
 * 玩家反馈「已经通过的关卡可以继续玩，有些玩家想挑战三星」，所以补一个选关页。
 *
 * 版式（两套坐标系各管各的区域，不交叉）：
 *   - 顶部标题胶囊 / 进度小字 / 右上角 ✕ 关闭：viewport() 原始像素坐标
 *     与成就页、排行榜页共用 computeBoardLayout(vp).hudPanelY 基准，触摸不 unproject
 *   - 关卡网格 94~596 + 底部提示 618：375×667 设计稿坐标，走 stage()，触摸要 unproject
 *
 * 数据全部由 game.js 注入：
 *   getUnlocked() → 已解锁到第几关（= 首页「下一关」的那个数）
 *   getStars(n)   → 该关历史最高星（0 表示还没通过）
 * 本页不读存档、不改进度 —— 唯一出口是 onSelect(level)。
 */

const COLS = 4
const CELL_W = 78
const CELL_H = 84
const GAP_X = 9
const GAP_Y = 10
const GRID_LEFT = Math.round((375 - (COLS * CELL_W + (COLS - 1) * GAP_X)) / 2)
const GRID_TOP = 94
const GRID_BOTTOM = 596
const VIEW_HEIGHT = GRID_BOTTOM - GRID_TOP

/** 顶部标题胶囊：与成就页完全同款尺寸（140×46，同 hudPanelY 基准） */
const TITLE_WIDTH = 140
const TITLE_HEIGHT = 46
/** 标题胶囊 ↔ 进度小字，与成就页的 GAP_TITLE_BAR 一致 */
const GAP_TITLE_SUMMARY = 12

/** 超过这个位移就判定为「滚动」，抬手不再当点击 */
const TAP_SLOP = 8

export default class LevelMapScene {
  /**
   * @param {Object} sceneManager
   */
  constructor(sceneManager) {
    this.sceneManager = sceneManager
    this.isVisible = false

    // 由 game.js 注入
    this.getUnlocked = null
    this.getStars = null
    this.onSelect = null
    this.onClose = null

    this.totalLevels = DEFAULT_MAINLINE_TOTAL

    // 滚动
    this.scrollY = 0
    this.maxScroll = 0
    this.stars = []

    // 命中区域（render 时重建）
    this.cells = []
    this.gridRect = { x: 0, y: GRID_TOP, width: 375, height: VIEW_HEIGHT }

    // 手势
    this.touchStartY = 0
    this.gestureStartX = 0
    this.gestureStartY = 0
    /** 这次手势按在关闭按钮上：不再滚动、也不允许落到关卡格 */
    this.pressedClose = false

    this.init()
  }

  /**
   * 主线总关数（由 game.js 的 syncLevelTotal 下发）
   * @param {number} total
   */
  setLevelTotal(total) {
    const n = Math.floor(Number(total))
    if (Number.isFinite(n) && n > 0) this.totalLevels = n
  }

  init() {
    // 与成就页完全同一款：右上角珊瑚色圆形 ✕（不是 ‹ 返回箭头）。
    // 系统里二级页面的返回/关闭样式不统一，用户反馈后统一按成就页来。
    this.closeButton = new Button({
      x: 315,
      y: 20,
      width: 40,
      height: 40,
      text: '✕',
      fontSize: 16,
      bgColor: COLORS.coral,
      hoverColor: '#E85F4F',
      borderColor: '#C94A3C',
      onClick: () => this.close()
    })
    this.buildLayout()
  }

  /**
   * 顶部标题 / 进度 / 关闭按钮 —— 和成就页、排行榜页**同一套原始像素坐标**
   *
   * 那两页的 render() 不套 stage()，标题直接用 computeBoardLayout(vp).hudPanelY。
   * 选关页之前把标题写死在 stage() 设计稿坐标的 y=18：375×667 上比它们低 4px，
   * 高屏上因为上下留白更多，差距会被放大（用户反馈「选关标题比成就页低」）。
   *
   * 所以顶部三样改成和成就页一样用 viewport() 原始坐标绘制、触摸也不 unproject；
   * 下面的关卡网格继续用 stage() 设计稿坐标（它本来就是 375 宽的固定网格）。
   * 两套坐标系各管各的区域，不交叉。
   */
  buildLayout() {
    const vp = viewport()
    const { hudPanelY } = computeBoardLayout(vp)

    this.titlePanel = {
      x: Math.round((vp.width - TITLE_WIDTH) / 2),
      y: hudPanelY,
      width: TITLE_WIDTH,
      height: TITLE_HEIGHT
    }
    // 成就页的 barY = hudPanelY + 标题高 + 12；这里按同样间距紧跟标题
    this.summaryY = this.titlePanel.y + TITLE_HEIGHT + GAP_TITLE_SUMMARY

    if (this.closeButton) {
      // 成就页：x = vp.width - 60，y = hudPanelY + (46 - 40) / 2
      this.closeButton.x = vp.width - 60
      this.closeButton.y = hudPanelY + Math.round((TITLE_HEIGHT - 40) / 2)
    }
  }

  /**
   * 窗口尺寸变化后重建按钮（坐标按当前画布重算，回调也要重新绑上）
   */
  relayout() {
    this.init()
  }

  close() {
    if (this.onClose) {
      this.onClose()
    } else {
      this.sceneManager.switchTo('menu', { keepAnim: true })
    }
  }

  onEnter() {
    this.isVisible = true
    this.refresh()

    // 自动滚到「当前要打的那一关」：默认停在屏幕中部，前后都能看到。
    // 滚动量按整行对齐 —— 否则顶部会露出上一行被裁掉的一小截，看着像渲染错位
    const unlocked = this.getUnlockedLevel()
    const row = Math.floor((unlocked - 1) / COLS)
    const rowH = CELL_H + GAP_Y
    const target = row * rowH - Math.round(VIEW_HEIGHT / 2) + CELL_H / 2
    const aligned = Math.round(target / rowH) * rowH
    this.scrollY = Math.max(0, Math.min(this.maxScroll, aligned))
  }

  onExit() {
    this.isVisible = false
  }

  update() {
    // 静态页，没有动画
  }

  /**
   * 已解锁到第几关（1 表示只有第 1 关能打）
   * @returns {number}
   */
  getUnlockedLevel() {
    let level = 1
    if (typeof this.getUnlocked === 'function') {
      const n = Math.floor(Number(this.getUnlocked()))
      if (Number.isFinite(n) && n >= 1) level = n
    }
    return Math.min(level, this.totalLevels)
  }

  /**
   * 重算滚动范围与每关星数（进页 / 通关回来都要重算）
   */
  refresh() {
    const total = this.totalLevels
    const rows = Math.ceil(total / COLS)
    const contentHeight = rows * (CELL_H + GAP_Y) - GAP_Y
    this.maxScroll = Math.max(0, contentHeight - VIEW_HEIGHT)

    this.stars = []
    for (let i = 1; i <= total; i++) {
      let stars = 0
      if (typeof this.getStars === 'function') {
        const s = Math.floor(Number(this.getStars(i)))
        if (Number.isFinite(s)) stars = Math.max(0, Math.min(3, s))
      }
      this.stars.push(stars)
    }

    this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll))
  }

  /**
   * 顶部进度文案：已通关 / 三星 / 总数
   * @returns {string}
   */
  getSummaryText() {
    const unlocked = this.getUnlockedLevel()
    const cleared = Math.max(0, unlocked - 1)
    const threeStar = this.stars.filter(s => s === 3).length
    return `已通关 ${cleared} 关 · 三星 ${threeStar} 关 · 共 ${this.totalLevels} 关`
  }

  render(ctx) {
    if (!this.isVisible) return

    const time = Date.now() / 1000
    drawOceanCached(ctx)
    drawOceanMotion(ctx, time)

    // 顶部走原始像素坐标：和成就页/排行榜页同基准，不套 stage()
    this.renderHeader(ctx)

    // 下面这块继续走 375×667 设计稿坐标
    const s = stage()
    ctx.save()
    s.apply(ctx)

    this.renderGrid(ctx)

    // 底部渐隐 + 浅色胶囊：
    //   网格是连续滚动的，最下面一行必然被裁掉一半；直接露在沙底上像渲染错位。
    //   一层奶油色渐隐把它「收」进底部说明条，滚动感也就出来了。
    const scrim = ctx.createLinearGradient(0, GRID_BOTTOM - 34, 0, GRID_BOTTOM + 8)
    scrim.addColorStop(0, 'rgba(255, 249, 238, 0)')
    scrim.addColorStop(1, 'rgba(255, 249, 238, 0.94)')
    ctx.fillStyle = scrim
    ctx.fillRect(0, GRID_BOTTOM - 34, 375, 42)

    // 底部提示压一层浅色胶囊：直接写在沙底上（黄沙 + 珊瑚）几乎读不清，
    // 而这一行是唯一告诉玩家「可以点、可以滑」的说明，不能糊掉
    fillRoundRect(ctx, 62, 604, 251, 26, 13, 'rgba(255, 249, 238, 0.86)')
    drawStickerText(ctx, '点关卡直接挑战 · 上下滑动查看更多', CENTER_X, 617, {
      size: 11.5,
      color: COLORS.navySoft,
      strokeWidth: 0
    })

    ctx.restore()
  }

  /**
   * 顶部标题 / 进度 / 关闭按钮
   *
   * 必须用 viewport() 原始像素坐标：成就页与排行榜页都不套 stage()，
   * 标题直接落在 computeBoardLayout(vp).hudPanelY 上。选关页此前套了 stage()，
   * 375×667 上标题比它们低 4px，高屏上差距还会被放大。
   */
  renderHeader(ctx) {
    const title = this.titlePanel

    drawGlassPanel(ctx, title.x, title.y, title.width, title.height, 23, {
      fill: 'rgba(255, 255, 255, 0.86)'
    })
    drawStickerText(ctx, '选关', title.x + title.width / 2, title.y + title.height / 2, {
      size: 22,
      color: COLORS.navy,
      strokeWidth: 0
    })

    this.closeButton.render(ctx)

    drawStickerText(ctx, this.getSummaryText(), viewport().width / 2, this.summaryY, {
      size: 12,
      color: COLORS.white,
      stroke: COLORS.navyDeep,
      strokeWidth: 3
    })
  }

  /**
   * 关卡网格（只画可见行，200 关也只画十几个格子）
   */
  renderGrid(ctx) {
    const unlocked = this.getUnlockedLevel()

    // 每帧重建命中区域：滚动位置变了，格子位置也跟着变
    this.cells = []

    ctx.save()
    ctx.beginPath()
    ctx.rect(this.gridRect.x, this.gridRect.y, this.gridRect.width, this.gridRect.height)
    ctx.clip()

    const total = this.totalLevels
    for (let level = 1; level <= total; level++) {
      const index = level - 1
      const row = Math.floor(index / COLS)
      const col = index % COLS
      const x = GRID_LEFT + col * (CELL_W + GAP_X)
      const y = GRID_TOP + row * (CELL_H + GAP_Y) - this.scrollY

      // 可见性裁剪：上下各留一格，滚动时不会出现「突然冒出来」
      if (y + CELL_H < GRID_TOP - CELL_H || y > GRID_BOTTOM) continue

      const locked = level > unlocked
      this.renderCell(ctx, {
        level,
        x,
        y,
        stars: this.stars[index] || 0,
        locked,
        current: level === unlocked
      })
    }

    ctx.restore()

    this.renderScrollBar(ctx)
  }

  /**
   * 单个关卡格
   */
  renderCell(ctx, cell) {
    const { level, x, y, stars, locked, current } = cell
    const width = CELL_W
    const height = CELL_H
    const radius = 16

    if (locked) {
      fillRoundRect(ctx, x, y, width, height, radius, 'rgba(21, 42, 69, 0.32)')
      strokeRoundRect(ctx, x, y, width, height, radius, 'rgba(255, 255, 255, 0.16)', 1.5)
    } else if (current) {
      // 当前关：奶油底 + 薄荷描边，一眼能找到「该打哪一关」
      fillRoundRect(ctx, x, y, width, height, radius, 'rgba(255, 249, 238, 0.98)')
      strokeRoundRect(ctx, x, y, width, height, radius, COLORS.mint, 2.5)
    } else {
      fillRoundRect(ctx, x, y, width, height, radius, 'rgba(255, 255, 255, 0.92)')
      strokeRoundRect(ctx, x, y, width, height, radius, 'rgba(31, 58, 95, 0.12)', 1.5)
    }

    // 关卡号
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = locked ? 'rgba(255, 255, 255, 0.58)' : COLORS.navy
    ctx.font = font(22)
    ctx.fillText(String(level), x + width / 2, y + (locked ? 40 : 32))

    if (locked) {
      this.drawLock(ctx, x + width / 2, y + 60)
    } else {
      // 三颗星：拿到的填金，没拿到的留一个浅底
      const starY = y + 64
      for (let i = 0; i < 3; i++) {
        const cx = x + width / 2 + (i - 1) * 17
        const filled = i < stars
        drawStar(ctx, cx, starY, 6.4, filled ? COLORS.yellow : 'rgba(31, 58, 95, 0.13)', {
          stroke: filled ? COLORS.yellowDeep : null,
          lineWidth: 1
        })
      }

      if (current) {
        fillRoundRect(ctx, x + width - 40, y + 6, 34, 16, 8, COLORS.mint)
        ctx.fillStyle = COLORS.white
        ctx.font = font(9.5)
        ctx.fillText('挑战', x + width - 23, y + 14.5)
      }
    }

    // 命中区域只在「没被裁掉」时登记：用格子在可视区内的实际位置判断
    this.cells.push({
      x,
      y,
      width,
      height,
      level,
      locked,
      visible: y + height > GRID_TOP && y < GRID_BOTTOM
    })
  }

  /**
   * 小锁（不用 emoji：各端字体渲染差别太大，锁会长得像另一个图标）
   */
  drawLock(ctx, cx, cy) {
    const color = 'rgba(255, 255, 255, 0.55)'
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(cx, cy - 5, 5, Math.PI, 0)
    ctx.stroke()
    fillRoundRect(ctx, cx - 7, cy - 5, 14, 11, 3, color)
    ctx.restore()
  }

  /**
   * 右侧细滚动条：200 关只显示 6 行，没有指示条玩家不知道能滑
   */
  renderScrollBar(ctx) {
    if (this.maxScroll <= 0) return

    const trackX = 368
    const trackY = GRID_TOP
    const trackH = VIEW_HEIGHT
    const contentH = trackH + this.maxScroll
    const thumbH = Math.max(36, (trackH / contentH) * trackH)
    const thumbY = trackY + (this.scrollY / this.maxScroll) * (trackH - thumbH)

    fillRoundRect(ctx, trackX, trackY, 4, trackH, 2, 'rgba(21, 42, 69, 0.18)')
    fillRoundRect(ctx, trackX, thumbY, 4, thumbH, 2, 'rgba(255, 255, 255, 0.62)')
  }

  onTouchStart(touch) {
    if (!this.isVisible) return false

    // 关闭按钮在顶部原始坐标系里，直接拿原始触摸点判定（不能 unproject）
    this.pressedClose = this.closeButton.onTouchStart(touch)
    if (this.pressedClose) return true

    const t = stage().unproject(touch)
    this.touchStartY = t.clientY
    this.gestureStartX = t.clientX
    this.gestureStartY = t.clientY
    return true
  }

  onTouchMove(touch) {
    if (!this.isVisible || this.pressedClose) return

    const t = stage().unproject(touch)
    // 位移也在设计坐标里算：内容是按设计稿高度排的，用真实像素滚会随屏幕缩放变快/变慢
    const deltaY = this.touchStartY - t.clientY
    this.touchStartY = t.clientY

    if (this.maxScroll <= 0) return
    this.scrollY = Math.max(0, Math.min(this.maxScroll, this.scrollY + deltaY))
  }

  onTouchEnd(touch) {
    if (!this.isVisible) return false

    // 顶部关闭按钮用原始坐标；按在它上面时抬手绝不能穿透到关卡格
    const wasPressedClose = this.pressedClose
    this.pressedClose = false
    // 即使按下时命中了也要走 onTouchEnd，按钮的点击回调在那里触发
    if (this.closeButton.onTouchEnd(touch) || wasPressedClose) return true

    const t = stage().unproject(touch)
    const moved = Math.abs(t.clientY - this.gestureStartY) > TAP_SLOP ||
      Math.abs(t.clientX - this.gestureStartX) > TAP_SLOP

    if (moved) return true

    const cell = this.getCellAt(t.clientX, t.clientY)
    if (!cell) return true

    if (cell.locked) {
      wx.showToast({
        title: `通过第 ${this.getUnlockedLevel()} 关后解锁`,
        icon: 'none'
      })
      return true
    }

    if (this.onSelect) this.onSelect(cell.level)
    return true
  }

  /**
   * 命中关卡格
   * @returns {Object|null}
   */
  getCellAt(x, y) {
    if (y < this.gridRect.y || y > this.gridRect.y + this.gridRect.height) return null

    for (let i = 0; i < this.cells.length; i++) {
      const cell = this.cells[i]
      if (!cell.visible) continue
      if (x >= cell.x && x <= cell.x + cell.width &&
          y >= cell.y && y <= cell.y + cell.height) {
        return cell
      }
    }
    return null
  }
}
