# lean-context

给 DeepSeek Harness 的工具按需注入。

**一个 30 轮的会话，234 个工具定义，72,237 token，实际用了 2 个。**

每轮请求都重发同一份完整的工具 schema。这个插件把它压下去。

## 数字

| 档位 | 工具数 | ≈token | 用途 |
|---|---:|---:|---|
| `full` | 234 | 72,237 | 什么都不遮 |
| `lean`（默认） | 35 | ≈13,000 | 日常开发 |
| `minimal` | 10 | ≈7,000 | 只读排查 |

再往下靠关键词自动开组和手动搜索。

背后是 `ctx.tools.restrict()` ——**被隐藏的工具不占 token，不是「描述了你可以不用」，是根本不存在。**

## 三层

**粗：** `tool_budget({action:"use", preset:"minimal"})` 整档切。

**细：** `tool_budget({action:"search", query:"video"})` 搜 → `tool_budget({action:"enable", names:[...]})` 开。

**自动：** 挂 `agent/pre-step`，每轮第一步扫用户消息，命中关键词就开那一组。提到「分镜」「弹幕」自动开 video 组，提到「任务板」「卡片」自动开 task_board 组。

## 安装

```bash
node _ops/install-tool-budget.mjs --dry   # 先看会改什么
node _ops/install-tool-budget.mjs         # 真的装
```

装完**重启 DSH**。改动落在 `profiles/desktop/package.json` 的 `dsh.profile.bundles` 末尾，dsh-hmr 监听着那个文件，会 dispose 正在跑的回合——所以必须重启。

回退：删掉 `bundles` 里最后那行 `dsh-tool-budget`，或从 `DSH运维/_archive-*/` 恢复 package.json 备份。

## 一个反直觉的点

直觉会说「越精确越好」——每轮只给刚刚需要的那几个。

**在软件里不成立。**

`dsh-tools` 的文档写得很清楚：工具集一变，KV 缓存从第一个变化的 token 起全部失效。所以「每次刚好给到需要的」这个动作本身有成本。

真正的最优是**低频精确**：

- 一轮开头判一次，然后稳住
- 一次性开齐，不要用到一个开一个
- 整档切换优于零碎开关

自动开组只跑 `step === 1` 就是这个原因。
## 一条原则

**看不见的东西，不在我这里留任何痕迹，也不占我的预算。**

这条比「描述了你可以不用」硬得多。Anthropic 的 Tool Search 是让工具**留在清单里但推迟展开**——模型仍然知道「有这么个东西，需要时可以搜」。`ctx.tools.restrict()` 是从可见集合里**彻底拿掉**：模型不仅不能用，也不会知道它存在。

两者都省 token，但含义不同：

- deferred：模型知道「有，只是先不给我看」
- restrict：模型不知道「有」

对一个要被调度的系统来说，第二种更彻底。它把**权限**和**认知预算**绑成同一件事——查不了的东西，也不该占脑子。一个自己都不知道自己有什么的 agent，不会因为「知道有」而分心，也不会因为「想不起来」而绕路。

## 文档

- [怎么量出这 72,237 token](docs/measurement.md) — 会话文件格式、zstd 多帧的坑、按组分布
- [为什么是三层](docs/architecture.md) — 设计取舍、KV 缓存的代价、未验证的假设
- [注入过滤](docs/injection-filter.md) — 为什么扫全部消息会让自动开组永远命中（68% 的 user 消息是注入）

## 状态

**尚未在真实宿主里验证过。** 23 项自测通过，以下四条实测缺失，记录在 `docs/architecture.md` 末尾：

1. 全局视角能不能搜到被遮罩的工具
2. `agent/pre-step` 的 messages 是否包含当前轮输入
3. ~~关键词表是不是拍脑袋定的~~ → 已验：525 条真实输入命中 17.3%（`docs/injection-filter.md`），但注入过滤本身只在自测里跑过
4. 活宿主里 `messages` 数组的真实形状（自测用的是 `{text}`，实际可能是 `{content:[{type:'text'}]}`）
## 许可

[PolyForm Noncommercial 1.0.0](LICENSE) — 非商业用途自由使用、修改、分发。商业使用需另行授权。

## 不做什么

不改 DSH 源码。不动 skills catalog 的注入机制。不做跨会话的自动决策。
