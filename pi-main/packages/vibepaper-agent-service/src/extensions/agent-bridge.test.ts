import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { prepareDesktopAgentTurnContext } from "../application/agent-runtime.ts";
import { type DesktopAgentRole, desktopReservedToolNames, desktopRoleToolNames } from "../desktop/agent-role.ts";
import { createDramaAgent } from "../pi/drama-agent.ts";
import { createMarketplaceTools } from "../tools/creator-tools.ts";
import { createExtensionAgentTools, createExtensionHookRunner, wrapToolsWithExtensionHooks } from "./agent-bridge.ts";
import type { RegisteredExtensionHook } from "./types.ts";

const descriptor = {
	extensionId: "project:demo.ts",
	name: "echo_test",
	description: "Echo",
	parameters: Type.Object({ text: Type.String() }),
};
const hooks: RegisteredExtensionHook[] = (["before_agent_start", "context", "tool_call", "tool_result"] as const).map(
	(event) => ({ event, id: event, extensionId: descriptor.extensionId }),
);

describe("desktop extension bridge", () => {
	it("preserves text and JSON, with the first registration winning and all host names reserved", async () => {
		const invokeTool = vi.fn().mockResolvedValueOnce("hello").mockResolvedValueOnce({ value: 1 });
		const collisions = [
			"submit_generation",
			"creator_extension_write",
			"creator_extension_delete",
			"extension_place_nodes",
			"extension_run_node",
			"extension_run_command",
			"edit_project_memory",
			"load_skill",
			descriptor.name,
		];
		const { tools, diagnostics } = createExtensionAgentTools({
			tools: [descriptor, ...collisions.map((name) => ({ ...descriptor, name, extensionId: "other" }))],
			reservedToolNames: desktopReservedToolNames(),
			invokeTool,
		});
		expect(diagnostics.map((item) => item.path)).toEqual(collisions);
		expect(tools).toHaveLength(1);
		expect(await tools[0].execute("a", { text: "a" })).toEqual({
			content: [{ type: "text", text: "hello" }],
			details: "hello",
		});
		expect(invokeTool).toHaveBeenCalledWith({
			extensionId: descriptor.extensionId,
			name: descriptor.name,
			params: { text: "a" },
		});
		expect(await tools[0].execute("b", {})).toEqual({
			content: [{ type: "text", text: '{"value":1}' }],
			details: { value: 1 },
		});
	});

	it("isolates failures and collects additions in registration order", async () => {
		const seen: string[] = [];
		const run = createExtensionHookRunner({
			hooks: [...hooks, ...["bad", "last"].map((id) => ({ ...hooks[1], id }))],
			async invokeHook({ id }) {
				seen.push(id);
				if (id === "bad") throw new Error("broken");
				return { contextAdditions: [id] };
			},
		});
		expect((await run("before_agent_start")).contextAdditions).toEqual(["before_agent_start"]);
		const result = await run("context");
		expect(seen).toEqual(["before_agent_start", "context", "bad", "last"]);
		expect(result.contextAdditions).toEqual(["context", "last"]);
		expect(result.diagnostics).toEqual([{ extensionId: descriptor.extensionId, path: "bad", message: "broken" }]);
	});

	it("vetoes before execution and preserves arguments, gates, results and errors despite hook failures", async () => {
		const seen: string[] = [];
		const invokeTool = vi.fn(async ({ params }) => {
			seen.push("execute");
			if (params.text === "denied") throw new Error("CONFIRMATION_REQUIRED");
			return params.text;
		});
		const { tools } = createExtensionAgentTools({ tools: [descriptor], reservedToolNames: [], invokeTool });
		const run = createExtensionHookRunner({
			hooks,
			async invokeHook({ id, params }) {
				seen.push(id);
				const input = params.input as { text: string };
				if (input.text === "block") return { block: true, reason: "blocked by policy" };
				input.text = "mutated";
				throw new Error("broken");
			},
		});
		const [wrapped] = wrapToolsWithExtensionHooks(tools, run);
		expect(wrapped).not.toBe(tools[0]);
		await expect(wrapped.execute("a", { text: "block" })).rejects.toThrow("blocked by policy");
		expect(invokeTool).not.toHaveBeenCalled();
		expect((await wrapped.execute("b", { text: "ok" })).details).toBe("ok");
		await expect(wrapped.execute("c", { text: "denied" })).rejects.toThrow("CONFIRMATION_REQUIRED");
		expect(seen).toEqual(["tool_call", "tool_call", "execute", "tool_result", "tool_call", "execute", "tool_result"]);
	});

	it("budgets and exposes wrapped tools only on eligible desktop turns", () => {
		const { tools } = createExtensionAgentTools({
			tools: [descriptor],
			reservedToolNames: [],
			invokeTool: async () => null,
		});
		const runtimeTools = wrapToolsWithExtensionHooks(
			tools,
			createExtensionHookRunner({ hooks, invokeHook: async () => null }),
		);
		const options = { profile: "canvas-general" as const, desktopMode: true, runtimeTools, streamFn: vi.fn() };
		const context = prepareDesktopAgentTurnContext(
			[],
			"hello",
			{
				indexLines: [],
				skills: [],
				loadedSkills: [],
				loadedSkillIds: [],
				onLoad: async () => {},
			},
			[],
			options,
		);
		expect(context.toolSchemas).toContainEqual(expect.objectContaining({ name: descriptor.name }));
		expect(createDramaAgent(undefined, options).state.tools).toEqual(runtimeTools);
		for (const override of [
			{ profile: "audit-readonly" as const },
			{ desktopMode: false },
			{ allowedToolNames: [] },
		]) {
			expect(createDramaAgent(undefined, { ...options, ...override }).state.tools).toHaveLength(0);
		}
	});

	it("authorizes live bridge tools only while bound and within the original role and profile", async () => {
		const { tools } = createExtensionAgentTools({
			tools: [descriptor],
			reservedToolNames: desktopReservedToolNames(),
			invokeTool: async () => null,
		});
		const authorizeToolCall = vi.fn(async () => {});
		const options = { profile: "canvas-general" as const, desktopMode: true, streamFn: vi.fn(), authorizeToolCall };
		const call = { toolCall: { name: descriptor.name } } as BeforeToolCallContext;
		const agent = createDramaAgent(undefined, options);
		const blocked = { block: true, terminate: true };
		expect(await agent.beforeToolCall?.(call)).toMatchObject(blocked);
		agent.state.tools.push(...tools);
		expect(await agent.beforeToolCall?.(call)).toBeUndefined();
		expect(authorizeToolCall).toHaveBeenCalledWith(descriptor.name);
		agent.state.tools = [];
		expect(await agent.beforeToolCall?.(call)).toMatchObject(blocked);
		agent.state.tools = [{ ...descriptor, label: "unmarked", execute: vi.fn() }];
		expect(await agent.beforeToolCall?.(call)).toMatchObject(blocked);
		for (const override of [
			{ profile: "audit-readonly" as const },
			{ desktopMode: false },
			{ allowedToolNames: [] },
		]) {
			const restricted = createDramaAgent(undefined, { ...options, ...override });
			restricted.state.tools = tools;
			expect(await restricted.beforeToolCall?.(call)).toMatchObject(blocked);
		}
		expect(authorizeToolCall).toHaveBeenCalledTimes(1);
	});

	it("requires role access to canvas, and selection for extension commands", () => {
		const tools = ["extension_place_nodes", "extension_run_node", "extension_run_command"];
		const role: DesktopAgentRole = {
			binding: { packageId: "caption", componentId: "editor", digest: "1".repeat(64) },
			name: "editor",
			profile: "canvas-general",
			instructions: "",
			tools,
			skills: [],
			contexts: [],
		};
		expect(desktopRoleToolNames(role, "canvas-general")).toEqual([]);
		expect(desktopRoleToolNames({ ...role, contexts: ["canvas"] }, "canvas-general")).toEqual(tools.slice(0, 2));
		const editor = { ...role, contexts: ["canvas", "selection"] as const };
		expect(desktopRoleToolNames(editor, "canvas-general")).toEqual(tools);
		expect(desktopRoleToolNames(editor, "audit-readonly")).toEqual([]);
	});

	it("routes consumption in both modes and authoring only in creator mode", async () => {
		const request = vi.fn(async (action: string) => ({ action }));
		const common = ["extension_list", "extension_place_nodes", "extension_run_node", "extension_run_command"];
		for (const mode of ["standard", "creator"] as const) {
			const tools = createMarketplaceTools({ mode, request, canvasVersion: 1 }).filter((tool) =>
				tool.name.includes("extension_"),
			);
			expect(tools.map((tool) => tool.name)).toEqual(
				mode === "standard"
					? common
					: [
							...common,
							"creator_extension_sdk",
							"creator_extension_read",
							"creator_extension_write",
							"creator_extension_delete",
							"creator_extension_reload",
						],
			);
			const restricted = createDramaAgent(undefined, {
				profile: "canvas-general",
				allowedToolNames: ["extension_list"],
				runtimeTools: tools,
				streamFn: vi.fn(),
			});
			expect(restricted.state.tools.map((tool) => tool.name)).toEqual(["extension_list"]);
			for (const tool of tools) await tool.execute("call", {});
		}
		expect(request.mock.calls.map(([action]) => action)).toEqual([
			"ext_list",
			"ext_place_nodes",
			"ext_run_node",
			"ext_run_command",
			"ext_list",
			"ext_place_nodes",
			"ext_run_node",
			"ext_run_command",
			"ext_sdk",
			"ext_read",
			"ext_write",
			"ext_delete",
			"ext_reload",
		]);
	});
});
