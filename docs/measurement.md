# 怎么量出「每轮到底为工具花了多少 token」

大多数关于 tool schema 开销的讨论都停在「据说很贵」。这篇记录的是怎么在一台真实机器上把它数出来，以及数出来的结果。

## 结论先行

在一台跑了 30 轮的 DSH 会话上：

| 项 | 数值 |
|---|---:|
| 工具定义数量 | **234 个** |
| 工具定义 JSON 体积 | **187,817 字符** |
| 折算 token | **≈72,237** |
| 该会话实际调用过的工具 | **2 个**（`ops_bash`、`bash`） |
| 实际用到的部分 | **≈1,105 token，占 2%** |

**98% 的 schema 是每轮都在付、但一次也没用上的。**

## 数据从哪来

DSH 把每轮请求完整落盘在会话文件里：

```
<dsh-home>/sessions/--<工作区路径转义>--/<session-uuid>/session.v4.jsonl.zstd
```

里面有一类事件叫 `request/header`，它的 `data.header` 就是这一轮发出去的完整请求头：

```
data.header = {
  config: { provider, model, reasoningEffort },
  adapterDefaults,
  tools: [ ...234 个工具定义... ]
}
```

**一次会话只有一条 `request/header`** —— DSH 只在工具集变化时才重发。但工具集不变时，**模型每一轮收到的仍然是同一份**。

## 踩的第一个坑：zstd 是多帧拼接的

文件名带 `.zstd`，但**不是单个 zstd 流**。这个文件是 **178 个 zstd frame 首尾相接**（每行写一次就压一次）。

Node 的 `zstdDecompressSync()` 和 `createZstdDecompress()`：

```js
// 只会解出第一个 frame —— 319 字节，然后静默停止
const data = zstdDecompressSync(raw)
```

不报错，只是**默默给你 319 字节**。如果只看解压是否成功，会以为文件就这么大。

### 解法：按 magic 切帧

zstd 的 magic number 是 `0x28 0xB5 0x2F 0xFD`。扫一遍字节流，在每处 magic 处切一刀，逐段解压：

```js
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const raw = readFileSync(path)

const starts = []
for (let i = 0; i + 4 <= raw.length; i++) {
  if (raw[i] === 0x28 && raw[i + 1] === 0xb5 &&
      raw[i + 2] === 0x2f && raw[i + 3] === 0xfd) starts.push(i)
}

let out = Buffer.alloc(0)
for (let i = 0; i < starts.length; i++) {
  const start = starts[i]
  const end = i + 1 < starts.length ? starts[i + 1] : raw.length
  try { out = Buffer.concat([out, zstdDecompressSync(raw.subarray(start, end))]) } catch {}
}
```

实测：**178 段全部解压成功，319 字节 → 861,319 字节。**

一个注意点：magic 可能在压缩数据内部偶然出现。稳妥做法是把预期帧数（行数）当校验，解出来的段数少于预期就是切错了。

## 数出来之后做什么

拿到 `tools` 数组，按前缀聚合：

```js
const groups = new Map()
for (const t of tools) {
  const prefix = t.name.includes('_') ? t.name.split('_')[0] : t.name
  const size = JSON.stringify(t).length
  const g = groups.get(prefix) ?? { n: 0, chars: 0 }
  g.n++; g.chars += size
  groups.set(prefix, g)
}
```

字符数 ÷ 2.6 是一个够用的 token 估算（英文占比高的 schema 用 ÷3.5，中文说明多的用 ÷2.2）。要精确就用真正的 tokenizer，但用来比较"哪个组最贵"不需要。

## 实测分布

| 组 | 个数 | 字符 | ≈token | 占比 |
|---|---:|---:|---:|---:|
| task | 17 | 23,743 | 9,132 | 13% |
| mnemon | 17 | 15,631 | 6,012 | 8% |
| video | 10 | 15,251 | 5,866 | 8% |
| mcp_connector | 25 | 13,070 | 5,027 | 7% |
| memory | 19 | 11,957 | 4,599 | 6% |
| ops | 6 | 9,290 | 3,573 | 5% |
| see_now | 1 | 7,457 | 2,868 | 4% |
| bili | 18 | 7,431 | 2,858 | 4% |
| plugin | 3 | 4,927 | 1,895 | 3% |
| soul | 15 | 4,867 | 1,872 | 3% |
| schedule | 4 | 4,719 | 1,815 | 3% |
| mcp__&lt;server&gt; | 15 | 4,474 | 1,721 | 2% |
| gh | 7 | 4,435 | 1,706 | 2% |
| read | 5 | 4,261 | 1,639 | 2% |
| subagent | 2 | 3,830 | 1,473 | 2% |
| workflow | 1 | 3,389 | 1,303 | 2% |
| acp | 3 | 3,344 | 1,286 | 2% |
| 其余 | — | — | ~6,700 | 9% |

单个最贵的 12 个：`see_now` 7,457 字符、`task_board_create` 4,266、`video_storyboard` 3,925、`workflow` 3,389、`task_board_manage` 3,307、`memory_write` 3,149、`mnemon_runtime_memory` 3,036、`ops_grep` 2,967、`video_zoom` 2,960、`ops_bash` 2,872、`plugin_manager` 2,675、`edit` 2,647。

**一个 `see_now` 抵得上这个会话实际用掉的全部 schema 的 2.6 倍。**

## 为什么这件事值得单独写

因为优化必须先知道钱花在哪。凭感觉去砍「用不上的工具」，砍掉的往往是描述短的那些，而真正的大头可能在几个很少用但描述极长的工具上。

**先量，再改。**

## 局限

- 只统计了 `tools` 字段。system prompt、skills catalog、历史消息另计。
- token 数是字符数折算，不是计费口径的精确值。要精确值得用 provider 的 usage 字段。
- 一个会话只有一条 `request/header`，样本量小。跨会话对比需要脚本批处理。

## 第二场景实测（2026-12-03）

用同一套方法量了装插件之后的会话（lean 预设 + 关键词开组）：

| 项 | 全量场景（12-01） | lean 场景（12-03） |
|---|---:|---:|
| 工具数 | 234 | 40 |
| schema 字符 | 187,817 | 41,721 |
| ≈token | 72,237 | 16,047 |
| 实际调用（distinct） | 2 | 10 |
| 实际用到字符 | ≈2,873 | 14,550 |
| 实际用到占比 | 2% | 34.9% |

结论：lean 后利用率从 2% 升到 34.9%——省掉的大部分是永远用不到的工具；剩下的浪费是「40 个里 30 个本轮没用」。注意口径：2% 是「实际用到 / 全量」，34.9% 是「实际用到 / lean 后」，两个比例不能直接比大小；能比的是绝对 token，每轮从 ≈72,237 降到 ≈16,047。lean 下分组开销（token）：ops 3,688 / memory 1,938 / edit 1,050 / subagent 829 / evolve 749 / acp 603 / read 581 / mcp 576 / mnemon 510。
