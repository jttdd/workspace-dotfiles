import {
	type CanonicalPrRef,
	canonicalPrKey,
	type DetectedPrLifecycleUpdate,
	extractPrsFromBashExecution,
	extractPrsFromToolResult,
	type PrSource,
	type ToolPrExtraction,
	parsePrUrl,
} from "./parser.ts";

export const CUSTOM_ENTRY_TYPE = "dotfiles.session-prs.v1";

export type PrState = "OPEN" | "DRAFT" | "MERGED" | "CLOSED" | "UNKNOWN";

export interface SessionPr {
	url: string;
	host: string;
	owner: string;
	repo: string;
	number: number;
	title?: string;
	state: PrState;
	createdAt: number;
	updatedAt: number;
	source: PrSource;
	agentId?: string;
}

export type PersistedPrEvent =
	| { op: "upsert"; pr: SessionPr }
	| { op: "remove"; url: string }
	| { op: "clear" }
	| { op: "visibility"; hidden: boolean };

export interface UpsertPrInput {
	ref: CanonicalPrRef;
	title?: string;
	state?: PrState;
	source: PrSource;
	agentId?: string;
	now: number;
}

export interface UpsertResult {
	changed: boolean;
	isNew: boolean;
	pr: SessionPr;
}

export interface RemoveResult {
	removed?: SessionPr;
	ambiguous?: SessionPr[];
}

export interface GhPrViewInfo {
	url?: string;
	title?: string;
	state: PrState;
}

/** Parse `gh pr view --json title,url,state,isDraft` stdout into normalized PR metadata. */
export function parseGhPrViewJson(stdout: string): GhPrViewInfo | undefined {
	try {
		const parsed = JSON.parse(stdout) as {
			title?: unknown;
			url?: unknown;
			state?: unknown;
			isDraft?: unknown;
		};
		if (!parsed || typeof parsed !== "object") return undefined;

		const rawState = typeof parsed.state === "string" ? parsed.state.toUpperCase() : "";
		const isDraft = parsed.isDraft === true;
		let state: PrState = "UNKNOWN";
		if (rawState === "MERGED") state = "MERGED";
		else if (rawState === "CLOSED") state = "CLOSED";
		else if (rawState === "OPEN") state = isDraft ? "DRAFT" : "OPEN";

		const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined;
		const url = typeof parsed.url === "string" ? parsePrUrl(parsed.url)?.url : undefined;
		return { url, title, state };
	} catch {
		return undefined;
	}
}

/** Pure in-memory store for PRs generated during a single omp session branch. */
export class SessionPrStore {
	#prs = new Map<string, SessionPr>();
	#hidden = false;

