/**
 * Archive sessions out of /resume. Tools and commands let the user or agent
 * archive, unarchive, list, and restore sessions (/archive, /unarchive,
 * /archives, archive_session, unarchive_session, list_archived_sessions). The
 * session file only leaves pi's sessions tree when the session closes, so
 * nothing is pulled from under the session manager; the [ARCHIVE] tag in the
 * name is the durable marker.
 *
 * archive/index.json maps each archived file to the name it had at archive
 * time plus its archive date (session names usually live near the head of the
 * file, unreachable from a tail scan); stat mtime is the fallback for both.
 *
 * The /archives picker is a custom TUI component (SelectList based, so it
 * scrolls) with type-to-filter, a current-cwd/all scope toggle (tab, like
 * /resume) and a date/name sort toggle (ctrl+s, like /resume's sort toggle).
 */
import {
	DynamicBorder,
	getAgentDir,
	getSelectListTheme,
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionInfo,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type Component,
	type KeybindingsManager,
	Input,
	type SelectItem,
	SelectList,
	Text,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const ARCHIVE_TAG = "[ARCHIVE] ";
const ARCHIVE_TAG_TRIMMED = ARCHIVE_TAG.trim();
const RESTORE_AND_RESUME = "Restore and resume";
const RESUME_KEEP_ARCHIVED = "Resume, keep archived";
const RESTORE_ONLY = "Restore only";
const RESUME_LIVE_COPY = "Resume the live copy";
const CANCEL = "Cancel";
const MAX_VISIBLE = 12;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const MAX_AMBIGUOUS_CANDIDATES = 10;
type Scope = "current" | "all";
type SortMode = "date" | "name";

interface IndexEntry {
	name: string;
	cwd: string;
	archivedAt: string;
}

function archiveRoot(): string {
	return join(getAgentDir(), "sessions-archive");
}

function indexPath(): string {
	return join(archiveRoot(), "index.json");
}

function readIndex(): Record<string, IndexEntry> {
	try {
		return JSON.parse(readFileSync(indexPath(), "utf8"));
	} catch {
		return {};
	}
}

function writeIndex(entries: Record<string, IndexEntry>): void {
	writeFileSync(indexPath(), JSON.stringify(entries, null, "\t"));
}

// Same encoding pi uses for per-cwd session subdirectories.
export function cwdDirName(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function isTagged(name: string | undefined): boolean {
	if (!name) return false;
	return name === ARCHIVE_TAG_TRIMMED || name.startsWith(ARCHIVE_TAG);
}

export function untagged(name: string | undefined): string {
	let result = (name ?? "").trim();
	while (isTagged(result)) {
		result = result.slice(ARCHIVE_TAG_TRIMMED.length).trim();
	}
	return result;
}

export function tagged(name: string | undefined): string {
	const base = untagged(name);
	return `${ARCHIVE_TAG}${base}`.trim();
}

/** First JSONL line holds the session header, including the cwd it was born in. */
function headerCwd(file: string): string | undefined {
	try {
		const firstLine = readFileSync(file, "utf8").slice(0, 4096).split("\n")[0];
		const header = JSON.parse(firstLine);
		return typeof header?.cwd === "string" ? header.cwd : undefined;
	} catch {
		return undefined;
	}
}

export function cleanName(name: string | undefined): string {
	const cleaned = untagged((name ?? "").replaceAll(ARCHIVE_TAG, ""));
	return (cleaned || "(unnamed)").replace(/^["']|["']$/g, "");
}

function normalizeCwd(cwd: string): string {
	return resolve(cwd);
}

export function relativeTime(date: Date): string {
	const sec = Math.floor((Date.now() - date.getTime()) / 1000);
	if (sec < 60) return "just now";
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m ago`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr}h ago`;
	return `${Math.floor(hr / 24)}d ago`;
}

/**
 * Strip the [ARCHIVE] tag from the last session_info name, editing the file
 * in place (temp file + rename so a crash cannot truncate it). Restoring
 * needs this: a restored file that keeps the tag would be re-archived on its
 * next close by the self-heal logic. Best effort; the move already succeeded.
 */
function stripTagInFile(file: string): void {
	try {
		const lines = readFileSync(file, "utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i];
			if (!line.includes('"type":"session_info"')) continue;
			const match = line.match(/"name":"((?:[^"\\]|\\.)*)"/);
			if (!match) return;
			const decoded = JSON.parse(`"${match[1]}"`);
			if (!isTagged(decoded)) return;
			const stripped = JSON.stringify(untagged(decoded)).slice(1, -1);
			lines[i] = line.replace(`"name":"${match[1]}"`, `"name":"${stripped}"`);
			const tmp = `${file}.session-archive-tmp`;
			writeFileSync(tmp, lines.join("\n"));
			renameSync(tmp, file);
			return;
		}
	} catch {
		// best effort: the file is already restored to the live tree
	}
}

function filesDiffer(a: string, b: string): boolean {
	try {
		return !readFileSync(a).equals(readFileSync(b));
	} catch {
		return true;
	}
}

export function sessionIdFromFile(file: string): string {
	return basename(file, ".jsonl").split("_").pop() ?? "";
}

function parentSessionId(metaFile: string): string | undefined {
	try {
		return JSON.parse(readFileSync(metaFile, "utf8")).parentSessionId;
	} catch {
		return undefined;
	}
}

const SUBAGENT_ARTIFACT_SUFFIX = /^_(?:input\.md|output\.md|meta\.json|transcript\.jsonl)$/;

/**
 * Paths, relative to a per-cwd sessions dir, that belong to a session beside its
 * file: its `<file>/` dir (subagent runs, forks), its subagent-artifacts runs, and its agent-browser screenshots.
 */
export function findCompanions(dir: string, file: string): string[] {
	const id = sessionIdFromFile(file);
	const found = [basename(file, ".jsonl"), join(".pi-agent-browser-artifacts", id)].filter((rel) =>
		existsSync(join(dir, rel)),
	);
	const artifactsDir = join(dir, "subagent-artifacts");
	if (!existsSync(artifactsDir)) return found;
	const names = readdirSync(artifactsDir);
	for (const meta of names.filter((name) => name.endsWith("_meta.json"))) {
		if (parentSessionId(join(artifactsDir, meta)) !== id) continue;
		const run = meta.slice(0, -"_meta.json".length);
		for (const name of names) {
			if (name.startsWith(run) && SUBAGENT_ARTIFACT_SUFFIX.test(name.slice(run.length))) {
				found.push(join("subagent-artifacts", name));
			}
		}
	}
	return found;
}

/** Best effort: a companion whose destination already exists stays where it is. */
export function moveCompanions(fromDir: string, toDir: string, file: string): void {
	for (const rel of findCompanions(fromDir, file)) {
		const target = join(toDir, rel);
		if (existsSync(target)) continue;
		try {
			mkdirSync(dirname(target), { recursive: true });
			renameSync(join(fromDir, rel), target);
		} catch {}
	}
}

function parseEntries(file: string): { id?: string; parentId?: string | null; type?: string }[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			try {
				return JSON.parse(line);
			} catch {
				return {};
			}
		});
}

