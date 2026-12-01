// dsh-tool-budget —— 工具预算
//
// 病根：DSH 每轮把**所有已注册工具的完整 schema**送进模型。
// 实测本机 234 个工具 = 187,817 字符 ≈ 72,237 token，
// 而那个会话实际只调用过 2 个工具（占 2%）。
// 也就是说 98% 的 schema 成本，每轮都在付。
//
// 它做什么：按预设遮罩工具可见性。被遮住的工具**整份 schema 都不发送**
// （@deepseek-ai/dsh-tools README:169 原话：
//   "Restrictions that hide tools remove their entire schema cost for that agent."），
// 而不是调用时再拒——那样省不到一分钱。
//
// 为什么用 restrict 而不是 register({when})：
//   restrict 是运行时可变的（返回 disposer，随时解除），
//   所以能在一条会话里从 lean 切到 full 再切回去；
//   when 在注册时就定死了。
//
// 副作用（必须知道）：
//   README:173 —— 工具集或顺序一变，从第一个变化的 schema token 起 KV 缓存失效。
//   所以预设要**低频切换**，别每轮都调。

export const name = 'tool-budget'
export const inject = ['tools', 'agents']

/** 每个 agent 当前挂着的 disposer，切换时先撤旧的。 */
const applied = new WeakMap()

/** 每个 agent 额外点开的工具（在预设之外按需加载）。 */
const extras = new WeakMap()

/** 一份预设展开成 restrict 的 filter；extra 是运行时点开的工具名。 */
function compile(preset, extra) {
  const filter = {}
  const add = []
  if (Array.isArray(preset?.allow)) add.push(...preset.allow)
  if (extra && extra.size) for (const n of extra) add.push(n)
  if (add.length) {
    // 白名单必须含自己，否则一切过去就再也切不回来了。
    const allow = add.includes('tool_budget') ? add : [...add, 'tool_budget']
    filter.allow = [...new Set(allow)]
  }
  if (Array.isArray(preset?.deny) && preset.deny.length) {
    // 同理：deny 自己也等于自锁。
    const deny = preset.deny.filter(n => n !== 'tool_budget')
    if (deny.length) filter.deny = deny
  }
  return Object.keys(filter).length ? filter : null
}

/** 低估 token：实测 187817 字符 ≈ 72237 token，比值 2.6。 */
const tok = (s) => Math.round(String(s ?? '').length / 2.6)

/** 工具定义里的名字与描述，容错几种可能的返回形态。 */
function shape(d) {
  const fn = d?.function ?? d?.tool ?? d
  return {
    name: fn?.name ?? d?.name ?? '',
    desc: fn?.description ?? d?.description ?? '',
    raw: d,
  }
}

