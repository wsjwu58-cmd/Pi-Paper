import { createHash } from "node:crypto";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { extensionActions } from "../tools/creator-tools.ts";
import type { RegisteredExtensionNodeType } from "./types.ts";

export { CREATOR_STANDARD_GUIDANCE, EXTENSION_SDK_REFERENCE } from "../tools/creator-tools.ts";

interface Node {
	id: string;
	type: string;
	position: { x: number; y: number };
	width?: number;
	data: { params?: Params; node?: { params?: Params } };
}
interface Params {
	nodeDefinition?: {
		values: Record<string, unknown>;
	};
	customNode?: { migratedFrom?: string; extensionId: string; nodeTypeId: string };
}
interface Edge {
	id: string;
	source: string;
	target: string;
	sourceHandle?: string;
	targetHandle?: string;
	data?: { valid?: boolean; edge?: { valid?: boolean; sourcePort?: string; targetPort?: string } };
}
type Placement = Static<typeof extensionActions.ext_place_nodes>["nodes"][number];

export function validateExtensionAction(action: keyof typeof extensionActions, input: unknown) {
	if (!Object.hasOwn(extensionActions, action) || !Value.Check(extensionActions[action], input))
		throw new Error("INVALID_INPUT");
}

export function resolveContribution<T extends { id: string; extensionId: string }>(
	items: T[],
	id: string,
	extensionId: string | undefined,
	missing: string,
): T {
	const matches = items.filter(
		(item) => item.id === id && (extensionId === undefined || item.extensionId === extensionId),
	);
	if (!matches.length) throw new Error(missing);
	if (matches.length > 1) throw new Error("EXTENSION_AMBIGUOUS");
	return matches[0];
}

export function placeExtensionNodes(
	canvas: { nodes: Node[]; edges: Edge[] },
	definitions: RegisteredExtensionNodeType[],
	placements: Placement[],
	key: string,
) {
	validateExtensionAction("ext_place_nodes", { nodes: placements });
	const graph = { nodes: [...canvas.nodes], edges: canvas.edges };
	const placedNodes = [];
	const edgeIds: string[] = [];
	const movedIds: string[] = [];
	const skippedEdgeIds: string[] = [];
	for (const [index, placement] of placements.entries()) {
		const definition = resolveContribution(
			definitions,
			placement.nodeTypeId,
			placement.extensionId,
			"NODE_TYPE_NOT_REGISTERED",
		);
		const { node, edges, existing, moved, skipped } = placeExtensionNode(
			graph,
			definition,
			placement,
			`${key}:${index}`,
		);
		graph.nodes.push(node);
		graph.edges = [...existing, ...edges];
		placedNodes.push({
			nodeId: node.id,
			extensionId: definition.extensionId,
			nodeTypeId: definition.id,
			baseType: definition.baseType,
		});
		edgeIds.push(...edges.map((edge) => edge.id));
		movedIds.push(...moved);
		skippedEdgeIds.push(...skipped);
	}
	return {
		...graph,
		movedIds,
		receipt: {
			placedNodes,
			edgeIds,
			copiedInputs: edgeIds.length,
			movedOutputs: movedIds.length,
			skippedEdgeIds,
			generationTasksCreated: 0,
		},
	};
}

