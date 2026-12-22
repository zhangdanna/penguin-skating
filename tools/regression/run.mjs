/**
 * 离线回归 harness（A 批次稳定性 + B 批次合规）
 * 用 vm.SourceTextModule 直接加载真实模块（不改动源码），验证：
 *   [1-12] A 批次：布局自适应、坐标映射、通关结算、状态复位、开放数据域排行榜
 *   [13]   B1：诱导分享下线、成就替换
 *   [14]   B2：激励视频配置校验与完整观看判定
 *   [15]   B3：分享图 / BGM 资源就位
 *   [16]   B4：隐私授权弹窗与 resolve 语义
 *   [17]   B5：包体上传排除项
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(process.argv[2] || '.')
const LAYOUT_TOP_MIN = 96
let clock = 1_700_000_000_000
const realNow = Date.now
Date.now = () => clock

// ---------- Canvas / ctx stubs ----------
function makeCtx() {
  const state = {}
  return new Proxy(state, {
    get(target, key) {
      if (key === 'measureText') return (text) => ({ width: String(text).length * 8 })
      if (key === 'createLinearGradient' || key === 'createRadialGradient') {
        return () => ({ addColorStop() {} })
      }
      if (key in target) return target[key]
      return () => {}
    },
    set(target, key, value) {
      target[key] = value
      return true
    }
  })
}

const canvas = { width: 375, height: 667, getContext: () => makeCtx() }

// ---------- wx stub ----------
const storage = new Map()
const openDataMessages = []
const audioStub = () => ({
  src: '', loop: false, volume: 1,
  play() {}, pause() {}, stop() {}, destroy() {},
  onError() {}, onPlay() {}, onEnded() {}
})

const wxBase = {
  env: { USER_DATA_PATH: '/tmp' },
  getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
  setStorageSync: (k, v) => { storage.set(k, v) },
  removeStorageSync: (k) => { storage.delete(k) },
  getSystemInfoSync: () => ({
    windowWidth: canvas.width,
    windowHeight: canvas.height,
    // 回归只验证布局数学，固定 1 让 canvas.width 直接等于逻辑尺寸。
    // DPR 放大逻辑由 tools/verify-env.mjs 单独模拟验证。
    pixelRatio: 1,
    platform: 'devtools'
  }),
  createInnerAudioContext: audioStub,
  createImage: () => ({ set src(v) {}, onload: null }),
  createCanvas: () => ({ width: 0, height: 0, getContext: () => makeCtx() }),
  getOpenDataContext: () => ({
    canvas: { width: canvas.width, height: canvas.height },
    postMessage: (msg) => { openDataMessages.push(msg) }
  }),
  getFileSystemManager: () => ({
    readFile: ({ fail }) => fail && fail(new Error('ENOENT'))
  }),
  onTouchStart() {}, onTouchMove() {}, onTouchEnd() {},
  onShareAppMessage() {}, onShareTimeline() {}, showShareMenu() {},
  setUserCloudStorage() {}, getFriendCloudStorage() {},
  vibrateShort() {}, vibrateLong() {},
  showToast() {}, showModal() {}, showLoading() {}, hideLoading() {},
  login() {}, getUserInfo() {}, getUserProfile() {},
  shareAppMessage() {}, exitMiniProgram() {},
  createRewardedVideoAd: () => ({ load: () => Promise.resolve(), show: () => Promise.resolve(), onLoad() {}, onError() {}, onClose() {} }),
  createBannerAd: () => ({ show: () => Promise.resolve(), hide() {}, destroy() {}, onError() {}, onResize() {} }),
  createInterstitialAd: () => ({ show: () => Promise.resolve(), onLoad() {}, onError() {} })
}

const wx = new Proxy(wxBase, {
  get(target, key) {
    if (key in target) return target[key]
    return () => {}
  }
})

// ---------- 模块加载器（补全无扩展名的相对路径） ----------
const context = vm.createContext({
  canvas,
  wx,
  console,
  Date,
  Math,
  JSON,
  parseInt,
  parseFloat,
  isNaN,
  Number,
  String,
  Object,
  Array,
  Promise,
  Error,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  globalThis: null
})
context.globalThis = context

/**
 * 模块图加载器
 *
 * 不能用「递归 link 子模块」的写法：link() 是异步的，父模块的 link 会在
 * 等子模块时把状态留在 linking，此时若另一个兄弟模块也 import 同一文件，
 * 拿到的就是一个未 link 完成的模块，V8 直接报 "not been linked"。
 *
 * 改成三段式：先整图建模块 → 按依赖顺序 link → 按依赖顺序 evaluate。
 */
const cache = new Map()
const evaluated = new Set()

function resolveSpecifier(specifier, referencingId) {
  if (!specifier.startsWith('.')) return null
  const baseDir = path.dirname(referencingId)
  let file = path.resolve(baseDir, specifier)
  if (!file.endsWith('.js')) file += '.js'
  return file
}

function buildModule(file) {
  if (cache.has(file)) return cache.get(file)

  let source = fs.readFileSync(file, 'utf8')
  // 只改这一处：把自动实例化挂到全局，便于断言
  if (file.endsWith(`${path.sep}game.js`)) {
    source = source.replace('new Main()', 'globalThis.__game = new Main()')
  }

  const mod = new vm.SourceTextModule(source, {
    identifier: file,
    context,
    initializeImportMeta() {}
  })
  cache.set(file, mod)
  return mod
}

/**
 * 静态解析 import 语句拿依赖（只用于决定 link 顺序，不参与求值）
 */
function collectDeps(file) {
  const source = fs.readFileSync(file, 'utf8')
  const deps = []
  const re = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g
  let match
  while ((match = re.exec(source)) !== null) {
    const resolved = resolveSpecifier(match[1], file)
    // 注释或字符串里出现的伪 import 会解析到不存在的文件，直接忽略
    if (resolved && fs.existsSync(resolved)) deps.push(resolved)
  }
  return deps
}

async function loadModule(entry) {
  if (evaluated.has(entry)) return cache.get(entry)

  // 1) 后序遍历建图：依赖排在前面
  const order = []
  const seen = new Set()
  const visiting = new Set()
  const visit = (file) => {
    if (seen.has(file) || visiting.has(file)) return
    visiting.add(file)
    buildModule(file)
    for (const dep of collectDeps(file)) visit(dep)
    visiting.delete(file)
    seen.add(file)
    order.push(file)
  }
  visit(entry)

  // 2) 依赖先 link：linker 里只返回已建好的模块，保证状态不会卡在 linking
  for (const file of order) {
    const mod = cache.get(file)
    if (mod.status !== 'unlinked') continue
    await mod.link((specifier, referencing) => {
      const resolved = resolveSpecifier(specifier, referencing.identifier)
      if (!resolved) throw new Error(`无法解析: ${specifier}`)
      const dep = cache.get(resolved)
      if (!dep) throw new Error(`未预加载: ${resolved}`)
      return dep
    })
  }

  // 3) 依赖先求值
  for (const file of order) {
    const mod = cache.get(file)
    if (evaluated.has(file) || mod.status !== 'linked') continue
    evaluated.add(file)
    await mod.evaluate()
  }

  return cache.get(entry)
}

// ---------- 断言 ----------
let passed = 0
let failed = 0
function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log(`  ✅ ${name}`)
  } else {
    failed++
    console.log(`  ❌ ${name} ${detail}`)
  }
}

// ---------- 开始 ----------
await loadModule(path.join(ROOT, 'game.js'))
const game = context.__game
if (!game) throw new Error('游戏实例未创建')

console.log('\n[1] 布局自适应（A5）')
// 底部按钮高度从 HUD 实例读，避免和 game-hud.js 里的常量各写一份（F4：40 → 76）
const HUD_BUTTON_HEIGHT = game.gameHUD.actionButtons[0].height
const sizes = [
  [320, 568, 'iPhone SE'],
  [375, 667, 'iPhone 8'],
  [390, 844, 'iPhone 14'],
  [412, 915, 'Android 大屏'],
  [768, 1024, 'iPad']
]
for (const [w, h, label] of sizes) {
  canvas.width = w
  canvas.height = h
  game.computeLayout()
  const fitsX = game.boardOffsetX >= 0
  const fitsY = game.boardOffsetY >= LAYOUT_TOP_MIN
  const bottom = game.boardOffsetY + game.boardHeight
  check(
    `${label} ${w}x${h}: 格子 ${game.cellSize}px，原点 (${game.boardOffsetX},${game.boardOffsetY})，底边 ${bottom}`,
    fitsX && game.cellSize >= 28 && game.cellSize <= 72 && bottom <= h - 40,
    `[fitsX=${fitsX} bottom=${bottom} h=${h}]`
  )

  // 间距随屏幕高度伸缩：小屏取最小值，长屏把富余空间拿来拉开间距，
  // 而不是全部堆成屏幕上下的大片留白
  const gapTop = game.boardOffsetY - (game.hudPanelY + 82)
  const gapBottom = game.actionBarY - bottom
  check(
    `${label}: HUD↔棋盘 ${gapTop}px，棋盘↔按钮 ${gapBottom}px（应在 12~40 / 16~52）`,
    gapTop >= 12 && gapTop <= 40 && gapBottom >= 16 && gapBottom <= 52,
    `[gapTop=${gapTop} gapBottom=${gapBottom}]`
  )

  // 整块内容垂直居中：上下留白差值不超过 1px 的取整误差
  const topMargin = game.contentTopY
  const bottomMargin = h - (game.actionBarY + HUD_BUTTON_HEIGHT + 10) // 按钮高 76（F4）+ 底部内边距 10
  check(
    `${label}: 内容垂直居中（上 ${topMargin} / 下 ${bottomMargin}）`,
    Math.abs(topMargin - bottomMargin) <= 1,
    `[top=${topMargin} bottom=${bottomMargin}]`
  )

  // 上下留白不能超过屏幕高度的 10%，否则又回到"中间挤、上下空"
  check(
    `${label}: 顶部留白 ${topMargin}px ≤ 屏高 10%`,
    topMargin <= Math.round(h * 0.1) + 1,
    `[top=${topMargin} limit=${Math.round(h * 0.1)}]`
  )

  // 排行榜顶部留白与对局界面保持一致
  if (game.rankScene) {
    game.rankScene.relayout()
    check(
      `${label}: 排行榜顶部 ${game.rankScene.topY} 对齐对局 HUD ${game.hudPanelY}`,
      game.rankScene.topY === game.hudPanelY,
      `[rank=${game.rankScene.topY} hud=${game.hudPanelY}]`
    )
  }
}

console.log('\n[2] 关卡坐标 → 棋盘映射（A5）')
canvas.width = 375
canvas.height = 667
game.computeLayout()
const p1 = game.toBoardPixel({ x: 50, y: 50 })
check('level1 企鹅 (50,50) → 第 1 列 1 行',
  game.getCell({ x: p1.x, y: p1.y }).col === 1 && game.getCell({ x: p1.x, y: p1.y }).row === 1,
  JSON.stringify(game.getCell({ x: p1.x, y: p1.y })))
const s1 = game.toBoardPixel({ x: 200, y: 150 })
check('level1 冰块 (200,150) → 第 4 列 3 行',
  game.getCell({ x: s1.x, y: s1.y }).col === 4 && game.getCell({ x: s1.x, y: s1.y }).row === 3,
  JSON.stringify(game.getCell({ x: s1.x, y: s1.y })))

console.log('\n[3] 加载关卡与对象尺寸')
await game.loadLevel(1)
check('penguin 尺寸 = 格子尺寸', game.penguin.width === game.cellSize, `${game.penguin.width} vs ${game.cellSize}`)
check('stone 尺寸 = 格子尺寸', game.stones[0].width === game.cellSize, `${game.stones[0].width}`)
check('target 宽度 = 1 格', game.target.width === game.cellSize, `${game.target.width}`)
check('第 1 关是教学关：障碍不超过 4 个', game.obstacles.length <= 4, `${game.obstacles.length}`)
check('gameState = playing', game.gameState === 'playing', game.gameState)

// ---------- 用求解器算真实最优解，按解回放 ----------
// G1 之后关卡由生成器产出，步数不再固定，任何硬编码的解法都会失效。
// 这里直接把关卡数据喂给 solveBoard，拿到方向序列后逐条滑动。
const genMod = await loadModule(path.join(ROOT, 'js/levels/level-generator.js'))
const solveBoard = genMod.namespace.solveBoard

function levelToBoard(lv) {
  const c = (v) => Math.round(v / 50)
  return {
    penguin: { col: c(lv.penguin.x), row: c(lv.penguin.y) },
    stones: lv.stones.map(s => ({ col: c(s.x), row: c(s.y) })),
    target: {
      col: c(lv.target.x),
      row: c(lv.target.y),
      w: Math.round(lv.target.width / 50),
      h: Math.round(lv.target.height / 50)
    },
    obstacles: lv.obstacles.map(o => ({ type: o.type, col: c(o.x), row: c(o.y) }))
  }
}

const level1Data = game.levelManager.getLevel(1)
const solved1 = solveBoard(levelToBoard(level1Data), { withSolution: true })
check(`第 1 关可解，最优步数 ${solved1.optimal} = 关卡数据 ${level1Data.optimal}`,
  solved1.solvable && solved1.optimal === level1Data.optimal,
  `solvable=${solved1.solvable} optimal=${solved1.optimal} 数据=${level1Data.optimal}`)

console.log(`\n[4] 按最优解 ${solved1.optimal} 步通关（走真实触摸链路）`)
const DIR_DELTA = { right: [40, 0], left: [-40, 0], up: [0, -40], down: [0, 40] }
function swipe(dir) {
  const [dx, dy] = DIR_DELTA[dir]
  const start = { clientX: 200, clientY: 300 }
  const end = { clientX: 200 + dx, clientY: 300 + dy }
  game.touchStartHandler({ touches: [start] })
  game.touchMoveHandler({ touches: [end] })
  clock += 300
  game.update()                        // 让上一段动画结束
  game.touchEndHandler({ changedTouches: [end] })
  clock += 300
  game.update()
}

const plan = solved1.solution || []
for (const dir of plan) swipe(dir)

const optimalMoves = plan.length
check(`步数 = ${optimalMoves}（实际 ${game.moves}）`, game.moves === optimalMoves, `${game.moves}`)
check(`gameState = win（实际 ${game.gameState}）`, game.gameState === 'win', game.gameState)

console.log('\n[5] 结算统计（A3）')
const stats = game.settlementManager.totalStats
check(`totalStars = 3（实际 ${stats.totalStars}）`, stats.totalStars === 3, `${stats.totalStars}`)
check(`perfectGames = 1（实际 ${stats.perfectGames}）`, stats.perfectGames === 1, `${stats.perfectGames}`)
check(`totalWins = 1（实际 ${stats.totalWins}）`, stats.totalWins === 1, `${stats.totalWins}`)
const summary = game.settlementManager.getSettlementSummary()
// G1：par 直接等于最优步数，走出最优解就是三星
const parOfLevel1 = game.levelManager.getLevel(1).par
check(`summary.stars = 3 / par = ${parOfLevel1} / moves = ${optimalMoves}`,
  summary && summary.stars === 3 && summary.par === parOfLevel1 && summary.moves === optimalMoves,
  JSON.stringify(summary))
const expectEfficiency = Math.floor((parOfLevel1 / optimalMoves) * 100)
check(`efficiency = floor(par/moves×100) = ${expectEfficiency}（实际 ${summary && summary.efficiency}）`,
  summary && summary.efficiency === expectEfficiency, `${summary && summary.efficiency}`)
check(`${optimalMoves} 步 = par(${parOfLevel1})，判定为完美通关`,
  summary && summary.moves <= summary.par)

console.log('\n[6] 成就解锁与展示（A4 / F3）')
const unlocked = game.achievementManager.unlockedAchievements
check(`解锁了 first_win（已解锁 ${unlocked.join(',')}）`, unlocked.includes('first_win'))
// F3：第 1 关只允许解锁「初出茅庐」一个。
// 原来 par=16 的关卡 8 秒通关会同时命中 first_win / speed_demon / speed_master，
// 结算页上叠出 3 张通知卡，糊住「通关成功」标题，底部还有多层阴影。
check(`第 1 关只解锁 1 个成就（实际 ${unlocked.length}：${unlocked.join(',')}）`,
  unlocked.length === 1, unlocked.join(','))
check('通关不再往屏幕叠浮层通知',
  game.achievementNotification.notifications.length === 0,
  `${game.achievementNotification.notifications.length}`)
check(`结算面板拿到成就条（${game.resultScene.achievements.length} 条）`,
  game.resultScene.achievements.length === 1 &&
  game.resultScene.achievements[0].id === 'first_win',
  JSON.stringify(game.resultScene.achievements.map(a => a.id)))
check('newUnlocked 已被消费清空', game.achievementManager.newUnlocked.length === 0,
  `${game.achievementManager.newUnlocked.length}`)
check(`食物奖励到账（总 ${game.foodManager.getTotalFood()}）`, game.foodManager.getTotalFood() > 0,
  `${game.foodManager.getTotalFood()}`)

// 通知组件必须串行：同一时刻只渲染队首一条，播完才轮到下一条
const notificationMod = await loadModule(path.join(ROOT, 'js/ui/achievement-notification.js'))
const NotificationClass = notificationMod.namespace.default
const queue = new NotificationClass()
queue.add({ id: 'a', name: '甲', icon: '🏆', reward: { fish: 1 } })
queue.add({ id: 'b', name: '乙', icon: '🏆', reward: { fish: 1 } })
queue.add({ id: 'a', name: '甲', icon: '🏆', reward: { fish: 1 } })  // 重复入队应被忽略
check(`通知队列 2 条（去重后，实际 ${queue.notifications.length}）`, queue.notifications.length === 2,
  `${queue.notifications.length}`)
check('队首是第一条', queue.notifications[0].achievement.id === 'a')
// 240 + 1500 + 260 = 2000ms ≈ 120 帧，取 125 帧保证第一条已经播完
for (let i = 0; i < 125; i++) queue.update()
check(`第一条播完后才轮到第二条（剩余 ${queue.notifications.length} 条）`,
  queue.notifications.length === 1 && queue.notifications[0].achievement.id === 'b',
  JSON.stringify(queue.notifications.map(n => n.achievement.id)))
for (let i = 0; i < 125; i++) queue.update()
check(`全部播完后队列清空（剩余 ${queue.notifications.length} 条）`,
  queue.notifications.length === 0, `${queue.notifications.length}`)

console.log('\n[7] 暂停/返回菜单状态复位（A1）')
await game.loadLevel(2)
check('重新进入关卡后 gameState = playing', game.gameState === 'playing', game.gameState)
game.pauseGame()
check('暂停后 isPaused = true', game.isPaused === true, `${game.isPaused}`)
check('暂停面板可见', game.pauseScene.isVisible === true, `${game.pauseScene.isVisible}`)
game.pauseScene.onBackToMenu()
check('返回菜单后 isPaused = false', game.isPaused === false, `${game.isPaused}`)
check('返回菜单后 gameState = menu', game.gameState === 'menu', game.gameState)
check('暂停面板已隐藏', game.pauseScene.isVisible === false, `${game.pauseScene.isVisible}`)
check('场景已切到 menu', game.sceneManager.getCurrentSceneName() === 'menu',
  game.sceneManager.getCurrentSceneName())

// 回归死锁：返回菜单后，触摸必须能到达菜单按钮
const menuScene = game.sceneManager.getCurrentScene()
const mainBtn = menuScene.mainButton
mainBtn.isHovered = false
game.touchStartHandler({ touches: [{ clientX: mainBtn.x + mainBtn.width / 2, clientY: mainBtn.y + mainBtn.height / 2 }] })
check('返回菜单后主按钮能收到触摸（不再被 isPaused 吞掉）', mainBtn.isHovered === true, `${mainBtn.isHovered}`)
mainBtn.isHovered = false

// ---------- 暂停 → 重新开始：不能留下「paused 但没有面板」的死状态 ----------
// 玩家反馈：还没走过一步时点暂停 → 重开，整屏卡死，没有按钮也不能动。
// 根因是暂停面板先 hide() 再走 restartLevel()，而 restartLevel 在
// 「还没移动」和「确认框点取消」两条分支上什么都不做。
await game.loadLevel(2)
game.pauseGame()
check('暂停面板已打开（准备点重开）',
  game.isPaused === true && game.pauseScene.isVisible === true)

game.pauseScene.onRestart()
check('未移动时点「重新开始」→ 仍停在暂停面板（不再卡死）',
  game.gameState === 'paused' && game.isPaused === true && game.pauseScene.isVisible === true,
  `${game.gameState}/${game.isPaused}/${game.pauseScene.isVisible}`)

// 兜底自愈：任何路径把面板藏了，update 一帧内都要把对局救回来
game.pauseScene.hide()
game.update()
check('paused 但面板不可见 → update 自动恢复 playing（兜底）',
  game.gameState === 'playing' && game.isPaused === false,
  `${game.gameState}/${game.isPaused}`)

// 确认框取消 → 面板必须还在
game.pauseGame()
game.moves = 3
const restartModals = []
const origModalForRestart = wx.showModal
const origLevelCost = game.foodManager.getLevelCost
game.foodManager.getLevelCost = () => 2
wx.showModal = (opts) => { restartModals.push(opts) }
game.pauseScene.onRestart()
check('重开先弹确认框（把重新扣的入场费说清楚）',
  restartModals.length === 1 && /🐟/.test(restartModals[0].content),
  restartModals[0] && restartModals[0].content)
restartModals[0].success({ confirm: false })
check('确认框点取消 → 留在暂停面板，可以继续游戏',
  game.gameState === 'paused' && game.isPaused === true && game.pauseScene.isVisible === true,
  `${game.gameState}/${game.isPaused}/${game.pauseScene.isVisible}`)

// 确认 → 真的重开（教程关 0 费，不走确认框）
game.foodManager.getLevelCost = origLevelCost
game.moves = 3
game.pauseScene.onRestart()
await new Promise(resolve => setTimeout(resolve, 20))
check('确认重开：步数归零、面板收起、gameState = playing',
  game.moves === 0 && game.isPaused === false && game.pauseScene.isVisible === false &&
  game.gameState === 'playing',
  `moves=${game.moves}/${game.gameState}/paused=${game.isPaused}/visible=${game.pauseScene.isVisible}`)
wx.showModal = origModalForRestart
game.clearOverlays()

console.log('\n[8] 游戏结束页 / 复活页的广告入口（A2）')
let crash = null
try {
  game.onGameOverWatchAd()
} catch (e) {
  crash = e
}
check('广告不可用时 onGameOverWatchAd 不再抛异常', crash === null, crash && crash.message)

game.gameOverScene.setWatchAdVisible(false)
check('隐藏广告后，返回菜单按钮上移到 y=502',
  game.gameOverScene.buttons[2].y === 502, `${game.gameOverScene.buttons[2].y}`)
check('广告按钮已隐藏', game.gameOverScene.buttons[1].isVisible === false,
  `${game.gameOverScene.buttons[1].isVisible}`)
game.gameOverScene.setWatchAdVisible(true)
check('恢复广告后，返回菜单按钮回到 y=568',
  game.gameOverScene.buttons[2].y === 568, `${game.gameOverScene.buttons[2].y}`)

game.reviveScene.setOptionVisible('watchAd', false)
check('复活页广告按钮已隐藏', game.reviveScene.buttons[0].isVisible === false,
  `${game.reviveScene.buttons[0].isVisible}`)
check('隐藏广告后"食物复活"上移到 y=226', game.reviveScene.buttons[1].y === 226,
  `${game.reviveScene.buttons[1].y}`)
check('隐藏广告后"放弃重玩"上移到 y=316（含 20px 间隔）',
  game.reviveScene.buttons[2].y === 316, `${game.reviveScene.buttons[2].y}`)
game.reviveScene.setOptionVisible('watchAd', true)
check('恢复广告后"放弃重玩"回到 y=386（226 + 2×70 + 20）',
  game.reviveScene.buttons[2].y === 386, `${game.reviveScene.buttons[2].y}`)

console.log('\n[9] 结算幂等（A3）')
const before = game.settlementManager.totalStats.totalGames
game.settlementManager.completeLevel({ moves: 5, time: 9, par: 10, stars: 3 })
const mid = game.settlementManager.totalStats.totalGames
game.settlementManager.completeLevel({ moves: 5, time: 9, par: 10, stars: 3 })
const after = game.settlementManager.totalStats.totalGames
check(`首次结算 +1（${before} → ${mid}）`, mid === before + 1, `${before} → ${mid}`)
check(`重复结算不再累加（${mid} → ${after}）`, after === mid, `${mid} → ${after}`)

console.log('\n[10] 带障碍物关卡的对象映射（A5）')
// 关卡体系在 C5 重建后编号已重排，改为「找一关真有障碍物的关卡」再按关卡数据校验映射
let obstacleLevelNum = 0
for (let i = 1; i <= game.levelManager.getCampaignSize(); i++) {
  const lv = game.levelManager.getLevel(i)
  if (lv.obstacles && lv.obstacles.length >= 3) {
    obstacleLevelNum = i
    break
  }
}
check(`战役中存在带障碍物的关卡（第 ${obstacleLevelNum} 关）`, obstacleLevelNum > 0)

game.foodManager.addFish(50)
await game.loadLevel(obstacleLevelNum)
const lvObstacles = game.levelManager.getLevel(obstacleLevelNum)
const rawCell = (p) => ({ col: Math.round(p.x / 50), row: Math.round(p.y / 50) })

let obstacleMapOk = true
for (const raw of lvObstacles.obstacles) {
  const expect = rawCell(raw)
  if (!game.getObstacleAt(expect.col, expect.row, raw.type)) {
    obstacleMapOk = false
    console.log(`    缺失 ${raw.type} @ (${expect.col},${expect.row})`)
  }
}
check(`第 ${obstacleLevelNum} 关 ${lvObstacles.obstacles.length} 个障碍物全部按格映射`,
  obstacleMapOk && game.obstacles.length === lvObstacles.obstacles.length,
  `${game.obstacles.length}/${lvObstacles.obstacles.length}`)

let stoneMapOk = true
for (const raw of lvObstacles.stones) {
  const expect = rawCell(raw)
  if (!game.getStoneAt(expect.col, expect.row)) {
    stoneMapOk = false
    console.log(`    缺失冰块 @ (${expect.col},${expect.row})`)
  }
}
check(`第 ${obstacleLevelNum} 关 ${lvObstacles.stones.length} 块冰块全部按格映射`, stoneMapOk)

const expectCols = Math.max(1, Math.round(lvObstacles.target.width / 50))
const expectRows = Math.max(1, Math.round(lvObstacles.target.height / 50))
check(`目标区映射为 ${expectCols}x${expectRows} 格`,
  game.target.cols === expectCols && game.target.rows === expectRows,
  `${game.target.cols}x${game.target.rows}`)

// 冰墙连通：相邻墙格必须在创建时就带上 links，绘制端靠它决定
// 「哪条边是接缝不描边」。少了这个信息，一段 3 格墙会被画成三个
// 独立小方块，玩家读不出「这是一堵墙」。
let wallLevelNum = 0
for (let i = 1; i <= game.levelManager.getCampaignSize(); i++) {
  const lv = game.levelManager.getLevel(i)
  const walls = (lv.obstacles || []).filter(o => o.type === 'wall')
  const set = new Set(walls.map(o => `${Math.round(o.x / 50)}:${Math.round(o.y / 50)}`))
  const hasLink = walls.some(o => {
    const c = Math.round(o.x / 50)
    const r = Math.round(o.y / 50)
    return set.has(`${c + 1}:${r}`) || set.has(`${c}:${r + 1}`)
  })
  if (hasLink) { wallLevelNum = i; break }
}
check(`战役中存在相连的冰墙段（第 ${wallLevelNum} 关）`, wallLevelNum > 0)

if (wallLevelNum > 0) {
  game.foodManager.addFish(50)
  await game.loadLevel(wallLevelNum)
  const walls = game.obstacles.filter(o => o.type === 'wall')
  // 邻居判定用像素差（格宽已知），**不要**用 x / width 反算格子 ——
  // 棋盘带 boardOffsetX，反算出来不是整数，会整体偏一格，
  // 那样测出来的「一致」只是公式自洽，测不出真实错位。
  const neighborOf = (o, dx, dy) => walls.find(b =>
    Math.abs(b.x - (o.x + dx * game.cellSize)) < 0.5 &&
    Math.abs(b.y - (o.y + dy * game.cellSize)) < 0.5)
  let linksOk = walls.length > 0
  let linksDetail = ''
  walls.forEach(o => {
    const want = {
      up: !!neighborOf(o, 0, -1),
      down: !!neighborOf(o, 0, 1),
      left: !!neighborOf(o, -1, 0),
      right: !!neighborOf(o, 1, 0)
    }
    if (o.links.up !== want.up || o.links.down !== want.down ||
      o.links.left !== want.left || o.links.right !== want.right) {
      linksOk = false
      linksDetail = linksDetail || `(${o.x},${o.y}) ${JSON.stringify(o.links)} ≠ ${JSON.stringify(want)}`
    }
  })
  check(`第 ${wallLevelNum} 关 ${walls.length} 块冰墙的连通信息与像素邻居一致`, linksOk, linksDetail)
}

