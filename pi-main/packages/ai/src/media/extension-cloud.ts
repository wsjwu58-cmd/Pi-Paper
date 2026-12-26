import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { OfficialGenerationInput, OfficialGenerationOptions } from "./types.ts";

type Dict = Record<string, unknown>;
const record = (value: unknown): value is Dict => !!value && typeof value === "object" && !Array.isArray(value);
const forbidden =
	/^(?:__proto__|prototype|constructor|api[_-]?key|authorization|cookie|password|secret|(?:access[_-]?|refresh[_-]?)?token|credentials?)$/i;

function check(value: unknown, message: string): asserts value {
	if (!value) throw Object.assign(new Error(message), { code: "CLOUD_INPUT_INVALID" });
}

function keys(value: unknown, names: string[]): asserts value is Dict {
	check(record(value) && Object.keys(value).every((k) => names.includes(k)), "云服务声明包含未知字段。");
}

function pathField(value: unknown): asserts value is string {
	check(
		typeof value === "string" &&
			/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+){0,9}$/.test(value) &&
			!value.split(".").some((k) => forbidden.test(k)),
		"请使用点分隔的 JSON 字段路径。",
	);
}

function route(value: unknown): asserts value is string {
	check(
		typeof value === "string" &&
			value.length <= 512 &&
			/^\/[a-zA-Z0-9_-][a-zA-Z0-9_./:-]*$/.test(value) &&
			!value.split("/").some((part) => part === "." || part === ".."),
		"云服务接口必须使用固定的站内路径。",
	);
}

function mapBody(value: unknown, bind: (slot: string) => unknown, depth = 0): unknown {
	check(depth <= 10, "云服务请求嵌套过深。");
	if (Array.isArray(value)) return value.map((v) => mapBody(v, bind, depth + 1));
	if (record(value))
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => {
				check(!forbidden.test(k), "禁止在请求模板内声明密钥或鉴权字段。");
				return [k, mapBody(v, bind, depth + 1)];
			}),
		);
	if (typeof value !== "string" || !value.startsWith("$")) return value;
	check(
		/^\$(prompt|model|image|audio|field\.[a-zA-Z][a-zA-Z0-9_]{0,63})$/.test(value) && !forbidden.test(value.slice(7)),
		"不支持的云服务占位符。",
	);
	return bind(value);
}

function statuses(v: unknown): asserts v is string[] {
	check(Array.isArray(v) && v.length && v.every((s) => typeof s === "string" && s.trim()), "请声明任务终态。");
}

// The extension supplies data only. Revalidate in Main and the generation worker.
export function cloudDeclaration(raw: unknown) {
	keys(raw, [
		"extensionId",
		"id",
		"title",
		"description",
		"origin",
		"auth",
		"modality",
		"model",
		"path",
		"body",
		"urlPath",
		"poll",
	]);
	check(JSON.stringify(raw).length <= 32768, "云服务声明过大。");
	const { id, title, origin, auth, modality, model, path, body, urlPath, poll } = raw;
	check(
		typeof id === "string" &&
			/^[a-z0-9-]{1,64}$/.test(id) &&
			typeof title === "string" &&
			title.trim() &&
			title.length <= 80 &&
			typeof model === "string" &&
			/^[a-zA-Z0-9_/.:_-]{1,128}$/.test(model),
		"请检查云服务标识、名称、模型名。",
	);
	check(
		typeof origin === "string" &&
			/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin) &&
			!/\.(localhost|internal|local)$/.test(origin) &&
			new URL(origin).origin === origin,
		"请使用固定的公网 HTTPS 域名。",
	);
	check(auth === "bearer" || auth === "x-api-key" || auth === "api-key", "不支持此鉴权方式。");
	check(modality === "video" || modality === "image" || modality === "audio", "不支持此媒体类型。");
	route(path);
	pathField(urlPath);
	check(record(body), "请声明 JSON 请求体。");
	const slots = new Set<string>();
	mapBody(body, (slot) => slots.add(slot));
	check(slots.has("$prompt"), "请声明 $prompt 输入。");
	let query: { idPath: string; path: string; statusPath: string; success: string[]; failure: string[] } | undefined;
	if (poll !== undefined) {
		keys(poll, ["idPath", "path", "statusPath", "success", "failure"]);
		const { idPath, path: queryPath, statusPath, success, failure } = poll;
		pathField(idPath);
		pathField(statusPath);
		check(typeof queryPath === "string" && queryPath.includes("{id}"), "轮询路径缺少 {id}。");
		route(queryPath.replace("{id}", "task"));
		statuses(success);
		statuses(failure);
		check(!success.some((s) => failure.includes(s)), "任务成功和失败状态不能重叠。");
		query = { idPath, path: queryPath, statusPath, success, failure };
	}
	return { id, title, origin, auth, modality, model, path, body, urlPath, poll: query, slots: [...slots] };
}

