# VibePaper — 桌面版开发规范

> 本文件是桌面版唯一顶层工程契约。旧 Web 多用户版文档仅作原版 UI 与领域行为的 1:1 迁移对照；目标方案变更时先更新本文件再改代码。

## 1. 产品定位与 1:1 迁移基线

- **单用户本地优先**：覆盖 Windows、macOS、Linux。画布、节点、连线、素材、生成结果、任务、Agent 会话、Skill、记忆、插件与设置均保存在本机；移除注册登录、企业身份、平台点数/冻结/充值/签到与创意广场。不导入旧 Web 数据库，桌面数据本身须带 `schemaVersion`、原子写入、可重复升级迁移与备份恢复。
- **直接基于原源码改造**：前端直接在 `pi-paper-web/src` 原页面与组件（`WorkspacePage`、`HistoryPage`、`CanvasPage`、节点编辑器、`AgentPanel`）上接入本地适配，不另建平行 `Desktop*` UI。Agent 直接在 `pi-main/packages/vibepaper-agent-service` 原 TypeScript 代码（提示词、工具 schema、命令服务、Skill、上下文处理）基础上本地化，不在桌面 CJS 中另写业务规则。
- **领域与交互保真**：本地核心须等价实现原画布、素材、生成与 Agent 服务的领域校验、节点/连线约束、分组堆叠、参数与状态机；未迁移能力必须标明缺口，不得用禁用入口或 mock 充数。启动先进入原画布展示与历史记录（无点数列，明确单项目单画布限制），任务状态与失败原因在原节点展示，不新增独立任务抽屉。

- **Agent 输入框**：单行工具栏通过弹层选择「普通」或「创造」、会话角色和模型。模型列表使用本地品牌标志和真实能力数据，思考强度只提供当前模型可用的档位，并随本次对话请求生效。拖动时渐变轨道跟随指针，释放后吸附至有效档位，并兼容键盘和减少动态效果设置。
  - 新发消息轻柔入场，等待及回复期间显示与空会话同款的猫咪状态图标，支持减少动态效果。历史消息不重播入场动画。Skills 页的关闭按钮返回对话，保留草稿与引用。
  - 语音输入由用户主动开启，麦克风只采集音频，识别在本机独立 Worker 中完成。录音不上传、不落盘，转写结果只写入当前草稿，由用户编辑和发送。取消、离开对话或切换会话时释放麦克风并丢弃未完成的转写。

## 2. 数据边界与运行架构

- **权威存储**：统一使用「画布 Canvas」「节点 Node」「连线 Edge」「任务 Task」「素材 Asset」「会话 Session」「Skill」术语；Token 专指模型用量。项目目录是画布、素材与输出文件的权威来源，目录移动不改变稳定 ID；应用配置存系统用户数据目录，云端 API Key 仅存系统凭据库。
- **进程职责**：Electron Renderer 负责 UI 与状态，不持有任意磁盘权限或 API Key；Electron Main 管生命周期、项目选择、受限 IPC、系统凭据、备份与子进程；Agent、插件 Extension Host 与本地生成适配在独立受控子进程/Worker 运行。正常本机运行不依赖 Java、PostgreSQL、Redis、Nacos 或 Docker（可选 Docker 部署仅通过 noVNC 运行同一单用户 Linux Electron 桌面）。
- **状态、记忆与恢复**：Pi 会话转录存本地 JSONL；Run、确认、幂等与任务关联存本地 SQLite；记忆（会话/画布/项目/全局/当日，自动候选需审核，自动写入失败不中断对话）与 Skill 存可编辑 Markdown。上下文压缩保留完整转录、参考节点关联、工具配对与真实 Token 统计。单项目单写者，画布写入走乐观锁 CAS；Agent 仅经 Tool Gateway 产生业务副作用。重启与超时恢复必须先查权威状态和幂等账本，绝不盲重放。
- **性能基线**：保留 `/api/v1` DTO 与 SSE 语义（经受限 IPC 或带令牌的 loopback 通信，不信任 Renderer 自报身份头）；画布维持 300–500ms 增量防抖与最终操作立即落盘，重型媒体按视口虚拟化，路径处理跨平台。

