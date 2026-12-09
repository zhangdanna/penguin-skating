/**
 * 开放数据域入口
 *
 * 职责：读取好友关系链数据并**只在自己的内容矩形内**绘制排行榜。
 * 主域会把这个画布整屏合成到主域画布上，所以：
 *   - 内容矩形之外的区域必须保持透明，否则会盖住主域的标题与返回按钮
 *   - 不再绘制自己的背景色/标题栏（主域已经画了）
 */

const sharedCanvas = wx.getSharedCanvas()
const ctx = sharedCanvas.getContext('2d')

/**
 * 版本水印
 *
 * 开放数据域是独立的 JS 上下文，微信开发者工具经常不热更它（改了代码、
 * 点了编译，榜页还是老样式）。留一行日志，出问题时先在调试器的
 * 「开放数据域」上下文里看一眼版本号，就能判断是「代码没进去」还是「样式不对」。
 */
const RANK_BUILD = '1209-v3'
console.log(`[Rank] 版式 ${RANK_BUILD} · 表头56/行48/4列`)

const systemInfo = wx.getSystemInfoSync()

/**
 * 逻辑尺寸（= 主域 viewport()，也就是「上屏画布的逻辑像素」）
 *
 * 初值只作为主域第一条消息到达之前的兜底；真正生效的是 SHOW_RANK 里下发的
 * `view`。**不能**拿开放数据域自己的 `pixelRatio` 定画布大小 —— 真机上它
 * 和主域算出来的 dpr 可能不一致（主域走 getWindowInfo + 上限 3，这里
 * getSystemInfoSync 在部分机型返回的 pixelRatio 不可靠），两边不一致时
 * 合成出来就会整体放大/缩小，表现为「样式全溢出、右边被裁掉」。
 */
let viewWidth = systemInfo.windowWidth > 0 ? systemInfo.windowWidth : 375
let viewHeight = systemInfo.windowHeight > 0 ? systemInfo.windowHeight : 667
/** 上一次「请求」过的画布像素尺寸（用于避免重复清空画布） */
let appliedWidth = 0
let appliedHeight = 0

/**
 * 重置共享画布尺寸与坐标变换
 *
 * 关键点：缩放比是**用实际拿到的像素尺寸反推**的，不是直接相信传入的 dpr。
 * 共享画布的尺寸在某些平台由系统决定（赋值可能被忽略），只有按实际
 * width/height 反推，才能保证「画满整块画布」——主域再把整块画布铺满屏幕，
 * 比例就永远是对的。
 *
 * @param {number} logicalWidth - 逻辑宽（主域 viewport().width）
 * @param {number} logicalHeight - 逻辑高（主域 viewport().height）
 * @param {number} dpr - 主域的 dpr（仅用于「希望」的像素尺寸）
 */
function setupCanvas(logicalWidth, logicalHeight, dpr) {
  if (!(logicalWidth > 0) || !(logicalHeight > 0)) return

  const ratio = dpr > 0 ? dpr : 1
  const wantWidth = Math.max(1, Math.round(logicalWidth * ratio))
  const wantHeight = Math.max(1, Math.round(logicalHeight * ratio))

  // 只在目标尺寸变了才赋值：改 canvas.width 会清空画布并重置上下文状态，
  // 主域进榜会补发几次 SHOW_RANK，没必要每次都清一遍
  if (wantWidth !== appliedWidth) {
    sharedCanvas.width = wantWidth
    appliedWidth = wantWidth
  }
  if (wantHeight !== appliedHeight) {
    sharedCanvas.height = wantHeight
    appliedHeight = wantHeight
  }

  const scaleX = (sharedCanvas.width || wantWidth) / logicalWidth
  const scaleY = (sharedCanvas.height || wantHeight) / logicalHeight

  // 改 canvas.width 会把上下文状态（含 transform）重置，所以必须在赋值之后设
  ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0)

  viewWidth = logicalWidth
  viewHeight = logicalHeight
}

// 主域第一条消息到达前先按本域读到的尺寸铺一张（随后会被 SHOW_RANK 纠正）
setupCanvas(
  viewWidth,
  viewHeight,
  Math.min(systemInfo.pixelRatio > 0 ? systemInfo.pixelRatio : 1, 3)
)

// 主域通过 postMessage 下发的内容区域（含默认值兜底）
let layout = {
  x: 16,
  y: 96,
  width: viewWidth - 32,
  height: viewHeight - 96 - 88
}

// 排行榜数据
/** 接口返回的真实好友（已解析、已排序）—— 全部展示，不截断 */
let realFriends = []
/** 实际渲染的行 = 全部真实好友 +（真实好友 < MIN_ROWS 时）补位的幽灵玩家 */
let rankList = []
/** 主域传进来的本地记录（可能因为清过缓存而是空的） */
let localSelf = null
/** 合并后的自己：本地 ∪ 云端，画位置条和「我的成绩」都读它 */
let selfRecord = null
/**
 * 自己的云端托管记录（`wx.getUserCloudStorage`，只能在开放数据域调用）
 *
 * 为什么还要单独读一次：主域传进来的 `self` 来自**本地存档**，
 * 玩家清过缓存 / 换了设备 / 刚装预览包时本地是空的，
 * 于是 `selfRecord.level === 0`，位置条和「我的成绩」整行都会被跳过 ——
 * 表现就是「榜里没有我」。云端记录不依赖本地存档，正好兜这个底。
 */
