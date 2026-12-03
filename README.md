<div align="center">
  <img src="assets/logo.svg" alt="AgentTower Logo" width="64" height="64" />
  <h1>AgentTower v0.3.10</h1>
  <p><strong>专为 Antigravity 打造的多 Agent 协同编程面板</strong><br/>让 Gemini 4 坐镇主对话统筹全局，自由混编 Claude Code、Codex、Kimi Code 等主流编程 Agent 并行实战</p>
  <p>
    <a href="#快速安装">快速安装</a> ·
    <a href="#会话级四档模式">四档模式</a> ·
    <a href="#支持的引擎与安全边界">支持引擎</a> ·
    <a href="#界面预览">界面预览</a> ·
    <a href="SECURITY.md">安全边界</a> ·
    <a href="LICENSE">Apache-2.0</a>
  </p>
</div>

![AgentTower 协作看板预览](.github/readme/01-board.png)

> **① 会话级四档模式**：同一项目下不同对话窗口可独立切换「原生透传 / 直出 / 简单 / 复杂」，互不串台。  
> **② 主帅分轨与多引擎回执**：Gemini 4 主帅按施工图分轨派单，Claude Code、Codex、Kimi Code 并发执行并在同一信息流实时回传结论。  
> **③ 实时状态与工区速览**：右侧栏集中展示当前阶段开关、活跃/排队成员、待处理审批与隔离 Worktree 分支进度。  
> **④ 运行中实时纠偏**：无需中止重跑，选中正在施工的成员即可通过 `⚡ Steer` 即时注入补充约束，或执行两段式优雅中断。

---

## 为什么选择 AgentTower？

- **主帅统筹 + 异构专兵热插拔**：由 **Gemini 4** 在主对话框负责理解意图、拆解任务并用**自然融合白话**汇报进展；同时在侧栏（或独立浏览器宽屏）按角色自由指派不同引擎与模型协同作战，改配置即刻生效，无需来回切终端贴上下文。
- **小事零打扰，大事真并发**：新项目默认零侵入；已启用项目内每个对话窗口都能独立选择「零注入透传 / 直出 / 简单 / 复杂」模式。单点小改动主会话直接快答快改，多模块改动自动拉起独立 Git Worktree 分支并行开发，互不污染工作区。
- **零云端依赖，记忆全留本地**：对话明细、多模型会审纪要（`councils/`）、定稿施工图（`plans/`）、路线图与可插拔项目规范（`spec/`）全部保存在当前仓库 `.agent-tower/` 下，内置零 Token 看门狗防死循环卡死与四重安全锁清缓存。

---

## 快速安装

| 环境要求 | 支持版本 |
| :--- | :--- |
| **操作系统** | Windows 10/11 · macOS 14+（自动识别 Homebrew / NVM / Volta / fnm）· Ubuntu 22.04+ |
| **运行基线** | **Node.js >= 24.0.0**（零第三方 npm 依赖） · **Git >= 2.31** · 支持插件侧栏的 **Antigravity** |

### 方式一：两句话让 AI 自动安装并配齐本机 Agent（推荐）

先后复制以下两段话发给 Antigravity 对话框即可自动完成挂载与配阵：

**1. 安装插件并预扫环境**
```text
请帮我安装并配置 AgentTower 插件：先检查本机 Node.js（需 >= 24.0.0）与 Git 环境，并扫描本机已安装的编程 Agent（如 claude、codex、kimi、opencode、dsh、zcode、gemini、qwen、cursor、aider、goose、kiro）；接着将 https://github.com/by-buzhou/agent-tower.git 克隆到用户目录下的 ~/.agent-tower/src（若已存在则拉取最新代码），进入该目录执行 npm run setup 和 npm run status:plugin。确认守护进程 live 为 true 后，列出本机已检测到的 Agent 清单，并提醒我重载一次 Antigravity 窗口以完成自动配阵。
```

**2. 重载窗口后自动探测并启用可用阵容**
```text
请调用 AgentTower 的 orchestrator_capabilities(refresh: true) 自动探测本机核心引擎并生成默认四组角色阵容；再调用 manage_providers(action: "list_templates") 检查本机已检测到可执行文件的扩展 Agent 平台，对已安装的扩展平台逐一执行 probe 握手验证并 save 启用，最后向我汇报已自动配好的引擎与角色成员列表。
```

### 方式二：命令行手动安装

```bash
git clone https://github.com/by-buzhou/agent-tower.git
cd agent-tower
npm run setup          # 安装并启动本机守护进程（日常可用 npm run status:plugin 查看运行状态）
```

> 支持直接下载 Release ZIP 解压安装（无需 `.git/` 目录）。安装后重载一次 Antigravity 窗口即可在右侧栏打开 **AgentTower**；后续可在「全局配置」内一键校验热更新或秒级回滚上一版本。

---

## 会话级四档模式

