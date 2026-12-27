import type { Agent, AgentEvent, AgentMessage, AgentOptions, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";

import type { ServiceConfig } from "../config.ts";
import type { DramaStateStore } from "../domain/drama-state.ts";
import { extractProtectedFacts } from "../domain/protected-facts.ts";
import { formatSessionContext, type SessionContext } from "../domain/session-context.ts";
import type { AgentProfile } from "../domain/tool-manifest.ts";
import { getToolsForProfile } from "../domain/tool-manifest.ts";
import { isDesktopExtensionTool } from "../extensions/agent-bridge.ts";
import { createDramaAgent } from "../pi/drama-agent.ts";
import { profileSystemPrompt } from "../pi/profile-agents.ts";
import { VERTICAL_SHORT_DRAMA_SYSTEM_PROMPT } from "../pi/system-prompt.ts";
import { createLoadSkillTool, type LoadedSkillResource } from "../tools/skill-tools.ts";
import { dedupeRepeatedSegments, removeRepeatedOpening } from "./assistant-text.ts";
import { compactContext } from "./context-compaction-service.ts";
import { resolveInstructionPrecedence } from "./instruction-precedence.ts";
import { withModelStreamRetry } from "./model-stream-retry.ts";
import { composeUserContent, type NodeReferenceSnapshot, nodeReferencesFromMeta } from "./node-reference-context.ts";
import { referenceMappingClarification } from "./reference-mapping-clarification.ts";

// A drama-planning turn can legitimately make several read/write tool calls
// before the model returns its final acknowledgement.  90 seconds truncated
// real short-drama plans mid-workflow; retain a bounded timeout while allowing
// the complete planning phase to finish.
const MODEL_TURN_TIMEOUT_MS = 240_000;
const DESKTOP_OUTPUT_CONTINUATION_LIMIT = 2;
const DESKTOP_OUTPUT_CONTINUATION_PROMPT =
	"请从上一条尚未完成的回复继续，避免重复已经写出的内容；如果需要调用工具，请根据当前对话状态继续，不要重复已完成的操作。";

export interface StoredAgentMessage {
	role: "user" | "assistant" | "system" | "toolResult";
	content: string;
	meta: Record<string, unknown>;
	createdAt: Date;
	/** Complete Pi message from the local JSONL session, including tool calls/results. */
	piMessage?: AgentMessage;
	toolCallIds?: readonly string[];
	toolResultCallId?: string;
}

export interface AgentTurnEvent {
	type: "thinking" | "assistant_message" | "tool_started" | "tool" | "tool_retry" | "usage" | "error";
	content?: string;
	toolName?: string;
	details?: unknown;
	totalTokens?: number;
	errorCode?: string;
	ok?: boolean;
}

export interface AgentRuntimeHooks {
	onAgent?: (agent: Agent) => void;
	onEvent?: (event: AgentTurnEvent) => void | Promise<void>;
	runtimeTools?: AgentTool[];
	desktopMemoryTools?: AgentTool[];
	desktopCompactionSummary?: string;
	profile?: AgentProfile;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	shouldStopAfterTurn?: NonNullable<AgentOptions["shouldStopAfterTurn"]>;
	modelId?: string;
	/** Desktop host resolves this from its configured official provider registry. Contains no secret. */
	modelDefinition?: Model<Api>;
	desktopMode?: boolean;
	/** Session roles can only narrow the host profile and recheck at invocation. */
	allowedToolNames?: readonly string[];
	authorizeToolCall?(toolName: string): Promise<void>;
	memoryContext?: string;
	sessionContext?: SessionContext;
	intentContext?: string;
	desktopTurnContext?: DesktopAgentTurnContext;
	/** Force the first model request to make one verified low-risk tool call. */
	requiredToolName?: string;
	/** Injectable stream for deterministic runtime tests and controlled adapters. */
	streamFn?: AgentOptions["streamFn"];
}

export interface AgentSkillContext {
	indexLines: readonly string[];
	skills: readonly LoadedSkillResource[];
	loadedSkillIds: readonly string[];
	loadedSkills: readonly LoadedSkillResource[];
	unavailableSkillIds?: readonly string[];
	validateSkill?(skill: LoadedSkillResource): Promise<void>;
	onLoad(skill: LoadedSkillResource): Promise<void>;
}

export type DesktopAgentTurnContext = {
	initialMessages: AgentMessage[];
	currentUserInput: string;
	systemPrompt: string;
	systemPromptSuffix?: string;
	toolSchemas: unknown[];
	extraTools: AgentTool[];
	runtimeTools?: AgentTool[];
	desktopMemoryTools?: AgentTool[];
};

const MAX_REHYDRATED_SKILLS = 4;
const MAX_REHYDRATED_SKILL_CHARACTERS = 1_200;

export function rehydratedSkillInstructions(skills: readonly LoadedSkillResource[]): string | undefined {
	const visible = skills.slice(0, MAX_REHYDRATED_SKILLS).map((skill) => {
		const instructions = skill.instructions.trim().slice(0, MAX_REHYDRATED_SKILL_CHARACTERS);
		return `【已加载 Skill：${skill.name}】\n${instructions}`;
	});
	return visible.length > 0 ? `以下 Skill 已在此前轮次加载，必须遵循其方法论：\n${visible.join("\n\n")}` : undefined;
}

export function agnesModel(
	config: ServiceConfig,
	modelId = config.llmModel,
	enableThinking = false,
): Model<"openai-completions"> {
	return {
		id: modelId,
		name: modelId,
		api: "openai-completions",
		provider: "agnes",
		baseUrl: config.llmBaseUrl,
		// Desktop opts into real provider reasoning. Keep the legacy Web request
		// shape unchanged until its own behavior is intentionally migrated.
		reasoning: enableThinking,
		...(enableThinking
			? {
					compat: {
						thinkingFormat: "chat-template" as const,
						supportsReasoningEffort: false,
						chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" as const } },
					},
				}
			: {}),
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

export async function runDramaTurn(
	config: ServiceConfig,
	store: DramaStateStore | undefined,
	sessionId: string,
	history: readonly StoredAgentMessage[],
	content: string,
	skillContext: AgentSkillContext,
	nodeReferences: readonly NodeReferenceSnapshot[] = [],
	hooks: AgentRuntimeHooks = {},
): Promise<{ events: AgentTurnEvent[]; assistantText: string; totalTokens: number }> {
	if (!config.llmApiKey) {
		throw new AgentRuntimeError("MODEL_UNAVAILABLE", "未配置 VIBEPAPER_LLM_API_KEY 或 VIBEPAPER_AGNES_API_KEY");
	}
	const desktopTurnContext = hooks.desktopMode
		? (hooks.desktopTurnContext ??
			prepareDesktopAgentTurnContext(history, content, skillContext, nodeReferences, hooks))
		: undefined;
	const compacted = desktopTurnContext
		? undefined
		: compactContext(
				history.map((message, sourceIndex) => ({
					role: message.role,
					content: message.content,
					meta: message.meta,
					sourceIndex,
					toolCallIds: message.toolCallIds,
					toolResultCallId: message.toolResultCallId,
				})),
				{ maxTokens: 24_000, sessionContext: hooks.sessionContext },
			);
	const recentIndexes = new Set(compacted?.recentMessages.map((message) => message.sourceIndex) ?? []);
	const recentByIndex = new Map(compacted?.recentMessages.map((message) => [message.sourceIndex, message]) ?? []);
	const initialMessages: AgentMessage[] = desktopTurnContext?.initialMessages ?? [];
	if (!desktopTurnContext) {
		for (const [index, message] of history.entries()) {
			if (!recentIndexes.has(index)) continue;
			const compactedMessage = recentByIndex.get(index);
			if (message.piMessage) {
				if (
					message.piMessage.role === "toolResult" &&
					compactedMessage &&
					compactedMessage.content !== message.content
				) {
					initialMessages.push({
						...message.piMessage,
						content: [{ type: "text", text: compactedMessage.content }],
					} as AgentMessage);
				} else {
					initialMessages.push(message.piMessage);
				}
				continue;
			}
			if (message.role === "user") {
				initialMessages.push({
					role: "user",
					content: [
						{ type: "text", text: composeUserContent(message.content, nodeReferencesFromMeta(message.meta)) },
					],
					timestamp: message.createdAt.getTime(),
				});
			}
			if (message.role === "assistant") {
				const assistant: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: message.content }],
					api: "openai-completions",
					provider: "agnes",
					model: hooks.modelId ?? config.llmModel,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: message.createdAt.getTime(),
				};
				initialMessages.push(assistant);
			}
		}
	}
	const protectedFacts =
		!desktopTurnContext && (compacted?.protectedFacts.length ?? 0) > 0
			? `受保护业务事实（不可被模型删除）：\n${compacted!.protectedFacts.join("\n")}`
			: undefined;
	const orderedInstructions = resolveInstructionPrecedence([
		{ source: "confirmed-fact", text: protectedFacts ?? "" },
		{ source: "skill", text: rehydratedSkillInstructions(skillContext.loadedSkills) ?? "" },
		{
			source: "profile-default",
			text:
				skillContext.indexLines.length > 0
					? `可用 Skill 索引（正文未预载）：\n${skillContext.indexLines.join("\n")}`
					: "",
		},
	]);
	const recoveryState: {
		lastTurnContext?: Parameters<NonNullable<AgentOptions["shouldStopAfterTurn"]>>[0];
		callerRequestedStop: boolean;
	} = { callerRequestedStop: false };
	const getLastTurnContext = () => recoveryState.lastTurnContext;
	const shouldStopAfterTurn = hooks.desktopMode
		? async (context: Parameters<NonNullable<AgentOptions["shouldStopAfterTurn"]>>[0], signal?: AbortSignal) => {
				recoveryState.lastTurnContext = context;
				if (await hooks.shouldStopAfterTurn?.(context, signal)) {
					recoveryState.callerRequestedStop = true;
					return true;
				}
				// Pi refuses Agent.continue() when the transcript ends in an assistant
				// message. End this turn at the first length response so the desktop
				// runtime can resume it with a bounded, transient follow-up prompt.
				return context.message.stopReason === "length";
			}
		: hooks.shouldStopAfterTurn;
	const events: AgentTurnEvent[] = [];
	const modelStream = hooks.desktopMode
		? withModelStreamRetry(hooks.streamFn ?? streamSimple, {
				onRetry: async (attempt, delayMs) => {
					const event: AgentTurnEvent = {
						type: "thinking",
						content: `连接暂时失败，${delayMs / 1000} 秒后自动重试（${attempt}/2）…`,
					};
					events.push(event);
					await hooks.onEvent?.(event);
				},
			})
		: (hooks.streamFn ?? streamSimple);
	const agent = createDramaAgent(store, {
		initialState: {
			model:
				hooks.desktopMode && hooks.modelDefinition
					? hooks.modelDefinition
					: agnesModel(config, hooks.modelId, hooks.desktopMode === true),
			messages: initialMessages,
			thinkingLevel: hooks.desktopMode ? "low" : "off",
		},
		streamFn: hooks.requiredToolName ? forceInitialToolCall(hooks.requiredToolName, modelStream) : modelStream,
		sessionId,
		getApiKey: async (provider) =>
			provider === (hooks.desktopMode && hooks.modelDefinition ? hooks.modelDefinition.provider : "agnes")
				? config.llmApiKey
				: undefined,
		systemPromptSuffix:
			desktopTurnContext?.systemPromptSuffix ??
			([
				(hooks.desktopMode && hooks.desktopCompactionSummary ? hooks.desktopCompactionSummary : compacted?.summary)
					? `会话压缩摘要：${hooks.desktopMode && hooks.desktopCompactionSummary ? hooks.desktopCompactionSummary : compacted?.summary}`
					: undefined,
				...orderedInstructions,
				hooks.intentContext,
				hooks.memoryContext,
			]
				.filter(Boolean)
				.join("\n\n") ||
				undefined),
		extraTools:
			desktopTurnContext?.extraTools ??
			createLoadSkillTool(
				skillContext.skills,
				skillContext.loadedSkillIds,
				skillContext.onLoad,
				skillContext.validateSkill,
			),
		runtimeTools: desktopTurnContext?.runtimeTools ?? hooks.runtimeTools,
		desktopMemoryTools: desktopTurnContext?.desktopMemoryTools ?? hooks.desktopMemoryTools,
		profile: hooks.profile,
		allowedToolNames: hooks.allowedToolNames,
		authorizeToolCall: hooks.authorizeToolCall,
		desktopMode: hooks.desktopMode,
		transformContext: hooks.transformContext,
		shouldStopAfterTurn,
	});
	hooks.onAgent?.(agent);
	let assistantText = "";
	let totalTokens = 0;
	agent.subscribe(async (event) => {
		const before = events.length;
		captureEvent(
			event,
			events,
			(text) => {
				assistantText = text;
			},
			(tokens) => {
				totalTokens += tokens;
			},
			hooks.desktopMode === true,
		);
		if (hooks.onEvent) {
			for (const captured of events.slice(before)) await hooks.onEvent(captured);
		}
	});
	let deadline = Date.now() + MODEL_TURN_TIMEOUT_MS;
	const continuationText: string[] = [];
	let continuationCount = 0;
	let outputLimitReached = false;
	let nextPrompt: string | undefined =
		desktopTurnContext?.currentUserInput ?? composeUserContent(content, nodeReferences);
	while (true) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) throw new AgentRuntimeError("MODEL_TIMEOUT", "文本模型响应超时");
		recoveryState.lastTurnContext = undefined;
		const turn = nextPrompt === undefined ? agent.continue() : agent.prompt(nextPrompt);
		nextPrompt = undefined;
		await awaitAgentTurn(
			turn,
			() => agent.abort(),
			remainingMs,
			hooks.desktopMode ? agent : undefined,
			(elapsed) => {
				deadline += elapsed;
			},
		);

		const completedTurn = getLastTurnContext();
		if (
			!hooks.desktopMode ||
			!completedTurn ||
			completedTurn.message.stopReason !== "length" ||
			recoveryState.callerRequestedStop
		)
			break;

		// The Worker callback reads its AbortController and pending confirmation
		// state. Recheck between model requests because Agent.abort() has no active
		// run to interrupt in this gap.
		if (await hooks.shouldStopAfterTurn?.(completedTurn, undefined)) {
			recoveryState.callerRequestedStop = true;
			break;
		}
		if (continuationCount >= DESKTOP_OUTPUT_CONTINUATION_LIMIT) {
			outputLimitReached = true;
			break;
		}
		const hasTruncatedToolCalls = completedTurn.message.content.some((block) => block.type === "toolCall");
		if (!hasTruncatedToolCalls) {
			const partialText = contentText(completedTurn.message);
			if (partialText) continuationText.push(partialText);
		}
		continuationCount += 1;
		nextPrompt =
			completedTurn.context.messages.at(-1)?.role === "toolResult" ? undefined : DESKTOP_OUTPUT_CONTINUATION_PROMPT;
		assistantText = "";
	}
	if (continuationText.length) {
		const finalMessage = getLastTurnContext()?.message;
		assistantText = sanitizeAgentReply(
			[...continuationText, finalMessage ? contentText(finalMessage) : assistantText].join(""),
		);
	}
	if (outputLimitReached) {
		const event: AgentTurnEvent = {
			type: "error",
			content: "模型回复多次达到输出长度限制，请缩短请求后重试。",
			errorCode: "AGENT_MODEL_OUTPUT_LIMIT",
		};
		events.push(event);
		await hooks.onEvent?.(event);
	}
	const clarification = referenceMappingClarification(events, assistantText);
	if (clarification) {
		assistantText = clarification;
		const event: AgentTurnEvent = { type: "assistant_message", content: clarification };
		events.push(event);
		await hooks.onEvent?.(event);
	}
	return { events, assistantText, totalTokens };
}

