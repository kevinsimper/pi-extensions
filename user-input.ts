/**
 * User-input extension - counts only what the user typed/attached.
 *
 * Adds a footer status line `U<tokens> (<n> msg)` that sums chars/4 across
 * every `role: "user"` message in the current branch. Excludes assistant
 * outputs, tool results, system prompt, and tool schemas.
 *
 * Usage: pi -e ./user-input.ts
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

const fmt = (n: number): string => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);

function userMessageChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content as Array<{ type: string; text?: string }>) {
		if (block.type === "text" && block.text) chars += block.text.length;
	}
	return chars;
}

function recompute(ctx: ExtensionContext): void {
	let chars = 0;
	let messages = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "user") {
			chars += userMessageChars(entry.message.content);
			messages++;
		}
	}
	if (messages === 0) {
		ctx.ui.setStatus("user-input", undefined);
		return;
	}
	const tokens = Math.ceil(chars / 4);
	ctx.ui.setStatus("user-input", ctx.ui.theme.fg("dim", `U${fmt(tokens)} (${messages} msg)`));
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => recompute(ctx));
	pi.on("turn_end", (_event, ctx) => recompute(ctx));
}
