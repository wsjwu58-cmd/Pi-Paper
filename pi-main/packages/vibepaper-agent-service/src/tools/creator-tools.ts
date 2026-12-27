import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

// Main applies the same 8 MiB limit to the complete package manifest.
const MAX_DRAFT_BYTES = 8 * 1024 * 1024;

export const EXTENSION_SDK_REFERENCE = `# VibePaper Pi 代码扩展 SDK 规范（可直接导入 @vibepaper/extension-api 与 typebox）

## 可用导入（零构建 jiti 加载，独立安装包同样内置）
- \`import { defineExtension } from "@vibepaper/extension-api"\`
- \`import { Type } from "typebox"\`、\`import { Value } from "typebox/value"\`
- Node.js 内置模块（\`node:fs/promises\`、\`node:path\`、\`node:os\`、\`node:crypto\`、\`node:child_process\` 等）与全局 \`fetch\`

## 1. 注册自定义可编程节点：vp.registerNodeType(definition)
必填字段与精确类型：
- \`id\`: string（唯一标识，如 \`"digital-human"\`）
- \`title\`: string（节点展示标题，注意字段名是 \`title\` 不是 \`name\`）
- \`description\`: string（节点说明）
- \`category\`: string（分类，如 \`"数字人"\`）
- \`baseType\`: \`"text" | "image" | "video" | "audio" | "compose"\`（决定画布底层媒体类型、连线基线及卸载降级快照）
- \`ports: { inputs: PortDef[], outputs: PortDef[] }\`
  - 每个 \`PortDef\` 字段：\`{ id: string, type: "text" | "image" | "video" | "audio" | "compose", title?: string, required?: boolean, multiple?: boolean }\`
  - 注意：端口类型字段名是单个字符串 \`type\`，不要写成 \`accepts\` 数组！
- \`schema\`: TypeBox \`Type.Object({ ... })\`（支持 \`Type.String\`、\`Type.Number\`、\`Type.Integer\`、\`Type.Boolean\`、\`Type.Enum\`，宿主自动渲染右侧参数面板）
- \`execute({ nodeId, inputs, params, projectDir, extensionId, canvas, assets, media, ui, signal })\`:
  - \`inputs[portId]\`：若端口为 \`text\`，含 \`{ nodeId, baseType, text, content, prompt }\`；若为 \`image/video/audio\`，含 \`{ nodeId, baseType, assetId, filePath, mimeType }\`（\`multiple: true\` 时为数组）
  - 返回值：
    - 文本节点：\`string\` 或 \`{ outputText: string, summary?: string }\`
    - 媒体节点（\`image/video/audio/compose\`）：\`{ outputFilePath: string, filename?: string, summary?: string }\`（宿主校验真实文件并导入项目素材）或 \`{ outputAssetId: string, summary?: string }\`

### 使用宿主生成服务
execute 的 ctx 含当前 nodeId、signal 和 media。await ctx.media.listModels("video") 返回 { bindings }，省略类型可查询全部可用宿主模型。按用户选择和 inputModes 筛选，不能猜模型或静默降级。媒体输入用宿主提供的 inputs.avatar.url，禁止传 filePath。
\`\`\`ts
const { bindings } = await ctx.media.listModels("video");
const model = bindings.find(m => m.id === ctx.params.modelId && m.inputModes.includes("image"));
if (!model) throw new Error("请在 API 配置中启用支持参考图的视频模型。");
const parameters = { firstFrameUrl: ctx.inputs.avatar.url, ratio: ctx.params.ratio };
// 普通参考图使用 referenceImages: [url] 替代 firstFrameUrl。仅在模型支持时传 referenceAudios: [url]、generate_audio: true。
const task = await ctx.media.submitHostGeneration({ providerType: model.providerType, providerId: model.providerId,
  modelId: model.id, modality: "video", prompt: ctx.params.script, parameters });
const done = await ctx.media.waitForTask(task.taskId, { timeoutMs: 900000, pollIntervalMs: 750 });
if (done.status !== "succeeded") throw new Error(done.errorMessage || done.errorCode || done.status);
return { outputFilePath: done.outputFilePath, summary: model.displayName };
\`\`\`
自动绑定执行节点，宿主确认后才提交。getTask(taskId) 单次读取同一结构，媒体含 mimeType，文本含 outputText；超时先查原任务，不能重复提交。

### 本机 ComfyUI 工作流
只调用用户在「API 配置 → ComfyUI → API 工作流」检查、信任并启用的本机绑定。ctx.media.listModels(modality) 中选择 providerType 为 local、providerId 为 comfyui 且带 comfyWorkflow 的条目。按 inputs 的 kind 和从零开始的 index 组合当前项目的素材 URL。promptField 为空时传空字符串。只在 workflowParameters 中传 fields 声明的参数 ID 和对应标量，未传的参数沿用导入值。不要直接访问服务、提交图、传路径或代替用户信任。
例如已选中需要一张图和一段音频的口型同步工作流时，在节点的 execute 内使用
\`\`\`ts
const { bindings } = await ctx.media.listModels("video");
const model = bindings.find(m => m.id === ctx.params.modelId && m.providerId === "comfyui" && m.comfyWorkflow);
if (!model) throw new Error("请先在 API 配置中启用对应的 ComfyUI 视频工作流。");
const task = await ctx.media.submitHostGeneration({ providerType: "local", providerId: "comfyui",
  modelId: model.id, modality: "video", prompt: model.comfyWorkflow.promptField ? ctx.params.script : "",
  parameters: { referenceImages: [ctx.inputs.avatar.url], referenceAudios: [ctx.inputs.audio.url], workflowParameters: {} } });
const done = await ctx.media.waitForTask(task.taskId);
if (done.status !== "succeeded" || !done.outputFilePath) throw new Error(done.errorMessage || done.status);
return { outputFilePath: done.outputFilePath, summary: model.displayName };
\`\`\`

### 依据已核实的厂商文档注册项目云服务
vp.registerCloudProvider({ id:"avatar", title:"厂商数字人", origin:"https://api.example.com", auth:"x-api-key", modality:"video", model:"avatar",
  path:"/v1/videos", body:{ text:"$prompt", avatar_id:"$field.avatarId", voice_id:"$field.voiceId" },
  poll:{idPath:"data.id", path:"/v1/videos/{id}", statusPath:"data.status", success:["completed"], failure:["failed","cancelled"]}, urlPath:"data.url" })
这只是协议示意。固定 HTTPS origin，auth 支持 bearer、x-api-key、api-key；仅支持 JSON POST，可选同域 GET 轮询，返回 HTTPS 媒体 URL。body 可嵌套，完整值占位符为 $prompt（必填）、$model、$image、$audio（各一份 HTTPS 或 data URL）、$field.字段名（读取 parameters.fields 中的标量）。不传 execute、请求头、密钥。使用宿主模型目录中实际返回的绑定提交。协议不匹配时说明缺口，不猜接口。

### 本地桥接示例（需要已运行的 /tts 和 /render 服务）
\`\`\`ts
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension } from "@vibepaper/extension-api";
import { Type } from "typebox";

const schema = Type.Object({
  engine: Type.Enum(["local-musetalk", "local-liveportrait", "local-comfyui"], {
    title: "本地引擎",
    default: "local-musetalk",
  }),
  endpointUrl: Type.String({ title: "本地引擎地址", default: "http://127.0.0.1:7860" }),
  voiceId: Type.String({ title: "自动配音音色", default: "zh-warm-female" }),
  motionScale: Type.Number({ title: "神态动作幅度", minimum: 0.5, maximum: 1.5, default: 1.0 }),
});

export default defineExtension((vp) => {
  vp.registerNodeType({
    id: "digital-human",
    title: "数字人播报",
    description: "结合人物形象图与驱动配音或口播台词生成数字人视频",
    category: "数字人",
    baseType: "video",
    ports: {
      inputs: [
        { id: "avatar", type: "image", title: "人物形象图", required: true },
        { id: "audio", type: "audio", title: "驱动配音", required: false },
        { id: "script", type: "text", title: "口播台词", required: false },
      ],
      outputs: [{ id: "video", type: "video", title: "数字人视频" }],
    },
    schema,
    async execute({ inputs, params, signal }) {
      const avatar = inputs.avatar as { filePath?: string; mimeType?: string } | undefined;
      const audio = inputs.audio as { filePath?: string; mimeType?: string } | undefined;
      const script = inputs.script as { text?: string } | undefined;
      if (!avatar?.filePath) throw new Error("请连接人物形象图。");
      if (!audio?.filePath && !script?.text?.trim()) throw new Error("请连接驱动配音或填写口播台词。");
      const baseUrl = String(params.endpointUrl).replace(/\\/+$/, "");
      const avatarBase64 = await readFile(avatar.filePath, { encoding: "base64", signal });
      const audioBase64 = audio?.filePath
        ? await readFile(audio.filePath, { encoding: "base64", signal })
        : (await (await fetch(baseUrl + "/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: script?.text, voiceId: params.voiceId }),
            signal,
          })).json()).audioBase64;
      const res = await fetch(baseUrl + "/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          engine: params.engine,
          motionScale: params.motionScale,
          avatarBase64,
          audioBase64,
          script: script?.text ?? "",
        }),
        signal,
      });
      if (!res.ok) throw new Error("本地引擎请求失败: HTTP " + res.status);
      const outputFilePath = join(tmpdir(), "digital-human-" + randomUUID() + ".mp4");
      await writeFile(outputFilePath, Buffer.from(await res.arrayBuffer()), { flag: "wx", mode: 0o600, signal });
      return { outputFilePath, filename: "digital-human.mp4", summary: "数字人播报（" + params.engine + "）" };
    },
  });
});
\`\`\`

## 2. 其他注册点
- \`vp.registerTool({ name, label?, description, parameters: Type.Object(...), execute: async (params, ctx) => result })\`
- \`vp.registerCanvasCommand({ id, title, description?, scope?: "canvas" | "selection", execute: async (params, ctx) => result })\`
- \`vp.registerExporter({ id, title, description?, formats: string[], execute: async (params, ctx) => result })\`
- \`vp.registerMediaProvider({ id, title, description?, kinds: ("image" | "video" | "audio")[], schema?, execute: async (params, ctx) => ({ outputFilePath }) })\`
- \`vp.registerMediaProcessor({ id, title, description?, schema?, execute: async (params, ctx) => result })\`
- \`vp.on("before_agent_start" | "context" | "tool_call" | "tool_result" | "canvas_saved" | "node_executed", async (event, ctx) => ...)\`

## 3. ctx 宿主能力（在 execute 中可用）
- \`ctx.canvas.getSnapshot()\` / \`ctx.canvas.getSelection()\` / \`ctx.canvas.executeCommand("createNode" | "updateNode" | "connectEdge", payload)\`（须传 \`expectedVersion\`）
- \`ctx.assets.list()\` / \`ctx.assets.get(assetId)\` / \`ctx.assets.importFile({ filePath, filename? })\`
- \`ctx.media.listModels(modality?)\` / \`ctx.media.submitHostGeneration(req)\` / \`ctx.media.getTask(taskId)\` / \`ctx.media.waitForTask(taskId, options?)\`
- \`ctx.ui.notify(msg)\` / \`ctx.ui.confirm(title, msg)\` / \`ctx.ui.select(title, options)\` / \`ctx.ui.input(title, placeholder)\` / \`ctx.ui.form(title, schema)\`
`;

