import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionDiagnostic, RegisteredExtensionHook, RegisteredExtensionTool } from "./types.ts";

// Only tools constructed here can pass the dynamic branch of the desktop profile filter.
// The marker survives wrapping but cannot be supplied in JSON by the host.
const extensionTool = Symbol("extensionTool");

export function isDesktopExtensionTool(tool: AgentTool, profile: string | undefined): boolean {
	return (profile === "canvas-general" || profile === "vertical-short-drama") && extensionTool in tool;
}

export function createExtensionAgentTools(options: {
	tools: readonly RegisteredExtensionTool[];
	reservedToolNames: Iterable<string>;
	invokeTool(payload: { extensionId: string; name: string; params: Record<string, unknown> }): Promise<unknown>;
}) {
	const taken = new Set(options.reservedToolNames);
	const tools: AgentTool[] = [];
	const diagnostics: ExtensionDiagnostic[] = [];
	for (const { extensionId, name, label, description, parameters } of options.tools) {
		if (taken.has(name)) {
			diagnostics.push({ extensionId, path: name, message: "Reserved or duplicate tool name" });
			continue;
		}
		if (
			!/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
			typeof description !== "string" ||
			!parameters ||
			typeof parameters !== "object" ||
			Array.isArray(parameters) ||
			(parameters.type !== undefined && parameters.type !== "object")
		) {
			diagnostics.push({ extensionId, path: name, message: "Invalid extension tool descriptor" });
			continue;
		}
		taken.add(name);
		const tool: AgentTool & { [extensionTool]: true } = {
			[extensionTool]: true,
			name,
			label: label || name,
			description,
			parameters: { ...parameters, type: "object" } as AgentTool["parameters"],
			executionMode: "sequential",
			async execute(_id, params, signal) {
				signal?.throwIfAborted();
				const details = await options.invokeTool({ extensionId, name, params: params as Record<string, unknown> });
				const text = typeof details === "string" ? details : JSON.stringify(details ?? null);
				return { content: [{ type: "text", text }], details };
			},
		};
		tools.push(tool);
	}
	return { tools, diagnostics };
}

type AgentHook = "before_agent_start" | "context" | "tool_call" | "tool_result";
type HookResult = {
	blocked?: boolean;
	reason?: string;
	contextAdditions?: string[];
	diagnostics: ExtensionDiagnostic[];
};

export function createExtensionHookRunner(options: {
	hooks: readonly RegisteredExtensionHook[];
	invokeHook(payload: { extensionId: string; id: string; params: Record<string, unknown> }): Promise<unknown>;
}) {
	return async (event: AgentHook, payload: Record<string, unknown> = {}): Promise<HookResult> => {
		const result: HookResult = { diagnostics: [] };
		for (const { extensionId, id, event: registered } of options.hooks) {
			if (registered !== event) continue;
			try {
				const params = structuredClone({ ...payload, type: event });
				const response = await options.invokeHook({ extensionId, id, params });
				if (!response || typeof response !== "object") continue;
				const value = response as Record<string, unknown>;
				if (event === "tool_call" && value.block === true) {
					result.blocked = true;
					result.reason =
						typeof value.reason === "string" && value.reason ? value.reason : "Extension blocked tool call";
					break;
				}
				if (event === "before_agent_start" || event === "context") {
					const message = value.message as { content?: unknown } | undefined;
					const additions = Array.isArray(value.contextAdditions) ? value.contextAdditions : [];
					for (const text of [value.contextAddition, message?.content, ...additions]) {
						if (typeof text !== "string" || !text.trim()) continue;
						result.contextAdditions ??= [];
						result.contextAdditions.push(text);
					}
				}
			} catch (error) {
				result.diagnostics.push({
					extensionId,
					path: id,
					message: error instanceof Error ? error.message : "Hook failed",
				});
			}
		}
		return result;
	};
}

export function wrapToolsWithExtensionHooks(
	tools: readonly AgentTool[],
	run: ReturnType<typeof createExtensionHookRunner>,
): AgentTool[] {
	return tools.map(
		(tool): AgentTool => ({
			...tool,
			async execute(toolCallId, input, signal, onUpdate) {
				signal?.throwIfAborted();
				const event = { toolName: tool.name, toolCallId, input };
				const decision = await run("tool_call", event);
				if (decision.blocked) throw new Error(decision.reason);
				signal?.throwIfAborted();
				try {
					const result = await tool.execute(toolCallId, input, signal, onUpdate);
					// Never forward internal details such as approval bindings to the host.
					await run("tool_result", { ...event, content: result.content, isError: false });
					return result;
				} catch (error) {
					await run("tool_result", { ...event, isError: true });
					throw error;
				}
			},
		}),
	);
}
