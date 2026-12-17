// Command prefix: configurable, never "/" (chat clients intercept slash
// commands). Static checks against the source that builds the messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const chat = readFileSync(new URL("../src/server/chat-commands.js", import.meta.url), "utf8");
const config = JSON.parse(readFileSync(new URL("../vibe-arena.config.json", import.meta.url), "utf8"));

test("prefix is validated and excludes slash", () => {
  assert.match(chat, /const PREFIX = \/\^\[!\?\.\$%#-\]\{1,2\}\$\/\.test\(commandPrefix\) \? commandPrefix : "!";/);
  assert.doesNotMatch(chat, /\[[^\]]*\/[^\]]*\]\{1,2\}/);
});

test("command parsing uses the prefix, not a literal", () => {
  assert.match(chat, /if \(!text\.startsWith\(PREFIX\)\) return;/);
  assert.match(chat, /text\.slice\(PREFIX\.length\)/);
});

test("join messages use the configured prefix", () => {
  const code = chat.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /`!join|"!join|try !join/);
  assert.equal(config.chat?.commandPrefix, "!");
});
