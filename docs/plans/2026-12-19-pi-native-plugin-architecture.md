# Pi-Paper — Pi 原生高自由度插件架构与实施计划

> 状态：已批准实施（2026-12-19）  
> 顶层契约：[AGENTS.md](../../AGENTS.md) §3

## 1. 目标与核心原则

将桌面插件体系升级为 **Pi 原生高自由度扩展模型**（直接复用 `pi-main/packages/coding-agent` 的 `ExtensionAPI`、`ResourceLoader`、Pi Package 目录规范、`jiti` 免编译 `.ts` 加载与 `Project Trust` 模型），同时 100% 向下兼容既有声明式 `schemaVersion: 1` 市场包：

1. **渐进式包形态（L0 / L1 / L2）**
   - **L0 声明式包**：现有 JSON v1 包与独立 `SKILL.md`，零代码执行、免信任确认。
   - **L1 单文件 / 目录代码扩展**：全局 `<userData>/extensions/*.ts|*/index.ts` 与项目级 `<project>/.vibepaper/extensions/*.ts|*/index.ts`，`jiti` 免编译直跑，支持热重载。
   - **L2 完整 Pi Package**：含 `package.json`（`"pi"` / `"vibepaper"` 字段或约定目录 `extensions/`、`skills/`、`templates/`、`assets/`），支持本地目录导入与第三方 npm 依赖。
2. **独立 Extension Host 进程 + Pi Trust 门控**
   - 代码插件不运行在 Electron Main 或 Renderer 中，而是在独立 Node 子进程（`child_process.fork` + 清洗后的环境变量）中运行；异常或退出不拖垮主进程与画布。
   - 任何可执行代码（项目 `.vibepaper/extensions/` 或全局/外部代码包）在首次加载或文件内容哈希变化前均处于 `untrusted` / `changed` 状态，**绝不静默执行**，须经用户显式信任（持久化至 `<userData>/extension-trust.json`，带 `schemaVersion: 1` 与原子写入）。
3. **三条不可违背的宿主安全底线**
   - **凭据隔离**：Extension Host 与插件无法读取系统凭据库中已保存的宿主官方云端 API Key（环境变量与 IPC 均不暴露密钥）。
   - **付费生成门控**：插件调用宿主云端付费生成必须经 Main 的 `ApprovalService` 确认与 `TaskStore` 幂等账本。
   - **快照降级不坏档**：画布写入统一经宿主事务命令（乐观锁 CAS）；自定义节点实例在项目中持久化基础媒体类型（`baseType`）与 `fallbackSnapshot`，停用或卸载插件后旧画布和结果仍正常可读可播。

---

## 2. 统一扩展契约（`VibePaperExtensionAPI`）

类型定义位于 `pi-main/packages/vibepaper-agent-service/src/extensions/types.ts`，并在 `dist/extension-host-worker.cjs` 中通过 `jiti` `virtualModules` 暴露 `@vibepaper/extension-api`、`typebox`、`typebox/value` 等模块（保证无 `node_modules` 的独立安装包同样可用）：

```ts
export interface VibePaperExtensionAPI {
  // 1. Agent 工具与生命周期钩子（对齐 Pi ExtensionAPI）
  registerTool(tool: ExtensionToolDefinition): void;
  on(event: ExtensionLifecycleEvent, handler: ExtensionHookHandler): void;

  // 2. 画布可编程节点、命令与导出器
  registerNodeType(definition: ExtensionNodeTypeDefinition): void;
  registerCanvasCommand(command: ExtensionCanvasCommandDefinition): void;
  registerExporter(exporter: ExtensionExporterDefinition): void;

  // 3. 多模态模型提供方与本地媒体处理器
  registerMediaProvider(provider: ExtensionMediaProviderDefinition): void;
  registerMediaProcessor(processor: ExtensionMediaProcessorDefinition): void;

  // 4. 受控面板（可选）
  registerPanel(panel: ExtensionPanelDefinition): void;
}
```