/**
 * A headerless file at the live path is the tail pi kept writing after an
 * earlier move: append it to the archived copy when all its entries chain onto it.
 */
export function appendIfContinuation(fragment: string, archived: string): boolean {
	const tail = parseEntries(fragment);
	if (tail.length === 0 || tail[0].type === "session") return false;
	const archivedIds = new Set(parseEntries(archived).map((entry) => entry.id));
	const tailIds = new Set(tail.map((entry) => entry.id));
	const parents = tail.map((entry) => entry.parentId).filter((id): id is string => typeof id === "string");
	if (!parents.some((id) => archivedIds.has(id))) return false;
	if (!parents.every((id) => archivedIds.has(id) || tailIds.has(id))) return false;
	const separator = readFileSync(archived, "utf8").endsWith("\n") ? "" : "\n";
	appendFileSync(archived, separator + readFileSync(fragment, "utf8"));
	unlinkSync(fragment);
	return true;
}

function indexKeyOf(index: Record<string, IndexEntry>, archivedFile: string): string | undefined {
	return Object.keys(index).find((key) => join(archiveRoot(), key) === archivedFile);
}

/**
 * With `keepTag`, the session keeps its [ARCHIVE] tag and goes back to the archive when it closes.
 */
export function restoreArchived(archivedFile: string, targetDir: string, keepTag: boolean): string {
	mkdirSync(targetDir, { recursive: true });
	const target = join(targetDir, basename(archivedFile));
	renameSync(archivedFile, target);
	moveCompanions(dirname(archivedFile), targetDir, archivedFile);
	const index = readIndex();
	const rel = indexKeyOf(index, archivedFile);
	if (rel) {
		delete index[rel];
		writeIndex(index);
	}
	if (!keepTag) stripTagInFile(target);
	return target;
}