export const CREATOR_STANDARD_GUIDANCE =
	"已启用的 ComfyUI 工作流可按模型目录的 constraints.comfyWorkflow 直接使用。按素材顺序传 referenceImages、referenceVideos、referenceAudios，以 workflowParameters 传开放参数。未启用时引导用户在 API 配置的 ComfyUI 下导入并信任 API 工作流。若用户要求编写或改造可执行节点、接通新生成服务，提示切到左下角「创造」模式，内置扩展 SDK 可直接编写并应用插件。不要索要插件开发文档或 API Key。";

export const CREATOR_EXTENSION_GUIDANCE = `简单模板、预设、静态提示词节点使用声明式市场包，遵循下方草稿流程。
使用已启用的本机 ComfyUI 工作流时直接按模型目录 constraints.comfyWorkflow 映射素材和 workflowParameters。需要编写代码节点时通过 ctx.media 调用宿主绑定。数字人示例的 engine="comfyui-workflow" 只选择已启用的本地视频工作流。不要把普通视频工作流当作口型同步模型，不要自动信任图或绕过宿主向队列提交请求。
用户需要执行或接通服务时必须用 creator_extension_write 和 registerNodeType，禁止用静态 node_definition、仅参数校验、占位提示词冒充实现。选中旧节点时读取详情，用 placeNode.sourceNodeId 新建可执行节点并迁移兼容输入和字段，保留原件。如果用户要求替换或迁移连线，用 placeNode.moveOutputs=true 将兼容下游连线改接新节点。数字人可直接使用 example="digital-human"、relativePath="digital-human-host.ts"、placeNode={nodeTypeId:"digital-human",values:{engine:"host-video"}}。不要代替用户确认肖像或声音授权。
先读 creator_extension_sdk。ctx.media.listModels("video") 查可用绑定，按能力传 firstFrameUrl 或 referenceImages，以及 referenceAudios、ratio、generate_audio。submitHostGeneration 审批后 waitForTask 取成片。普通视频不保证口型同步。缺少服务时按已核实的接口文档用 registerCloudProvider 注册，由用户在 API 配置页填写 Key，绝不在聊天或源码中索取或保存密钥。分别报告加载、放置、配置和实际生成结果。
数字人、脚本拆分等可编程节点、自定义 Agent 工具、钩子、本地 FFmpeg/ComfyUI 处理器、导出器、媒体提供方使用 Pi 代码扩展。
编写代码扩展前：先用 extension_list 查重，需要完整接口契约与示例时调用 creator_extension_sdk（不要用 marketplace_inspect 查代码扩展，marketplace_inspect 仅用于声明式市场包），修改已有扩展前先用 creator_extension_read 阅读源码。
关键注册契约（registerNodeType 必填结构）：
- id, title（注意不是 name）, description, category, baseType（"text"|"image"|"video"|"audio"|"compose"）
- ports: { inputs: [{ id, type: "text"|"image"|"video"|"audio"|"compose", title?, required?, multiple? }], outputs: [{ id, type, title? }] }（注意端口类型字段是 type，不是 accepts）
- schema: Type.Object({ ... })，execute: async ({ inputs, params, projectDir, canvas, assets, media, ui, signal }) => ({ outputText } | { outputFilePath, filename?, summary? } | { outputAssetId, summary? })
用 creator_extension_write 将完整源码写入 <id>.ts（或 <id>/index.ts）：写入后宿主会自动授信并立即热重载生效，无需用户手动去市场审阅信任！返回结果包含 loaded、contributions 与精确 diagnostics；入口写完后若加载失败，根据字段诊断修正。遇到 EXTENSION_REFRESH_FAILED 时用 creator_extension_reload 重试刷新，不重复写入。代码扩展不走声明式安装流程；若节点依赖外部本地引擎（如 MuseTalk/ComfyUI），须如实告知用户如何配置引擎地址。
包内可先写 .json 数据、.html 和 .css 面板资源、skills/<名称>/SKILL.md、package.json，最后写入口文件。入口未完成时 loaded=false 且无诊断可继续组装。仅使用内置 SDK、typebox、Node 内置模块、fetch 和宿主 RPC，不安装依赖。加载成功后，同轮下一步即可调用 vp.registerTool 注册的工具，或按最新索引用 load_skill 读取扩展 Skill。用户要求删除时用 creator_extension_delete 指定单个文件或整个包目录，删除会清除该包的信任并刷新可用能力。
写入或重载后，registerTool、registerNodeType、registerCanvasCommand 和 SKILL.md 在当前轮立即可用。用户要求创建并使用时，写入后核实 loaded=true 与 contributions，再用 extension_place_nodes 放置节点（已通过 placeNode 放置的直接复用）。inputs 按端口名分别绑定上游节点 ID，只有 multiple 端口可接多个来源。用 extension_run_node 运行并核对输出，用 extension_run_command 执行命令，注册工具直接调用。运行失败时根据 errorMessage 修改同一扩展，保持节点接口兼容，重新加载后用原节点重试，直到验证成功。缺少用户输入或本机引擎时先放置可用节点并说明缺少什么。用户拒绝、结果不明或可能重复付费时停止，不自动重试。
以下流程仅适用于声明式市场包。`;

