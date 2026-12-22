/**
 * 本地存档版本迁移（启动时执行，早于所有管理器读档）
 *
 * 为什么需要它
 * ────────────
 * 游戏没有后端账号，玩家的关卡星级、食物、雪花币、外观、签到、成就全都放在
 * wx 本地缓存的固定 key 里。微信更新版本不会清缓存，但**新版本一旦改了 key 名
 * 或数据结构，旧存档就读不出来** —— 在玩家眼里就是「更新一下全清空了」。
 *
 * 这里给存档加一个版本号 `storageVersion`：
 *   - 以后要改结构，只往 `MIGRATIONS` 末尾追加一条，把旧数据搬成新形状；
 *   - 不要改已有 key 的名字；非要改，就在迁移里把旧 key 的值搬到新 key。
 *
 * 三条硬约束（回归会拦）
 * ──────────────────────
 *   1. **只搬不删**：迁移里不许 clearStorage / removeStorage，也不许把缺失的
 *      key 写成默认值 —— 新玩家本来就没有，写了反而算脏数据，还会盖住「没存过」。
 *   2. **失败不涨版本**：某一步抛错就停在那个版本，下次启动重跑，所以每一步
 *      都必须是幂等的（重复执行结果一样）。
 *   3. **不降级**：读到比 CURRENT_STORAGE_VERSION 更大的版本号（玩家回退到旧包）
 *      直接跳过，绝不能把版本号写回旧值、更不能按旧规则改数据。
 *
 * 备份：升级前把 `CRITICAL_KEYS` 快照到 `storageBackup_v{旧版本}`，同一版本
 * 只写一次（保留第一次迁移前的原样）。迁移写坏了可以人工读回，重跑也不会覆盖。
 *
 * 启动入口：game.js 的 init() 第一行，必须在 initWechat / initFood / new AdPolicy
 * 等任何会读存档的代码之前。
 */

/** 存档版本号所在的 key（单个数字，不要改名） */
export const STORAGE_VERSION_KEY = 'storageVersion'

/**
 * 当前存档版本
 *
 * 每次「改了存档结构」就 +1，并在 `MIGRATIONS` 末尾追加对应版本的一条。
 * 只是新增字段且旧代码能靠默认值兼容时不必涨版本。
 */
export const CURRENT_STORAGE_VERSION = 1

/** 迁移前的备份 key 前缀，实际 key 为 `storageBackup_v{旧版本}` */
const BACKUP_KEY_PREFIX = 'storageBackup_v'

/**
 * 迁移前要留快照的 key（玩家的「成果」）
 *
 * 只列关键数据，不列缓存类（rankSeed / cloudRecord 这类丢了能重建）。
 */
export const CRITICAL_KEYS = [
  'gameProgress',
  'snowCoins',
  'playerFood',
  'ownedSkins',
  'equippedSkin',
  'checkin',
  'unlockedAchievements',
  'achievementStats',
  'totalStats',
  'bestRecords',
  'hintTickets',
  'hintGiftLevels',
  'dailyGift',
  'freeRefill',
  'dailyRevive',
  'tutorialSeen',
  'starterCoinBonus'
]

/** 单关存档的 key 前缀：`level_1` … `level_200` */
const LEVEL_KEY_PREFIX = 'level_'
/** 从 `level_*` 反推进度时最多扫到第几关（主线 200 关） */
const MAX_LEVEL_SCAN = 200

function isBlank(value) {
  return value === '' || value === undefined || value === null
}

