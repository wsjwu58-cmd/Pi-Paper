import { createHash } from "node:crypto";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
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
interface Placement {
	nodeTypeId: string;
	sourceNodeId?: string;
	moveOutputs?: boolean;
	values?: Record<string, string | number | boolean>;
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
	for (const edge of canvas.edges) {
		if (!source || edge.target !== source.id || edge.data?.valid === false || edge.data?.edge?.valid === false)
			continue;
		const upstream = canvas.nodes.find((n) => n.id === edge.source);
		const matches = ports.inputs.filter((p) => p.type === upstream?.type && (p.multiple || !used.has(p.id)));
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