let cloudSelf = null
let status = 'idle'   // idle | loading | ready | error
/**
 * 本轮进榜的标识（主域每次 show() 换一个新值）
 *
 * 主域会为了「防止首帧丢消息」重发好几次 SHOW_RANK，授权通过后还会再补一次。
 * 如果每条消息都重新拉一次数据，列表就会「出来 → 被清成加载中 → 再出来」，
 * 也就是玩家看到的闪一下。同一轮的重复消息只重画，不重新请求。
 */
let rankSession = 0
/** 是否已经成功渲染过一屏数据（用于区分「首屏」和「重复消息」） */
let hasRendered = false
/** 幽灵昵称/进度的随机种子，由主域传进来（开放数据域没有本地存储） */
let virtualSeed = 1
/** 主域传进来的当前时间：让幽灵玩家的进度随时间缓慢变化 */
let virtualNow = 0

/**
 * 滚动状态
 *
 * 开放数据域收不到触摸事件（只有主域能收到），所以拖动由主域转发坐标，
 * 这里只负责「按位移改 scrollY 并重画」。
 */
let scrollY = 0
let maxScroll = 0
let rowsTop = 0
let rowsHeight = 0
/** 拖动起点：start 记下手指 y 与当时的 scrollY，move 时按位移算 */
let dragOrigin = null
/**
 * 我在整张榜里的名次（1 起）
 *
 * 自己就是列表里的一行，所以名次 === 列表下标 + 1。
 * 单独存一份是为了让位置条和列表读同一份值，不会一个按行数、一个按排序各算一套。
 */
let selfRankInBoard = 0

// 视觉样式：与主域糖果海洋馆风格保持一致
//
// 底色一律接近不透明：半透明的白叠在海底渐变上，字与底之间只差 20% 亮度，
// 在真机上看起来就是「糊」—— 这是「文案不清晰」的主要来源，不是字号问题。
const STYLE = {
  headerBg: 'rgba(255, 255, 255, 0.97)',
  rowBg: 'rgba(255, 255, 255, 0.93)',
  rowBgAlt: 'rgba(233, 248, 255, 0.93)',
  text: '#16304F',
  textSoft: '#3F5F80',
  gold: '#D99416',
  silver: '#7E96A9',
  bronze: '#D06A28',
  mint: '#12967A',
  font: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Arial, sans-serif'
}

/**
 * 行高与字号
 *
 * 全部用整数：Canvas2D 里 `12.5px` 这类小数字号在部分机型上按奇数尺寸栅格化，
 * 边缘会发毛。字号整体也调大了一档 —— 原来表头 11px、数值 12px，
 * 在 3x 屏上看着清楚，实际是「一屏塞太多列」逼出来的。
 *
 * 表头与行**同宽**，但表头要**比行高**：表头是标题条，行是数据卡片，
 * 反过来的话（表头比行矮）看起来就像被压扁了一条。
 */
const ROW_HEIGHT = 56
const HEADER_HEIGHT = 56
/** 顶部「我的位置条」高度与下边距 */
const BAR_HEIGHT = 42
const BAR_GAP = 10

// 监听主域消息
wx.onMessage((data) => {
  if (!data || !data.type) return

  switch (data.type) {
    case 'SHOW_RANK':
      // 先按主域的真实画布尺寸重置共享画布，再按逻辑坐标绘制
      if (data.view && data.view.width > 0 && data.view.height > 0) {
        setupCanvas(data.view.width, data.view.height, data.view.dpr)
      }
      if (data.layout && data.layout.width > 0) {
        layout = data.layout
      }
      localSelf = data.self || null
      // 云端记录可能还没读到（首帧），merge 会先返回本地值，读到后 loadRankData 再合一次
      selfRecord = mergeSelfRecord()
      if (typeof data.seed === 'number' && data.seed > 0) virtualSeed = data.seed
      if (typeof data.now === 'number' && data.now > 0) virtualNow = data.now

      // 同一轮的重复消息（首帧补发 / 授权后补发）：
      // 数据已经在了就直接重画，绝不重新请求 —— 重新请求会先清空画布画「加载中」，
      // 于是列表闪一下再出现。这是玩家反馈的那个 bug 的根因。
      const session = typeof data.session === 'number' ? data.session : 0
      if (status === 'loading') break
      if (hasRendered && session === rankSession) {
        renderRankList()
        break
      }

      rankSession = session
      loadRankData()
      break
    case 'RANK_TOUCH':
      handleRankTouch(data)
      break
    case 'HIDE_RANK':
      // 不清画布：下次进榜时先把上一次的内容留着，等新数据回来整体重画，
      // 中间不会出现「白屏 → 加载中 → 列表」的闪烁（主域不显示时也不会画它）
      status = 'idle'
      hasRendered = false
      scrollY = 0
      dragOrigin = null
      break
  }
})

/**
 * 排行榜排序口径
 *
 *   1. 通关关卡（高 → 低）—— 主口径，进度就是实力
 *   2. 总星数（多 → 少）—— 同进度比质量
 *   3. 最高关步数（少 → 多）—— 前两项都相同时比效率
 *
 * 不按 `score` 单值排序：关卡无上限、星数上限是 3×关卡，任何固定权重
 * 的编码在关卡够高时都会串位。三级比较永远不会溢出。
 */
