import type { PrState, SessionPr } from "./store.ts";

export interface RenderTheme {
	fg(color: string, text: string): string;
	bg?(color: string, text: string): string;
	bold(text: string): string;
}

export interface WidthOps {
	visibleWidth(text: string): number;
	truncate(text: string, maxWidth: number): string;
	replaceTabs(text: string): string;
}

export interface WidgetRenderOptions {
	maxVisible?: number;
}

export type OverlayAction =
	| "up"
	| "down"
	| "top"
	| "bottom"
	| "copy_one"
	| "copy_all"
	| "open"
	| "refresh"
	| "print"
	| "toggle_widget"
	| "remove"
	| "close"
	| "none";

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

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
	replaceTabs(text: string): string {
		return text.replace(/\t/g, "  ");
	},
};

export const plainTheme: RenderTheme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: text => text,
};

/**
 * Render lines for the persistent editor widget.
 *
 * Full GitHub URLs are never truncated: when title + URL exceed the available width,
 * the URL moves to its own line (and wraps only on ultra-narrow terminals).
 */
export function formatWidgetLines(
	prs: readonly SessionPr[],
	width: number,
	theme: RenderTheme = plainTheme,
	widthOps: WidthOps = defaultWidthOps,
	options: WidgetRenderOptions = {},
): string[] {
	if (prs.length === 0 || width <= 0) return [];

	const maxVisible = options.maxVisible ?? 10;
	const hiddenEarlier = Math.max(0, prs.length - maxVisible);
	const visiblePrs = hiddenEarlier > 0 ? prs.slice(hiddenEarlier) : prs;

	const header = `${theme.bold(theme.fg("accent", `Session PRs (${prs.length})`))} ${theme.fg("dim", "/prs")}`;
	const lines: string[] = [widthOps.truncate(header, width)];

	if (hiddenEarlier > 0) {
		lines.push(
			widthOps.truncate(theme.fg("dim", `  … +${hiddenEarlier} earlier (/prs to view all)`), width),
		);
	}

	for (const pr of visiblePrs) {
		const badge = formatStateGlyph(pr.state, theme);
		const titleText = sanitizeInline(pr.title ?? `#${pr.number} (loading title…)`, widthOps);
		const styledTitle = pr.title ? theme.fg("text", titleText) : theme.fg("dim", titleText);
		const styledUrl = theme.fg("mdLink", pr.url);

		const singleLine = `  ${badge} ${styledTitle}  ${styledUrl}`;
		if (widthOps.visibleWidth(singleLine) <= width) {
			lines.push(singleLine);
			continue;
		}

		// Keep the full GitHub URL intact on its own line rather than truncating it.
		const titlePrefix = `  ${badge} `;
		const titleBudget = Math.max(1, width - widthOps.visibleWidth(titlePrefix));
		const truncatedTitle = widthOps.truncate(titleText, titleBudget);
		lines.push(`${titlePrefix}${pr.title ? theme.fg("text", truncatedTitle) : theme.fg("dim", truncatedTitle)}`);

		for (const urlLine of formatUnclippedUrlLines(pr.url, width, "    ", theme, widthOps)) {
			lines.push(urlLine);
		}
	}

	return lines;
}