export function cloudBinding(raw: unknown, projectId: string, extensionId: string) {
	const service = cloudDeclaration(raw);
	const hash = createHash("sha256")
		.update(JSON.stringify([projectId, extensionId, service]))
		.digest("hex")
		.slice(0, 32);
	const providerId = `plugin-${hash}`;
	const inputModes = ["text", ...["image", "audio"].filter((kind) => service.slots.includes(`$${kind}`))];
	return {
		provider: {
			id: providerId,
			name: service.title,
			baseUrl: service.origin,
			providerType: "cloud",
			modalities: [service.modality],
			configurable: true,
			connectionTest: { kind: "format-only" },
			credentialFields: [{ name: "apiKey", label: "API Key", required: true, secret: true }],
		},
		model: {
			id: `model-${hash}`,
			name: service.title,
			displayName: service.title,
			modelType: service.modality,
			providerId,
			apiModelId: service.model,
			implemented: true,
			route: "extension-cloud",
			inputModes,
			defaults: {},
			constraints: {
				maximumOutputs: 1,
				cloudFields: service.slots.filter((s) => s.startsWith("$field.")).map((s) => s.slice(7)),
			},
		},
	};
}

function field(value: unknown, path: string) {
	let item = value;
	for (const key of path.split(".")) {
		if (!item || typeof item !== "object" || !Object.hasOwn(item, key)) return undefined;
		item = (item as Dict)[key];
	}
	return item;
}

type RequestJson = (url: URL, headers: Record<string, string>, timeout: number, body?: string) => Promise<unknown>;

export async function executeCloudGeneration(
	raw: unknown,
	input: OfficialGenerationInput,
	options: OfficialGenerationOptions,
	request: RequestJson,
) {
	const spec = cloudDeclaration(raw);
	const key = options.apiKey;
	check(
		key && spec.origin === options.baseUrl && spec.model === input.modelId && spec.modality === input.modality,
		"云服务绑定已变化，请重新配置。",
	);
	const headers = spec.auth === "bearer" ? { authorization: `Bearer ${key}` } : { [spec.auth]: key };
	const deadline = Date.now() + (options.timeoutMs ?? 180000);
	const call = async (route: string, body?: string) => {
		const remaining = deadline - Date.now();
		check(remaining > 0, "云服务等待超时，请核实任务状态，不要重复提交。");
		return request(new URL(route, spec.origin), headers, remaining, body);
	};
	const safeId = (v: unknown): v is string =>
		typeof v === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(v) && !v.includes(key);
	let result: unknown;
	let id = input.remoteTaskId;
	if (!id) {
		const body = mapBody(spec.body, (slot) => {
			if (slot === "$prompt") return input.prompt;
			if (slot === "$model") return spec.model;
			if (slot === "$image" || slot === "$audio") {
				const refs = input.references?.filter((ref) => ref.type === slot.slice(1));
				check(refs?.length === 1, "云服务要求对应类型的单个参考素材。");
				const ref = refs[0];
				check(ref.url?.startsWith("https://") || (ref.base64 && ref.mimeType), "缺少可用参考素材。");
				return ref.url ?? `data:${ref.mimeType};base64,${ref.base64}`;
			}
			const v = field(input.params?.fields, slot.slice(7));
			check(
				(typeof v === "string" && v.trim()) || typeof v === "number" || typeof v === "boolean",
				`请填写云服务参数 ${slot.slice(7)}`,
			);
			return v;
		});
		check(options.onSubmitting && (!spec.poll || options.onSubmitted), "缺少宿主任务账本。");
		await options.onSubmitting();
		result = await call(spec.path, JSON.stringify(body));
		if (spec.poll) {
			const remote = field(result, spec.poll.idPath);
			check(safeId(remote), "服务未返回有效任务编号，请先核实提交状态。");
			id = remote;
			await options.onSubmitted?.(remote);
		}
	}
	if (id) {
		check(spec.poll && safeId(id), "任务检查点无效。");
		for (;;) {
			result = await call(spec.poll.path.replace("{id}", id));
			const state = field(result, spec.poll.statusPath);
			check(typeof state === "string", "云服务未返回任务状态。");
			if (spec.poll.success.includes(state)) break;
			check(!spec.poll.failure.includes(state), "云服务生成失败，请在服务端查看任务详情。");
			await delay(Math.min(3000, Math.max(0, deadline - Date.now())), undefined, { signal: options.signal });
		}
	}
	const url = field(result, spec.urlPath);
	check(typeof url === "string" && url.startsWith("https://") && !url.includes(key), "未返回有效的 HTTPS 媒体地址。");
	return { outputs: [{ url }] };
}