function toPositiveInt(value) {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 拿到可用的 wx（H5 适配层 / 回归 stub 都有这两个同步接口） */
function getWx() {
  if (typeof wx === 'undefined' || !wx) return null
  if (typeof wx.getStorageSync !== 'function' || typeof wx.setStorageSync !== 'function') return null
  return wx
}

/** 封装成迁移里用的 { get / set / has }，统一吞掉异常，迁移代码不直接碰 wx */
function createApi(wx) {
  return {
    has(key) {
      try {
        return !isBlank(wx.getStorageSync(key))
      } catch (e) {
        return false
      }
    },
    get(key) {
      try {
        const value = wx.getStorageSync(key)
        return isBlank(value) ? undefined : value
      } catch (e) {
        return undefined
      }
    },
    set(key, value) {
      try {
        wx.setStorageSync(key, value)
        return true
      } catch (e) {
        console.error(`[Storage] 写入 ${key} 失败:`, e)
        return false
      }
    }
  }
}

/**
 * 从 `level_*` 反推主线进度
 *
 * 只在 `gameProgress` 被写坏（不是对象）时兜底：把已通关的最高关 + 1 当解锁关，
 * 而不是直接把进度归零 —— 归零等于「更新后清空」。
 *
 * @param {{get:Function}} api
 * @returns {{unlockedLevel:number, currentLevel:number}}
 */
function recoverProgressFromLevels(api) {
  let highestCleared = 0
  for (let level = 1; level <= MAX_LEVEL_SCAN; level++) {
    const saved = api.get(`${LEVEL_KEY_PREFIX}${level}`)
    if (!isPlainObject(saved)) continue
    const stars = toPositiveInt(saved.bestStars) || toPositiveInt(saved.stars)
    const moves = toPositiveInt(saved.bestMoves) || toPositiveInt(saved.moves)
    if (stars > 0 || moves > 0) highestCleared = level
  }
  const unlockedLevel = highestCleared + 1
  return { unlockedLevel, currentLevel: unlockedLevel }
}

/**
 * v0 → v1：基线规整（只修形状，不删任何 key）
 *
 * v0 指「没有 storageVersion 的老存档」，也就是当前线上 2.x 玩家手里的数据。
 * 这一步做三件事：
 *   1. `snowCoins` 若是数字字符串（老版本或手改存档）转回数字；
 *   2. `gameProgress` 被写坏（非对象）时从 `level_*` 反推，不归零；
 *   3. `gameProgress` 缺 `unlockedLevel` / `currentLevel` 时补齐，已有值不动。
 */
function migrateToV1(api) {
  // 1) 雪花币：只转数字字符串，其它值不动（CoinManager 自己会兜底成 0）
  const coins = api.get('snowCoins')
  if (typeof coins === 'string' && coins.trim() !== '') {
    const parsed = parseInt(coins, 10)
    if (Number.isFinite(parsed)) api.set('snowCoins', parsed)
  }

  // 2) 关卡进度
  const progress = api.get('gameProgress')
  if (progress === undefined) return

  if (!isPlainObject(progress)) {
    api.set('gameProgress', recoverProgressFromLevels(api))
    return
  }

  const unlocked = toPositiveInt(progress.unlockedLevel)
  const current = toPositiveInt(progress.currentLevel)
  // 两个值都合法就不碰，避免无意义地重写存档
  if (unlocked === progress.unlockedLevel && current === progress.currentLevel) return

  api.set('gameProgress', {
    ...progress,
    unlockedLevel: unlocked || current || 1,
    currentLevel: current || unlocked || 1
  })
}

/**
 * 迁移清单（按 version 升序；改结构时只往末尾追加）
 *
 * 每条 `up(api)` 必须幂等：重复执行不改变结果，也不产生重复数据。
 * api 只有 get / has / set —— 没有删除接口，是故意的。
 */
export const MIGRATIONS = [
  {
    version: 1,
    name: 'v0 → v1：基线规整（雪花币类型 / 关卡进度自愈）',
    up: migrateToV1
  }
]

/**
 * 迁移前给关键数据留一份快照（同一旧版本只写一次）
 *
 * @param {Object} wx
 * @param {number} fromVersion
 * @returns {string} 实际写入的备份 key（没有可备份的数据时返回 ''）
 */
function backupCriticalData(wx, fromVersion) {
  const backupKey = `${BACKUP_KEY_PREFIX}${fromVersion}`
  try {
    const existing = wx.getStorageSync(backupKey)
    if (!isBlank(existing) && isPlainObject(existing)) return backupKey
  } catch (e) {
    return ''
  }

  const api = createApi(wx)
  const data = {}
  let count = 0
  CRITICAL_KEYS.forEach((key) => {
    const value = api.get(key)
    if (value === undefined) return
    data[key] = value
    count++
  })
  if (count === 0) return ''

  const snapshot = { version: fromVersion, savedAt: Date.now(), data }
  try {
    wx.setStorageSync(backupKey, snapshot)
    return backupKey
  } catch (e) {
    console.error('[Storage] 写入迁移备份失败:', e)
    return ''
  }
}

/**
 * 读取当前存档版本号
 * @returns {number} 没写过 / 写坏了一律当 0（视为 v0 老存档）
 */
export function getStorageVersion() {
  const wx = getWx()
  if (!wx) return 0
  try {
    const version = parseInt(wx.getStorageSync(STORAGE_VERSION_KEY), 10)
    return Number.isFinite(version) && version > 0 ? version : 0
  } catch (e) {
    return 0
  }
}

/**
 * 执行启动迁移
 *
 * 任何情况下都不抛异常（迁移失败不能把游戏拦在启动页）。
 *
 * @returns {{
 *   from:number, to:number, applied:number[], backupKey:string,
 *   skipped?:string, error?:Error
 * }}
 */
export function migrateStorage() {
  const wx = getWx()
  if (!wx) return { from: 0, to: 0, applied: [], backupKey: '', skipped: 'no-storage' }

  const from = getStorageVersion()
  if (from > CURRENT_STORAGE_VERSION) {
    // 玩家回退到了旧包：新版本写的存档不能按旧规则动，版本号也不许往回写
    console.warn(`[Storage] 存档版本 ${from} 高于当前包 ${CURRENT_STORAGE_VERSION}，跳过迁移`)
    return { from, to: from, applied: [], backupKey: '', skipped: 'newer' }
  }
  if (from === CURRENT_STORAGE_VERSION) {
    return { from, to: from, applied: [], backupKey: '' }
  }

  const pending = MIGRATIONS
    .filter(m => m.version > from && m.version <= CURRENT_STORAGE_VERSION)
    .sort((a, b) => a.version - b.version)

  // 没有要跑的迁移（版本号缺口）也把版本对齐，避免每次启动都进这里
  const backupKey = backupCriticalData(wx, from)
  const api = createApi(wx)
  const applied = []
  let version = from

  for (let i = 0; i < pending.length; i++) {
    const migration = pending[i]
    try {
      migration.up(api)
    } catch (e) {
      console.error(`[Storage] 迁移 ${migration.name} 失败，停在 v${version}:`, e)
      return { from, to: version, applied, backupKey, error: e }
    }
    version = migration.version
    applied.push(version)
    // 每成功一步就落一次版本号：中途被杀进程时，已完成的那几步下次不会重跑
    api.set(STORAGE_VERSION_KEY, version)
  }

  if (version < CURRENT_STORAGE_VERSION) {
    api.set(STORAGE_VERSION_KEY, version)
  }

  if (applied.length > 0) {
    console.log(`[Storage] 存档迁移完成 v${from} → v${version}（${applied.join(', ')}）`)
  }
  return { from, to: version, applied, backupKey }
}