/** Render the interactive `/prs` overlay box with full titles and full GitHub URLs. */
export function formatOverlayLines(
	prs: readonly SessionPr[],
	selectedIndex: number,
	width: number,
	height: number,
	theme: RenderTheme = plainTheme,
	widthOps: WidthOps = defaultWidthOps,
	opts: { statusMessage?: string; widgetHidden?: boolean; refreshing?: boolean } = {},
): string[] {
	const boxWidth = Math.max(20, Math.min(width, 116));
	const innerWidth = Math.max(16, boxWidth - 4);
	const border = (s: string) => theme.fg("borderAccent", s);
	const titleLabel = ` Session PRs (${prs.length}) `;
	const rightMeta = opts.refreshing
		? " refreshing… "
		: opts.widgetHidden
			? " widget: hidden "
			: " widget: shown ";

	const lines: string[] = [];
	lines.push(buildTopBorder(boxWidth, titleLabel, rightMeta, theme, widthOps));

	const bodyBlocks: Array<{ index: number; rows: string[] }> = [];
	for (let i = 0; i < prs.length; i++) {
		bodyBlocks.push({
			index: i,
			rows: renderOverlayPrBlock(prs[i], i === selectedIndex, innerWidth, theme, widthOps),
		});
	}

	const chromeRows = opts.statusMessage ? 4 : 3;
	const maxBodyRows = Math.max(4, height - chromeRows - 2);
	const visibleRows = sliceBlocksAroundSelection(bodyBlocks, selectedIndex, maxBodyRows, innerWidth, theme, widthOps);

	for (const row of visibleRows) {
		lines.push(frameRow(row, innerWidth, border, widthOps));
	}

	if (opts.statusMessage) {
		const msg = widthOps.truncate(theme.fg("accent", sanitizeInline(opts.statusMessage, widthOps)), innerWidth);
		lines.push(frameRow(msg, innerWidth, border, widthOps));
	}

	const hints = widthOps.truncate(
		theme.fg("dim", "↑/↓ move · c copy · C copy all · o open · r refresh · p print · w widget · d remove · q close"),
		innerWidth,
	);
	lines.push(frameRow(hints, innerWidth, border, widthOps));
	lines.push(border(`╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`));

	return lines;
}

/** Format all tracked PRs as a Markdown list with titles and full GitHub URLs. */
export function formatMarkdownList(prs: readonly SessionPr[]): string {
	if (prs.length === 0) return "No PRs recorded in this session.";
	const lines = [`### Session PRs (${prs.length})`, ""];
	for (const pr of prs) {
		const stateTag = pr.state !== "UNKNOWN" ? `[${pr.state}] ` : "";
		const title = pr.title ?? `${pr.owner}/${pr.repo}#${pr.number}`;
		lines.push(`- ${stateTag}**${title}** — ${pr.url}`);
	}
	return lines.join("\n");
}

/** Decode raw terminal input (legacy ANSI, VT, and Kitty CSI-u) into an overlay action. */
export function parseOverlayKey(data: string): OverlayAction {
	if (data === "\x1b" || data === "\x1b[27u" || data === "\x03" || data === "\x1b[99;5u" || data === "q" || data === "Q") {
		return "close";
	}
	if (data === "\x1b[A" || data === "\x1bOA" || data === "k") return "up";
	if (data === "\x1b[B" || data === "\x1bOB" || data === "j") return "down";
	if (data === "g" || data === "\x1b[H" || data === "\x1bOH") return "top";
	if (data === "G" || data === "\x1b[F" || data === "\x1bOF") return "bottom";
	if (data === "c" || data === "y" || data === "\r" || data === "\n" || data === "\x1b[13u") return "copy_one";
	if (data === "C" || data === "Y") return "copy_all";
	if (data === "o" || data === "O") return "open";
	if (data === "r" || data === "R") return "refresh";
	if (data === "p" || data === "P") return "print";
	if (data === "w" || data === "W" || data === "h" || data === "H") return "toggle_widget";
	if (data === "d" || data === "x" || data === "\x1b[3~") return "remove";
	return "none";
}