export function apply(ctx, config) {
  const cfg = config ?? {}
  const presets = cfg.presets ?? {}
  let active = typeof cfg.active === 'string' ? cfg.active : 'full'

  const diag = (msg) => {
    try { ctx.logger?.('tool-budget')?.info?.(msg) ?? console.log('[tool-budget] ' + msg) } catch { console.log('[tool-budget] ' + msg) }
  }

  const presetNames = () => Object.keys(presets)
  /** 当前宿主认识的全局工具名。插件级 ctx 拿的是全局视角，不受 agent 遮罩影响。 */
  function knownGlobalNames() {
    try {
      const defs = ctx.tools.definitions?.() ?? []
      const s = new Set()
      for (const d of defs) {
        const n = shape(d).name
        if (n) s.add(n)
      }
      return s
    } catch {
      return new Set()
    }
  }

  /** 对某个 agent 应用（或撤销）当前预设。 */
  function applyTo(agent, presetName) {
    const name = presetName ?? active
    // 先撤掉上一次的限制
    const prev = applied.get(agent)
    if (prev) {
      try { prev() } catch {}
      applied.delete(agent)
    }

    if (name === 'full' || !presets[name]) {
      return { preset: 'full', filter: null }
    }

    const filter = compile(presets[name], extras.get(agent))
    if (!filter) return { preset: 'full', filter: null }

    // 先原样交给 restrict：宿主认得就一步到位。
    // 不认得的名字（显示名 vs 注册名，或注册还没完成的插件）会让它整体拒绝，
    // 那时才按当前全局工具清单过滤一遍重试。
    // 不在之前先过滤，是因为 applyTo 可能早于某些工具完成注册（例如 skill），
    // 提前过滤会把它们误杀，而且一杀就再也长不出来。
    try {
      const off = agent.ctx.tools.restrict(filter)
      applied.set(agent, off)
      return { preset: name, filter }
    } catch (firstErr) {
      const known = knownGlobalNames()
      if (known.size) {
        const dropped = []
        for (const key of ['allow', 'deny']) {
          if (!filter[key]) continue
          filter[key] = filter[key].filter((n) => {
            if (n === 'tool_budget' || known.has(n)) return true
            dropped.push(n)
            return false
          })
        }
        if (dropped.length) {
          diag(`预设「${name}」里这些名字宿主不认识，已跳过：${[...new Set(dropped)].join('、')}`)
        }
        if (filter.allow && filter.allow.length) {
          try {
            const off = agent.ctx.tools.restrict(filter)
            applied.set(agent, off)
            return { preset: name, filter }
          } catch (e2) {
            diag(`给 agent 应用「${name}」失败：${e2?.message ?? e2}`)
            return { preset: 'full', filter: null, error: String(e2?.message ?? e2) }
          }
        }
      }
      diag(`给 agent 应用「${name}」失败：${firstErr?.message ?? firstErr}`)
      return { preset: 'full', filter: null, error: String(firstErr?.message ?? firstErr) }
    }
  }

  // 会话一建出来就应用，别等轮询。
  ctx.on('agent/created', ({ agent }) => {
    extras.set(agent, new Set())
    const r = applyTo(agent)
    if (r.error) diag(`新 agent 用 full 兜底（原因：${r.error}）`)
  })

  // ── 自动开组：一轮刚开始时，按用户消息里的关键词把要用的一组工具打开 ──
  // 注意：不要每 step 都判，只在 step===1（一轮的第一步）判一次，减 KV 缓存抖动。
  const rulesets = Array.isArray(cfg.rulesets) ? cfg.rulesets : []

  // agent/created 可能早于部分插件完成注册（skill、web_search 这些），此时
  // knownGlobalNames() 里还没有它们，白名单会当成「不认识」丢掉——技能目录
  // 就是这么消失的。第一轮 pre-step 时插件已全部就位，重挂一次补回来。
  const reapplied = new WeakSet()

  // 宿主会把 mnemon 快照、skills catalog、记忆召回、定时提醒塞进 user 角色的消息里。
  // 这些不是用户在说话——实测 30 个会话的 1665 条 user/message 里，1140 条是注入（68%）。
  // 扫它们会让每一组关键词都几乎每轮命中，自动开组就退化成「永远全开」。
  const INJECT_MARKS = [
    '<relevant-memories>', '<system-reminder>', '<user-persona>', '<scene-navigation>',
    '<memory-tools-guide>', '<acp ', 'Current runtime context.', '[MNEMON]',
    'MNEMON RUNTIME MEMORY SNAPSHOT', 'MNEMON VIEW TOOLS', 'Time sampled while preparing',
    'A skill is a reusable set', 'The available skill catalog changed',
    'The following workspace instructions', 'automatically generated checkpoint',
    '[SCHEDULE REMINDER]', 'dsh-mnemon:delegated', '你是只读侦察兵',
  ]

  function messageText(m) {
    const c = m?.content ?? m?.message?.content
    if (typeof c === 'string') return c
    if (Array.isArray(c)) {
      return c.map(x => (typeof x === 'string' ? x : (x?.type === 'text' ? (x.text ?? '') : ''))).join('\n')
    }
    if (typeof m?.text === 'string') return m.text
    return ''
  }

  // 从后往前找第一条不像注入的消息，拿它当这一轮的意图
  function lastRealUserText(messages) {
    const arr = Array.isArray(messages) ? messages : []
    for (let i = arr.length - 1; i >= 0; i--) {
      const t = messageText(arr[i])
      if (!t || t.length < 5) continue
      const head = t.slice(0, 240)
      if (INJECT_MARKS.some(p => head.includes(p))) continue
      return t
    }
    return ''
  }

  function autoOpen(agent, messages) {
    const text = lastRealUserText(messages)
    if (!text) return
    let set = extras.get(agent)
    if (!set) { set = new Set(); extras.set(agent, set) }
    let changed = false
    for (const rs of rulesets) {
      const kw = Array.isArray(rs?.keywords) ? rs.keywords : []
      const tools = Array.isArray(rs?.tools) ? rs.tools : []
      if (!kw.length || !tools.length) continue
      if (!kw.some(k => typeof k === 'string' && k && text.includes(k))) continue
      for (const t of tools) {
        if (typeof t === 'string' && t && !set.has(t)) { set.add(t); changed = true }
      }
    }
    if (!changed) return
    const r = applyTo(agent, active)
    diag(`按关键词开了：${[...set].join(', ')}${r.error ? ' · 但挂载失败：' + r.error : ''}`)
  }

  ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    // 兜底：插件晚于会话加载时 agent/created 不会再触发，谁在跑就给谁查一次。
    if (active !== 'full' && presets[active] && !applied.has(agent)) {
      if (!extras.get(agent)) extras.set(agent, new Set())
      const r = applyTo(agent)
      if (r.error) diag(`补应用到已有会话失败：${r.error}`)
      else diag('给已有会话补上遮罩（插件晚于会话加载）')
    }
    if (step === 1 && !reapplied.has(agent) && active !== 'full' && presets[active]) {
      reapplied.add(agent)
      if (!extras.get(agent)) extras.set(agent, new Set())
      const r = applyTo(agent)
      if (r.error) diag(`第一轮重挂失败：${r.error}`)
      else diag(`第一轮重挂完成，白名单 ${r.filter?.allow?.length ?? 0} 个`)
    }
    if (step === 1 && rulesets.length) {
      try { autoOpen(agent, messages) } catch (e) { diag(`自动开组失败：${e?.message ?? e}`) }
    }
    return next()
  })

  // 把当前 agent 找出来：工具是 agent-scoped，execute 里拿不到 agent，
  // 所以按 ctx.agents.list() 里 status 为 running 的那个取。
  function currentAgent() {
    try {
      const list = ctx.agents.list() || []
      // 刚从 running 挑；没有就挑最后一个（新建的通常排在后面）
      const running = list.filter(a => a.status === 'running')
      if (running.length) return running[running.length - 1]
      return list[list.length - 1] ?? null
    } catch { return null }
  }

  ctx.tools.register({
    name: 'tool_budget',
    description:
      '看或切换工具预算。预算 = 这一轮把多少工具的完整 schema 送给模型。\n'
      + 'action="use" 切档位；"search" 搜工具（按名字/描述）；"enable"/"disable" 单独开关某个工具。\n'
      + '为什么要它：本机 234 个工具全发 ≈ 72K token/轮，而一次会话通常只用 2-10 个。\n'
      + '推荐的用法：先 search 找，再 enable 几个，而不是整档切到 full。\n'
      + '注意：遮掩变化会让 KV 缓存从第一个变化的 schema 起失效，所以别频繁改。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'use', 'list', 'search', 'enable', 'disable'],
          description: 'status=看现状（默认）；use=切档位；list=列预设；search=搜工具；enable/disable=单独开关某个工具',
        },
        preset: { type: 'string', description: 'action=use 时必填，预设名' },
        query: { type: 'string', description: 'action=search 时必填，搜工具名或描述里的词' },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'action=enable/disable 时必填，工具名列表',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute(args) {
      const a = args || {}
      const action = a.action ?? 'status'

      if (action === 'list') {
        const lines = presetNames().map(n => {
          const p = presets[n]
          const bits = []
          if (Array.isArray(p?.allow)) bits.push(`allow ${p.allow.length} 个`)
          if (Array.isArray(p?.deny)) bits.push(`deny ${p.deny.length} 个`)
          const mark = n === active ? ' ← 当前' : ''
          return `- ${n}${mark}${bits.length ? '（' + bits.join('，') + '）' : '（不遮罩）'}`
        })
        return { text: `预设 ${presetNames().length} 个：\n${lines.join('\n') || '（无）'}` }
      }

      if (action === 'use') {
        const want = typeof a.preset === 'string' ? a.preset.trim() : ''
        if (!want) return { text: '需要 preset。用 action="list" 看有哪些。' }
        if (want !== 'full' && !presets[want]) {
          return { text: `没有「${want}」这个预设。现有：${presetNames().join(', ') || '无'}` }
        }
        active = want
        const agent = currentAgent()
        if (!agent) return { text: `已切到「${want}」，但没找到当前 agent，下次新会话生效。` }
        const r = applyTo(agent, want)
        if (r.error) return { text: `切到「${want}」失败：${r.error}` }
        return { text: `已切到「${want}」。下次模型请求起，被遮住的工具不再发送 schema。` }
      }

      if (action === 'search') {
        const q = String(a.query ?? '').trim().toLowerCase()
        if (!q) return { text: '需要 query（搜工具名或描述里的词）。' }
        // 必须用全局视角抓：definitions(scope) 只返回该 scope 的 visible，
        // 被 restrict 遮掉的从 agent 视角就看不见了，search 会越搜越少。
        // 插件级 ctx 没有 scope，拿到的是全量。
        let pool = []
        try { pool = ctx.tools.definitions?.() ?? [] } catch (e) { return { text: `读不到工具清单：${e?.message ?? e}` } }
        const hits = pool.map(shape).filter(t => t.name && (
          t.name.toLowerCase().includes(q) || String(t.desc).toLowerCase().includes(q)
        ))
        if (!hits.length) return { text: `没搜到名字或描述含「${q}」的工具。` }
        const lines = hits.slice(0, 25).map(t => `- ${t.name}  ${tok(JSON.stringify({ name: t.name, description: t.desc, parameters: t.raw?.parameters }))} tok`)
        const more = hits.length > 25 ? `\n……还有 ${hits.length - 25} 个` : ''
        return {
          text: `命中 ${hits.length} 个（名字或描述含「${q}」）：\n${lines.join('\n')}${more}\n\n用 action="enable" + names 把想要的打开。`,
        }
      }

      if (action === 'enable' || action === 'disable') {
        const names = Array.isArray(a.names) ? a.names.filter(x => typeof x === 'string' && x.trim()) : []
        if (!names.length) return { text: '需要 names（工具名数组）。' }
        if (active === 'full') {
          return { text: `当前是「full」档，本来就是全开的（不遮罩），不用开关单个工具。` }
        }
        const agent = currentAgent()
        if (!agent) return { text: '没找到当前 agent，下次新会话生效。' }
        let set = extras.get(agent)
        if (!set) { set = new Set(); extras.set(agent, set) }
        for (const n of names) {
          if (action === 'enable') set.add(n)
          else set.delete(n)
        }
        const r = applyTo(agent, active)
        if (r.error) return { text: `${action} 失败：${r.error}` }
        const n = r.filter?.allow?.length ?? 0
        return {
          text: `${action === 'enable' ? '已打开' : '已关闭'} ${names.join(', ')}。\n当前白名单 ${n} 个工具，改完这一轮起生效。`,
        }
      }

      // status
      const agent = currentAgent()
      const p = presets[active]
      const hidden = Array.isArray(p?.allow)
        ? `allow 白名单 ${p.allow.length} 个（其余全遮）`
        : Array.isArray(p?.deny)
          ? `deny ${p.deny.length} 个`
          : '不遮罩（全部发送）'
      return {
        text: [
          `当前预设：${active}`,
          `规则：${hidden}`,
          `预设总数：${presetNames().length}`,
          `当前 agent：${agent ? (agent.session?.id ?? '(未知会话)') : '(未找到)'}`,
          `额外点开：${agent && extras.get(agent)?.size ? [...extras.get(agent)].join(', ') : '（无）'}`,
          '',
          'action="list" 看预设；"search"+query 搜工具；"enable"/"disable"+names 开关单个。',
        ].join('\n'),
      }
    },
  })

  // 插件可能晚于会话加载（hmr 重载 / 后装），这时 agent/created 不会再触发。
  // 不在 apply 里补——apply 跑在会话建立前，那时补会和 agent/created 重叠。
  // 放到 agent/pre-step 里：谁在跑就给谁检查一次，天然幂等。

  diag(`已加载 · 预设 ${presetNames().length} 个 · 当前 ${active}`)
}