### 可编程自定义节点契约（以「数字人节点」为例）

- `id`（稳定标识，如 `digital-human`）、`title`、`description`、`category`
- `baseType`: `'text' | 'image' | 'video' | 'audio' | 'compose'`（决定底层画布存储与连线基线及卸载降级类型）
- `ports`: `{ inputs: PortDef[], outputs: PortDef[] }`（声明具名语义槽位如 `avatar`、`audio`、`script`，过滤连线兼容性）
- `schema`: TypeBox `TObject` JSON Schema（宿主原生渲染右侧参数表单，支持 `string` / `number` / `integer` / `boolean` / `enum`）
- `execute(ctx)`: 异步执行函数，可接收上游已连接节点的文本/本地资产文件路径、当前参数值与受控 `ctx`（`ctx.canvas`、`ctx.assets`、`ctx.media`、`ctx.ui`、`ctx.projectDir`），返回文本或写入项目的本地媒体文件路径，由 Main 校验落盘并更新节点产物及 `fallbackSnapshot`。

### 节点实例持久化格式（`fallbackSnapshot`）

节点 `data.params.customNode` 结构：

```json
{
  "schemaVersion": 1,
  "extensionId": "project:digital-human",
  "nodeTypeId": "digital-human",
  "baseType": "video",
  "title": "数字人播报",
  "schema": { "type": "object", "properties": {} },
  "ports": { "inputs": [], "outputs": [] },
  "values": { "engine": "local-musetalk", "motionScale": 1.0 },
  "fallbackSnapshot": {
    "capturedAt": "2026-12-19T00:00:00.000Z",
    "summary": "数字人播报（local-musetalk）",
    "outputAssetId": "asset-xxx",
    "outputText": null
  }
}
```

---

## 3. 分阶段实施路线与审查门禁

每个阶段由 Codex（`gpt-6.3-astra` / `high`）实现，主 Agent 逐行代码审查并运行自动化测试与构建验证通过后提交并推送至 `origin/feat/desktop-local-migration`。

### Stage 1：Extension Host 运行时、`jiti` 加载器与 Pi Trust 门控
- **范围**：
  - `pi-main/packages/vibepaper-agent-service/src/extensions/types.ts`（统一扩展契约与贡献点快照类型）
  - `pi-paper-desktop/src/extension-discovery.cjs`（发现全局/项目/Pi Package 扩展，计算确定性内容 SHA-256，绝不提前执行代码）
  - `pi-paper-desktop/src/extension-trust.cjs`（持久化信任账本 `extension-trust.json`，原子写入，支持信任/撤销/变更失效）
  - `pi-paper-desktop/src/extension-host-worker.cjs`（独立子进程入口，`jiti` 加载 `.ts`/`.js`，注入 `virtualModules`，执行 `VibePaperExtensionAPI` 注册与句柄调用）
  - `pi-paper-desktop/src/extension-host-manager.cjs`（Main 侧监管器：进程生命周期、崩溃隔离、热重载 `reload()`、受控 RPC 桥接与凭据环境清洗）
  - 更新 `pi-paper-desktop/scripts/build-agent-worker.cjs` 与 `build-package.cjs` 打包 `dist/extension-host-worker.cjs`
- **验收测试**：`pi-paper-desktop/test/extension-host.test.cjs` 覆盖发现、未信任拦截、文件内容修改后自动失效、信任后 `jiti` 加载 `.ts`、热重载、子进程崩溃隔离、环境变量不含敏感密钥。