// 工厂单测：连通只认 col / row，不认像素
const ObstacleMod = await loadModule(path.join(ROOT, 'js/runtime/obstacle.js'))
const ObstacleFactoryClass = ObstacleMod.namespace.ObstacleFactory
const straightWall = ObstacleFactoryClass.createFromLevelData([
  { type: 'wall', x: 999, y: 999, size: 50, col: 2, row: 3 },
  { type: 'wall', x: 999, y: 999, size: 50, col: 3, row: 3 },
  { type: 'wall', x: 999, y: 999, size: 50, col: 4, row: 3 },
  { type: 'wall', x: 999, y: 999, size: 50, col: 4, row: 4 }
])
check('冰墙连通：3 格横墙首尾单侧连接、中间两侧连接',
  straightWall[0].links.right && !straightWall[0].links.left &&
  straightWall[1].links.left && straightWall[1].links.right &&
  straightWall[2].links.left && !straightWall[2].links.right &&
  !straightWall[0].links.up,
  JSON.stringify(straightWall.map(w => w.links)))
check('冰墙连通：拐角处同时连上邻居',
  straightWall[2].links.down && straightWall[3].links.up,
  JSON.stringify(straightWall[3].links))
check('冰墙连通：没带 col/row 时退化为独立方块（不猜位置）',
  (() => {
    const lone = ObstacleFactoryClass.createFromLevelData([{ type: 'wall', x: 0, y: 0, size: 50 }])[0]
    return !lone.links.up && !lone.links.down && !lone.links.left && !lone.links.right
  })())

console.log('\n[11] 排行榜走开放数据域（A6）')
// 排行榜现在是「先授权、再拉数据」：getFriendCloudStorage 需要
// scope.WxFriendInteraction，测试沙箱没有小游戏环境，必须先模拟已授权。
game.wechatService.ensureFriendAuth = () => Promise.resolve(true)
game.sceneManager.switchTo('rank')
await new Promise(resolve => setTimeout(resolve, 0))
check('切换排行榜后下发了 SHOW_RANK',
  openDataMessages.some(m => m.type === 'SHOW_RANK'),
  JSON.stringify(openDataMessages.map(m => m.type)))
const showMsg = openDataMessages.find(m => m.type === 'SHOW_RANK')
const rankTitle = game.rankScene.titlePanel
check('SHOW_RANK 携带内容区域（避开标题与返回按钮）',
  showMsg && showMsg.layout &&
  showMsg.layout.y >= rankTitle.y + rankTitle.height &&
  showMsg.layout.height > 0,
  JSON.stringify(showMsg && showMsg.layout))
game.sceneManager.switchTo('menu')
check('离开排行榜后下发了 HIDE_RANK',
  openDataMessages.some(m => m.type === 'HIDE_RANK'),
  JSON.stringify(openDataMessages.map(m => m.type)))

console.log('\n[12] 渲染不抛异常')
let renderOk = true
try {
  game.render()
  game.sceneManager.switchTo('rank')
  game.render()
  game.sceneManager.switchTo('menu')
} catch (e) {
  renderOk = false
  console.log('    渲染异常:', e.message)
}
check('render() 正常执行', renderOk)

// ================= B 批次（合规整改） =================

console.log('\n[13] B1 诱导分享已下线')
const reviveKeys = game.reviveScene.buttonKeys.join(',')
check(`复活页按钮只保留 watchAd/useFood/giveUp（实际 ${reviveKeys}）`,
  reviveKeys === 'watchAd,useFood,giveUp', reviveKeys)
const remainKeys = Object.keys(game.reviveManager.getStatus().remaining).sort().join(',')
check(`复活状态只含 useFood/watchAd（实际 ${remainKeys}）`,
  remainKeys === 'useFood,watchAd', remainKeys)
check('wechat-service 不再暴露分享奖励回调',
  typeof game.wechatService.setShareRewardCallback === 'undefined')
check('wechat-service 不再有分享冷却',
  typeof game.wechatService.getShareCooldownRemaining === 'undefined')
check('game.onShareReward 已删除', typeof game.onShareReward === 'undefined')
check('结算统计不再记录分享次数',
  !Object.prototype.hasOwnProperty.call(game.settlementManager.totalStats, 'shares'))

const achievementIds = game.achievementManager.achievements.map(a => a.id)
check('已移除不可达的 first_share / share_10',
  !achievementIds.includes('first_share') && !achievementIds.includes('share_10'))
check('替换为 revive_first / revive_10',
  achievementIds.includes('revive_first') && achievementIds.includes('revive_10'))

// 复活一次 → 应解锁 revive_first
game.achievementManager.recordRevive()
check('复活 1 次解锁 revive_first',
  game.achievementManager.unlockedAchievements.includes('revive_first'),
  game.achievementManager.unlockedAchievements.join(','))
game.achievementManager.getNewUnlocked()

console.log('\n[14] B2 激励视频广告接入')
const AdManager = (await loadModule(path.join(ROOT, 'js/utils/ad-manager.js'))).namespace.default

check('空字符串不是合法广告位', AdManager.isValidAdUnitId('') === false)
check('占位符 adunit-xxx 不合法', AdManager.isValidAdUnitId('adunit-xxx') === false)
check('真实广告位 adunit-1234567890abcdef 合法',
  AdManager.isValidAdUnitId('adunit-1234567890abcdef') === true)

const adOff = new AdManager({})
adOff.init()
check('未配置广告位时不创建实例', adOff.isRewardedVideoAvailable() === false)
check('未配置时 showRewardedVideoAd resolve(false)',
  (await adOff.showRewardedVideoAd()) === false)
// 配置填了真实广告位后 adAvailable 会变 true，断言不能写死 false，按配置推导
const adExpected = game.adManager.isConfigured()
check('game.adAvailable 与配置一致（已配置真实广告位 → true，未配置 → false）',
  game.adAvailable === adExpected, `${game.adAvailable} vs ${adExpected}`)
game.reviveScene.setOptionVisible('watchAd', game.adAvailable)
check('复活页"看视频复活"入口与广告可用性一致',
  game.reviveScene.buttons[0].isVisible === game.adAvailable,
  `${game.reviveScene.buttons[0].isVisible} vs ${game.adAvailable}`)

// 用可控桩验证完整观看 / 中途关闭
let adCloseCb = null
wxBase.createRewardedVideoAd = () => ({
  load: () => Promise.resolve(),
  show: () => Promise.resolve(),
  onLoad() {},
  onError() {},
  onClose(cb) { adCloseCb = cb }
})
const adOn = new AdManager({ rewardedVideo: 'adunit-1234567890abcdef' })
adOn.init()
check('配置合法广告位后可用', adOn.isRewardedVideoAvailable() === true)
const watchEnded = adOn.showRewardedVideoAd()
adCloseCb({ isEnded: true })
check('完整观看 → resolve(true)', (await watchEnded) === true)
const watchQuit = adOn.showRewardedVideoAd()
adCloseCb({ isEnded: false })
check('中途关闭 → resolve(false)', (await watchQuit) === false)

// 广告位不可用（未开通流量主 / 广告位不存在）时平台会回致命错误码：
// 必须自断并通知外部收回入口，否则玩家看到的是「点了没反应」的死按钮
let adErrCb = null
let adDestroyed = 0
wxBase.createRewardedVideoAd = () => ({
  load: () => Promise.resolve(),
  show: () => Promise.resolve(),
  onLoad() {},
  onError(cb) { adErrCb = cb },
  onClose() {},
  destroy() { adDestroyed++ }
})

const adFatal = new AdManager({ rewardedVideo: 'adunit-1234567890abcdef' })
const invalidCalls = []
adFatal.onInvalid = (reason) => invalidCalls.push(reason)
adFatal.init()
check('广告实例创建后默认可用', adFatal.isRewardedVideoAvailable() === true)

adErrCb({ errCode: 1008, errMsg: 'adunit not found' })
check('收到 1008（广告位不存在 / 未开通流量主）→ 永久关闭',
  adFatal.isRewardedVideoAvailable() === false && adFatal.isInvalid() === true)
check('致命错误销毁实例并回调 onInvalid（带原因标签）',
  adDestroyed === 1 && invalidCalls.length === 1 && invalidCalls[0] === 'ad-unit-not-found',
  `destroyed=${adDestroyed} calls=${JSON.stringify(invalidCalls)}`)

adErrCb({ errCode: 1008, errMsg: 'again' })
check('连续回致命错误 → onInvalid 只触发一次（幂等）', invalidCalls.length === 1)
check('永久关闭后 showRewardedVideoAd 直接 resolve(false)',
  (await adFatal.showRewardedVideoAd()) === false)

// 非致命错误不能收回入口：素材没就绪是常态，一次没广告不该让入口永久消失
let adSoftErrCb = null
wxBase.createRewardedVideoAd = () => ({
  load: () => Promise.resolve(),
  show: () => Promise.resolve(),
  onLoad() {},
  onError(cb) { adSoftErrCb = cb },
  onClose() {},
  destroy() {}
})
const adSoft = new AdManager({ rewardedVideo: 'adunit-1234567890abcdef' })
let softInvalid = 0
adSoft.onInvalid = () => { softInvalid++ }
adSoft.init()
adSoftErrCb({ errCode: 1003, errMsg: 'no suitable ad' })
check('非致命错误（1003 无合适素材）保留入口，不回调 onInvalid',
  adSoft.isRewardedVideoAvailable() === true && softInvalid === 0,
  `available=${adSoft.isRewardedVideoAvailable()} invalid=${softInvalid}`)

console.log('\n[15] B3 资源补齐')
const shareImage = path.join(ROOT, 'images/share-image.png')
const bgmFile = path.join(ROOT, 'audio/bgm.wav')
check('images/share-image.png 存在', fs.existsSync(shareImage))
if (fs.existsSync(shareImage)) {
  const buf = fs.readFileSync(shareImage)
  const isPng = buf.slice(1, 4).toString() === 'PNG'
  const w = buf.readUInt32BE(16)
  const h = buf.readUInt32BE(20)
  check(`分享图为合法 PNG（实际 ${w}x${h}，建议 5:4）`,
    isPng && w >= 300 && h >= 300, `${w}x${h}`)
}
check('audio/bgm.wav 存在', fs.existsSync(bgmFile))
if (fs.existsSync(bgmFile)) {
  const size = fs.statSync(bgmFile).size
  check(`bgm.wav 体积合理（${Math.round(size / 1024)}KB）`,
    size > 100 * 1024 && size < 1024 * 1024, `${size}`)
}
// BGM 候选源必须真实存在。
// 曾经把从没提交过的 audio/bgm.mp3 排在首位，结果每次冷启动都固定刷一条
// 「背景音乐加载失败」红字，真机上看着像 bug。
const missingBgm = game.audioManager.bgmSources.filter(
  src => !fs.existsSync(path.join(ROOT, src))
)
check('BGM 候选源全部存在于仓库', missingBgm.length === 0, missingBgm.join(', '))

console.log('\n[16] B4 隐私授权')
check('隐私弹窗已创建', !!game.privacyScene)
let privacyResolved = null
game.privacyScene.show((res) => { privacyResolved = res })
check('隐私弹窗可展示', game.privacyScene.isVisible === true)

// 弹窗展示时触摸必须被吞掉
const menuNow = game.sceneManager.getCurrentScene()
const probe = menuNow.mainButton
probe.isHovered = false
game.touchStartHandler({ touches: [{ clientX: probe.x + probe.width / 2, clientY: probe.y + probe.height / 2 }] })
check('隐私弹窗展示时吞掉菜单按钮触摸', probe.isHovered === false, `${probe.isHovered}`)

game.privacyScene.handleAgree()
check('同意后 resolve({ event: "agree" })',
  privacyResolved && privacyResolved.event === 'agree', JSON.stringify(privacyResolved))
check('同意后弹窗关闭', game.privacyScene.isVisible === false)

game.privacyScene.show((res) => { privacyResolved = res })
game.privacyScene.handleDisagree()
check('拒绝后 resolve({ event: "disagree" })',
  privacyResolved && privacyResolved.event === 'disagree', JSON.stringify(privacyResolved))

game.privacyScene.show(() => {})
let privacyRenderOk = true
try {
  game.render()
} catch (e) {
  privacyRenderOk = false
  console.log('    隐私弹窗渲染异常:', e.message)
}
check('隐私弹窗 render() 正常执行', privacyRenderOk)
game.privacyScene.handleDisagree()

console.log('\n[17] B5 包体排除项')
const projectConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'project.config.json'), 'utf8'))
const ignored = (projectConfig.packOptions && projectConfig.packOptions.ignore) || []
const ignoredValues = ignored.map(i => i.value)
for (const target of ['docs', 'local-preview', 'tools', 'game.md', 'private.wx.key', 'README.md']) {
  check(`已排除 ${target}`, ignoredValues.includes(target), ignoredValues.join(','))
}

console.log('\n[18] C 批次：适配 / 生命周期 / 数值 / 关卡 / 账号')

// ---------- C1 设计稿坐标系 ----------
const layoutMod = await loadModule(path.join(ROOT, 'js/ui/layout.js'))
const { stage, DESIGN_WIDTH, DESIGN_HEIGHT } = layoutMod.namespace

canvas.width = 375
canvas.height = 667
const stageBase = stage()
check('375x667 即设计基准（scale=1、无偏移）',
  stageBase.scale === 1 && stageBase.offsetX === 0 && stageBase.offsetY === 0,
  `scale=${stageBase.scale} off=(${stageBase.offsetX},${stageBase.offsetY})`)

canvas.width = 320
canvas.height = 568
const stageSmall = stage()
check('320x568 等比缩放并在两侧留边（不拉伸变形）',
  stageSmall.scale > 0.8 && stageSmall.scale < 0.9 &&
  stageSmall.offsetX >= 0 &&
  Math.abs(stageSmall.offsetX * 2 + DESIGN_WIDTH * stageSmall.scale - 320) < 0.01,
  `scale=${stageSmall.scale.toFixed(4)} off=(${stageSmall.offsetX.toFixed(1)},${stageSmall.offsetY.toFixed(1)})`)

const designPoint = { clientX: 187.5, clientY: 333.5 }
const projected = stageSmall.project(designPoint.clientX, designPoint.clientY)
const roundTrip = stageSmall.unproject({ clientX: projected.x, clientY: projected.y })
check('触摸反投影可往返（设计坐标 ↔ 真实像素）',
  Math.abs(roundTrip.clientX - designPoint.clientX) < 0.01 &&
  Math.abs(roundTrip.clientY - designPoint.clientY) < 0.01,
  `${roundTrip.clientX},${roundTrip.clientY}`)

// 按钮坐标必须与画布尺寸无关，否则说明还在用 canvas.width 算布局
canvas.width = 375
canvas.height = 667
game.menuScene.relayout()
const menuAt375 = JSON.stringify(game.menuScene.buttons.map(b => [b.x, b.y, b.width, b.height]))
game.pauseScene.relayout()
const pauseAt375 = JSON.stringify(game.pauseScene.buttons.map(b => [b.x, b.y, b.width, b.height]))
canvas.width = 320
canvas.height = 568
game.menuScene.relayout()
const menuAt320 = JSON.stringify(game.menuScene.buttons.map(b => [b.x, b.y, b.width, b.height]))
game.pauseScene.relayout()
const pauseAt320 = JSON.stringify(game.pauseScene.buttons.map(b => [b.x, b.y, b.width, b.height]))
check('菜单按钮坐标与画布尺寸无关（设计稿坐标系生效）', menuAt375 === menuAt320,
  `${menuAt375} vs ${menuAt320}`)
check('暂停面板按钮坐标与画布尺寸无关', pauseAt375 === pauseAt320,
  `${pauseAt375} vs ${pauseAt320}`)

const relayoutMissing = ['menuScene', 'pauseScene', 'resultScene', 'gameOverScene', 'reviveScene', 'privacyScene']
  .filter(key => !game[key] || typeof game[key].relayout !== 'function')
check('六个 UI 场景都实现了 relayout()', relayoutMissing.length === 0, relayoutMissing.join(','))
check('HUD 实现了 relayout()', typeof game.gameHUD.relayout === 'function')

// 重排会重建按钮对象，回调必须还在，否则 resize 后按钮就点不动了
game.resultScene.relayout()
check('result-scene 重排后 onNextLevel / onReplay 回调仍在',
  typeof game.resultScene.onNextLevel === 'function' && typeof game.resultScene.onReplay === 'function')
game.pauseScene.relayout()
check('pause-scene 重排后 onResume / onRestart / onBackToMenu 回调仍在',
  typeof game.pauseScene.onResume === 'function' &&
  typeof game.pauseScene.onRestart === 'function' &&
  typeof game.pauseScene.onBackToMenu === 'function')
game.gameOverScene.setWatchAdVisible(false)
game.gameOverScene.relayout()
check('gameover-scene 重排后保持广告按钮隐藏状态',
  game.gameOverScene.buttons[1].isVisible === false, `${game.gameOverScene.buttons[1].isVisible}`)
game.gameOverScene.setWatchAdVisible(true)
game.privacyScene.relayout()
check('privacy-scene 重复重排不会累积按钮',
  game.privacyScene.buttons.length === 2, `${game.privacyScene.buttons.length}`)

canvas.width = 375
canvas.height = 667
game.computeLayout()

// ---------- C2 前后台与窗口生命周期 ----------
const T0 = clock
game.startTime = T0
game.pausedAccum = 0
game.pauseStartedAt = 0
game.hiddenAt = 0
game.gameState = 'playing'
game.isPaused = false

clock = T0 + 5000
check('对局 5s 后用时 5s', game.getElapsedSeconds() === 5, `${game.getElapsedSeconds()}`)

game.pauseGame()
check('暂停后状态为 paused', game.gameState === 'paused' && game.isPaused === true)
clock = T0 + 15000
check('暂停期间用时冻结在 5s（暂停时长实时扣除）',
  game.getElapsedSeconds() === 5, `${game.getElapsedSeconds()}`)
game.resumeGame()
check('恢复后 15s 处的用时仍为 5s', game.getElapsedSeconds() === 5, `${game.getElapsedSeconds()}`)

// 切后台 30s
game.handleHide()
check('切后台自动暂停对局', game.gameState === 'paused', game.gameState)
// 切后台时平台已接管音频，此时再调 pause() 只会拿到
// operateAudio:fail:access denied（真机调试台一条红字）。只允许改状态。
check('切后台进入音频挂起状态（不操作 InnerAudioContext）',
  game.audioManager.suspended === true, `${game.audioManager.suspended}`)
check('切后台置 bgmWanted=false 供回前台判断', game.audioManager.bgmWanted === false)
clock = T0 + 45000
check('后台 30s 期间用时仍为 5s（不跳变）',
  game.getElapsedSeconds() === 5, `${game.getElapsedSeconds()}`)
game.handleShow()
check('回到前台解除音频挂起并恢复播放意图',
  game.audioManager.suspended === false && game.audioManager.bgmWanted === true,
  `suspended=${game.audioManager.suspended} wanted=${game.audioManager.bgmWanted}`)
check('回到前台后用时仍为 5s', game.getElapsedSeconds() === 5, `${game.getElapsedSeconds()}`)
check('回到前台不自动续玩（等玩家点继续）', game.gameState === 'paused', game.gameState)

game.resumeGame()
clock = T0 + 48000
check('恢复后继续正常计时（5+3=8s）', game.getElapsedSeconds() === 8, `${game.getElapsedSeconds()}`)

// 窗口尺寸变化：棋盘与对象必须一起重算
const PenguinClass = (await loadModule(path.join(ROOT, 'js/runtime/penguin.js'))).namespace.default
const StoneClass = (await loadModule(path.join(ROOT, 'js/runtime/stone.js'))).namespace.default
const TargetClass = (await loadModule(path.join(ROOT, 'js/runtime/target.js'))).namespace.default

canvas.width = 375
canvas.height = 667
game.computeLayout()
const cellBeforeResize = game.cellSize

game.penguin = new PenguinClass({ x: 0, y: 0, size: game.cellSize })
const penguinPixel = game.cellToPixel(1, 1)
game.penguin.x = penguinPixel.x
game.penguin.y = penguinPixel.y
game.stones = [new StoneClass({ x: 0, y: 0, size: game.cellSize })]
const stonePixel = game.cellToPixel(4, 3)
game.stones[0].x = stonePixel.x
game.stones[0].y = stonePixel.y
game.obstacles = []
game.target = new TargetClass({
  x: 0, y: 0, width: game.cellSize * 2, height: game.cellSize, cellSize: game.cellSize
})
const targetPixel = game.cellToPixel(3, 6)
game.target.x = targetPixel.x
game.target.y = targetPixel.y

game.handleResize({ windowWidth: 320, windowHeight: 568 })
check('resize 后画布尺寸同步（320x568）', canvas.width === 320 && canvas.height === 568,
  `${canvas.width}x${canvas.height}`)
check(`resize 后棋盘按新画布重算（${cellBeforeResize} → ${game.cellSize}）`,
  game.cellSize !== cellBeforeResize && game.cellSize >= 28, `${game.cellSize}`)
const penguinCellAfter = game.getCell(game.penguin)
check('resize 后企鹅仍落在原格 (1,1)',
  penguinCellAfter.col === 1 && penguinCellAfter.row === 1, JSON.stringify(penguinCellAfter))
const stoneCellAfter = game.getCell(game.stones[0])
check('resize 后冰块仍落在原格 (4,3)',
  stoneCellAfter.col === 4 && stoneCellAfter.row === 3, JSON.stringify(stoneCellAfter))
check('resize 后对象尺寸跟随新格子',
  game.penguin.width === game.cellSize && game.stones[0].width === game.cellSize,
  `${game.penguin.width}/${game.cellSize}`)
check('resize 后目标区仍是 2x1 格',
  game.target.cols === 2 && game.target.rows === 1, `${game.target.cols}x${game.target.rows}`)
let resizeRenderOk = true
try {
  game.render()
} catch (e) {
  resizeRenderOk = false
  console.log('    resize 后渲染异常:', e.message)
}
check('resize 后 render() 正常执行', resizeRenderOk)

canvas.width = 375
canvas.height = 667
game.computeLayout()
game.relayoutUI()

// ---------- C3 食物经济 ----------
const FoodMod = await loadModule(path.join(ROOT, 'js/utils/food-manager.js'))
const fm = new FoodMod.namespace.default()
const emptyRewards = () => ({ fish: 0, shrimp: 0, squid: 0, goldfish: 0, details: [] })

const r50 = emptyRewards()
fm.applyBonus(r50, 50, 't')
check('50 价值 → 1 金鱼（金鱼档不再被鱿鱼分支吞掉）',
  r50.goldfish === 1 && r50.squid === 0, JSON.stringify(r50))
const r10 = emptyRewards()
fm.applyBonus(r10, 10, 't')
check('10 价值 → 1 鱿鱼', r10.squid === 1 && r10.goldfish === 0, JSON.stringify(r10))
const r3 = emptyRewards()
fm.applyBonus(r3, 3, 't')
check('3 价值 → 1 虾', r3.shrimp === 1, JSON.stringify(r3))
const r1 = emptyRewards()
fm.applyBonus(r1, 1, 't')
check('1 价值 → 1 鱼', r1.fish === 1, JSON.stringify(r1))

fm.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
fm.maxFood = 30
fm.recoveryRate = 1
fm.recoveryInterval = 5
const intervalMs = 5 * 60 * 1000
fm.lastRecoveryTime = Date.now() - (intervalMs + 30 * 1000)
const recovered = fm.checkRecovery()
check('恢复 1 点并保留 30s 余数（不再白丢整周期进度）',
  recovered === 1 && Date.now() - fm.lastRecoveryTime === 30000,
  `recovered=${recovered} rest=${Date.now() - fm.lastRecoveryTime}ms`)

// ---------- G1 关卡体系 ----------
const lm = game.levelManager
const baked = lm.getCampaignSize()
check(`预烘焙关卡不少于 100 关（实际 ${baked}）`, baked >= 100, `${baked}`)

let parOk = true
let parDetail = ''
let optimalMonotonic = true
let prevOptimal = -1
let hasOptimal = true
let stonesOk = true
const boardKeys = new Set()

for (let i = 1; i <= baked; i++) {
  const lv = lm.getLevel(i)
  if (!lv || typeof lv.optimal !== 'number') {
    hasOptimal = false
    break
  }
  // G1：标准步数直接等于最优步数
  if (lv.par !== lv.optimal) {
    parOk = false
    parDetail = `Lv.${i} par=${lv.par} optimal=${lv.optimal}`
  }
  if (lv.optimal < prevOptimal) {
    optimalMonotonic = false
    parDetail = parDetail || `Lv.${i} optimal=${lv.optimal} < ${prevOptimal}`
  }
  if (!lv.stones.length || lv.stones.length > 3) stonesOk = false
  prevOptimal = lv.optimal
  boardKeys.add(JSON.stringify([lv.penguin, lv.stones, lv.target, lv.obstacles]))
}
check('每关都带 optimal 字段', hasOptimal)
check('par === optimal（3 星必须走出最优解）', parOk, parDetail)
check('难度按 optimal 单调递增（无断崖）', optimalMonotonic, parDetail)
check('每关冰块数 1~3（BFS 编码上限）', stonesOk)
check(`${baked} 关盘面互不重复（实际 ${boardKeys.size} 个）`, boardKeys.size === baked, `${boardKeys.size}`)

// 目标格数必须严格等于冰块数。
// 多出来的空格永远填不满，玩家会把它当成 bug（反馈过「3 个目标点只有 2 块冰」）；
// 少格则根本通不了关。
const CELL = 50
const targetCells = (lv) =>
  Math.round(lv.target.width / CELL) * Math.round(lv.target.height / CELL)
const inTargetRect = (lv, s) =>
  s.x >= lv.target.x && s.x < lv.target.x + lv.target.width &&
  s.y >= lv.target.y && s.y < lv.target.y + lv.target.height
let sizeOk = true
let sizeDetail = ''
let startClean = true
let startDetail = ''
for (let i = 1; i <= baked; i++) {
  const lv = lm.getLevel(i)
  if (targetCells(lv) !== lv.stones.length) {
    sizeOk = false
    sizeDetail = sizeDetail || `Lv.${i} 目标 ${targetCells(lv)} 格 / 冰 ${lv.stones.length} 块`
  }
  if (lv.stones.some(s => inTargetRect(lv, s))) {
    startClean = false
    startDetail = startDetail || `Lv.${i} 开局就有冰块压在目标格上`
  }
}
check('目标格数 === 冰块数（不存在填不满的空目标）', sizeOk, sizeDetail)
check('开局没有冰块压在目标格上（目标标记不会被遮住）', startClean, startDetail)

const lv1 = lm.getLevel(1)
const lvLast = lm.getLevel(baked)
check(`第 1 关 optimal=${lv1.optimal}、第 ${baked} 关 optimal=${lvLast.optimal}（难度确实在涨）`,
  lvLast.optimal > lv1.optimal * 3, `${lv1.optimal} → ${lvLast.optimal}`)

// 第 61 关曾经是第 1 关的镜像翻版，这是用户明确要修的回归点
const sigOf = (lv) => JSON.stringify([lv.penguin, lv.stones, lv.target, lv.obstacles])
check('第 61 关不是第 1 关的翻版', sigOf(lm.getLevel(61)) !== sigOf(lv1))

// 烘焙段之后：运行时确定性生成
const beyondNum = baked + 1
const beyond = lm.getLevel(beyondNum)
check(`第 ${beyondNum} 关能运行时生成`, !!beyond && beyond.stones.length > 0)
check(`第 ${beyondNum} 关 par === optimal`, beyond.par === beyond.optimal,
  `${beyond.par} vs ${beyond.optimal}`)
check(`第 ${beyondNum} 关难度不塌回新手区（optimal=${beyond.optimal}）`,
  beyond.optimal >= 20, `${beyond.optimal}`)
check('第 61 关之后仍能继续出关（无上限）', !!lm.getLevel(baked + 50))

// 运行时生成段同样不允许「目标格 ≠ 冰块数」。
// 烘焙段由 fitTargetSize 兜着，运行时走的是另一条路径（generateLevel →
// normalize），必须单独校验，否则只测烘焙段等于漏了一半。
let runtimeSizeOk = true
let runtimeSizeDetail = ''
for (let n = baked + 1; n <= baked + 10; n++) {
  const lv = lm.getLevel(n)
  const cells = Math.round(lv.target.width / CELL) * Math.round(lv.target.height / CELL)
  if (cells !== lv.stones.length) {
    runtimeSizeOk = false
    runtimeSizeDetail = runtimeSizeDetail || `Lv.${n} 目标 ${cells} 格 / 冰 ${lv.stones.length} 块`
  }
  if (lv.stones.some(s => inTargetRect(lv, s))) {
    runtimeSizeOk = false
    runtimeSizeDetail = runtimeSizeDetail || `Lv.${n} 开局冰块压在目标格上`
  }
}
check(`运行时生成段（${baked + 1}~${baked + 10} 关）目标格 === 冰块数`,
  runtimeSizeOk, runtimeSizeDetail)

// seed 只由关卡号派生：换一个实例取同一关，盘面必须完全一致
const LevelManagerClass = lm.constructor
const freshManager = new LevelManagerClass()
check('运行时生成是确定性的（换实例同一关盘面一致）',
  JSON.stringify(freshManager.getLevel(beyondNum)) === JSON.stringify(beyond))

// 兜底：旧包/异常数据里的「目标格 ≠ 冰块数」必须被 normalize 纠正。
// 历史上 dist-weapp 有 40 关是「4 格目标配 3 块冰」，玩家会当成 bug。
const LMMod = await loadModule(path.join(ROOT, 'js/levels/level-manager.js'))
const fitTargetRect = LMMod.namespace.fitTargetRect
const fixedSquare = fitTargetRect({ x: 100, y: 200, width: 100, height: 100 }, 3)
check('目标区兜底：2×2 目标配 3 块冰被纠正成 3 格',
  Math.round(fixedSquare.width / CELL) * Math.round(fixedSquare.height / CELL) === 3,
  `${fixedSquare.width / CELL}x${fixedSquare.height / CELL}`)
