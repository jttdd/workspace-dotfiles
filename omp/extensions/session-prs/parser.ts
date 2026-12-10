export type PrSource = "bash" | "github" | "user_bash" | "subagent" | "manual";

export interface CanonicalPrRef {
	url: string;
	host: string;
	owner: string;
	repo: string;
	number: number;
}

export interface DetectedPrCreation {
	ref: CanonicalPrRef;
	title?: string;
	isDraft?: boolean;
	source: PrSource;
}

export interface DetectedPrLifecycleUpdate {
	ref?: CanonicalPrRef;
	prNumber?: number;
	title?: string;
	state?: "OPEN" | "DRAFT" | "MERGED" | "CLOSED";
}

export interface ToolPrExtraction {
	created: DetectedPrCreation[];
	updates: DetectedPrLifecycleUpdate[];
}

export type ParsedGhCommand =
	| { kind: "create"; title?: string; isDraft: boolean }
	| { kind: "edit"; title?: string; targetUrl?: string; targetNumber?: number }
	| { kind: "merge"; targetUrl?: string; targetNumber?: number }
	| { kind: "close"; targetUrl?: string; targetNumber?: number }
	| { kind: "reopen"; targetUrl?: string; targetNumber?: number }
	| { kind: "ready"; isDraft: boolean; targetUrl?: string; targetNumber?: number };

const PR_URL_EXACT_RE =
	/^https?:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*|\?.*|#.*)?$/;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const URL_SCAN_RE = /https?:\/\/[^\s<>()"'`\x00-\x1f\x7f]+/g;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS: Record<string, true> = {
	env: true,
	command: true,
	sudo: true,
	time: true,
	nohup: true,
	nice: true,
};
const GH_CREATE_VALUE_FLAGS: Record<string, true> = {
	"-a": true,
	"--assignee": true,
	"-B": true,
	"--base": true,
	"-b": true,
	"--body": true,
	"-F": true,
	"--body-file": true,
	"-H": true,
	"--head": true,
	"-l": true,
	"--label": true,
	"-m": true,
	"--milestone": true,
	"-p": true,
	"--project": true,
	"-R": true,
	"--repo": true,
	"-r": true,
	"--reviewer": true,
	"-T": true,
	"--template": true,
};
const GH_LIFECYCLE_VALUE_FLAGS: Record<string, true> = {
	"--add-assignee": true,
	"--add-label": true,
	"--add-project": true,
	"--add-reviewer": true,
	"--author-email": true,
	"-B": true,
	"--base": true,
	"-b": true,
	"--body": true,
	"-F": true,
	"--body-file": true,
	"-c": true,
	"--comment": true,
	"--match-head-commit": true,
	"-m": true,
	"--milestone": true,
	"-R": true,
	"--repo": true,
	"--remove-assignee": true,
	"--remove-label": true,
	"--remove-project": true,
	"--remove-reviewer": true,
	"--subject": true,
};

/** Return a case-insensitive deduplication key for a GitHub PR URL. */
export function canonicalPrKey(url: string): string {
	const parsed = parsePrUrl(url);
	if (parsed) {
		return `https://${parsed.host}/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}/pull/${parsed.number}`;
	}
	return url.trim().toLowerCase();
}

