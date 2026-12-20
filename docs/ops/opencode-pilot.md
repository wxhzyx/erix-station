# FDE Station OpenCode v2 试用（Work）

现有工作台、项目隔离、PostgreSQL 作业/事件/用量及公司交付审批保留。原有会话和常规的「新会话」仍用 erix-agent；只有显式新建的 OpenCode 会话使用 OpenCode。失败、未配置模型或停用试用时不会自动切到另一个引擎或外部模型。OpenCode 2.6.6 嵌入 Worker，不启动 Web 服务，不增加端口。Portal、agentd 及旧 Worker 保持 Node 22；仅 OpenCode Worker 使用镜像里的独立 Node 24，避免上游 SDK 的运行时兼容问题。

## 部署到隔离 dev

1. 使用包含本次提交的 **dev** 代码构建 Portal 和 Runner 镜像，按原流程先更新 dev Portal、执行编号 0034 和 0035 的迁移，再重建实际用于验收的 FDE 容器。只替换 Portal 或仅更新前端不够；旧 Runner 不领 OpenCode 工单。不要在正式实例开启。
2. 在 dev compose 环境将 `FDE_OPENCODE_PILOT_FDES` 设为试用 FDE 工位名（逗号分隔，默认空）。本次不自动部署或改公司平时的选择。
3. 保持原 FDE 的 LiteLLM 分配。推理强度默认「模型默认」，不靠名称猜支持。若已验证内网接口支持相应请求体，在 dev 配置 `FDE_OPENCODE_REASONING_PROFILES`，格式为 LiteLLM **实际精确模型别名** `=deepseek-v4` 或 `=qwen-template`，多个用逗号。例如，仅在本地后端确认支持时使用 `deepseek-flash=deepseek-v4`。DeepSeek 映射关、低、高、最高；Qwen 模板仅映射开/关。修改强度是在下一次建 run 时快照，不改变正在运行的作业。发到内网的网关必须在请求不支持时明确拒绝，而不是静默吞掉参数。
4. 进入 Work，选择一个可丢弃的测试项目，点「新建 OpenCode 会话」。从输入框试 `/help`、`/plan 检查项目结构`、`/build 把 test.txt 中的 A 改成 B`、`/compact`、`/new`、`/stop`。Plan 为只读，Build 提供受限项目文件工具。试用不供任意 Shell、网上搜索、第三方插件、MCP、子 Agent 或文件附件，也不会自动提交或部署。已有 erix 会话保留原行为。
5. 用两条测试消息检查流式输出、刷新后的记录、同会话上下文及用量，再停掉网关发送一条：必须失败，不能调用外部模型或改走旧引擎。使用现有容器出站限制，不给试用机开公网；不要给 Runner 注入任何供应商真密钥。
6. 关闭试用只需清空工位名单，重新加载 dev Portal；旧会话保留但不领取 OpenCode 工单，不迁移为 erix。若某次执行结果不明，先查实际项目文件，不会重发同一工单。

SDK 核心会话 SQLite 保存在该工位已持久化的会话卷；Portal 使用现有带租约的状态写入记录 ID / 执行标记，持久化最终正文和工具事件。不要删除这个卷来尝试恢复对话。HTTP 传输仅允许 Portal 下发的既有 LiteLLM `/v1/chat/completions`、固定已分配模型，并禁止重定向。模型预探测、外部 SDK 配置、远程插件、模型目录下载及外部目录不开放。与真实服务器的请求兼容性、出站策略及私有 Docker 镜像仍以现场验收为准。

参考：[OpenCode 内嵌 SDK](https://opencode.ai/docs/build/sdk/)、[OpenCode 权限](https://opencode.ai/docs/permissions/)、[DeepSeek 推理档位](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)、[Qwen 内网推理开关](https://qwenlm.github.io/Qwen-Agent/en/guide/get_started/configuration/)。

## 当前会话上下文

Work 输入框上方实时显示当前会话占用 / 可用窗口。OpenCode 按其当前有效上下文估算，步骤之间和压缩完成后重新采样，空闲与刷新显示这个会话的最后快照。旧 erix-agent 显示最近一次模型实际输入；压缩后、尚未拿到新测量时显示「待统计」。这不是累计消耗。只有 token 数、窗口及压缩次数进入可恢复事件；提示词和逐项内容不出 Runner。已有 dev 环境还应执行 0035（只增加快照查询索引）。