### Stage 2：Agent 动态工具/钩子接入与创造模式编写 `.ts` 代码插件
- **范围**：
  - `pi-main/packages/vibepaper-agent-service/src/tools/creator-tools.ts` 与提示词：在创造模式新增代码扩展工具（`creator_extension_list`、`creator_extension_read`、`creator_extension_write`、`creator_extension_reload`），仅限 `mode === 'creator'` 会话使用，严格限制写入当前项目 `.vibepaper/extensions/` 且拒绝路径穿越与符号链接。
  - `pi-paper-desktop/src/creator-extensions.cjs` + `main.cjs` 鉴权分发：写入/修改代码扩展后记录状态为 `pending_trust` 并返回内容摘要与变更信息，**绝不静默信任或自动执行**；用户确认信任后支持热重载。
  - `pi-paper-desktop/src/agent-worker.cjs`：将 Extension Host 中已信任扩展注册的 `tools` 动态合入当前回合 `runtimeTools`，并在回合前后 / 工具调用前后触发扩展 `on(...)` 生命周期钩子（隔离异常不影响主对话）。
- **验收测试**：`vibepaper-agent-service` Vitest 测试 + `pi-paper-desktop/test/creator-extensions.test.cjs` 覆盖创造模式写 `.ts` 扩展、普通模式拒绝写入、未信任不加载、信任后动态工具与钩子在 Agent 中生效。

### Stage 3：画布可编程节点、命令、媒体提供方与市场 UI 贯通
- **范围**：
  - `pi-paper-desktop/src/extension-ipc.cjs`、`main.cjs`、`preload.cjs`、`pi-paper-web/src/desktop/desktop-bridge.ts`：开放 `window.vibepaperDesktop.extensions` 受限 IPC（列表/状态/源码预览/信任/撤销/热重载/导入本地 `.ts` 或目录/执行自定义节点/执行画布命令/响应 `ctx.ui` 弹窗）。
  - 画布与节点编辑器（直接基于原 `pi-paper-web/src/features/canvas/`）：
    - 新建节点菜单合并已信任代码扩展的 `registerNodeType`，按 `baseType` 与端口兼容性过滤；
    - 节点编辑器根据 TypeBox JSON Schema 动态渲染自定义参数表单并支持触发「执行节点」；
    - 执行结果落盘项目资产并更新节点输出与 `fallbackSnapshot`，停用/卸载扩展后节点仍可读可播。
  - `CanvasPlugins.tsx` 与 `MarketplacePage.tsx`：
    - 展示已信任扩展注册的画布命令/导出器并支持 `ctx.ui` 原生交互弹窗；
    - 市场页新增「代码扩展」视图/管理区，展示全局与项目 `.vibepaper/extensions`、信任状态、源码预览、一键信任/撤销/热重载与本地 `.ts`/目录导入。
  - 媒体提供方桥接：将 `registerMediaProvider` 注册条目暴露到 `model-capability-discovery.cjs` / 生成调度，与官方凭据完全隔离。
- **验收测试**：`pi-paper-web` `tsc -b` + Vitest + `pi-paper-desktop/test/extension-canvas-node.test.cjs`（含卸载插件后 `fallbackSnapshot` 可读性验证）。

### Stage 4：标杆样板「数字人播报节点」与全链路回归验证
- **范围**：
  - `examples/extensions/digital-human/`（完整 Pi Package：`package.json`、`extensions/index.ts`、`skills/digital-human/SKILL.md`），注册 `digital-human` 可编程视频节点（输入 `avatar`、`audio`、`script`，支持自定义 HTTP 本地引擎如 MuseTalk/ComfyUI 与 TTS 回退）、Agent 工具与画布命令。
  - 端到端冒烟验证脚本 `pi-paper-desktop/scripts/smoke-pi-extensions.cjs`：覆盖发现 → 未信任拦截 → 创造模式写扩展 → 信任加载与热重载 → 画布创建并连线执行数字人节点 → 真实视频资产落盘 → 禁用扩展后项目重开验证 `fallbackSnapshot` 可读。
  - 全量构建与测试回归（`pi-paper-web`、`vibepaper-agent-service`、`pi-paper-desktop` `build:agent` + `smoke:agent` + 相关测试套件）。
