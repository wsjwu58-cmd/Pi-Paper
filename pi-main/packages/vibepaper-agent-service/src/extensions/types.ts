import type { TObject } from "typebox";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Params = Record<string, JsonValue>;
type Schema = TObject | Params;
// biome-ignore lint/suspicious/noConfusingVoidType: notification hooks may return void or Promise<void>.
type Result = JsonValue | void;
type MaybePromise<T> = T | Promise<T>;

export const lifecycleEvents = [
	"before_agent_start",
	"context",
	"tool_call",
	"tool_result",
	"canvas_saved",
	"node_executed",
] as const;
export type ExtensionLifecycleEvent = (typeof lifecycleEvents)[number];

// Worker-facing methods. Main independently checks each incoming request.
export const hostMethods = {
	canvas: ["getSnapshot", "getSelection", "executeCommand"],
	assets: ["list", "get", "importFile"],
	media: ["listModels", "submitHostGeneration", "getTask", "waitForTask"],
	ui: ["notify", "confirm", "select", "input", "form"],
} as const;
type HostService<K extends keyof typeof hostMethods> = {
	[M in (typeof hostMethods)[K][number]]: (...args: JsonValue[]) => Promise<JsonValue>;
};
type Modality = "text" | "image" | "video" | "audio";
export type HostModelBinding = {
	id: string;
	displayName: string;
	providerId: string;
	providerName: string;
	providerType: "cloud" | "local";
	modality: Modality;
	inputModes: Modality[];
	supportedResolutions: string[];
	ratios: string[];
	fields: string[];
	supportsGenerateAudio: boolean;
	supportsInlineAudio: boolean;
	comfyWorkflow?: {
		promptField: string;
		inputs: { id: string; kind: "image" | "audio" | "video"; index: number; label: string }[];
		fields: {
			id: string;
			label: string;
			kind: "integer" | "number" | "text" | "boolean" | "select";
			min?: number;
			max?: number;
			choices?: (string | number)[];
		}[];
	};
};
export type HostGenerationTask = {
	taskId: string;
	status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
	modality: Modality | "compose";
	outputFilePath?: string;
	mimeType?: string;
	outputText?: string;
	errorCode?: string;
	errorMessage?: string;
};
export interface ExtensionMediaService {
	listModels(modality?: Modality): Promise<{ bindings: HostModelBinding[] }>;
	submitHostGeneration(input: {
		nodeId?: string;
		modality: Modality;
		providerType: "cloud" | "local";
		providerId: string;
		modelId: string;
		prompt: string;
		parameters?: Params;
	}): Promise<HostGenerationTask>;
	getTask(task: string | { taskId: string }): Promise<HostGenerationTask>;
	waitForTask(
		task: string | { taskId: string },
		options?: { timeoutMs?: number; pollIntervalMs?: number },
	): Promise<HostGenerationTask>;
}
export interface ExtensionContext {
	readonly projectDir: string | null;
	readonly extensionId: string;
	readonly canvas: HostService<"canvas">;
	readonly assets: HostService<"assets">;
	readonly media: ExtensionMediaService;
	readonly ui: HostService<"ui">;
	readonly signal: AbortSignal;
}

export type ExtensionHookHandler = (event: Params, ctx: ExtensionContext) => MaybePromise<Result>;
export interface RegisteredExtensionHook {
	extensionId: string;
	event: ExtensionLifecycleEvent;
	id: string;
}

type Execute = (params: Params, ctx: ExtensionContext) => MaybePromise<Result>;
type Registered<T> = Omit<T, "execute"> & { extensionId: string };

export interface ExtensionToolDefinition {
	name: string;
	label?: string;
	description: string;
	parameters: Schema;
	execute: Execute;
}
export type RegisteredExtensionTool = Registered<ExtensionToolDefinition>;

export const baseTypes = ["text", "image", "video", "audio", "compose"] as const;
export type BaseType = (typeof baseTypes)[number];
export interface PortDef {
	id: string;
	title?: string;
	type: BaseType;
	required?: boolean;
	multiple?: boolean;
}