const fixedTall = fitTargetRect({ x: 100, y: 200, width: 50, height: 200 }, 3)
check('目标区兜底保持竖排朝向',
  Math.round(fixedTall.width / CELL) === 1 && Math.round(fixedTall.height / CELL) === 3,
  `${fixedTall.width / CELL}x${fixedTall.height / CELL}`)
const fixedEdge = fitTargetRect({ x: 300, y: 400, width: 50, height: 50 }, 3)
check('目标区兜底后不会越出棋盘',
  fixedEdge.x + fixedEdge.width <= 7 * CELL && fixedEdge.y + fixedEdge.height <= 9 * CELL,
  `x=${fixedEdge.x / CELL} w=${fixedEdge.width / CELL}`)

// ---------- C6 排行榜上报口径 ----------
const WechatMod = await loadModule(path.join(ROOT, 'js/utils/wechat-service.js'))
const WechatService = WechatMod.namespace.default
check('computeScore 随关卡单调递增',
  WechatService.computeScore({ level: 1, stars: 0, moves: 99 }) <
  WechatService.computeScore({ level: 2, stars: 0, moves: 99 }))
check('computeScore 随星数单调递增',
  WechatService.computeScore({ level: 1, stars: 0, moves: 99 }) <
  WechatService.computeScore({ level: 1, stars: 3, moves: 99 }))
check('computeScore 随步数单调递减（同关步数越少分越高）',
  WechatService.computeScore({ level: 5, stars: 2, moves: 10 }) >
  WechatService.computeScore({ level: 5, stars: 2, moves: 40 }))

const svc = new WechatService()
svc.init()
svc.reportScore(10, 20, 3)
const rec1 = svc.loadCloudRecord()
svc.reportScore(8, 99, 1)
const rec2 = svc.loadCloudRecord()
check('上报只升不降（低关卡不会覆盖高关卡记录）',
  rec2.level === rec1.level && rec2.stars === rec1.stars && rec2.moves === rec1.moves,
  `${JSON.stringify(rec1)} → ${JSON.stringify(rec2)}`)

// ---------- C8 账号体系轻量化 ----------
check('伪登录场景文件已删除', !fs.existsSync(path.join(ROOT, 'js/ui/login-scene.js')))
check('wechat-service 不再提供 login()', typeof WechatService.prototype.login === 'undefined')
check('wechat-service 不再提供 getUserInfo()', typeof WechatService.prototype.getUserInfo === 'undefined')
check('主菜单不再注册 login 场景', !game.sceneManager.scenes || !game.sceneManager.scenes.login)

// 音效改成左上角第三枚浮标后，不再靠 2×2 按钮的文案表达状态 —— 读浮标自己的标签
game.menuScene.setSoundEnabled(false)
check('音效关闭后浮标写「关」',
  game.menuScene.soundEnabled === false && game.menuScene.getSoundLabel() === '关',
  game.menuScene.getSoundLabel())
game.menuScene.setSoundEnabled(true)
check('音效开启后浮标写「开」',
  game.menuScene.soundEnabled === true && game.menuScene.getSoundLabel() === '开',
  game.menuScene.getSoundLabel())
check('音效浮标排在商城正下方同一竖线（让出 2×2 左上格给选关）',
  game.menuScene.soundRect.x === game.menuScene.shopRect.x &&
  game.menuScene.soundRect.y > game.menuScene.shopRect.y + game.menuScene.shopRect.size &&
  game.menuScene.levelButton === game.menuScene.buttons[1] &&
  game.menuScene.levelButton.text === '选关',
  JSON.stringify(game.menuScene.soundRect))
check('主菜单挂载了分享入口（原「个人中心」位）',
  typeof game.menuScene.onShare === 'function')

// 分享降级策略。
// 真机实测：showShareMenu 返回 ok（右上角「···」→「转发」可用），
// 但 wx.shareAppMessage 返回「小程序违规，不能使用分享功能」。
// 那条系统提示拦不住，所以只能在失败后记住状态，同会话内直接走引导。
{
  const ws = game.wechatService
  const modalCalls = []
  const origShowModal = wx.showModal
  const origShareApi = wx.shareAppMessage
  wx.showModal = (opts) => { modalCalls.push(opts) }

  ws.shareBlocked = false
  ws.shareMenuAvailable = true

  wx.shareAppMessage = (opts) => {
    if (opts && typeof opts.fail === 'function') {
      opts.fail({ errMsg: 'shareAppMessage:fail 小程序违规，不能使用分享功能' })
    }
  }
  ws.share()
  check('直连分享被拒后置 shareBlocked 并弹引导',
    ws.shareBlocked === true && modalCalls.length === 1,
    `blocked=${ws.shareBlocked} modal=${modalCalls.length}`)
  check('引导文案指出右上角「转发」仍可用',
    !!modalCalls[0] && modalCalls[0].content.indexOf('转发') >= 0,
    modalCalls[0] && modalCalls[0].content)

  // 第二次点分享：不该再去撞那条系统提示
  let apiCalls = 0
  wx.shareAppMessage = () => { apiCalls++ }
  modalCalls.length = 0
  ws.share()
  check('封禁后不再重复调用 shareAppMessage（避免反复弹违规提示）',
    apiCalls === 0 && modalCalls.length === 1,
    `api=${apiCalls} modal=${modalCalls.length}`)

  // 菜单也不可用时，文案要落到「账号侧限制」
  ws.shareMenuAvailable = false
  modalCalls.length = 0
  ws.share()
  check('菜单不可用时引导说明账号侧限制',
    !!modalCalls[0] && modalCalls[0].content.indexOf('认证') >= 0,
    modalCalls[0] && modalCalls[0].content)

  wx.showModal = origShowModal
  wx.shareAppMessage = origShareApi
  ws.shareBlocked = false
  ws.shareMenuAvailable = false
}

console.log('\n[19] D 批次：工程化清理')

// 收集全部源码，用于静态检查
function collectSources() {
  const files = [path.join(ROOT, 'game.js')]
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) files.push(full)
    }
  }
  walk(path.join(ROOT, 'js'))
  return files.map(file => ({ file, src: fs.readFileSync(file, 'utf8') }))
}
const allSources = collectSources()

// ---------- D1 死代码清理 ----------
const removedFiles = [
  'js/physics/physics.js',
  'js/physics/collision.js',
  'js/base/pool.js',
  'js/ui/level-select-scene.js',
  'open-data/index.html'
]
const stillThere = removedFiles.filter(rel => fs.existsSync(path.join(ROOT, rel)))
check('五个死代码文件已删除', stillThere.length === 0, stillThere.join(','))

const danglingImports = allSources.filter(({ src }) =>
  /from\s+['"][^'"]*(?:\/physics|base\/pool|level-select-scene)['"]/.test(src))
check('没有 import 指向已删模块', danglingImports.length === 0,
  danglingImports.map(s => path.basename(s.file)).join(','))

// ---------- D2 星级口径统一 ----------
const ScoreClass = (await loadModule(path.join(ROOT, 'js/utils/score.js'))).namespace
const { calcStars } = ScoreClass
check('步数 = par → 3 星', calcStars(16, 16) === 3, `${calcStars(16, 16)}`)
check('步数 = par×1.5 → 2 星', calcStars(24, 16) === 2, `${calcStars(24, 16)}`)
check('步数 > par×1.5 → 1 星', calcStars(25, 16) === 1, `${calcStars(25, 16)}`)
check('少于 par 仍是 3 星', calcStars(13, 16) === 3, `${calcStars(13, 16)}`)
const invalidStars = [calcStars(5, NaN), calcStars(5, undefined), calcStars(5, 0), calcStars(NaN, 10)]
check('非法参数不产生 NaN，仍返回 1~3 的整数星级',
  invalidStars.every(v => Number.isInteger(v) && v >= 1 && v <= 3),
  invalidStars.join(','))

const starDuplicates = allSources.filter(({ src }) => /TWO_STAR_RATIO|par\s*\*\s*1\.5/.test(src))
check('星级阈值只在 score.js 定义（D2）',
  starDuplicates.length === 1 && starDuplicates[0].file.endsWith('score.js'),
  starDuplicates.map(s => path.basename(s.file)).join(','))

// ---------- D3 错误兜底与热更新 ----------
check('已实现全局错误兜底', typeof game.initErrorHandler === 'function')
check('已实现热更新检查', typeof game.initUpdateManager === 'function')
check('错误自动复位有一次性开关（errorRecovered）', 'errorRecovered' in game,
  `${game.errorRecovered}`)
