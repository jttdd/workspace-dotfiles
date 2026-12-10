import { describe, expect, test } from "bun:test";
import {
	canonicalPrKey,
	extractPrsFromBashExecution,
	extractPrsFromToolResult,
	extractPrUrls,
	parseGhPrCommand,
	parsePrUrl,
} from "./parser.ts";
import {
	defaultWidthOps,
	formatMarkdownList,
	formatOverlayLines,
	formatWidgetLines,
	parseOverlayKey,
	plainTheme,
} from "./render.ts";
import { CUSTOM_ENTRY_TYPE, parseGhPrViewJson, SessionPrStore } from "./store.ts";

describe("parsePrUrl & extractPrUrls", () => {
	test("canonicalizes github.com and GHE PR URLs and strips suffixes/punctuation", () => {
		expect(parsePrUrl("https://GitHub.com/DataDog/dd-source/pull/12345/files?w=1#diff-1")).toEqual({
			url: "https://github.com/DataDog/dd-source/pull/12345",
			host: "github.com",
			owner: "DataDog",
			repo: "dd-source",
			number: 12345,
		});

		expect(parsePrUrl("(https://github.internal.corp/org/my-repo/pull/77).")).toEqual({
			url: "https://github.internal.corp/org/my-repo/pull/77",
			host: "github.internal.corp",
			owner: "org",
			repo: "my-repo",
			number: 77,
		});

		expect(parsePrUrl("https://github.com/DataDog/dd-source/issues/12345")).toBeUndefined();
		expect(parsePrUrl("not-a-url")).toBeUndefined();
	});

	test("deduplicates URLs case-insensitively while preserving first-seen order", () => {
		const text = [
			"Created https://github.com/DataDog/repo-a/pull/10",
			"Duplicate https://github.com/datadog/repo-a/pull/10/commits",
			"Second https://github.com/DataDog/repo-b/pull/20",
		].join("\n");

		expect(extractPrUrls(text).map(r => r.url)).toEqual([
			"https://github.com/DataDog/repo-a/pull/10",
			"https://github.com/DataDog/repo-b/pull/20",
		]);
		expect(canonicalPrKey("https://github.com/DataDog/Repo/pull/1")).toBe(
			canonicalPrKey("https://GITHUB.COM/datadog/repo/pull/1"),
		);
	});
});