function compareRank(a, b) {
  if (b.level !== a.level) return b.level - a.level
  if (b.stars !== a.stars) return b.stars - a.stars

  // moves = 0 表示还没记录过步数，排在有记录的后面
  const am = a.moves > 0 ? a.moves : Number.MAX_SAFE_INTEGER
  const bm = b.moves > 0 ? b.moves : Number.MAX_SAFE_INTEGER
  return am - bm
}

/**
 * 兼容微信官方两套字段口径（这是好友榜一直空白的根因）
 *
 *   API 文档 UserGameData = { nickname, KVDataList: [{ key, value }] }
 *   关系链指南            = { nickName, data: { level, stars, moves } }
 *
 * 旧版只认 `KVList`，在返回 KVDataList 的机型上会把每个好友都解析成 level = 0，
 * 紧接着被下面的 `filter(item => item.level > 0)` 全部丢掉 —— 于是永远显示
 * 「还没有好友上榜」，哪怕好友真的玩过并上报了成绩。
 *
 * @param {Object} item - getFriendCloudStorage 返回的 UserGameData
 * @returns {{nickName:string, level:number, moves:number, stars:number}}
 */
function normalizeFriend(item) {
  const list = item.KVDataList || item.KVList
  const kv = {}

  if (Array.isArray(list)) {
    list.forEach((entry) => {
      if (entry && entry.key) kv[entry.key] = entry.value
    })
  }
  if (item.data && typeof item.data === 'object') {
    Object.keys(item.data).forEach((key) => { kv[key] = item.data[key] })
  }

  return {
    nickName: item.nickName || item.nickname || '微信用户',
    level: parseInt(kv.level, 10) || 0,
    moves: parseInt(kv.moves, 10) || 0,
    stars: parseInt(kv.stars, 10) || 0
  }
}

/**
 * 示例好友（幽灵对手）昵称池
 *
 * 真实好友不足一屏时用来补位。要求「像真的」：
 *   - 长度跨度大：两个字的小名到一整句话都有（真实微信昵称就是这样）
 *   - 风格混杂：纯中文 / 中英混 / 带数字 / 口头禅 / 食物 / 称呼
 *   - 不用 emoji：共享画布里 emoji 字体不保证存在，缺字会画成方块
 *   - 不用「玩家A / 好友1」这类占位符 —— 那比空白更像 bug
 */
const VIRTUAL_NAME_POOL = [
  '小鱼干', '阿冷', '团子', '柚子茶', '阿布', '小满', '大聪明', '猫猫头',
  '橘子汽水', '冰块加满', '南极来的', '胖企鹅', '滑冰初学者', '一碗小馄饨',
  '凌晨三点', '夜宵吃火锅', '鱼丸粗面', '冰糖葫芦', '海盐芝士', '不吃香菜',
  '追风少年', '夏日限定', '睡不醒', '咸鱼翻身', '开心最重要', '慢慢来',
  '今天也要加油鸭', '不想上班的鱼', '只想躺着', '张小鱼', '老张的企鹅',
  'Momo', 'Kevin', 'Lily周', '小鹿乱撞'
]

/**
 * 一屏至少凑够几行
 *
 * 不足这个数就补示例。太短会显得「这游戏没人玩」，太长又会溢出屏幕
 * （开放数据域的榜单不能滚动，多出来的行就是白画）。
 */
const MIN_ROWS = 5

/**
 * 确定性伪随机（mulberry32）
 *
 * 必须确定性：同一个玩家每次进来看到的是同一批昵称、同样的名次。
 * 每次刷新换一批人，玩家一眼就看穿是假数据，比空着更糟。
 *
 * @param {number} seed
 * @returns {() => number} 返回 [0, 1) 的随机数
 */
