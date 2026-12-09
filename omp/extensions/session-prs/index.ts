import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { replaceTabs, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import {
	canonicalPrKey,
	type DetectedPrCreation,
	type DetectedPrLifecycleUpdate,
	extractPrsFromBashExecution,
	extractPrsFromToolResult,
	parsePrUrl,
} from "./parser.ts";
import {
	formatMarkdownList,
	formatOverlayLines,
	formatWidgetLines,
	parseOverlayKey,
	type RenderTheme,
	type WidthOps,
} from "./render.ts";
import {
	CUSTOM_ENTRY_TYPE,
	parseGhPrViewJson,
	type PersistedPrEvent,
	type SessionPr,
	SessionPrStore,
} from "./store.ts";

const WIDGET_KEY = "dotfiles.session-prs";
const STATUS_KEY = "dotfiles.session-prs";
const SUBAGENT_PR_EVENT = "dotfiles.session-prs.detected";
const GH_VIEW_TIMEOUT_MS = 15_000;
const CLIPBOARD_TIMEOUT_MS = 3_000;

interface SubagentPrPayload {
	created: DetectedPrCreation[];
	updates: DetectedPrLifecycleUpdate[];
	agentId: string;
	cwd: string;
}

const TUI_WIDTH_OPS: WidthOps = { visibleWidth, truncate, replaceTabs };

/**
 * Track every GitHub PR generated during an omp session (including subagents and `!` runs)
 * and display them with full titles and unclipped GitHub links in an editor widget and `/prs` overlay.
 */
export default function sessionPrsExtension(pi: ExtensionAPI): void {
	pi.setLabel("Session PRs");

	const store = new SessionPrStore();
	const inFlight = new Map<string, AbortController>();
	let generation = 0;
	let mainCtx: ExtensionContext | undefined;
	let widgetMounted = false;
	let widgetUi: { requestRender(): void } | undefined;
	let subagentUnsub: (() => void) | undefined;
	let activeOverlayRedraw: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		attachSubagentListener();
		rebuildForSession(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		rebuildForSession(ctx);
	});

	pi.on("session_branch", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		rebuildForSession(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		rebuildForSession(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		resetAsyncWork();
		clearUi(ctx);
		mainCtx = undefined;
		try {
			subagentUnsub?.();
		} finally {
			subagentUnsub = undefined;
		}
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== "github") return;

		const extracted = extractPrsFromToolResult(
			event.toolName,
			event.input as Record<string, unknown> | undefined,
			event.content,
			event.isError === true,
			event.details,
			ctx.agent.kind === "sub" ? "subagent" : undefined,
		);
		if (extracted.created.length === 0 && extracted.updates.length === 0) return;

		if (ctx.agent.kind === "sub") {
			// Subagent sessions cannot write to the main session journal or TUI directly;
			// forward detections over the shared EventBus (bridged across worker threads).
			pi.events.emit(SUBAGENT_PR_EVENT, {
				created: extracted.created,
				updates: extracted.updates,
				agentId: ctx.agent.id,
				cwd: ctx.cwd,
			} satisfies SubagentPrPayload);
			return;
		}

		mainCtx = ctx;
		ingestDetected(extracted.created, extracted.updates, ctx, ctx.cwd);
	});

	pi.on("message_end", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const msg = event.message as unknown as Record<string, unknown> | undefined;
		if (!msg || msg.role !== "bashExecution") return;

		const command = typeof msg.command === "string" ? msg.command : "";
		const output = typeof msg.output === "string" ? msg.output : "";
		const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
		const cancelled = msg.cancelled === true;

		const extracted = extractPrsFromBashExecution(command, output, exitCode, cancelled);
		if (extracted.created.length === 0 && extracted.updates.length === 0) return;

		mainCtx = ctx;
		ingestDetected(extracted.created, extracted.updates, ctx, ctx.cwd);
	});

	pi.registerCommand("prs", {
		description: "View and manage PRs created in this session",
		handler: async (args, ctx) => {
			mainCtx = ctx;
			await handlePrsCommand(args, ctx);
		},
	});

	function attachSubagentListener(): void {
		if (subagentUnsub) return;
		const unsub = pi.events.on(SUBAGENT_PR_EVENT, raw => {
			if (!mainCtx || !raw || typeof raw !== "object") return;
			const payload = raw as Partial<SubagentPrPayload>;
			const created = Array.isArray(payload.created) ? payload.created : [];
			const updates = Array.isArray(payload.updates) ? payload.updates : [];
			if (created.length === 0 && updates.length === 0) return;
			ingestDetected(created, updates, mainCtx, payload.cwd ?? mainCtx.cwd, payload.agentId);
		});
		if (typeof unsub === "function") {
			subagentUnsub = unsub;
		}
	}

	function resetAsyncWork(): void {
		generation++;
		for (const controller of inFlight.values()) {
			controller.abort();
		}
		inFlight.clear();
	}

	function rebuildForSession(ctx: ExtensionContext): void {
		resetAsyncWork();
		mainCtx = ctx;
		store.rebuildFromBranch(ctx.sessionManager.getBranch());
		syncUi(ctx);

		for (const pr of store.list()) {
			if (!pr.title || pr.state === "UNKNOWN") {
				scheduleEnrich(pr, ctx, ctx.cwd);
			}
		}
	}

	function ingestDetected(
		created: readonly DetectedPrCreation[],
		updates: readonly DetectedPrLifecycleUpdate[],
		ctx: ExtensionContext,
		cwd: string,
		agentId?: string,
	): void {
		const now = Date.now();
		let dirty = false;

		for (const item of created) {
			const res = store.upsert({
				ref: item.ref,
				title: item.title,
				state: item.isDraft ? "DRAFT" : "OPEN",
				source: item.source,
				agentId,
				now,
			});
			if (res.changed) {
				persistEvent({ op: "upsert", pr: res.pr });
				dirty = true;
			}
			// Always confirm canonical title + draft/open state via gh pr view asynchronously.
			scheduleEnrich(res.pr, ctx, cwd);
		}

		for (const update of updates) {
			const updated = store.applyLifecycleUpdate(update, now);
			if (updated) {
				persistEvent({ op: "upsert", pr: updated });
				dirty = true;
				scheduleEnrich(updated, ctx, cwd);
			}
		}

		if (dirty) syncUi(ctx);
	}

	function scheduleEnrich(pr: SessionPr, ctx: ExtensionContext, cwd: string): void {
		const gen = generation;
		ctx.setTimeout(() => {
			void enrichPr(pr.url, ctx, cwd, gen);
		}, 0);
	}

	async function enrichPr(
		url: string,
		ctx: ExtensionContext,
		cwd: string,
		expectedGen: number,
	): Promise<{ ok: boolean; error?: string }> {
		if (expectedGen !== generation || !store.has(url)) return { ok: false };
		const key = canonicalPrKey(url);

		// Supersede any older in-flight fetch for this PR so newer lifecycle state or manual refreshes always win.
		const prev = inFlight.get(key);
		if (prev) prev.abort();

		const controller = new AbortController();
		inFlight.set(key, controller);
		try {
			const result = await pi.exec(
				"gh",
				["pr", "view", url, "--json", "title,url,state,isDraft"],
				{ cwd, signal: controller.signal, timeout: GH_VIEW_TIMEOUT_MS },
			);
			if (expectedGen !== generation || inFlight.get(key) !== controller || !store.has(url)) {
				return { ok: false };
			}
			if (result.killed || result.code !== 0) {
				return { ok: false, error: result.stderr.trim() || `gh exited with ${result.code}` };
			}

			const info = parseGhPrViewJson(result.stdout);
			if (!info) return { ok: false, error: "Could not parse gh pr view JSON" };

			const current = store.get(url);
			if (!current) return { ok: false };

			const canonical = (info.url ? parsePrUrl(info.url) : undefined) ?? parsePrUrl(current.url);
			if (!canonical) return { ok: false };

			const res = store.upsert({
				ref: canonical,
				title: info.title,
				state: info.state,
				source: current.source,
				agentId: current.agentId,
				now: Date.now(),
			});
			if (res.changed) {
				persistEvent({ op: "upsert", pr: res.pr });
				syncUi(ctx);
			}
			return { ok: true };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		} finally {
			if (inFlight.get(key) === controller) {
				inFlight.delete(key);
			}
		}
	}

	async function refreshAll(ctx: ExtensionContext): Promise<{ ok: number; failed: number }> {
		const gen = generation;
		const prs = store.list();
		const results = await Promise.all(prs.map(pr => enrichPr(pr.url, ctx, ctx.cwd, gen)));
		let ok = 0;
		let failed = 0;
		for (const r of results) {
			if (r.ok) ok++;
			else failed++;
		}
		return { ok, failed };
	}

	function persistEvent(evt: PersistedPrEvent): void {
		try {
			pi.appendEntry(CUSTOM_ENTRY_TYPE, evt);
		} catch (err) {
			pi.logger.debug("session-prs: appendEntry skipped", { error: String(err) });
		}
	}

	function syncUi(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;

		activeOverlayRedraw?.();

		const prs = store.list();
		if (prs.length === 0) {
			clearUi(ctx);
			return;
		}

		if (store.isHidden()) {
			if (widgetMounted) {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				widgetMounted = false;
				widgetUi = undefined;
			}
			ctx.ui.setStatus(STATUS_KEY, `PRs: ${prs.length} (/prs)`);
			return;
		}

		// Clear the status badge while the full widget is visible to avoid redundant chrome.
		ctx.ui.setStatus(STATUS_KEY, undefined);

		if (ctx.mode === "tui") {
			if (widgetMounted && widgetUi) {
				widgetUi.requestRender();
			} else {
				widgetMounted = true;
				ctx.ui.setWidget(
					WIDGET_KEY,
					(ui, theme) => {
						widgetUi = ui;
						return {
							render: width => formatWidgetLines(store.list(), width, theme as unknown as RenderTheme, TUI_WIDTH_OPS),
						};
					},
					{ placement: "aboveEditor" },
				);
			}
		} else {
			// Non-TUI UI modes (e.g. RPC) accept plain string arrays for setWidget.
			ctx.ui.setWidget(WIDGET_KEY, formatWidgetLines(prs, 100), { placement: "aboveEditor" });
			widgetMounted = true;
		}
	}

	function clearUi(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		if (widgetMounted) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			widgetMounted = false;
			widgetUi = undefined;
		}
		ctx.ui.setStatus(STATUS_KEY, undefined);
	}

	async function handlePrsCommand(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
		const trimmed = rawArgs.trim();
		const [subRaw, ...restParts] = trimmed ? trimmed.split(/\s+/) : [];
		const sub = subRaw?.toLowerCase();
		const rest = restParts.join(" ").trim();

		if (!sub) {
			await showPrsView(ctx);
			return;
		}

		switch (sub) {
			case "refresh": {
				const prs = store.list();
				if (prs.length === 0) {
					ctx.ui.notify("No PRs recorded in this session.", "info");
					return;
				}
				ctx.ui.notify(`Refreshing ${prs.length} PR${prs.length === 1 ? "" : "s"}…`, "info");
				const { ok, failed } = await refreshAll(ctx);
				ctx.ui.notify(
					failed === 0
						? `Refreshed ${ok} PR${ok === 1 ? "" : "s"}.`
						: `Refreshed ${ok} PR${ok === 1 ? "" : "s"} (${failed} failed).`,
					failed === 0 ? "info" : "warning",
				);
				return;
			}
			case "show":
				setWidgetHidden(false, ctx);
				ctx.ui.notify("Session PRs widget shown.", "info");
				return;
			case "hide":
				setWidgetHidden(true, ctx);
				ctx.ui.notify("Session PRs widget hidden (use /prs show to restore).", "info");
				return;
			case "toggle": {
				const nextHidden = !store.isHidden();
				setWidgetHidden(nextHidden, ctx);
				ctx.ui.notify(nextHidden ? "Session PRs widget hidden." : "Session PRs widget shown.", "info");
				return;
			}
			case "print":
				emitTranscriptList(ctx);
				return;
			case "add": {
				const ref = parsePrUrl(rest);
				if (!ref) {
					ctx.ui.notify("Usage: /prs add https://github.com/<owner>/<repo>/pull/<number>", "warning");
					return;
				}
				const res = store.upsert({ ref, state: "UNKNOWN", source: "manual", now: Date.now() });
				if (res.changed) persistEvent({ op: "upsert", pr: res.pr });
				syncUi(ctx);
				const enriched = await enrichPr(ref.url, ctx, ctx.cwd, generation);
				const latest = store.get(ref.url) ?? res.pr;
				ctx.ui.notify(
					enriched.ok && latest.title
						? `Added PR #${latest.number}: ${latest.title}`
						: `Added ${ref.url}`,
					"info",
				);
				return;
			}
			case "remove":
			case "rm": {
				if (!rest) {
					ctx.ui.notify("Usage: /prs remove <url|#number>", "warning");
					return;
				}
				const result = store.remove(rest);
				if (result.ambiguous) {
					ctx.ui.notify(
						`Multiple PRs match ${rest}: specify full URL (${result.ambiguous.map(p => p.url).join(", ")})`,
						"warning",
					);
					return;
				}
				if (!result.removed) {
					ctx.ui.notify(`No tracked PR matched "${rest}".`, "warning");
					return;
				}
				persistEvent({ op: "remove", url: result.removed.url });
				syncUi(ctx);
				ctx.ui.notify(`Removed ${result.removed.url}`, "info");
				return;
			}
			case "clear": {
				if (!store.clear()) {
					ctx.ui.notify("No PRs to clear.", "info");
					return;
				}
				persistEvent({ op: "clear" });
				syncUi(ctx);
				ctx.ui.notify("Cleared tracked PRs for this session.", "info");
				return;
			}
			case "help":
				ctx.ui.notify(
					"Usage: /prs [refresh | show | hide | toggle | print | add <url> | remove <url|#N> | clear]",
					"info",
				);
				return;
			default: {
				// Convenience: `/prs https://github.com/.../pull/123` adds it directly.
				const maybeRef = parsePrUrl(trimmed);
				if (maybeRef) {
					await handlePrsCommand(`add ${maybeRef.url}`, ctx);
					return;
				}
				ctx.ui.notify(
					`Unknown subcommand "${sub}". Usage: /prs [refresh | show | hide | toggle | print | add <url> | remove <url|#N> | clear]`,
					"warning",
				);
			}
		}
	}

	function setWidgetHidden(hidden: boolean, ctx: ExtensionContext): void {
		if (store.setHidden(hidden)) {
			persistEvent({ op: "visibility", hidden });
		}
		syncUi(ctx);
	}

	function emitTranscriptList(ctx: ExtensionContext): void {
		const prs = store.list();
		if (prs.length === 0) {
			ctx.ui.notify("No PRs recorded in this session.", "info");
			return;
		}
		pi.sendMessage(
			{
				customType: "session-prs-list",
				content: formatMarkdownList(prs),
				display: true,
				excludeFromContext: true,
				attribution: "user",
			},
			{ triggerTurn: false },
		);
	}

	async function showPrsView(ctx: ExtensionCommandContext): Promise<void> {
		const prs = store.list();
		if (prs.length === 0) {
			ctx.ui.notify("No PRs recorded in this session yet. Use /prs add <url> to add one.", "info");
			return;
		}

		if (!ctx.hasUI || ctx.mode !== "tui") {
			emitTranscriptList(ctx);
			return;
		}

		const outcome = await ctx.ui.custom<{ pasteText?: string; label?: string } | undefined>(
			(ui, theme, _keybindings, done) => {
				let selectedIndex = 0;
				let statusMessage: string | undefined;
				let refreshing = false;
				let closed = false;

				const finish = (result?: { pasteText?: string; label?: string }) => {
					if (closed) return;
					closed = true;
					activeOverlayRedraw = undefined;
					done(result);
				};

				const redraw = () => {
					if (!closed) ui.requestRender();
				};

				activeOverlayRedraw = redraw;

				const currentList = () => {
					const items = store.list();
					if (items.length === 0) {
						selectedIndex = 0;
					} else if (selectedIndex >= items.length) {
						selectedIndex = items.length - 1;
					}
					return items;
				};

				return {
					render(width: number): string[] {
						const items = currentList();
						const height = ui.size().rows;
						return formatOverlayLines(items, selectedIndex, width, height, theme as unknown as RenderTheme, TUI_WIDTH_OPS, {
							statusMessage,
							widgetHidden: store.isHidden(),
							refreshing,
						});
					},
					handleInput(data: string): void {
						const items = currentList();
						const action = parseOverlayKey(data);

						if (items.length === 0) {
							if (action === "close") finish();
							return;
						}

						const selected = items[selectedIndex];

						switch (action) {
							case "close":
								finish();
								return;
							case "up":
								selectedIndex = selectedIndex > 0 ? selectedIndex - 1 : items.length - 1;
								statusMessage = undefined;
								redraw();
								return;
							case "down":
								selectedIndex = selectedIndex < items.length - 1 ? selectedIndex + 1 : 0;
								statusMessage = undefined;
								redraw();
								return;
							case "top":
								selectedIndex = 0;
								statusMessage = undefined;
								redraw();
								return;
							case "bottom":
								selectedIndex = items.length - 1;
								statusMessage = undefined;
								redraw();
								return;
							case "copy_one":
								if (!selected) return;
								void copyToClipboard(selected.url, ctx)
									.then(copied => {
										if (copied) {
											statusMessage = `Copied ${selected.url}`;
											redraw();
										} else if (ctx.ui.supportsEditor) {
											// Return text via done() so pasteToEditor runs after custom() restores the composer.
											finish({ pasteText: selected.url, label: selected.url });
										} else {
											statusMessage = `URL: ${selected.url}`;
											redraw();
										}
									})
									.catch(err => {
										statusMessage = err instanceof Error ? err.message : String(err);
										redraw();
									});
								return;
							case "copy_all": {
								const md = formatMarkdownList(items);
								const label = `${items.length} PRs`;
								void copyToClipboard(md, ctx)
									.then(copied => {
										if (copied) {
											statusMessage = `Copied ${label} to clipboard`;
											redraw();
										} else if (ctx.ui.supportsEditor) {
											finish({ pasteText: md, label });
										} else {
											statusMessage = "Clipboard unavailable; press p to print into transcript";
											redraw();
										}
									})
									.catch(err => {
										statusMessage = err instanceof Error ? err.message : String(err);
										redraw();
									});
								return;
							}
							case "open":
								if (!selected) return;
								statusMessage = `Opening #${selected.number} in browser…`;
								redraw();
								void pi
									.exec("gh", ["pr", "view", "--web", selected.url], { cwd: ctx.cwd, timeout: 10_000 })
									.then(res => {
										statusMessage =
											res.code === 0
												? `Opened ${selected.url}`
												: res.stderr.trim() || `Failed to open #${selected.number}`;
										redraw();
									})
									.catch(err => {
										statusMessage = err instanceof Error ? err.message : String(err);
										redraw();
									});
								return;
							case "refresh":
								if (refreshing) return;
								refreshing = true;
								statusMessage = `Refreshing ${items.length} PRs…`;
								redraw();
								void refreshAll(ctx)
									.then(({ ok, failed }) => {
										refreshing = false;
										statusMessage =
											failed === 0
												? `Refreshed ${ok} PR${ok === 1 ? "" : "s"}`
												: `Refreshed ${ok} (${failed} failed)`;
										redraw();
									})
									.catch(err => {
										refreshing = false;
										statusMessage = err instanceof Error ? err.message : String(err);
										redraw();
									});
								return;
							case "print":
								finish();
								emitTranscriptList(ctx);
								return;
							case "toggle_widget": {
								const nextHidden = !store.isHidden();
								setWidgetHidden(nextHidden, ctx);
								statusMessage = nextHidden ? "Widget hidden" : "Widget shown";
								redraw();
								return;
							}
							case "remove":
								if (!selected) return;
								store.remove(selected.url);
								persistEvent({ op: "remove", url: selected.url });
								syncUi(ctx);
								statusMessage = `Removed #${selected.number}`;
								if (store.list().length === 0) {
									finish();
									return;
								}
								redraw();
								return;
							case "none":
								return;
						}
					},
					dispose(): void {
						closed = true;
						activeOverlayRedraw = undefined;
					},
				};
			},
			{ overlay: true },
		);

		if (outcome?.pasteText && ctx.ui.supportsEditor) {
			ctx.ui.pasteToEditor(outcome.pasteText);
			ctx.ui.notify(`Pasted ${outcome.label ?? "PR link"} into editor`, "info");
		}
	}
}