interface Contribution {
	id: string;
	title: string;
	description?: string;
}
export interface ExtensionNodeTypeDefinition extends Contribution {
	description: string;
	category: string;
	baseType: BaseType;
	ports: { inputs: PortDef[]; outputs: PortDef[] };
	schema: Schema;
	execute(ctx: ExtensionContext & { nodeId: string; inputs: Params; params: Params }): MaybePromise<Result>;
}
export type RegisteredExtensionNodeType = Registered<ExtensionNodeTypeDefinition>;

export interface ExtensionCanvasCommandDefinition extends Contribution {
	scope?: "canvas" | "selection";
	execute: Execute;
}
export type RegisteredExtensionCanvasCommand = Registered<ExtensionCanvasCommandDefinition>;

export interface ExtensionExporterDefinition extends Contribution {
	formats: string[];
	execute: Execute;
}
export type RegisteredExtensionExporter = Registered<ExtensionExporterDefinition>;

export interface ExtensionMediaProviderDefinition extends Contribution {
	kinds: ("image" | "video" | "audio")[];
	schema?: Schema;
	execute: Execute;
}
export type RegisteredExtensionMediaProvider = Registered<ExtensionMediaProviderDefinition>;

export interface ExtensionCloudProvider extends Contribution {
	origin: string;
	auth: "bearer" | "x-api-key" | "api-key";
	modality: "video" | "image" | "audio";
	model: string;
	path: string;
	body: Params;
	urlPath: string;
	poll?: {
		idPath: string;
		path: string;
		statusPath: string;
		success: string[];
		failure: string[];
	};
}

export interface ExtensionMediaProcessorDefinition extends Contribution {
	schema?: Schema;
	execute: Execute;
}
export type RegisteredExtensionMediaProcessor = Registered<ExtensionMediaProcessorDefinition>;

export interface ExtensionPanelDefinition extends Contribution {
	html: string;
}
export type RegisteredExtensionPanel = Registered<ExtensionPanelDefinition>;

export interface VibePaperExtensionAPI {
	registerTool(tool: ExtensionToolDefinition): void;
	on(event: ExtensionLifecycleEvent, handler: ExtensionHookHandler): void;
	registerNodeType(definition: ExtensionNodeTypeDefinition): void;
	registerCanvasCommand(command: ExtensionCanvasCommandDefinition): void;
	registerExporter(exporter: ExtensionExporterDefinition): void;
	registerMediaProvider(provider: ExtensionMediaProviderDefinition): void;
	registerCloudProvider(provider: ExtensionCloudProvider): void;
	registerMediaProcessor(processor: ExtensionMediaProcessorDefinition): void;
	registerPanel(panel: ExtensionPanelDefinition): void;
}

export type ExtensionFactory = (vp: VibePaperExtensionAPI) => MaybePromise<void>;
export function defineExtension(factory: ExtensionFactory): ExtensionFactory {
	return factory;
}

export interface DiscoveredExtension {
	extensionId: string;
	scope: "global" | "project" | "extra";
	canonicalPath: string;
	entries: string[];
	digest: string;
	sourcePreview: string;
}
export type ExtensionTrustStatus = "trusted" | "untrusted" | "changed" | "revoked";
export interface ExtensionDiagnostic {
	extensionId?: string;
	path: string;
	message: string;
}
export interface ExtensionContributionSnapshot {
	tools: RegisteredExtensionTool[];
	hooks: RegisteredExtensionHook[];
	nodeTypes: RegisteredExtensionNodeType[];
	canvasCommands: RegisteredExtensionCanvasCommand[];
	exporters: RegisteredExtensionExporter[];
	mediaProviders: RegisteredExtensionMediaProvider[];
	cloudProviders: Registered<ExtensionCloudProvider>[];
	mediaProcessors: RegisteredExtensionMediaProcessor[];
	panels: RegisteredExtensionPanel[];
	diagnostics: ExtensionDiagnostic[];
}
