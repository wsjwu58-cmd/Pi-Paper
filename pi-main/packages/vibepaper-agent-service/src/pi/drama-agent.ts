import { Agent, type AgentOptions, type AgentTool } from "@earendil-works/pi-agent-core";

import type { DramaStateStore } from "../domain/drama-state.ts";
import { type AgentProfile, getToolsForProfile } from "../domain/tool-manifest.ts";
import { isDesktopExtensionTool } from "../extensions/agent-bridge.ts";
import { createDramaTools } from "../tools/drama-tools.ts";
import { profileSystemPrompt } from "./profile-agents.ts";
import { VERTICAL_SHORT_DRAMA_SYSTEM_PROMPT } from "./system-prompt.ts";

export interface CreateDramaAgentOptions {
	initialState?: AgentOptions["initialState"];
	streamFn: AgentOptions["streamFn"];
	sessionId?: string;
	getApiKey?: AgentOptions["getApiKey"];
	systemPromptSuffix?: string;
	extraTools?: AgentTool[];
	runtimeTools?: AgentTool[];
	desktopMemoryTools?: AgentTool[];
	profile?: AgentProfile;
	allowedToolNames?: readonly string[];
	authorizeToolCall?(toolName: string): Promise<void>;
	desktopMode?: boolean;
	transformContext?: AgentOptions["transformContext"];
	shouldStopAfterTurn?: AgentOptions["shouldStopAfterTurn"];
}

export function createDramaAgent(store: DramaStateStore | undefined, options: CreateDramaAgentOptions): Agent {
	// The legacy drama tools only prepare in-memory draft state and are kept for
	// the standalone domain-agent tests. Runtime profiles must use the persisted
	// Canvas/generation tools so a successful reply always has real node lineage.
	if (!options.profile && !store) throw new Error("DRAMA_STATE_STORE_REQUIRED");
	const dramaTools = !options.profile ? createDramaTools(store!) : [];
	const profileToolNames = options.profile
		? new Set(getToolsForProfile(options.profile).map((entry) => entry.name))
		: undefined;
	const roleToolNames = options.allowedToolNames ? new Set(options.allowedToolNames) : undefined;
	const profileTools = [...dramaTools, ...(options.runtimeTools ?? []), ...(options.extraTools ?? [])].filter(
		(tool) =>
			(!profileToolNames ||
				profileToolNames.has(tool.name) ||
				(options.desktopMode && isDesktopExtensionTool(tool, options.profile)) ||
				dramaTools.some((item) => item.name === tool.name)) &&
			(!roleToolNames || roleToolNames.has(tool.name)),
	);
	const memoryToolNames = new Set([
		"read_project_memory",
		"remember_project_preference",
		"edit_project_memory",
		"delete_project_memory",
	]);
	const desktopMemoryTools = options.desktopMode
		? (options.desktopMemoryTools ?? []).filter(
				(tool) =>
					memoryToolNames.has(tool.name) &&
					(!roleToolNames || roleToolNames.has(tool.name)) &&
					(options.profile !== "audit-readonly" || tool.name === "read_project_memory"),
			)
		: [];
	const tools = [...profileTools, ...desktopMemoryTools];
	// Only the original profile/role-filtered host tools (including memory) can
	// be rebound by name. New names must come from the desktop bridge.
	const hostToolNames = new Set(
		tools.filter((tool) => !isDesktopExtensionTool(tool, options.profile)).map((tool) => tool.name),
	);
	const isAllowed = (tool: AgentTool) =>
		isDesktopExtensionTool(tool, options.profile)
			? options.desktopMode && !hostToolNames.has(tool.name) && (!roleToolNames || roleToolNames.has(tool.name))
			: hostToolNames.has(tool.name);

	const agent: Agent = new Agent({
		initialState: {
			...options.initialState,
			systemPrompt: [
				options.profile
					? profileSystemPrompt(options.profile, { desktopMode: options.desktopMode })
					: VERTICAL_SHORT_DRAMA_SYSTEM_PROMPT,
				options.systemPromptSuffix,
			]
				.filter(Boolean)
				.join("\n\n"),
			tools,
		},
		streamFn: options.streamFn,
		sessionId: options.sessionId,
		getApiKey: options.getApiKey,
		transformContext: options.transformContext,
		toolExecution: "sequential",
		shouldStopAfterTurn: options.shouldStopAfterTurn,
		// Pi snapshots the tools and prompt at prompt() time. Preserve the loop's
		// messages while picking up the latest bindings for the next model step.
		prepareNextTurnWithContext: ({ context }) => ({
			context: { ...context, systemPrompt: agent.state.systemPrompt, tools: agent.state.tools.filter(isAllowed) },
		}),
		beforeToolCall: async ({ toolCall }) => {
			const live = agent.state.tools.find((tool) => tool.name === toolCall.name);
			if (live && isAllowed(live)) {
				try {
					await options.authorizeToolCall?.(toolCall.name);
					return undefined;
				} catch {
					return { block: true, reason: "当前角色已不可用或不允许此操作", terminate: true };
				}
			}
			return {
				block: true,
				reason: "工具不在短剧 Agent 白名单中",
				terminate: true,
			};
		},
	});
	return agent;
}
