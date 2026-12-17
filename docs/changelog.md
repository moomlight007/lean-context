# changelog

本文件记录 lean-context（`dsh-tool-budget`）的演进。日期是提交日期，commit 是本地/GitHub 同步的 hash。

## 2026-12-17 · 开源准备

- 换 MIT 许可（原 PolyForm Noncommercial 1.0.0）。
- README：lean 档数字改成实测值（40 个工具 / ≈16,000 token）；安装说明改用仓库自带的 `install.mjs`；状态节改成「已在真实宿主跑起来」（12-03 实测）。
- 新增 `install.mjs`：个人 workspace 脚本收进仓库，默认写 `~/.dsh/profiles/desktop/package.json`，支持 `--profile` 与 `--dry`，先备份再改。
- `cordis.patch.yml` 补上 `dispatch` 规则组（`hub_status` / `hub_register` / `hub_enqueue` / `hub_claim` / `hub_renew` / `hub_complete`，关键词：调度 / 派活 / 认领 / 任务队列 / worker / hub）。

## 2026-12-03 · 建仓与首次发布

- `e66cdd0` docs: 补「一条原则」与人设边界，关键词表实测 17.3% 命中（12-01 会话数据）
- 首次建 GitHub 仓 `moomlight007/lean-context`（private）并推送，远端与本地 HEAD 一致。

## 2026-12-01 · 安装到 desktop profile 并修复遮罩不生效

- `081d4d7` initial: 工具按需注入插件 + 测量方法 + 设计文档
  - `restrict()` API：被隐藏的工具整份 schema 都不发（`dsh-tools/README.md:169`）。
  - 三档预设 full / lean / minimal，默认 lean。
  - 两次误杀教训写进设计：空 filter 是 no-op、不能遮 `run_code`、必须 scoped context。
- `2537059` fix: 自动开组改为只扫真实用户输入
  - 起因：自动开组从不触发。统计 12-01 会话的 1665 条 `user/message`，其中 1140 条（68%）是宿主注入（记忆召回、系统提醒、skill 目录等），真实用户输入只有 525 条。
  - 修法：18 个注入前缀的 `INJECT_MARKS` + `lastRealUserText()` 从后往前找第一条真实输入。
  - 自测 23 通过 / 0 失败。
- `f041aad` fix: 白名单用注册名而非显示名；restrict 前按全局工具清单自愈过滤
  - 遮罩「查得到、开不了」的真因：`restrict()` 认注册名，白名单写的是显示名。修两层：白名单改注册名 + 过滤掉全局清单里不存在的名字。
- `14e1edd` fix: 改为先试 restrict、失败再过滤，避免误杀晚注册的工具
- `e6abe4d` fix: 第一轮 pre-step 重挂一次，补回晚注册的工具

## 2026-12-01 · 动态开关（Tool Search）

- `compile(preset, extra)` 增加 `extras`（每个 agent 额外点开的工具，与预设白名单合并）。
- 新增三个 action：`status` / `search` / `enable` / `disable`（按名字单独开关）。
- lean 预设补进 `working_directory` 与 `mnemon_recall`（35 个）。

## 2026-12-01 · 初版

- 起因：在一个 30 轮真实会话上量出 234 个工具定义 / 187,817 字符 / ≈72,237 token，实际只用 2 个工具（≈1,105 token，2%）。
- 产物：`index.js`（约 200 行）、`cordis.patch.yml`（三档预设）、`selftest.mjs`（13 个用例）、README、设计文档（measurement / architecture / injection-filter）。
- 测量方法：会话文件里 `request/header` 事件的 `data.header.tools` 即当轮完整工具表；zstd 多帧按 magic `0x28 0xB5 0x2F 0xFD` 切帧逐段解压；字符 ÷ 2.6 估 token。

## 未验证 / 待办

- 真实宿主里的注入事件形状：`INJECT_MARKS` 是枚举不是穷举，宿主加新注入类型要补。
- `agent/pre-step` 的 `messages` 是否包含当前轮输入：目前按「能」写，没在活宿主动手验证过。
- 关键词表命中率：12-01 会话数据 17.3%，还没在第二场景复测。
- 全量到 lean 的切换对 KV 缓存的影响：切换那一下会从第一个变化的 schema 起失效，预设应低频切换（README 已写明）。
