// 不启动 DSH，用假 ctx 跑一遍插件逻辑，验证行为而不是语法。
// 跑法：node selftest.mjs

import { apply, name, inject } from './index.js'

let pass = 0, fail = 0
async function t(label, fn) {
  try { await fn(); console.log('  ok   ' + label); pass++ }
  catch (e) { console.log('  FAIL ' + label + ' → ' + e.message); fail++ }
}
const eq = (a, b) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`)
  }
}

// ── 假 ctx：注册监听后**手动触发** agent/created，因为真宿主才会触发 ──
function makeCtx(config) {
  const registered = []
  const listeners = new Map()
  const restricted = []

  const agent = {
    status: 'running',
    session: { id: 'sess-test' },
    ctx: {
      tools: {
        restrict: (filter) => {
          restricted.push(filter)
          return () => { restricted.push({ __lifted: true }) }
        },
      },
    },
  }

  const ctx = {
    logger: () => ({ info: () => {} }),
    on: (evt, fn) => { listeners.set(evt, fn) },
    tools: {
      register: (def) => { registered.push(def); return () => {} },
      definitions: () => ([ // 假的全量工具清单
        { name: 'video_storyboard', description: '把视频切成故事板' },
        { name: 'video_zoom', description: '放大看某一小段' },
        { name: 'see_now', description: '看用户屏幕' },
        { name: 'read', description: '读文件' },
        { name: 'write', description: '写文件' },
        { name: 'task_board_list', description: '任务板' },
        { name: 'pwsh', description: '跑命令' },
      ]),
    },
    agents: { list: () => [agent] },
  }

  apply(ctx, config)

  // 宿主建会话时会触发；这里手动补一次
  const createdAt = listeners.get('agent/created')
  if (createdAt) createdAt({ agent, source: 'test' })

  return { ctx, registered, listeners, restricted, agent }
}

console.log('\n[dsh-tool-budget selftest]')
console.log('name = ' + name + ' · inject = ' + JSON.stringify(inject))

const config = {
  active: 'lean',
  presets: {
    full: { deny: [] },
    lean: { allow: ['pwsh', 'read', 'write'] },
    minimal: { allow: ['pwsh'] },
  },
  rulesets: [
    { name: 'video', keywords: ['分镜', '字幕'], tools: ['video_storyboard', 'video_zoom'] },
    { name: 'soul', keywords: ['人格'], tools: ['soul_read'] },
    { name: 'taskboard', keywords: ['任务板'], tools: ['task_board_list', 'task_board_get'] },
  ],
}
const m = makeCtx(config)
const tool = () => m.registered.find(d => d.name === 'tool_budget')

await t('导出 name / inject / apply', () => {
  eq(name, 'tool-budget')
  eq(inject, ['tools', 'agents'])
  if (typeof apply !== 'function') throw new Error('apply 不是函数')
})

await t('注册了 tool_budget 工具，且描述带量化依据', () => {
  const f = tool()
  if (!f) throw new Error('没注册 tool_budget')
  if (!f.description.includes('72K')) throw new Error('description 缺量化依据')
  eq(f.parameters.properties.action.enum, ['status', 'use', 'list', 'search', 'enable', 'disable'])
})

await t('监听了 agent/created', () => {
  if (!m.listeners.has('agent/created')) throw new Error('没监听')
})

await t('agent/created 后应用了 lean 的 allow 白名单，并自动补上自己', () => {
  eq(m.restricted.length, 1)
  const f = m.restricted[0]
  if (!f.allow) throw new Error('没有 allow')
  if (!f.allow.includes('tool_budget')) throw new Error('白名单没含 tool_budget → 一切过去就自锁')
  eq(f.allow.slice(0, 3), ['pwsh', 'read', 'write'])
})

await t('action=status 报当前预设与 agent 会话 id', async () => {
  const res = await tool().execute({})
  if (!res.text.includes('当前预设')) throw new Error('缺当前预设')
  if (!res.text.includes('sess-test')) throw new Error('没报会话 id')
})

await t('action=list 列出全部预设并标出当前', async () => {
  const res = await tool().execute({ action: 'list' })
  for (const n of ['full', 'lean', 'minimal']) {
    if (!res.text.includes(n)) throw new Error('缺 ' + n)
  }
  if (!res.text.includes('← 当前')) throw new Error('没标当前')
})

await t('action=use 切 minimal：先撤旧的再挂新的', async () => {
  const before = m.restricted.length
  const res = await tool().execute({ action: 'use', preset: 'minimal' })
  if (!res.text.includes('minimal')) throw new Error('回执没写 minimal：' + res.text)
  eq(m.restricted.length, before + 2) // 1 撤销 + 1 新挂
  if (!m.restricted[before].__lifted) throw new Error('切换时没撤旧限制')
  eq(m.restricted[before + 1].allow, ['pwsh', 'tool_budget'])
})

await t('action=use 切不存在的预设会被拒', async () => {
  const res = await tool().execute({ action: 'use', preset: 'nope' })
  if (!res.text.includes('没有')) throw new Error('没拒绝：' + res.text)
})
await t('action=search 按词搜工具', async () => {
  const res = await tool().execute({ action: 'search', query: 'video' })
  if (!res.text.includes('video_storyboard')) throw new Error('没搜到 video_storyboard')
  if (res.text.includes('see_now')) throw new Error('不该出现 see_now')
})

await t('action=enable 把工具加进白名单（不丢预设里的）', async () => {
  const res = await tool().execute({ action: 'enable', names: ['video_zoom'] })
  if (!res.text.includes('已打开')) throw new Error('回执不对：' + res.text)
  const f = m.restricted[m.restricted.length - 1]
  if (!f.allow.includes('video_zoom')) throw new Error('白名单没含 video_zoom')
  if (!f.allow.includes('pwsh')) throw new Error('丢了预设的 pwsh')
  if (!f.allow.includes('tool_budget')) throw new Error('丢了 tool_budget')
})

await t('action=disable 把它移除', async () => {
  await tool().execute({ action: 'disable', names: ['video_zoom'] })
  const f = m.restricted[m.restricted.length - 1]
  if (f.allow.includes('video_zoom')) throw new Error('没移除 video_zoom')
  if (!f.allow.includes('pwsh')) throw new Error('误伤了 pwsh')
})

await t('full 档下 enable 会提醒不用开关', async () => {
  await tool().execute({ action: 'use', preset: 'full' })
  const res = await tool().execute({ action: 'enable', names: ['see_now'] })
  if (!res.text.includes('full')) throw new Error('没提醒：' + res.text)
  await tool().execute({ action: 'use', preset: 'minimal' }) // 复原给后面的用例
})

await t('agent/pre-step 命中关键词会自动开组', async () => {
  const pre = m.listeners.get('agent/pre-step')
  if (!pre) throw new Error('没监听 pre-step')
  const before = m.restricted.length
  await pre({ agent: m.agent, messages: [{ text: '帮我做个分镜' }], step: 1 }, async () => ({ kind: 'accept' }))
  if (m.restricted.length <= before) throw new Error('没触发重挂')
  const f = m.restricted[m.restricted.length - 1]
  if (!f.allow?.includes('video_storyboard')) throw new Error('没开 video_storyboard')
  if (!f.allow?.includes('video_zoom')) throw new Error('没开 video_zoom')
  if (f.allow?.includes('soul_read')) throw new Error('没命中却开了 soul 组')
})

await t('agent/pre-step 不命中就不动', async () => {
  const pre = m.listeners.get('agent/pre-step')
  const before = m.restricted.length
  await pre({ agent: m.agent, messages: [{ text: '今天天气不错' }], step: 1 }, async () => ({ kind: 'accept' }))
  if (m.restricted.length !== before) throw new Error('没命中却重挂了')
})

await t('agent/pre-step 只在 step===1 判，后续 step 不动', async () => {
  const pre = m.listeners.get('agent/pre-step')
  const before = m.restricted.length
  await pre({ agent: m.agent, messages: [{ text: '人格' }], step: 2 }, async () => ({ kind: 'accept' }))
  if (m.restricted.length !== before) throw new Error('step 2 不该触发')
})

await t('注入消息不算用户输入：最后一条是 mnemon 快照时不触发', async () => {
  const pre = m.listeners.get('agent/pre-step')
  const before = m.restricted.length
  const inject = 'MNEMON RUNTIME MEMORY SNAPSHOT\nEntry annotations default to importance=normal and ages=0d...'
  await pre({ agent: m.agent, messages: [{ text: '人格' }, { text: inject }], step: 1 }, async () => ({ kind: 'accept' }))
  if (m.restricted.length !== before) throw new Error('注入消息不该触发开组')
})

await t('跳过注入往前找：真用户消息在注入之前时仍能命中', async () => {
  const pre = m.listeners.get('agent/pre-step')
  const before = m.restricted.length
  const inject = '<relevant-memories>\n以下是当前对话召回的相关记忆，不代表当前任务进程…'
  await pre({ agent: m.agent, messages: [{ text: '帮我看看任务板' }, { text: inject }], step: 1 }, async () => ({ kind: 'accept' }))
  if (m.restricted.length <= before) throw new Error('跳过注入后应该命中前一条')
  const f = m.restricted[m.restricted.length - 1]
  if (!f.allow?.includes('task_board_list')) throw new Error('没开 taskboard 组')
})

await t('全是注入时不触发', async () => {
  const pre = m.listeners.get('agent/pre-step')
  const before = m.restricted.length
  await pre({ agent: m.agent, messages: [{ text: 'A skill is a reusable set of task-specific instructions.' }], step: 1 }, async () => ({ kind: 'accept' }))
  if (m.restricted.length !== before) throw new Error('纯注入不该触发')
})

await t('action=use 切 full：只撤销不挂新限制', async () => {
  const before = m.restricted.length
  const res = await tool().execute({ action: 'use', preset: 'full' })
  if (!res.text.includes('full')) throw new Error('回执没写 full')
  eq(m.restricted.length, before + 1)
  if (!m.restricted[m.restricted.length - 1].__lifted) throw new Error('full 没撤销限制')
})

await t('deny 模式会把自己从 deny 里剔掉（防自锁）', () => {
  const m2 = makeCtx({ active: 'x', presets: { x: { deny: ['tool_budget', 'see_now'] } } })
  eq(m2.restricted[0].deny, ['see_now'])
})

await t('空 preset 不产生任何限制', () => {
  const m3 = makeCtx({ active: 'empty', presets: { empty: {} } })
  eq(m3.restricted.length, 0)
})

await t('unknown preset 名兜底为不限（不崩）', () => {
  const m4 = makeCtx({ active: 'typo', presets: { lean: { allow: ['x'] } } })
  eq(m4.restricted.length, 0)
})

await t('restrict 抛错时 apply 不崩', () => {
  const bad = {
    status: 'running',
    session: { id: 's' },
    ctx: { tools: { restrict: () => { throw new Error('boom') } } },
  }
  const listeners = new Map()
  const ctx = {
    logger: () => ({ info: () => {} }),
    on: (e, fn) => { if (e === 'agent/created') listeners.set('ac', fn) },
    tools: { register: () => () => {} },
    agents: { list: () => [bad] },
  }
  apply(ctx, { active: 'lean', presets: { lean: { allow: ['x'] } } })
  listeners.get('ac')?.({ agent: bad, source: 'test' }) // 不应抛出
})

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
