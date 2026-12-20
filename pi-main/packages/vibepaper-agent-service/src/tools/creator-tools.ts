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
- \`ports\`: \`{ inputs: PortDef[], outputs: PortDef[] }\`
  - 每个 \`PortDef\` 字段：\`{ id: string, type: "text" | "image" | "video" | "audio" | "compose", title?: string, required?: boolean, multiple?: boolean }\`
  - 注意：端口类型字段名是单个字符串 \`type\`，不要写成 \`accepts\` 数组！
- \`schema\`: TypeBox \`Type.Object({ ... })\`（支持 \`Type.String\`、\`Type.Number\`、\`Type.Integer\`、\`Type.Boolean\`、\`Type.Enum\`，宿主自动渲染右侧参数面板）
- \`execute({ inputs, params, projectDir, extensionId, canvas, assets, media, ui, signal })\`:
  - \`inputs[portId]\`：若端口为 \`text\`，含 \`{ nodeId, baseType, text, content, prompt }\`；若为 \`image/video/audio\`，含 \`{ nodeId, baseType, assetId, filePath, mimeType }\`（\`multiple: true\` 时为数组）
  - 返回值：
    - 文本节点：\`string\` 或 \`{ outputText: string, summary?: string }\`
    - 媒体节点（\`image/video/audio/compose\`）：\`{ outputFilePath: string, filename?: string, summary?: string }\`（宿主校验真实文件并导入项目素材）或 \`{ outputAssetId: string, summary?: string }\`

### 可运行示例（数字人播报节点 + Agent 工具 + 选区命令）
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
- \`ctx.media.submitHostGeneration(req)\` / \`ctx.media.getTask(taskId)\`
- \`ctx.ui.notify(msg)\` / \`ctx.ui.confirm(title, msg)\` / \`ctx.ui.select(title, options)\` / \`ctx.ui.input(title, placeholder)\` / \`ctx.ui.form(title, schema)\`
`;

export const CREATOR_EXTENSION_GUIDANCE = `简单模板、预设、静态提示词节点使用声明式市场包，遵循下方草稿流程。
数字人、脚本拆分等可编程节点、自定义 Agent 工具、钩子、本地 FFmpeg/ComfyUI 处理器、导出器、媒体提供方使用 Pi 代码扩展。
编写代码扩展前：先用 extension_list 查重，需要完整接口契约与示例时调用 creator_extension_sdk（不要用 marketplace_inspect 查代码扩展，marketplace_inspect 仅用于声明式市场包），修改已有扩展前先用 creator_extension_read 阅读源码。
关键注册契约（registerNodeType 必填结构）：
- id, title（注意不是 name）, description, category, baseType（"text"|"image"|"video"|"audio"|"compose"）
- ports: { inputs: [{ id, type: "text"|"image"|"video"|"audio"|"compose", title?, required?, multiple? }], outputs: [{ id, type, title? }] }（注意端口类型字段是 type，不是 accepts）
- schema: Type.Object({ ... })，execute: async ({ inputs, params, projectDir, canvas, assets, media, ui, signal }) => ({ outputText } | { outputFilePath, filename?, summary? } | { outputAssetId, summary? })
用 creator_extension_write 将完整源码写入 <id>.ts（或 <id>/index.ts）：写入后宿主会自动授信并立即热重载生效，无需用户手动去市场审阅信任！返回结果包含 loaded、contributions 与精确 diagnostics；若 loaded 为 false 或 diagnostics 非空，必须根据具体字段报错立即修正并重写直到加载成功。代码扩展不走声明式安装流程；若节点依赖外部本地引擎（如 MuseTalk/ComfyUI），须如实告知用户如何配置引擎地址。
以下流程仅适用于声明式市场包。`;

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
				"写入项目扩展的完整 .ts、.js 或包内 package.json、README.md、skills/<名称>/SKILL.md，最多 512 KiB。写入后自动授信并立即热重载生效，直接返回加载状态、已注册能力与精确诊断。",
				Type.Object(
					{ relativePath: extensionPath, content: Type.String({ maxLength: 512 * 1024 }) },
					{ additionalProperties: false },
				),
				"ext_write",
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