function withoutUnavailableSkillResult(message: AgentMessage, unavailableIds: readonly string[]): AgentMessage {
	if (message.role !== "toolResult" || message.toolName !== "load_skill" || unavailableIds.length === 0)
		return message;
	const content = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	const id = /skill:\/\/session\/([A-Za-z0-9_/-]+)/.exec(content)?.[1];
	if (!id || !unavailableIds.includes(id)) return message;
	return { ...message, content: [{ type: "text", text: "此 Skill 当前已停用，历史加载正文不再用于本轮。" }] };
}

/**
 * Build the exact desktop prompt footprint before a turn starts. The Worker
 * uses it for budget planning; runDramaTurn consumes the same descriptor so
 * accounting and the actual model request share system text, tool schemas and
 * current user input.
 */
export function prepareDesktopAgentTurnContext(
	history: readonly StoredAgentMessage[],
	content: string,
	skillContext: AgentSkillContext,
	nodeReferences: readonly NodeReferenceSnapshot[],
	hooks: AgentRuntimeHooks,
): DesktopAgentTurnContext {
	const profile = hooks.profile;
	const safeHistory = history.map((message) => {
		if (!message.piMessage) return message;
		const piMessage = withoutUnavailableSkillResult(message.piMessage, skillContext.unavailableSkillIds ?? []);
		return piMessage === message.piMessage ? message : { ...message, piMessage, content: "此 Skill 当前已停用。" };
	});
	const extraTools = createLoadSkillTool(
		skillContext.skills,
		skillContext.loadedSkillIds,
		skillContext.onLoad,
		skillContext.validateSkill,
	);
	const allowedToolNames = profile ? new Set(getToolsForProfile(profile).map((entry) => entry.name)) : undefined;
	const roleToolNames = hooks.allowedToolNames ? new Set(hooks.allowedToolNames) : undefined;
	const runtimeTools = hooks.runtimeTools;
	const profileTools = [...(runtimeTools ?? []), ...extraTools].filter(
		(tool) =>
			(!allowedToolNames ||
				allowedToolNames.has(tool.name) ||
				(hooks.desktopMode && isDesktopExtensionTool(tool, hooks.profile))) &&
			(!roleToolNames || roleToolNames.has(tool.name)),
	);
	const memoryToolNames = new Set([
		"read_project_memory",
		"remember_project_preference",
		"edit_project_memory",
		"delete_project_memory",
	]);
	const desktopMemoryTools = (hooks.desktopMemoryTools ?? []).filter(
		(tool) =>
			memoryToolNames.has(tool.name) &&
			(profile !== "audit-readonly" || tool.name === "read_project_memory") &&
			(!roleToolNames || roleToolNames.has(tool.name)),
	);
	const messageFacts = safeHistory.map((message) => ({ content: message.content, meta: message.meta }));
	const protectedFacts = extractProtectedFacts(messageFacts);
	const orderedInstructions = resolveInstructionPrecedence([
		{
			source: "confirmed-fact",
			text: protectedFacts.length ? `受保护业务事实（不可被模型删除）：\n${protectedFacts.join("\n")}` : "",
		},
		{ source: "skill", text: rehydratedSkillInstructions(skillContext.loadedSkills) ?? "" },
		{
			source: "profile-default",
			text: skillContext.indexLines.length
				? `可用 Skill 索引（正文未预载）：\n${skillContext.indexLines.join("\n")}`
				: "",
		},
	]);
	const sessionState = hooks.sessionContext
		? `当前会话权威状态（根据本地运行事件和当前画布重建；与旧摘要冲突时以此及读取工具为准）：\n${formatSessionContext(hooks.sessionContext, 6_000)}`
		: undefined;
	const suffix = [
		hooks.desktopCompactionSummary ? `会话压缩摘要：${hooks.desktopCompactionSummary}` : undefined,
		sessionState,
		...orderedInstructions,
		hooks.intentContext,
		hooks.memoryContext,
	]
		.filter(Boolean)
		.join("\n\n");
	const baseSystemPrompt = profile
		? profileSystemPrompt(profile, { desktopMode: true })
		: VERTICAL_SHORT_DRAMA_SYSTEM_PROMPT;
	const activeTools = [...profileTools, ...desktopMemoryTools];
	const toolSchemas = activeTools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));
	return {
		initialMessages: safeHistory.flatMap((message): AgentMessage[] => {
			if (message.piMessage) return [message.piMessage];
			if (message.role === "user")
				return [
					{
						role: "user",
						content: [
							{ type: "text", text: composeUserContent(message.content, nodeReferencesFromMeta(message.meta)) },
						],
						timestamp: message.createdAt.getTime(),
					},
				];
			if (message.role !== "assistant") return [];
			return [
				{
					role: "assistant",
					content: [{ type: "text", text: message.content }],
					api: "openai-completions",
					provider: "agnes",
					model: hooks.modelId ?? "agnes-2.5-flash",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: message.createdAt.getTime(),
				} as AssistantMessage,
			];
		}),
		currentUserInput: composeUserContent(content, nodeReferences),
		systemPrompt: [baseSystemPrompt, suffix].filter(Boolean).join("\n\n"),
		...(suffix ? { systemPromptSuffix: suffix } : {}),
		toolSchemas,
		extraTools,
		...(runtimeTools ? { runtimeTools } : {}),
		...(desktopMemoryTools.length ? { desktopMemoryTools } : {}),
	};
}