async function copyToClipboard(text: string, ctx: ExtensionContext): Promise<boolean> {
	const candidates: Array<{ cmd: string; args: string[] }> = [];
	if (process.platform === "darwin") {
		candidates.push({ cmd: "pbcopy", args: [] });
	} else {
		if (process.env.WAYLAND_DISPLAY) candidates.push({ cmd: "wl-copy", args: [] });
		if (process.env.DISPLAY) {
			candidates.push({ cmd: "xclip", args: ["-selection", "clipboard"] });
			candidates.push({ cmd: "xsel", args: ["--clipboard", "--input"] });
		}
	}
	if (process.env.TMUX) {
		candidates.push({ cmd: "tmux", args: ["load-buffer", "-"] });
	}

	const bytes = new TextEncoder().encode(text);
	for (const candidate of candidates) {
		const timeout = Promise.withResolvers<"timeout">();
		let timer: ReturnType<ExtensionContext["setTimeout"]> | undefined;
		try {
			const proc = Bun.spawn([candidate.cmd, ...candidate.args], {
				stdin: bytes,
				stdout: "ignore",
				stderr: "ignore",
			});
			timer = ctx.setTimeout(() => {
				try {
					proc.kill();
				} catch {
					// Process already exited.
				}
				timeout.resolve("timeout");
			}, CLIPBOARD_TIMEOUT_MS);
			const code = await Promise.race([proc.exited, timeout.promise]);
			if (code === 0) return true;
		} catch {
			// Try next clipboard backend.
		} finally {
			if (timer !== undefined) ctx.clearTimer(timer);
		}
	}
	return false;
}