新项目默认处于未接管原生透传态（不注入提示词、不创建 `.agent-tower` 目录）。启用项目后，**同一项目下的不同对话窗口仍可各自独立切换四档模式，互不串台**：

| 模式 | 适用场景 | 行为与分工 |
| :--- | :--- | :--- |
| **🍃 原生透传 (`passthrough`)** | 随手闲聊、纯用宿主原生能力 | 当前对话 **`0` 动态提示词注入**，宿主原生工具与内置子 Agent 全部原样放行。 |
| **⚡ 直出模式 (`direct`)** | 日常问答、带规范改小需求 | 挂载项目规范与路线图索引，关闭编程派发，保留 `browser / research` 等宿主内置工具。 |
| **⚡ 简单模式 (`relay`)** | 明确功能开发、定向修 Bug | 解锁**执行官**：小改动主会话直改，跨模块改动自动开启独立 Git Worktree 并发施工。 |
| **🧠 复杂自定义 (`complex`)** | 架构选型、跨模块大型重构 | 按开关组合 **军师同题盲评 → 多路执行官并发编码 → 审改一体终审 → 规范维护官只读提案**。 |

---

## 支持的引擎与安全边界

| 引擎类型 | 已支持平台 | 调度特性 |
| :--- | :--- | :--- |
| **宿主原生** | **Antigravity**（Gemini 4 / Orchestrator） | 直调宿主原生 `swarm` 与 `invoke_subagent`，只读追踪转录进度，零外部进程套娃。 |
| **核心双向流** | **Claude Code** · **OpenAI Codex** | 支持运行中 `⚡ Steer` 实时注入纠偏、面板内工具权限审批与原生只读沙盒终审。 |
| **标准 ACP v1** | **Kimi Code** · **OpenCode** · **DeepSeek Harness (DSH)** · **Gemini CLI** · **Qwen Code** · **Cursor** · **Grok** · **Kiro** · **Goose** | 握手即动态拉取真实模型、窗口容量与每款模型独立的思考档位，内置 `codex / kimi` 温热备机加速冷启动。 |
| **专用 / 通用 CLI** | **ZCode**（智谱 Z.ai 桌面端·CLI） · **Aider** · **自定义 CLI** | 直连官方本地接口，硬拒索要凭据或浏览器的反向请求，支持参数占位符模板扩展。 |

- **零凭据扫描与环境隔离（`envPolicy`）**：仅探测 CLI 可执行文件，绝不扫描 `~/.xxx` 点目录或读取第三方密钥文件；所有扩展平台支持一键切换 `minimal`（极简隔离）与 `inherit`（继承系统）环境变量策略。
- **外部历史默认无痕**：子 Agent 在外部客户端列表中的可见性**默认关闭**（无痕运行或自动清理避免刷屏；标有「本地保留历史」的扩展按其客户端原生机制保留），需要进外部终端 `--resume` 联调时可按项目单独开启。
- **可插拔规范治理（Spec）**：项目规范支持随时一键启停或无损归档至 `spec-archive/`；日常防误改护栏禁止 AI 直接覆写规范目录，仅由维护官提交 Diff 提案并在面板点击确认后原子落盘。

---

## 界面预览

### 1. 成员总览与运行中干预

![成员卡片总览](.github/readme/02-members.png)

- **① 单卡实时进展与即时干预**：直观展示每位运行中成员当前正在执行的命令或工具步骤、累计耗时与本轮 Token，支持在卡片上直接发起 `⚡ Steer` 纠偏或两段式中断。
- **② 宿主原生与外部 CLI 同屏协同**：Antigravity 宿主原生会话（`🏠 宿主原生`）与 Claude Code、Codex、Kimi Code 等外部引擎统一编入同一花名册，无需跨窗口排查进度。
- **③ 按状态快速过滤**：一键切换「全部 / 工作中·待介入 / 已完结」，在多轮长对话中快速聚焦当前阻塞点。
- **④ 完结分身续聊与归档**：已完成任务的成员既可点击 `💬 续聊` 沿原上下文追问返工，也可一键归档清理闲置分身。

### 2. 隔离 Worktree 工区动态与履历

![Worktree 工区动态与履历](.github/readme/03-diff.png)

- **① 活跃隔离分支实时追踪**：「正在干 / 待收尾」分区实时呈现各并发 Worktree 分支的当前执行命令与增删行统计；若任务中途停笔残留未合入改动，支持二次确认后安全丢弃清理。
- **② 按需展开单文件 Diff**：默认仅拉取轻量文件清单保障秒开流畅，点击具体改动文件上的 `▸Diff` 才按需加载单文件统一补丁，告别大改动整页卡顿。
- **③ 合入清理后冻结留存履历**：主会话自动校验合入并回收临时工作树目录后，「本对话做过的活」仍完整保留分支结论摘要与改动文件清单，方便事后回溯复盘。