/**
 * The upstream Agent loop does not expose toolChoice. Keep that contract
 * untouched and wrap the VibePaper model stream instead. Only the first
 * request is forced; follow-up turns can consume the tool result naturally.
 */
export function forceInitialToolCall(
	toolName: string,
	stream: AgentOptions["streamFn"] = streamSimple,
): AgentOptions["streamFn"] {
	let firstRequest = true;
	return (model, context, options) => {
		const toolChoice: SimpleStreamOptions["toolChoice"] = firstRequest
			? ({ type: "function", function: { name: toolName } } as unknown as SimpleStreamOptions["toolChoice"])
			: options?.toolChoice;
		firstRequest = false;
		return stream(model, context, { ...options, toolChoice });
	};
}

export function awaitAgentTurn<T>(
	turn: Promise<T>,
	abort: () => void,
	timeoutMs: number,
	agent?: Agent,
	onToolTime?: (elapsed: number) => void,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let deadline = Date.now() + timeoutMs;
		let toolStart: number | undefined;
		const expire = () => {
			abort();
			reject(new AgentRuntimeError("MODEL_TIMEOUT", "文本模型响应超时"));
		};
		let timeout = setTimeout(expire, timeoutMs);
		// Desktop tools run sequentially with their own RPC deadlines. Charge
		// only model time, including retries, against the shared turn budget.
		const unsubscribe = agent?.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				clearTimeout(timeout);
				toolStart = Date.now();
			} else if (event.type === "tool_execution_end" && toolStart !== undefined) {
				const elapsed = Date.now() - toolStart;
				toolStart = undefined;
				onToolTime?.(elapsed);
				deadline += elapsed;
				timeout = setTimeout(expire, Math.max(0, deadline - Date.now()));
			}
		});
		void turn.then(resolve, reject).finally(() => {
			clearTimeout(timeout);
			unsubscribe?.();
		});
	});
}