/**
 * Scrollable, filterable archive picker. Scopes to the current cwd by default
 * (tab toggles to all), sorts by archive date (ctrl+s toggles to name), and
 * filters on name or first message as you type.
 */
class ArchivePicker implements Component {
	private readonly all: SessionInfo[];
	private readonly archiveDates: Map<string, Date>;
	private readonly currentCwd: string;
	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly kb: KeybindingsManager;
	private readonly search = new Input({ prompt: "filter: " });
	private readonly onSelect: (session: SessionInfo) => void;
	private readonly onCancel: () => void;
	private scope: Scope = "current";
	private sortMode: SortMode = "date";
	private filtered: SelectItem[] = [];
	private byPath = new Map<string, SessionInfo>();
	private list: SelectList;
	private selectedIndex = 0;

	constructor(options: {
		sessions: SessionInfo[];
		archiveDates: Map<string, Date>;
		currentCwd: string;
		theme: Theme;
		tui: TUI;
		keybindings: KeybindingsManager;
		onSelect: (session: SessionInfo) => void;
		onCancel: () => void;
	}) {
		this.all = options.sessions;
		this.archiveDates = options.archiveDates;
		this.currentCwd = options.currentCwd;
		this.theme = options.theme;
		this.tui = options.tui;
		this.kb = options.keybindings;
		this.onSelect = options.onSelect;
		this.onCancel = options.onCancel;
		this.list = this.buildList();
	}

	private visible(): SessionInfo[] {
		return filterArchivedSessions(this.all, this.archiveDates, {
			scope: this.scope,
			currentCwd: this.currentCwd,
			query: this.search.getValue(),
			sortMode: this.sortMode,
		});
	}

	private buildList(): SelectList {
		const items = this.visible();
		this.filtered = items.map((s) => ({
			value: s.path,
			label: cleanName(s.name),
			description: `${relativeTime(archiveDateOf(s, this.archiveDates))}  ·  ${s.cwd || "(unknown cwd)"}`,
		}));
		this.byPath = new Map(items.map((s) => [s.path, s]));
		this.selectedIndex = 0;
		const list = new SelectList(this.filtered, MAX_VISIBLE, getSelectListTheme());
		list.onSelect = (item) => {
			const session = this.byPath.get(item.value);
			if (session) this.onSelect(session);
		};
		list.onCancel = () => this.onCancel();
		return list;
	}

	private rebuild(): void {
		this.list = this.buildList();
		this.tui.requestRender();
	}

	/** Mouse wheel/clicks move SelectList's internal index; keep our mirror in sync. */
	private syncIndex(): void {
		const selected = this.list.getSelectedItem();
		this.selectedIndex = selected ? this.filtered.findIndex((i) => i.value === selected.value) : 0;
	}