describe("parseGhPrCommand & extractPrsFromToolResult", () => {
	test("parses gh pr create with title, draft, env prefixes, and chained commands", () => {
		const cmd =
			'GH_HOST=github.com git push -u origin HEAD && gh pr create --draft --title "libstreaming: fix batch" --body "see https://github.com/a/b/pull/1"';
		const parsed = parseGhPrCommand(cmd);
		expect(parsed).toEqual([{ kind: "create", title: "libstreaming: fix batch", isDraft: true }]);

		const extracted = extractPrsFromToolResult(
			"bash",
			{ command: cmd },
			[{ type: "text", text: "https://github.com/DataDog/dd-source/pull/999\n" }],
			false,
		);
		expect(extracted.created).toHaveLength(1);
		expect(extracted.created[0]).toMatchObject({
			title: "libstreaming: fix batch",
			isDraft: true,
			source: "bash",
		});
		expect(extracted.created[0].ref.url).toBe("https://github.com/DataDog/dd-source/pull/999");
	});

	test("handles POSIX backslash-newline line continuations in chained gh pr create commands", () => {
		const cmd = [
			"cd /tmp/worktree && \\",
			"gh pr create --draft \\",
			"  --head jeff.lai/fix-branch \\",
			"  --base main \\",
			'  --title "streaming: keep half-open \\',
			'topics eligible" \\',
			'  --body "$(cat <<\'EOF\'\nbody\nEOF\n)"',
		].join("\n");
		expect(parseGhPrCommand(cmd)).toEqual([
			{ kind: "create", title: "streaming: keep half-open topics eligible", isDraft: true },
		]);

		const crlfCmd = 'cd /tmp && \\\r\ngh pr create --title "crlf ok"';
		expect(parseGhPrCommand(crlfCmd)).toEqual([{ kind: "create", title: "crlf ok", isDraft: false }]);

		// Single quotes keep backslash-newline literal; escaped backslash before newline still splits segments.
		const singleQuotedAndEscaped = "echo \\\\\ngh pr create --title 'keep\\\nliteral'";
		expect(parseGhPrCommand(singleQuotedAndEscaped)).toEqual([
			{ kind: "create", title: "keep\\\nliteral", isDraft: false },
		]);
	});

	test("pairs multiple gh pr create commands in a single shell invocation", () => {
		const cmd = 'gh pr create -t "PR one" --draft && gh pr create --title="PR two"';
		const output = "https://github.com/org/a/pull/1\nhttps://github.com/org/b/pull/2\n";
		const extracted = extractPrsFromToolResult("bash", { command: cmd }, output, false);
		expect(extracted.created.map(c => ({ url: c.ref.url, title: c.title, isDraft: c.isDraft }))).toEqual([
			{ url: "https://github.com/org/a/pull/1", title: "PR one", isDraft: true },
			{ url: "https://github.com/org/b/pull/2", title: "PR two", isDraft: false },
		]);
	});

	test("ignores gh pr view / list / checkout and failed commands", () => {
		const view = extractPrsFromToolResult(
			"bash",
			{ command: "gh pr view 42" },
			"https://github.com/org/repo/pull/42",
			false,
		);
		expect(view.created).toEqual([]);

		const errored = extractPrsFromToolResult(
			"bash",
			{ command: 'gh pr create --title "dup"' },
			'a pull request for branch "feat" already exists:\nhttps://github.com/org/repo/pull/42',
			true,
		);
		expect(errored.created).toEqual([]);
	});

	test("extracts github tool pr_create and standalone bashExecution", () => {
		const ghTool = extractPrsFromToolResult(
			"github",
			{ op: "pr_create", title: "Add feature", draft: true },
			"# Created Pull Request #55: Add feature\nURL: https://github.com/org/repo/pull/55",
			false,
			{ sourceUrl: "https://github.com/org/repo/pull/55" },
		);
		expect(ghTool.created).toHaveLength(1);
		expect(ghTool.created[0]).toMatchObject({
			title: "Add feature",
			isDraft: true,
			source: "github",
		});

		const userBang = extractPrsFromBashExecution(
			"gh pr create --fill --draft",
			"https://github.com/org/repo/pull/56\n",
			0,
			false,
		);
		expect(userBang.created).toHaveLength(1);
		expect(userBang.created[0]).toMatchObject({ isDraft: true, source: "user_bash" });

		const failedBang = extractPrsFromBashExecution(
			"gh pr create --fill",
			"https://github.com/org/repo/pull/56\n",
			1,
			false,
		);
		expect(failedBang.created).toEqual([]);
	});

	test("parses gh pr edit/merge/close/reopen/ready lifecycle updates", () => {
		const edit = extractPrsFromToolResult(
			"bash",
			{ command: 'gh pr edit 55 --title "Renamed title"' },
			"https://github.com/org/repo/pull/55",
			false,
		);
		expect(edit.updates).toEqual([
			{
				ref: parsePrUrl("https://github.com/org/repo/pull/55"),
				prNumber: 55,
				title: "Renamed title",
			},
		]);

		const readyUndo = extractPrsFromToolResult("bash", { command: "gh pr ready 55 --undo" }, "", false);
		expect(readyUndo.updates).toEqual([{ ref: undefined, prNumber: 55, state: "DRAFT" }]);

		const merge = extractPrsFromToolResult("bash", { command: "gh pr merge #55 --squash" }, "", false);
		expect(merge.updates).toEqual([{ ref: undefined, prNumber: 55, state: "MERGED" }]);
	});

	test("detects gh api POST to /repos/:owner/:repo/pulls", () => {
		const api = extractPrsFromToolResult(
			"bash",
			{ command: 'gh api /repos/org/repo/pulls -f title="API PR" -F draft=true' },
			'{"html_url": "https://github.com/org/repo/pull/88"}',
			false,
		);
		expect(api.created).toHaveLength(1);
		expect(api.created[0]).toMatchObject({ title: "API PR", isDraft: true });
		expect(api.created[0].ref.url).toBe("https://github.com/org/repo/pull/88");
	});
});