const ExtensionId = Type.String({ minLength: 1, maxLength: 256 });
const Placement = Type.Object(
	{
		extensionId: Type.Optional(ExtensionId),
		nodeTypeId: ExtensionId,
		values: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
		inputs: Type.Optional(
			Type.Record(
				Type.String(),
				Type.Union([ExtensionId, Type.Array(ExtensionId, { minItems: 1, uniqueItems: true })]),
			),
		),
		sourceNodeId: Type.Optional(ExtensionId),
		moveOutputs: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export const extensionActions = {
	ext_place_nodes: Type.Object(
		{ nodes: Type.Array(Placement, { minItems: 1, maxItems: 20 }) },
		{ additionalProperties: false },
	),
	ext_run_node: Type.Object({ nodeId: ExtensionId }, { additionalProperties: false }),
	ext_run_command: Type.Object(
		{
			extensionId: Type.Optional(ExtensionId),
			commandId: ExtensionId,
			kind: Type.Optional(
				Type.Union([Type.Literal("command"), Type.Literal("exporter"), Type.Literal("processor")]),
			),
			selectedNodeIds: Type.Optional(Type.Array(ExtensionId, { uniqueItems: true })),
			params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		},
		{ additionalProperties: false },
	),
};

const extensionPath = Type.String({
	minLength: 1,
	maxLength: 256,
	description: "相对项目 .vibepaper/extensions/ 的路径，例如 my-tool.ts 或 my-tool/index.ts",
});
const Component = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 80 }),
		type: Type.Union([
			Type.Literal("template"),
			Type.Literal("preset"),
			Type.Literal("node_definition"),
			Type.Literal("agent_role"),
			Type.Literal("workflow_recipe"),
			Type.Literal("selection_command"),
			Type.Literal("storyboard"),
		]),
		name: Type.String({ minLength: 1, maxLength: 64 }),
		description: Type.String({ maxLength: 1024 }),
		data: Type.Unknown(),
	},
	{ additionalProperties: false },
);
const Draft = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 64 }),
		description: Type.String({ maxLength: 1024 }),
		components: Type.Array(Component, { minItems: 1, maxItems: 20 }),
	},
	{ additionalProperties: false },
);
const DraftInput = Type.Union([Draft, Type.String({ minLength: 2, maxLength: MAX_DRAFT_BYTES })]);
const Package = Type.Object(
	{
		packageId: Type.String({ minLength: 1, maxLength: 80 }),
		digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	},
	{ additionalProperties: false },
);
const CreatorValidate = Type.Object({ draft: DraftInput }, { additionalProperties: false });
const CreatorSave = Type.Object(
	{ draft: DraftInput, draftDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }), base: Type.Optional(Package) },
	{ additionalProperties: false },
);
const Selected = Type.Object(
	{
		packageId: Type.String({ minLength: 1, maxLength: 80 }),
		digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		componentId: Type.String({ minLength: 1, maxLength: 80 }),
	},
	{ additionalProperties: false },
);