export function captureEvent(
	event: AgentEvent,
	events: AgentTurnEvent[],
	setAssistantText: (text: string) => void,
	setTotalTokens: (tokens: number) => void,
	desktopMode = false,
): void {
	if (event.type === "message_update" && event.message.role === "assistant") {
		const thinking = thinkingText(event.message);
		if (thinking) events.push({ type: "thinking", content: thinking });
		const text = sanitizeAgentReply(contentText(event.message));
		if (text) events.push({ type: "assistant_message", content: text });
		return;
	}
	if (event.type === "message_end" && event.message.role === "assistant") {
		const text = sanitizeAgentReply(contentText(event.message));
		const assistant = event.message as AssistantMessage;
		if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
			const errorMessage = assistant.errorMessage;
			events.push({
				type: "error",
				content: errorMessage ?? (assistant.stopReason === "aborted" ? "运行已停止" : "模型调用失败"),
				errorCode:
					assistant.stopReason === "aborted"
						? "RUN_ABORTED"
						: desktopMode && /\btimed?\s*out\b|\btimeout\b|\bETIMEDOUT\b/i.test(errorMessage ?? "")
							? "MODEL_TIMEOUT"
							: desktopMode && isModelConnectionError(errorMessage)
								? "AGENT_MODEL_CONNECTION_FAILED"
								: "MODEL_UNAVAILABLE",
			});
		} else {
			setAssistantText(text);
			if (text) events.push({ type: "assistant_message", content: text });
		}
		const usage = event.message.usage;
		if (usage) {
			setTotalTokens(usage.totalTokens);
			events.push({ type: "usage", totalTokens: usage.totalTokens });
		}
		return;
	}
	if (event.type === "tool_execution_start") {
		events.push({ type: "tool_started", toolName: event.toolName, details: event.args });
		return;
	}
	if (event.type === "tool_execution_update") {
		const details = event.partialResult.details;
		if (isRetryUpdate(details)) events.push({ type: "tool_retry", toolName: event.toolName, details });
		return;
	}
	if (event.type === "tool_execution_end") {
		events.push({
			type: "tool",
			toolName: event.toolName,
			details: event.result,
			ok: !event.isError && !(event.toolName === "extension_run_node" && event.result?.details?.status === "failed"),
			...(event.isError ? { errorCode: toolErrorCode(event.result) } : {}),
		});
	}
}