	/** Return all tracked PRs in creation order. */
	list(): SessionPr[] {
		return [...this.#prs.values()].sort((a, b) => a.createdAt - b.createdAt || a.number - b.number);
	}

	/** Look up a tracked PR by URL. */
	get(url: string): SessionPr | undefined {
		return this.#prs.get(canonicalPrKey(url));
	}

	/** Return true if a PR URL is currently tracked. */
	has(url: string): boolean {
		return this.#prs.has(canonicalPrKey(url));
	}

	/** Return whether the editor widget is currently hidden. */
	isHidden(): boolean {
		return this.#hidden;
	}

	/** Toggle widget visibility; returns true when the value changed. */
	setHidden(hidden: boolean): boolean {
		if (this.#hidden === hidden) return false;
		this.#hidden = hidden;
		return true;
	}

	/** Insert or merge a PR while preserving first-seen creation order and non-empty metadata. */
	upsert(input: UpsertPrInput): UpsertResult {
		const key = canonicalPrKey(input.ref.url);
		const existing = this.#prs.get(key);
		const incomingTitle = normalizeTitle(input.title);
		const incomingState = input.state ?? "UNKNOWN";

		if (!existing) {
			const pr: SessionPr = {
				url: input.ref.url,
				host: input.ref.host,
				owner: input.ref.owner,
				repo: input.ref.repo,
				number: input.ref.number,
				title: incomingTitle,
				state: incomingState,
				createdAt: input.now,
				updatedAt: input.now,
				source: input.source,
				agentId: input.agentId,
			};
			this.#prs.set(key, pr);
			return { changed: true, isNew: true, pr };
		}

		const nextTitle = incomingTitle ?? existing.title;
		const nextState = incomingState !== "UNKNOWN" ? incomingState : existing.state;
		const nextAgentId = existing.agentId ?? input.agentId;
		const changed = nextTitle !== existing.title || nextState !== existing.state || nextAgentId !== existing.agentId;

		if (!changed) {
			return { changed: false, isNew: false, pr: existing };
		}

		const updated: SessionPr = {
			...existing,
			title: nextTitle,
			state: nextState,
			agentId: nextAgentId,
			updatedAt: Math.max(existing.updatedAt, input.now),
		};
		this.#prs.set(key, updated);
		return { changed: true, isNew: false, pr: updated };
	}

	/** Apply a lifecycle command update (edit/merge/close/reopen/ready) to an already-tracked PR. */
	applyLifecycleUpdate(update: DetectedPrLifecycleUpdate, now: number): SessionPr | undefined {
		const match = this.#resolveTarget(update.ref?.url, update.prNumber);
		if (!match) return undefined;

		const nextTitle = normalizeTitle(update.title) ?? match.title;
		const nextState = update.state ?? match.state;
		if (nextTitle === match.title && nextState === match.state) return undefined;

		const updated: SessionPr = {
			...match,
			title: nextTitle,
			state: nextState,
			updatedAt: Math.max(match.updatedAt, now),
		};
		this.#prs.set(canonicalPrKey(match.url), updated);
		return updated;
	}

	/** Remove a PR by canonical URL, `#number`, or bare PR number. */
	remove(target: string): RemoveResult {
		const trimmed = target.trim();
		const parsedUrl = parsePrUrl(trimmed);
		if (parsedUrl) {
			const key = canonicalPrKey(parsedUrl.url);
			const existing = this.#prs.get(key);
			if (!existing) return {};
			this.#prs.delete(key);
			return { removed: existing };
		}

		const numMatch = /^#?(\d+)$/.exec(trimmed);
		if (!numMatch) return {};
		const num = Number.parseInt(numMatch[1], 10);
		const matches = this.list().filter(pr => pr.number === num);
		if (matches.length === 0) return {};
		if (matches.length > 1) return { ambiguous: matches };

		const only = matches[0];
		this.#prs.delete(canonicalPrKey(only.url));
		return { removed: only };
	}

	/** Remove all tracked PRs. Returns true if the store was non-empty. */
	clear(): boolean {
		if (this.#prs.size === 0) return false;
		this.#prs.clear();
		return true;
	}

	/**
	 * Rebuild state from `ctx.sessionManager.getBranch()` entries in chronological order.
	 *
	 * Historical `toolResult` and `bashExecution` entries backfill PRs created before this
	 * extension was enabled, while later persisted `custom` entries (upserts, removals, clears)
	 * win in exact timeline order.
	 */
	rebuildFromBranch(entries: readonly unknown[]): void {
		this.#prs.clear();
		this.#hidden = false;

		const toolCalls = new Map<string, { toolName: string; input?: Record<string, unknown> }>();

		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx];
			if (!entry || typeof entry !== "object") continue;
			const rec = entry as Record<string, unknown>;
			const entryTime = parseTimestamp(rec.timestamp, idx + 1);

			if (rec.type === "custom" && rec.customType === CUSTOM_ENTRY_TYPE) {
				this.#applyPersistedEvent(rec.data, entryTime);
				continue;
			}

			if (rec.type !== "message" || !rec.message || typeof rec.message !== "object") continue;
			const msg = rec.message as Record<string, unknown>;
			const msgTime = parseTimestamp(msg.timestamp, entryTime);

			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (!block || typeof block !== "object") continue;
					const b = block as Record<string, unknown>;
					if (b.type !== "toolCall") continue;
					const id = typeof b.id === "string" ? b.id : typeof b.toolCallId === "string" ? b.toolCallId : undefined;
					const name = typeof b.name === "string" ? b.name : typeof b.toolName === "string" ? b.toolName : undefined;
					const rawInput =
						b.arguments && typeof b.arguments === "object"
							? (b.arguments as Record<string, unknown>)
							: b.input && typeof b.input === "object"
								? (b.input as Record<string, unknown>)
								: undefined;
					if (id && name) toolCalls.set(id, { toolName: name, input: rawInput });
				}
				continue;
			}

			if (msg.role === "toolResult") {
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const call = toolCalls.get(callId);
				const toolName = typeof msg.toolName === "string" ? msg.toolName : call?.toolName;
				if (!toolName) continue;

				const extracted = extractPrsFromToolResult(
					toolName,
					call?.input,
					msg.content,
					msg.isError === true,
					msg.details,
				);
				this.#applyExtraction(extracted, msgTime);
				continue;
			}

			if (msg.role === "bashExecution") {
				const command = typeof msg.command === "string" ? msg.command : "";
				const output = typeof msg.output === "string" ? msg.output : "";
				const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
				const cancelled = msg.cancelled === true;
				const extracted = extractPrsFromBashExecution(command, output, exitCode, cancelled);
				this.#applyExtraction(extracted, msgTime);
			}
		}
	}

	#applyExtraction(extracted: ToolPrExtraction, now: number): void {
		for (const item of extracted.created) {
			this.upsert({
				ref: item.ref,
				title: item.title,
				state: item.isDraft ? "DRAFT" : "OPEN",
				source: item.source,
				now,
			});
		}
		for (const update of extracted.updates) {
			this.applyLifecycleUpdate(update, now);
		}
	}

	#applyPersistedEvent(data: unknown, fallbackNow: number): void {
		if (!data || typeof data !== "object") return;
		const evt = data as Partial<PersistedPrEvent>;

		switch (evt.op) {
			case "upsert": {
				const pr = evt.pr;
				if (!pr || typeof pr !== "object" || typeof pr.url !== "string") return;
				const ref = parsePrUrl(pr.url);
				if (!ref) return;
				const key = canonicalPrKey(ref.url);
				const existing = this.#prs.get(key);
				const createdAt =
					typeof pr.createdAt === "number" && Number.isFinite(pr.createdAt)
						? existing
							? Math.min(existing.createdAt, pr.createdAt)
							: pr.createdAt
						: existing?.createdAt ?? fallbackNow;
				const updatedAt =
					typeof pr.updatedAt === "number" && Number.isFinite(pr.updatedAt) ? pr.updatedAt : fallbackNow;
				const state = isValidPrState(pr.state) ? pr.state : existing?.state ?? "UNKNOWN";
				const title = normalizeTitle(pr.title) ?? existing?.title;
				const source = isValidPrSource(pr.source) ? pr.source : existing?.source ?? "bash";
				this.#prs.set(key, {
					url: ref.url,
					host: ref.host,
					owner: ref.owner,
					repo: ref.repo,
					number: ref.number,
					title,
					state,
					createdAt,
					updatedAt,
					source,
					agentId: typeof pr.agentId === "string" ? pr.agentId : existing?.agentId,
				});
				break;
			}
			case "remove":
				if (typeof evt.url === "string") {
					this.#prs.delete(canonicalPrKey(evt.url));
				}
				break;
			case "clear":
				this.#prs.clear();
				break;
			case "visibility":
				if (typeof evt.hidden === "boolean") {
					this.#hidden = evt.hidden;
				}
				break;
		}
	}

	#resolveTarget(url: string | undefined, prNumber: number | undefined): SessionPr | undefined {
		if (url) {
			const exact = this.#prs.get(canonicalPrKey(url));
			if (exact) return exact;
		}
		if (prNumber !== undefined) {
			const matches = this.list().filter(pr => pr.number === prNumber);
			if (matches.length === 1) return matches[0];
		}
		return undefined;
	}
}

function normalizeTitle(title: unknown): string | undefined {
	if (typeof title !== "string") return undefined;
	const singleLine = title.replace(/\s+/g, " ").trim();
	return singleLine || undefined;
}

function parseTimestamp(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

function isValidPrState(value: unknown): value is PrState {
	return value === "OPEN" || value === "DRAFT" || value === "MERGED" || value === "CLOSED" || value === "UNKNOWN";
}

function isValidPrSource(value: unknown): value is PrSource {
	return (
		value === "bash" ||
		value === "github" ||
		value === "user_bash" ||
		value === "subagent" ||
		value === "manual"
	);
}