## 3. Pi 原生风格插件系统与创造模式

桌面插件全面采用 **Pi 原生高自由度扩展模型**（直接复用 `pi-main/packages/coding-agent` 的 `ExtensionAPI`、`ResourceLoader`、包管理规范与 `jiti` 免编译 TS 加载能力），同时向下兼容声明式资产包：

- **包形态与来源**：统一对齐 Pi Package 目录与 `package.json` 规范，支持全局（用户目录）、项目级（`.vibepaper/extensions` 及项目包）、本地目录/单文件 `.ts`、Git 固定提交/Tag 与 npm 来源，支持 `/reload` 热重载。
  - **声明式资源（免信任确认）**：画布模板、预设、素材文件、`SKILL.md` 等纯数据资源即装即用，不执行代码。
  - **代码插件（Pi Trust 授权）**：支持直接编写 `.ts` / `.js` 扩展模块。含可执行代码的插件或项目目录首次加载须经用户显式信任（Project / Package Trust）；确认信任后在独立 **Extension Host** 进程中以用户本地 Node.js 权限运行，可直接调用 npm 依赖、文件系统、网络及本机工具链（如 FFmpeg、Python、ComfyUI）。
- **统一扩展能力（`VibePaperAPI`）**：插件无需修改宿主源码即可动态注册：
  - **统一入口**：代码扩展与声明式包共用插件市场的列表、搜索和分类。信任、源码与加载诊断在对应插件详情中管理。已启用的节点与基础节点共用画布新建入口，其他能力接入原有功能，不按实现方式另设专区。
  1. **Agent 能力**：自定义 LLM 工具（`registerTool`）、生命周期拦截（`on`）、Skill 与会话角色；
  2. **画布与自定义节点**：可编程节点类型（`registerNodeType`，支持自定义端口、TypeBox 参数面板与异步 `compute/execute` 代码逻辑）、画布/选区命令（`registerCanvasCommand`）及自定义导入导出器；
  3. **多模态模型与处理器**：打通 `pi-main/packages/ai/src/media` 注册自定义图/视/音生成 Provider（`registerMediaProvider`）与本地媒体处理器（`registerMediaProcessor`）；
     - 创造模式可按厂商文档通过 `registerCloudProvider` 声明项目云服务的 HTTPS 地址、鉴权方式、请求字段与结果查询协议。用户在原 API 配置页核对目标并填写 Key，凭据绑定项目、扩展与服务声明，仅由宿主生成 Worker 注入。插件和 Agent 不接收密钥。云端任务复用现有确认、幂等与恢复机制，服务注册、凭据配置和实际生成须分别报告。
  4. **界面交互**：默认通过 `ctx.ui` + TypeBox Schema 由宿主原生渲染以保持视觉一致；复杂交互通过受控沙箱面板（`registerPanel`）通信。
- **创造模式（Agent 自举编写代码插件）**：用户在 `AgentPanel` 显式切换到「创造模式」后，内置 Agent 不仅可生成声明式包，还可直接编写或修订项目级 `.vibepaper/extensions/*.ts` 代码插件（如自定义功能节点、批处理脚本、新导出器）。创造模式写入项目级代码插件后自动授信并立即热重载生效（同步返回精确加载诊断供 Agent 即时自修，画布立即可用），无需用户每次手动前往插件市场审阅信任；用户仍可随时在插件市场查看源码、撤销信任或移除。外部导入或未授信项目扩展仍须显式信任；普通会话、会话导入与后台续接不自动继承创造写权限。
- **高自由度下的三条宿主底线**：
  1. **凭据隔离**：插件不可读取或回显系统凭据库中已保存的宿主官方云端 API Key；
  2. **付费生成门控**：插件若调用宿主已配置的云端付费生成能力，仍须经宿主 `ApprovalService` 生成确认与 `TaskStore` 幂等账本；
  3. **快照降级不坏档**：画布写入统一经宿主事务命令（乐观锁 + 可撤销）；自定义节点实例落盘须保留基础媒体类型与最近一次参数/结果快照（`fallbackSnapshot`），停用或卸载代码插件后既有画布和创作结果仍可正常打开。