export interface MarketplaceToolContext {
	mode: "standard" | "creator";
	canvasVersion: number;
	request(action: string, input: Record<string, unknown>, toolCallId: string): Promise<unknown>;
}

// Normalize before Pi's schema validation so rejected drafts are never included
// in its generic validation error, which otherwise echoes all received arguments.
function prepareCreatorArguments<T extends TSchema>(schema: T, args: unknown): Static<T> {
	const invalid = () => new Error("[INVALID_INPUT] 插件草稿或参数不符合契约，请检查结构和大小。");
	if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid();
	const input = args as Record<string, unknown>;
	let draft = input.draft;
	if (typeof draft === "string") {
		if (Buffer.byteLength(draft, "utf8") > MAX_DRAFT_BYTES) throw invalid();
		try {
			draft = JSON.parse(draft);
		} catch {
			throw invalid();
		}
	}
	if (!Value.Check(Draft, draft)) throw invalid();
	try {
		if (Buffer.byteLength(JSON.stringify(draft), "utf8") > MAX_DRAFT_BYTES) throw invalid();
	} catch {
		throw invalid();
	}
	const normalized = { ...input, draft };
	if (!Value.Check(schema, normalized)) throw invalid();
	return normalized as Static<T>;
}

function marketplaceTool<T extends TSchema>(
	context: MarketplaceToolContext,
	name: string,
	description: string,
	schema: T,
	action: string,
	prepareArguments?: (args: unknown) => Static<T>,
): AgentTool<T> {
	return {
		name,
		label: name,
		description,
		parameters: schema,
		executionMode: "sequential",
		...(prepareArguments ? { prepareArguments } : {}),
		execute: async (toolCallId, params, signal) => {
			if (signal?.aborted) throw new Error("RUN_ABORTED");
			const input = prepareArguments ? prepareArguments(params) : params;
			const output = await context.request(
				action,
				{
					...input,
					...([
						"apply",
						"preset_preview",
						"preset_undo",
						"command_preview",
						"command_apply",
						"command_undo",
						"ext_place_nodes",
						"ext_run_node",
						"ext_run_command",
					].includes(action)
						? { expectedVersion: context.canvasVersion }
						: {}),
				},
				toolCallId,
			);
			if (
				output &&
				typeof output === "object" &&
				"canvasVersion" in output &&
				Number.isSafeInteger(output.canvasVersion)
			)
				context.canvasVersion = output.canvasVersion as number;
			return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
		},
	};
}