/** Parse and canonicalize a GitHub (or GitHub Enterprise) pull request URL. */
export function parsePrUrl(raw: string): CanonicalPrRef | undefined {
	let cleaned = raw.trim().replace(/^[<("'`[\s]+/, "");
	cleaned = cleaned.replace(/[.,;:!?)\]}>"'`]+$/, "");
	const match = PR_URL_EXACT_RE.exec(cleaned);
	if (!match) return undefined;

	const host = match[1].toLowerCase();
	const owner = match[2];
	const repo = match[3];
	const number = Number.parseInt(match[4], 10);
	if (!Number.isSafeInteger(number) || number <= 0) return undefined;

	return {
		url: `https://${host}/${owner}/${repo}/pull/${number}`,
		host,
		owner,
		repo,
		number,
	};
}

/** Extract all unique canonical GitHub PR URLs from arbitrary text in first-seen order. */
export function extractPrUrls(text: string): CanonicalPrRef[] {
	const results: CanonicalPrRef[] = [];
	const seen = new Set<string>();
	const cleanedText = text.replace(ANSI_ESCAPE_RE, " ");
	for (const match of cleanedText.matchAll(URL_SCAN_RE)) {
		const ref = parsePrUrl(match[0]);
		if (!ref) continue;
		const key = canonicalPrKey(ref.url);
		if (seen.has(key)) continue;
		seen.add(key);
		results.push(ref);
	}
	return results;
}

/** Flatten tool result content (string or content-block array) into plain text. */
export function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			parts.push(block);
		} else if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

/** Extract PR creations and lifecycle updates from a completed tool result. */
export function extractPrsFromToolResult(
	toolName: string,
	input: Record<string, unknown> | undefined,
	content: unknown,
	isError: boolean,
	details?: unknown,
	sourceOverride?: PrSource,
): ToolPrExtraction {
	if (isError) return { created: [], updates: [] };

	const outputText = extractTextFromContent(content);

	if (toolName === "bash") {
		const command = typeof input?.command === "string" ? input.command : "";
		return extractPrsFromShellCommand(command, outputText, sourceOverride ?? "bash");
	}

	if (toolName === "github") {
		return extractPrsFromGithubTool(input, outputText, details, sourceOverride ?? "github");
	}

	return { created: [], updates: [] };
}

/** Extract PR creations and lifecycle updates from a standalone `!` bash execution. */
export function extractPrsFromBashExecution(
	command: string,
	output: string,
	exitCode?: number,
	cancelled?: boolean,
): ToolPrExtraction {
	if (cancelled || (exitCode !== undefined && exitCode !== 0)) {
		return { created: [], updates: [] };
	}
	return extractPrsFromShellCommand(command, output, "user_bash");
}

/** Parse chained shell segments for `gh pr create|edit|merge|close|reopen|ready` and `gh api` PR creation. */
export function parseGhPrCommand(command: string): ParsedGhCommand[] {
	const results: ParsedGhCommand[] = [];
	for (const segment of splitShellSegments(command)) {
		const tokens = tokenizeShellWords(segment);
		const parsed = parseGhSegment(tokens);
		if (parsed) results.push(parsed);
	}
	return results;
}

function extractPrsFromShellCommand(command: string, outputText: string, source: PrSource): ToolPrExtraction {
	const commands = parseGhPrCommand(command);
	if (commands.length === 0) return { created: [], updates: [] };

	const urls = extractPrUrls(outputText);
	const creates = commands.filter((c): c is Extract<ParsedGhCommand, { kind: "create" }> => c.kind === "create");
	const created: DetectedPrCreation[] = [];

	if (creates.length > 0 && urls.length > 0) {
		const exactPair = creates.length === urls.length;
		for (let i = 0; i < urls.length; i++) {
			const hint = exactPair ? creates[i] : creates.length === 1 ? creates[0] : undefined;
			created.push({
				ref: urls[i],
				// Only attach an optimistic title when URL-to-command pairing is unambiguous;
				// gh pr view fills in exact titles asynchronously for multi-PR output.
				title: exactPair ? hint?.title : undefined,
				isDraft: hint?.isDraft,
				source,
			});
		}
	}

	const updates: DetectedPrLifecycleUpdate[] = [];
	for (const cmd of commands) {
		if (cmd.kind === "create") continue;
		let ref: CanonicalPrRef | undefined;
		if (cmd.targetUrl) {
			ref = parsePrUrl(cmd.targetUrl);
		} else if (cmd.targetNumber !== undefined) {
			// Match only a URL for the explicitly targeted PR number; never borrow an unrelated PR URL from stdout.
			ref = urls.find(u => u.number === cmd.targetNumber);
		} else if (urls.length === 1) {
			ref = urls[0];
		}
		const prNumber = ref?.number ?? cmd.targetNumber;
		if (!ref && prNumber === undefined) continue;

		switch (cmd.kind) {
			case "edit":
				updates.push({ ref, prNumber, title: cmd.title });
				break;
			case "merge":
				updates.push({ ref, prNumber, state: "MERGED" });
				break;
			case "close":
				updates.push({ ref, prNumber, state: "CLOSED" });
				break;
			case "reopen":
				updates.push({ ref, prNumber, state: "OPEN" });
				break;
			case "ready":
				updates.push({ ref, prNumber, state: cmd.isDraft ? "DRAFT" : "OPEN" });
				break;
		}
	}

	return { created, updates };
}

function extractPrsFromGithubTool(
	input: Record<string, unknown> | undefined,
	outputText: string,
	details: unknown,
	source: PrSource,
): ToolPrExtraction {
	if (input?.op !== "pr_create") return { created: [], updates: [] };

	const urls: CanonicalPrRef[] = [];
	const seen = new Set<string>();

	const detailUrl =
		details && typeof details === "object" && "sourceUrl" in details && typeof details.sourceUrl === "string"
			? parsePrUrl(details.sourceUrl)
			: undefined;
	if (detailUrl) {
		seen.add(canonicalPrKey(detailUrl.url));
		urls.push(detailUrl);
	}
	for (const ref of extractPrUrls(outputText)) {
		const key = canonicalPrKey(ref.url);
		if (!seen.has(key)) {
			seen.add(key);
			urls.push(ref);
		}
	}

	if (urls.length === 0) return { created: [], updates: [] };

	const inputTitle = typeof input.title === "string" && input.title.trim() ? input.title.trim() : undefined;
	const headingTitle = extractCreatedPrHeadingTitle(outputText);
	const title = inputTitle ?? headingTitle;
	const isDraft =
		typeof input.draft === "boolean"
			? input.draft
			: /\bdraft\s*:\s*(?:true|yes)\b/i.test(outputText) || /\(draft\)/i.test(outputText);

	return {
		created: urls.map(ref => ({ ref, title, isDraft, source })),
		updates: [],
	};
}

function extractCreatedPrHeadingTitle(outputText: string): string | undefined {
	const match = /^#\s+Created Pull Request(?:\s+#\d+)?\s*[:—-]\s*(.+)$/m.exec(outputText);
	const title = match?.[1]?.trim();
	return title || undefined;
}

function parseGhSegment(tokens: string[]): ParsedGhCommand | undefined {
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if (token === "(" || token === "{" || ENV_ASSIGN_RE.test(token)) {
			i++;
			continue;
		}
		if (Object.hasOwn(SHELL_WRAPPERS, token)) {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) i++;
			continue;
		}
		break;
	}

	if (i >= tokens.length) return undefined;
	const bin = tokens[i];
	const baseName = bin.includes("/") ? bin.slice(bin.lastIndexOf("/") + 1) : bin;
	if (baseName !== "gh") return undefined;
	i++;

	const subcommand = tokens[i];
	if (subcommand === "pr") {
		return parseGhPrSubcommand(tokens.slice(i + 1));
	}
	if (subcommand === "api") {
		return parseGhApiCreate(tokens.slice(i + 1));
	}
	return undefined;
}

