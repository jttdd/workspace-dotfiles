import * as os from "node:os";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import {
	computeCpuPercent,
	type CpuTimesSample,
	type DiskStats,
	readCpuSample,
	readDiskStats,
	readMemoryStats,
	type SystemMetricsSnapshot,
} from "./metrics.ts";
import {
	formatDetailedSystemSummary,
	formatSystemStatsLine,
	type RenderTheme,
	type WidthOps,
} from "./render.ts";

const WIDGET_KEY = "dotfiles.system-stats";
const POLL_INTERVAL_MS = 5_000;
const INITIAL_CPU_DELTA_MS = 500;
const DISK_POLL_TICKS = 6; // Refresh disk every ~30s instead of every 5s.
const TUI_WIDTH_OPS: WidthOps = { visibleWidth, truncate };

/**
 * Display live host CPU, memory, and disk utilization in a compact widget near the composer,
 * with `/sys` to inspect details or toggle visibility.
 */
export default function systemStatsExtension(pi: ExtensionAPI): void {
	pi.setLabel("System Stats");

	const hostname = os.hostname();
	const cpuCores = os.cpus().length;
	let prevCpu: CpuTimesSample | undefined;
	let cachedDisk: DiskStats | undefined;
	let tickCount = 0;
	let hidden = false;
	let widgetMounted = false;
	let widgetUi: { requestRender(): void } | undefined;
	let pollTimer: ReturnType<ExtensionContext["setInterval"]> | undefined;
	let warmupTimer: ReturnType<ExtensionContext["setTimeout"]> | undefined;
	let generation = 0;
	let macVmStatController: AbortController | undefined;
	let cachedMacVmStat: string | undefined;
	let lastRenderKey = "";

	let snapshot: SystemMetricsSnapshot = {
		hostname,
		cpuCores,
		loadAvg: [0, 0, 0],
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		startPolling(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		startPolling(ctx);
	});

	pi.on("session_branch", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		syncWidget(ctx, true);
	});

	pi.on("session_tree", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		syncWidget(ctx, true);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		stopPolling(ctx);
		unmountWidget(ctx);
	});

	pi.registerCommand("sys", {
		description: "Show or toggle machine CPU, memory, and disk utilization",
		handler: async (args, ctx) => {
			await handleSysCommand(args, ctx);
		},
	});

	function startPolling(ctx: ExtensionContext): void {
		stopPolling(ctx);
		if (!ctx.hasUI) return;

		prevCpu = readCpuSample();
		cachedDisk = readDiskStats("/");
		tickCount = 0;
		refreshSnapshot(false);
		syncWidget(ctx, true);

		if (process.platform === "darwin") {
			void refreshMacVmStat(ctx);
		}

		// Take one fast 500ms delta so live CPU% appears right after startup instead of waiting 5s.
		warmupTimer = ctx.setTimeout(() => {
			warmupTimer = undefined;
			refreshSnapshot(false);
			syncWidget(ctx, false);
		}, INITIAL_CPU_DELTA_MS);

		pollTimer = ctx.setInterval(() => {
			tickCount++;
			const includeDisk = tickCount % DISK_POLL_TICKS === 0;
			refreshSnapshot(includeDisk);
			if (process.platform === "darwin") {
				void refreshMacVmStat(ctx);
			}
			syncWidget(ctx, false);
		}, POLL_INTERVAL_MS);
	}

	function stopPolling(ctx: ExtensionContext): void {
		generation++;
		if (macVmStatController) {
			macVmStatController.abort();
			macVmStatController = undefined;
		}
		if (warmupTimer !== undefined) {
			ctx.clearTimer(warmupTimer);
			warmupTimer = undefined;
		}
		if (pollTimer !== undefined) {
			ctx.clearTimer(pollTimer);
			pollTimer = undefined;
		}
	}

	function refreshSnapshot(includeDisk: boolean): void {
		const nextCpu = readCpuSample();
		const cpuPercent = prevCpu && nextCpu ? computeCpuPercent(prevCpu, nextCpu) : snapshot.cpuPercent;
		if (nextCpu) prevCpu = nextCpu;

		if (includeDisk || !cachedDisk) {
			cachedDisk = readDiskStats("/");
		}

		const rawLoad = os.loadavg();
		snapshot = {
			hostname,
			cpuCores,
			cpuPercent,
			loadAvg: [rawLoad[0] ?? 0, rawLoad[1] ?? 0, rawLoad[2] ?? 0],
			memory: readMemoryStats(cachedMacVmStat),
			disk: cachedDisk,
		};
	}

	async function refreshMacVmStat(ctx: ExtensionContext): Promise<void> {
		const gen = generation;
		// Supersede any in-flight vm_stat so manual /sys refresh and session switches always get fresh data.
		if (macVmStatController) macVmStatController.abort();
		const controller = new AbortController();
		macVmStatController = controller;
		try {
			const res = await pi.exec("vm_stat", [], { signal: controller.signal, timeout: 2_000 });
			if (gen !== generation || macVmStatController !== controller) return;
			if (!res.killed && res.code === 0 && res.stdout) {
				cachedMacVmStat = res.stdout;
				snapshot = { ...snapshot, memory: readMemoryStats(cachedMacVmStat) };
				syncWidget(ctx, false);
			}
		} catch {
			// Fall back to os.freemem() in readMemoryStats.
		} finally {
			if (macVmStatController === controller) {
				macVmStatController = undefined;
			}
		}
	}

	function syncWidget(ctx: ExtensionContext, force: boolean): void {
		if (!ctx.hasUI) return;
		if (hidden) {
			unmountWidget(ctx);
			return;
		}

		const renderKey = [
			snapshot.cpuPercent ?? "-",
			snapshot.memory?.percent ?? "-",
			Math.round((snapshot.memory?.usedBytes ?? 0) / (100 * 1024 * 1024)),
			snapshot.disk?.percent ?? "-",
			Math.round((snapshot.disk?.usedBytes ?? 0) / (100 * 1024 * 1024)),
		].join("|");

		if (!force && widgetMounted && renderKey === lastRenderKey) return;
		lastRenderKey = renderKey;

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
							render: width =>
								formatSystemStatsLine(snapshot, width, theme as unknown as RenderTheme, TUI_WIDTH_OPS),
						};
					},
					{ placement: "belowEditor" },
				);
			}
		} else {
			ctx.ui.setWidget(WIDGET_KEY, formatSystemStatsLine(snapshot, 100), { placement: "belowEditor" });
			widgetMounted = true;
		}
	}

	function unmountWidget(ctx: ExtensionContext): void {
		if (!ctx.hasUI || !widgetMounted) return;
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		widgetMounted = false;
		widgetUi = undefined;
		lastRenderKey = "";
	}

	async function handleSysCommand(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
		const sub = rawArgs.trim().toLowerCase();

		if (!sub || sub === "status") {
			refreshSnapshot(true);
			syncWidget(ctx, true);
			ctx.ui.notify(formatDetailedSystemSummary(snapshot), "info");
			return;
		}

		switch (sub) {
			case "refresh":
				refreshSnapshot(true);
				if (process.platform === "darwin") await refreshMacVmStat(ctx);
				syncWidget(ctx, true);
				ctx.ui.notify(formatDetailedSystemSummary(snapshot), "info");
				return;
			case "hide":
				hidden = true;
				unmountWidget(ctx);
				ctx.ui.notify("System stats widget hidden (use /sys show to restore).", "info");
				return;
			case "show":
				hidden = false;
				refreshSnapshot(true);
				syncWidget(ctx, true);
				ctx.ui.notify("System stats widget shown.", "info");
				return;
			case "toggle":
				hidden = !hidden;
				if (hidden) {
					unmountWidget(ctx);
					ctx.ui.notify("System stats widget hidden.", "info");
				} else {
					refreshSnapshot(true);
					syncWidget(ctx, true);
					ctx.ui.notify("System stats widget shown.", "info");
				}
				return;
			case "help":
				ctx.ui.notify("Usage: /sys [refresh | show | hide | toggle]", "info");
				return;
			default:
				ctx.ui.notify(`Unknown subcommand "${sub}". Usage: /sys [refresh | show | hide | toggle]`, "warning");
		}
	}
}