function renderOverlayPrBlock(
	pr: SessionPr,
	selected: boolean,
	innerWidth: number,
	theme: RenderTheme,
	widthOps: WidthOps,
): string[] {
	const pointer = selected ? theme.fg("accent", "▸ ") : "  ";
	const badge = formatStatePill(pr.state, theme);
	const titleText = sanitizeInline(pr.title ?? `#${pr.number} (loading title…)`, widthOps);
	const sourceLabel = pr.source === "subagent" ? " (subagent)" : "";

	const firstPrefix = `${pointer}${badge} `;
	const prefixWidth = widthOps.visibleWidth(firstPrefix);
	const titleBudget = Math.max(8, innerWidth - prefixWidth);
	const titleLines = wrapPlainText(titleText, titleBudget, widthOps);
	const rows: string[] = [];

	for (let i = 0; i < titleLines.length; i++) {
		const lead = i === 0 ? firstPrefix : " ".repeat(prefixWidth);
		const styled = selected ? theme.bold(theme.fg("text", titleLines[i])) : theme.fg("text", titleLines[i]);
		if (i === titleLines.length - 1 && sourceLabel) {
			if (widthOps.visibleWidth(titleLines[i]) + widthOps.visibleWidth(sourceLabel) <= titleBudget) {
				rows.push(`${lead}${styled}${theme.fg("dim", sourceLabel)}`);
			} else {
				rows.push(`${lead}${styled}`);
				rows.push(`${" ".repeat(prefixWidth)}${theme.fg("dim", sourceLabel.trim())}`);
			}
		} else {
			rows.push(`${lead}${styled}`);
		}
	}

	for (const urlLine of formatUnclippedUrlLines(pr.url, innerWidth, "    ", theme, widthOps)) {
		rows.push(urlLine);
	}

	return rows;
}

function sliceBlocksAroundSelection(
	blocks: ReadonlyArray<{ index: number; rows: string[] }>,
	selectedIndex: number,
	maxRows: number,
	innerWidth: number,
	theme: RenderTheme,
	widthOps: WidthOps,
): string[] {
	const allRows: string[] = [];
	let selectedStart = 0;
	let selectedEnd = 0;

	for (let i = 0; i < blocks.length; i++) {
		if (i > 0) allRows.push("");
		const start = allRows.length;
		for (const r of blocks[i].rows) allRows.push(r);
		if (blocks[i].index === selectedIndex) {
			selectedStart = start;
			selectedEnd = allRows.length;
		}
	}

	if (allRows.length === 0) {
		return [widthOps.truncate(theme.fg("dim", "No PRs recorded in this session."), innerWidth)];
	}
	if (allRows.length <= maxRows) return allRows;

	// Reserve indicator rows before slicing so scroll indicators never overwrite the selected PR's title or URL.
	const budgetFor = (above: boolean, below: boolean) =>
		Math.max(1, maxRows - (above ? 1 : 0) - (below ? 1 : 0));

	let windowStart = Math.max(0, selectedStart - Math.floor(maxRows / 3));
	let hasAbove = windowStart > 0;
	let hasBelow = true;

	for (let pass = 0; pass < 3; pass++) {
		const contentBudget = budgetFor(hasAbove, hasBelow);
		if (selectedEnd - selectedStart <= contentBudget) {
			if (selectedStart < windowStart) windowStart = selectedStart;
			if (selectedEnd > windowStart + contentBudget) windowStart = selectedEnd - contentBudget;
		} else {
			windowStart = selectedStart;
		}
		windowStart = Math.max(0, Math.min(windowStart, Math.max(0, allRows.length - contentBudget)));
		const nextAbove = windowStart > 0;
		const nextBelow = windowStart + contentBudget < allRows.length;
		if (nextAbove === hasAbove && nextBelow === hasBelow) break;
		hasAbove = nextAbove;
		hasBelow = nextBelow;
	}

	const contentBudget = budgetFor(hasAbove, hasBelow);
	const windowEnd = Math.min(allRows.length, windowStart + contentBudget);
	const out: string[] = [];
	if (hasAbove) out.push(widthOps.truncate(theme.fg("dim", "  ↑ more above"), innerWidth));
	out.push(...allRows.slice(windowStart, windowEnd));
	if (windowEnd < allRows.length) out.push(widthOps.truncate(theme.fg("dim", "  ↓ more below"), innerWidth));
	return out;
}

function formatUnclippedUrlLines(
	url: string,
	maxWidth: number,
	indent: string,
	theme: RenderTheme,
	widthOps: WidthOps,
): string[] {
	if (indent.length + url.length <= maxWidth) {
		return [`${indent}${theme.fg("mdLink", url)}`];
	}
	if (url.length <= maxWidth) {
		return [theme.fg("mdLink", url)];
	}
	// Ultra-narrow terminal fallback: hard-wrap URL so every character remains visible.
	const chunkWidth = Math.max(1, maxWidth);
	const out: string[] = [];
	for (let i = 0; i < url.length; i += chunkWidth) {
		out.push(theme.fg("mdLink", url.slice(i, i + chunkWidth)));
	}
	return out;
}

