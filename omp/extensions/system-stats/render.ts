import { formatBytesCompact, type SystemMetricsSnapshot } from "./metrics.ts";

export interface RenderTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export interface WidthOps {
	visibleWidth(text: string): number;
	truncate(text: string, maxWidth: number): string;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export const plainTheme: RenderTheme = {
	fg: (_color, text) => text,
	bold: text => text,
};

export const defaultWidthOps: WidthOps = {
	visibleWidth(text: string): number {
		return text.replace(ANSI_ESCAPE_RE, "").length;
	},
	truncate(text: string, maxWidth: number): string {
		if (maxWidth <= 0) return "";
		const plain = text.replace(ANSI_ESCAPE_RE, "");
		if (plain.length <= maxWidth) return text;
		if (maxWidth === 1) return "…";
		return `${plain.slice(0, maxWidth - 1)}…`;
	},
};

/**
 * Render a compact, responsive single-line system utilization section for the editor widget.
 *
 * Adapts detail level to terminal width:
 * - wide: host + CPU% + Mem% (used/total) + Disk% (used/total)
 * - medium: CPU% + Mem% (used/total) + Disk% (used/total)
 * - narrow: CPU% + Mem% + Disk%
 */
export function formatSystemStatsLine(
	snapshot: SystemMetricsSnapshot,
	width: number,
	theme: RenderTheme = plainTheme,
	widthOps: WidthOps = defaultWidthOps,
): string[] {
	if (width <= 0) return [];

	const sep = theme.fg("dim", " · ");
	const label = (text: string) => theme.fg("muted", text);
	const detail = (text: string) => theme.fg("dim", text);

	const cpuPart = `${label("CPU")} ${formatPercent(snapshot.cpuPercent, theme)}`;
	const memShort = `${label("Mem")} ${formatPercent(snapshot.memory?.percent, theme)}`;
	const memFull = snapshot.memory
		? `${memShort} ${detail(`(${formatBytesCompact(snapshot.memory.usedBytes)}/${formatBytesCompact(snapshot.memory.totalBytes)})`)}`
		: memShort;
	const diskShort = `${label("Disk")} ${formatPercent(snapshot.disk?.percent, theme)}`;
	const diskFull = snapshot.disk
		? `${diskShort} ${detail(`(${formatBytesCompact(snapshot.disk.usedBytes)}/${formatBytesCompact(snapshot.disk.totalBytes)})`)}`
		: diskShort;

	const shortHost = snapshot.hostname.split(".")[0] || snapshot.hostname;
	const hostPart = theme.fg("accent", shortHost);

	const candidates = [
		`${hostPart}${sep}${cpuPart}${sep}${memFull}${sep}${diskFull}`,
		`${cpuPart}${sep}${memFull}${sep}${diskFull}`,
		`${cpuPart}${sep}${memShort}${sep}${diskShort}`,
	];

	for (const line of candidates) {
		if (widthOps.visibleWidth(line) <= width) return [line];
	}
	return [widthOps.truncate(candidates[candidates.length - 1], width)];
}

/** Format a detailed multi-line summary for `/sys` output. */
export function formatDetailedSystemSummary(snapshot: SystemMetricsSnapshot): string {
	const cpuText = snapshot.cpuPercent !== undefined ? `${snapshot.cpuPercent}%` : "sampling…";
	const loadText = snapshot.loadAvg.map(n => n.toFixed(2)).join(", ");
	const memText = snapshot.memory
		? `${snapshot.memory.percent}% (${formatBytesCompact(snapshot.memory.usedBytes)} / ${formatBytesCompact(snapshot.memory.totalBytes)})`
		: "unavailable";
	const diskText = snapshot.disk
		? `${snapshot.disk.percent}% (${formatBytesCompact(snapshot.disk.usedBytes)} / ${formatBytesCompact(snapshot.disk.totalBytes)}) on ${snapshot.disk.mountPath}`
		: "unavailable";

	return [
		`Host: ${snapshot.hostname}`,
		`CPU: ${cpuText} (${snapshot.cpuCores} cores, load ${loadText})`,
		`Mem: ${memText}`,
		`Disk: ${diskText}`,
	].join("\n");
}

function formatPercent(percent: number | undefined, theme: RenderTheme): string {
	if (percent === undefined) return theme.fg("dim", "--%");
	const text = `${percent}%`;
	if (percent >= 90) return theme.bold(theme.fg("error", text));
	if (percent >= 70) return theme.fg("warning", text);
	return theme.fg("success", text);
}