	private moveSelection(delta: number): void {
		const target = Math.max(0, Math.min(this.filtered.length - 1, this.selectedIndex + delta));
		this.list.setSelectedIndex(target);
		this.selectedIndex = target;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.kb.matches(data, "app.session.toggleSort")) {
			this.sortMode = this.sortMode === "date" ? "name" : "date";
			this.rebuild();
			return;
		}
		if (this.kb.matches(data, "tui.input.tab")) {
			this.scope = this.scope === "current" ? "all" : "current";
			this.rebuild();
			return;
		}
		if (this.kb.matches(data, "tui.select.pageUp")) {
			this.moveSelection(-MAX_VISIBLE);
			return;
		}
		if (this.kb.matches(data, "tui.select.pageDown")) {
			this.moveSelection(MAX_VISIBLE);
			return;
		}
		if (
			this.kb.matches(data, "tui.select.up") ||
			this.kb.matches(data, "tui.select.down") ||
			this.kb.matches(data, "tui.select.confirm") ||
			this.kb.matches(data, "tui.select.cancel")
		) {
			this.list.handleInput(data);
			this.syncIndex();
			this.tui.requestRender();
			return;
		}
		const before = this.search.getValue();
		this.search.handleInput(data);
		if (this.search.getValue() !== before) this.rebuild();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const result = this.list.handleMouse(event);
		this.syncIndex();
		if (result?.render) this.tui.requestRender();
		return result;
	}

	/** Called on theme changes; rebuild so the list picks up the new theme. */
	invalidate(): void {
		this.list = this.buildList();
	}

	render(width: number): string[] {
		const lines: string[] = [];
		const border = (s: string) => this.theme.fg("accent", s);
		lines.push(...new DynamicBorder(border).render(width));
		const count = this.filtered.length;
		const scopeLabel = this.scope === "current" ? "current dir" : "all";
		const sortLabel = this.sortMode === "date" ? "archive date" : "name";
		const header = `${this.theme.fg("accent", this.theme.bold("Archived sessions"))}  ${this.theme.fg(
			"dim",
			`(${count} · scope: ${scopeLabel} · sort: ${sortLabel})`,
		)}`;
		lines.push(...new Text(header, 1, 0).render(width));
		lines.push(...this.search.render(width));
		if (count === 0) {
			lines.push(...new Text(this.theme.fg("muted", "No archived sessions match."), 1, 0).render(width));
		} else {
			lines.push(...this.list.render(width));
		}
		lines.push(
			...new Text(
				this.theme.fg("dim", "type to filter · tab scope · ctrl+s sort · enter resume · esc cancel"),
				1,
				0,
			).render(width),
		);
		lines.push(...new DynamicBorder(border).render(width));
		return lines;
	}
}

function archiveDateOf(info: SessionInfo, archiveDates: Map<string, Date>): Date {
	const fromIndex = archiveDates.get(info.path);
	if (fromIndex) return fromIndex;
	try {
		return statSync(info.path).mtime;
	} catch {
		return info.modified ?? new Date(0);
	}
}

function filterArchivedSessions(
	sessions: SessionInfo[],
	archiveDates: Map<string, Date>,
	options: { scope: Scope; currentCwd: string; query?: string; sortMode: SortMode },
): SessionInfo[] {
	const query = (options.query ?? "").trim().toLowerCase();
	let items = sessions.filter(
		(s) => options.scope === "all" || (s.cwd && normalizeCwd(s.cwd) === normalizeCwd(options.currentCwd)),
	);
	if (query) {
		items = items.filter(
			(s) =>
				cleanName(s.name).toLowerCase().includes(query) ||
				(s.firstMessage ?? "").toLowerCase().includes(query) ||
				sessionIdFromFile(s.path).toLowerCase().includes(query),
		);
	}
	if (options.sortMode === "date") {
		return [...items].sort((a, b) => archiveDateOf(b, archiveDates).getTime() - archiveDateOf(a, archiveDates).getTime());
	}
	return [...items].sort((a, b) => {
		const nameA = cleanName(a.name);
		const nameB = cleanName(b.name);
		const unnamedA = nameA === "(unnamed)";
		const unnamedB = nameB === "(unnamed)";
		if (unnamedA !== unnamedB) return unnamedA ? 1 : -1;
		return nameA.localeCompare(nameB);
	});
}

export function findArchivedMatches(sessions: SessionInfo[], query: string): SessionInfo[] {
	const trimmed = query.trim();
	if (!trimmed) return [];
	const lower = trimmed.toLowerCase();
	const resolvedQuery = resolve(trimmed);
	const byPath = sessions.filter((s) => resolve(s.path) === resolvedQuery || basename(s.path) === trimmed);
	if (byPath.length > 0) return byPath;
	const byExactId = sessions.filter((s) => sessionIdFromFile(s.path).toLowerCase() === lower);
	if (byExactId.length > 0) return byExactId;
	const byIdPrefix = sessions.filter((s) => sessionIdFromFile(s.path).toLowerCase().startsWith(lower));
	if (byIdPrefix.length > 0) return byIdPrefix;
	return sessions.filter((s) => cleanName(s.name).toLowerCase().includes(lower));
}

