// VM3 must never be created at boot. Static checks on the wiring: the boot
// path builds the host only, the streamer's console is the only way to create
// or destroy the VM, and chat cannot start or stop it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
const chat = readFileSync(new URL("../src/server/chat-commands.js", import.meta.url), "utf8");
const boot = readFileSync(new URL("../src/server/bootstrap.js", import.meta.url), "utf8");

test("boot does not open a VM3 session", () => {
  assert.equal(/^vm3\s*\n?\s*\.open\(\)/m.test(server), false);
  assert.match(server, /if \(vm3Enabled\) vm3 = await bootVm3\(\);/);
  assert.doesNotMatch(server, /VM3 tee ready \(phase/);
});

test("only the streamer's console starts and stops the VM3", () => {
  assert.match(server, /managedByConsole: true/);
  assert.match(server, /start: async \(\.\.\.args\) => \{[\s\S]*?vm3\.open\(\)/);
  assert.match(server, /stop: \(reason\) => \{[\s\S]*?host\s*\.close\(\)/);
  assert.match(chat, /if \(teeSession\.managedByConsole\) \{/);
});

test("shutdown reads the current VM3 host, not a stale snapshot", () => {
  assert.match(boot, /getVm3\(\)/);
  assert.match(server, /getVm3: \(\) => vm3/);
});
