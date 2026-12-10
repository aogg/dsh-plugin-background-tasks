# Changelog

## 未发布 — 2026-12-10 兼容性增补

- **增加 DSH 0.2.2-rc.5 支持（保留旧版支持）**：新增 `engines.dsh: ">=0.1.6-alpha.0 <0.2.3-0"` 声明（旧版本支持全部保留，上界随下一版 DSH 实测后放宽）。0.1.7+ jobs 契约（会话 id 归属、`output` 拉源输出环、`toolCall` 溯源、工作目录服务）与 0.1.6-era 契约（`owner: Agent` + `readOutput` 钩子）按注册表形态运行时探测共存；执行缝按 `start`/`execute` 双形态探测并统一携带 `onExpiry: 'none'` + 调用方 signal（晋升任务不再受执行器默认 deadline 击杀）；沙箱拒绝词汇改为结算时冲刷进输出环，晋升消息反轮询指引不变。宿主行为差异：0.1.x+ 对「重复当前生效模式」的升级请求静默放行（不再拒绝），审批序列本身不变。README「DSH 版本兼容」一节同步补充。

## 0.0.2 — 运行中信息携带反轮询指引

模型侧观察：长命令晋升后，模型习惯立刻以 `job_output(wait: true)` 连续轮询，直到等待上限逐次到期返回。0.0.2 在插件自有的两个模型可见面注入明确指引（官方 `[status: ...]` 收尾行与 jobs 消费面零改动）：

- 晋升消息追加一行指引：不要轮询；继续独立工作或结束本轮，完成通知会自动唤醒。
- 晋升任务的每次未结束读取在正文末尾携带固定提示行（`renderProcessRead` 新增 `stillRunning` 参数）；同步完成路径与已结算读取保持无提示。
- 质量：纯适配层 30 用例 + 编排层集成 18 用例全绿。

---

## 0.0.1 — 首个公开打包版本

> 公开版本号自此起算。此前的内部迭代号（0.1.0 / 0.2.0）已随打包重置，历史见下方「内部迭代史」。

单工具后台命令执行插件：`run_command` 是 DeepSeek Harness shell / jobs / sandboxPolicy / approval 四个能力缝的模型面 Consumer——命令经 `ctx.shell` 执行器在会话沙箱策略与审批管线约束下运行；超过等待窗口（默认 10 秒）自动晋升进通用 `ctx.jobs` 运行时，由原生 `job_list` / `job_output` / `job_kill` 管控、完成通知由 jobs 消费面投递。

- 超时晋升：等待窗口为部署级配置（默认 10 秒，模型侧无时机参数——时机决策权属于操作者，杜绝长阻塞误用）；窗口内同步返回；超窗不杀不弃整体晋升（kind `command`，owner 会话隔离）；调用中止时立即就地晋升。
- 沙箱与升级：每调用解析会话策略下发 confining executor；越界写以 `[sandbox: file access denied under <mode> mode]` 呈现并附带同轮升级提示；`sandbox_permissions` + `justification` 走共享审批序列。
- 方言引导：工具描述内嵌 SSH 外层单引号规则与 Start-Sleep 反模式禁令；常驻提示段覆盖脚本片段语义、字节级文件对比姿势（Compare-Object 集合语义陷阱与 CRLF 盲区）。
- 随包预设「后台任务模式」：派生自标准模式，移除内置 pwsh/bash 解禁行，开箱即单入口。
- 质量：纯适配层 27 用例 + fake 组合集成 16 用例全绿；独立会话验收 8/8 PASS（见 `acceptance-2026-08-23.md`）。

---

## 内部迭代史（版本号重置前，仅供考古）

### 内部 0.2.0 — 2026-08-23

seam-aligned 重写（相对内部 0.1.0 为破坏性变更）：退役自管 TaskManager / 日志体系 / followup 唤醒器 / `manage_background_task` 工具，配置收敛为 `waitMsBeforeAsync` 单键；新增纯适配层与两套回归；P0 加固批次（abort 提前晋升、升级提示 marker、shellEnv 缺失告警、编排层集成回归）。完整记录：`sandbox-integration.md` §4–§6。

### 内部 0.1.0

自管进程池架构初版：raw spawn + 超时晋升 + `manage_background_task` + followup 唤醒。已知缺陷审查存档：`plan-review-v0.1.md`。
