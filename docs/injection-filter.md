# 注入过滤：为什么「扫用户消息」在原形态下是坏的

## 发现

写第一版时，`autoOpen` 把 `payload.messages` 全部 `JSON.stringify()` 拼成一个大字符串，再用关键词 `includes()` 判断。

跑自测是通过的 —— 因为自测里的 `messages` 只装了 `{ text: '帮我做个分镜' }` 这种。

**真宿主的消息不是这样。**

## 数据

用 30 个主工作区会话的 session 记录统计（脚本见 `_tmp/ruleset-audit2.mjs`，方法见 `measurement.md`）：

```
user/message 事件总数          1665
判定为注入                      1140   (68%)
真实用户输入                     525
```

`video` / `taskboard` / `mnemon` / `soul` 四组关键词，在这 525 条真实输入里命中 **91 条 = 17.3%**。

如果按原形态（扫全部 1665 条）算，四组的命中率分别是 36.8% / 8.1% / 6.2% / 0.9% —— **看起来正常，其实全是噪音**。

## 噪音长什么样

命中的字符串几乎全部来自宿主自己塞进来的 user 角色消息：

| 来源 | 典型前缀 |
|---|---|
| 记忆召回 | `<relevant-memories>` |
| 系统提醒 | `<system-reminder>` |
| 人格画像 | `<user-persona>` / `<scene-navigation>` |
| 记忆工具说明 | `<memory-tools-guide>` |
| ACP 标记 | `<acp tokens=...>` |
| mnemon 快照 | `MNEMON RUNTIME MEMORY SNAPSHOT` |
| skills catalog | `A skill is a reusable set of task-specific instructions.` |
| 工作区指令 | `The following workspace instructions are relevant` |
| 定时提醒 | `[SCHEDULE REMINDER]` |
| 委派任务 | `[dsh-mnemon:delegated ...]` |
| 自动检查点 | `This is an automatically generated checkpoint` |

**为什么这件事要命**：skills catalog 里含「视频」「字幕」这类词；mnemon 快照里含「记忆空间」；委派提示词里含「人格」。这些每轮都在，于是**每一组关键词都几乎每轮命中**，遮罩退化成「永远全开」—— 三个档、七个预设、四组规则，全白做。

而 `surfaceOp` 字段在这批样本里全是 `"append"`，**没法用它区分注入与真人输入**。

## 修法

`index.js` 里加了三个东西：

```js
const INJECT_MARKS = [ /* 18 个前缀 */ ]
function messageText(m) { /* 从 m.content / m.message.content / m.text 取文本 */ }
function lastRealUserText(messages) {
  // 从后往前找第一条不像注入的消息
}
```

`autoOpen` 改成只扫 `lastRealUserText(messages)` 返回的那一条。

**为什么是「从后往前」而不是「取第一条」**：一轮里可能有多条 user 消息（多段输入、工具结果回灌），最新的那条才是这一轮的意图。

**为什么是「前缀匹配」而不是「正则全文」**：注入块可能很长（mnemon 快照有几 KB），只比较前 240 字符够用且便宜。

## 局限

1. **18 个前缀是枚举出来的，不是穷举的。** 宿主以后加新的注入类型，这里就得补。补的办法：`ruleset-audit2.mjs` 再跑一遍，看新出现的高频前缀。
2. **没验证过 `messages` 数组的真实形状。** 自测里是 `{ text: '...' }`；活宿主里可能是 `{ content: [{ type: 'text', text: '...' }] }`，`messageText()` 两种都处理了，但 `messageText()` 本身没在活宿主里跑过。
3. **假设注入永远在消息开头。** 如果某天某个注入块前面加了别的字符，前缀匹配会漏。
4. **没区分「人写的但含关键词」与「注入」。** 比如用户真的说「B站这个视频的字幕」，会被正确命中；但如果用户转发了一段含 `<system-reminder>` 的文本，会被误判成注入。

## 下一步可以做的

- 用 `agent/pre-step` 的 `modelSelection` 或别的字段找注入标记，替代内容前缀匹配（更稳，但目前没找到这样的字段）。
- 把 `INJECT_MARKS` 从硬编码改成配置项，让用户能自己补。
- 加一个 `tool_budget({ action: 'explain', ... })`：告诉模型「为什么这次没开 video 组」，省得它猜。