type RestoreTarget =
	| { ok: true; archivedFile: string; cwd: string; targetDir: string; target: string }
	| { ok: false; reason: "missing" | "unreadable_cwd" | "live_exists"; message: string; target?: string };

function resolveRestoreTarget(chosen: SessionInfo, index: Record<string, IndexEntry>): RestoreTarget {
	const archivedFile = chosen.path;
	if (!existsSync(archivedFile)) {
		return { ok: false, reason: "missing", message: "Archived file no longer on disk" };
	}
	const rel = indexKeyOf(index, archivedFile);
	const cwd = chosen.cwd || headerCwd(archivedFile) || (rel ? index[rel]?.cwd : undefined);
	if (!cwd) {
		return {
			ok: false,
			reason: "unreadable_cwd",
			message: "Session header unreadable; resume it with: pi --session <file>",
		};
	}
	const targetDir = join(getAgentDir(), "sessions", cwdDirName(cwd));
	const target = join(targetDir, basename(archivedFile));
	if (existsSync(target)) {
		return {
			ok: false,
			reason: "live_exists",
			message: `A live copy of this session already exists at ${target}; the archived copy stays in place.`,
			target,
		};
	}
	return { ok: true, archivedFile, cwd, targetDir, target };
}

/** Load every archived session, with its archive date from the index when known. */
async function loadArchivedSessions(): Promise<{ sessions: SessionInfo[]; archiveDates: Map<string, Date> } | null> {
	const root = archiveRoot();
	if (!existsSync(root)) return null;
	const archiveDates = new Map<string, Date>();
	const index = readIndex();
	for (const [rel, entry] of Object.entries(index)) {
		archiveDates.set(join(root, rel), new Date(entry.archivedAt));
	}
	const dirs = [
		root,
		...readdirSync(root, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => join(root, e.name)),
	];
	const loaded = await Promise.all(dirs.map((dir) => SessionManager.listAll(dir)));
	const sessions = loaded.flat();
	return sessions.length > 0 ? { sessions, archiveDates } : null;
}

function clampLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
	return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(limit)));
}

function formatArchivedLine(session: SessionInfo, archiveDates: Map<string, Date>): string {
	const id = sessionIdFromFile(session.path);
	const date = archiveDateOf(session, archiveDates);
	return `- ${id}  |  ${cleanName(session.name)}  |  ${relativeTime(date)} (${date.toISOString()})  |  ${session.cwd || "(unknown cwd)"}`;
}

