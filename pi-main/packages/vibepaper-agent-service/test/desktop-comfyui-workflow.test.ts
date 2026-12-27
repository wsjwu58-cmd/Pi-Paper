import { expect, it } from "vitest";
import { DesktopLocalToolGateway } from "../src/desktop/local-tool-gateway.ts";

it("allows an empty prompt only on an enabled local media-only workflow and preserves mapped inputs", async () => {
	const model = {
		name: "local-comfyui-123456789012345678901234",
		modelType: "video",
		modalities: ["video"],
		providerType: "local",
		providerId: "comfyui",
		enabled: true,
		constraints: { comfyWorkflow: { promptField: "" } },
	};
	const submitted: Record<string, unknown>[] = [];
	const gateway = new DesktopLocalToolGateway(
		{
			async request(method, payload) {
				if (method === "agent:core:list-models") return [model];
				if (method === "agent:core:load-canvas")
					return { canvasId: "canvas", version: 1, nodes: [{ id: "target", type: "video" }], edges: [] };
				if (method !== "agent:core:create-generation-task") throw new Error(method);
				submitted.push(payload);
				return { taskId: "one", status: "queued" };
			},
		},
		"project",
	);
	const request = {
		userId: "project",
		canvasId: "canvas",
		canvasVersion: 1,
		nodeId: "target",
		modelType: model.name,
		modelParams: { referenceImages: ["vibe://app/assets/1"], workflowParameters: { "2.width": 512 } },
		idempotencyKey: "run-1",
	};
	await gateway.createGenerationTask(request);
	expect(submitted[0]).toMatchObject({ modelId: model.name, prompt: "", parameters: request.modelParams });
	model.constraints.comfyWorkflow.promptField = "6.text";
	await expect(gateway.createGenerationTask(request)).rejects.toThrow(/提示词/);
	model.constraints.comfyWorkflow.promptField = "";
	model.providerType = "cloud";
	await expect(gateway.createGenerationTask(request)).rejects.toThrow(/提示词/);
	expect(submitted).toHaveLength(1);
});
