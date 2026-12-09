import * as fs from "node:fs";
import * as os from "node:os";

export interface CpuTimesSample {
	total: number;
	idle: number;
}

export interface MemoryStats {
	usedBytes: number;
	totalBytes: number;
	percent: number;
}

export interface DiskStats {
	mountPath: string;
	usedBytes: number;
	totalBytes: number;
	percent: number;
}

export interface SystemMetricsSnapshot {
	hostname: string;
	cpuCores: number;
	cpuPercent?: number;
	loadAvg: [number, number, number];
	memory?: MemoryStats;
	disk?: DiskStats;
}

/** Parse the aggregate `cpu` line of Linux `/proc/stat` into total and idle jiffies. */
export function parseProcStatCpu(content: string): CpuTimesSample | undefined {
	const firstLine = content.split("\n", 1)[0]?.trim();
	if (!firstLine || !firstLine.startsWith("cpu ")) return undefined;
	const parts = firstLine.slice(4).trim().split(/\s+/).map(Number);
	if (parts.length < 4 || parts.some(n => !Number.isFinite(n) || n < 0)) return undefined;

	const idle = parts[3] + (parts[4] ?? 0); // idle + iowait
	// Linux columns 8-9 (guest, guest_nice) are already included in user/nice (columns 0-1).
	const total = parts.slice(0, 8).reduce((sum, n) => sum + n, 0);
	return { total, idle };
}

/** Compute CPU utilization percentage (0–100) from two consecutive CPU tick samples. */
export function computeCpuPercent(prev: CpuTimesSample, next: CpuTimesSample): number | undefined {
	const dTotal = next.total - prev.total;
	const dIdle = next.idle - prev.idle;
	if (dTotal <= 0) return undefined;
	const busy = Math.max(0, dTotal - Math.max(0, dIdle));
	return Math.min(100, Math.max(0, Math.round((busy / dTotal) * 100)));
}

/** Parse Linux `/proc/meminfo` using `MemAvailable` (falling back to free+buffers+cached). */
export function parseProcMeminfo(content: string): MemoryStats | undefined {
	let totalKb: number | undefined;
	let availKb: number | undefined;
	let freeKb: number | undefined;
	let buffersKb = 0;
	let cachedKb = 0;

	for (const line of content.split("\n")) {
		const match = /^(MemTotal|MemAvailable|MemFree|Buffers|Cached):\s+(\d+)/.exec(line);
		if (!match) continue;
		const val = Number.parseInt(match[2], 10);
		if (!Number.isFinite(val)) continue;
		switch (match[1]) {
			case "MemTotal":
				totalKb = val;
				break;
			case "MemAvailable":
				availKb = val;
				break;
			case "MemFree":
				freeKb = val;
				break;
			case "Buffers":
				buffersKb = val;
				break;
			case "Cached":
				cachedKb = val;
				break;
		}
	}

	if (!totalKb || totalKb <= 0) return undefined;
	const effectiveAvailKb = availKb ?? (freeKb !== undefined ? freeKb + buffersKb + cachedKb : undefined);
	if (effectiveAvailKb === undefined) return undefined;

	const totalBytes = totalKb * 1024;
	const usedBytes = Math.max(0, totalBytes - effectiveAvailKb * 1024);
	const percent = Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100)));
	return { usedBytes, totalBytes, percent };
}

/** Parse macOS `vm_stat` output together with `os.totalmem()` into accurate used memory stats. */
export function parseMacVmStat(content: string, totalBytes: number): MemoryStats | undefined {
	if (!Number.isFinite(totalBytes) || totalBytes <= 0) return undefined;
	const pageSizeMatch = /page size of (\d+) bytes/i.exec(content);
	const pageSize = pageSizeMatch ? Number.parseInt(pageSizeMatch[1], 10) : 4096;
	if (!Number.isFinite(pageSize) || pageSize <= 0) return undefined;

	const readPages = (label: string): number => {
		const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(content);
		return match ? Number.parseInt(match[1], 10) : 0;
	};

	const freePages = readPages("Pages free");
	const inactivePages = readPages("Pages inactive");
	const speculativePages = readPages("Pages speculative");
	// Omit Pages purgeable since XNU counts purgeable pages within the active/inactive queues.
	const availableBytes = (freePages + inactivePages + speculativePages) * pageSize;
	if (availableBytes === 0 && freePages === 0 && inactivePages === 0) return undefined;

	const usedBytes = Math.max(0, totalBytes - availableBytes);
	const percent = Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100)));
	return { usedBytes, totalBytes, percent };
}

