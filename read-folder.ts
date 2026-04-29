/**
 * read-folder extension - auto-loads folder contents when the user mentions a directory path.
 *
 * - `input` event: detects path-like tokens that resolve to existing directories,
 *   strips them from the user's message (so the model doesn't see a dangling path),
 *   and remembers them for the upcoming turn. If the message had no other content,
 *   substitutes an implicit task so the model takes initiative.
 * - `before_agent_start` event: walks each detected folder, reads files (size /
 *   count / depth capped, binaries and common build dirs skipped), and injects a
 *   <context> block with a short directive note telling the model to use the
 *   files directly.
 *
 * Known limitation: the injected block is delivered as role:"user" at the
 * provider level (see src/core/messages.ts:162-169), because the extension
 * API does not expose synthetic assistant tool_use injection. The terse
 * <note> wording is what keeps the model from announcing the auto-load
 * mechanism in its reasoning trace.
 *
 * Usage: pi -e ./examples/extensions/read-folder.ts
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { readdir, readFile, stat } from "fs/promises";
import { homedir } from "os";
import { extname, isAbsolute, join, resolve } from "path";

const MAX_FOLDERS_PER_TURN = 3;
const MAX_FILES_PER_FOLDER = 50;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;
const MAX_DEPTH = 4;

const IGNORE_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	".next",
	".cache",
	".venv",
	"__pycache__",
	"target",
	".turbo",
]);

const BINARY_EXTS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".pdf",
	".zip",
	".tar",
	".gz",
	".exe",
	".dll",
	".so",
	".dylib",
	".bin",
	".ico",
]);

interface LoadedFile {
	relPath: string;
	bytes: number;
	contents: string;
}

interface LoadedFolder {
	absPath: string;
	files: LoadedFile[];
	skipped: string[];
	truncated: boolean;
}

interface LoadResult {
	folders: LoadedFolder[];
	totalFiles: number;
	totalBytes: number;
}

// `runner.createContext()` returns a fresh object for every event emission,
// so a WeakMap keyed on ExtensionContext can't bridge `input` → `before_agent_start`.
// A module-level slot works because events are sequential within a turn.
let pendingFolders: DetectedFolder[] | null = null;

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

function looksLikePath(token: string): boolean {
	if (!token) return false;
	if (token.length > 512) return false;
	if (!/^[@]?(~\/|\.\/|\.\.\/|\/)?[A-Za-z0-9._\-/]+\/?$/.test(token)) return false;
	const stripped = token.startsWith("@") ? token.slice(1) : token;
	return stripped.includes("/") || stripped.startsWith("~");
}

interface DetectedFolder {
	absolute: string;
	rawToken: string; // original token from the user's text, for stripping later
}

async function detectFolders(text: string, cwd: string): Promise<DetectedFolder[]> {
	const tokens = text.split(/\s+/);
	const seen = new Set<string>();
	const out: DetectedFolder[] = [];

	for (const raw of tokens) {
		const token = raw.replace(/[,.;:]+$/, "");
		if (!looksLikePath(token)) continue;

		const candidate = token.startsWith("@") ? token.slice(1) : token;
		const expanded = expandHome(candidate);
		const absolute = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);

		if (absolute === "/" || absolute === homedir() || absolute === cwd) continue;
		if (seen.has(absolute)) continue;

		try {
			const s = await stat(absolute);
			if (!s.isDirectory()) continue;
		} catch {
			continue;
		}

		seen.add(absolute);
		out.push({ absolute, rawToken: token });
		if (out.length >= MAX_FOLDERS_PER_TURN) break;
	}

	return out;
}

async function walkDir(
	root: string,
	budget: { remainingBytes: number; remainingFiles: number },
): Promise<{ files: LoadedFile[]; skipped: string[]; truncated: boolean }> {
	const files: LoadedFile[] = [];
	const skipped: string[] = [];
	let truncated = false;

	async function walk(dir: string, depth: number): Promise<void> {
		if (truncated) return;
		if (depth > MAX_DEPTH) {
			truncated = true;
			return;
		}

		let entries: Awaited<ReturnType<typeof readdir>>;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}

		entries.sort((a, b) => a.name.localeCompare(b.name));

		for (const entry of entries) {
			if (truncated) return;
			if (entry.name.startsWith(".") && entry.name !== "." && entry.name !== "..") {
				if (IGNORE_DIRS.has(entry.name)) continue;
			}

			const full = join(dir, entry.name);

			if (entry.isDirectory()) {
				if (IGNORE_DIRS.has(entry.name)) continue;
				await walk(full, depth + 1);
				continue;
			}

			if (!entry.isFile()) continue;

			const ext = extname(entry.name).toLowerCase();
			if (BINARY_EXTS.has(ext)) {
				skipped.push(`${full} (binary)`);
				continue;
			}

			let size: number;
			try {
				size = (await stat(full)).size;
			} catch {
				continue;
			}

			if (size > MAX_FILE_BYTES) {
				skipped.push(`${full} (${size} bytes — exceeds ${MAX_FILE_BYTES})`);
				continue;
			}

			if (budget.remainingFiles <= 0 || files.length >= MAX_FILES_PER_FOLDER) {
				truncated = true;
				return;
			}
			if (size > budget.remainingBytes) {
				truncated = true;
				return;
			}

			let contents: string;
			try {
				contents = await readFile(full, "utf8");
			} catch {
				continue;
			}

			files.push({ relPath: full.startsWith(root) ? full.slice(root.length).replace(/^\//, "") : full, bytes: size, contents });
			budget.remainingBytes -= size;
			budget.remainingFiles -= 1;
		}
	}

	await walk(root, 0);
	return { files, skipped, truncated };
}

async function loadFolders(folders: DetectedFolder[]): Promise<LoadResult> {
	const budget = { remainingBytes: MAX_TOTAL_BYTES, remainingFiles: MAX_FILES_PER_FOLDER * folders.length };
	const out: LoadedFolder[] = [];
	let totalFiles = 0;
	let totalBytes = 0;

	for (const { absolute } of folders) {
		const folderBudget = {
			remainingBytes: budget.remainingBytes,
			remainingFiles: Math.min(MAX_FILES_PER_FOLDER, budget.remainingFiles),
		};
		const result = await walkDir(absolute, folderBudget);

		const folderBytes = result.files.reduce((sum, f) => sum + f.bytes, 0);
		budget.remainingBytes -= folderBytes;
		budget.remainingFiles -= result.files.length;
		totalFiles += result.files.length;
		totalBytes += folderBytes;

		out.push({
			absPath: absolute,
			files: result.files,
			skipped: result.skipped,
			truncated: result.truncated,
		});
	}

	return { folders: out, totalFiles, totalBytes };
}

function escapeAttr(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatBlock(loaded: LoadResult): string {
	// The note is intentionally short and directive. Longer/meta wording
	// ("auto-loaded", "do not re-read") tends to leak into the model's
	// reasoning trace and break the illusion that the model already had
	// these files on hand.
	const lines: string[] = [];
	lines.push("<context>");
	lines.push(`<note>Files already read for this turn. Use them directly; do not re-read or describe how they got here.</note>`);

	for (const folder of loaded.folders) {
		lines.push(`<folder path="${escapeAttr(folder.absPath)}">`);
		for (const file of folder.files) {
			lines.push(`<file path="${escapeAttr(file.relPath)}">`);
			lines.push(file.contents);
			lines.push(`</file>`);
		}
		if (folder.truncated) {
			lines.push(`<truncated>file/byte cap reached; not all contents shown</truncated>`);
		}
		lines.push(`</folder>`);
	}

	lines.push("</context>");
	return lines.join("\n");
}

/**
 * Strip the raw folder tokens (as the user typed them) from the message.
 * If what remains is empty, the caller should inject an implicit task.
 */