## 4. 模型、任务与安全控制

- **本地视频合成**：Windows、macOS、Linux 桌面安装包须离线可用，无需用户安装编解码工具。生成 Worker 对兼容的 H.264 片段优先通过 Mediabunny 直接拼接，其他情况使用随包提供的 FFmpeg 统一转码。保留片段顺序和完整画面，混合有声与无声片段时补齐静音。沿用合成任务的输入快照、文件校验和本地输出边界。安装包须在无系统工具的条件下验证两种路径。

- **本地 ComfyUI**：在原 API 配置页检测回环地址，保留 SD 1.5 / SDXL 内置文生图，支持导入 ComfyUI 导出的 API 格式工作流。用户审核节点、参数和素材映射，选择一个图片、视频或音频输出并启用。宿主按本机节点定义校验，仅运行该输出的上游子图，拒绝外部地址、重定向、密钥和云 API 节点。自定义节点由本机 ComfyUI 安装和执行，只导入可信来源。画布、Agent 与创造模式统一使用已启用的稳定模型绑定，只传映射参数与当前项目素材引用，禁止直接提交任意图或路径。任务记录参数和配置版本，按 ComfyUI 返回的 prompt_id 恢复查询，提交结果不明时禁止自动重投。

- **多模态模型与能力目录**：基于 `pi-main/packages/ai` 官方文本、图像、视频、音频适配，按厂商配置真实鉴权字段与默认参数；编辑器选项与默认值严格取自已实现能力目录，创建任务时持久化参数快照。密钥黑点隐藏、支持本次输入明文切换、绝不回读；连接检测须调用真实鉴权接口（无安全探测接口则明确提示不支持）。云端提供方配置页清楚披露发送范围与潜在费用；本地模式禁止产生外部请求。会话持久化稳定模型绑定 ID（旧会话无字段时默认原 Agnes 绑定），绑定缺失时明确报错。
- **任务与 Agent 确认**：`TaskStore` 管理 `queued → running → succeeded | failed | cancelled` 状态机与 `Idempotency-Key`，结果文件落盘可读才算成功。写画布前校验节点能力、连线顺序与版本（多参考对多目标严禁误连成笛卡尔积）；自然语言回复不暴露内部工具名、节点/任务 ID。删除/覆盖不可撤销内容或单次批量创建超 20 节点须可撤销或经绑定版本的预览确认；内置 Agent 发起生成任务严格执行“先桌面确认、后提交”。
- **本地 MCP Server**：在插件市场通过客户端连接器「开启」按钮为当前打开画布启用本机 MCP（stdio 桥接至 Main，校验受限本地凭证与当前项目/画布）。开启后连接、凭据只写配置、安全检测与普通画布操作不再弹待批准卡；外部 Agent 发起生成仅在客户端通过 MCP form elicitation 确认一次（不支持则报错拒交），Main 校验单次挑战后复用 `ApprovalService` 与 `TaskStore` 提交。秘密不进配置片段、参数、JSONL 或日志。

## 5. 验收门槛与核心参考

- **交付验收**：三平台安装包在无外部服务/无账号下冷启动创作、重启恢复与项目移动可用；本地模型与云端 API、中断幂等恢复、1:1 原版 UI 对照与后端领域规则用例分别验收；代码插件验证信任拦截、热重载、异常隔离及卸载后的节点快照可读性。
- **参考文档**：
  - 全服务与 Agent 迁移：`docs/plans/2026-09-23-desktop-full-service-local-migration-plan.md`、`docs/plans/2026-09-23-local-agent-migration-design.md`、`docs/specs/desktop-agent-functional-spec.md`
  - 原版 UI 与后端对照：`docs/specs/desktop-ui-parity.md`、`docs/specs/desktop-backend-parity.md`
  - 模型与 MCP 契约：`docs/specs/desktop-provider-registry.md`、`docs/specs/desktop-provider-data-contract.md`、`docs/specs/desktop-mcp-functional-spec.md`
  - Pi 扩展与包原生机制：`pi-main/packages/coding-agent/docs/extensions.md`、`pi-main/packages/coding-agent/docs/packages.md`、`pi-main/packages/coding-agent/docs/security.md`
