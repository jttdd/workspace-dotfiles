import { describe, expect, test } from "bun:test";
import {
	computeCpuPercent,
	computeDiskStats,
	formatBytesCompact,
	parseMacVmStat,
	parseProcMeminfo,
	parseProcStatCpu,
} from "./metrics.ts";
import {
	defaultWidthOps,
	formatDetailedSystemSummary,
	formatSystemStatsLine,
	plainTheme,
	type RenderTheme,
} from "./render.ts";

describe("metrics.ts", () => {
	test("parses /proc/stat aggregate cpu line and computes delta utilization", () => {
		// Columns 8-9 (guest=400, guest_nice=50) are already included in user/nice and must not be double-counted.
		const a = parseProcStatCpu("cpu  1000 50 300 8000 50 0 0 0 400 50\ncpu0 500 25 150 4000 25 0 0 0 200 25\n");
		const b = parseProcStatCpu("cpu  1250 50 350 8650 100 0 0 0 500 50\n");
		expect(a).toEqual({ total: 9400, idle: 8050 });
		expect(b).toEqual({ total: 10400, idle: 8750 });
		// dTotal = 1000, dIdle = 700 => busy = 300 => 30%
		expect(computeCpuPercent(a!, b!)).toBe(30);
		expect(computeCpuPercent(b!, b!)).toBeUndefined();
		expect(parseProcStatCpu("invalid header")).toBeUndefined();
	});

	test("parses /proc/meminfo using MemAvailable with legacy fallback", () => {
		const modern = parseProcMeminfo(
			["MemTotal:       64424508 kB", "MemFree:        15000000 kB", "MemAvailable:   51539606 kB"].join("\n"),
		);
		expect(modern?.percent).toBe(20);

		const legacy = parseProcMeminfo(
			[
				"MemTotal:       1000000 kB",
				"MemFree:         200000 kB",
				"Buffers:         100000 kB",
				"Cached:          300000 kB",
			].join("\n"),
		);
		expect(legacy?.percent).toBe(40);
		expect(parseProcMeminfo("MemFree: 100 kB")).toBeUndefined();
	});

	test("parses macOS vm_stat output accurately", () => {
		const vmStat = [
			"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
			"Pages free:                               100000.",
			"Pages active:                             400000.",
			"Pages inactive:                           200000.",
			"Pages speculative:                         10000.",
			"Pages purgeable:                           40000.",
		].join("\n");
		// Total = 16 GiB (1048576 pages @ 16KiB). Available (free+inactive+speculative, excluding overlapping purgeable) = 310000 pages => used = 738576 => ~70%
		const totalBytes = 1048576 * 16384;
		const parsed = parseMacVmStat(vmStat, totalBytes);
		expect(parsed?.percent).toBe(70);
	});

	test("computes disk utilization matching POSIX df Use%", () => {
		// 126.2G used, 531.5G avail => ceil(126.2 / 657.7 * 100) = 20%
		const disk = computeDiskStats("/", {
			bsize: 4096,
			blocks: 172_411_904,
			bfree: 139_330_000,
			bavail: 139_330_000,
		});
		expect(disk?.percent).toBe(20);
		// Exact integer percentage ratios must not suffer IEEE-754 ceil off-by-one (e.g. 55/100 => 55%, not 56%).
		expect(computeDiskStats("/", { bsize: 4096, blocks: 100, bfree: 45, bavail: 45 })?.percent).toBe(55);
		expect(formatBytesCompact(11.7 * 1024 ** 3)).toBe("11.7G");
		expect(formatBytesCompact(126 * 1024 ** 3)).toBe("126G");
	});
});

describe("render.ts", () => {
	const snapshot = {
		hostname: "dev-box-01.internal",
		cpuCores: 16,
		cpuPercent: 18,
		loadAvg: [1.25, 1.1, 0.95] as [number, number, number],
		memory: {
			usedBytes: Math.round(11.7 * 1024 ** 3),
			totalBytes: Math.round(61.4 * 1024 ** 3),
			percent: 19,
		},
		disk: {
			mountPath: "/",
			usedBytes: 126 * 1024 ** 3,
			totalBytes: 658 * 1024 ** 3,
			percent: 20,
		},
	};

	test("adapts widget line cleanly to wide, medium, and narrow terminal widths", () => {
		const wide = formatSystemStatsLine(snapshot, 100, plainTheme, defaultWidthOps);
		expect(wide).toEqual(["dev-box-01 · CPU 18% · Mem 19% (11.7G/61.4G) · Disk 20% (126G/658G)"]);

		const medium = formatSystemStatsLine(snapshot, 60, plainTheme, defaultWidthOps);
		expect(medium).toEqual(["CPU 18% · Mem 19% (11.7G/61.4G) · Disk 20% (126G/658G)"]);

		const narrow = formatSystemStatsLine(snapshot, 40, plainTheme, defaultWidthOps);
		expect(narrow).toEqual(["CPU 18% · Mem 19% · Disk 20%"]);

		for (const width of [100, 60, 40, 20]) {
			const lines = formatSystemStatsLine(snapshot, width, plainTheme, defaultWidthOps);
			expect(lines).toHaveLength(1);
			expect(defaultWidthOps.visibleWidth(lines[0])).toBeLessThanOrEqual(width);
		}
	});

	test("applies semantic color tokens for normal, warning, and error thresholds", () => {
		const taggedTheme: RenderTheme = {
			fg: (c, t) => `<${c}:${t}>`,
			bold: t => `<b>${t}</b>`,
		};
		const stressed = {
			...snapshot,
			cpuPercent: 92,
			memory: { ...snapshot.memory, percent: 78 },
			disk: { ...snapshot.disk, percent: 45 },
		};
		const [line] = formatSystemStatsLine(stressed, 120, taggedTheme, defaultWidthOps);
		expect(line).toContain("<b><error:92%></b>");
		expect(line).toContain("<warning:78%>");
		expect(line).toContain("<success:45%>");
	});

	test("formats detailed /sys summary with host, cores, load, mem, and disk", () => {
		const text = formatDetailedSystemSummary(snapshot);
		expect(text).toContain("Host: dev-box-01.internal");
		expect(text).toContain("CPU: 18% (16 cores, load 1.25, 1.10, 0.95)");
		expect(text).toContain("Mem: 19% (11.7G / 61.4G)");
		expect(text).toContain("Disk: 20% (126G / 658G) on /");
	});
});