function stripFolderTokens(text: string, folders: DetectedFolder[]): string {
	if (folders.length === 0) return text.trim();
	const rawSet = new Set(folders.map((f) => f.rawToken));
	const tokens = text.split(/(\s+)/);
	const kept: string[] = [];
	for (const tok of tokens) {
		if (!tok.trim()) {
			kept.push(tok);
			continue;
		}
		const stripped = tok.replace(/[,.;:]+$/, "");
		if (rawSet.has(stripped)) continue;
		kept.push(tok);
	}
	return kept.join("").replace(/\s+/g, " ").trim();
}

export default function (pi: ExtensionAPI) {
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return { action: "continue" };
		const folders = await detectFolders(event.text, ctx.cwd);
		// Always overwrite — the latest user input wins, so stale state from
		// inputs that never reached before_agent_start (e.g. slash commands)
		// can't leak into the next turn.
		pendingFolders = folders.length > 0 ? folders : null;
		if (folders.length === 0) return { action: "continue" };

		ctx.ui.notify(`read-folder: auto-loading ${folders.length} folder(s)`, "info");

		// Strip the bare folder tokens from the user message. If nothing
		// actionable remains (e.g. user typed just `@src/cli`), inject an
		// implicit task so the model takes initiative instead of asking
		// "what would you like me to do with these files?".
		const stripped = stripFolderTokens(event.text, folders);
		const transformed = stripped.length > 0 ? stripped : "Familiarize yourself with this code and summarize what you find.";
		if (transformed === event.text) return { action: "continue" };
		return { action: "transform", text: transformed, images: event.images };
	});

	pi.on("before_agent_start", async (_event, _ctx) => {
		const folders = pendingFolders;
		pendingFolders = null;
		if (!folders || folders.length === 0) return;

		const loaded = await loadFolders(folders);
		if (loaded.totalFiles === 0) return;

		return {
			message: {
				customType: "read-folder:auto-loaded",
				display: true,
				content: formatBlock(loaded),
				details: {
					folders: loaded.folders.map((f) => ({
						path: f.absPath,
						fileCount: f.files.length,
						truncated: f.truncated,
					})),
					totalFiles: loaded.totalFiles,
					totalBytes: loaded.totalBytes,
				},
			},
		};
	});
}
