// 把 lean-context（dsh-tool-budget）装进一个 DSH profile。
//
// 幂等：已经装过就只报状态，不动文件。
// 安全：改之前先备份 package.json；--dry 只打印将改什么。
//
// 用法：
//   node install.mjs --dry
//   node install.mjs
//   node install.mjs --profile "C:/Users/you/.dsh/profiles/desktop/package.json"
//
// ⚠️ 这个脚本会写 profile 的 package.json，而 dsh-hmr 监听它 ——
//    写下去会 dispose 正在跑的回合。别在对话中途跑：关掉会话再跑，或写完立刻重启。

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_NAME = 'dsh-tool-budget'
const PLUGIN_DIR = HERE
const LINK_SPEC = 'link:' + PLUGIN_DIR.replaceAll('\\', '/')

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined
}

const dry = process.argv.includes('--dry')
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const PROFILE = resolve(argValue('--profile') || join(dshHome, 'profiles', 'desktop', 'package.json'))
const BACKUP = PROFILE + '.bak-before-tool-budget'

const log = (...a) => console.log(...a)
const die = (msg) => { console.error('✗ ' + msg); process.exit(1) }

// ── 前置检查 ────────────────────────────────────────────
if (!existsSync(join(PLUGIN_DIR, 'package.json'))) die('插件目录不对：' + PLUGIN_DIR)
if (!existsSync(join(PLUGIN_DIR, 'index.js'))) die('插件缺 index.js')
if (!existsSync(join(PLUGIN_DIR, 'cordis.patch.yml'))) die('插件缺 cordis.patch.yml')
if (!existsSync(PROFILE)) die('profile 不存在：' + PROFILE)

const raw = readFileSync(PROFILE, 'utf8')
let pkg
try { pkg = JSON.parse(raw) } catch (e) { die('profile package.json 解析失败：' + e.message) }

const deps = pkg.dependencies ?? (pkg.dependencies = {})
const bundles = pkg.dsh?.profile?.bundles ?? null
if (!Array.isArray(bundles)) die('profile 里没有 dsh.profile.bundles 数组，不猜结构，停手')

const hasDep = Object.prototype.hasOwnProperty.call(deps, PLUGIN_NAME)
const hasBundle = bundles.includes(PLUGIN_NAME)

log('┌ ' + PLUGIN_NAME + ' 安装检查')
log('│ 插件目录：' + PLUGIN_DIR)
log('│ profile：' + PROFILE)
log('│ dependencies 已有：' + (hasDep ? '是（' + deps[PLUGIN_NAME] + '）' : '否'))
log('│ bundles 已有：' + (hasBundle ? '是' : '否'))

if (hasDep && hasBundle) {
  log('└ 已经装好了，无需改动。')
  process.exit(0)
}

// ── 备份 ────────────────────────────────────────────────
if (!dry) {
  mkdirSync(dirname(BACKUP), { recursive: true })
  copyFileSync(PROFILE, BACKUP)
}
log('│ 备份：' + (dry ? '(dry-run 未写) ' : '') + BACKUP)

// ── 改动 ────────────────────────────────────────────────
if (!hasDep) deps[PLUGIN_NAME] = LINK_SPEC
if (!hasBundle) bundles.push(PLUGIN_NAME)

const out = JSON.stringify(pkg, null, 2) + '\n'
if (dry) {
  log('└ --dry：以下改动未落盘。')
  log('   dependencies.' + PLUGIN_NAME + ' = ' + LINK_SPEC)
  log('   bundles 末尾追加 ' + PLUGIN_NAME + '（共 ' + bundles.length + ' 个）')
  process.exit(0)
}

writeFileSync(PROFILE, out, 'utf8')

// 回读确认
const back = JSON.parse(readFileSync(PROFILE, 'utf8'))
const okDep = back.dependencies?.[PLUGIN_NAME] === LINK_SPEC
const okBundle = back.dsh?.profile?.bundles?.includes(PLUGIN_NAME)
log('│ 回读：dependencies ' + (okDep ? '✓' : '✗') + ' · bundles ' + (okBundle ? '✓' : '✗'))
if (!okDep || !okBundle) die('写回后回读不一致，请从备份还原：' + BACKUP)

log('└ 写完。要重启 DSH 才加载。')
log('回退：把 ' + BACKUP + ' 复制回 ' + PROFILE + ' 再重启。')
