import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanName, cwdDirName, isTagged, relativeTime, tagged, untagged } from "../index.ts";

test("cwdDirName encodes a path the way pi's per-cwd session dirs do", () => {
	assert.equal(cwdDirName("relative/path"), "--relative-path--");
	assert.equal(cwdDirName("/home/user/project"), "--home-user-project--");
	assert.equal(cwdDirName("/Users/me/my:dir"), "--Users-me-my-dir--");
});

test("cleanName strips the archive tag and surrounding quotes", () => {
	assert.equal(cleanName("[ARCHIVE] my session"), "my session");
	assert.equal(cleanName("[ARCHIVE]"), "(unnamed)");
	assert.equal(cleanName('"quoted name"'), "quoted name");
	assert.equal(cleanName(undefined), "(unnamed)");
	assert.equal(cleanName("   "), "(unnamed)");
});

test("isTagged detects both named and unnamed archive tags", () => {
	assert.equal(isTagged("[ARCHIVE] my session"), true);
	assert.equal(isTagged("[ARCHIVE]"), true);
	assert.equal(isTagged("my session"), false);
	assert.equal(isTagged("[ARCHIVE]foo"), false);
	assert.equal(isTagged(undefined), false);
});

test("untagged strips one or repeated archive tags and returns empty string for unnamed sessions", () => {
	assert.equal(untagged("[ARCHIVE] my session"), "my session");
	assert.equal(untagged("[ARCHIVE] [ARCHIVE] my session"), "my session");
	assert.equal(untagged("[ARCHIVE]"), "");
	assert.equal(untagged("my session"), "my session");
	assert.equal(untagged(undefined), "");
});

test("tagged is idempotent and does not double the tag", () => {
	assert.equal(tagged("my session"), "[ARCHIVE] my session");
	assert.equal(tagged("[ARCHIVE] my session"), "[ARCHIVE] my session");
	assert.equal(tagged(undefined), "[ARCHIVE]");
	assert.equal(tagged("[ARCHIVE]"), "[ARCHIVE]");
});

function minutesAgo(n: number): Date {
	return new Date(Date.now() - n * 60_000);
}

function daysAgo(n: number): Date {
	return new Date(Date.now() - n * 24 * 60 * 60_000);
}

test("relativeTime buckets into just now, minutes, hours, and days", () => {
	assert.equal(relativeTime(new Date()), "just now");
	assert.equal(relativeTime(minutesAgo(5)), "5m ago");
	assert.equal(relativeTime(minutesAgo(90)), "1h ago");
	assert.equal(relativeTime(daysAgo(3)), "3d ago");
});