describe("SessionPrStore & branch replay", () => {
	test("deduplicates, preserves creation order, and merges richer metadata", () => {
		const store = new SessionPrStore();
		const pr1 = parsePrUrl("https://github.com/org/repo/pull/1")!;
		const pr2 = parsePrUrl("https://github.com/org/repo/pull/2")!;

		store.upsert({ ref: pr1, state: "DRAFT", source: "bash", now: 100 });
		store.upsert({ ref: pr2, title: "Second PR", state: "OPEN", source: "subagent", agentId: "w1", now: 200 });
		store.upsert({ ref: pr1, title: "First PR", state: "OPEN", source: "bash", now: 300 });

		expect(store.list().map(p => ({ n: p.number, title: p.title, state: p.state }))).toEqual([
			{ n: 1, title: "First PR", state: "OPEN" },
			{ n: 2, title: "Second PR", state: "OPEN" },
		]);
	});

	test("rebuilds from historical toolResult/bashExecution entries and respects later remove/clear/visibility", () => {
		const store = new SessionPrStore();
		const entries = [
			{
				type: "message",
				timestamp: "2026-01-01T00:00:01Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc1",
							name: "bash",
							arguments: { command: 'gh pr create --draft -t "Historical PR"' },
						},
					],
				},
			},
			{
				type: "message",
				timestamp: "2026-01-01T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					content: [{ type: "text", text: "https://github.com/org/repo/pull/101" }],
					isError: false,
				},
			},
			{
				type: "message",
				timestamp: "2026-01-01T00:00:03Z",
				message: {
					role: "bashExecution",
					command: 'gh pr create -t "Bang PR"',
					output: "https://github.com/org/repo/pull/102",
					exitCode: 0,
				},
			},
			{
				type: "custom",
				timestamp: "2026-01-01T00:00:04Z",
				customType: CUSTOM_ENTRY_TYPE,
				data: {
					op: "upsert",
					pr: {
						url: "https://github.com/org/repo/pull/101",
						host: "github.com",
						owner: "org",
						repo: "repo",
						number: 101,
						title: "Enriched Historical PR",
						state: "OPEN",
						createdAt: 1,
						updatedAt: 4,
						source: "bash",
					},
				},
			},
			{
				type: "custom",
				timestamp: "2026-01-01T00:00:05Z",
				customType: CUSTOM_ENTRY_TYPE,
				data: { op: "remove", url: "https://github.com/org/repo/pull/102" },
			},
			{
				type: "custom",
				timestamp: "2026-01-01T00:00:06Z",
				customType: CUSTOM_ENTRY_TYPE,
				data: { op: "visibility", hidden: true },
			},
		];

		store.rebuildFromBranch(entries);
		expect(store.isHidden()).toBe(true);
		expect(store.list().map(p => ({ url: p.url, title: p.title, state: p.state }))).toEqual([
			{
				url: "https://github.com/org/repo/pull/101",
				title: "Enriched Historical PR",
				state: "OPEN",
			},
		]);
	});

	test("detects ambiguity when removing by PR number across multiple repos", () => {
		const store = new SessionPrStore();
		store.upsert({ ref: parsePrUrl("https://github.com/org/repo-a/pull/7")!, state: "OPEN", source: "bash", now: 1 });
		store.upsert({ ref: parsePrUrl("https://github.com/org/repo-b/pull/7")!, state: "OPEN", source: "bash", now: 2 });

		const res = store.remove("#7");
		expect(res.removed).toBeUndefined();
		expect(res.ambiguous).toHaveLength(2);

		const exact = store.remove("https://github.com/org/repo-a/pull/7");
		expect(exact.removed?.repo).toBe("repo-a");
		expect(store.list()).toHaveLength(1);
	});

	test("parses gh pr view JSON correctly for draft/open/merged/closed", () => {
		expect(
			parseGhPrViewJson(
				JSON.stringify({
					title: "Fix race",
					url: "https://github.com/org/repo/pull/9",
					state: "OPEN",
					isDraft: true,
				}),
			),
		).toEqual({
			title: "Fix race",
			url: "https://github.com/org/repo/pull/9",
			state: "DRAFT",
		});

		expect(
			parseGhPrViewJson(
				JSON.stringify({
					title: "Merged PR",
					url: "https://github.com/org/repo/pull/10",
					state: "MERGED",
					isDraft: false,
				}),
			),
		).toEqual({
			title: "Merged PR",
			url: "https://github.com/org/repo/pull/10",
			state: "MERGED",
		});
	});
});