check('注册了 wx.onError', /wx\.onError\s*\(/.test(fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')))
check('注册了 wx.onUnhandledRejection',
  /wx\.onUnhandledRejection\s*\(/.test(fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')))
check('注册了 wx.getUpdateManager',
  /wx\.getUpdateManager\s*\(/.test(fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')))

// ---------- D5 仓库配置 ----------
const gitignorePath = path.join(ROOT, '.gitignore')
check('.gitignore 已创建', fs.existsSync(gitignorePath))
if (fs.existsSync(gitignorePath)) {
  const gitignore = fs.readFileSync(gitignorePath, 'utf8')
  const ignoreLines = gitignore.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))

  check('.gitignore 排除了 project.private.config.json',
    ignoreLines.includes('project.private.config.json'), ignoreLines.join(' '))
  check('.gitignore 排除了 .workbuddy-ai/ 与 node_modules/',
    ignoreLines.includes('.workbuddy-ai/') && ignoreLines.includes('node_modules/'))

  const wronglyIgnored = ['docs', 'docs/', 'tools', 'tools/', 'local-preview', 'local-preview/']
    .filter(name => ignoreLines.includes(name))
  check('.gitignore 没有误排除 docs / tools / local-preview', wronglyIgnored.length === 0,
    wronglyIgnored.join(','))
}

const privateConfigPath = path.join(ROOT, 'project.private.config.json')
if (fs.existsSync(privateConfigPath)) {
  const privateConfig = JSON.parse(fs.readFileSync(privateConfigPath, 'utf8'))
  check(`libVersion 与私有配置一致（${projectConfig.libVersion}）`,
    projectConfig.libVersion === privateConfig.libVersion,
    `${projectConfig.libVersion} vs ${privateConfig.libVersion}`)
}
check('包体排除项不再包含已删除的 open-data/index.html',
  !ignoredValues.includes('open-data/index.html'), ignoredValues.join(','))

// ---------- D6 滑动阈值 ----------
const freshPenguin = new PenguinClass({ x: 0, y: 0, size: 50 })

freshPenguin.handleTouchStart({ clientX: 100, clientY: 100 })
freshPenguin.handleTouchMove({ clientX: 108, clientY: 104 })
check('8px 手指抖动不算滑动（阈值 24px）', freshPenguin.handleTouchEnd() === null)

freshPenguin.handleTouchStart({ clientX: 100, clientY: 100 })
freshPenguin.handleTouchMove({ clientX: 140, clientY: 100 })
check('40px 右滑 → right', freshPenguin.handleTouchEnd() === 'right')

freshPenguin.handleTouchStart({ clientX: 100, clientY: 100 })
freshPenguin.handleTouchMove({ clientX: 100, clientY: 40 })
check('60px 上滑 → up', freshPenguin.handleTouchEnd() === 'up')

// 方向锁定：先右后上，仍取首次判定的方向
freshPenguin.handleTouchStart({ clientX: 100, clientY: 100 })
freshPenguin.handleTouchMove({ clientX: 140, clientY: 100 })
freshPenguin.handleTouchMove({ clientX: 140, clientY: 20 })
check('方向一旦判定就锁定（先右后上仍为 right）',
  freshPenguin.handleTouchEnd() === 'right')

freshPenguin.handleTouchStart({ clientX: 100, clientY: 100 })
freshPenguin.handleTouchEnd()
check('纯点击不产生移动', freshPenguin.handleTouchEnd() === null)

// ---------- D8 企鹅情绪状态机 ----------
freshPenguin.resetMood()
check('企鹅默认情绪为 idle', freshPenguin.getMood() === 'idle', freshPenguin.getMood())

freshPenguin.setMood('happy')
check('setMood(happy) 立即生效', freshPenguin.getMood() === 'happy', freshPenguin.getMood())
clock += 1300
check('happy 1.2 秒后自动回落到 idle', freshPenguin.getMood() === 'idle', freshPenguin.getMood())

freshPenguin.setMood('sad')
clock += 60 * 1000
check('sad 不会自动回落（常驻到复活 / 重开）',
  freshPenguin.getMood() === 'sad', freshPenguin.getMood())

freshPenguin.resetMood()
check('resetMood 复位为 idle', freshPenguin.getMood() === 'idle', freshPenguin.getMood())

// ---------- D8 企鹅绘制：所有姿态 / 道具 / 情绪都能画 ----------
const ThemeMod = await loadModule(path.join(ROOT, 'js/ui/theme.js'))
const { drawPenguin } = ThemeMod.namespace
check('theme.js 导出 drawPenguin', typeof drawPenguin === 'function')

const PENGUIN_POSES = ['stand', 'wave', 'cheer', 'slide', 'peek', 'hold', 'sleep']
const PENGUIN_PROPS = ['trophy', 'medal', 'crown', 'fish', 'star', 'snowflake',
  'lightning', 'heart', 'target', 'bubbles', 'zzz', 'confetti', null]
const PENGUIN_MOODS = ['idle', 'happy', 'sad']
let penguinDrawOk = true
let penguinDrawError = ''
try {
  PENGUIN_POSES.forEach(pose => {
    PENGUIN_PROPS.forEach(prop => {
      PENGUIN_MOODS.forEach(mood => {
        drawPenguin(makeCtx(), 100, 100, 1.5, { pose, prop, mood })
      })
    })
  })
} catch (e) {
  penguinDrawOk = false
  penguinDrawError = e.message
}
check('7 姿态 × 13 道具 × 3 情绪全部可绘制', penguinDrawOk, penguinDrawError)
check('旧的 sad:true 仍等价于 mood:sad',
  (() => { try { drawPenguin(makeCtx(), 100, 100, 1, { sad: true }); return true } catch (e) { return false } })())

// ---------- D9 成就详情弹层：布局必须和设计稿一致 ----------
const AchievementSceneMod = await loadModule(path.join(ROOT, 'js/ui/achievement-scene.js'))
const AchievementScene = AchievementSceneMod.namespace.default

/** 记录 fillText 的 ctx（makeCtx 是 Proxy，这里包一层把文字调用存下来） */
function makeTextRecorder() {
  const calls = []
  const state = {}
  const ctx = new Proxy(state, {
    get(target, key) {
      if (key === 'measureText') return (text) => ({ width: String(text).length * 8 })
      if (key === 'createLinearGradient' || key === 'createRadialGradient') {
        return () => ({ addColorStop() {} })
      }
      if (key === 'fillText') return (text, x, y) => calls.push({ text: String(text), x, y })
      if (key in target) return target[key]
      return () => {}
    },
    set(target, key, value) {
      target[key] = value
      return true
    }
  })
  return { ctx, calls }
}

const stubAchievement = {
  id: 'first_win',
  name: '初出茅庐',
  description: '首次通关任意关卡',
  icon: '🏆',
  pose: 'cheer',
  prop: 'trophy',
  quote: '第一块冰，稳稳落进洞里啦！',
  reward: { fish: 3 },
  unlocked: true
}
// 第二项只用来验证「弹层打开时列表不渲染」
const stubSecond = {
  id: 'win_10', name: '小有所成', description: '首通 10 个关卡',
  icon: '🎖️', pose: 'wave', prop: 'medal', quote: '稳了。',
  reward: { shrimp: 2 }, unlocked: true
}
const stubManager = {
  getAllAchievements: () => [stubAchievement, stubSecond],
  getProgress: () => ({ unlocked: 2, total: 2, percentage: 100 })
}

const popupScene = new AchievementScene(stubManager, () => {})
popupScene.show()
popupScene.expandedId = 'first_win'
popupScene.popupOpenedAt = clock - 1000
const recorder = makeTextRecorder()
popupScene.render(recorder.ctx)
const popupTexts = recorder.calls
const popupRect = popupScene.popupRect

check('详情卡宽度 = 320（375 屏）',
  !!popupRect && Math.round(popupRect.width) === 320,
  popupRect ? String(Math.round(popupRect.width)) : 'missing')
check('详情卡高宽比对齐设计稿 322×441',
  !!popupRect && Math.abs(popupRect.height / popupRect.width - 1.366) < 0.01,
  popupRect ? (popupRect.height / popupRect.width).toFixed(3) : 'missing')

const iconCall = popupTexts.find(item => item.text === '🏆')
const nameCall = popupTexts.find(item => item.text === '初出茅庐')
check('图标与名称在同一行（设计稿是一行「图标 + 名称」）',
  !!iconCall && !!nameCall && Math.abs(iconCall.y - nameCall.y) < 0.5,
  iconCall && nameCall ? `${iconCall.y} vs ${nameCall.y}` : 'missing')
check('图标在名称左侧', !!iconCall && !!nameCall && iconCall.x < nameCall.x)

const subCall = popupTexts.find(item => item.text === '首次通关任意关卡')
const bandBottom = popupRect.y + Math.round(popupRect.width * 0.266)
check('解锁条件留在顶部色带里（不再掉到卡片下部）',
  !!subCall && subCall.y < bandBottom,
  subCall ? `${subCall.y} < ${bandBottom}` : 'missing')

const quoteCall = popupTexts.find(item => item.text.indexOf('第一块冰') !== -1)
check('一句话带书名号', !!quoteCall && /^「.*」$/.test(quoteCall.text),
  quoteCall ? quoteCall.text : 'missing')

const unlockedChip = popupTexts.find(item => item.text === '✓ 已解锁')
const rewardChip = popupTexts.find(item => /^奖励 3/.test(item.text))
check('底部两个标签都存在', !!unlockedChip && !!rewardChip)
check('两个标签不重叠', !!unlockedChip && !!rewardChip && unlockedChip.x < rewardChip.x)

check('弹层打开时列表不渲染（背后不留被压暗的卡片）',
  !popupTexts.some(item => item.text === '小有所成'),
  popupTexts.map(item => item.text).join('|'))
check('弹层打开时页面级元素（标题 / 关闭按钮）一起隐藏',
  !popupTexts.some(item => item.text === '成就' || item.text === '✕'))

const achievementSceneSrc = allSources.find(({ file }) => file.endsWith('achievement-scene.js'))

// 右上角 ✕：命中判定必须真的能关掉弹层
const closeCenter = popupScene.getCloseCenter(popupRect)
popupScene.expandedId = 'first_win'
popupScene.handlePopupTap({ clientX: closeCenter.x, clientY: closeCenter.y })
check('点右上角 ✕ 关闭弹层', popupScene.expandedId === null, String(popupScene.expandedId))

popupScene.expandedId = 'first_win'
popupScene.handlePopupTap({
  clientX: popupRect.x + popupRect.width / 2,
  clientY: popupRect.y + popupRect.height / 2
})
check('点卡片中间不关闭', popupScene.expandedId === 'first_win', String(popupScene.expandedId))

popupScene.expandedId = 'first_win'
popupScene.handlePopupTap({ clientX: popupRect.x - 20, clientY: popupRect.y - 20 })
check('点卡片外面关闭', popupScene.expandedId === null, String(popupScene.expandedId))

check('✕ 是白色半透明圆底 + 深紫叉（白底白叉等于没画）',
  !!achievementSceneSrc &&
  /rgba\(255, 255, 255, 0\.9\)/.test(achievementSceneSrc.src) &&
  /strokeStyle = COLORS\.lavenderDeep/.test(achievementSceneSrc.src))

const themeSrcForInk = allSources.find(({ file }) => file.endsWith('theme.js'))
check('奖励标签用深金色文字（黄底配黄字对比度只有 1.9:1）',
  !!themeSrcForInk && /yellowInk: '#B98A12'/.test(themeSrcForInk.src))

// 列表命中：点卡片任意位置都必须是这张卡（不能串到上一项）
popupScene.expandedId = null
const listRecorder = makeTextRecorder()
popupScene.render(listRecorder.ctx)
check('列表渲染后每张卡都建立了命中区',
  popupScene.cardRects.length === stubManager.getAllAchievements().length,
  String(popupScene.cardRects.length))

let cardHitOk = true
let cardHitDetail = ''
popupScene.cardRects.forEach((rect, index) => {
  const points = [
    [rect.x + 2, rect.y + 2],
    [rect.x + rect.width - 2, rect.y + 2],
    [rect.x + 2, rect.y + rect.height - 2],
    [rect.x + rect.width - 2, rect.y + rect.height - 2],
    [rect.x + rect.width / 2, rect.y + rect.height / 2]
  ]
  points.forEach(([px, py]) => {
    const hit = popupScene.getCardAt(px, py)
    const expected = stubManager.getAllAchievements()[index]
    if (!hit || hit.id !== expected.id) {
      cardHitOk = false
      cardHitDetail = `第 ${index + 1} 项 (${Math.round(px)},${Math.round(py)}) 命中 ${hit ? hit.id : 'null'}`
    }
  })
})
check('点卡片任意位置都命中它自己（四角 + 中心）', cardHitOk, cardHitDetail)

// 每个姿态的企鹅都不能压到顶部色带或下面那句话。
// peek 会把整体 drop +15 且冰台画到 y=40，3.5 倍缩放下底边到 penguinY+140 = 379，
// 正好盖住 quoteY=362 的「掉下去一次，爬上来更稳。」（用户报的「企鹅遮住下面的字」）
const ALL_POSES = ['stand', 'wave', 'cheer', 'slide', 'peek', 'hold', 'sleep']
const bandBottomRef = Math.round(320 * 0.266)
const QUOTE_Y_REF = 362
let poseOk = true
let poseDetail = ''
ALL_POSES.forEach((pose) => {
  const span = popupScene.getPenguinSpan(pose)
  if (span.top < bandBottomRef + 8 || span.bottom > QUOTE_Y_REF - 12) {
    poseOk = false
    poseDetail += `${pose} ${span.top.toFixed(1)}~${span.bottom.toFixed(1)} | `
  }
})
check(`所有姿态的企鹅都不压色带 / 不压一句话（${ALL_POSES.length} 种）`, poseOk, poseDetail)

// 这个场景的 render() 不调用 stage().apply()，触摸就不能 unproject，
// 否则高屏（offsetY ≠ 0）上会整体偏上、点第 3 项弹第 2 项。
const sceneCode = achievementSceneSrc.src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
check('成就场景的渲染与触摸坐标系成对（不能一边 stage 一边不 stage）',
  /stage\(\)\.apply\(/.test(sceneCode) === /stage\(\)\.unproject\(/.test(sceneCode))
check('peek 姿态在卡片里单独上移（冰台会压到一句话）',
  /POSE_FIT\[pose\]/.test(sceneCode) && /peek:\s*\{\s*offsetY/.test(sceneCode))

// F4：成就页背景换成首页那套海洋 + 海草，不再铺一整块奶油白面板
check('成就页不再铺奶油白大底，改用共享海洋背景',
  /drawOceanCached\s*\(/.test(sceneCode) && !/rgba\(255, 252, 246/.test(sceneCode))
check('成就页顶部标题是「成就」（不是「成就系统」）',
  listRecorder.calls.some(item => item.text === '成就'),
  listRecorder.calls.map(item => item.text).join('|'))

// 顶部留白必须和对局 HUD / 排行榜同一口径，否则两个二级页面切来切去会上下跳
canvas.width = 375
canvas.height = 667
game.computeLayout()
popupScene.relayout()
check(`成就页标题胶囊对齐对局 HUD 顶部（${popupScene.titlePanel.y} / ${game.hudPanelY}）`,
  popupScene.titlePanel.y === game.hudPanelY,
  `${popupScene.titlePanel.y} vs ${game.hudPanelY}`)
check('成就页列表起点在进度条下方，不会压住标题',
  popupScene.listTop > popupScene.barY + 18,
  `listTop=${popupScene.listTop} barY=${popupScene.barY}`)

// 结算页标题去掉感叹号
const resultSrc = allSources.find(({ file }) => file.endsWith('result-scene.js'))
check('结算标题是「通关成功」，不带感叹号',
  !!resultSrc && /drawStickerText\(ctx, '通关成功'/.test(resultSrc.src) &&
  resultSrc.src.indexOf("'通关成功！'") === -1)

// ---------- D7 静态层缓存与 shadowBlur ----------
const shadowBlurHits = allSources.filter(({ src }) => /\.shadowBlur\s*=/.test(src))
check('源码中不再有 shadowBlur（D7）', shadowBlurHits.length === 0,
  shadowBlurHits.map(s => path.basename(s.file)).join(','))

const backgroundSrc = allSources.find(({ file }) => file.endsWith('background.js'))
check('背景使用离屏层缓存', !!backgroundSrc &&
  /LayerCache/.test(backgroundSrc.src) &&
  /boardLayer/.test(backgroundSrc.src) &&
  /drawOceanCached\s*\(/.test(backgroundSrc.src))

const themeCacheSrc = allSources.find(({ file }) => file.endsWith('theme.js'))
check('海洋静态层由 theme.js 统一缓存（三个界面共用一张离屏画布）',
  !!themeCacheSrc &&
  /export function drawOceanCached/.test(themeCacheSrc.src) &&
  /const oceanLayer = new LayerCache/.test(themeCacheSrc.src))

const oceanConsumers = ['menu-scene.js', 'rank-scene.js', 'achievement-scene.js', 'background.js']
  .map((name) => allSources.find(({ file }) => file.endsWith(name)))
check('菜单 / 排行榜 / 成就 / 对局都走共享海洋缓存，且不再各建一张',
  oceanConsumers.every((item) => item &&
    /drawOceanCached\s*\(/.test(item.src) &&
    !/new LayerCache\('(menu|rank)?-?ocean'\)/.test(item.src)))
check('棋盘静态部分已抽成独立方法',
  !!backgroundSrc && /drawBoardStatic\s*\(/.test(backgroundSrc.src))

const themeSrc = allSources.find(({ file }) => file.endsWith('theme.js'))
check('海洋背景已拆成静态层 / 动态层',
  !!themeSrc && /export function drawOceanBase/.test(themeSrc.src) &&
  /export function drawOceanMotion/.test(themeSrc.src))

const LayerCacheClass = (await loadModule(path.join(ROOT, 'js/utils/layer-cache.js'))).namespace.default
const cacheProbe = new LayerCacheClass('probe')
let drawCount = 0
const drawOnce = () => { drawCount++ }
let cacheOk = true
try {
  cacheProbe.render(makeCtx(), 'probe-key', 120, 90, drawOnce)
  cacheProbe.render(makeCtx(), 'probe-key', 120, 90, drawOnce)
  cacheProbe.render(makeCtx(), 'probe-key', 120, 90, drawOnce)
} catch (e) {
  cacheOk = false
  console.log('    LayerCache 异常:', e.message)
}
check('LayerCache 同 key 只绘制一次', cacheOk && drawCount === 1, `drawCount=${drawCount}`)

try {
  cacheProbe.render(makeCtx(), 'probe-key-2', 120, 90, drawOnce)
} catch (e) {
  cacheOk = false
}
check('LayerCache key 变化触发重建', cacheOk && drawCount === 2, `drawCount=${drawCount}`)

try {
  cacheProbe.render(makeCtx(), 'probe-key-2', 120, 90, drawOnce)
} catch (e) {
  cacheOk = false
}
check('LayerCache 尺寸不变时不重建', cacheOk && drawCount === 2, `drawCount=${drawCount}`)

// 真机准备：iOS 静音键不应让游戏彻底没声音
const audioSrc = allSources.find(({ file }) => file.endsWith('audio-manager.js'))
check('音频实例统一关闭 iOS 静音键影响（obeyMuteSwitch）',
  !!audioSrc &&
  /obeyMuteSwitch\s*=\s*false/.test(audioSrc.src) &&
  // 两处创建都应走 createAudio，不允许再裸调 createInnerAudioContext
  (audioSrc.src.match(/wx\.createInnerAudioContext\(\)/g) || []).length === 1)

// ---------- 真机启动引导（E1：小游戏没有全局 canvas） ----------
console.log('\n[20] 真机启动引导（小游戏上屏画布）')

const envPath = path.join(ROOT, 'js/env.js')
const envExists = fs.existsSync(envPath)
check('js/env.js 存在（负责创建上屏画布）', envExists)

const envSrc = envExists ? fs.readFileSync(envPath, 'utf8') : ''

check('env.js 调用 wx.createCanvas() 创建上屏画布',
  !!envSrc && /wx\.createCanvas\s*\(/.test(envSrc))

check('env.js 优先复用已有画布（避免 H5 画到离屏画布上）',
  !!envSrc && /isCanvasLike\(globalObjects\[i\]\.canvas\)/.test(envSrc))

check('env.js 把画布挂回全局对象（裸 canvas 才能被 js/ui/* 读到）',
  !!envSrc && /\.canvas\s*=\s*screenCanvas/.test(envSrc))

const gameSource = fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')
const importSpecs = [...gameSource.matchAll(
  /^import\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map(m => m[1])

check('game.js 的第一个 import 就是环境引导（保证最先执行）',
  importSpecs[0] === './js/env', `实际：${importSpecs[0] || '(空)'}`)

check('game.js 的绘图上下文取自 screenCanvas，不再裸读全局 canvas',
  /this\.ctx\s*=\s*screenCanvas\.getContext\('2d'\)/.test(gameSource))

check('game.js 对画布缺失有显式兜底（不再直接抛 ReferenceError）',
  /if\s*\(!screenCanvas\)/.test(gameSource))

// 统计仍依赖全局 canvas 的模块，确认它们都在 env.js 之后才会执行
const bareCanvasFiles = allSources
  .filter(({ src }) => /(^|[^.\w'"\/])canvas\.(width|height)\b/m.test(src))
  .map(({ file }) => path.relative(ROOT, file).replace(/\\/g, '/'))

check('存在依赖全局 canvas 的模块时，入口必须先建立全局画布',
  bareCanvasFiles.length === 0 || (envExists && importSpecs[0] === './js/env'),
  bareCanvasFiles.join(','))

// 关键回归：env.js 必须复用传入的画布，而不是自己另建一张
// （否则 H5 里会把游戏画到一张不在页面上的离屏画布上，同样是黑屏）
check('全局 canvas 仍是原画布（env.js 没有另建离屏画布）',
  context.canvas === canvas)

check('游戏实例拿到了可用的 2D 上下文',
  !!game && !!game.ctx)

// ---------- 高清渲染（E2：设备像素比） ----------
console.log('\n[21] 高清渲染（设备像素比）')

check('env.js 读取 pixelRatio 并限制上限',
  /pixelRatio/.test(envSrc) && /MAX_DPR/.test(envSrc))

check('env.js 按 dpr 放大上屏画布后备缓冲',
  /Math\.round\(metrics\.width \* DPR\)/.test(envSrc) &&
  /Math\.round\(metrics\.height \* DPR\)/.test(envSrc))

check('env.js 导出 viewport()（逻辑尺寸，与旧 canvas.width 等价）',
  /export function viewport/.test(envSrc) && /screenCanvas\.width \/ dpr/.test(envSrc))

check('game.js 每帧重置基准变换为 dpr（逻辑坐标 → 设备像素）',
  /setTransform\(DPR,\s*0,\s*0,\s*DPR,\s*0,\s*0\)/.test(gameSource))

const layerSrc = allSources.find(({ file }) => file.endsWith('layer-cache.js'))
check('离屏层按设备像素分配（否则背景被拉伸 dpr 倍）',
  !!layerSrc &&
  /Math\.round\(width \* dpr\)/.test(layerSrc.src) &&
  /setTransform\(dpr,\s*0,\s*0,\s*dpr,\s*0,\s*0\)/.test(layerSrc.src))

// UI / 运行时模块一律用 viewport() 的逻辑尺寸做布局。
// game.js 例外：getCanvasRatio / handleResize 本来就要按物理像素算。
const bareCanvasReaders = allSources
  .filter(({ file }) => /[\\/]js[\\/](ui|runtime)[\\/]/.test(file))
  .filter(({ src }) => /(^|[^.\w])canvas\.(width|height)/m.test(src))
  .map(({ file }) => path.relative(ROOT, file).replace(/\\/g, '/'))

check('js/ui 与 js/runtime 没有裸 canvas.width / canvas.height',
  bareCanvasReaders.length === 0, bareCanvasReaders.join(','))

// game.js 里只允许 getCanvasRatio（1 处读）与 handleResize（1 处比较 + 2 处赋值）
const gameNoComments = gameSource
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
const gameBareCanvas = (gameNoComments.match(/(^|[^.\w])canvas\.(width|height)/g) || []).length
check('game.js 的裸 canvas 读写仅限 resize / ratio',
  gameBareCanvas <= 5, `实际 ${gameBareCanvas} 处`)

const openDataSrc = fs.readFileSync(path.join(ROOT, 'open-data/index.js'), 'utf8')
// 真机上出过「排行榜整体放大 2 倍、右边被裁掉」：开放数据域按自己的
// getSystemInfoSync().pixelRatio 定画布尺寸，和主域算出来的 dpr 不一致。
// 现在尺寸与缩放一律以主域下发的 view 为准，并按实际像素尺寸反推缩放比。
check('共享画布尺寸以主域下发的 view 为准（不信本域的 pixelRatio）',
  /setupCanvas\(data\.view\.width, data\.view\.height, data\.view\.dpr\)/.test(openDataSrc) &&
  !/sharedCanvas\.width = Math\.round\(screenWidth/.test(openDataSrc))
check('共享画布缩放按实际像素反推（平台忽略赋值时也不会画歪）',
  /const scaleX = \(sharedCanvas\.width \|\| wantWidth\) \/ logicalWidth/.test(openDataSrc) &&
  /ctx\.setTransform\(scaleX, 0, 0, scaleY, 0, 0\)/.test(openDataSrc))
check('主域把 viewport 的逻辑尺寸与 dpr 一并下发',
  /view: \{ width: vp\.width, height: vp\.height, dpr: vp\.dpr \}/.test(
    fs.readFileSync(path.join(ROOT, 'js/ui/rank-scene.js'), 'utf8')))

// ---------- F 批次：奖励瘦身 / 成就门槛 / 退一步 / 底部按钮 ----------
console.log('\n[22] 奖励与成就重做（F1 / F2）')

check('基础奖励按难度：medium=1 / hard=2 / expert=3',
  fm.getBaseReward('medium') === 1 && fm.getBaseReward('hard') === 2 && fm.getBaseReward('expert') === 3,
  `${fm.getBaseReward('medium')}/${fm.getBaseReward('hard')}/${fm.getBaseReward('expert')}`)

check('速度奖励只给 0 或 1（不再有金鱼 / 鱿鱼档）',
  fm.getTimeBonus(10, 40) === 1 &&
  fm.getTimeBonus(40 * 2.2, 40) === 1 &&
  fm.getTimeBonus(40 * 2.2 + 1, 40) === 0 &&
  fm.getTimeBonus(9999, 40) === 0,
  `边界=${fm.getTimeBonus(88, 40)}/${fm.getTimeBonus(89, 40)}`)

fm.consecutiveWins = 50
check('连击 50 次也只给 3（1🦐），不再发金鱼', fm.getConsecutiveBonus() === 3, `${fm.getConsecutiveBonus()}`)
fm.consecutiveWins = 0

const fmRepeat = new FoodMod.namespace.default()
fmRepeat.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
const repeatReward = fmRepeat.calculateRewards(10, 30, 40, 999, {
  difficulty: 'hard', firstClear: false, firstThreeStar: false
})
check('重刷一关（无首通 / 无速度 / 无连击）只给基础 2🐟',
  repeatReward.fish === 2 && repeatReward.total === 2, JSON.stringify(repeatReward.details))

const firstReward = fmRepeat.calculateRewards(10, 40, 40, 88, {
  difficulty: 'hard', firstClear: true, firstThreeStar: true
})
check('首通 + 三星首通 + 速度 = 4🐟 + 1🦐（价值 7）',
  firstReward.fish === 4 && firstReward.shrimp === 1 && firstReward.total === 7,
  JSON.stringify(firstReward.details))

const fmCap = new FoodMod.namespace.default()
fmCap.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
fmCap.maxFood = 30
fmCap.addFish(100)
const capHit = fmCap.getTotalFood()
fmCap.addFish(1)
check('addFood 受 maxFood 上限约束（满仓后不再入账）',
  capHit === 30 && fmCap.getTotalFood() === 30, `${capHit} → ${fmCap.getTotalFood()}`)

const AchMod = await loadModule(path.join(ROOT, 'js/utils/achievement-manager.js'))
const am = new AchMod.namespace.default()
am.resetData()
am.recordWin({ level: 1, stars: 3, moves: 13, par: 16, time: 40, firstClear: true })
check('通关 1 关不会解锁「首通全部 60 关」', !am.unlockedAchievements.includes('win_100'),
  am.unlockedAchievements.join(','))

am.recordWin({ level: 1, stars: 3, moves: 13, par: 16, time: 40, firstClear: false })
check('重刷同一关不增加首通数', am.stats.uniqueWins === 1, `${am.stats.uniqueWins}`)
check('重刷同一关不重复累加星星', am.stats.totalStars === 3, `${am.stats.totalStars}`)

am.recordWin({ level: 2, stars: 3, moves: 10, par: 16, time: 40, firstClear: true })
check('3 星但步数 < par 不算「精准操作」', !am.unlockedAchievements.includes('perfect_moves'),
  am.unlockedAchievements.join(','))

am.recordWin({ level: 3, stars: 3, moves: 16, par: 16, time: 40, firstClear: true })
check('步数正好等于 par 才解锁「精准操作」', am.unlockedAchievements.includes('perfect_moves'),
  am.unlockedAchievements.join(','))

// 成就改版：19 → 15，删掉 4 个星级成就
const allAch = am.getAllAchievements()
check('成就总数为 15（已删掉 4 个星级成就）', allAch.length === 15, `${allAch.length}`)
const removedAchIds = ['star_10', 'star_50', 'star_100', 'all_3star']
check('4 个已下线成就不在定义里',
  removedAchIds.every(id => !allAch.some(item => item.id === id)),
  allAch.map(item => item.id).join(','))
check('每个成就都配了 pose / prop / quote（成就卡造型用）',
  allAch.every(item => typeof item.pose === 'string' && item.pose &&
    typeof item.quote === 'string' && item.quote &&
    (item.prop === null || typeof item.prop === 'string')),
  allAch.filter(item => !item.pose || !item.quote).map(item => item.id).join(','))
check('15 个成就的造型组合互不重复',
  new Set(allAch.map(item => item.pose + '|' + item.prop)).size === allAch.length,
  allAch.map(item => item.pose + '|' + item.prop).join(','))

am.recordWin({ level: 4, stars: 3, moves: 20, par: 16, time: 40, firstClear: true, undoUsed: true })
check('用过「退一步」的关卡不计入精准步数',
  am.stats.perfectMoves === 1, `${am.stats.perfectMoves}`)

// 老存档里残留已删成就 id 时，进度不能虚高
am.unlockedAchievements = ['star_10', 'star_50', 'star_100', 'all_3star', 'first_win']
const staleProgress = am.getProgress()
check('残留已删成就 id 不会让进度超过 100%',
  staleProgress.unlocked === 1 && staleProgress.percentage <= 100,
  `${staleProgress.unlocked}/${staleProgress.total} = ${Math.round(staleProgress.percentage)}%`)
am.unlockedAchievements = ['first_win']

// ---------- 退一步 ----------
console.log('\n[23] 退一步（F3）')
await game.loadLevel(1)
check('进入关卡后撤销栈为空', game.history.length === 0, `${game.history.length}`)
const undoBtn = game.gameHUD.actionButtons.find(item => item.id === 'undo')
check('步数为 0 时撤销按钮置灰', undoBtn && undoBtn.disabled === true, `${undoBtn && undoBtn.disabled}`)

const foodBeforeUndo = game.foodManager.getTotalFood()
const startCell = game.getCell(game.penguin)
swipe('right')
check('移动一步后撤销栈 +1', game.history.length === 1, `${game.history.length}`)
check('撤销按钮点亮', undoBtn.disabled === false, `${undoBtn.disabled}`)

const movesBeforeUndo = game.moves
const undoOk = game.undoMove()
const backCell = game.getCell(game.penguin)
check('退一步返回 true', undoOk === true, `${undoOk}`)
check('步数一并回退', game.moves === movesBeforeUndo - 1, `${movesBeforeUndo} → ${game.moves}`)
check('企鹅回到上一格', backCell.col === startCell.col && backCell.row === startCell.row,
  `(${backCell.col},${backCell.row}) vs (${startCell.col},${startCell.row})`)
check(`消耗 ${game.undoCost}🐟`, game.foodManager.getTotalFood() === foodBeforeUndo - game.undoCost,
  `${foodBeforeUndo} → ${game.foodManager.getTotalFood()}`)
check('撤销后历史清空、按钮重新置灰',
  game.history.length === 0 && undoBtn.disabled === true, `${game.history.length}/${undoBtn.disabled}`)

// 食物不足时不允许撤销
const foodBackup = { ...game.foodManager.food }
game.foodManager.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
game.history.push(game.captureSnapshot())
const noFoodUndo = game.undoMove()
check('食物不足时退一步失败且不消耗历史',
  noFoodUndo === false && game.history.length === 1, `${noFoodUndo}/${game.history.length}`)
game.foodManager.food = foodBackup
game.history = []

// ---------- 底部按钮 ----------
console.log('\n[24] 底部按钮改版（F4）')
const hudButtons = game.gameHUD.actionButtons
check('四个按钮：暂停 / 退一步 / 重玩 / 提示',
  hudButtons.map(b => b.label).join(',') === '暂停,退一步,重玩,提示',
  hudButtons.map(b => b.label).join(','))
check('按钮为 76×76 大图标卡片',
  hudButtons.every(b => b.width === 76 && b.height === 76),
  hudButtons.map(b => `${b.width}x${b.height}`).join(' '))
check('退一步带消耗角标', hudButtons[1].badge === '-2🐟', hudButtons[1].badge)
check('提示按钮带券数角标', hudButtons[3].id === 'hint' && typeof hudButtons[3].badge === 'string')
check('四个按钮水平居中且互不重叠', (() => {
  const first = hudButtons[0]
  const last = hudButtons[hudButtons.length - 1]
  const left = first.x
  const right = canvas.width - (last.x + last.width)
  const noOverlap = hudButtons.every((b, i) =>
    i === 0 || b.x >= hudButtons[i - 1].x + hudButtons[i - 1].width)
  return Math.abs(left - right) <= 1 && noOverlap
})(), `${hudButtons[0].x}/${hudButtons[hudButtons.length - 1].x}`)
check('HUD 不再暴露「返回」回调（退出统一走暂停面板）',
  typeof game.gameHUD.onBackClick === 'undefined' && typeof game.gameHUD.onUndoClick === 'function')

// ---------- 食物经济与重玩（G 批次） ----------
console.log('\n[25] 食物上限 / 免费补给 / 重玩扣费')

const foodMgr = game.foodManager
const foodMgrBackup = { ...foodMgr.food }

// addFood 必须严格按剩余容量截断：原实现用 Math.max(1, …) 兜底，
// 剩 1 点容量也能硬塞进一只金鱼（价值 50），总数直接顶到 51
foodMgr.food = { fish: 29, shrimp: 0, squid: 0, goldfish: 0 }
const overCap = foodMgr.addFood('goldfish', 1)
check('剩余容量不足时高价值食物不再硬塞', overCap === 0, `${overCap}`)
check('总食物不突破 maxFood', foodMgr.getTotalFood() <= foodMgr.maxFood,
  `${foodMgr.getTotalFood()}/${foodMgr.maxFood}`)

foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
check('容量充足时正常入账', foodMgr.addFood('fish', 5) === 5, `${foodMgr.getTotalFood()}`)

// 免费补给：广告不可用时的兜底，防止食物耗尽后彻底开不了局
foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
const refillLimit = foodMgr.freeRefillPerDay
check(`今日免费补给上限 ${refillLimit} 次`, foodMgr.getFreeRefillLeft() === refillLimit,
  `${foodMgr.getFreeRefillLeft()}`)

const refilled = foodMgr.grantFreeRefill(2)
check('免费补给成功发放 2🐟', refilled === 2, `${refilled}`)
check('免费补给次数 -1', foodMgr.getFreeRefillLeft() === refillLimit - 1,
  `${foodMgr.getFreeRefillLeft()}`)

while (foodMgr.getFreeRefillLeft() > 0) foodMgr.grantFreeRefill(1)
foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
check('免费次数用完后拒绝发放', foodMgr.grantFreeRefill(5) === 0, `${foodMgr.grantFreeRefill(5)}`)

// 结算口径：显示实际入账而不是理论值
foodMgr.food = { fish: 28, shrimp: 0, squid: 0, goldfish: 0 }
const theoryRewards = { fish: 5, shrimp: 0, squid: 0, goldfish: 0, total: 5, details: [] }
const actualGiven = foodMgr.giveRewards(theoryRewards)
check('接近上限时实际入账少于理论值', actualGiven.fish < theoryRewards.fish,
  `${actualGiven.fish} vs ${theoryRewards.fish}`)

game.resultScene.setRewards(actualGiven, { requested: theoryRewards })
check('结算页拿到的是实际入账', game.resultScene.rewards === actualGiven)
const lost = game.resultScene.getLostRewards()
check(`能算出未入账部分（${lost.join('')}）`, lost.length === 1, JSON.stringify(lost))

// 每日签到：当天第一次打开自动发 5🐟，只发一次
const giftBackup = { food: { ...foodMgr.food }, date: foodMgr.dailyGiftDate }

foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
foodMgr.dailyGiftDate = ''
check('当天没领过 → 可以签到', foodMgr.canClaimDailyGift() === true)

const giftFirst = foodMgr.claimDailyGift()
check(`签到发放 ${foodMgr.dailyGiftAmount}🐟`, giftFirst.claimed && giftFirst.actual === foodMgr.dailyGiftAmount,
  `claimed=${giftFirst.claimed} actual=${giftFirst.actual}`)
check('签到后食物到账', foodMgr.getTotalFood() === foodMgr.dailyGiftAmount,
  `${foodMgr.getTotalFood()}`)

const giftSecond = foodMgr.claimDailyGift()
check('同一天第二次打开不再发', giftSecond.claimed === false && giftSecond.actual === 0,
  `claimed=${giftSecond.claimed}`)
check('同一天第二次不重复加鱼', foodMgr.getTotalFood() === foodMgr.dailyGiftAmount,
  `${foodMgr.getTotalFood()}`)

// 食物满的时候签到照样要发得出去 —— 这是「上限不该吃掉承诺奖励」的核心
foodMgr.food = { fish: foodMgr.maxFood, shrimp: 0, squid: 0, goldfish: 0 }
foodMgr.dailyGiftDate = ''
const giftAtCap = foodMgr.claimDailyGift()
check('食物已满时签到仍然发放（允许溢出上限）',
  giftAtCap.claimed && giftAtCap.actual === foodMgr.dailyGiftAmount,
  `claimed=${giftAtCap.claimed} actual=${giftAtCap.actual}`)
check(`签到溢出后总量 = maxFood + ${foodMgr.dailyGiftAmount}`,
  foodMgr.getTotalFood() === foodMgr.maxFood + foodMgr.dailyGiftAmount,
  `${foodMgr.getTotalFood()}`)

// 溢出通道只开给签到：通关奖励必须继续严格截断
const capBefore = foodMgr.getTotalFood()
check('签到之外的通路仍然严格按 maxFood 截断',
  foodMgr.addFood('fish', 5) === 0 && foodMgr.getTotalFood() === capBefore,
  `${foodMgr.getTotalFood()}`)

// 跨天重置
foodMgr.dailyGiftDate = '1970-1-1'
check('跨天后重新可领', foodMgr.canClaimDailyGift() === true)

foodMgr.food = giftBackup.food
foodMgr.dailyGiftDate = giftBackup.date

foodMgr.food = foodMgrBackup

// 重玩：第一步时不该重开（原实现会重新 loadLevel，白扣一次入场食物）
const originalLoadLevel = game.loadLevel
let loadLevelCalls = 0
game.loadLevel = function (...args) {
  loadLevelCalls++
  return originalLoadLevel.apply(this, args)
}

const restartBtn = game.gameHUD.actionButtons.find(item => item.id === 'restart')
game.gameHUD.setMoves(0)
check('未移动时「重玩」按钮置灰', restartBtn.disabled === true, `${restartBtn.disabled}`)
game.restartLevel({ confirm: false })
check('未移动时点重玩不重新加载关卡', loadLevelCalls === 0, `${loadLevelCalls}`)

game.gameHUD.setMoves(2)
check('移动后「重玩」按钮点亮', restartBtn.disabled === false, `${restartBtn.disabled}`)

// moves > 0 时默认先弹确认框（确认后才扣费重开）。
// 注意：教程关入场费是 0，不会弹确认，所以按实际入场费分支断言。
const curLevelData = game.levelManager.getLevel(game.currentLevel)
const entryCost = foodMgr.getLevelCost(curLevelData ? curLevelData.difficulty : 'easy')
game.moves = 2
if (entryCost > 0) {
  game.restartLevel()
  check(`重玩（入场费 ${entryCost}🐟）前先弹确认框，未确认不重开`,
    loadLevelCalls === 0, `${loadLevelCalls}`)
} else {
  check('免费关卡重玩不需要确认，直接重开', entryCost === 0, `cost=${entryCost}`)
}

game.loadLevel = originalLoadLevel
game.moves = 0

// 重玩的消耗必须可见：0 费关卡写「免费」，收费关卡写 -N🐟
// （没有角标时，玩家在教程关重玩看不到任何扣费信号，会误以为重玩不花钱）
game.gameHUD.setRestartCost(0)
check('入场费 0 的关卡，重玩角标显示「免费」',
  restartBtn.badge === '免费', `${restartBtn.badge}`)
game.gameHUD.setRestartCost(3)
check('入场费 3 的关卡，重玩角标显示 -3🐟',
  restartBtn.badge === '-3🐟', `${restartBtn.badge}`)
game.gameHUD.setRestartCost(0)

// 排行榜补同步：没有通关记录时不该发上报
check('syncLocalRecord 返回布尔值且不抛异常',
  typeof game.wechatService.syncLocalRecord() === 'boolean')

// ---------- 自然恢复口径（G2） ----------
console.log('\n[26] 体力自然恢复：只算前台时间')
check('免费补给每天 1 次', foodMgr.freeRefillPerDay === 1, `${foodMgr.freeRefillPerDay}`)

const clearFood = () => {
  foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
}

// 前台连续运行满一个周期 → 恢复 1 条
clearFood()
foodMgr.lastRecoveryTime = clock
clock += 5 * 60 * 1000
const oneCycle = foodMgr.checkRecovery()
check('前台运行满 5 分钟恢复 1🐟', oneCycle === 1, `${oneCycle}`)

// 挂机很久：单次最多补 3 条，不会一次补满
clearFood()
foodMgr.lastRecoveryTime = clock
clock += 60 * 60 * 1000 // 1 小时 = 12 个周期
const burst = foodMgr.checkRecovery()
check('单次最多补 3 条，不会一次补满', burst === 3, `${burst}`)

const afterBurst = foodMgr.checkRecovery()
check('被丢弃的周期不会重复发放', afterBurst === 0, `${afterBurst}`)

// 离线（重新启动）：计时基准重置，历史时间不算
clearFood()
foodMgr.lastRecoveryTime = clock - 24 * 60 * 60 * 1000
foodMgr.loadRecoveryTime()
const afterRestart = foodMgr.checkRecovery()
check('重新启动后离线时间不计入恢复', afterRestart === 0, `${afterRestart}`)

// 切后台：这段时间被 skipRecoveryTime 剔除
clearFood()
foodMgr.lastRecoveryTime = clock
const hidden = 30 * 60 * 1000
clock += hidden
foodMgr.skipRecoveryTime(hidden)
const afterBackground = foodMgr.checkRecovery()
check('切后台的时长不计入恢复', afterBackground === 0, `${afterBackground}`)

foodMgr.food = foodMgrBackup

Date.now = realNow

// ---------- 音频系统 ----------
// 这套断言守的是"音频系统的基础设施"，不是素材好不好听：
// 素材质量靠人耳验收（tools/audio-lab.html），代码侧只需要保证
// 「素材不静音、冷却生效、并发有上限、后台不碰实例、长音效会闪避 BGM」。
console.log('\n[27] 音频系统：cue 表 / 冷却 / 声部池 / 闪避')

const cuesMod = await loadModule(path.join(ROOT, 'js/utils/audio-cues.js'))
const SfxCues = cuesMod.namespace.SfxCues
const CUE_ALIASES = cuesMod.namespace.CUE_ALIASES

const cueKeys = Object.keys(SfxCues)
const missingCueFiles = cueKeys.filter((k) => !fs.existsSync(path.join(ROOT, SfxCues[k].file)))
check(`音效表 ${cueKeys.length} 个 cue 的素材全部存在`, missingCueFiles.length === 0, missingCueFiles.join(','))

const badCue = cueKeys.filter((k) => {
  const c = SfxCues[k]
  return !(c.bus && c.gain > 0 && c.gain <= 1 && c.voices >= 1 && c.cooldown >= 0 && c.durMs > 0)
})
check('cue 表字段完整（bus/gain/voices/cooldown/durMs）', badCue.length === 0, badCue.join(','))

// 素材必须真的有声音。历史上 audio/button.wav 是 0.1s 的全零静音文件，
// 代码侧毫无异常、真机上点按钮就是没声，靠肉眼看代码永远发现不了。
const silentCues = []
cueKeys.forEach((k) => {
  const p = path.join(ROOT, SfxCues[k].file)
  if (!fs.existsSync(p)) return
  const buf = fs.readFileSync(p)
  let hasSound = false
  for (let i = 44; i + 1 < buf.length; i += 2) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) { hasSound = true; break }
  }
  if (!hasSound) silentCues.push(k)
})
check('所有音效素材非静音（防 button.wav 全零回归）', silentCues.length === 0, silentCues.join(','))

const amgr = game.audioManager
amgr.suspended = false
amgr.setSoundEnabled(true)
amgr.setMusicEnabled(true)

check('旧 cue 名 collision/button 仍可播放',
  CUE_ALIASES.collision === 'bump' && CUE_ALIASES.button === 'tap' &&
  amgr.playCue('collision', { force: true }) === true &&
  amgr.playCue('button', { force: true }) === true)

// 冷却：同一 cue 在 cooldown 内第二次播放必须被拦掉，否则快速连点就是机关枪
const realNow2 = Date.now
let audioClock = 5000000
Date.now = () => audioClock
const cdFirst = amgr.playCue('slide', { force: true })
const cdBlocked = amgr.playCue('slide')
audioClock += SfxCues.slide.cooldown + 10
const cdPassed = amgr.playCue('slide')
check('冷却期内重复播放被拦截',
  cdFirst === true && cdBlocked === false && cdPassed === true,
  `${cdFirst}/${cdBlocked}/${cdPassed}`)

// 声部池：连打时扩容，但绝不超过 voices 上限（无上限会开出一堆音频实例）
// 先把池复位到"只预热 1 个空闲声部"，模拟冷启动后的第一次连打
const slideVoice = (amgr.pools.slide || [])[0]
slideVoice.busy = false
amgr.pools.slide = [slideVoice]
const poolBefore = amgr.pools.slide.length
for (let i = 0; i < 4; i++) {
  audioClock += SfxCues.slide.cooldown + 10
  amgr.playCue('slide')
}
const poolAfter = (amgr.pools.slide || []).length
check('连打时声部池扩容且不超过上限',
  poolAfter > poolBefore && poolAfter === SfxCues.slide.voices,
  `${poolBefore} → ${poolAfter} / 上限 ${SfxCues.slide.voices}`)

// 闪避：长音效播放期间 BGM 目标音量必须下降
amgr.duckFactor = 1
const bgmBeforeDuck = amgr.targetBgmVolume()
amgr.playCue('win', { force: true })
const bgmAfterDuck = amgr.targetBgmVolume()
check('通关音效触发 BGM 闪避', bgmAfterDuck < bgmBeforeDuck,
  `${bgmBeforeDuck.toFixed(2)} → ${bgmAfterDuck.toFixed(2)}`)
amgr.duckFactor = 1

// 场景化音量：菜单 > 对局 > 结算，音效在结算页才是主角
amgr.bgmState = 'menu'
const volMenu = amgr.targetBgmVolume()
amgr.bgmState = 'game'
const volGame = amgr.targetBgmVolume()
amgr.bgmState = 'result'
const volResult = amgr.targetBgmVolume()
check('BGM 分场景音量单调递减（menu > game > result）',
  volMenu > volGame && volGame > volResult,
  `${volMenu.toFixed(2)} > ${volGame.toFixed(2)} > ${volResult.toFixed(2)}`)
amgr.bgmState = 'menu'
Date.now = realNow2

// 后台挂起：任何播放请求都必须被拒，绝不碰 InnerAudioContext
amgr.suspended = true
const suspendedPlay = amgr.playCue('tap', { force: true })
amgr.suspended = false
check('后台挂起时拒绝播放（不碰音频实例）', suspendedPlay === false)

console.log('\n[28] 新手引导：3 个手写教学关 + 引导气泡')
const tutorialMod = await loadModule(path.join(ROOT, 'js/levels/tutorial-levels.js'))
const TUTORIAL_LEVELS = tutorialMod.namespace.TUTORIAL_LEVELS
const getTutorialHint = tutorialMod.namespace.getTutorialHint
const tutorialIds = [1, 2, 3]

check('第 1~3 关是手写教学盘面',
  tutorialIds.every(id => !!TUTORIAL_LEVELS[id]),
  tutorialIds.map(id => (TUTORIAL_LEVELS[id] ? 'ok' : 'missing')).join(','))

let tutorialMatch = true
let tutorialDetail = ''
tutorialIds.forEach((id) => {
  const lv = game.levelManager.getLevel(id)
  const solved = solveBoard(levelToBoard(lv))
  if (!solved.solvable || solved.optimal !== lv.optimal || lv.par !== lv.optimal) {
    tutorialMatch = false
    tutorialDetail += `L${id} 数据=${lv.optimal} par=${lv.par} BFS=${solved.optimal}; `
  }
})
check('教学关可解，optimal / par 与 BFS 一致', tutorialMatch, tutorialDetail)

const tutorialOptimals = tutorialIds.map(id => game.levelManager.getLevel(id).optimal)
const level4Optimal = game.levelManager.getLevel(4).optimal
check(`教学关不难过第 4 关（${tutorialOptimals.join('/')} ≤ ${level4Optimal}）`,
  Math.max(...tutorialOptimals) <= level4Optimal,
  `教学关 ${tutorialOptimals.join('/')} vs L4 ${level4Optimal}`)

check('教学关都是 tutorial 档（入场费 0）',
  tutorialIds.every(id => game.levelManager.getLevel(id).difficulty === 'tutorial'))

// 概念覆盖：每关只多教一个概念，第 1 关除了「把冰推到展台」什么都不该出现
const obstacleTypes = (id) => new Set(game.levelManager.getLevel(id).obstacles.map(o => o.type))
check('第 1 关没有任何障碍物（只教「目标展台」）', obstacleTypes(1).size === 0,
  [...obstacleTypes(1)].join(','))
check('第 2 关同时出现冰墙与冰洞',
  obstacleTypes(2).has('wall') && obstacleTypes(2).has('hole'),
  [...obstacleTypes(2)].join(','))
check('第 3 关出现雪堆', obstacleTypes(3).has('snow'), [...obstacleTypes(3)].join(','))

let hintOk = true
let hintDetail = ''
tutorialIds.forEach((id) => {
  const def = TUTORIAL_LEVELS[id]
  if (!def.hints || !def.hints.length) {
    hintOk = false
    hintDetail += `L${id} 无提示; `
    return
  }
  def.hints.forEach((hint) => {
    const kind = hint.anchor && hint.anchor.kind
    if (!hint.text || ['target', 'penguin', 'cell'].indexOf(kind) < 0) {
      hintOk = false
      hintDetail += `L${id} 锚点=${kind}; `
    }
    // 格子锚点必须真的落在本关的障碍上，否则会圈住一片空地
    if (kind === 'cell') {
      const lv = game.levelManager.getLevel(id)
      const hit = lv.obstacles.some(o =>
        Math.round(o.x / 50) === hint.anchor.col && Math.round(o.y / 50) === hint.anchor.row)
      if (!hit) {
        hintOk = false
        hintDetail += `L${id} 锚点(${hint.anchor.col},${hint.anchor.row}) 无对应障碍; `
      }
    }
  })
})
check('每关都有引导文案，锚点类型合法且指向真实存在的格子', hintOk, hintDetail)

check('引导随步数推进（第 1 关先教滑动，再教推箱）',
  getTutorialHint(1, 0).text !== getTutorialHint(1, 1).text,
  `${getTutorialHint(1, 0).text} / ${getTutorialHint(1, 1).text}`)

check('第 4 关起不再有引导', getTutorialHint(4, 0) === null)

const targetSrc = fs.readFileSync(path.join(ROOT, 'js/runtime/target.js'), 'utf8')
check('目标区带「目标」二字（不能只有一条小鱼）', /'目标'/.test(targetSrc))
check('目标区用暖色展台 + 虚线（与冰块同色系会读成冰块）',
  /setLineDash/.test(targetSrc) && /FFF6E6|F7DFB4/.test(targetSrc))

// 小鱼随难度档成长：5 个阶段对应 5 个 difficulty，判定逻辑不参与
const targetMod = await loadModule(path.join(ROOT, 'js/runtime/target.js'))
const StageTargetClass = targetMod.namespace.default
const stageForDifficulty = targetMod.namespace.stageForDifficulty
const TARGET_STAGE_COUNT = targetMod.namespace.TARGET_STAGE_COUNT

check('成长阶段数 = 5（对 5 个难度档）', TARGET_STAGE_COUNT === 5, String(TARGET_STAGE_COUNT))
check('difficulty → 成长阶段一一对应',
  stageForDifficulty('tutorial') === 0 &&
  stageForDifficulty('easy') === 1 &&
  stageForDifficulty('medium') === 2 &&
  stageForDifficulty('hard') === 3 &&
  stageForDifficulty('expert') === 4,
  ['tutorial', 'easy', 'medium', 'hard', 'expert'].map(d => stageForDifficulty(d)).join(','))
check('未知难度退回第 1 阶段，不会画成空白', stageForDifficulty('unknown') === 1)

const clampedTarget = new StageTargetClass({ x: 0, y: 0, width: 50, height: 50, cellSize: 50, stage: 99 })
check('stage 越界会被夹到最后一档', clampedTarget.stage === 4, String(clampedTarget.stage))

// 5 个阶段必须都是暖色（R > G > B）：一旦有蓝色/绿色，
// 「冷蓝棋盘 + 暖橙展台」的对比就废了，玩家又会找不到目标
const stageBodies = targetSrc.match(/body: '(#[0-9A-Fa-f]{6})'/g) || []
const warmEnough = stageBodies.length === 5 && stageBodies.every((entry) => {
  const hex = entry.match(/#([0-9A-Fa-f]{6})/)[1]
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return r > g && g > b && r - b > 40
})
check('5 个成长阶段的鱼都是暖色（R > G > B）', warmEnough, stageBodies.join(' '))

// 进关时目标区要拿到正确的阶段
const lvStageCheck = [1, 9, 22, 80, 190].map((id) => {
  const lv = game.levelManager.getLevel(id)
  return stageForDifficulty(lv.difficulty)
})
check('按关卡难度取阶段（教程最幼、专家最华丽）',
  lvStageCheck[0] === 0 && lvStageCheck[4] === 4 &&
  lvStageCheck.every((v, i) => i === 0 || v >= lvStageCheck[i - 1]),
  lvStageCheck.join(','))

console.log('\n[29] 排行榜：授权门禁 / 排序口径 / 自己的成绩')
const WechatServiceClass = (await loadModule(path.join(ROOT, 'js/utils/wechat-service.js'))).namespace.default
const RankSceneClass = (await loadModule(path.join(ROOT, 'js/ui/rank-scene.js'))).namespace.default

// 排行榜关闭按钮与成就页统一（右上角珊瑚 ✕，不再用「返回」文字按钮）
check('排行榜关闭按钮与成就页同款',
  !!game.rankScene.closeButton && !!game.achievementScene.closeButton &&
  game.rankScene.closeButton.text === game.achievementScene.closeButton.text &&
  game.rankScene.closeButton.bgColor === game.achievementScene.closeButton.bgColor &&
  game.rankScene.closeButton.hoverColor === game.achievementScene.closeButton.hoverColor &&
  game.rankScene.closeButton.borderColor === game.achievementScene.closeButton.borderColor,
  `${game.rankScene.closeButton && game.rankScene.closeButton.text}`)

// 旧编码 level*10000 + stars*100 在星数超过 100 后串位：
// 第 99 关 297 星会压过第 100 关 3 星。星数上限是 3×关卡，权重必须差两个量级。
const scoreLowLevel = WechatServiceClass.computeScore({ level: 99, stars: 297, moves: 1 })
const scoreHighLevel = WechatServiceClass.computeScore({ level: 100, stars: 3, moves: 40 })
check('星数再多也压不过关卡进度（旧编码会串位）',
  scoreHighLevel > scoreLowLevel,
  `${scoreLowLevel} vs ${scoreHighLevel}`)
check('同关同星时步数少的排前面',
  WechatServiceClass.computeScore({ level: 50, stars: 60, moves: 20 }) >
  WechatServiceClass.computeScore({ level: 50, stars: 60, moves: 35 }))

// 授权门禁：未授权时绝不能去拉好友数据（拉了就是一片空白）
const makeService = (granted, opts = {}) => ({
  friendAuthUnsupported: false,
  friendAuthPreviouslyDenied: !!opts.previouslyDenied,
  ensureFriendAuth: () => Promise.resolve(granted),
  openFriendAuthSetting: () => Promise.resolve(false),
  syncLocalRecord: () => false,
  getLocalRecord: () => ({ level: 12, stars: 30, moves: 41 })
})
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

const deniedScene = new RankSceneClass({ switchTo() {} }, makeService(false))
const messagesBefore = openDataMessages.length
deniedScene.show()
await tick()
check('未授权时不去请求好友数据，改画授权引导',
  openDataMessages.length === messagesBefore && deniedScene.authDenied === true,
  `messages=${openDataMessages.length - messagesBefore} denied=${deniedScene.authDenied}`)

// 「刚被拒」不该马上再弹一个我们自己的框（纠缠），「之前拒过」才主动问
check('玩家刚点掉系统授权框时不追加弹窗',
  deniedScene.authPrompted === false, String(deniedScene.authPrompted))

const againScene = new RankSceneClass({ switchTo() {} }, makeService(false, { previouslyDenied: true }))
againScene.show()
await tick()
check('之前拒绝过 → 进排行榜主动弹一次「去开启」，省掉一次点击',
  againScene.authPrompted === true)

// 拒绝授权也要上报自己的成绩：好友榜看不到你，但你得能被好友看到
let syncedWhileDenied = false
const deniedSyncScene = new RankSceneClass({ switchTo() {} }, {
  ...makeService(false),
  syncLocalRecord: () => { syncedWhileDenied = true; return true }
})
deniedSyncScene.show()
await tick()
check('拒绝授权后仍然上报自己的成绩（好友才看得到我）', syncedWhileDenied)

const grantedScene = new RankSceneClass({ switchTo() {} }, makeService(true))
grantedScene.show()
await tick()
const lastMessage = openDataMessages[openDataMessages.length - 1]
check('已授权后请求排行，并把自己的记录一起传过去',
  lastMessage && lastMessage.type === 'SHOW_RANK' &&
  lastMessage.self && lastMessage.self.level === 12,
  JSON.stringify(lastMessage && lastMessage.self))

// 环境没有授权能力时（H5）不能弹「授权被拒」，要退回「请在小游戏中打开」
const unsupportedScene = new RankSceneClass({ switchTo() {} }, {
  ...makeService(false),
  friendAuthUnsupported: true
})
unsupportedScene.show()
await tick()
check('H5 等无授权能力的环境走「暂不可用」而不是「去开启」',
  unsupportedScene.unsupported === true && unsupportedScene.authDenied === false)

// 总星数按历史最高星累计（重玩打差的一把不能把星数拉下来）
storage.set('gameProgress', { unlockedLevel: 3, currentLevel: 3 })
storage.set('level_1', { stars: 1, bestStars: 3 })
storage.set('level_2', { stars: 2 })
const starService = new WechatServiceClass()
check('getTotalStars 读历史最高星（bestStars 优先）',
  starService.getTotalStars() === 5, String(starService.getTotalStars()))

const openDataRankSrc = fs.readFileSync(path.join(ROOT, 'open-data/index.js'), 'utf8')
check('开放数据域按 level → stars → moves 三级排序（不按单值 score）',
  /b\.level - a\.level/.test(openDataRankSrc) &&
  /b\.stars - a\.stars/.test(openDataRankSrc) &&
  !/b\.score - a\.score/.test(openDataRankSrc))
check('未授权与加载失败分开提示（玩家能自己修的那种要说清）',
  /auth|deny|permission/.test(openDataRankSrc) && /还没有开启好友排行/.test(openDataRankSrc))

// ---------- [30] 结算页可读性 + 关卡总数口径（玩家反馈 2026-11-20） ----------
//
// 三条反馈：① 没满星不知道为什么 ② 结算页没有返回首页 ③ 不知道一共多少关
// 这三条都是「信息没给」而不是「功能坏了」，所以断言全部落在文案与版式上。
console.log('\n[30] 结算页可读性 + 关卡总数口径')

const lpMod = (await loadModule(path.join(ROOT, 'js/utils/level-progress.js'))).namespace
const { getLevelProgress, formatLevelTotal, formatLevelProgressText } = lpMod

const midProgress = getLevelProgress(12, 200)
check('主线内进度 12/200、已通关 11 关',
  midProgress.endless === false && midProgress.total === 200 &&
  midProgress.cleared === 11 && Math.abs(midProgress.ratio - 12 / 200) < 1e-9,
  JSON.stringify(midProgress))

const endlessProgress = getLevelProgress(203, 200)
check('201 关起转无尽（第 3 关），不硬凑假分母',
  endlessProgress.endless === true && endlessProgress.endlessLevel === 3 &&
  endlessProgress.ratio === 1,
  JSON.stringify(endlessProgress))

check('关卡总数文案「共 200 关」', formatLevelTotal(12, 200) === '共 200 关',
  formatLevelTotal(12, 200))
check('首页进度文案含已通关数与分母',
  formatLevelProgressText(12, 200) === '已通关 11 关 · 共 200 关',
  formatLevelProgressText(12, 200))
check('无尽段首页文案不说「共 N 关」',
  /主线 200 关已通关/.test(formatLevelProgressText(203, 200)),
  formatLevelProgressText(203, 200))

// --- 结算页按钮：必须能直接回首页 ---
const resultScene = game.resultScene
resultScene.setLevelTotal(200)
const resultTexts = resultScene.buttons.map(b => b.text)
check(`结算页有 3 个按钮（实际：${resultTexts.join(' / ')}）`,
  resultScene.buttons.length === 3 &&
  resultTexts[0] === '下一关' && resultTexts[1] === '重玩' && resultTexts[2] === '返回首页',
  resultTexts.join(','))
check('结算页 onBackToMenu 已接线', typeof resultScene.onBackToMenu === 'function')
resultScene.relayout()
check('重排后 onBackToMenu 仍存在（否则 resize 后回不了首页）',
  typeof resultScene.onBackToMenu === 'function' &&
  resultScene.buttons[2].text === '返回首页')

const resultButtons = resultScene.buttons
const buttonsInPanel = resultButtons.every(b => b.y >= 76 && b.y + b.height <= 630)
const buttonsApart = resultButtons[0].y + resultButtons[0].height <= resultButtons[1].y &&
  resultButtons[1].x + resultButtons[1].width <= resultButtons[2].x
check('结算按钮不重叠且都在面板内', buttonsInPanel && buttonsApart,
  JSON.stringify(resultButtons.map(b => [b.x, b.y, b.width, b.height])))

// --- 状态卡：只排两行（结论 + 步数/用时），不再带建议语 ---
resultScene.setResult(12, 10, 10, 30)
const perfectStatus = resultScene.getStatusContent()
check('三星 → 完美通关文案',
  /完美通关/.test(perfectStatus.title),
  JSON.stringify(perfectStatus))

resultScene.setResult(12, 13, 10, 30)
const twoStarStatus = resultScene.getStatusContent()
check('二星 → 明写「差 3 步就是三星」',
  twoStarStatus.title === '差 3 步就是三星',
  JSON.stringify(twoStarStatus))

resultScene.setResult(12, 30, 10, 30)
const oneStarStatus = resultScene.getStatusContent()
check('一星 → 明写「距离三星还差 20 步」',
  oneStarStatus.title === '距离三星还差 20 步',
  JSON.stringify(oneStarStatus))

check('状态卡三行：结论之外还有一句可执行建议',
  /最短路径/.test(perfectStatus.tip) &&
  twoStarStatus.tip.length > 0 && oneStarStatus.tip.length > 0,
  `${perfectStatus.tip} / ${twoStarStatus.tip} / ${oneStarStatus.tip}`)

// 建议语变体必须确定性：同一局重绘两次不能换文案（随机挑会让结算页抖）
resultScene.setResult(12, 14, 10, 30)
const tipA = resultScene.getStatusContent().tip
const tipB = resultScene.getStatusContent().tip
check('建议语确定性（同一局两次取到同一条）', tipA === tipB, `${tipA} / ${tipB}`)

check('未满星不给「sad」脸（鼓励而非指责）',
  perfectStatus.pose === 'cheer' &&
  twoStarStatus.mood !== 'sad' && oneStarStatus.mood !== 'sad',
  `${twoStarStatus.mood}/${oneStarStatus.mood}`)

// --- 奖励标签：首通不再标（主线推进时恒定），食物满只写结论 ---
resultScene.setResult(12, 10, 10, 30)
resultScene.setRewards({ fish: 3, shrimp: 1, squid: 0, goldfish: 0 }, {
  firstClear: true,
  firstThreeStar: true,
  requested: { fish: 3, shrimp: 1, squid: 0, goldfish: 0 }
})
const tagsNormal = resultScene.getRewardTags()
check('奖励不再标「首次通关」（每关都是首通，恒亮等于噪音）',
  tagsNormal.indexOf('首次通关') === -1, tagsNormal.join(','))
check('三星首通仍标「首次三星」',
  tagsNormal.indexOf('首次三星') >= 0, tagsNormal.join(','))

resultScene.setRewards({ fish: 1, shrimp: 0, squid: 0, goldfish: 0 }, {
  firstClear: false,
  firstThreeStar: false,
  requested: { fish: 3, shrimp: 0, squid: 0, goldfish: 0 }
})
const tagsFull = resultScene.getRewardTags()
check('食物已满只写结论，不列未入账明细（那些本来就没进背包）',
  tagsFull.length === 1 && tagsFull[0] === '食物已满', tagsFull.join(','))

// --- 没有成就时内容要下移居中，否则头重脚轻 ---
resultScene.setAchievements([])
const offsetNoAch = resultScene.contentOffset()
resultScene.setAchievements([{ id: 't', name: '测试', icon: '🏆', reward: { fish: 1 } }])
const offsetWithAch = resultScene.contentOffset()
check('没有成就时内容下移居中，有成就时回到原位',
  offsetNoAch > 0 && offsetWithAch === 0, `${offsetNoAch} / ${offsetWithAch}`)
resultScene.setAchievements([])

// --- HUD / 首页都拿到分母 ---
game.gameHUD.setLevelTotal(200)
game.gameHUD.setLevelInfo(12, 10)
check('HUD 拿到主线总关数', game.gameHUD.totalLevels === 200,
  String(game.gameHUD.totalLevels))
check('首页拿到主线总关数', game.menuScene.totalLevels === 200,
  String(game.menuScene.totalLevels))
check('game.js 统一下发总关数给三处',
  /syncLevelTotal\(\)/.test(allSources.find(({ file }) => file.endsWith('game.js')).src) &&
  /menuScene\.setLevelTotal/.test(allSources.find(({ file }) => file.endsWith('game.js')).src) &&
  /resultScene\.setLevelTotal/.test(allSources.find(({ file }) => file.endsWith('game.js')).src) &&
  /gameHUD\.setLevelTotal/.test(allSources.find(({ file }) => file.endsWith('game.js')).src))

// --- 源码层面：术语与禁用项 ---
const resultSrcNow = allSources.find(({ file }) => file.endsWith('result-scene.js')).src
const hudSrcNow = allSources.find(({ file }) => file.endsWith('game-hud.js')).src
// 只看运行时字符串，注释里保留「旧版叫标准」这种说明是有价值的
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
check('结算页 / HUD 不再用「标准」这个内部术语',
  stripComments(resultSrcNow).indexOf('标准') === -1 &&
  stripComments(hudSrcNow).indexOf('标准') === -1)
check('结算页写明「最短 N 步」', /最短/.test(resultSrcNow) && /最短/.test(hudSrcNow))
check('结算页徽章带总数（共 N 关）', /formatLevelTotal/.test(resultSrcNow))
check('结算页不画 sad 企鹅', !/sad:\s*true/.test(resultSrcNow))
check('首页显示关卡进度小字', /formatLevelProgressText/.test(
  allSources.find(({ file }) => file.endsWith('menu-scene.js')).src))

// HUD 左侧：320 宽屏 + 三位数关卡会撞到中间文字，必须降级成纯数字
const hudMod = (await loadModule(path.join(ROOT, 'js/ui/game-hud.js'))).namespace
const measureStub = (text, size) => {
  let w = 0
  for (const ch of String(text)) w += /[0-9/·\s.]/.test(ch) ? size * 0.55 : size
  return w
}
const narrowLabel = hudMod.pickLevelLabel({
  level: 199, endless: false, endlessLevel: 0, suffix: '/200',
  availableWidth: 76, measure: measureStub
})
check('320 宽屏 + 第199关 → 左侧压成「199」保住分母',
  narrowLabel.label === '199', narrowLabel.label)

const wideLabel = hudMod.pickLevelLabel({
  level: 12, endless: false, endlessLevel: 0, suffix: '/200',
  availableWidth: 111, measure: measureStub
})
check('宽屏 + 第12关 → 保留「第12关」',
  wideLabel.label === '第12关', wideLabel.label)

const endlessLabel = hudMod.pickLevelLabel({
  level: 203, endless: true, endlessLevel: 3, suffix: '',
  availableWidth: 111, measure: measureStub
})
check('无尽段 HUD 写「无尽 3 关」', endlessLabel.label === '无尽 3 关', endlessLabel.label)

// ---------- [31] 增长 P0：签到 7 日卡 / 位置条 / 结算个人对比 ----------
//
// 三条都遵循同一个原则：**不加尺寸，只换内容**。
// 结算页已经被排满（成就区压到 620），所以对比句是「替换第三行」而不是新增一行；
// 首页已被 2×2 按钮排满，所以签到是浮标而不是第 5 个按钮。
console.log('\n[31] 增长 P0（签到 7 日卡 / 排行榜位置条 / 结算个人对比）')

const checkinMod = (await loadModule(path.join(ROOT, 'js/utils/checkin-manager.js'))).namespace
const CheckinManagerClass = checkinMod.default
const { CHECKIN_REWARDS, CHECKIN_CYCLE, daysBetween } = checkinMod

check('奖励表正好 7 档', CHECKIN_REWARDS.length === 7 && CHECKIN_CYCLE === 7,
  `${CHECKIN_REWARDS.length}/${CHECKIN_CYCLE}`)

const weeklyFish = CHECKIN_REWARDS.reduce((sum, item) => sum + (item.fish || 0), 0)
check('一周合计 40🐟（原自动签到 7×5=35，只增不减）', weeklyFish === 40, `${weeklyFish}`)
check('第 1 天保持 5🐟（改版不降薪）', CHECKIN_REWARDS[0].fish === 5, `${CHECKIN_REWARDS[0].fish}`)
check('第 7 天标了满签', CHECKIN_REWARDS[6].big === true)

// 第 7 天必须是全周最贵的一档，否则「满签」在数值上不成立
// （改版前第 7 天发 5🐟+1🦐 = 8，和第 6 天 8🐟 打平）
const checkinValue = (r) => (r.fish || 0) * 1 + (r.shrimp || 0) * 3 + (r.squid || 0) * 10
const dayValues = CHECKIN_REWARDS.map(checkinValue)
check('第 7 天是全周最贵（价值 15 > 第 6 天 8）',
  dayValues[6] === 15 && dayValues[6] > Math.max(...dayValues.slice(0, 6)),
  `day7=${dayValues[6]} 其余最高=${Math.max(...dayValues.slice(0, 6))}`)
check('第 7 天发鱿鱼不发虾（虾留给第 4 天）',
  CHECKIN_REWARDS[6].squid === 1 && !CHECKIN_REWARDS[6].shrimp,
  JSON.stringify(CHECKIN_REWARDS[6]))

check('日期差按本地 0 点计算',
  daysBetween('2026-11-20', '2026-11-21') === 1 &&
  daysBetween('2026-11-20', '2026-11-23') === 3 &&
  daysBetween('2026-03-01', '2026-02-28') === -1,
  `${daysBetween('2026-11-20', '2026-11-23')}`)

const ciBackup = {
  record: { ...game.checkinManager.record },
  food: { ...foodMgr.food },
  date: foodMgr.dailyGiftDate
}

const ci = new CheckinManagerClass(foodMgr)
const todayStr = foodMgr.getTodayDate()
const dayShift = (offset) => {
  const [y, m, d] = todayStr.split('-').map(Number)
  const dt = new Date(y, m - 1, d + offset)
  return `${dt.getFullYear()}-${dt.getMonth() + 1}-${dt.getDate()}`
}

// 新玩家：没有记录
foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
foodMgr.dailyGiftDate = ''
ci.record = { lastDate: '', day: 0 }
check('新玩家今天领第 1 天', ci.getTodayDay() === 1, `${ci.getTodayDay()}`)
check('新玩家没有「已领」进度', ci.getClaimedDay() === 0, `${ci.getClaimedDay()}`)

const firstClaim = ci.claim()
check('第 1 天发 5🐟', firstClaim.claimed && firstClaim.day === 1 && firstClaim.fish === 5,
  JSON.stringify(firstClaim))
check('领完当天不能再领', ci.canClaim() === false && ci.claim().claimed === false)
check('已领状态下今天仍是第 1 天', ci.getTodayDay() === 1 && ci.getClaimedDay() === 1)

// 改版迁移：老存档只有 dailyGift.date（今天已发过 5🐟），没有 checkin 记录。
// 这时不能显示「已领取 0 天」—— 鱼已经到账了。
foodMgr.dailyGiftDate = todayStr
ci.record = { lastDate: '', day: 0 }
check('老存档今天已发过 → 按已领第 1 天显示',
  ci.canClaim() === false && ci.getClaimedDay() === 1,
  `canClaim=${ci.canClaim()} claimed=${ci.getClaimedDay()}`)
foodMgr.dailyGiftDate = ''

// 连续：昨天领到第 1 天 → 今天第 2 天
foodMgr.dailyGiftDate = ''
ci.record = { lastDate: dayShift(-1), day: 1 }
check('昨天领过 → 今天第 2 天', ci.getTodayDay() === 2, `${ci.getTodayDay()}`)
check('今天还没领时，✓ 只点亮到昨天那档', ci.getClaimedDay() === 1, `${ci.getClaimedDay()}`)

// 断签：3 天前领到第 5 天 → 今天从头开始
ci.record = { lastDate: dayShift(-3), day: 5 }
check('断签 → 回到第 1 天', ci.getTodayDay() === 1, `${ci.getTodayDay()}`)
check('断签 → 不显示上周的进度', ci.getClaimedDay() === 0, `${ci.getClaimedDay()}`)

// 第 7 天领完 → 下一轮
ci.record = { lastDate: dayShift(-1), day: 7 }
check('第 7 天之后开新一周（第 1 天）', ci.getTodayDay() === 1, `${ci.getTodayDay()}`)
// 新一周如果还返回「已领 7 天」，7 个格子会全部打勾、大卡写着「已拿到」，
// 而按钮又是「领取 5🐟」—— 三处互相打架
check('第 7 天之后新一周的 ✓ 从 0 重新计（不是 7）', ci.getClaimedDay() === 0,
  `${ci.getClaimedDay()}`)

// 累计天数（totalDays）：只增不减，断签不清零 —— 这是唯一能代表「玩家签了多少天」的数
// day 只管本周期（1~7，会重置），所以副标题不能拿它拼「已连续 N 天」。
ci.record = { lastDate: '', day: 0, totalDays: 30 }
foodMgr.dailyGiftDate = ''
foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
const day31 = ci.claim()
check('累计天数：领一次 +1（30 → 31）',
  day31.claimed && day31.totalDays === 31 && ci.getTotalDays() === 31,
  `${day31.totalDays}`)

// 第 8 天（新一周第 1 档）时累计仍要继续涨
foodMgr.dailyGiftDate = ''
ci.record = { lastDate: dayShift(-1), day: 7, totalDays: 34 }
const day8 = ci.claim()
check('第 8 天（新一周）累计继续涨到 35，不被周期重置',
  day8.claimed && day8.day === 1 && day8.totalDays === 35,
  `day=${day8.day} total=${day8.totalDays}`)

// 断签只重置本周期，累计不动
foodMgr.dailyGiftDate = ''
ci.record = { lastDate: dayShift(-4), day: 5, totalDays: 35 }
const afterBreak = ci.claim()
check('断签：本周期回到第 1 档，累计照涨',
  afterBreak.claimed && afterBreak.day === 1 && afterBreak.totalDays === 36,
  `day=${afterBreak.day} total=${afterBreak.totalDays}`)

// 老存档（只有 lastDate / day）没有 totalDays：兜底不小于本周已领档位，别显示成 0
const legacyCi = new CheckinManagerClass(foodMgr)
legacyCi.record = { lastDate: dayShift(-1), day: 3 }
check('老存档没有 totalDays → 兜底为本周已领档位（3），不是 0',
  legacyCi.getTotalDays() === 3, `${legacyCi.getTotalDays()}`)

// 副标题口径：不许出现「已连续」，第 8 天要明说「新一周开始」
const csEarly = game.checkinScene
check('字幕：全新玩家第 1 天 → 引导连签',
  csEarly.getSubtitle({ canClaim: true, todayDay: 1, claimedDay: 0, totalDays: 0 }) ===
  '第 1 天 · 连签 7 天领满签礼',
  csEarly.getSubtitle({ canClaim: true, todayDay: 1, claimedDay: 0, totalDays: 0 }))
check('字幕：第 8 天 → 先报累计，不写「第 1 天」',
  csEarly.getSubtitle({ canClaim: true, todayDay: 1, claimedDay: 0, totalDays: 30 }) ===
  '新一周开始 · 累计签到 30 天',
  csEarly.getSubtitle({ canClaim: true, todayDay: 1, claimedDay: 0, totalDays: 30 }))
check('字幕：周中 → 本周第 N 天 + 累计',
  csEarly.getSubtitle({ canClaim: true, todayDay: 4, claimedDay: 3, totalDays: 12 }) ===
  '本周第 4 天 · 累计 12 天',
  csEarly.getSubtitle({ canClaim: true, todayDay: 4, claimedDay: 3, totalDays: 12 }))
check('字幕：已领 → 本周已签 N/7',
  csEarly.getSubtitle({ canClaim: false, todayDay: 4, claimedDay: 4, totalDays: 12 }) ===
  '本周已签 4/7 · 明天再来',
  csEarly.getSubtitle({ canClaim: false, todayDay: 4, claimedDay: 4, totalDays: 12 }))

const sceneSrc = fs.readFileSync(path.join(ROOT, 'js/ui/checkin-scene.js'), 'utf8')
check('签到文案不再出现「已连续」（7 天一轮回，那句话兑现不了）',
  !/已连续/.test(sceneSrc), '仍有「已连续」字样')

// 签到发的是「食物 + 雪花钱 + 首次满签外观」三样，用一个假钱包/假衣柜验证发放
const fakeCoins = { total: 0, add(n) { this.total += n; return n }, get() { return this.total }, spend() { return true } }
const fakeSkins = {
  owned: [],
  owns(id) { return this.owned.indexOf(id) >= 0 },
  grant(id) { if (this.owns(id)) return false; this.owned.push(id); return true }
}
const ciWallet = new CheckinManagerClass(foodMgr, fakeCoins, fakeSkins)

// 第 4 天带雪花币（数量直接读表：调数值只改 checkin-manager，别在这里抄一份）
const d4Reward = CHECKIN_REWARDS[3]
const d7Reward = CHECKIN_REWARDS[6]
foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
foodMgr.dailyGiftDate = ''
ciWallet.record = { lastDate: dayShift(-1), day: 3, totalDays: 3 }
const day4Claim = ciWallet.claim()
check(`第 4 天按表发 5🐟 + ${d4Reward.coins}❄`,
  day4Claim.claimed && day4Claim.fish === d4Reward.fish &&
  day4Claim.coins === d4Reward.coins && fakeCoins.total === d4Reward.coins,
  JSON.stringify({ fish: day4Claim.fish, coins: day4Claim.coins }))
check('第 4 天不再发虾（虾改到成就）', !day4Claim.shrimp, `${day4Claim.shrimp}`)

// 第 7 天（满签）：发鱿鱼 + 表里的雪花币 + 首次送限定外观
foodMgr.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
foodMgr.dailyGiftDate = ''
ciWallet.record = { lastDate: dayShift(-1), day: 6, totalDays: 6 }
const day7Claim = ciWallet.claim()
check('第 7 天按表发 5🐟 + 1🦑',
  day7Claim.claimed && day7Claim.day === 7 && day7Claim.fish === 5 && day7Claim.squid === 1,
  JSON.stringify({ day: day7Claim.day, fish: day7Claim.fish, squid: day7Claim.squid }))
check(`第 7 天再发 ${d7Reward.coins}❄`,
  day7Claim.coins === d7Reward.coins && fakeCoins.total === d4Reward.coins + d7Reward.coins,
  `${day7Claim.coins}/${fakeCoins.total}`)
check('第 7 天首次满签送圣诞帽', day7Claim.skin === 'hat_santa' && fakeSkins.owns('hat_santa'))
check('第 7 天不额外发虾', !day7Claim.shrimp, `${day7Claim.shrimp}`)

// 第二周满签：皮肤不重复发，钱照发（否则每周白送一件，商城就废了）
foodMgr.dailyGiftDate = ''
ciWallet.record = { lastDate: dayShift(-1), day: 6, totalDays: 13 }
const day14Claim = ciWallet.claim()
check('第二周满签：外观不重复发，雪花币照发',
  day14Claim.claimed && day14Claim.skin === null && day14Claim.coins === d7Reward.coins,
  JSON.stringify({ skin: day14Claim.skin, coins: day14Claim.coins }))
check('getPendingSkin：已拥有时不再提示送外观',
  ciWallet.getPendingSkin() === null, `${ciWallet.getPendingSkin()}`)

check('倒计时格式 HH:MM:SS', ci.formatCountdown(3725000) === '01:02:05', ci.formatCountdown(3725000))
const nextResetMs = ci.getNextResetMs()
check('距下次签到落在 (0, 24h]', nextResetMs > 0 && nextResetMs <= 86400000, `${nextResetMs}`)

// 首页浮标与场景接线
check('签到管理器已挂到 game 上', !!game.checkinManager)
check('签到场景已注册', !!game.sceneManager.scenes.checkin)
check('首页能读到签到状态',
  typeof game.menuScene.getCheckinState === 'function' &&
  typeof game.menuScene.getCheckinState() === 'object')

const floatRect = game.menuScene.checkinRect
check('浮标命中判定（圆心 + 外扩 6px）',
  game.menuScene.hitCheckin({ clientX: floatRect.x + floatRect.size / 2, clientY: floatRect.y + floatRect.size / 2 }) === true &&
  game.menuScene.hitCheckin({ clientX: 300, clientY: 600 }) === false)

check('浮标不与标题重叠（标题从 62 起）',
  floatRect.x + floatRect.size <= 62, `右边缘 ${floatRect.x + floatRect.size}`)

// 商城浮标必须与签到同一条竖线，且在它正下方（用户明确要求）
const shopRect = game.menuScene.shopRect
check('商城浮标与签到浮标同一竖线（x 相同）',
  shopRect.x === floatRect.x, `签到 x=${floatRect.x} 商城 x=${shopRect.x}`)
check('商城浮标在签到正下方且不重叠',
  shopRect.y >= floatRect.y + floatRect.size &&
  shopRect.x + shopRect.size <= 62,
  `签到底 ${floatRect.y + floatRect.size} 商城 y=${shopRect.y}`)
check('商城浮标命中判定可用',
  game.menuScene.hitShop({ clientX: shopRect.x + shopRect.size / 2, clientY: shopRect.y + shopRect.size / 2 }) === true)

// 用户反馈「两个浮标太近 + 挡住首页标题」：整体抬到顶部并拉开间距，
// 右边缘也要从标题首字描边（x≈55）里退出来
check('签到浮标贴近顶部（不再压住标题）', floatRect.y <= 12, `签到 y=${floatRect.y}`)
check('两枚浮标间距 ≥ 16px', shopRect.y - (floatRect.y + floatRect.size) >= 16,
  `间距 ${shopRect.y - (floatRect.y + floatRect.size)}`)
check('浮标不压标题首字（右边缘 ≤ 52）', floatRect.x + floatRect.size <= 52)

// 「还差几天满签」必须只有一个口径：大卡和底部那行各算一次会差一天
const cs = game.checkinScene
check('距满签：第 1 天（今天还没领）→ 6 天',
  cs.getDaysToBigReward({ canClaim: true, todayDay: 1, claimedDay: 0 }) === 6,
  `${cs.getDaysToBigReward({ canClaim: true, todayDay: 1, claimedDay: 0 })}`)
check('距满签：第 4 天（今天还没领）→ 3 天',
  cs.getDaysToBigReward({ canClaim: true, todayDay: 4, claimedDay: 3 }) === 3,
  `${cs.getDaysToBigReward({ canClaim: true, todayDay: 4, claimedDay: 3 })}`)
check('距满签：第 4 天已领 → 3 天（与未领时一致）',
  cs.getDaysToBigReward({ canClaim: false, todayDay: 4, claimedDay: 4 }) === 3,
  `${cs.getDaysToBigReward({ canClaim: false, todayDay: 4, claimedDay: 4 })}`)
check('距满签：第 7 天当天 → 0 天',
  cs.getDaysToBigReward({ canClaim: true, todayDay: 7, claimedDay: 6 }) === 0,
  `${cs.getDaysToBigReward({ canClaim: true, todayDay: 7, claimedDay: 6 })}`)

const checkinSrc = fs.readFileSync(path.join(ROOT, 'js/ui/checkin-scene.js'), 'utf8')
check('大卡与底部都用 getDaysToBigReward（不得各自写 CHECKIN_CYCLE - …）',
  !/CHECKIN_CYCLE\s*-\s*(state\.|this\.state)/.test(checkinSrc),
  '仍在场景里手算天数')

// 结算页个人对比：重玩才有，首通保留建议语
const rs = game.resultScene
// 更快但没破纪录（历史最佳 5 步，这次 7 步）
rs.setResult(12, 7, 5, 30)
rs.setComparison({ isFirstClear: false, lastMoves: 9, bestMoves: 5 })
check('重玩更快 → 「9 步 → 7 步，少走 2 步」',
  rs.getStatusContent().tip === '9 步 → 7 步，少走 2 步', rs.getStatusContent().tip)

rs.setComparison({ isFirstClear: false, lastMoves: 5, bestMoves: 5 })
check('重玩更慢 → 明写慢了几步',
  rs.getStatusContent().tip === '上次 5 步，这次慢了 2 步', rs.getStatusContent().tip)

// 刷新最佳优先于「比上次快」：两种情况下都说更狠的那句
rs.setResult(12, 6, 5, 30)
rs.setComparison({ isFirstClear: false, lastMoves: 9, bestMoves: 9 })
check('刷新最佳 → 「新的个人最佳」（优先于「比上次快」）',
  rs.getStatusContent().tip === '新的个人最佳 · 比之前少 3 步', rs.getStatusContent().tip)

rs.setResult(12, 7, 5, 30)
rs.setComparison({ isFirstClear: true, lastMoves: 9, bestMoves: 9 })
const firstTip = rs.getStatusContent().tip
check('首通 → 保留建议语（这一行是上一轮改版专门恢复的）',
  firstTip !== '9 步 → 7 步，少走 2 步' && firstTip.length > 0, firstTip)
check('首通文案确定性（同一局两次取到同一条）',
  rs.getStatusContent().tip === firstTip)

rs.setComparison(null)
check('没有对比数据 → 回落建议语', rs.getStatusContent().tip.length > 0)

rs.setResult(12, 5, 5, 30)
rs.setComparison({ isFirstClear: false, lastMoves: 9, bestMoves: 9 })
check('三星不参与对比（庆祝话术优先）',
  rs.getStatusContent().tip.indexOf('个人最佳') === -1 &&
  rs.getStatusContent().tip.indexOf('步 →') === -1, rs.getStatusContent().tip)

// 存档：bestMoves 只减不增 + 老存档兜底
storage.set('level_77', { stars: 2, moves: 9, bestMoves: 6 })
check('readLevelRecord 读出历史最佳', game.readLevelRecord(77).bestMoves === 6,
  JSON.stringify(game.readLevelRecord(77)))
storage.set('level_78', { stars: 2, moves: 9 })
check('老存档没有 bestMoves 时用 moves 兜底',
  game.readLevelRecord(78).bestMoves === 9 && game.readLevelRecord(78).moves === 9,
  JSON.stringify(game.readLevelRecord(78)))

const gameSrcForBest = fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')
check('saveLevelProgress 写入 bestMoves 且只减不增',
  /bestMoves: bestMoves,/.test(gameSrcForBest) &&
  /Math\.min\(prevBestMoves, this\.moves\)/.test(gameSrcForBest),
  '写入语句缺失')
check('对比数据在存档被覆盖之前读取（否则「上次」永远等于「这次」）',
  gameSrcForBest.indexOf('const prevRecord = this.readLevelRecord') <
  gameSrcForBest.indexOf('this.saveLevelProgress()'))

// 排行榜位置条：只在开放数据域里算，主域不碰好友数据
const rankSrc = fs.readFileSync(path.join(ROOT, 'open-data/index.js'), 'utf8')
const rankSceneSrcForRank = fs.readFileSync(path.join(ROOT, 'js/ui/rank-scene.js'), 'utf8')
// 好友榜一直空白的根因：官方 UserGameData 给的是 KVDataList，旧代码只读 KVList，
// 解析出的 level 全是 0，紧接着被 filter(level > 0) 全丢光。
check('好友数据兼容官方 KVDataList 与旧 KVList 两种字段',
  /item\.KVDataList \|\| item\.KVList/.test(rankSrc))
check('好友昵称兼容 nickName / nickname 两种写法',
  /item\.nickName \|\| item\.nickname/.test(rankSrc))
check('也兼容关系链指南里的 data 对象口径',
  /item\.data && typeof item\.data === 'object'/.test(rankSrc))
check('真实好友全部展示，不按一屏行数截断（榜单靠滚动看全）',
  /const rows = realFriends\.slice\(\)/.test(rankSrc) &&
  !/realFriends\.slice\(0,/.test(rankSrc))
check('排行榜可滚动：矩形裁剪 + scrollY 偏移',
  /ctx\.clip\(\)/.test(rankSrc) &&
  /rowsTop \+ i \* ROW_HEIGHT - scrollY/.test(rankSrc) &&
  /const start = Math\.max\(0, Math\.floor\(scrollY \/ ROW_HEIGHT\)/.test(rankSrc))
check('开放数据域自己收不到触摸：滚动坐标由主域转发',
  /type: 'RANK_TOUCH'/.test(rankSceneSrcForRank) &&
  /postListTouch\('move', touch\)/.test(rankSceneSrcForRank) &&
  /function handleRankTouch/.test(rankSrc))
check('拖动只改 scrollY 并夹在 [0, maxScroll]',
  /Math\.max\(0, Math\.min\(maxScroll, dragOrigin\.scroll \+ \(dragOrigin\.y - msg\.y\)\)\)/.test(rankSrc))
check('内容超出一屏才画滚动条',
  /if \(maxScroll <= 0\) return/.test(rankSrc) && /function drawScrollBar/.test(rankSrc))
// 停在半行上会在表头下面挂一条没有文字的白边，看着像画错了
check('松手后滚动对齐整行，列表高度也取整行',
  /Math\.round\(scrollY \/ ROW_HEIGHT\) \* ROW_HEIGHT/.test(rankSrc) &&
  /Math\.min\(rowCount \* ROW_HEIGHT, contentHeight\)/.test(rankSrc))
check('排行榜位置条用的是已有好友数据（不新增接口）',
  /drawPositionBar/.test(rankSrc) && /computeSelfRank\(\)/.test(rankSrc))
check('位置条写人话（排第 N 名 / 超过 M 位）',
  /你排第 \$\{rank\} 名 · 超过了 \$\{beaten\} 位好友/.test(rankSrc), '文案没落到代码里')
// 一个都没超过时写「超过了 0 位好友」像嘲讽；写「共 N 位」又和名次 N+1 打架
check('一个都没超过时不写「超过了 0 位」',
  /你排第 \$\{rank\} 名 · 还没超过好友/.test(rankSrc))
check('没有好友数据时不画空条', /if \(!selfRecord \|\| !selfRecord\.level\) return layout\.y/.test(rankSrc))
// 自己在列表里，所以「被我超过的」= 总人数 - 我的名次（不是 -rank+1）
check('「超过 N 位」按 total - rank 算',
  /const beaten = Math\.max\(0, total - rank\)/.test(rankSrc))
check('名次与「共 N 位」按整张榜算（列表顺序与底部名次同一口径）',
  /const total = rankList\.length/.test(rankSrc) &&
  /rankList\.forEach\(\(item\) => \{\r?\n\s+if \(compareRank\(item, selfRecord\) < 0\) better\+\+/.test(rankSrc))

// 好友榜空白的**真正**根因在写侧：官方参数名是 KVDataList，写成 KVList 时
// 微信不报错、只当作「没有要写的数据」，一条都不托管。而关系链指南写明
// 「只有被托管过数据的用户才算玩过」，所以好友永远拉不到人。
const wechatSrcForRank = fs.readFileSync(path.join(ROOT, 'js/utils/wechat-service.js'), 'utf8')
check('上报写入用官方参数名 KVDataList（写 KVList 会被静默忽略）',
  /KVDataList:\s*\[/.test(wechatSrcForRank) && !/KVList:\s*\[/.test(wechatSrcForRank),
  'setUserCloudStorage 的参数名写错了，云端一条都不会落库')

check('启动时补一次云端上报（历史玩过但没托管成功的好友能自动补登）',
  /this\.wechatService\.syncLocalRecord\(\)/.test(
    fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')))

check('进榜补发 SHOW_RANK（开放数据域首帧丢消息会表现为整页空白）',
  /scheduleRankRetry/.test(rankSceneSrcForRank) && /clearRankTimers/.test(rankSceneSrcForRank))

// ---------- 版式：表头 / 行 / 自己那行 ----------
//
// 玩家反馈：文案糊、表头又窄字又小、行也窄、看不出哪行是自己；
// 第二轮又指出「表头比行矮」和「自己那行太跳」。这里锁住：
//   步数列去掉、表头与行同宽但更高、字号只用整数、长昵称必须省略、自己那行只做轻提示。

check('步数列已去掉（表头与行都不再画步数）',
  !/fillText\('步数'/.test(rankSrc) && !/cols\.moves/.test(rankSrc) &&
  !/String\(item\.moves\)/.test(rankSrc))
check('表头与行同宽（都取 layout 整宽，没有内缩）',
  !/ROW_INSET/.test(rankSrc) &&
  /roundRect\(layout\.x, y, layout\.width, HEADER_HEIGHT/.test(rankSrc) &&
  /const left = layout\.x\r?\n\s+const width = layout\.width/.test(rankSrc))
check('表头比行高（表头 56 > 行卡片 48，反了就成被压扁的一条）',
  /const HEADER_HEIGHT = 56/.test(rankSrc) &&
  /const ROW_HEIGHT = 56/.test(rankSrc) &&
  /const rowHeight = ROW_HEIGHT - 8/.test(rankSrc))
check('表头 / 行 / 自己那行共用同一份列坐标（否则竖线对不齐）',
  /function getColumns/.test(rankSrc) &&
  (rankSrc.match(/getColumns\(\)/g) || []).length >= 3)
check('字号只用整数（分数字号在部分机型上栅格化发毛）',
  /size -= 1/.test(rankSrc) && !/\d\.\d+px \$\{STYLE\.font\}/.test(rankSrc))
// 微信昵称能长到 20+ 字，不截断会直接压到「关卡」列上
check('长昵称截断并补省略号（…），量宽度用当前字号',
  /function ellipsis\(text, maxWidth\)/.test(rankSrc) &&
  /measureText\(result \+ '…'\)/.test(rankSrc) &&
  /ellipsis\(item\.nickName, cols\.nameMax/.test(rankSrc))

// ---------- 自己就是列表里的一行 ----------
//
// 玩家反馈：列表第 5 个是自己的昵称，底部又单独钉了一行「我的成绩 第 4 名」。
// 实测 getFriendCloudStorage **会把自己也返回**，所以正确的做法是给自己那一行
// 打标记（浅薄荷底 + 昵称后「我」小胶囊），而不是另起一行。

check('自己在列表里就地打标记（markSelfRow），不另起底部横条',
  /function markSelfRow/.test(rankSrc) &&
  /rows\[idx\]\.self = true/.test(rankSrc) &&
  !/function drawSelfRow/.test(rankSrc))
check('自己那行和普通行同一套卡片，只换底色 + 「我」小胶囊',
  /if \(item\.self\) \{/.test(rankSrc) &&
  /ctx\.fillStyle = 'rgba\(214, 242, 234, 0\.96\)'/.test(rankSrc) &&
  /drawSelfTag\(cols\.name \+ ctx\.measureText\(name\)\.width \+ 6/.test(rankSrc))
// 接口没返回自己（老版本 / 授权范围不同）时按同一口径插进列表，仍然是一行普通数据
check('接口没返回自己时按同一口径插进列表，而不是钉在底部',
  /rows\.push\(\{\r?\n\s+nickName: '我的成绩'/.test(rankSrc) &&
  /rows\.sort\(compareRank\)/.test(rankSrc))
// 名次就是列表下标：不再给自己「让位」，否则会跳过一名（列表第 5 个却显示第 4 名）
check('名次就是列表下标（不再为底部横条让位）',
  /const rank = index \+ 1/.test(rankSrc) &&
  !/index \+ 1 >= selfRankInBoard/.test(rankSrc))

// ---------- 榜里必须有「我」 ----------
//
// 玩家反馈「榜上没有我」的根因：主域传的 self 来自**本地存档**，
// 清过缓存 / 换设备 / 刚装预览包时是空的（level 0），
// 于是位置条和「我的成绩」整行都被 `!selfRecord.level` 直接跳过。
// 开放数据域能用 wx.getUserCloudStorage 读到自己的云端托管记录，正好兜这个底。

check('用自己的云端托管记录兜底（getUserCloudStorage 只能在开放数据域调用）',
  /wx\.getUserCloudStorage\(\{/.test(rankSrc) &&
  /function loadSelfCloudRecord/.test(rankSrc) &&
  /cloudSelf = \{/.test(rankSrc))
check('本地为空时直接用云端记录，否则取两者里更靠前的',
  /if \(!local \|\| !local\.level\) return cloud \|\| local/.test(rankSrc) &&
  /return compareRank\(local, cloud\) <= 0 \? local : cloud/.test(rankSrc))
check('读自己记录有 300ms 兜底，接口异常也不阻塞榜单',
  /setTimeout\(finish, 300\)/.test(rankSrc) && /let called = false/.test(rankSrc))
check('重复消息不会把合并后的自己覆盖回空的本地值',
  /localSelf = data\.self \|\| null/.test(rankSrc) &&
  /selfRecord = mergeSelfRecord\(\)/.test(rankSrc))

// 表头字号：11~13px 在真机上太小，要和行内数值同档
const headerBody = (rankSrc.match(/function drawHeader[\s\S]*?\n\}/) || [''])[0]
check('表头字号 15px（和行内数值同档）',
  /bold 15px/.test(headerBody), '表头字号又缩回去了')

// ---------- 闪屏：同一次进榜的补发消息不能重新拉数据 ----------
//
// 主域为了防首帧丢消息会补发 2 次 SHOW_RANK，授权通过后还会再补一次。
// 每条都重新拉数据 = 先清画布画「加载中」再画回来，玩家看到的就是「闪一下没了又有了」。

check('同一次进榜的补发只重画，不重新拉数据（闪屏根因）',
  /if \(hasRendered && session === rankSession\)/.test(rankSrc) &&
  /rankSession = session/.test(rankSrc))
check('已有内容时加载不先清屏（否则再次进榜会白一下再出数据）',
  /if \(!rankList\.length\) \{\r?\n\s+clearCanvas\(\)\r?\n\s+drawMessage\('加载中\.\.\.'\)/.test(rankSrc))
check('主域每轮进榜换一个 session 标识，重发沿用同一个',
  /session: this\.rankSession/.test(rankSceneSrcForRank) &&
  /this\.rankSession = Date\.now\(\)/.test(rankSceneSrcForRank))

// ---------- 幽灵玩家（补位，不是主角） ----------
//
// 四条硬要求：
//   1. 只在真实好友 < MIN_ROWS 时补位，真实好友够多时一个都不加
//   2. 补进来的人和真实好友同口径重排，不露补位痕迹
//   3. 数据自洽：榜首够得着、星数 ≤ 3×关卡、步数像人打的
//   4. 看不出是假的：不打「示例」标记，且榜单会随时间/进度变化

check('真实好友不足 MIN_ROWS 才补位，够了就一个都不加',
  /if \(rows\.length >= MIN_ROWS\) return rows/.test(rankSrc) &&
  /const target = Math\.max\(MIN_ROWS, visibleRows\)/.test(rankSrc))
check('补位的人和真实好友同口径重排（不露补位痕迹）',
  /rows\.concat\(ghosts\)\.sort\(compareRank\)/.test(rankSrc))
check('幽灵昵称多样：池子够大且长度/风格混杂（含英文名与长句）',
  /VIRTUAL_NAME_POOL/.test(rankSrc) &&
  /'Kevin'/.test(rankSrc) && /'今天也要加油鸭'/.test(rankSrc) && /'小鱼干'/.test(rankSrc))
check('幽灵榜首最多比玩家高 3 关（玩家不足 5 关时只高 2 关）',
  /const lead = base < 5 \? 2 : 3/.test(rankSrc))
check('幽灵按各自倍率跟着玩家推进（玩家推关时名次会真的变）',
  /const VIRTUAL_RATES = \[1\.16, 1\.09, 1\.03, 0\.97, 0\.92, 0\.87, 0\.82/.test(rankSrc) &&
  /const rate = VIRTUAL_RATES\[i % VIRTUAL_RATES\.length\] \* \(0\.98 \+ rand\(\) \* 0\.04\)/.test(rankSrc) &&
  /Math\.min\(base \+ lead, raw\)/.test(rankSrc))
check('幽灵星数约束在 2~3 星/关（不会出现 Lv.9 却有 80 颗星）',
  /Math\.min\(rowLevel \* 3, Math\.round\(rowLevel \* \(2 \+ rand\(\) \* 0\.9\)\)\)/.test(rankSrc))
check('幽灵会「继续玩」：按周浮动关卡、按天微调星数（不是写死的）',
  /const weekIndex = Math\.floor\(dayIndex \/ 7\)/.test(rankSrc) &&
  /const wobble = Math\.floor\(weekRand\(\) \* 3\) - 1/.test(rankSrc) &&
  /const dayRand = makeRandom\(virtualSeed \+ dayIndex \* 7919\)/.test(rankSrc))
check('幽灵种子与时间都由主域传入（开放数据域没有本地存储）',
  /seed:\s*this\.wechatService[\s\S]{0,60}getRankSeed/.test(rankSceneSrcForRank) &&
  /now: Date\.now\(\)/.test(rankSceneSrcForRank) &&
  /getRankSeed\(\)/.test(wechatSrcForRank))
check('幽灵与真实好友不可区分：不打「示例」标记、不另起提示条',
  !/示例榜/.test(rankSrc) && !/drawVirtualTag/.test(rankSrc) && !/部分示例/.test(rankSrc))

// 恢复现场
game.checkinManager.record = ciBackup.record
foodMgr.food = ciBackup.food
foodMgr.dailyGiftDate = ciBackup.date
rs.setComparison(null)


// ---------- [32] P1：雪花钱 / 外观商城 / 皮肤真实生效 ----------
//
// 「真实生效」= 买了之后，绘制层拿到的颜色 / 配件真的变了。
// 所以这里不测「有没有写进存档」，测的是 `getEquippedAccessoryId()` 这类快照函数。
console.log('\n[32] P1（雪花钱 / 外观商城 / 皮肤真实生效）')

const coinMod = (await loadModule(path.join(ROOT, 'js/utils/coin-manager.js'))).namespace
const CoinManagerClass = coinMod.default
const { COIN_REWARD } = coinMod

const wallet = new CoinManagerClass()
wallet.reset()
check('新存档雪花钱为 0', wallet.get() === 0, `${wallet.get()}`)
wallet.add(60, 'test')
check('发放后到账', wallet.get() === 60, `${wallet.get()}`)
check('非正数不发放', wallet.add(0) === 0 && wallet.add(-5) === 0 && wallet.get() === 60)
check('单次发放封顶 500（防手滑多打一个 0）', wallet.add(99999) === 500, `${wallet.add(0)}`)

wallet.reset()
wallet.add(50)
check('扣款：余额不足返回 false 且不动余额',
  wallet.spend(60) === false && wallet.get() === 50, `${wallet.get()}`)
check('扣款：余额足够时扣干净', wallet.spend(50) === true && wallet.get() === 0)

check('产出表：首通 1 / 首三星 2 / 成就 5 / 新手 60',
  COIN_REWARD.firstClear === 1 && COIN_REWARD.firstThreeStar === 2 &&
  COIN_REWARD.achievement === 5 && COIN_REWARD.starter === 60,
  JSON.stringify(COIN_REWARD))
check('D1 预算够买最便宜的一件（新手礼 60 + 首通 3×1 ≥ 60，且不必打三星）',
  COIN_REWARD.starter + COIN_REWARD.firstClear * 3 >= 60)

const skinMod = (await loadModule(path.join(ROOT, 'js/utils/skin-manager.js'))).namespace
const SkinManagerClass = skinMod.default
const { SKIN_ITEMS, SKIN_CATEGORIES, TRAY_PALETTES, BG_PALETTES } = skinMod

check('商品 id 唯一', new Set(SKIN_ITEMS.map(i => i.id)).size === SKIN_ITEMS.length)
check('每件商品都落在合法分类里',
  SKIN_ITEMS.every(i => SKIN_CATEGORIES.indexOf(i.category) >= 0))
check('非限定商品都有正价格', SKIN_ITEMS.filter(i => !i.limited).every(i => i.price > 0))
check('限定商品没有价格（商城不可购买）',
  SKIN_ITEMS.filter(i => i.limited).every(i => !i.price))
check('三个页签都有商品（不会点开是空的）',
  SKIN_CATEGORIES.every(c => SKIN_ITEMS.some(i => i.category === c)))

// 收集线的长度必须长于主线前 60 关：玩家反馈「雪花币太容易获得，皮肤很快就买齐了」。
// 这里用最保守的口径（只算首通 + 首通三星，不含成就 / 签到 / 新手礼）兜住：
// 全三星打通 60 关也买不齐全部外观。
const purchasableItems = SKIN_ITEMS.filter(i => !i.limited)
const catalogTotal = purchasableItems.reduce((sum, i) => sum + i.price, 0)
const coinsAt60 = (COIN_REWARD.firstClear + COIN_REWARD.firstThreeStar) * 60
check('收集线长于前 60 关（全三星通 60 关也买不齐全部外观）',
  coinsAt60 < catalogTotal, `${coinsAt60} vs ${catalogTotal}`)
check('最便宜的一件 = 新手礼的 60（D1 必须能买下第一件）',
  Math.min(...purchasableItems.map(i => i.price)) === COIN_REWARD.starter,
  `${Math.min(...purchasableItems.map(i => i.price))}`)

// 展台皮肤必须暖色（R > G > B 且 R-B 有差距），否则会被读成地板 / 冰块
const rgb = (hex) => {
  const h = hex.replace('#', '')
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16))
}
const trayWarm = Object.keys(TRAY_PALETTES).every((id) => {
  const p = TRAY_PALETTES[id]
  return [p.top, p.bottom].every((hex) => {
    const [r, g, b] = rgb(hex)
    return r > g && g > b && r - b > 40
  })
})
check('每套展台皮肤都是暖色（R>G>B）', trayWarm, Object.keys(TRAY_PALETTES).join(','))

check('背景皮肤都有三档色标',
  Object.keys(BG_PALETTES).every(id => {
    const p = BG_PALETTES[id]
    return !!p.top && !!p.mid && !!p.bottom
  }))
check('每套背景皮肤都有 4 档色标（青→紫→蓝 / 亮蓝→靛黑）',
  Object.keys(BG_PALETTES).every(id => {
    const stops = BG_PALETTES[id].stops
    return Array.isArray(stops) && stops.length >= 4 &&
      stops.every(s => s.length === 2 && s[0] >= 0 && s[0] <= 1 && /^#[0-9A-Fa-f]{6}$/.test(s[1]))
  }))
check('默认托盘不再是珊瑚色（买了珊瑚皮肤才有升级感）', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'js/runtime/target.js'), 'utf8')
  return /const PLATE_TOP = '#FFF6E6'/.test(src) && /const PLATE_EDGE = 'rgba\(201, 146, 58/.test(src)
})())
check('珊瑚 / 姜饼 / 礼盒托盘都有专属纹理（drawTrayTexture 认全部 4 种）', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'js/ui/skin-art.js'), 'utf8')
  return /TRAY_TEXTURE_IDS = \['tray_shell', 'tray_coral', 'tray_ginger', 'tray_gift'\]/.test(src) &&
    /id === 'tray_ginger'/.test(src) && /id === 'tray_gift'/.test(src)
})())
check('贝壳托盘与深海夜价格已互换（260 / 380）',
  SKIN_ITEMS.find(i => i.id === 'tray_shell').price === 260 &&
  SKIN_ITEMS.find(i => i.id === 'bg_deep').price === 380)
check('圣诞新品齐备：姜饼托盘 / 礼盒托盘 / 圣诞夜',
  ['tray_ginger', 'tray_gift', 'bg_xmas'].every(id => {
    const item = SKIN_ITEMS.find(i => i.id === id)
    return !!item && item.price > 0 && !!TRAY_PALETTES[id] === (item.category === 'stage') &&
      (item.category === 'stage' ? true : !!BG_PALETTES[id])
  }))
check('水体色标遵循上浅下深（自然透光规律，含圣诞夜/迎春）', (() => {
  const lum = hex => {
    const h = hex.replace('#', '')
    const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16))
    return 0.299 * r + 0.587 * g + 0.114 * b
  }
  return Object.keys(BG_PALETTES).every(id => {
    const s = BG_PALETTES[id].stops
    return lum(s[0][1]) > lum(s[s.length - 1][1]) + 40
  })
})())
const skinArtMod = (await loadModule(path.join(ROOT, 'js/ui/skin-art.js'))).namespace
check('节日企鹅配件齐备且都能画出来（麋鹿角/冬青花环/桃花枝/醒狮帽）',
  ['antlers', 'holly', 'blossom', 'lion_hat'].every(id => {
    const item = SKIN_ITEMS.find(i => i.id === id)
    return !!item && item.category === 'penguin' && item.price > 0 &&
      skinArtMod.drawPenguinAccessory(makeCtx(), id) === true
  }))
check('迎春海域背景已上架且 4 档色标齐全',
  SKIN_ITEMS.some(i => i.id === 'bg_spring' && i.category === 'bg' && i.price > 0) &&
  Array.isArray(BG_PALETTES.bg_spring.stops) && BG_PALETTES.bg_spring.stops.length === 4)
check('毛线帽 / 醒狮帽的折边下移到头顶最宽处（不再悬浮）', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'js/ui/skin-art.js'), 'utf8')
  return /ctx\.ellipse\(0, -22\.2, 14\.4, 3\.6/.test(src) &&
    /ctx\.ellipse\(0, -22\.2, 15, 3\.8/.test(src)
})())

// ---- 购买 / 穿戴 ----
const wallet2 = new CoinManagerClass()
wallet2.reset()
wallet2.add(100)

const skins = new SkinManagerClass(wallet2)
skins.reset()
check('初始没有外观', skins.owns('hat_winter') === false)

const buyResult = skins.buy('hat_winter')
check('购买成功并扣款', buyResult.ok === true && wallet2.get() === 40, `余额 ${wallet2.get()}`)
check('买完自动穿上（不然玩家会以为没生效）', skins.isEquipped('hat_winter'))
check('绘制层快照立刻变成该配件',
  skinMod.getEquippedAccessoryId() === 'hat_winter', `${skinMod.getEquippedAccessoryId()}`)
check('已拥有再买 → owned', skins.buy('hat_winter').reason === 'owned')
check('限定品买不到 → limited', skins.buy('hat_santa').reason === 'limited')
check('钱不够 → poor', skins.buy('tray_shell').reason === 'poor')
check('未拥有的不能穿', skins.equip('glasses_round') === false)

skins.grant('glasses_round')
check('同一分类换装：旧的不再算穿着',
  skins.equip('glasses_round') && skins.isEquipped('glasses_round') === true)
check('快照跟着换', skinMod.getEquippedAccessoryId() === 'glasses_round')
check('卸下 → 快照变 null',
  skins.unequip('penguin') === true && skinMod.getEquippedAccessoryId() === null,
  `${skinMod.getEquippedAccessoryId()}`)

// 展台与背景的快照
skins.grant('tray_coral')
skins.equip('tray_coral')
check('展台快照给出暖色配色', skinMod.getCurrentTrayPalette() === TRAY_PALETTES.tray_coral)
check('展台 id 传给纹理层', skinMod.getCurrentTrayId() === 'tray_coral')

skins.grant('bg_aurora')
skins.equip('bg_aurora')
check('背景快照给出三档色标', skinMod.getCurrentBgPalette() === BG_PALETTES.bg_aurora)
check('背景缓存 key 会变（换了水色不换 key 就永远是旧图）',
  /const bgKey = getCurrentBgId\(\) \|\| 'default'/.test(
    fs.readFileSync(path.join(ROOT, 'js/ui/theme.js'), 'utf8')) &&
  /ocean@\$\{width\}x\$\{height\}#\$\{bgKey\}/.test(
    fs.readFileSync(path.join(ROOT, 'js/ui/theme.js'), 'utf8')))

// ---- 存档自愈：已购买的外观不能「失效」 ----
// 只可能是两次 setStorageSync 之间被打断（owned 写失败 / 老存档迁移）。
// 旧实现会把 equipped 里「不在 owned」的项静默丢掉，玩家看到的就是「我买的东西没了」。
{
  const origOwned = wx.getStorageSync('ownedSkins')
  const origEquipped = wx.getStorageSync('equippedSkin')
  wx.setStorageSync('ownedSkins', [])
  wx.setStorageSync('equippedSkin', { penguin: 'hat_winter', stage: null, bg: null })
  const healed = new SkinManagerClass(wallet2)
  check('穿戴记录在、owned 丢了 → 自动补回（已购买的外观不会失效）',
    healed.owns('hat_winter') === true && healed.isEquipped('hat_winter') === true,
    JSON.stringify(healed.owned))
  check('补回后立刻回写存档',
    (wx.getStorageSync('ownedSkins') || []).indexOf('hat_winter') >= 0,
    JSON.stringify(wx.getStorageSync('ownedSkins')))
  check('补回后绘制层快照生效（不用重进游戏）',
    skinMod.getEquippedAccessoryId() === 'hat_winter', `${skinMod.getEquippedAccessoryId()}`)

  // 还原存档与快照，后面的商城用例继续用原实例
  wx.setStorageSync('ownedSkins', origOwned)
  wx.setStorageSync('equippedSkin', origEquipped)
  skins.syncCurrent()
}

// ---- 商城场景 ----
const ShopSceneClass = (await loadModule(path.join(ROOT, 'js/ui/shop-scene.js'))).namespace.default
const shop = new ShopSceneClass({ switchTo() {} }, skins, wallet2)
shop.onEnter()

check('默认停在企鹅页签', shop.activeTab === 'penguin')
check('页签只返回本类商品',
  shop.getVisibleItems().every(i => i.category === 'penguin'))
check('卡片按 2 列排布', shop.getCardRect(1).x > shop.getCardRect(0).x)
check('第二行在第一行下面', shop.getCardRect(2).y > shop.getCardRect(0).y)
check('卡片不越出面板（右）',
  shop.getCardRect(1).x + shop.getCardRect(1).w <= 16 + 343)
check('卡片不越出面板（下）',
  shop.getCardRect(3).y + shop.getCardRect(3).h <= 64 + 580)

const santa = SKIN_ITEMS.find(i => i.id === 'hat_santa')
check('限定未拥有 → 按钮写「满签获得」', shop.getCardState(santa).kind === 'limited')
check('点限定不会扣钱', (() => {
  const before = wallet2.get()
  shop.handleItemTap(santa)
  return wallet2.get() === before && !skins.owns('hat_santa')
})())

// 在商城里买一件（用耳机 —— 前面的用例没 grant 过它）
const headphones = SKIN_ITEMS.find(i => i.id === 'headphones')
wallet2.add(headphones.price + 50)
const beforeCoins = wallet2.get()
shop.handleItemTap(headphones)
check('商城点击能真的买到 + 扣款',
  skins.owns('headphones') && wallet2.get() === beforeCoins - headphones.price,
  `${beforeCoins} → ${wallet2.get()}`)
check('买完立刻是「已穿戴」', shop.getCardState(headphones).kind === 'equipped')
check('已穿戴卡片按钮写「恢复默认」（不用猜再点一下会怎样）',
  shop.getCardState(headphones).text === '恢复默认')

shop.handleItemTap(headphones)
check('点「恢复默认」真的卸下并回到空快照',
  shop.getCardState(headphones).kind === 'owned' &&
  !skins.isEquipped('headphones') &&
  skinMod.getEquippedAccessoryId() === null)

// 页签切换 + 命中测试
const tabHit = shop.hitTest({ clientX: 34 + 5, clientY: 126 + 16 })
check('点页签能切分类', tabHit && tabHit.type === 'tab' && tabHit.key === 'penguin')
shop.activeTab = 'stage'
check('切到展台页签拿到展台商品',
  shop.getVisibleItems().every(i => i.category === 'stage') && shop.getVisibleItems().length > 0)

const cardHit = shop.hitTest({ clientX: 34 + 20, clientY: 172 + 20 })
check('点卡片命中商品', cardHit && cardHit.type === 'item')

const outsideHit = shop.hitTest({ clientX: 5, clientY: 5 })
check('点面板外返回 outside（用于关闭）', outsideHit && outsideHit.type === 'outside')

// 冒烟渲染：布局里的每一步都要能不抛错地画完（桩上下文接住所有绘制调用）
try {
  shop.render(makeCtx())
  check('商城整屏渲染不抛错', true)
} catch (e) {
  check('商城整屏渲染不抛错', false, e.message)
}

// 展台 / 背景页签含圣诞新品，纹理与色卡路径都要能走通
;['stage', 'bg'].forEach((tab) => {
  shop.activeTab = tab
  try {
    shop.render(makeCtx())
    check(`商城「${tab}」页签渲染不抛错（含圣诞新品）`, true)
  } catch (e) {
    check(`商城「${tab}」页签渲染不抛错（含圣诞新品）`, false, e.message)
  }
})
shop.activeTab = 'penguin'

// ---- 商城网格上下滚动（企鹅页签 8 件 = 4 行，可视 2 行） ----
shop.resetScroll()
check('企鹅页签超过 4 件且可上下滚动',
  shop.getVisibleItems().length >= 6 && shop.getMaxScroll() > 0,
  `${shop.getVisibleItems().length} 件 / max ${shop.getMaxScroll()}`)

let tapDuringDrag = 0
const origHandleTap = shop.handleItemTap
shop.handleItemTap = () => { tapDuringDrag++ }
shop.onTouchStart({ clientX: 100, clientY: 440 })
shop.onTouchMove({ clientX: 100, clientY: 410 })
shop.onTouchMove({ clientX: 100, clientY: 330 })
check('向上拖动 → scrollY 增大', shop.scrollY > 0, `${shop.scrollY}`)
shop.onTouchEnd({ clientX: 100, clientY: 330 })
check('拖动松手不触发点击购买', tapDuringDrag === 0, `${tapDuringDrag}`)
shop.handleItemTap = origHandleTap
shop.velocity = 0

check('滚动被夹在 [0, maxScroll] 内',
  shop.setScroll(99999) === shop.getMaxScroll() && shop.setScroll(-50) === 0,
  `${shop.getMaxScroll()}`)
shop.setScroll(shop.getMaxScroll())
const lastIdx = shop.getVisibleItems().length - 1
const lastRect = shop.getCardRect(lastIdx)
const lastHit = shop.hitTest({ clientX: lastRect.x + 20, clientY: lastRect.y + 20 })
check('滚到底部后最后一件商品可命中',
  !!lastHit && lastHit.type === 'item' && lastHit.item.id === shop.getVisibleItems()[lastIdx].id,
  JSON.stringify(lastHit && lastHit.type))
check('网格可视区外的位置（引导卡上）不会误命中卡片', (() => {
  const h = shop.hitTest({ clientX: 100, clientY: 530 })
  return !h || h.type !== 'item'
})())
shop.setScroll(120)
shop.onTouchEnd({ clientX: 150, clientY: 142 })
check('切换页签后滚动回到顶部', shop.activeTab === 'stage' && shop.scrollY === 0,
  `${shop.activeTab}/${shop.scrollY}`)
shop.activeTab = 'penguin'
shop.resetScroll()

const shopSrc = fs.readFileSync(path.join(ROOT, 'js/ui/shop-scene.js'), 'utf8')
check('商城标题显示为「商城」', /ctx\.fillText\('商城', PANEL\.x \+ 28, TITLE_Y\)/.test(shopSrc))
check('余额胶囊给关闭圆留出安全距（含判定外扩）', /CLOSE = \{[^}]*reserve: 50/.test(shopSrc))
check('展台卡片预览放小鱼，不再放蓝色冰块菱形', !/#BEEDFF/.test(shopSrc))
check('卡片预览有明确色系（不是浅色到白）',
  /penguin: \['#CDEEFF', '#EAF8FF'\]/.test(shopSrc))
check('钱不够的按钮是浅蓝不是灰', /poor: \{ bg: '#E6F4FF'/.test(shopSrc))
check('已穿戴按钮是浅薄荷绿（与满签浅紫同明度）', /equipped: \{ bg: '#D8F5EA'/.test(shopSrc))
check('可购买按钮也降到浅蓝', /buy: \{ bg: '#CFEBFF'/.test(shopSrc))
check('背景页签渐变收敛为柔和蓝灰（不带突兀紫）', /bg: \['#DFE9FB', '#EFF4FF'\]/.test(shopSrc))
check('三个页签各有浅色选中态（不再用深海军蓝）',
  /\{ key: 'penguin'[^}]*active: '#C8EAFF'/.test(shopSrc) &&
  /\{ key: 'stage'[^}]*active: '#FFDDBA'/.test(shopSrc) &&
  /\{ key: 'bg'[^}]*active: '#D9E7FB'/.test(shopSrc))
check('商城可见文案统一写「雪花币」',
  !/fillText\('[^']*雪花钱/.test(shopSrc) && !/showToast\(`雪花钱/.test(shopSrc))
check('页脚不再重复解释「恢复默认」（按钮已经写明）',
  !/已穿戴的卡片再点一次/.test(shopSrc))
check('两行页脚与引导卡之间留出匀称间距', /const FOOT_Y = 610/.test(shopSrc))
check('引导卡加高到 78 并给标题行/广告按钮留出上下间距',
  /const PLACEHOLDER = \{ x: 34, y: 520, width: 307, height: 78 \}/.test(shopSrc) &&
  /const AD_BTN = \{[^}]*height: 26 \}/.test(shopSrc))
check('商品角标三档都有商品落进来（涨价后阈值同步）',
  new Set(['hat_winter', 'tray_coral', 'bg_deep'].map(id =>
    shop.getItemTag(SKIN_ITEMS.find(i => i.id === id)).text)).size === 3)
check('前 20 关不再白拿一串成就（易得成就门槛已上调）', (() => {
  const ach = game.achievementManager.achievements
  const byId = id => ach.find(a => a.id === id)
  return /20 次/.test(byId('perfect_moves_10').description) &&
    /15 次/.test(byId('streak_10').description) &&
    /30 次/.test(byId('streak_50').description) &&
    byId('speed_master').minWins >= 15
})())
check('成就单次给币为 5❄（前 20 关原 9 个成就 = 90❄，现减半）',
  COIN_REWARD.achievement === 5, `${COIN_REWARD.achievement}`)
check('贝壳托盘有立体珍珠高光', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'js/ui/skin-art.js'), 'utf8')
  return /createRadialGradient/.test(src) && /珍珠高光/.test(src)
})())

// ---- 皮肤在企鹅绘制里真的生效 ----
const themeSrcP1 = fs.readFileSync(path.join(ROOT, 'js/ui/theme.js'), 'utf8')
check('drawPenguin 支持 accessory 参数（undefined = 用当前穿戴）',
  /options\.accessory === undefined \? getEquippedAccessoryId\(\)/.test(themeSrcP1))
check('配件沿用身体的姿态变换（否则 slide 时帽子会飘走）',
  /ctx\.translate\(0, -groundY \+ drop\)\s*\n\s*drawPenguinAccessory/.test(themeSrcP1))
check('展台皮肤走白名单配色，默认仍用 PLATE_*',
  /skin \? skin\.top : PLATE_TOP/.test(fs.readFileSync(path.join(ROOT, 'js/runtime/target.js'), 'utf8')))

// 恢复：别把测试里的外观留给后面的用例
skins.reset()
wallet2.reset()


// ---------- [33] 提示券：卡关给解法，不给命 ----------
console.log('\n[33] 提示券（卡关救助）')

const hintMod = (await loadModule(path.join(ROOT, 'js/utils/hint-manager.js'))).namespace
const HintManagerClass = hintMod.default
const { firstHintMove, currentHintMove, levelToBoard: toBoardFromLevel } = hintMod

const hints = new HintManagerClass()
hints.reset()
check('新存档没有提示券', hints.get() === 0)
check('没券时用不出来', hints.use() === false)
check('发券', hints.add(1, 'test') === 1 && hints.get() === 1)
check('用掉一张', hints.use() === true && hints.get() === 0)
check('非正数不发放', hints.add(0) === 0 && hints.add(-3) === 0 && hints.get() === 0)

// 连败补偿：同一关 3 次才给，且每关只给一次
hints.reset()
check('失败 1 次不给券', hints.registerFail(7) === false && hints.get() === 0)
check('失败 2 次不给券', hints.registerFail(7) === false && hints.get() === 0)
check('同一关第 3 次失败给 1 张', hints.registerFail(7) === true && hints.get() === 1)
check('同一关之后不再给（否则反复掉洞能刷券）',
  hints.registerFail(7) === false && hints.get() === 1)
check('换一关重新计数', hints.registerFail(8) === false && hints.get() === 1)

// 全局上限
hints.reset()
for (let lv = 100; lv < 130; lv++) {
  for (let i = 0; i < 3; i++) hints.registerFail(lv)
}
check('卡关补偿全局封顶 10 张', hints.get() === 10, `${hints.get()}`)

// 求解器：提示必须是「真解的第一步」
const hintLevelData = game.levelManager.getLevel(1)
const board1 = toBoardFromLevel(hintLevelData)
// 游戏里的换算与回归里那份手写实现必须一致 —— 两份不同步，提示会指到错的格子
check('游戏侧 levelToBoard 与回归侧实现一致',
  JSON.stringify(board1) === JSON.stringify(levelToBoard(hintLevelData)))
const solvedHint = solveBoard(board1, { withSolution: true })
const move1 = firstHintMove(hintLevelData)
check('第 1 关给出第一步方向', ['up', 'down', 'left', 'right'].indexOf(move1) >= 0, `${move1}`)
check('提示 = 最优解的第一步',
  move1 === solvedHint.solution[0], `${move1} vs ${solvedHint.solution[0]}`)
check('levelToBoard 换算后最优步数与原数据一致',
  solveBoard(board1).optimal === hintLevelData.optimal,
  `${solveBoard(board1).optimal}/${hintLevelData.optimal}`)
check('无解关卡不硬给方向', firstHintMove({ penguin: { x: 0, y: 0 }, stones: [], target: { x: 9999, y: 9999, width: 50, height: 50 }, obstacles: [] }) === null)

// 失败页：有券时第一个按钮变成「用提示重开」
const overScene = game.gameOverScene
overScene.setHintState(2)
check('有券 → 按钮文案带张数',
  /用提示重开 · 剩 2 张/.test(overScene.buttons[0].text), overScene.buttons[0].text)
check('有券 → 字号缩到 16，避免顶出按钮', overScene.buttons[0].fontSize === 16)
overScene.setHintState(0)
check('没券 → 回落「重新挑战」',
  /重新挑战/.test(overScene.buttons[0].text) && overScene.buttons[0].fontSize === 20,
  overScene.buttons[0].text)

// 成就口径：用过提示的关卡不计「精准操作」
const achManager = game.achievementManager
const statsBackup = JSON.parse(JSON.stringify(achManager.stats))
const beforePerfect = achManager.stats.perfectMoves
achManager.recordWin({ level: 9001, stars: 3, moves: 10, par: 10, time: 30, firstClear: true, hintUsed: true })
check('用过提示 → 完美步数不涨（否则等于用券买成就）',
  achManager.stats.perfectMoves === beforePerfect,
  `${beforePerfect} → ${achManager.stats.perfectMoves}`)
achManager.recordWin({ level: 9002, stars: 3, moves: 10, par: 10, time: 30, firstClear: true, undoUsed: false })
check('没用提示 → 完美步数照涨',
  achManager.stats.perfectMoves === beforePerfect + 1,
  `${achManager.stats.perfectMoves}`)
achManager.stats = statsBackup

// 签到第 2 天要真的发券 —— 这条曾经因为构造器少一个参数而静默失效过
const fakeHints = {
  total: 0,
  add(n) { this.total += n; return n },
  get() { return this.total },
  use() { return false }
}
const ciTicket = new CheckinManagerClass(foodMgr, null, null, fakeHints)
foodMgr.dailyGiftDate = ''
ciTicket.record = { lastDate: dayShift(-1), day: 1, totalDays: 1 }
const day2Claim = ciTicket.claim()
check('签到第 2 天发 1 张提示券',
  day2Claim.claimed && day2Claim.ticket === 1 && fakeHints.total === 1,
  JSON.stringify({ claimed: day2Claim.claimed, ticket: day2Claim.ticket, total: fakeHints.total }))
check('CheckinManager 收下了 hintManager（少传就静默不发）',
  new CheckinManagerClass(foodMgr).hintManager === null)

// game.js 接线
const gameSrcHint = fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')
check('通关时把 hintUsed 传给成就系统', /hintUsed: this\.hintUsed/.test(gameSrcHint))
check('走过一步后提示立刻消失（否则第二步会指错方向）',
  /提示只指一步[\s\S]{0,80}this\.hint = null/.test(gameSrcHint))
check('提示算不出来时把券退回（不能点了没反应还少一张）',
  /hintManager\.add\(1, '提示不可用退回'\)/.test(gameSrcHint))

// ---- 局中随时提示：基于当前局面、可连续用 ----
await game.loadLevel(1)
game.gameState = 'playing'
game.isPaused = false
game.hintManager = new HintManagerClass()
game.hintManager.reset()

// currentBoard 必须给出和初始盘面一致的格子布局（反算不能偏格）
const initLevel = game.levelManager.getLevel(1)
const rtBoard = game.currentBoard()
const expectBoard = toBoardFromLevel(initLevel)
check('currentBoard 企鹅格与初始盘面一致',
  rtBoard.penguin.col === expectBoard.penguin.col && rtBoard.penguin.row === expectBoard.penguin.row,
  JSON.stringify({ rt: rtBoard.penguin, expect: expectBoard.penguin }))
check('currentBoard 冰块格与初始盘面一致',
  JSON.stringify(rtBoard.stones) === JSON.stringify(expectBoard.stones))
check('currentBoard 目标格与初始盘面一致',
  JSON.stringify(rtBoard.target) === JSON.stringify(expectBoard.target),
  JSON.stringify({ rt: rtBoard.target, expect: expectBoard.target }))
check('currentBoard 障碍物只带 type + 格子',
  rtBoard.obstacles.every(o => typeof o.type === 'string' &&
    Number.isInteger(o.col) && Number.isInteger(o.row)))

// 当前局面求解 = 初始盘面第一步
check('currentHintMove 与 firstHintMove 在初始局面一致',
  currentHintMove(rtBoard) === firstHintMove(initLevel),
  `${currentHintMove(rtBoard)} / ${firstHintMove(initLevel)}`)

// 无券时不能提示，也不该抛错
check('无券时 useHint 返回 false', game.useHint() === false)

// 发 3 张券，连续用 3 次：每次都基于当前局面，且券逐张减少
game.hintManager.add(3, 'test')
game.gameState = 'playing'
const seq = []
for (let i = 0; i < 3; i++) {
  const ok = game.useHint()
  seq.push({ ok, dir: game.hint && game.hint.dir, left: game.hintManager.get() })
  // 不真的走棋，模拟「看完提示、企鹅站稳」——重复求解当前局面应当给同一方向
}
check('连续三次都能拿到提示（不止第一步）', seq.every(x => x.ok), JSON.stringify(seq))
check('每次提示都是合法方向', seq.every(x => ['up', 'down', 'left', 'right'].indexOf(x.dir) >= 0))
check('券逐张扣减 3→2→1→0',
  seq.map(x => x.left).join(',') === '2,1,0', seq.map(x => x.left).join(','))
check('无券后 useHint 再次失败', game.useHint() === false && game.hintManager.get() === 0)
check('用过提示标记 hintUsed（不计精准操作）', game.hintUsed === true)

// 动画中间态拒绝提示：不能被四舍五入到错误格子
game.hintManager.add(1, 'test')
game.gameState = 'playing'
game.penguin.isMoving = true
check('移动动画中不给提示', game.useHint() === false && game.hintManager.get() === 1)
game.penguin.isMoving = false
check('站稳后可提示', game.useHint() === true && game.hintManager.get() === 0)
game.hint = null
game.hintUsed = false

// HUD 提示按钮状态
check('HUD 提示按钮存在且读得到券数', (() => {
  const btn = game.gameHUD.actionButtons.find(b => b.id === 'hint')
  game.hintManager.add(2, 'test')
  game.syncUndoButton()
  const ok = btn && btn.badge === '×2' && btn.disabled === false
  game.hintManager.use()
  game.syncUndoButton()
  return ok && btn.badge === '×1'
})())
check('无券时 HUD 提示按钮置灰并写「无券」', (() => {
  game.hintManager.use()
  game.syncUndoButton()
  const btn = game.gameHUD.actionButtons.find(b => b.id === 'hint')
  return btn.disabled === true && btn.badge === '无券'
})())

game.hintManager.reset()
game.hint = null
game.hintUsed = false

hints.reset()
overScene.setHintState(0)

// ---------- P2：选关页（已通关的关卡可以回去补三星） ----------
console.log('\n[33] P2 选关页 / 已通关卡可重玩')

check('选关场景已注册', !!game.levelMapScene &&
  typeof game.levelMapScene.render === 'function')

const mapProgressBackup = wx.getStorageSync('gameProgress')
const mapLevel1Backup = wx.getStorageSync('level_1')
const mapLevel2Backup = wx.getStorageSync('level_2')
wx.setStorageSync('gameProgress', { unlockedLevel: 5, currentLevel: 5 })
wx.setStorageSync('level_1', { stars: 3, bestStars: 3, moves: 3, bestMoves: 3 })
wx.setStorageSync('level_2', { stars: 1, bestStars: 1, moves: 9, bestMoves: 9 })

check('getUnlockedLevel 读存档（首页「下一关」同一口径）',
  game.getUnlockedLevel() === 5, `${game.getUnlockedLevel()}`)
check('getLevelStars 读历史最高星',
  game.getLevelStars(1) === 3 && game.getLevelStars(2) === 1 && game.getLevelStars(4) === 0,
  `${game.getLevelStars(1)}/${game.getLevelStars(2)}/${game.getLevelStars(4)}`)

game.openLevelMap()
check('首页「选关」切到选关页',
  game.sceneManager.getCurrentSceneName() === 'levels',
  game.sceneManager.getCurrentSceneName())

const levelMap = game.levelMapScene
levelMap.onEnter()
check('选关页覆盖全部主线关卡',
  levelMap.stars.length === levelMap.totalLevels && levelMap.totalLevels === 200,
  `${levelMap.stars.length}/${levelMap.totalLevels}`)
check('已通关的关带着星数（补三星的目标一眼可见）',
  levelMap.stars[0] === 3 && levelMap.stars[1] === 1)
check('顶部进度写清「已通关 / 三星 / 总数」',
  /已通关 4 关/.test(levelMap.getSummaryText()) && /三星 1 关/.test(levelMap.getSummaryText()),
  levelMap.getSummaryText())

let mapRenderOk = true
try {
  game.render()
} catch (e) {
  mapRenderOk = false
  console.log('    选关页渲染异常:', e.message)
}
check('选关页整屏渲染不抛错', mapRenderOk)

// 关闭按钮与成就页同款（右上珊瑚 ✕），不再用 ‹ 返回箭头
const achClose = game.achievementScene.closeButton
check('选关页关闭按钮与成就页完全同款',
  !!levelMap.closeButton && !!achClose &&
  levelMap.closeButton.text === achClose.text &&
  levelMap.closeButton.bgColor === achClose.bgColor &&
  levelMap.closeButton.hoverColor === achClose.hoverColor &&
  levelMap.closeButton.borderColor === achClose.borderColor &&
  levelMap.closeButton.width === achClose.width &&
  levelMap.closeButton.height === achClose.height,
  `${levelMap.closeButton && levelMap.closeButton.text}`)

// 选关页标题此前写死在 stage() 设计坐标 y=18，比成就页/排行榜页的
// computeBoardLayout(vp).hudPanelY 低；高屏上差距还会被放大。
const achTitle = game.achievementScene.titlePanel
const mapRankTitle = game.rankScene.titlePanel
check('选关标题与成就页同高、同纵向基准',
  levelMap.titlePanel.y === achTitle.y &&
  levelMap.titlePanel.height === achTitle.height,
  `${levelMap.titlePanel.y}/${achTitle.y} · ${levelMap.titlePanel.height}/${achTitle.height}`)
check('三个二级页标题共用 hudPanelY（选关 / 排行榜 / 成就）',
  levelMap.titlePanel.y === mapRankTitle.y && mapRankTitle.y === achTitle.y,
  `${levelMap.titlePanel.y}/${mapRankTitle.y}/${achTitle.y}`)
check('选关关闭按钮与成就页同一水平线',
  levelMap.closeButton.y === achClose.y,
  `${levelMap.closeButton.y}/${achClose.y}`)

const levelMapSrc = fs.readFileSync(path.join(ROOT, 'js/ui/level-map-scene.js'), 'utf8')
check('选关顶部走原始坐标：renderHeader 在 stage.apply 之前、关闭按钮触摸不 unproject',
  levelMapSrc.indexOf('this.renderHeader(ctx)') < levelMapSrc.indexOf('s.apply(ctx)') &&
  /this\.closeButton\.onTouchStart\(touch\)/.test(levelMapSrc) &&
  /this\.closeButton\.onTouchEnd\(touch\)/.test(levelMapSrc))

const closeTap = {
  clientX: levelMap.closeButton.x + levelMap.closeButton.width / 2,
  clientY: levelMap.closeButton.y + levelMap.closeButton.height / 2
}
check('✕ 按在原始坐标上会被选关页接住', levelMap.onTouchStart(closeTap) === true)
levelMap.onTouchEnd(closeTap)
check('点 ✕ 回到首页', game.sceneManager.getCurrentSceneName() === 'menu',
  game.sceneManager.getCurrentSceneName())
game.openLevelMap()
levelMap.onEnter()

const firstCell = levelMap.cells.find(c => c.level === 1)
check('关卡格登记了命中区域', !!firstCell, `${levelMap.cells.length}`)
check('命中测试能取到第 1 关',
  !!levelMap.getCellAt(firstCell.x + firstCell.width / 2, firstCell.y + firstCell.height / 2))

// 滚动：内容比可视区高，拖动会滚且夹在 [0, maxScroll]
check('关卡太多时可以滚动', levelMap.maxScroll > 0, `${levelMap.maxScroll}`)
levelMap.scrollY = 0
levelMap.onTouchStart({ clientX: 100, clientY: 300 })
levelMap.onTouchMove({ clientX: 100, clientY: 200 })
check('向上拖动 → 内容上移', levelMap.scrollY === 100, `${levelMap.scrollY}`)
levelMap.onTouchMove({ clientX: 100, clientY: -100000 })
check('滚动夹在最大值', levelMap.scrollY === levelMap.maxScroll, `${levelMap.scrollY}`)
levelMap.onTouchMove({ clientX: 100, clientY: 100000 })
check('滚动不会出现负数', levelMap.scrollY === 0, `${levelMap.scrollY}`)

// 未解锁的关必须拦下（多一个入口不能变成跳关后门）
const levelBeforeLockedTap = game.currentLevel
game.startLevelFromMap(9)
check('未解锁的关点不进去',
  game.sceneManager.getCurrentSceneName() === 'levels' &&
  game.currentLevel === levelBeforeLockedTap,
  `${game.sceneManager.getCurrentSceneName()}/${game.currentLevel}`)

// 已通关的关可以直接回去重玩 —— 但入场费照扣，和「重玩」一致：
// 白送重玩会让「重刷同一关拿首通/三星奖励」变成零成本刷奖励的漏洞。
const origMapLevelCost = game.foodManager.getLevelCost
game.foodManager.getLevelCost = () => 2
game.foodManager.addFood('fish', 20)
const foodBeforeMap = game.foodManager.getTotalFood()
game.startLevelFromMap(2)
await new Promise(resolve => setTimeout(resolve, 20))
check('选关重玩照旧扣入场食物（与「重玩」一致，防零成本刷奖励）',
  game.foodManager.getTotalFood() === foodBeforeMap - 2,
  `${foodBeforeMap} → ${game.foodManager.getTotalFood()}`)
game.foodManager.getLevelCost = origMapLevelCost
check('点已通关的关能进对局',
  game.sceneManager.getCurrentSceneName() === 'game' && game.currentLevel === 2,
  `${game.sceneManager.getCurrentSceneName()}/${game.currentLevel}`)
check('进关后 gameState = playing 且没有残留暂停',
  game.gameState === 'playing' && game.isPaused === false,
  `${game.gameState}/${game.isPaused}`)

// 还原存档
wx.setStorageSync('gameProgress', mapProgressBackup)
wx.setStorageSync('level_1', mapLevel1Backup)
wx.setStorageSync('level_2', mapLevel2Backup)
game.backToMenu()

// ---------- [34] 广告位扩展（商城激励 / 插屏频控） ----------
console.log('\n[34] 广告位扩展（商城激励 / 插屏频控）')

const adPolicyBackup = storage.get('adPolicy')
const AdPolicyMod = await loadModule(path.join(ROOT, 'js/utils/ad-policy.js'))
const AdPolicyClass = AdPolicyMod.namespace.default
const { INTERSTITIAL_POLICY, SHOP_COIN_AD } = AdPolicyMod.namespace

const policy = new AdPolicyClass()
policy.reset()
const adT0 = 1_700_000_000_000

check('插屏初始不可展示（前 3 局保护）', policy.canShowInterstitial(adT0) === false)
for (let i = 0; i < 3; i++) policy.recordWin(adT0 + i * 1000)
check('前 3 次通关仍不弹插屏', policy.canShowInterstitial(adT0 + 4000) === false,
  JSON.stringify(policy.getState()))
policy.recordWin(adT0 + 5000)
check('第 4 次通关且未看过 → 可展示插屏', policy.canShowInterstitial(adT0 + 6000) === true)
policy.markInterstitialShown(adT0 + 6000)
check('插屏展示后立即不可再展示', policy.canShowInterstitial(adT0 + 7000) === false)
for (let i = 0; i < 3; i++) policy.recordWin(adT0 + 8000 + i * 1000)
check('间隔不足 3 分钟不展示', policy.canShowInterstitial(adT0 + 12000) === false)
check('间隔 ≥ 3 分钟且又通 3 局 → 可展示',
  policy.canShowInterstitial(adT0 + 6000 + INTERSTITIAL_POLICY.minIntervalMs) === true)
policy.markInterstitialShown(adT0 + 6000 + INTERSTITIAL_POLICY.minIntervalMs)
for (let i = 0; i < 3; i++) policy.recordWin(adT0 + 200000 + i * 1000)
check('每日 2 次上限：已展示 2 次后不再展示',
  policy.canShowInterstitial(adT0 + 10 * 60 * 1000) === false)

policy.reset()
for (let i = 0; i < 4; i++) policy.recordWin(adT0)
check('重置后第 4 局可展示', policy.canShowInterstitial(adT0) === true)
policy.recordRewardedShown(adT0)
check('刚看完激励视频 60 秒内不弹插屏',
  policy.canShowInterstitial(adT0 + 59 * 1000) === false)
check('激励冷却结束后恢复可展示',
  policy.canShowInterstitial(adT0 + 60 * 1000) === true)

check('商城广告每日 1 次，初始剩 1 次', policy.getShopCoinAdLeft() === 1)
check('商城广告领一次成功并扣次数',
  policy.claimShopCoinAd() === true && policy.getShopCoinAdLeft() === 0)
check('同一天再领被拒', policy.claimShopCoinAd() === false)
const policyReload = new AdPolicyClass()
check('商城广告次数持久化（重进仍是 0）', policyReload.getShopCoinAdLeft() === 0)

policy.state.date = '2000-1-1'
policy.state.interstitialCount = 2
policy.state.shopCoinCount = 1
policy.state.totalWins = 9
policy.save()
const policyNextDay = new AdPolicyClass()
const nextDayState = policyNextDay.getState()
check('跨天只清每日计数，累计通关数保留',
  policyNextDay.getShopCoinAdLeft() === 1 && nextDayState.totalWins === 9 &&
  nextDayState.interstitialCount === 0,
  JSON.stringify(nextDayState))

// ---- AdManager 插屏 ----
const adInterOff = new AdManager({})
adInterOff.init()
check('未配置插屏广告位时不可用', adInterOff.isInterstitialAvailable() === false)
check('未配置时 showInterstitialAd resolve(false)',
  (await adInterOff.showInterstitialAd()) === false)

let interCloseCb = null
let interErrCb = null
let interDestroyed = 0
wxBase.createInterstitialAd = () => ({
  load: () => Promise.resolve(),
  show: () => Promise.resolve(),
  onLoad() {},
  onError(cb) { interErrCb = cb },
  onClose(cb) { interCloseCb = cb },
  destroy() { interDestroyed++ }
})
const adInterOn = new AdManager({ interstitial: 'adunit-1234567890abcdef' })
adInterOn.init()
check('配置合法插屏广告位后可用', adInterOn.isInterstitialAvailable() === true)
const interShown = adInterOn.showInterstitialAd()
interCloseCb()
check('插屏关闭后 resolve(true)', (await interShown) === true)

const adBoth = new AdManager({
  rewardedVideo: 'adunit-1234567890abcdef',
  interstitial: 'adunit-1234567890abcdef'
})
adBoth.init()
interErrCb({ errCode: 1008, errMsg: 'not found' })
check('插屏致命错误只关闭插屏，不连坐激励视频',
  adBoth.isInterstitialAvailable() === false && adBoth.isRewardedVideoAvailable() === true)

const adInterSoft = new AdManager({ interstitial: 'adunit-1234567890abcdef' })
adInterSoft.init()
const interSoftPending = adInterSoft.showInterstitialAd()
interErrCb({ errCode: 1003, errMsg: 'no suitable ad' })
check('插屏非致命错误只结束本次，实例保留',
  (await interSoftPending) === false && adInterSoft.isInterstitialAvailable() === true)

// ---- 商城看广告入口 ----
let shopAdClicks = 0
shop.onWatchAd = () => { shopAdClicks++ }
shop.getAdState = null
check('未注入广告状态时隐藏看广告入口', shop.isAdButtonVisible() === false)
const adBtn = shop.getAdButtonRect()
const hiddenHit = shop.hitTest({ clientX: adBtn.x + 10, clientY: adBtn.y + 10 })
check('隐藏时点广告位不命中', !hiddenHit || hiddenHit.type !== 'ad')

shop.getAdState = () => ({ available: true, left: 1, reward: 10, dailyLimit: 1 })
check('广告可用时显示入口', shop.isAdButtonVisible() === true)
const adHit = shop.hitTest({ clientX: adBtn.x + adBtn.width / 2, clientY: adBtn.y + adBtn.height / 2 })
check('广告按钮可命中', !!adHit && adHit.type === 'ad', JSON.stringify(adHit))
shop.onTouchEnd({ clientX: adBtn.x + adBtn.width / 2, clientY: adBtn.y + adBtn.height / 2 })
check('点广告按钮触发 onWatchAd', shopAdClicks === 1, `${shopAdClicks}`)

shop.getAdState = () => ({ available: true, left: 0, reward: 10, dailyLimit: 1 })
try {
  shop.render(makeCtx())
  check('次数用完时商城渲染不抛错（显示今日已领完）', true)
} catch (e) {
  check('次数用完时商城渲染不抛错（显示今日已领完）', false, e.message)
}
shop.getAdState = null

// ---- game.js 接线 ----
check('game 持有广告频控实例', !!game.adPolicy)
check('game 的商城广告状态只有 adPolicy 一个来源',
  typeof game.shopScene.getAdState === 'function' &&
  typeof game.shopScene.onWatchAd === 'function' &&
  game.shopScene.getAdState().dailyLimit === SHOP_COIN_AD.dailyLimit)

const origAdAvailable = game.adAvailable
const origShowRewarded = game.adManager.showRewardedVideoAd
const origCoins = game.coinManager.get()
game.adPolicy.reset()
game.adAvailable = true
game.adManager.showRewardedVideoAd = () => Promise.resolve(true)
game.onShopWatchAd()
await new Promise(resolve => setTimeout(resolve, 0))
check('商城看广告完整观看 → +10❄',
  game.coinManager.get() === origCoins + SHOP_COIN_AD.reward,
  `${origCoins} → ${game.coinManager.get()}`)
check('商城看广告次数扣到 0', game.adPolicy.getShopCoinAdLeft() === 0)
game.onShopWatchAd()
await new Promise(resolve => setTimeout(resolve, 0))
check('每日 1 次上限：再点不重复发币',
  game.coinManager.get() === origCoins + SHOP_COIN_AD.reward)

// 插屏只在通关结算离开时触发，且等广告关闭后才跳转
const origInterAvailable = game.adManager.isInterstitialAvailable
const origShowInterstitial = game.adManager.showInterstitialAd
game.adPolicy.reset()
for (let i = 0; i < 4; i++) game.adPolicy.recordWin(adT0)
game.adManager.isInterstitialAvailable = () => true
let interResolve = null
game.adManager.showInterstitialAd = () => new Promise(resolve => { interResolve = resolve })
let leftResult = 0
game.leaveResultWithInterstitial(() => { leftResult = 1 })
check('插屏展示期间不立即跳转', leftResult === 0 && game.interstitialPending === true)
game.leaveResultWithInterstitial(() => { leftResult = 2 })
check('插屏展示中连点不会排两次跳转', leftResult === 0)
interResolve(true)
await new Promise(resolve => setTimeout(resolve, 0))
check('插屏关闭后才执行跳转并记一次展示',
  leftResult === 1 && game.interstitialPending === false &&
  game.adPolicy.getState().interstitialCount === 1,
  `${leftResult}/${game.interstitialPending}/${game.adPolicy.getState().interstitialCount}`)

game.adPolicy.reset()
let deniedResult = 0
game.leaveResultWithInterstitial(() => { deniedResult = 1 })
check('频控不满足时不展示插屏、直接跳转',
  deniedResult === 1 && game.adPolicy.getState().interstitialCount === 0)

// 还原
game.adAvailable = origAdAvailable
game.adManager.showRewardedVideoAd = origShowRewarded
game.adManager.isInterstitialAvailable = origInterAvailable
game.adManager.showInterstitialAd = origShowInterstitial
game.coinManager.coins = origCoins
game.coinManager.save()
if (adPolicyBackup === undefined) storage.delete('adPolicy')
else storage.set('adPolicy', adPolicyBackup)

// ---------- 存档版本迁移骨架 ----------
console.log('\n[存档迁移] 启动时版本迁移')
const MigrationMod = await loadModule(path.join(ROOT, 'js/utils/storage-migration.js'))
const {
  migrateStorage, getStorageVersion, CURRENT_STORAGE_VERSION,
  STORAGE_VERSION_KEY, CRITICAL_KEYS, MIGRATIONS
} = MigrationMod.namespace

// 备份现场，跑完还原（后面的断言不该受这里的假存档影响）
// 关键数据 + 现场已有的 level_* 都要清掉：迁移会扫 level_* 反推进度，
// 留着前面用例写进去的关卡存档会污染「最高通关」的计算
const migKeys = ['storageVersion', 'storageBackup_v0', 'storageBackup_v1']
CRITICAL_KEYS.forEach(k => { if (migKeys.indexOf(k) < 0) migKeys.push(k) })
Array.from(storage.keys()).forEach(k => {
  if (/^level_\d+$/.test(k) && migKeys.indexOf(k) < 0) migKeys.push(k)
})
const migBackup = new Map()
migKeys.forEach(k => { if (storage.has(k)) migBackup.set(k, storage.get(k)) })
const resetMigStorage = () => {
  migKeys.forEach(k => storage.delete(k))
  Array.from(storage.keys()).forEach(k => { if (/^level_\d+$/.test(k)) storage.delete(k) })
}
const restoreMigStorage = () => {
  migKeys.forEach(k => storage.delete(k))
  Array.from(storage.keys()).forEach(k => { if (/^level_\d+$/.test(k)) storage.delete(k) })
  migBackup.forEach((v, k) => storage.set(k, v))
}

check('迁移版本号与清单对齐（最后一条版本 = 当前版本）',
  CURRENT_STORAGE_VERSION >= 1 &&
  MIGRATIONS[MIGRATIONS.length - 1].version === CURRENT_STORAGE_VERSION &&
  MIGRATIONS.every((m, i) => i === 0 || m.version > MIGRATIONS[i - 1].version),
  JSON.stringify(MIGRATIONS.map(m => m.version)))

// 1) 全新玩家：只落版本号，不写任何业务默认值
resetMigStorage()
const migFresh = migrateStorage()
check('新玩家：版本从 0 升到当前版本',
  migFresh.from === 0 && migFresh.to === CURRENT_STORAGE_VERSION &&
  migFresh.applied.length === MIGRATIONS.length,
  JSON.stringify(migFresh))
check('新玩家：不凭空写业务 key（只搬不造）',
  !storage.has('snowCoins') && !storage.has('playerFood') &&
  !storage.has('gameProgress') && !storage.has('ownedSkins'))
check('新玩家：没有可备份数据时不写备份',
  migFresh.backupKey === '' && !storage.has('storageBackup_v0'))

// 2) 老玩家（v0 存档）：成果原样保留
resetMigStorage()
storage.set('gameProgress', { unlockedLevel: 42, currentLevel: 42 })
storage.set('snowCoins', '137')
storage.set('playerFood', { fish: 12, squid: 2 })
storage.set('ownedSkins', ['hat_winter', 'bg_aurora'])
storage.set('equippedSkin', { penguin: 'hat_winter', stage: null, bg: 'bg_aurora' })
const migLegacy = migrateStorage()
check('老玩家：版本升到当前', migLegacy.from === 0 && migLegacy.to === CURRENT_STORAGE_VERSION, JSON.stringify(migLegacy))
check('老玩家：关卡进度保留', storage.get('gameProgress').unlockedLevel === 42 &&
  storage.get('gameProgress').currentLevel === 42)
check('老玩家：雪花币保留且转成数字', storage.get('snowCoins') === 137 &&
  typeof storage.get('snowCoins') === 'number')
check('老玩家：食物保留', JSON.stringify(storage.get('playerFood')) === JSON.stringify({ fish: 12, squid: 2 }))
check('老玩家：已购外观与穿戴保留',
  JSON.stringify(storage.get('ownedSkins')) === JSON.stringify(['hat_winter', 'bg_aurora']) &&
  storage.get('equippedSkin').bg === 'bg_aurora')
check('老玩家：迁移前快照已写入（保留原始值）',
  migLegacy.backupKey === 'storageBackup_v0' &&
  storage.get('storageBackup_v0').data.snowCoins === '137' &&
  storage.get('storageBackup_v0').data.gameProgress.unlockedLevel === 42)

// 3) 幂等：再启动一次什么都不做
const migAgain = migrateStorage()
check('幂等：第二次启动不重复迁移', migAgain.from === CURRENT_STORAGE_VERSION &&
  migAgain.applied.length === 0 && storage.get('snowCoins') === 137)
check('幂等：已有快照不被覆盖', storage.get('storageBackup_v0').data.snowCoins === '137')

// 4) gameProgress 写坏：从 level_* 反推，不归零
resetMigStorage()
storage.set('gameProgress', 'corrupted')
storage.set('level_1', { stars: 3, bestStars: 3, moves: 4, bestMoves: 4 })
storage.set('level_3', { stars: 2, bestStars: 2, moves: 9, bestMoves: 9 })
migrateStorage()
const migRecovered = storage.get('gameProgress')
check('进度写坏时从 level_* 反推（最高通关 3 → 解锁 4）',
  migRecovered && migRecovered.unlockedLevel === 4 && migRecovered.currentLevel === 4,
  JSON.stringify(migRecovered))
check('进度写坏时不清空关卡成绩', storage.get('level_1').bestStars === 3 && storage.get('level_3').bestStars === 2)

// 5) 缺字段的进度对象：补齐但不改已有值
resetMigStorage()
storage.set('gameProgress', { unlockedLevel: 18 })
migrateStorage()
const migFilled = storage.get('gameProgress')
check('缺字段的进度：补 currentLevel，已有 unlockedLevel 不动',
  migFilled.unlockedLevel === 18 && migFilled.currentLevel === 18, JSON.stringify(migFilled))

// 6) 回退旧包（存档版本比当前包新）：跳过且不降版本
resetMigStorage()
storage.set('storageVersion', 99)
storage.set('snowCoins', '88')
const migNewer = migrateStorage()
check('存档版本更新时跳过迁移', migNewer.skipped === 'newer' && migNewer.applied.length === 0)
check('存档版本更新时版本号不被写回、数据不被改',
  storage.get('storageVersion') === 99 && storage.get('snowCoins') === '88')

// 7) 迁移抛错：停在旧版本，下次启动重跑
resetMigStorage()
storage.set('snowCoins', '50')
MIGRATIONS.unshift({ version: 0.5, name: '故意失败', up() { throw new Error('boom') } })
const migFailedRun = migrateStorage()
MIGRATIONS.shift()
check('迁移失败不抛异常、不涨版本',
  !!migFailedRun.error && migFailedRun.to === 0 && getStorageVersion() === 0,
  JSON.stringify({ to: migFailedRun.to, v: getStorageVersion() }))
check('迁移失败不破坏原始数据', storage.get('snowCoins') === '50')

restoreMigStorage()

// 源码级硬约束：只搬不删 / 启动顺序 / 不写死清理
const migSrc = fs.readFileSync(path.join(ROOT, 'js/utils/storage-migration.js'), 'utf8')
const gameSrcForMig = fs.readFileSync(path.join(ROOT, 'game.js'), 'utf8')
check('迁移模块不调用 clearStorage / removeStorage（只搬不删）',
  !/(clearStorage|removeStorage)(Sync)?\s*\(/.test(migSrc))
check('game.js 的 init() 在 initWechat 之前调用 migrateStorage',
  /init\(\)\s*\{[\s\S]*?migrateStorage\(\)[\s\S]*?this\.initWechat\(\)/.test(gameSrcForMig) &&
  gameSrcForMig.indexOf('migrateStorage()') < gameSrcForMig.indexOf('this.initWechat()'))
check('备份清单覆盖核心成果（关卡/雪花币/食物/外观）',
  ['gameProgress', 'snowCoins', 'playerFood', 'ownedSkins', 'checkin']
    .every(k => CRITICAL_KEYS.indexOf(k) >= 0))

// ---------- 2026-12-22 体力经济重调 ----------
//
// 玩家反馈：食物太容易获取，复活永远选食物，看广告复活几乎点不到。
// 实测现行参数 120 关模拟：平均食物 28/30、80% 关卡满仓、广告复活只占复活决策 2~6%。
// 调整：入场费上调、首通 2→1、教程关只给首通 1🐟、食物复活 10→20🐟、
// 失败结算页的看广告复活打通为「本关第二次机会」。
console.log('\n[42] 体力经济重调（产出收紧 / 复活定价 / 失败页广告复活）')

check('入场费上调为 0 / 2 / 3 / 4 / 6',
  ['tutorial', 'easy', 'medium', 'hard', 'expert'].map(d => fm.getLevelCost(d)).join(',') === '0,2,3,4,6',
  ['tutorial', 'easy', 'medium', 'hard', 'expert'].map(d => fm.getLevelCost(d)).join(','))

check('首通奖励 2 → 1，三星首通保持 3（1🦐）',
  fm.firstClearBonus === 1 && fm.firstThreeStarBonus === 3,
  `${fm.firstClearBonus}/${fm.firstThreeStarBonus}`)

const fmTut = new FoodMod.namespace.default()
fmTut.food = { fish: 0, shrimp: 0, squid: 0, goldfish: 0 }
const tutFirst = fmTut.calculateRewards(1, 5, 5, 10, {
  difficulty: 'tutorial', firstClear: true, firstThreeStar: true
})
check('教程关首通只给 1🐟（不再吃速度 / 首通 / 三星首通）',
  tutFirst.fish === 1 && tutFirst.shrimp === 0 && tutFirst.total === 1,
  JSON.stringify(tutFirst.details))
const tutReplay = fmTut.calculateRewards(1, 5, 5, 10, {
  difficulty: 'tutorial', firstClear: false, firstThreeStar: false
})
check('教程关重玩 0 奖励，且不计入连击',
  tutReplay.fish === 0 && tutReplay.total === 0 && fmTut.consecutiveWins === 0,
  `${tutReplay.total}/${fmTut.consecutiveWins}`)
const easyFirst = fmTut.calculateRewards(10, 10, 10, 20, {
  difficulty: 'easy', firstClear: true, firstThreeStar: true
})
check('简单关首通 6🐟 - 2🐟 入场 = 净 +4（原来 +6）',
  easyFirst.fish === 3 && easyFirst.shrimp === 1 && easyFirst.total === 6,
  JSON.stringify(easyFirst.details))

const rm = game.reviveManager
const rmBackup = {
  dailyRevive: { ...rm.dailyRevive },
  currentLevelRevived: rm.currentLevelRevived,
  currentLevelAdRevived: rm.currentLevelAdRevived
}
rm.resetData()
check('食物复活价 20🐟（占上限 30 的 2/3）', rm.foodCost === 20 && rm.getStatus().foodCost === 20, `${rm.foodCost}`)
check('本关未复活时，面板可看广告复活', rm.canRevive('watchAd') === true)
check('本关未复活时，失败页广告复活也可用', rm.canRevive('watchAd', { fromGameOver: true }) === true)

rm.currentLevelRevived = true
check('面板复活后，面板不再给任何复活',
  rm.canRevive('watchAd') === false && rm.canRevive('useFood') === false)
check('面板（食物）复活后，失败页仍可看一次广告复活',
  rm.canRevive('watchAd', { fromGameOver: true }) === true)
rm.currentLevelAdRevived = true
check('本关已看过广告复活后，失败页不再给第二次',
  rm.canRevive('watchAd', { fromGameOver: true }) === false)

rm.resetLevelRevive()
rm.dailyRevive.watchAd = rm.dailyLimits.watchAd
check('今日 5 次广告复活用完后，面板与失败页都不可用',
  rm.canRevive('watchAd') === false && rm.canRevive('watchAd', { fromGameOver: true }) === false,
  `remaining=${rm.getRemainingCount('watchAd')}`)

rm.dailyRevive = rmBackup.dailyRevive
rm.currentLevelRevived = rmBackup.currentLevelRevived
rm.currentLevelAdRevived = rmBackup.currentLevelAdRevived
rm.saveDailyRevive()

check('看广告换食物给 15🐟（max(15, 入场费)）',
  game.getAdFoodReward(2) === 15 && game.getAdFoodReward(6) === 15 && game.getAdFoodReward(20) === 20,
  `${game.getAdFoodReward(2)}/${game.getAdFoodReward(6)}/${game.getAdFoodReward(20)}`)

game.reviveScene.setRestartCost(4)
check('复活面板同步重开消耗（放弃重玩副标题用）',
  game.reviveScene.restartCost === 4, `${game.reviveScene.restartCost}`)
try {
  game.reviveScene.show()
  game.reviveScene.render(makeCtx())
  game.reviveScene.hide()
  check('复活面板（含重开消耗副标题）渲染不抛错', true)
} catch (e) {
  game.reviveScene.hide()
  check('复活面板（含重开消耗副标题）渲染不抛错', false, e.message)
}
game.reviveScene.setRestartCost(0)
check('0 费教程关重开消耗同步为 0', game.reviveScene.restartCost === 0)

// ---- 成就奖励改版：只发雪花币、不再发食物 ----
const achDefs = game.achievementManager.achievements
check('15 个成就全部只发雪花币（5❄），不带任何食物奖励',
  achDefs.length === 15 && achDefs.every(a => a.reward &&
    a.reward.coins === COIN_REWARD.achievement &&
    !a.reward.fish && !a.reward.shrimp && !a.reward.squid && !a.reward.goldfish),
  achDefs.filter(a => !a.reward || a.reward.coins !== COIN_REWARD.achievement ||
    a.reward.fish || a.reward.shrimp || a.reward.squid || a.reward.goldfish).map(a => a.id).join(','))
check('成就页奖励文案显示雪花币（5❄）',
  game.achievementScene.formatReward({ coins: 5 }) === '5❄',
  game.achievementScene.formatReward({ coins: 5 }))
check('结算面板成就行显示 +5❄',
  game.resultScene.formatAchievementReward({ coins: 5 }) === '+5❄',
  game.resultScene.formatAchievementReward({ coins: 5 }))

// 新存档初始鱼数：临时清掉 playerFood 键，验证首次进入拿到 5🐟
const savedPlayerFood = storage.has('playerFood') ? storage.get('playerFood') : undefined
storage.delete('playerFood')
const fmFresh = new FoodMod.namespace.default()
check('新存档初始 5🐟（原 10🐟）',
  fmFresh.getTotalFood() === 5 && FoodMod.namespace.INITIAL_FISH === 5,
  `${fmFresh.getTotalFood()} / ${FoodMod.namespace.INITIAL_FISH}`)
if (savedPlayerFood === undefined) storage.delete('playerFood')
else storage.set('playerFood', savedPlayerFood)

// 复现用户场景：初始 5🐟 + 前 4 关教程首通各 1🐟 + 早期成就（只发币）= 9🐟（原来 27🐟）
const fmSim = new FoodMod.namespace.default()
fmSim.food = { fish: 5, shrimp: 0, squid: 0, goldfish: 0 }
for (let lv = 1; lv <= 4; lv++) {
  const r = fmSim.calculateRewards(lv, 5, 5, 10, {
    difficulty: 'tutorial', firstClear: true, firstThreeStar: true
  })
  fmSim.giveRewards(r)
}
check('玩完前 4 关只有 9🐟（5 初始 + 4 首通，不再被成就喂到 27）',
  fmSim.getTotalFood() === 9, `${fmSim.getTotalFood()}`)

console.log(`\n===== 结果：${passed} 通过 / ${failed} 失败 =====`)
process.exit(failed === 0 ? 0 : 1)