function parseGhPrSubcommand(args: string[]): ParsedGhCommand | undefined {
	const action = args[0];
	if (!action) return undefined;
	const rest = args.slice(1);

	if (action === "create") {
		let title: string | undefined;
		let isDraft = false;

		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i];
			if (tok === "--") break;
			if (tok === "-t" || tok === "--title") {
				if (i + 1 < rest.length) {
					title = rest[++i].trim() || undefined;
				}
			} else if (tok.startsWith("--title=")) {
				title = tok.slice("--title=".length).trim() || undefined;
			} else if (tok.startsWith("-t=")) {
				title = tok.slice("-t=".length).trim() || undefined;
			} else if (tok === "-d" || tok === "--draft") {
				isDraft = true;
			} else if (Object.hasOwn(GH_CREATE_VALUE_FLAGS, tok)) {
				i++;
			}
		}

		return { kind: "create", title, isDraft };
	}

	if (action === "edit" || action === "merge" || action === "close" || action === "reopen" || action === "ready") {
		let title: string | undefined;
		let isDraft = false;
		let targetUrl: string | undefined;
		let targetNumber: number | undefined;

		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i];
			if (tok === "--") {
				if (i + 1 < rest.length) {
					({ targetUrl, targetNumber } = parsePrTarget(rest[i + 1]));
				}
				break;
			}
			if (action === "edit" && (tok === "-t" || tok === "--title")) {
				if (i + 1 < rest.length) {
					title = rest[++i].trim() || undefined;
				}
			} else if (action === "edit" && tok.startsWith("--title=")) {
				title = tok.slice("--title=".length).trim() || undefined;
			} else if (action === "edit" && tok.startsWith("-t=")) {
				title = tok.slice("-t=".length).trim() || undefined;
			} else if (action === "ready" && tok === "--undo") {
				isDraft = true;
			} else if (Object.hasOwn(GH_LIFECYCLE_VALUE_FLAGS, tok)) {
				i++;
			} else if (!tok.startsWith("-") && targetUrl === undefined && targetNumber === undefined) {
				({ targetUrl, targetNumber } = parsePrTarget(tok));
			}
		}

		if (action === "edit") return { kind: "edit", title, targetUrl, targetNumber };
		if (action === "ready") return { kind: "ready", isDraft, targetUrl, targetNumber };
		return { kind: action, targetUrl, targetNumber };
	}

	return undefined;
}