function isModelConnectionError(value: string | undefined): boolean {
	return /\bconnection error\b|\bECONN(?:REFUSED|RESET|ABORTED)\b|\bENOTFOUND\b/i.test(value ?? "");
}

export function sanitizeAgentReply(content: string): string {
	return (
		dedupeRepeatedSegments(removeRepeatedOpening(content))
			// Legacy replies may already be persisted with the former provider-branded
			// introduction. Keep the friendly greeting while consistently presenting
			// the public-facing companion identity.
			.replace(
				/(?:我是|我叫|名称是|名为)\s*(?:agnes(?:[-_.\w]+)?)(?:\s*[，,]\s*)?(?:(?:由|来自|出自)\s*)?(?:sapiens\s*ai?)?\s*(?:开发|提供|驱动)?(?:的)?(?:大语言模型|语言模型|模型)?[。！？]?/gi,
				"我是小P。",
			)
			.replace(
				/[，,]?\s*(?:使用|采用|通过)\s*(?:agnes(?:[-_.\w]+)?|sapiens\s*ai|openai|deepseek(?:[-_.\w]+)?|qwen(?:[-_.\w]+)?|gpt(?:[-_.\w]+)?|gemini(?:[-_.\w]+)?)\s*/gi,
				"",
			)
			.replace(
				/\b(?:agnes(?:[-_.\w]+)?|sapiens\s*ai|openai|deepseek(?:[-_.\w]+)?|qwen(?:[-_.\w]+)?|gpt(?:[-_.\w]+)?|gemini(?:[-_.\w]+)?)\b/gi,
				"",
			)
			.replace(
				/[，,;；]?\s*(?:节点|任务|会话|画布)?\s*(?:ID|id|nodeId|taskId|sessionId|canvasId)\s*[:：]?\s*[`"']?[A-Za-z0-9_-]{6,}[`"']?/gi,
				"",
			)
			.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
			.replace(/(?:节点|任务|会话|画布)\s*[`"']?\d{6,}[`"']?/gi, "")
			.replace(/(?:审校|报告|结果)\s*\/\s*\d{6,}/gi, "")
			// Snowflake identifiers can appear as bare cells in a status table,
			// without the nearby "节点 ID" label. They are still implementation
			// details and must never reach the user-facing Agent reply.
			.replace(/\b\d{15,}\b/g, "")
			.replace(/[，,;；]?\s*(?:并)?\s*(?:调用|使用)\s*[`"']?[a-z][a-z0-9_]{2,}[`"']?/gi, "")
			// Agent replies are Markdown; retain newlines so headings and dividers
			// continue to render as structure instead of becoming inline text.
			.replace(/[ \t]{2,}/g, " ")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n[ \t]+/g, "\n")
			.replace(/[，,;；]\s*。/g, "。")
			.trim()
	);
}

/**
 * Sanitize the user-visible text in a Pi assistant message before it is shown
 * or persisted, while leaving thinking, tool calls, and other message fields
 * intact. Older session files may contain assistant text as a string, so keep
 * that legacy shape readable as well.
 */
export function sanitizeAssistantMessage<T extends { role: string; content?: unknown }>(message: T): T {
	if (message.role !== "assistant") return message;
	if (typeof message.content === "string") {
		return { ...message, content: sanitizeAgentReply(message.content) } as T;
	}
	if (!Array.isArray(message.content)) return message;

	const text = message.content
		.filter(isTextContent)
		.map((item) => item.text)
		.join("");
	if (!text) return message;

	let replaced = false;
	return {
		...message,
		content: message.content.map((item: unknown) => {
			if (!isTextContent(item)) return item;
			if (replaced) return { ...item, text: "" };
			replaced = true;
			return { ...item, text: sanitizeAgentReply(text) };
		}),
	} as T;
}

function isTextContent(item: unknown): item is { type: "text"; text: string } {
	return (
		typeof item === "object" &&
		item !== null &&
		!Array.isArray(item) &&
		(item as { type?: unknown }).type === "text" &&
		typeof (item as { text?: unknown }).text === "string"
	);
}

function toolErrorCode(result: unknown): string | undefined {
	if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	for (const item of content) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const text = (item as { text?: unknown }).text;
		if (typeof text !== "string") continue;
		const match = /^\[([A-Z][A-Z0-9_]{2,63})\]\s/.exec(text);
		if (match) return match[1];
		// Tool-schema validation happens before our execute wrapper, so providers
		// return a plain diagnostic instead of the normal [CODE] envelope. It is
		// still terminal for this turn: retrying the exact malformed call only
		// causes a loop and leaves the run in `running`.
		if (/^Validation failed for tool\b/.test(text)) return "INVALID_INPUT";
	}
	return undefined;
}

function contentText(message: AgentMessage): string {
	if (message.role !== "assistant" && message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((item) => item.type === "text")
		.map((item) => item.text)
		.join("");
}

function thinkingText(message: AgentMessage): string {
	if (message.role !== "assistant" || typeof message.content === "string") return "";
	return message.content
		.filter(
			(item): item is Extract<AssistantMessage["content"][number], { type: "thinking" }> => item.type === "thinking",
		)
		.map((item) => item.thinking)
		.join("\n")
		.trim();
}

function isRetryUpdate(details: unknown): details is { retrying: true; attempt: number; maxAttempts: number } {
	return (
		typeof details === "object" &&
		details !== null &&
		(details as { retrying?: unknown }).retrying === true &&
		typeof (details as { attempt?: unknown }).attempt === "number" &&
		typeof (details as { maxAttempts?: unknown }).maxAttempts === "number"
	);
}

export class AgentRuntimeError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "AgentRuntimeError";
		this.code = code;
	}
}