/** Tool schemas stay in the original TypeScript Agent; Main remains the authority. */
export function createMarketplaceTools(context: MarketplaceToolContext): AgentTool[] {
	const tools: AgentTool[] = [
		marketplaceTool(
			context,
			"extension_list",
			"只读列出代码扩展、信任状态、已加载能力及诊断。",
			Type.Object({}, { additionalProperties: false }),
			"ext_list",
		),
		marketplaceTool(
			context,
			"extension_place_nodes",
			"一次放置 1–20 个已信任扩展的节点，不执行生成。inputs 逐端口指定上游节点，只有 multiple 端口允许多个来源。同名类型须指定 extensionId。",
			extensionActions.ext_place_nodes,
			"ext_place_nodes",
		),
		marketplaceTool(
			context,
			"extension_run_node",
			"运行已放置的扩展节点并核对输出。宿主生成须用户确认，失败时检查 errorMessage。",
			extensionActions.ext_run_node,
			"ext_run_node",
		),
		marketplaceTool(
			context,
			"extension_run_command",
			"执行已信任扩展的画布命令、导出器或媒体处理器，默认 command。选区命令须提供 selectedNodeIds。",
			extensionActions.ext_run_command,
			"ext_run_command",
		),
		marketplaceTool(
			context,
			"marketplace_inspect",
			"只读查询插件目录；按类型查看宿主 schema，指定包及组件后查看具体内容。",
			Type.Object(
				{
					componentType: Type.Optional(Type.String()),
					packageId: Type.Optional(Type.String()),
					componentId: Type.Optional(Type.String()),
				},
				{ additionalProperties: false },
			),
			"inspect",
		),
		marketplaceTool(
			context,
			"marketplace_result",
			"读取近期操作或指定操作的持久结果；未知结果不会被重新执行。",
			Type.Object(
				{ operationKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) },
				{ additionalProperties: false },
			),
			"result",
		),
		marketplaceTool(
			context,
			"marketplace_models",
			"按模态、参考输入、分辨率和画幅查找模型及不可用原因；不会自动选择模型。",
			Type.Object(
				{
					modality: Type.Union([
						Type.Literal("text"),
						Type.Literal("image"),
						Type.Literal("video"),
						Type.Literal("audio"),
					]),
					referenceInputs: Type.Optional(
						Type.Array(
							Type.Union([
								Type.Literal("text"),
								Type.Literal("image"),
								Type.Literal("video"),
								Type.Literal("audio"),
							]),
							{ maxItems: 4 },
						),
					),
					resolution: Type.Optional(Type.String({ maxLength: 80 })),
					aspect: Type.Optional(Type.String({ maxLength: 80 })),
				},
				{ additionalProperties: false },
			),
			"model_inspect",
		),
		marketplaceTool(
			context,
			"marketplace_commands",
			"查询选区可用的宿主命令及原因。",
			Type.Object(
				{ selectionIds: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 500 }) },
				{ additionalProperties: false },
			),
			"command_inspect",
		),
		marketplaceTool(
			context,
			"marketplace_preview",
			"按已启用组件预览分镜表或排列差异；不会修改画布。",
			Type.Object(
				{
					...Selected.properties,
					selectionIds: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 500 }),
				},
				{ additionalProperties: false },
			),
			"command_preview",
		),
		marketplaceTool(
			context,
			"marketplace_command_apply",
			"仅在用户要求应用时提交已预览的选区排列；预览摘要和画布版本必须仍匹配。",
			Type.Object(
				{
					...Selected.properties,
					selectionIds: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 2, maxItems: 500 }),
					previewDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
				},
				{ additionalProperties: false },
			),
			"command_apply",
		),
		marketplaceTool(
			context,
			"marketplace_command_undo",
			"使用先前排列结果的操作键撤销，节点被用户修改时会拒绝。",
			Type.Object(
				{ originalOperationKey: Type.String({ minLength: 1, maxLength: 128 }) },
				{ additionalProperties: false },
			),
			"command_undo",
		),
		marketplaceTool(
			context,
			"marketplace_preview_preset",
			"预览一个已启用预设对目标节点的字段差异；模型参数必须已选用兼容模型。",
			Type.Object(
				{ ...Selected.properties, targetNodeId: Type.String({ minLength: 1, maxLength: 256 }) },
				{ additionalProperties: false },
			),
			"preset_preview",
		),
		marketplaceTool(
			context,
			"marketplace_apply",
			"应用已启用的模板、单节点定义或已预览预设；使用已安装版本摘要，不提交生成任务。",
			Type.Object(
				{
					...Selected.properties,
					values: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number()]))),
					targetNodeId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
					previewDigest: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
				},
				{ additionalProperties: false },
			),
			"apply",
		),
		marketplaceTool(
			context,
			"marketplace_undo_preset",
			"撤销先前预设变更；字段被后续编辑时拒绝覆盖。",
			Type.Object(
				{
					originalOperationKey: Type.String({ minLength: 1, maxLength: 128 }),
					targetNodeId: Type.String({ minLength: 1, maxLength: 256 }),
				},
				{ additionalProperties: false },
			),
			"preset_undo",
		),
	];
	if (context.mode === "creator")
		tools.push(
			marketplaceTool(
				context,
				"creator_extension_sdk",
				"只读获取 Pi 代码扩展完整 SDK 接口规范、registerNodeType 必填字段说明及可运行示例。",
				Type.Object({}, { additionalProperties: false }),
				"ext_sdk",
			),
			marketplaceTool(
				context,
				"creator_extension_read",
				"读取当前项目代码扩展源码。",
				Type.Object({ relativePath: extensionPath }, { additionalProperties: false }),
				"ext_read",
			),
			marketplaceTool(
				context,
				"creator_extension_write",
				"content 填写完整 .ts、.js、.mjs、.cjs 或包内 .json、.html、.css、README.md、skills/<名称>/SKILL.md，最多 512 KiB。也可改用 example=digital-human 加载内置示例。自动授信并热重载，可用 placeNode 同时放置节点，sourceNodeId 指定待迁移的静态节点。分别检查 loaded、placed 和 diagnostics。",
				Type.Object(
					{
						relativePath: extensionPath,
						content: Type.Optional(Type.String({ maxLength: 512 * 1024 })),
						example: Type.Optional(Type.Literal("digital-human")),
						placeNode: Type.Optional(
							Type.Object(
								{
									nodeTypeId: Type.String({ minLength: 1, maxLength: 128 }),
									sourceNodeId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
									moveOutputs: Type.Optional(Type.Boolean()),
									values: Type.Optional(
										Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()])),
									),
								},
								{ additionalProperties: false },
							),
						),
					},
					{ additionalProperties: false },
				),
				"ext_write",
			),
			marketplaceTool(
				context,
				"creator_extension_delete",
				"删除当前项目扩展的单个文件或整个包目录，清除对应信任并热重载。仅在用户要求删除时使用。",
				Type.Object({ relativePath: extensionPath }, { additionalProperties: false }),
				"ext_delete",
			),
			marketplaceTool(
				context,
				"creator_extension_reload",
				"重载当前项目已信任的代码扩展并返回最新贡献与诊断。",
				Type.Object({}, { additionalProperties: false }),
				"ext_reload",
			),
			marketplaceTool(
				context,
				"creator_validate",
				"离线检查草稿；draft 包含 name、description 和 components，每个组件包含 id、type、name、description 和 data。优先传对象，也可传 JSON 对象字符串。保存须使用此草稿的摘要；模板每个组件最多 20 个节点。",
				CreatorValidate,
				"validate",
				(args) => prepareCreatorArguments(CreatorValidate, args),
			),
			marketplaceTool(
				context,
				"creator_save",
				"保存到本项目，draft 与试算时相同，可传对象或 JSON 对象字符串；draftDigest 是该次试算返回的摘要。建立新作品或根据本项目作品的精确摘要保存新版本。保存不会安装、启用或应用。",
				CreatorSave,
				"save",
				(args) => prepareCreatorArguments(CreatorSave, args),
			),
			marketplaceTool(
				context,
				"creator_install",
				"安装明确选择的本项目组件；新安装组件默认停用。",
				Type.Object(
					{
						...Package.properties,
						componentIds: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { minItems: 1, maxItems: 20 }),
					},
					{ additionalProperties: false },
				),
				"install",
			),
			marketplaceTool(
				context,
				"creator_enable",
				"启用或停用已安装的本项目组件，不应用组件。",
				Type.Object({ ...Selected.properties, enabled: Type.Boolean() }, { additionalProperties: false }),
				"enable",
			),
		);
	return tools;
}
