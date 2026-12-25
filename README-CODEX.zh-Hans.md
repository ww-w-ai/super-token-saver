# 面向 Codex 的 super-token-saver

[English](./README-CODEX.md) · [한국어](./README-CODEX.ko.md) · [日本語](./README-CODEX.ja.md) · [简体中文](./README-CODEX.zh-Hans.md)

> 上一次会话在冲刺过程中耗尽了预算。它学到的一切都还留在磁盘上——存在一个没有任何工具会替你读取的文件里。

Codex 把每个会话写入 `~/.codex/sessions/`。Claude Code 把每个会话写入 `~/.claude/projects/`。两边互不读取对方的文件。找回上下文的常规办法——让模型总结刚才发生了什么——会在你敲下第一条指令之前就先耗掉一整个上下文窗口。

**这个插件直接读取转写记录(transcript)。** `/s-continue` 通过直接解析 JSONL 来恢复任意一方工具的历史会话:不调用总结、不消耗额外 token。每个恢复出来的对话轮次都带有 `L{n}` 标记,指向原始 rollout 中的确切行号,被截断的内容可以随时按行取出全文。

## 你能获得什么

| 技能 | 使用场景 |
|---|---|
| `s-continue` | 恢复此前的 Claude Code **或** Codex 会话——从列表中选择,或直接跳到最近一次。 |
| `s-compact` | 在清空上下文前写交接记录,保存转写记录留不住的内容:子代理的发现、工具输出中的数字、被放弃的方案。 |
| `usage-view` | 查看你的 Codex 用量都花在了哪里:基于 rollout 生成、带 AI 分析的交互式 HTML 仪表盘。 |
| `report-limit` | 分享你的 Codex 速率限制数据:把 Codex 报告的每个速率限制窗口,与你在其中花费的 token 配对,生成一份预填好的 GitHub Discussion。 |

交接文件按项目保存,而不是按工具保存。在 Codex 里结束一个冲刺,再到 Claude Code 里接着做,文件已经在那里等着。反过来回到 Codex 也一样。能同时恢复两个工具历史的插件只有这一个,所以一边的额度用完,就在另一边从同一行接着做。

## 为什么适合 Codex

- **理解 Codex 的压缩机制,而不是忽略它。** 触发了 auto-compact 的 rollout,会从压缩前的内容——也就是模型脑子里已经不再保留的那部分——恢复,而不是重新读一遍它本来就知道的东西。
- **过滤掉子代理的 rollout。** 在 Codex 中,派生出的子代理会直接继承父会话的 `session_id`,导致三个文件可能都声称拥有同一个 id。会话按 `payload.id` 识别,列表里只会出现你亲自输入过的那些。
- **目标控制提示不会冒充你的指令。** `<codex_internal_context source="goal">` 是机器注入的内容;它会保留在恢复出的上下文里,但绝不会被算作你写的一轮对话。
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

插件会在 Codex 压缩前不久,在后台写好一份摘要。压缩的时点取自该会话的配置、profile、项目和模型。压缩完成后,
模型拿到这份摘要,以及摘要之后的全部内容,一律原文,包括工具结果,然后接着工作。如果摘要之后你没有输入过
任何内容(例如自主运行时),最近五次问答会放在工作内容之前。如果摘要还没写完压缩就开始了,Codex 会等它写完。

Codex 自己写的摘要也会保留在旁边。你最近的消息由 Codex 自行保留,因此不会重复放入。会话的完整记录留在磁盘上,
模型会被告知到哪里查找。

`/s-continue` 一字不差地恢复你的消息和模型的回复,不含工具调用。一次恢复约可容纳 100K token:对话更长时,
较早的消息只保留开头,更早的则省略。每条消息的原文都可以通过 `L{n}` 找到。

如果 Codex 状态没有存放在 `~/.codex`,插件会读取 `CODEX_HOME`。

两个宿主上的技能名称完全一致,在一边学会的命令在另一边同样适用。

## 这个插件不做什么

`setup-statusline` 目前仍只支持 Claude Code:Codex 本身已有状态栏,通过 `config.toml` 中的 `status_line` 配置。

## 许可证

Apache-2.0。参见 [LICENSE](./LICENSE)。