<details>
  <summary><strong>点击展开：项目配置（3 子页）与全局配置（2 子页）完整标注导览</strong></summary>
  <br/>
  <table>
    <tr>
      <td width="50%" valign="top">
        <strong>项目配置 · 成员与阵容</strong><br/>
        ① 四阶段流水线独立启停 · ② 逐角色定制引擎/模型/思考档位与 Worktree 隔离 · ③ <code>★</code> 主力标记与全局模板双向同步。<br/><br/>
        <img src=".github/readme/04-project-roles.png" alt="项目配置 - 成员与阵容" />
      </td>
      <td width="50%" valign="top">
        <strong>项目配置 · 项目规范（Spec）</strong><br/>
        ① 规范热插拔与无损归档 · ② 维护官只读生成变更提案，人工拍板后原子写入 · ③ 必读路径绑定与单篇/总量字节预算红线。<br/><br/>
        <img src=".github/readme/05-project-specs.png" alt="项目配置 - 项目规范" />
      </td>
    </tr>
    <tr>
      <td width="50%" valign="top">
        <strong>项目配置 · 会话与缓存</strong><br/>
        ① 项目级接管总开关与外部客户端无痕防刷屏策略 · ② 四重安全锁一键清缓存（自动保护运行中与含未合入改动的工区）。<br/><br/>
        <img src=".github/readme/06-project-cache.png" alt="项目配置 - 会话与缓存" />
      </td>
      <td width="50%" valign="top">
        <strong>全局配置 · 默认策略与在线热更新</strong><br/>
        ① 新对话四档默认模式（含零注入原生透传） · ② 跟随宿主/暗色/亮色三态主题 · ③ 在线校验热更新与一键秒级回滚。<br/><br/>
        <img src=".github/readme/07-global-general.png" alt="全局配置 - 默认与外观" />
      </td>
    </tr>
    <tr>
      <td colspan="2" valign="top">
        <strong>全局配置 · 开放平台扩展中心</strong><br/>
        ① 仅扫描系统 PATH 自动识别本机已装 CLI（零点目录触碰） · ② 逐平台独立切换 <code>minimal</code> 极简环境变量隔离与继承模式 · ③ 内置标准 ACP 模板库并支持自定义 CLI 向导接入。<br/><br/>
        <img src=".github/readme/08-global-extensions.png" alt="全局配置 - 扩展平台" />
      </td>
    </tr>
  </table>
</details>

---

## 🌐 社区与致谢

### 📮 交流与反馈

AgentTower 以**完全开源**的方式持续迭代，所有编排状态与项目记忆均运行保存在本地（零云端遥测，也没有任何形式的付费在线产品），与开发者社区共同演进。欢迎通过 [GitHub Issues](https://github.com/by-buzhou/agent-tower/issues) 反馈 Bug 与功能建议，或在 [GitHub Discussions](https://github.com/by-buzhou/agent-tower/discussions) 交流多模型混编心得与协作点子；本地安全边界与私密漏洞报告方式请参阅 [SECURITY.md](SECURITY.md)。

### 🙏 致谢与灵感来源

衷心感谢开源社区每一位朋友的支持——你们的每一个 Star、Issue、Pull Request 与真实场景讨论，都在推动 AgentTower 不断打磨进化。

AgentTower（源码独立设计与实现）同样站在众多优秀开源项目与工具生态的肩膀之上，在此向带给我们工具支撑与设计灵感的项目致敬：

| 项目 / 生态 | 角色定位与灵感启发 |
| :--- | :--- |
| [Antigravity](https://idx.google.com/) | 插件宿主运行底座，以及原生 `swarm` 多成员协作面板的极简交互参考 |
| [Kimi Code](https://github.com/MoonshotAI/kimi-cli) | 项目命名与主帅统筹想法最初受 Kimi Code Tower 协作模式启发 |
| [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) | 跨厂商编程 Agent 统一流式会话、模型探测与权限握手的开放协议基石 |
| [T3Code](https://github.com/pingdotgg/t3code) | 多线程并发派单、运行态事件流与 Git Worktree 隔离调度的工程参考 |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code) & [Codex](https://github.com/openai/codex) | 塑造了运行中 `Steer` 实时纠偏与沙盒审改闭环的 Agent 原生 CLI 标杆 |
| [Trellis](https://github.com/Mindfold-ai/Trellis) & [OpenSpec](https://github.com/Fission-AI/OpenSpec) | 按目录范围按需挂载的可插拔项目规范（Spec）与提案式上下文治理启发 |

Copyright (C) 2026 AgentTower Contributors，基于 [Apache-2.0](LICENSE) 许可开源；文中提及的第三方产品名称与商标归各自权利人所有，本项目仅通过公开本地接口调用，无背书或隶属关系。

<p>
  <a href="https://linux.do?ref=seal-click" target="_blank" rel="noopener noreferrer" title="Powered by LINUX DO">
    <img src="https://linuxdo-seal.cuishushu.com/seals/seal-powered-by.svg" alt="Powered by LINUX DO" width="180" height="55" />
  </a>
</p>
