# 面向 Codex 的 super-token-saver

[English](./README-CODEX.md) · [한국어](./README-CODEX.ko.md) · [日本語](./README-CODEX.ja.md) · [简体中文](./README-CODEX.zh-Hans.md)

> 上一次会话在冲刺过程中耗尽了预算。它学到的一切都还留在磁盘上——存在一个没有任何工具会替你读取的文件里。

先查当前账号，再查默认目录、附加目录以及新旧两种 vmux 账号目录中的同一项目。相同目录只读一次。 如果最新交接记录中有写入会话的 ID，即使该会话在后台运行，也会出现在列表中。

`CLAUDE_CONFIG_DIR` · `CODEX_HOME` · `SUPER_TOKEN_SAVER_CONFIG_DIRS`

`/s-continue` · 提取时无需调用模型做摘要。恢复的文字会占用上下文。 `L{n}`

## 你能获得什么

| 技能 | 使用场景 |
|---|---|
| `s-continue` | 恢复此前的 Claude Code **或** Codex 会话——从列表中选择,或直接跳到最近一次。 |
| `s-compact` | 在清空上下文前写交接记录,保存转写记录留不住的内容:子代理的发现、工具输出中的数字、被放弃的方案。 |
| `usage-view` | 查看你的 Codex 用量都花在了哪里:基于 rollout 生成、带 AI 分析的交互式 HTML 仪表盘。 |
| `report-limit` | 分享你的 Codex 速率限制数据:把 Codex 报告的每个速率限制窗口,与你在其中花费的 token 配对,生成一份预填好的 GitHub Discussion。 |

`/s-compact` → `/s-continue last`

合并上次交接记录、对话和重要工具结果。保存交接记录的步骤不列入待办事项。

## 为什么适合 Codex

- `/s-continue last`只恢复当前会话最近一次压缩的区间或过去会话的最后一段对话。可选区间或起始时间。用户发言不足五条时才从之前补足。只读取与所选区间和写入会话匹配的交接记录。
- 排除子代理记录，按 `payload.id` 区分会话。
- 恢复压缩结果和用户消息全文。每轮保留首尾回复，以及中间至少有三行非空文本的回复，均为全文。 · 补充内容开头 **200 / 100** · `L{n}`
- **一个解析器,服务两个工具。** Codex 的 rollout 会被改写成 Claude Code 所使用的格式,输入的每一行对应输出的一行,于是同一条代码路径可以同时服务两边,行号依旧精确指向你的原始文件。
- **按宿主隔离钩子。** Codex 只注入 Codex 专用的会话指导和压缩恢复，不再运行 Claude Code 的提示缓存、状态栏或 Git 上下文钩子。
- **没有安装步骤。** 只需要 Node——没有 npm 依赖,不用构建。

实测数据:一个 12MB、1,540 行的真实 Codex 会话,预处理耗时 0.13 秒。

## 安装

```
codex plugin marketplace add ww-w-ai/marketplace
codex plugin add super-token-saver@ww-w-ai
```

验证并升级:

```
codex plugin list
codex plugin marketplace upgrade ww-w-ai
```

## 使用

```
/s-continue           列出这个项目在两个工具中的会话,选择要恢复的那一个
/s-continue last      恢复最近一次会话
/s-continue codex     只列出 Codex 会话
/s-continue codex : rust migration      恢复匹配该主题的对话轮次,取全文
/s-compact            为下一个接手的人写交接记录
/usage-view           最近一个月的用量仪表盘
/usage-view last 7 days
/report-limit          报告最近 7 天的速率限制窗口
/report-limit blocked  只发送达到 100% 的窗口
```

## 用量仪表盘

`/usage-view` 用 Codex 自身的数据构建与 Claude Code 相同的仪表盘。Codex 订阅按购买的额度计费而非按 token 计费,因此它显示的是 token 及其额度换算值,而不是账单金额。日历遵循 Codex 报告的速率限制窗口,而不是假定为 5 小时。

- **每个登录账号一个标签页。** Codex CLI 0.157 及更高版本会在每个 rollout 中记录登录账号。记录中有两个或更多账号时,每个账号都有自己的标签页,并以其 token 总量标注。账号以短哈希单向存储,绝不存储 id 本身。
- **每次调用只计一次。** 分叉指向父会话的历史而不是复制它,父会话的累计值也不包含其子代理,因此不会重复计入。Codex 的 token 计数器重启后的调用同样会被计入。
- **不限大小的 rollout。** rollout 按行读取,因此几百兆的文件也不会拖慢仪表盘或 `/s-continue`。

## 压缩之后,不用开口就恢复

Claude Code 和 Codex 接近各自的压缩上限时，按同一规则准备摘要。保留上次压缩以来的对话。仅当用户消息不足五条时，才摘录更早的对话补足五条。摘要未覆盖的消息和工具结果会保留；准备好的摘要只使用一次。

**Codex 仍可能等待自身的压缩完成。** 插件不会等待后台摘要。如果摘要未能及时完成，恢复的对话和下一次摘要请求都会附上最近一份完整摘要和原文查找方法。

Codex 自己的摘要也会保留。没有准备好的摘要时，使用原生摘要、最近 5% 的原文和历史。完整会话记录留在磁盘上。

`/s-continue last` · `/s-continue codex` · `/s-continue 1 --span 2`

`/s-continue last --span 2,4` · `/s-continue last --since 09:30`

如果 Codex 状态没有存放在 `~/.codex`,插件会读取 `CODEX_HOME`。

两个宿主上的技能名称完全一致,在一边学会的命令在另一边同样适用。

## 这个插件不做什么

`setup-statusline` 目前仍只支持 Claude Code:Codex 本身已有状态栏,通过 `config.toml` 中的 `status_line` 配置。

## 许可证

Apache-2.0。参见 [LICENSE](./LICENSE)。