/** Compute disk utilization matching POSIX `df` (`used / (used + bavail)`). */
export function computeDiskStats(
	mountPath: string,
	stat: { bsize: number; blocks: number; bfree: number; bavail: number },
): DiskStats | undefined {
	if (stat.bsize <= 0 || stat.blocks <= 0) return undefined;
	const usedBlocks = Math.max(0, stat.blocks - stat.bfree);
	const effectiveTotalBlocks = usedBlocks + Math.max(0, stat.bavail);
	const percent =
		effectiveTotalBlocks > 0
			? Math.min(100, Math.max(0, Math.ceil((usedBlocks * 100) / effectiveTotalBlocks)))
			: 0;
	return {
		mountPath,
		usedBytes: usedBlocks * stat.bsize,
		totalBytes: stat.blocks * stat.bsize,
		percent,
	};
}

/** Read current CPU tick counters from `/proc/stat` on Linux or `os.cpus()` elsewhere. */
export function readCpuSample(): CpuTimesSample | undefined {
	if (process.platform === "linux") {
		try {
			const parsed = parseProcStatCpu(fs.readFileSync("/proc/stat", "utf8"));
			if (parsed) return parsed;
		} catch {
			// Fall back to os.cpus().
		}
	}

	const cpus = os.cpus();
	if (cpus.length === 0) return undefined;
	let total = 0;
	let idle = 0;
	for (const cpu of cpus) {
		const t = cpu.times;
		idle += t.idle;
		total += t.user + t.nice + t.sys + t.idle + t.irq;
	}
	return { total, idle };
}

/** Read current host memory utilization without spawning subprocesses on Linux. */
export function readMemoryStats(macVmStatOutput?: string): MemoryStats | undefined {
	if (process.platform === "linux") {
		try {
			const parsed = parseProcMeminfo(fs.readFileSync("/proc/meminfo", "utf8"));
			if (parsed) return parsed;
		} catch {
			// Fall back to os.totalmem/freemem.
		}
	}

	const totalBytes = os.totalmem();
	if (macVmStatOutput) {
		const parsed = parseMacVmStat(macVmStatOutput, totalBytes);
		if (parsed) return parsed;
	}

	if (totalBytes <= 0) return undefined;
	const usedBytes = Math.max(0, totalBytes - os.freemem());
	return {
		usedBytes,
		totalBytes,
		percent: Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100))),
	};
}

/** Read disk utilization for `mountPath` via `fs.statfsSync`. */
export function readDiskStats(mountPath = "/"): DiskStats | undefined {
	try {
		const st = fs.statfsSync(mountPath);
		return computeDiskStats(mountPath, {
			bsize: Number(st.bsize),
			blocks: Number(st.blocks),
			bfree: Number(st.bfree),
			bavail: Number(st.bavail),
		});
	} catch {
		return undefined;
	}
}

/** Format byte counts concisely (e.g. `11.7G`, `512M`, `1.2T`). */
export function formatBytesCompact(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0B";
	const units = ["B", "K", "M", "G", "T", "P"];
	let value = bytes;
	let unitIdx = 0;
	while (value >= 1024 && unitIdx < units.length - 1) {
		value /= 1024;
		unitIdx++;
	}
	if (unitIdx === 0) return `${Math.round(value)}B`;
	return value >= 100 ? `${Math.round(value)}${units[unitIdx]}` : `${value.toFixed(1)}${units[unitIdx]}`;
}