export function placeExtensionNode(
	canvas: { nodes: Node[]; edges: Edge[] },
	def: RegisteredExtensionNodeType,
	place: Placement,
	key: string,
) {
	const params = (node: Node) => node.data.params ?? node.data.node?.params;
	const { extensionId, id: nodeTypeId, title, baseType, ports, schema } = def;
	const source = canvas.nodes.find((n) => n.id === place.sourceNodeId);
	const old = source && params(source)?.nodeDefinition;
	if (place.sourceNodeId !== undefined && (!old || source?.type !== baseType))
		throw new Error("INVALID_MIGRATION_SOURCE");
	if (
		source &&
		canvas.nodes.some((n) => {
			const custom = params(n)?.customNode;
			return (
				custom?.migratedFrom === source.id && custom.extensionId === extensionId && custom.nodeTypeId === nodeTypeId
			);
		})
	)
		throw new Error("NODE_ALREADY_MIGRATED");
	const properties = (schema.properties ?? {}) as Record<string, TSchema & { default?: unknown }>;
	// TypeBox's runtime markers do not survive the Extension Host JSON boundary.
	const values: Record<string, unknown> = Object.fromEntries(
		Object.entries(properties)
			.filter(([, field]) => Object.hasOwn(field, "default"))
			.map(([id, field]) => [id, field.default]),
	);
	const aliases: Record<string, string> = {
		aspectRatio: "aspect",
		voiceId: "voice",
		avatarId: "avatar",
		ratio: "aspect",
	};
	for (const [id, property] of Object.entries(properties)) {
		if (id === "consentConfirmed") continue;
		const from = old && Object.hasOwn(old.values, id) ? id : aliases[id];
		if (!old || !from || !Object.hasOwn(old.values, from)) continue;
		const value = old.values[from];
		if (value === "" || (id === "script" && value === "请在这里填写口播讲解文案。")) continue;
		if (Value.Check(property, value)) values[id] = value;
	}
	for (const [id, value] of Object.entries(place.values ?? {})) {
		if (
			!Object.hasOwn(properties, id) ||
			!["number", "string", "boolean"].includes(typeof value) ||
			/^(?:__proto__|constructor|prototype|api[_-]?key|secret|password|token|consentConfirmed)$/i.test(id)
		)
			throw new Error("INVALID_NODE_FIELD");
		values[id] = value;
	}
	if (!Value.Check(schema as TSchema, values)) throw new Error("INVALID_NODE_VALUES");
	const identity = (suffix: string) => createHash("sha256").update(key).update(suffix).digest("hex").slice(0, 32);
	const id = identity("node");
	const x = canvas.nodes.reduce((max, n) => Math.max(max, n.position.x + (n.width ?? 360) + 90), 100);
	const y = source?.position.y ?? 160;
	const customNode = {
		schemaVersion: 1,
		extensionId,
		nodeTypeId,
		title,
		baseType,
		ports,
		schema,
		values,
		...(source ? { migratedFrom: source.id } : {}),
		fallbackSnapshot: { capturedAt: new Date().toISOString(), summary: title, outputAssetId: null, outputText: null },
	};
	const nodeParams = { name: title, customNode };
	const payload = {
		id,
		type: baseType,
		x,
		y,
		width: 380,
		height: 360,
		params: nodeParams,
		status: "idle",
		execStatus: "idle",
		stale: false,
		currentOutputId: null,
		modelRef: null,
		groupId: null,
		stackId: null,
		output: null,
		prompt: "",
	};
	const node = {
		id,
		type: baseType,
		position: { x, y },
		width: payload.width,
		height: payload.height,
		data: { node: payload, params: nodeParams, status: "idle", execStatus: "idle" },
	};
	const edges: Edge[] = [];
	const used = new Set<string>();
	const skipped: string[] = [];
	for (const [targetHandle, binding] of Object.entries(place.inputs ?? {})) {
		const port = ports.inputs.find((item) => item.id === targetHandle);
		const sources = Array.isArray(binding) ? binding : [binding];
		if (
			!port ||
			!sources.length ||
			(!port.multiple && sources.length > 1) ||
			new Set(sources).size !== sources.length
		)
			throw new Error("INCOMPATIBLE_CUSTOM_PORT");
		for (const sourceId of sources) {
			const upstream = canvas.nodes.find((item) => item.id === sourceId);
			if (!upstream) throw new Error("CUSTOM_INPUT_MISSING");
			if (upstream.type !== port.type) throw new Error("INCOMPATIBLE_CUSTOM_PORT");
			edges.push({
				id: identity(JSON.stringify([targetHandle, sourceId])),
				source: sourceId,
				target: id,
				sourceHandle: "output",
				targetHandle,
			});
		}
		used.add(targetHandle);
	}
	for (const edge of canvas.edges) {
		if (!source || edge.target !== source.id || edge.data?.valid === false || edge.data?.edge?.valid === false)
			continue;
		const upstream = canvas.nodes.find((n) => n.id === edge.source);
		const matches = ports.inputs.filter(
			(p) =>
				p.type === upstream?.type && !Object.hasOwn(place.inputs ?? {}, p.id) && (p.multiple || !used.has(p.id)),
		);
		const port =
			matches.find((p) => p.id === (edge.targetHandle ?? edge.data?.edge?.targetPort)) ??
			(matches.length === 1 ? matches[0] : undefined);
		if (!port) {
			skipped.push(edge.id);
			continue;
		}
		used.add(port.id);
		edges.push({
			id: identity(`edge:${edge.id}`),
			source: edge.source,
			target: id,
			sourceHandle: edge.sourceHandle ?? edge.data?.edge?.sourcePort ?? "output",
			targetHandle: port.id,
		});
	}
	const moved: string[] = [];
	const existing = canvas.edges.map((edge) => {
		if (!source || !place.moveOutputs || edge.source !== source.id) return edge;
		if (
			edge.data?.valid === false ||
			edge.data?.edge?.valid === false ||
			(ports.outputs.length && !ports.outputs.some((port) => port.type === baseType))
		) {
			skipped.push(edge.id);
			return edge;
		}
		moved.push(edge.id);
		return { ...edge, source: id, sourceHandle: "output" };
	});
	return { node, edges, skipped, moved, existing };
}