function formatStateGlyph(state: PrState, theme: RenderTheme): string {
	switch (state) {
		case "OPEN":
			return theme.fg("success", "●");
		case "DRAFT":
			return theme.fg("muted", "◌");
		case "MERGED":
			return theme.fg("accent", "◆");
		case "CLOSED":
			return theme.fg("error", "✕");
		default:
			return theme.fg("dim", "?");
	}
}

function formatStatePill(state: PrState, theme: RenderTheme): string {
	switch (state) {
		case "OPEN":
			return theme.fg("success", "[OPEN]");
		case "DRAFT":
			return theme.fg("muted", "[DRAFT]");
		case "MERGED":
			return theme.fg("accent", "[MERGED]");
		case "CLOSED":
			return theme.fg("error", "[CLOSED]");
		default:
			return theme.fg("dim", "[PR]");
	}
}

function buildTopBorder(
	boxWidth: number,
	leftTitle: string,
	rightMeta: string,
	theme: RenderTheme,
	widthOps: WidthOps,
): string {
	const border = (s: string) => theme.fg("borderAccent", s);
	const leftStyled = theme.bold(theme.fg("accent", leftTitle));
	const rightStyled = theme.fg("dim", rightMeta);
	const used = 2 + 1 + widthOps.visibleWidth(leftTitle) + widthOps.visibleWidth(rightMeta) + 1;
	if (used <= boxWidth) {
		const fill = "─".repeat(boxWidth - used);
		return `${border("╭─")}${leftStyled}${border(fill)}${rightStyled}${border("─╮")}`;
	}
	const fallbackFill = Math.max(0, boxWidth - 3 - widthOps.visibleWidth(leftTitle));
	return `${border("╭─")}${widthOps.truncate(leftStyled, Math.max(1, boxWidth - 3))}${border(`${"─".repeat(fallbackFill)}╮`)}`;
}

function frameRow(
	content: string,
	innerWidth: number,
	border: (s: string) => string,
	widthOps: WidthOps,
): string {
	const vis = widthOps.visibleWidth(content);
	const fitted = vis > innerWidth ? widthOps.truncate(content, innerWidth) : content;
	const pad = " ".repeat(Math.max(0, innerWidth - widthOps.visibleWidth(fitted)));
	return `${border("│")} ${fitted}${pad} ${border("│")}`;
}

function sanitizeInline(text: string, widthOps: WidthOps): string {
	return widthOps.replaceTabs(text).replace(/[\r\n]+/g, " ").trim();
}

function wrapPlainText(text: string, maxWidth: number, widthOps: WidthOps): string[] {
	if (widthOps.visibleWidth(text) <= maxWidth) return [text];
	const words = text.split(/\s+/).filter(Boolean);
	const lines: string[] = [];
	let current = "";

	const pushHardWrapped = (word: string) => {
		let chunk = "";
		for (const cp of Array.from(word)) {
			if (chunk && widthOps.visibleWidth(chunk + cp) > maxWidth) {
				lines.push(chunk);
				chunk = cp;
			} else {
				chunk += cp;
			}
		}
		if (chunk) current = chunk;
	};

	for (const word of words) {
		if (!current) {
			if (widthOps.visibleWidth(word) <= maxWidth) {
				current = word;
			} else {
				pushHardWrapped(word);
			}
			continue;
		}
		if (widthOps.visibleWidth(`${current} ${word}`) <= maxWidth) {
			current += ` ${word}`;
		} else {
			lines.push(current);
			current = "";
			if (widthOps.visibleWidth(word) <= maxWidth) {
				current = word;
			} else {
				pushHardWrapped(word);
			}
		}
	}
	if (current) lines.push(current);
	return lines.length > 0 ? lines : [""];
}
