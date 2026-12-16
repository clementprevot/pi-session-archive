import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

import sessionArchive, {
	appendIfContinuation,
	cwdDirName,
	findCompanions,
	moveCompanions,
	sessionIdFromFile,
} from "../index.ts";

const ID = "01a0aaaa-0000-7000-8000-000000000001";
const OTHER_ID = "01a0bbbb-0000-7000-8000-000000000002";
const FILE = `2026-10-01T10-00-00-000Z_${ID}.jsonl`;
const CWD = "/work/project";

const header = JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-10-01T10:00:00.000Z", cwd: CWD });
const entry = (id: string, parentId: string | null) =>
	JSON.stringify({ type: "message", id, parentId, timestamp: "2026-10-01T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: id }], timestamp: 1 } });

let agentDir: string;
let liveDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-session-archive-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	liveDir = join(agentDir, "sessions", cwdDirName(CWD));
	mkdirSync(liveDir, { recursive: true });
});

function writeLines(path: string, lines: string[]): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${lines.join("\n")}\n`);
}

function seedCompanions(dir: string): void {
	writeLines(join(dir, FILE.replace(".jsonl", ""), "run-0", "session.jsonl"), [header]);
	writeLines(join(dir, ".pi-agent-browser-artifacts", ID, "shot.png"), ["png"]);
	writeLines(join(dir, "subagent-artifacts", "run1_reviewer_meta.json"), [JSON.stringify({ parentSessionId: ID })]);
	writeLines(join(dir, "subagent-artifacts", "run1_reviewer_output.md"), ["out"]);
	writeLines(join(dir, "subagent-artifacts", "run2_reviewer_meta.json"), [JSON.stringify({ parentSessionId: OTHER_ID })]);
	writeLines(join(dir, "subagent-artifacts", "run2_reviewer_output.md"), ["out"]);
}

test("sessionIdFromFile reads the id after the timestamp", () => {
	assert.equal(sessionIdFromFile(`/x/${FILE}`), ID);
});

test("findCompanions lists the session dir, its screenshots, and only its own subagent runs", () => {
	seedCompanions(liveDir);
	assert.deepEqual(findCompanions(liveDir, FILE).sort(), [
		".pi-agent-browser-artifacts/" + ID,
		FILE.replace(".jsonl", ""),
		"subagent-artifacts/run1_reviewer_meta.json",
		"subagent-artifacts/run1_reviewer_output.md",
	]);
});

test("moveCompanions moves companions and never overwrites an existing destination", () => {
	seedCompanions(liveDir);
	const archiveDir = join(agentDir, "sessions-archive", cwdDirName(CWD));
	writeLines(join(archiveDir, "subagent-artifacts", "run1_reviewer_output.md"), ["already archived"]);

	moveCompanions(liveDir, archiveDir, FILE);

	assert.ok(existsSync(join(archiveDir, FILE.replace(".jsonl", ""), "run-0", "session.jsonl")));
	assert.ok(existsSync(join(archiveDir, ".pi-agent-browser-artifacts", ID, "shot.png")));
	assert.ok(existsSync(join(archiveDir, "subagent-artifacts", "run1_reviewer_meta.json")));
	assert.equal(readFileSync(join(archiveDir, "subagent-artifacts", "run1_reviewer_output.md"), "utf8"), "already archived\n");
	assert.ok(existsSync(join(liveDir, "subagent-artifacts", "run1_reviewer_output.md")));
	assert.ok(existsSync(join(liveDir, "subagent-artifacts", "run2_reviewer_meta.json")));
});

test("appendIfContinuation appends a headerless tail that hangs off the archived copy", () => {
	const archived = join(agentDir, "archived.jsonl");
	const fragment = join(agentDir, "fragment.jsonl");
	writeLines(archived, [header, entry("a", null)]);
	writeLines(fragment, [entry("b", "a"), entry("c", "b")]);

	assert.equal(appendIfContinuation(fragment, archived), true);
	assert.equal(readFileSync(archived, "utf8"), `${[header, entry("a", null), entry("b", "a"), entry("c", "b")].join("\n")}\n`);
	assert.equal(existsSync(fragment), false);
});

test("appendIfContinuation leaves full sessions and unrelated fragments alone", () => {
	const archived = join(agentDir, "archived.jsonl");
	const withHeader = join(agentDir, "full.jsonl");
	const dangling = join(agentDir, "dangling.jsonl");
	writeLines(archived, [header, entry("a", null)]);
	writeLines(withHeader, [header, entry("a", null), entry("b", "a")]);
	writeLines(dangling, [entry("b", "a"), entry("c", "zzz")]);

	assert.equal(appendIfContinuation(withHeader, archived), false);
	assert.equal(appendIfContinuation(dangling, archived), false);
	assert.ok(existsSync(withHeader));
	assert.ok(existsSync(dangling));
});

type Handler = (event: unknown, ctx: unknown) => void;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };
type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown> };
type Tool = {
	name: string;
	execute: (id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<ToolResult>;
};

function lastSessionName(file: string): string {
	if (!existsSync(file)) return "";
	const names = readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.includes('"type":"session_info"'))
		.map((line) => JSON.parse(line).name as string);
	return names.at(-1) ?? "";
}

function loadExtension(sessionName: string | undefined | (() => string | undefined), options?: { file?: string; cwd?: string }) {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, Command>();
	const tools = new Map<string, Tool>();
	const notifications: string[] = [];
	const setNameCalls: string[] = [];
	let currentName = typeof sessionName === "function" ? undefined : sessionName;
	const cwd = options?.cwd ?? CWD;
	const pi = {
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: Command) => commands.set(name, command),
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		getSessionName: typeof sessionName === "function" ? sessionName : () => (currentName?.trim() || undefined),
		setSessionName: (name: string) => {
			setNameCalls.push(name);
			if (typeof sessionName !== "function") currentName = name;
		},
	};
	sessionArchive(pi as unknown as Parameters<typeof sessionArchive>[0]);
	const file = options?.file ?? join(liveDir, FILE);
	const ui = { notify: (message: string) => notifications.push(message) };
	const ctx = { cwd, ui, sessionManager: { getSessionFile: () => file, getCwd: () => cwd } };
	const start = () => handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	start();
	return {
		file,
		ctx,
		notifications,
		setNameCalls,
		getName: () => pi.getSessionName(),
		setName: (name: string) => {
			if (typeof sessionName !== "function") currentName = name;
		},
		start,
		shutdown: (event: Record<string, unknown>) => handlers.get("session_shutdown")?.({ type: "session_shutdown", ...event }, ctx),
		commands,
		tools,
	};
}

test("a tagged session survives a reload in place", () => {
	const { file, shutdown } = loadExtension("[ARCHIVE] done");
	writeLines(file, [header, entry("a", null)]);
	seedCompanions(liveDir);

	shutdown({ reason: "reload" });

	assert.ok(existsSync(file));
	assert.ok(existsSync(join(liveDir, FILE.replace(".jsonl", ""))));
	assert.equal(existsSync(join(agentDir, "sessions-archive", "index.json")), false);
});

test("quitting a tagged session archives its file and its companions", () => {
	const { file, shutdown } = loadExtension("[ARCHIVE] done");
	writeLines(file, [header, entry("a", null)]);
	seedCompanions(liveDir);

	shutdown({ reason: "quit" });

	const archiveDir = join(agentDir, "sessions-archive", cwdDirName(CWD));
	assert.equal(existsSync(file), false);
	assert.ok(existsSync(join(archiveDir, FILE)));
	assert.ok(existsSync(join(archiveDir, FILE.replace(".jsonl", ""), "run-0", "session.jsonl")));
	assert.ok(existsSync(join(archiveDir, ".pi-agent-browser-artifacts", ID)));
	assert.ok(existsSync(join(archiveDir, "subagent-artifacts", "run1_reviewer_output.md")));
	assert.ok(existsSync(join(liveDir, "subagent-artifacts", "run2_reviewer_output.md")));
	const index = JSON.parse(readFileSync(join(agentDir, "sessions-archive", "index.json"), "utf8"));
	assert.deepEqual(Object.keys(index), [join(cwdDirName(CWD), FILE)]);
	assert.equal(index[join(cwdDirName(CWD), FILE)].name, "done");
});

test("quitting merges a leftover tail into the archived copy instead of superseding it", () => {
	const { file, shutdown } = loadExtension("[ARCHIVE] done");
	const archived = join(agentDir, "sessions-archive", cwdDirName(CWD), FILE);
	writeLines(archived, [header, entry("a", null)]);
	writeLines(file, [entry("b", "a")]);

	shutdown({ reason: "quit" });

	assert.equal(existsSync(file), false);
	assert.equal(readFileSync(archived, "utf8"), `${[header, entry("a", null), entry("b", "a")].join("\n")}\n`);
});

test("a tagged session moved to another directory stays live, so the move tool can finish", () => {
	const { file, shutdown } = loadExtension("[ARCHIVE] done");
	writeLines(file, [header, entry("a", null)]);
	const moved = join(agentDir, "sessions", cwdDirName("/work/main"), FILE);

	shutdown({ reason: "resume", targetSessionFile: moved });

	assert.ok(existsSync(file));
	assert.equal(existsSync(join(agentDir, "sessions-archive", "index.json")), false);
});

test("switching from a tagged session to another session still archives it", () => {
	const { file, shutdown } = loadExtension("[ARCHIVE] done");
	writeLines(file, [header, entry("a", null)]);

	shutdown({ reason: "resume", targetSessionFile: join(liveDir, `2026-10-02T10-00-00-000Z_${OTHER_ID}.jsonl`) });

	assert.equal(existsSync(file), false);
	assert.ok(existsSync(join(agentDir, "sessions-archive", cwdDirName(CWD), FILE)));
});

test("an untagged session is never archived", () => {
	const { file, shutdown } = loadExtension("still working");
	writeLines(file, [header, entry("a", null)]);

	shutdown({ reason: "quit" });

	assert.ok(existsSync(file));
});

const archiveDir = () => join(agentDir, "sessions-archive", cwdDirName(CWD));
const archivedFile = () => join(archiveDir(), FILE);
const indexFile = () => join(agentDir, "sessions-archive", "index.json");

function seedArchive(): void {
	writeLines(archivedFile(), [
		header,
		entry("a", null),
		JSON.stringify({ type: "session_info", id: "n", parentId: "a", timestamp: "t", name: "[ARCHIVE] done" }),
	]);
	seedCompanions(archiveDir());
	writeFileSync(indexFile(), JSON.stringify({ [join(cwdDirName(CWD), FILE)]: { name: "done", cwd: CWD, archivedAt: "t" } }));
}

/** Runs /archives in non-TUI mode: picks the first archived session, then answers the action prompt. */
async function runArchives(answer: string | undefined) {
	const { commands, file, start, shutdown } = loadExtension(() => lastSessionName(join(liveDir, FILE)));
	const prompts: string[][] = [];
	const switched: string[] = [];
	const ui = {
		notify: () => {},
		select: async (_title: string, options: string[]) => {
			prompts.push(options);
			return prompts.length === 1 ? options[0] : answer;
		},
	};
	await commands.get("archives")?.handler("", { mode: "rpc", cwd: CWD, ui, switchSession: async (target: string) => switched.push(target) });
	return { file, start, shutdown, prompts, switched };
}

test("/archives offers the four restore actions", async () => {
	seedArchive();
	const { prompts } = await runArchives("Cancel");
	assert.deepEqual(prompts[1], ["Restore and resume", "Resume, keep archived", "Restore only", "Cancel"]);
});

for (const answer of ["Cancel", undefined]) {
	test(`/archives leaves everything in the archive on ${answer ?? "Esc"}`, async () => {
		seedArchive();
		const { file, switched } = await runArchives(answer);
		assert.ok(existsSync(archivedFile()));
		assert.ok(existsSync(join(archiveDir(), FILE.replace(".jsonl", ""))));
		assert.equal(existsSync(file), false);
		assert.deepEqual(switched, []);
		assert.equal(Object.keys(JSON.parse(readFileSync(indexFile(), "utf8"))).length, 1);
	});
}

test("Restore and resume brings the companions back, drops the tag, and stays live on close", async () => {
	seedArchive();
	const { file, start, shutdown, switched } = await runArchives("Restore and resume");

	assert.deepEqual(switched, [file]);
	assert.equal(lastSessionName(file), "done");
	assert.ok(existsSync(join(liveDir, FILE.replace(".jsonl", ""), "run-0", "session.jsonl")));
	assert.ok(existsSync(join(liveDir, "subagent-artifacts", "run1_reviewer_output.md")));
	assert.deepEqual(JSON.parse(readFileSync(indexFile(), "utf8")), {});

	start();
	shutdown({ reason: "quit" });
	assert.ok(existsSync(file));
});

test("Resume, keep archived keeps the tag, so closing sends the session back to the archive", async () => {
	seedArchive();
	const { file, start, shutdown, switched } = await runArchives("Resume, keep archived");

	assert.deepEqual(switched, [file]);
	assert.equal(lastSessionName(file), "[ARCHIVE] done");

	start();
	shutdown({ reason: "quit" });
	assert.equal(existsSync(file), false);
	assert.ok(existsSync(archivedFile()));
	assert.ok(existsSync(join(archiveDir(), FILE.replace(".jsonl", ""), "run-0", "session.jsonl")));
	assert.ok(existsSync(join(archiveDir(), "subagent-artifacts", "run1_reviewer_output.md")));
});

test("Restore only drops the tag without switching", async () => {
	seedArchive();
	const { file, switched } = await runArchives("Restore only");

	assert.deepEqual(switched, []);
	assert.ok(existsSync(file));
	assert.equal(lastSessionName(file), "done");
	assert.ok(existsSync(join(liveDir, ".pi-agent-browser-artifacts", ID)));
});

test("a live copy only offers to resume it or cancel, and Cancel moves nothing", async () => {
	seedArchive();
	writeLines(join(liveDir, FILE), [header, entry("a", null)]);
	const { prompts, switched } = await runArchives("Cancel");

	assert.deepEqual(prompts[1], ["Resume the live copy", "Cancel"]);
	assert.deepEqual(switched, []);
	assert.ok(existsSync(archivedFile()));
});

test("unarchive_session on the current session removes the tag and keeps it live on shutdown", async () => {
	const { file, ctx, tools, shutdown, getName } = loadExtension("working on feature");
	writeLines(file, [header, entry("a", null)]);

	await tools.get("archive_session")!.execute("1", {}, undefined, undefined, ctx);
	assert.equal(getName(), "[ARCHIVE] working on feature");

	const res = await tools.get("unarchive_session")!.execute("2", {}, undefined, undefined, ctx);
	assert.equal(getName(), "working on feature");
	assert.equal(res.details.changed, true);

	shutdown({ reason: "quit" });
	assert.ok(existsSync(file));
	assert.equal(existsSync(archivedFile()), false);
});

test("archiving and unarchiving an unnamed session clears the title cleanly and stays live", async () => {
	const { file, ctx, tools, shutdown, getName, start } = loadExtension(undefined);
	writeLines(file, [header, entry("a", null)]);

	await tools.get("archive_session")!.execute("1", {}, undefined, undefined, ctx);
	assert.equal(getName(), "[ARCHIVE]");
	// Re-arming from session_start recognizes bare "[ARCHIVE]" too.
	start();

	const res = await tools.get("unarchive_session")!.execute("2", {}, undefined, undefined, ctx);
	assert.equal(getName(), undefined);
	assert.equal(res.details.changed, true);

	shutdown({ reason: "quit" });
	assert.ok(existsSync(file));
});

test("unarchive_session on a non-archived session is a no-op", async () => {
	const { ctx, tools, setNameCalls } = loadExtension("active session");

	const res = await tools.get("unarchive_session")!.execute("1", {}, undefined, undefined, ctx);
	assert.equal(res.details.changed, false);
	assert.match(res.content[0].text, /not archived/i);
	assert.deepEqual(setNameCalls, []);
});

test("unarchive_session disarms shutdown even if the user renamed the session after archiving", async () => {
	const { file, ctx, tools, shutdown, setName, getName } = loadExtension("initial");
	writeLines(file, [header, entry("a", null)]);

	await tools.get("archive_session")!.execute("1", {}, undefined, undefined, ctx);
	setName("renamed manually");

	const res = await tools.get("unarchive_session")!.execute("2", {}, undefined, undefined, ctx);
	assert.equal(res.details.changed, true);
	assert.equal(getName(), "renamed manually");

	shutdown({ reason: "quit" });
	assert.ok(existsSync(file));
});

test("unarchive_session with the current session ID unarchives the current session", async () => {
	const { file, ctx, tools, shutdown, getName } = loadExtension("[ARCHIVE] current work");
	writeLines(file, [header, entry("a", null)]);

	const res = await tools.get("unarchive_session")!.execute("1", { session: ID }, undefined, undefined, ctx);
	assert.equal(res.details.changed, true);
	assert.equal(getName(), "current work");

	shutdown({ reason: "quit" });
	assert.ok(existsSync(file));
});

function seedNamedArchive(options: { id: string; cwd: string; name: string; archivedAt: string; message?: string }): string {
	const filename = `2026-10-01T10-00-00-000Z_${options.id}.jsonl`;
	const dir = join(agentDir, "sessions-archive", cwdDirName(options.cwd));
	const file = join(dir, filename);
	const hdr = JSON.stringify({ type: "session", version: 3, id: options.id, timestamp: "2026-10-01T10:00:00.000Z", cwd: options.cwd });
	const msg = JSON.stringify({
		type: "message",
		id: "a",
		parentId: null,
		timestamp: "2026-10-01T10:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: options.message ?? "hello" }], timestamp: 1 },
	});
	writeLines(file, [
		hdr,
		msg,
		JSON.stringify({ type: "session_info", id: "n", parentId: "a", timestamp: "t", name: `[ARCHIVE] ${options.name}` }),
	]);
	const existing = existsSync(indexFile()) ? JSON.parse(readFileSync(indexFile(), "utf8")) : {};
	existing[join(cwdDirName(options.cwd), filename)] = { name: options.name, cwd: options.cwd, archivedAt: options.archivedAt };
	writeFileSync(indexFile(), JSON.stringify(existing));
	return file;
}

for (const [label, queryOf] of [
	["full ID", () => ID],
	["ID prefix", () => ID.slice(0, 8)],
	["file path", () => archivedFile()],
	["name substring", () => "done"],
] as const) {
	test(`unarchive_session restores a stored archive by ${label}`, async () => {
		seedArchive();
		const { ctx, tools } = loadExtension("other session", {
			file: join(liveDir, `2026-10-02T10-00-00-000Z_${OTHER_ID}.jsonl`),
		});
		const restored = join(liveDir, FILE);

		const res = await tools.get("unarchive_session")!.execute("1", { session: queryOf() }, undefined, undefined, ctx);
		assert.equal(res.details.restored, true);
		assert.equal(res.details.path, restored);
		assert.ok(existsSync(restored));
		assert.equal(existsSync(archivedFile()), false);
		assert.equal(lastSessionName(restored), "done");
		assert.ok(existsSync(join(liveDir, FILE.replace(".jsonl", ""), "run-0", "session.jsonl")));
		assert.deepEqual(JSON.parse(readFileSync(indexFile(), "utf8")), {});
	});
}

test("unarchive_session refuses ambiguous queries without moving anything", async () => {
	const first = seedNamedArchive({ id: ID, cwd: CWD, name: "SER-100 login fix", archivedAt: "2026-10-01T10:00:00.000Z" });
	const second = seedNamedArchive({ id: OTHER_ID, cwd: CWD, name: "SER-101 login refactor", archivedAt: "2026-10-02T10:00:00.000Z" });
	const { ctx, tools } = loadExtension("active", {
		file: join(liveDir, "2026-10-03T10-00-00-000Z_01a0cccc-0000-7000-8000-000000000003.jsonl"),
	});

	const res = await tools.get("unarchive_session")!.execute("1", { session: "login" }, undefined, undefined, ctx);
	assert.equal(res.details.restored, false);
	assert.equal(res.details.reason, "ambiguous");
	assert.match(res.content[0].text, new RegExp(ID));
	assert.match(res.content[0].text, new RegExp(OTHER_ID));
	assert.ok(existsSync(first));
	assert.ok(existsSync(second));
});

test("unarchive_session reports ambiguity when a prefix matches both the current archived session and a stored archive", async () => {
	const archived = seedNamedArchive({ id: OTHER_ID, cwd: CWD, name: "older", archivedAt: "2026-10-02T10:00:00.000Z" });
	const { ctx, tools, getName } = loadExtension("[ARCHIVE] current");

	const res = await tools.get("unarchive_session")!.execute("1", { session: "01a0" }, undefined, undefined, ctx);
	assert.equal(res.details.restored, false);
	assert.equal(res.details.reason, "ambiguous");
	assert.equal(getName(), "[ARCHIVE] current");
	assert.ok(existsSync(archived));
});

test("unarchive_session refuses to overwrite an existing live copy", async () => {
	seedArchive();
	writeLines(join(liveDir, FILE), [header, entry("a", null)]);
	const { ctx, tools } = loadExtension("other", {
		file: join(liveDir, `2026-10-02T10-00-00-000Z_${OTHER_ID}.jsonl`),
	});

	const res = await tools.get("unarchive_session")!.execute("1", { session: ID }, undefined, undefined, ctx);
	assert.equal(res.details.restored, false);
	assert.equal(res.details.reason, "live_exists");
	assert.ok(existsSync(archivedFile()));
});

test("list_archived_sessions supports empty archives, scope, query, limit, and newest-first order", async () => {
	const { ctx, tools } = loadExtension("active", { cwd: CWD });

	const empty = await tools.get("list_archived_sessions")!.execute("1", {}, undefined, undefined, ctx);
	assert.equal(empty.details.total, 0);
	assert.match(empty.content[0].text, /No archived sessions/);

	seedNamedArchive({ id: ID, cwd: CWD, name: "Alpha feature", archivedAt: "2026-10-01T10:00:00.000Z", message: "implement alpha" });
	seedNamedArchive({ id: OTHER_ID, cwd: "/work/other", name: "Beta fix", archivedAt: "2026-10-05T10:00:00.000Z", message: "fix beta bug" });

	const all = await tools.get("list_archived_sessions")!.execute("2", {}, undefined, undefined, ctx);
	const allSessions = all.details.sessions as { id: string }[];
	assert.equal(all.details.total, 2);
	assert.deepEqual(
		allSessions.map((s) => s.id),
		[OTHER_ID, ID],
	);

	const scoped = await tools.get("list_archived_sessions")!.execute("3", { scope: "current" }, undefined, undefined, ctx);
	assert.deepEqual(
		(scoped.details.sessions as { id: string }[]).map((s) => s.id),
		[ID],
	);

	const byQuery = await tools.get("list_archived_sessions")!.execute("4", { query: "beta bug" }, undefined, undefined, ctx);
	assert.deepEqual(
		(byQuery.details.sessions as { id: string }[]).map((s) => s.id),
		[OTHER_ID],
	);

	const limited = await tools.get("list_archived_sessions")!.execute("5", { limit: 1 }, undefined, undefined, ctx);
	assert.equal(limited.details.total, 2);
	assert.equal(limited.details.shown, 1);
	assert.match(limited.content[0].text, /Showing 1 of 2/);
});

test("/unarchive unarchives the current session directly when it is archived", async () => {
	const { file, ctx, commands, shutdown, getName } = loadExtension("[ARCHIVE] premature");
	writeLines(file, [header, entry("a", null)]);

	await commands.get("unarchive")!.handler("", ctx);
	assert.equal(getName(), "premature");

	shutdown({ reason: "quit" });
	assert.ok(existsSync(file));
	assert.equal(existsSync(archivedFile()), false);
});

test("/unarchive opens the /archives picker when the current session is not archived", async () => {
	seedArchive();
	const { commands, file } = loadExtension("not archived", {
		file: join(liveDir, `2026-10-02T10-00-00-000Z_${OTHER_ID}.jsonl`),
	});
	const prompts: string[][] = [];
	const ui = {
		notify: () => {},
		select: async (_title: string, options: string[]) => {
			prompts.push(options);
			return prompts.length === 1 ? options[0] : "Restore only";
		},
	};

	await commands.get("unarchive")!.handler("", { mode: "rpc", cwd: CWD, ui, switchSession: async () => {} });
	assert.equal(prompts.length, 2);
	assert.ok(existsSync(join(liveDir, FILE)));
	assert.equal(lastSessionName(join(liveDir, FILE)), "done");
	assert.notEqual(file, join(liveDir, FILE));
});