function makeRandom(seed) {
  let s = (seed >>> 0) || 1
  return function () {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 幽灵玩家相对玩家进度的「倍率」
 *
 * 这是让榜单「活」起来的关键：如果所有人都是「玩家关卡 + 固定偏移」，
 * 玩家推一关整张榜一起平移，名次永远不变 —— 一个月后还是第 4 名，
 * 一眼就能看出是假榜。
 *
 * 改成倍率之后，玩家每推一关，各人的前进幅度不同：
 * 倍率 > 1 的人一直领先（但被 clamp 在 +3 关以内），倍率 < 1 的人会被慢慢追上，
 * 所以名次会真的换 —— 玩家能看到自己往上爬。
 */
const VIRTUAL_RATES = [1.16, 1.09, 1.03, 0.97, 0.92, 0.87, 0.82, 0.78, 0.74, 0.70]

/**
 * 生成补位用的幽灵玩家（只在真实好友不足 MIN_ROWS 时调用）
 *
 * 目标是「看不出是假的」，所以数据和真实好友走同一套口径：
 *
 *   1. 第一名最多比玩家高 3 关（玩家还没到 5 关时只高 2 关）。
 *      高出十几关的榜首会直接劝退 —— 玩家算一下就知道追不上。
 *   2. 等级 = 玩家关卡 × 各自倍率，倍率不同 → 玩家推关时名次会变，
 *      不会「所有人一起平移、我永远第 4」。
 *   3. 星数约束在 2~3 星/关之间（不超过 3×关卡），步数 5~16 步。
 *      不会出现「Lv.9 却有 80 颗星」这种自相矛盾的数据。
 *   4. 名次不是写死的：每人按自己的相位每周浮动 1 关，星数逐日微调，
 *      所以榜单会「有人超过我、我又超过别人」。
 *
 * 随机全部来自 (种子 + 日期) 的确定性哈希：同一个玩家同一天看到的榜单完全一致，
 * 换一天才会有细微变化。每次刷新换一批人是「假数据」最明显的破绽。
 *
 * @param {number} count - 需要几行
 * @param {string[]} [excludeNames] - 真实好友昵称，避免补出同名的人
 * @returns {Array<{nickName:string, level:number, stars:number, moves:number}>}
 */
function buildVirtualFriends(count, excludeNames) {
  if (count <= 0) return []

  const rand = makeRandom(virtualSeed)
  const used = {}
  ;(excludeNames || []).forEach((name) => { used[name] = true })

  // 先洗牌再取前 N 个：同一屏内昵称绝不重复，不同玩家之间又不重样
  const pool = VIRTUAL_NAME_POOL.filter((name) => !used[name])
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = pool[i]
    pool[i] = pool[j]
    pool[j] = tmp
  }

  const myLevel = (selfRecord && selfRecord.level) || 0
  // 玩家还没通关时也给一张「正常」的榜：以 3 关为基准，不显示 Lv.0
  const base = Math.max(3, myLevel)
  const lead = base < 5 ? 2 : 3

  // 时间维度：按「周」浮动关卡、按「天」微调星数。
  // 用绝对时间而不是安装时间，就不必额外存一个 startedAt。
  const dayIndex = Math.floor((virtualNow || 0) / 86400000)
  const weekIndex = Math.floor(dayIndex / 7)
  const weekRand = makeRandom(virtualSeed + weekIndex * 104729)
  const dayRand = makeRandom(virtualSeed + dayIndex * 7919)

  const rows = []

  for (let i = 0; i < count; i++) {
    // 相位各不相同 → 每周不是所有人一起动，名次才会真的换
    const wobble = Math.floor(weekRand() * 3) - 1
    const rate = VIRTUAL_RATES[i % VIRTUAL_RATES.length] * (0.98 + rand() * 0.04)

    // 倍率算出「他自己的进度」，再夹在 [1, 玩家+3] 之间：永远够得着
    const raw = Math.round(base * rate) + wobble
    const rowLevel = Math.max(1, Math.min(base + lead, raw))

    // 星数 2~3 星/关，随名次与日期轻微抖动（老玩家会重打三星，也会有人一路速通）
    const stars = Math.min(rowLevel * 3, Math.round(rowLevel * (2 + rand() * 0.9)))
    const dayDelta = Math.round(dayRand() * 2) - 1

    rows.push({
      nickName: pool[i % pool.length],
      level: rowLevel,
      stars: Math.max(1, Math.min(rowLevel * 3, stars + dayDelta)),
      moves: 5 + Math.floor(rand() * 12),
      virtual: true
    })
  }

  return rows
}

/**
 * 读取自己的云端托管记录
 *
 * `wx.getUserCloudStorage` 只允许在开放数据域调用，返回自己的 KVDataList。
 * 它不依赖本地存档 —— 玩家清过缓存、换设备、刚装预览包时，
 * 主域那边 `getLocalRecord()` 会返回 level 0，只有这里还能拿到真实进度。
 *
 * 有 300ms 兜底：接口异常时不阻塞榜单（宁可少一行「我」，也不能整页卡在加载中）。
 *
 * @param {Function} callback - 无论成功失败都会调用一次
 */
function loadSelfCloudRecord(callback) {
  let called = false
  const finish = () => {
    if (called) return
    called = true
    callback()
  }

  try {
    if (typeof wx.getUserCloudStorage !== 'function') {
      finish()
      return
    }

    wx.getUserCloudStorage({
      keyList: ['level', 'moves', 'stars'],
      success: (res) => {
        const kv = {}
        ;(res && res.KVDataList ? res.KVDataList : []).forEach((entry) => {
          if (entry && entry.key) kv[entry.key] = entry.value
        })

        const level = parseInt(kv.level, 10) || 0
        if (level > 0) {
          cloudSelf = {
            level,
            stars: parseInt(kv.stars, 10) || 0,
            moves: parseInt(kv.moves, 10) || 0
          }
        }
        finish()
      },
      fail: () => finish()
    })

    setTimeout(finish, 300)
  } catch (e) {
    finish()
  }
}

/**
 * 合并「本地记录」与「云端记录」
 *
 * 取两者里更靠前的那个（关卡优先，其次星数）。正常情况下两者一致；
 * 本地存档被清时云端兜底；本地刚通关还没上报时本地兜底。
 *
 * @returns {?{level:number, stars:number, moves:number}}
 */
function mergeSelfRecord() {
  const local = localSelf
  const cloud = cloudSelf

  if (!local || !local.level) return cloud || local
  if (!cloud || !cloud.level) return local

  return compareRank(local, cloud) <= 0 ? local : cloud
}

/**
 * 加载排行数据
 */
function loadRankData() {
  status = 'loading'
  hasRendered = false
  scrollY = 0
  dragOrigin = null

  // 屏幕上已经有内容时不要清屏画「加载中」：再次进榜会先白一下再出数据。
  // 留着旧内容，等新数据回来整体重画，观感上就是「直接就绪」。
  if (!rankList.length) {
    clearCanvas()
    drawMessage('加载中...')
  }

  // 先读自己的云端记录（很快，且不依赖网络），再去拉好友榜
  loadSelfCloudRecord(() => {
    selfRecord = mergeSelfRecord()
    if (!selfRecord || !selfRecord.level) {
      console.warn('[Rank] 本地与云端都没有自己的记录，榜上不显示「我」')
    }
    fetchFriendRank()
  })
}

/**
 * 拉取好友榜
 */
function fetchFriendRank() {
  wx.getFriendCloudStorage({
    keyList: ['level', 'moves', 'stars'],
    success: (res) => {
      realFriends = (res.data || [])
        .map(normalizeFriend)
        // 只要玩过的（level > 0），避免 0 分玩家被过滤掉
        .filter(item => item.level > 0)
        .sort(compareRank)

      status = 'ready'
      hasRendered = true
      renderRankList()
    },
    fail: (err) => {
      const msg = (err && err.errMsg) || ''
      console.warn('获取排行数据失败:', msg)
      status = 'error'
      clearCanvas()

      // 未授权和网络失败要分开说：前者玩家能自己修，后者只能重试
      if (/auth|deny|denied|permission|scope/i.test(msg)) {
        drawMessage('还没有开启好友排行', '需要授权「微信朋友关系」后才能看到好友成绩')
      } else {
        drawMessage('排行榜加载失败', '请稍后重试')
      }
    }
  })
}

/**
 * 组装要渲染的行
 *
 * 真实好友**全部**保留（榜单可滚动，不靠截断凑数），只有不足 MIN_ROWS 时才补幽灵玩家。
 * 补完按同一口径整体重排 —— 补进来的人该在哪个位置就在哪个位置，
 * 不会「真实的一坨在上面、假的在下面」露出补位的痕迹。
 *
 * @param {number} visibleRows - 一屏能放几行（补位至少补满一屏，空着不好看）
 * @returns {Array<Object>}
 */
function buildDisplayRows(visibleRows) {
  const rows = realFriends.slice()

  // 好友榜里**包含自己**（实测 getFriendCloudStorage 会把自己也返回），
  // 所以只要在自己那一条上打个标记，绝不能另起一行钉在底部 ——
  // 那样会同时出现「列表第 5 个」和「底部第 4 名」两个我，名次还打架。
  markSelfRow(rows)

  // 真实好友够多就一个都不补：假数据只用来补位，不能冲淡真数据
  if (rows.length >= MIN_ROWS) return rows

  const target = Math.max(MIN_ROWS, visibleRows)
  const ghosts = buildVirtualFriends(target - rows.length, rows.map(item => item.nickName))
  return rows.concat(ghosts).sort(compareRank)
}

/**
 * 在好友列表里标出「我」
 *
 * 实测 `getFriendCloudStorage` **会把自己也返回**（真机截图里自己的昵称就在列表中间），
 * 所以正常情况只要找到自己那一条打个标记即可，绝不能另起一行钉在底部 ——
 * 那样会同时出现「列表第 5 个」和「底部第 4 名」两个我，名次还打架。
 *
 * 接口不返回 openid，主域也拿不到自己的昵称，只能按数据比对：
 *   1. 先用**云端**记录按「关卡 + 星数 + 步数」全等匹配（云端和好友榜同一份数据，最可靠）
 *   2. 再试合并后的记录（本地比云端新时，云端那条会落后一档）
 *   3. 都不匹配：只有「榜里没人跟自己关卡星数相同」时才补一行进去（真·新玩家，
 *      云端没托管过数据，榜单里本来就没有自己）
 *   4. 关卡星数撞车（比如好友和自己都是 6 关 16 星）→ 宁可不标，
 *      也不能把某个好友误标成「我」
 *
 * @param {Array<Object>} rows - 已排序的好友列表（会被就地修改）
 */
function markSelfRow(rows) {
  if (!selfRecord || !selfRecord.level) return

  const candidates = [cloudSelf, selfRecord].filter(item => item && item.level)

  for (let i = 0; i < candidates.length; i++) {
    const target = candidates[i]
    const idx = rows.findIndex(item =>
      item.level === target.level &&
      item.stars === target.stars &&
      item.moves === target.moves)

    if (idx >= 0) {
      rows[idx].self = true
      return
    }
  }

  // 云端有数据、榜里也有人，却没匹配上：多半是好友榜缓存比云端旧（自己那条还是老成绩）。
  // 这时候补一行会和缓存里的自己重复，宁可不标 —— 等好友榜刷新就自动对上了。
  if (cloudSelf && cloudSelf.level && rows.length) return

  // 关卡 + 星数撞车时无法确定哪条是自己，补一行会出现「两个我」
  const ambiguous = rows.some(item =>
    item.level === selfRecord.level && item.stars === selfRecord.stars)
  if (ambiguous) return

  rows.push({
    nickName: '我的成绩',
    level: selfRecord.level,
    stars: selfRecord.stars || 0,
    moves: selfRecord.moves || 0,
    self: true
  })
  rows.sort(compareRank)
}

/**
 * 渲染排行榜
 *
 * 版式自上而下：位置条 → 表头（固定）→ 可滚动列表。
 * 列表用矩形裁剪 + scrollY 偏移实现滚动：开放数据域不能滚动页面，
 * 只能自己算「哪些行落在可视区里」再画。
 *
 * 自己就是列表里的一行（浅薄荷底 + 昵称后「我」小胶囊），没有单独的底部横条。
 */
function renderRankList() {
  clearCanvas()

  // 位置条高度是固定的，先按「有/没有」定下内容起点，再去算一屏能放几行
  const hasBar = !!(selfRecord && selfRecord.level)
  const listTop = hasBar ? layout.y + BAR_HEIGHT + BAR_GAP : layout.y

  rowsTop = listTop + HEADER_HEIGHT + 8
  const listBottom = layout.y + layout.height - 8
  const availHeight = Math.max(ROW_HEIGHT, listBottom - rowsTop)

  rankList = buildDisplayRows(Math.max(1, Math.floor(availHeight / ROW_HEIGHT)))

  // 内容不满一屏时列表收短，不要空出一大块海。
  // 高度取整行：松手对齐后上下都不会露出半行。
  const contentHeight = rankList.length * ROW_HEIGHT
  const rowCount = Math.max(1, Math.floor(availHeight / ROW_HEIGHT))
  rowsHeight = Math.min(rowCount * ROW_HEIGHT, contentHeight)

  maxScroll = Math.max(0, contentHeight - rowsHeight)
  scrollY = Math.max(0, Math.min(maxScroll, scrollY))

  // 名次先算好：位置条和每行都读这一份
  selfRankInBoard = computeSelfRank()

  if (hasBar) drawPositionBar()
  drawHeader(listTop)
  drawRows()
  drawScrollBar()
}

/**
 * 画可视区内的行
 *
 * 只画落在可视区里的那几行（长榜单 50 个好友也不用每帧全画一遍），
 * 并且用矩形裁剪 —— 否则滚到一半的行会盖到表头和底部「我的成绩」上。
 */
function drawRows() {
  if (!rankList.length) return

  ctx.save()
  ctx.beginPath()
  ctx.rect(layout.x, rowsTop, layout.width, rowsHeight)
  ctx.clip()

  const start = Math.max(0, Math.floor(scrollY / ROW_HEIGHT) - 1)
  const end = Math.min(
    rankList.length,
    Math.ceil((scrollY + rowsHeight) / ROW_HEIGHT) + 1
  )

  for (let i = start; i < end; i++) {
    drawRow(rankList[i], i, rowsTop + i * ROW_HEIGHT - scrollY)
  }

  ctx.restore()
}

/**
 * 右侧滚动条
 *
 * 只在内容超出一屏时出现。没有它，玩家不知道下面还有人 ——
 * 「只显示 7 个好友」和「榜单坏了」在观感上是一样的。
 */
function drawScrollBar() {
  if (maxScroll <= 0) return

  const trackWidth = 3
  const x = layout.x + layout.width - trackWidth - 2
  const ratio = rowsHeight / (rankList.length * ROW_HEIGHT)
  const thumbHeight = Math.max(28, rowsHeight * ratio)
  const travel = rowsHeight - thumbHeight
  const y = rowsTop + travel * (maxScroll > 0 ? scrollY / maxScroll : 0)

  roundRect(x, y, trackWidth, thumbHeight, trackWidth / 2)
  ctx.fillStyle = 'rgba(31, 58, 95, 0.20)'
  ctx.fill()
}

/**
 * 我的位置条
 *
 * 这是整页唯一「把数字翻译成人话」的地方。原来自己那一行只有「第 N 名」，
 * 玩家要自己数上面还有几个人 —— 20 个好友时根本数不过来。
 *
 * 数据全部来自已拉到的好友列表，不需要任何额外接口：
 *   - 比我强的有几个 → 我的名次
 *   - 好友总数 - 名次 → 被我超过的有几个
 *
 * 一条都不满足（自己还没通关）时不画条，直接把表头顶到最上面。
 *
 * @returns {number} 列表内容的起始 y
 */
function drawPositionBar() {
  if (!selfRecord || !selfRecord.level) return layout.y

  // 名次与「共 N 位」都按整张榜算。自己就在列表里，所以：
  //   名次 = 比我强的有几个 + 1
  //   被我超过的 = 总人数 - 我的名次
  const rank = selfRankInBoard || computeSelfRank()
  const total = rankList.length
  const beaten = Math.max(0, total - rank)

  let text
  if (rank === 1) {
    text = `你是好友里第 1 名 · 超过了 ${total} 位好友`
  } else if (beaten > 0) {
    text = `你排第 ${rank} 名 · 超过了 ${beaten} 位好友`
  } else {
    // 一个都没超过时不能写「超过了 0 位」（像嘲讽），也不能写「共 N 位」
    // （名次会是 N+1，和「共 N 位」自相矛盾）
    text = `你排第 ${rank} 名 · 还没超过好友`
  }

  const y = Math.round(layout.y)
  const height = BAR_HEIGHT

  roundRect(layout.x, y, layout.width, height, 14)
  ctx.fillStyle = 'rgba(47, 191, 155, 0.16)'
  ctx.fill()
  ctx.strokeStyle = 'rgba(47, 191, 155, 0.45)'
  ctx.lineWidth = 1.4
  ctx.stroke()

  // 奖牌改成矢量五角星：共享画布里 emoji 的字体不保证存在，
  // 缺失时会画成方块，比没有图标更难看
  const iconX = layout.x + 24
  const iconY = y + height / 2
  drawStarIcon(iconX, iconY, 9, STYLE.gold)

  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = STYLE.text
  ctx.font = `bold 13px ${STYLE.font}`

  // 文字过长时缩字号，不截断（这是整页最重要的一句话）。
  // 按 1px 递减：分数字号在部分机型上栅格化会发毛。
  let size = 13
  while (size > 10 && ctx.measureText(text).width > layout.width - 56) {
    size -= 1
    ctx.font = `bold ${size}px ${STYLE.font}`
  }
  ctx.fillText(text, iconX + 16, iconY)

  return y + height + BAR_GAP
}

/**
 * 拖动滚动
 *
 * 开放数据域拿不到触摸事件，只能由主域把坐标转发进来：
 *   start → 记下手指 y 与当时的 scrollY
 *   move  → 按位移改 scrollY 并重画
 *   end   → 收尾（不做惯性，避免开放数据域里跑定时器动画）
 *
 * @param {{phase:string, y:number}} msg
 */
function handleRankTouch(msg) {
  if (status !== 'ready') return

  if (msg.phase === 'start') {
    dragOrigin = { y: msg.y, scroll: scrollY }
    return
  }

  if (msg.phase === 'move') {
    if (!dragOrigin || maxScroll <= 0) return
    // 手指往上拖 → 内容往上走 → scrollY 变大
    const next = Math.max(0, Math.min(maxScroll, dragOrigin.scroll + (dragOrigin.y - msg.y)))
    if (next === scrollY) return
    scrollY = next
    renderRankList()
    return
  }

  // 松手：把滚动位置对齐到整行。
  // 不对齐的话会停在「半行」上 —— 表头下面挂一条没有文字的白边，看着像画错了。
  dragOrigin = null
  if (maxScroll <= 0) return

  const snapped = Math.max(0, Math.min(maxScroll, Math.round(scrollY / ROW_HEIGHT) * ROW_HEIGHT))
  if (snapped !== scrollY) {
    scrollY = snapped
    renderRankList()
  }
}

/**
 * 五角星（矢量，不依赖 emoji）
 */
function drawStarIcon(cx, cy, radius, color) {
  ctx.beginPath()
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? radius : radius * 0.45
    const angle = -Math.PI / 2 + (i * Math.PI) / 5
    const x = cx + Math.cos(angle) * r
    const y = cy + Math.sin(angle) * r
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.closePath()
  ctx.fillStyle = color
  ctx.fill()
}

/**
 * 清空整块画布（含内容区外的透明区域）
 */
function clearCanvas() {
  ctx.clearRect(0, 0, viewWidth, viewHeight)
}

/**
 * 列位置
 *
 * 表头和行**同宽**（都取 layout 的整宽），所以一份列坐标就够用，
 * 表头文字、每行数值、自己那行的关卡/星星永远在同一条竖线上。
 *
 * 只有 4 列（步数已去掉）：名次 / 昵称 / 关卡 / 星星。
 * 少一列之后昵称可用宽度从 97px 涨到 170px 左右，长昵称才不至于一进榜就被截断。
 */
function getColumns() {
  const left = layout.x
  const width = layout.width

  return {
    left,
    width,
    rank: left + 30,
    name: left + 56,
    level: left + width - 90,
    stars: left + width - 34,
    // 给右侧「关卡 / 星星」两列留出 124px（含和昵称之间的呼吸位），其余全给昵称
    nameMax: width - 56 - 124
  }
}

/**
 * 表头
 * @param {number} [top] - 列表起始 y（有位置条时会被顶下去）
 */
function drawHeader(top = layout.y) {
  const y = Math.round(top)

  // 表头通栏，比下面的行卡片左右各宽 8px —— 层级要看得出来
  roundRect(layout.x, y, layout.width, HEADER_HEIGHT, 14)
  ctx.fillStyle = STYLE.headerBg
  ctx.fill()

  const cols = getColumns()
  const centerY = y + HEADER_HEIGHT / 2

  ctx.textBaseline = 'middle'
  ctx.fillStyle = STYLE.textSoft
  // 表头是「列名」，字号跟行里的数值对齐（14~15），太小在真机上会糊成一团
  ctx.font = `bold 15px ${STYLE.font}`

  ctx.textAlign = 'center'
  ctx.fillText('排名', cols.rank, centerY)

  ctx.textAlign = 'left'
  ctx.fillText('昵称', cols.name, centerY)

  ctx.textAlign = 'center'
  ctx.fillText('关卡', cols.level, centerY)
  ctx.fillText('星星', cols.stars, centerY)
}

/**
 * 单行排行项
 * @param {number} y - 这一行的绝对 y（已含滚动偏移，由 drawRows 算好）
 */
function drawRow(item, index, y) {
  // 名次就是列表里的位置：自己也在列表里（`item.self`），不需要再让位
  const rank = index + 1
  const rowHeight = ROW_HEIGHT - 8
  const rowY = Math.round(y)
  const cols = getColumns()

  roundRect(cols.left, rowY, cols.width, rowHeight, 14)
  if (item.self) {
    // 自己那行：和别的行同一套卡片，只把底色换成极浅薄荷 + 一圈细描边
    ctx.fillStyle = 'rgba(214, 242, 234, 0.96)'
    ctx.fill()
    ctx.strokeStyle = 'rgba(18, 150, 122, 0.38)'
    ctx.lineWidth = 1.2
    ctx.stroke()
  } else {
    ctx.fillStyle = index % 2 === 0 ? STYLE.rowBg : STYLE.rowBgAlt
    ctx.fill()
  }

  const centerY = rowY + rowHeight / 2

  // 排名
  let rankColor = STYLE.text
  if (item.self) rankColor = STYLE.mint
  else if (rank === 1) rankColor = STYLE.gold
  else if (rank === 2) rankColor = STYLE.silver
  else if (rank === 3) rankColor = STYLE.bronze

  ctx.textBaseline = 'middle'
  ctx.fillStyle = rankColor
  ctx.font = `bold 19px ${STYLE.font}`
  ctx.textAlign = 'center'
  ctx.fillText(String(rank), cols.rank, centerY)

  // 昵称（超长截断；自己那行要给「我」小胶囊留位置）
  ctx.fillStyle = STYLE.text
  ctx.font = `bold 15px ${STYLE.font}`
  ctx.textAlign = 'left'
  const name = ellipsis(item.nickName, cols.nameMax - (item.self ? 26 : 0))
  ctx.fillText(name, cols.name, centerY)

  // 只给自己那行加「我」小胶囊：一眼认出，但和别的行完全同一套版式
  if (item.self) {
    drawSelfTag(cols.name + ctx.measureText(name).width + 6, centerY)
  }

  // 关卡
  ctx.fillStyle = STYLE.textSoft
  ctx.font = `14px ${STYLE.font}`
  ctx.textAlign = 'center'
  ctx.fillText(`Lv.${item.level}`, cols.level, centerY)

  // 总星数（口径：各关历史最高星之和）
  ctx.fillStyle = STYLE.gold
  ctx.font = `bold 14px ${STYLE.font}`
  ctx.fillText(`★${item.stars}`, cols.stars, centerY)
}

/**
 * 「我」小标
 *
 * 共享画布里 emoji 字体不保证存在（缺字会画成方块），所以用胶囊 + 文字。
 * 做得比昵称小一号，只当提示，不抢行里的数据。
 */
function drawSelfTag(x, centerY) {
  const text = '我'
  ctx.font = `bold 10px ${STYLE.font}`
  const width = ctx.measureText(text).width + 12

  roundRect(x, centerY - 8, width, 16, 8)
  ctx.fillStyle = STYLE.mint
  ctx.fill()

  ctx.fillStyle = '#FFFFFF'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x + width / 2, centerY + 0.5)
}