export default function sessionArchive(pi: ExtensionAPI) {
	let archiveOnShutdown = false;

	function isCurrentArchived(): boolean {
		return archiveOnShutdown || isTagged(pi.getSessionName());
	}

	function archive(ctx: { ui: { notify: (message: string, type?: "info" | "warning" | "error") => void } }): string {
		pi.setSessionName(tagged(pi.getSessionName()));
		archiveOnShutdown = true;
		const message = "Session archived: tagged [ARCHIVE] now, leaves /resume once the session closes.";
		ctx.ui.notify(message, "info");
		return message;
	}

	function unarchiveCurrent(ctx: {
		ui: { notify: (message: string, type?: "info" | "warning" | "error") => void };
	}): { changed: boolean; message: string } {
		if (!isCurrentArchived()) {
			return { changed: false, message: "Session is not archived." };
		}
		const currentName = pi.getSessionName();
		const hadTag = isTagged(currentName);
		if (hadTag) pi.setSessionName(untagged(currentName));
		archiveOnShutdown = false;
		const message = hadTag
			? "Session unarchived: removed [ARCHIVE] tag, stays in /resume when it closes."
			: "Session unarchived: stays in /resume when it closes.";
		ctx.ui.notify(message, "info");
		return { changed: true, message };
	}

	async function unarchiveByQuery(query: string, ctx: ExtensionContext) {
		const trimmed = query.trim();
		if (!trimmed) {
			const result = unarchiveCurrent(ctx);
			return { content: [{ type: "text" as const, text: result.message }], details: { scope: "current", ...result } };
		}

		const currentFile = ctx.sessionManager.getSessionFile();
		const currentId = currentFile ? sessionIdFromFile(currentFile) : "";
		const lower = trimmed.toLowerCase();
		const matchesCurrentExact =
			Boolean(currentFile) &&
			(resolve(trimmed) === resolve(currentFile!) ||
				basename(currentFile!) === trimmed ||
				(currentId !== "" && currentId.toLowerCase() === lower));
		if (matchesCurrentExact) {
			const result = unarchiveCurrent(ctx);
			return { content: [{ type: "text" as const, text: result.message }], details: { scope: "current", ...result } };
		}

		const matchesCurrentPrefix =
			isCurrentArchived() && currentId !== "" && currentId.toLowerCase().startsWith(lower);
		const matchesCurrentName =
			isCurrentArchived() && cleanName(pi.getSessionName()).toLowerCase().includes(lower);

		const loaded = await loadArchivedSessions();
		const storedMatches = loaded ? findArchivedMatches(loaded.sessions, trimmed) : [];
		const otherStoredMatches = storedMatches.filter(
			(s) => !currentId || sessionIdFromFile(s.path).toLowerCase() !== currentId.toLowerCase(),
		);

		if (otherStoredMatches.length === 0) {
			if (matchesCurrentPrefix || matchesCurrentName) {
				const result = unarchiveCurrent(ctx);
				return { content: [{ type: "text" as const, text: result.message }], details: { scope: "current", ...result } };
			}
			if (storedMatches.length === 0) {
				const text = loaded
					? `No archived session matches "${trimmed}". Use list_archived_sessions to browse available archives.`
					: "No archived sessions found.";
				return { content: [{ type: "text" as const, text }], details: { restored: false, reason: "not_found" } };
			}
		}

		const matchedByIdOrPath = storedMatches.every((s) => {
			const id = sessionIdFromFile(s.path).toLowerCase();
			return resolve(s.path) === resolve(trimmed) || basename(s.path) === trimmed || id.startsWith(lower);
		});
		const currentIsAmbiguous =
			otherStoredMatches.length > 0 && (matchedByIdOrPath ? matchesCurrentPrefix : matchesCurrentPrefix || matchesCurrentName);
		if (storedMatches.length > 1 || currentIsAmbiguous) {
			const sorted = [...storedMatches].sort(
				(a, b) => archiveDateOf(b, loaded!.archiveDates).getTime() - archiveDateOf(a, loaded!.archiveDates).getTime(),
			);
			const lines = sorted.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((s) => formatArchivedLine(s, loaded!.archiveDates));
			if (currentIsAmbiguous) {
				lines.unshift(`- ${currentId}  |  ${cleanName(pi.getSessionName())}  |  current session (pending archive)`);
			}
			const extra =
				sorted.length > MAX_AMBIGUOUS_CANDIDATES
					? `\n...and ${sorted.length - MAX_AMBIGUOUS_CANDIDATES} more.`
					: "";
			const text = `Multiple sessions match "${trimmed}". Specify a more specific session ID:\n${lines.join("\n")}${extra}`;
			return { content: [{ type: "text" as const, text }], details: { restored: false, reason: "ambiguous" } };
		}

		const chosen = storedMatches[0];
		const resolved = resolveRestoreTarget(chosen, readIndex());
		if (!resolved.ok) {
			return {
				content: [{ type: "text" as const, text: resolved.message }],
				details: { restored: false, reason: resolved.reason, ...(resolved.target ? { target: resolved.target } : {}) },
			};
		}

		const restoredPath = restoreArchived(resolved.archivedFile, resolved.targetDir, false);
		const name = cleanName(chosen.name);
		const id = sessionIdFromFile(restoredPath);
		const text = `Restored archived session "${name}" (${id}) to /resume (${restoredPath}).`;
		ctx.ui.notify(`Restored "${name}" to /resume`, "info");
		return {
			content: [{ type: "text" as const, text }],
			details: { restored: true, id, name, cwd: resolved.cwd, path: restoredPath },
		};
	}

	async function openArchivePicker(ctx: ExtensionCommandContext): Promise<void> {
		const loaded = await loadArchivedSessions();
		if (!loaded) {
			ctx.ui.notify("No archived sessions yet", "info");
			return;
		}
		const { sessions, archiveDates } = loaded;
		const index = readIndex();

		let chosen: SessionInfo | undefined;
		if (ctx.mode === "tui") {
			chosen =
				(await ctx.ui.custom<SessionInfo | null>((tui, theme, keybindings, done) => {
					return new ArchivePicker({
						sessions,
						archiveDates,
						currentCwd: ctx.cwd,
						theme,
						tui,
						keybindings,
						onSelect: (session) => done(session),
						onCancel: () => done(null),
					});
				})) ?? undefined;
		} else {
			// Non-TUI (rpc/json/print): no custom components, fall back to a flat list.
			const options = sessions.map(
				(s) => `${cleanName(s.name)}  ·  ${s.cwd || "?"}  ·  ${relativeTime(archiveDateOf(s, archiveDates))}`,
			);
			const choice = await ctx.ui.select("Resume an archived session (Enter to resume, Esc to cancel)", options);
			if (choice === undefined) return;
			chosen = sessions[options.indexOf(choice)];
		}
		if (!chosen) return;

		const resolved = resolveRestoreTarget(chosen, index);
		if (!resolved.ok) {
			if (resolved.reason === "live_exists" && resolved.target) {
				// The session file already exists in the live tree (e.g. the session
				// kept running after an archive attempt). Resume that copy and leave
				// the archived one plus its index entry; the next shutdown of the
				// live copy supersedes the stale archive.
				const action = await ctx.ui.select("A live copy of this session exists; the archived copy stays in place", [
					RESUME_LIVE_COPY,
					CANCEL,
				]);
				if (action === RESUME_LIVE_COPY) await ctx.switchSession(resolved.target);
				return;
			}
			ctx.ui.notify(resolved.message, "warning");
			return;
		}

		const action = await ctx.ui.select(`${cleanName(chosen.name)}: what now?`, [
			RESTORE_AND_RESUME,
			RESUME_KEEP_ARCHIVED,
			RESTORE_ONLY,
			CANCEL,
		]);
		if (action === undefined || action === CANCEL) return;

		restoreArchived(resolved.archivedFile, resolved.targetDir, action === RESUME_KEEP_ARCHIVED);
		if (action === RESTORE_ONLY) {
			ctx.ui.notify("Restored to /resume", "info");
			return;
		}
		if (action === RESUME_KEEP_ARCHIVED) ctx.ui.notify("Resuming; back to the archive when it closes", "info");
		await ctx.switchSession(resolved.target);
	}

	pi.registerTool({
		name: "archive_session",
		label: "Archive session",
		description:
			"Archive the current session when the user says the work on it is done (\"we're done\", \"archive this session\"). Tags it [ARCHIVE] and moves it out of /resume once the session closes. Takes no arguments.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			return { content: [{ type: "text", text: archive(ctx) }], details: {} };
		},
	});

	pi.registerTool({
		name: "unarchive_session",
		label: "Unarchive session",
		description:
			"Unarchive the current session immediately (removes the [ARCHIVE] tag and keeps it in /resume on close) when called without arguments, or restore a previously archived session back to /resume by session ID, ID prefix, file path, or name.",
		parameters: Type.Object({
			session: Type.Optional(
				Type.String({
					description:
						"Optional session ID, ID prefix, archived file path, or name to restore from the archive. Omit to unarchive the current session.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!params.session) {
				const result = unarchiveCurrent(ctx);
				return { content: [{ type: "text", text: result.message }], details: { scope: "current", ...result } };
			}
			return unarchiveByQuery(params.session, ctx);
		},
	});

	pi.registerTool({
		name: "list_archived_sessions",
		label: "List archived sessions",
		description:
			"List archived sessions stored out of /resume (newest first), with optional scope and text filtering. Use to find a session ID before calling unarchive_session.",
		parameters: Type.Object({
			scope: Type.Optional(
				Type.Unsafe<Scope>({
					type: "string",
					enum: ["all", "current"],
					description: 'Filter by directory: "all" (default) lists archives across all projects, "current" restricts to the current working directory.',
				}),
			),
			query: Type.Optional(
				Type.String({
					description: "Optional case-insensitive filter matched against session name, first message, or session ID.",
				}),
			),
			limit: Type.Optional(
				Type.Number({
					description: `Maximum sessions to return (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}).`,
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const loaded = await loadArchivedSessions();
			if (!loaded) {
				return { content: [{ type: "text", text: "No archived sessions found." }], details: { total: 0, shown: 0, sessions: [] } };
			}
			const scope: Scope = params.scope === "current" ? "current" : "all";
			const limit = clampLimit(params.limit);
			const matched = filterArchivedSessions(loaded.sessions, loaded.archiveDates, {
				scope,
				currentCwd: ctx.cwd,
				query: params.query,
				sortMode: "date",
			});
			if (matched.length === 0) {
				return {
					content: [{ type: "text", text: "No archived sessions match." }],
					details: { total: 0, shown: 0, sessions: [] },
				};
			}
			const slice = matched.slice(0, limit);
			const header =
				matched.length > slice.length
					? `Showing ${slice.length} of ${matched.length} archived sessions:`
					: `${slice.length} archived session${slice.length === 1 ? "" : "s"}:`;
			const text = `${header}\n${slice.map((s) => formatArchivedLine(s, loaded.archiveDates)).join("\n")}`;
			const sessions = slice.map((s) => ({
				id: sessionIdFromFile(s.path),
				name: cleanName(s.name),
				cwd: s.cwd || "",
				archivedAt: archiveDateOf(s, loaded.archiveDates).toISOString(),
				path: s.path,
			}));
			return {
				content: [{ type: "text", text }],
				details: { total: matched.length, shown: slice.length, sessions },
			};
		},
	});

	pi.registerCommand("archive", {
		description: "Archive the current session (tag + move out of /resume on close)",
		handler: async (_args, ctx) => {
			archive(ctx);
		},
	});

	pi.registerCommand("unarchive", {
		description: "Unarchive the current session, or open /archives if it is not archived",
		handler: async (_args, ctx) => {
			if (isCurrentArchived()) {
				unarchiveCurrent(ctx);
				return;
			}
			await openArchivePicker(ctx);
		},
	});

	pi.registerCommand("archives", {
		description: "Browse archived sessions; restore one, resume it, or both",
		handler: async (_args, ctx) => {
			await openArchivePicker(ctx);
		},
	});

	// A tagged session that never got moved (crash before shutdown) re-arms the
	// move; a session resumed straight from the archive dir sheds the tag.
	pi.on("session_start", (_event, ctx) => {
		const file = ctx.sessionManager.getSessionFile() ?? "";
		if (file.startsWith(archiveRoot())) {
			const name = pi.getSessionName();
			if (isTagged(name)) pi.setSessionName(untagged(name));
			archiveOnShutdown = false;
			return;
		}
		archiveOnShutdown = isTagged(pi.getSessionName());
	});

	pi.on("session_shutdown", (event, ctx) => {
		if (!archiveOnShutdown) return;
		// A reload keeps this session running on the same file; moving it now
		// makes pi recreate a headerless tail at the old path.
		if (event.reason === "reload") return;
		const file = ctx.sessionManager.getSessionFile();
		if (!file || event.targetSessionFile === file) return;
		// A move to another directory (pi-session-relocate) switches to a new file of the same session:
		// the session goes on there, and its session_start arms the archive on that file.
		if (event.targetSessionFile && sessionIdFromFile(event.targetSessionFile) === sessionIdFromFile(file)) return;
		const cwd = headerCwd(file) ?? ctx.sessionManager.getCwd();
		const dir = join(archiveRoot(), cwdDirName(cwd));
		mkdirSync(dir, { recursive: true });
		const target = join(dir, basename(file));
		if (existsSync(target) && filesDiffer(file, target) && !appendIfContinuation(file, target)) {
			// A stale copy (e.g. left by a restore that found the file already live)
			// must not silently block the move forever.
			renameSync(target, `${target}.superseded-${Date.now()}`);
		}
		if (existsSync(file)) renameSync(file, target);
		moveCompanions(dirname(file), dir, file);

		const rel = join(cwdDirName(cwd), basename(file));
		const index = readIndex();
		index[rel] = {
			name: untagged(pi.getSessionName()) || "(unnamed)",
			cwd,
			archivedAt: new Date().toISOString(),
		};
		writeIndex(index);
	});
}