function parseGhApiCreate(args: string[]): ParsedGhCommand | undefined {
	let isPullsEndpoint = false;
	let explicitMethod: string | undefined;
	let hasBodyFields = false;
	let title: string | undefined;
	let isDraft = false;

	for (let i = 0; i < args.length; i++) {
		const tok = args[i];
		if (tok === "-X" || tok === "--method") {
			if (i + 1 < args.length) explicitMethod = args[++i].toUpperCase();
		} else if (tok.startsWith("--method=")) {
			explicitMethod = tok.slice("--method=".length).toUpperCase();
		} else if (tok === "-f" || tok === "-F" || tok === "--raw-field" || tok === "--field") {
			hasBodyFields = true;
			if (i + 1 < args.length) {
				const field = args[++i];
				if (field.startsWith("title=")) title = field.slice("title=".length).trim() || undefined;
				if (field === "draft=true") isDraft = true;
			}
		} else if (tok === "--input") {
			hasBodyFields = true;
			i++;
		} else if (tok === "-H" || tok === "--header" || tok === "--hostname" || tok === "-q" || tok === "--jq") {
			i++;
		} else if (!tok.startsWith("-")) {
			if (/^\/?repos\/[^/\s]+\/[^/\s]+\/pulls\/?$/.test(tok)) {
				isPullsEndpoint = true;
			}
		}
	}

	const isPost = explicitMethod === "POST" || (explicitMethod === undefined && hasBodyFields);
	if (!isPullsEndpoint || !isPost) return undefined;
	return { kind: "create", title, isDraft };
}

function parsePrTarget(token: string): { targetUrl?: string; targetNumber?: number } {
	const urlRef = parsePrUrl(token);
	if (urlRef) return { targetUrl: urlRef.url, targetNumber: urlRef.number };
	const numMatch = /^#?(\d+)$/.exec(token.trim());
	if (numMatch) {
		const n = Number.parseInt(numMatch[1], 10);
		if (Number.isSafeInteger(n) && n > 0) return { targetNumber: n };
	}
	return {};
}

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			const skip = lineContinuationLength(command, i);
			if (skip > 0) {
				i += skip;
				continue;
			}
			current += ch;
			escaped = true;
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\n" || ch === ";") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i++;
			continue;
		}
		if (ch === "|") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}

	if (current.trim()) segments.push(current.trim());
	return segments;
}

function tokenizeShellWords(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (escaped) {
			current += ch;
			inToken = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			inToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\") {
				const skip = lineContinuationLength(segment, i);
				if (skip > 0) {
					i += skip;
					continue;
				}
				if (i + 1 < segment.length && ['"', "\\", "$", "`"].includes(segment[i + 1])) {
					current += segment[++i];
				} else {
					current += ch;
				}
			} else {
				current += ch;
			}
			inToken = true;
			continue;
		}
		if (ch === "\\") {
			const skip = lineContinuationLength(segment, i);
			if (skip > 0) {
				i += skip;
				continue;
			}
			escaped = true;
			inToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		current += ch;
		inToken = true;
	}

	if (inToken) tokens.push(current);
	return tokens;
}

function lineContinuationLength(text: string, backslashIndex: number): number {
	if (text[backslashIndex + 1] === "\n") return 1;
	if (text[backslashIndex + 1] === "\r" && text[backslashIndex + 2] === "\n") return 2;
	return 0;
}