describe("render.ts", () => {
	const samplePrs = [
		{
			url: "https://github.com/DataDog/dd-source/pull/123456",
			host: "github.com",
			owner: "DataDog",
			repo: "dd-source",
			number: 123456,
			title: "libstreaming: fix consumer partition rebalance deadlock under high load",
			state: "DRAFT" as const,
			createdAt: 1,
			updatedAt: 1,
			source: "bash" as const,
		},
		{
			url: "https://github.com/DataDog/dd-kafka/pull/42",
			host: "github.com",
			owner: "DataDog",
			repo: "dd-kafka",
			number: 42,
			title: "Bump timeout",
			state: "OPEN" as const,
			createdAt: 2,
			updatedAt: 2,
			source: "subagent" as const,
			agentId: "worker-1",
		},
	];

	test("never truncates full GitHub URLs in widget at wide, medium, or narrow widths", () => {
		for (const width of [160, 80, 48]) {
			const lines = formatWidgetLines(samplePrs, width, plainTheme, defaultWidthOps);
			for (const line of lines) {
				expect(defaultWidthOps.visibleWidth(line)).toBeLessThanOrEqual(width);
			}
			const joined = lines.join("").replace(/\s+/g, "");
			for (const pr of samplePrs) {
				expect(joined).toContain(pr.url);
			}
		}

		// At 80 cols, URL fits intact on its own line without breaking across lines.
		const lines80 = formatWidgetLines(samplePrs, 80, plainTheme, defaultWidthOps);
		expect(lines80.some(l => l.includes(samplePrs[0].url))).toBe(true);
		expect(lines80.some(l => l.includes(samplePrs[1].url))).toBe(true);
	});

	test("renders overlay within bounds with full title and full GitHub URL", () => {
		const lines = formatOverlayLines(samplePrs, 0, 90, 20, plainTheme, defaultWidthOps, {
			statusMessage: "Copied URL",
			widgetHidden: false,
		});
		for (const line of lines) {
			expect(defaultWidthOps.visibleWidth(line)).toBeLessThanOrEqual(90);
		}
		const fullText = lines.join("\n");
		expect(fullText).toContain("Session PRs (2)");
		expect(fullText).toContain(samplePrs[0].url);
		expect(fullText).toContain(samplePrs[1].url);
		expect(fullText).toContain("Copied URL");
	});

	test("formats markdown list and decodes legacy + CSI-u overlay keys", () => {
		const md = formatMarkdownList(samplePrs);
		expect(md).toContain("- [DRAFT] **libstreaming: fix consumer partition rebalance deadlock under high load** — https://github.com/DataDog/dd-source/pull/123456");
		expect(md).toContain("- [OPEN] **Bump timeout** — https://github.com/DataDog/dd-kafka/pull/42");

		expect(parseOverlayKey("\x1b")).toBe("close");
		expect(parseOverlayKey("\x1b[27u")).toBe("close");
		expect(parseOverlayKey("\x1b[A")).toBe("up");
		expect(parseOverlayKey("j")).toBe("down");
		expect(parseOverlayKey("c")).toBe("copy_one");
		expect(parseOverlayKey("C")).toBe("copy_all");
		expect(parseOverlayKey("r")).toBe("refresh");
		expect(parseOverlayKey("w")).toBe("toggle_widget");
	});

	test("strips ANSI escapes from stdout URLs and respects explicit lifecycle PR numbers", () => {
		const colored = extractPrUrls("\x1b[32mhttps://github.com/org/repo/pull/42\x1b[0m");
		expect(colored.map(r => r.url)).toEqual(["https://github.com/org/repo/pull/42"]);

		const chained = extractPrsFromToolResult(
			"bash",
			{ command: 'gh pr create -t "New PR" && gh pr merge 99' },
			"https://github.com/org/repo/pull/100\n",
			false,
		);
		expect(chained.created.map(c => c.ref.number)).toEqual([100]);
		expect(chained.updates).toEqual([{ ref: undefined, prNumber: 99, state: "MERGED" }]);
	});

	test("overlay scroll indicators never overwrite the selected PR title or URL", () => {
		const manyPrs = Array.from({ length: 6 }, (_, i) => ({
			url: `https://github.com/DataDog/dd-source/pull/${1000 + i}`,
			host: "github.com",
			owner: "DataDog",
			repo: "dd-source",
			number: 1000 + i,
			title: `PR number ${i} with a descriptive title`,
			state: "OPEN" as const,
			createdAt: i + 1,
			updatedAt: i + 1,
			source: "bash" as const,
		}));

		for (let sel = 0; sel < manyPrs.length; sel++) {
			const lines = formatOverlayLines(manyPrs, sel, 80, 12, plainTheme, defaultWidthOps);
			const joined = lines.join("\n");
			expect(joined).toContain(manyPrs[sel].title);
			expect(joined).toContain(manyPrs[sel].url);
		}
	});

	test("renders empty overlay frame cleanly without overflowing narrow widths", () => {
		const lines = formatOverlayLines([], 0, 28, 12, plainTheme, defaultWidthOps);
		for (const line of lines) {
			expect(defaultWidthOps.visibleWidth(line)).toBeLessThanOrEqual(28);
		}
		expect(lines.join("\n")).toContain("No PRs recorded");
	});
});