/**
 * 自己在好友里的名次
 *
 * getFriendCloudStorage 不含自己，只能数「比我排得靠前的有几个」。
 * 一个好友都没玩过时返回 1（自己就是第一）。
 */
function computeSelfRank() {
  if (!selfRecord || !selfRecord.level) return 0

  let better = 0
  rankList.forEach((item) => {
    if (compareRank(item, selfRecord) < 0) better++
  })
  return better + 1
}

/**
 * 空态 / 加载 / 错误提示
 */
function drawMessage(title, subtitle) {
  const centerX = layout.x + layout.width / 2
  const centerY = layout.y + Math.min(layout.height / 2, 200)

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  ctx.fillStyle = STYLE.text
  ctx.font = `bold 17px ${STYLE.font}`
  ctx.fillText(title, centerX, centerY)

  if (subtitle) {
    ctx.fillStyle = STYLE.textSoft
    ctx.font = `13px ${STYLE.font}`
    ctx.fillText(subtitle, centerX, centerY + 28)
  }
}

/**
 * 超长文本截断（加省略号）
 *
 * 微信昵称可以长到 20+ 个字，不截断就会压到「关卡」列上。
 * 用单个 `…`（不是三个点）：中文语境下更紧凑，也不会把省略号本身撑得很宽。
 * 按当前 ctx.font 量宽度，所以调用前必须先设好字号。
 *
 * @param {string} text
 * @param {number} maxWidth - 可用宽度（逻辑像素）
 * @returns {string}
 */
function ellipsis(text, maxWidth) {
  const value = String(text || '')
  if (!(maxWidth > 0)) return ''
  if (ctx.measureText(value).width <= maxWidth) return value

  // 连省略号都放不下时返回空串，免得画出一串点
  if (ctx.measureText('…').width > maxWidth) return ''

  let result = value
  while (result.length > 0 && ctx.measureText(result + '…').width > maxWidth) {
    result = result.slice(0, -1)
  }
  return result ? result + '…' : '…'
}

/**
 * 圆角矩形路径
 */
function roundRect(x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}
