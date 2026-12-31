// Settings ▸ AI: the user's model connections, their keys, the model picker,
// and "Test connection".
//
// What is pinned is what the user and the renderer rely on: connections
// survive a restart; a key is stored encrypted, never shown back and never in
// the settings file; a connection is "usable" only when a request could work;
// the model picker offers configured, live and known models once each; and
// Test says why a connection does not work. Models are a fake fetch, the CLIs
// scripted FakeChilds — nothing leaves the machine.

import { fakeMachine, onNextSpawn, resetSpawns, spawned, useMachine } from "./aiBridge.fakes";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupAll, fakeModel, freshUserData, makeBridge, type FakeModel } from "./aiBridge.harness";
import { reportableResultMessage } from "../src/main/expectedError";

let userData: string;
let model: FakeModel;
beforeEach(() => {
  userData = freshUserData();
  model = fakeModel();
  resetSpawns();
});
afterEach(() => {
  model.restore();
  cleanupAll();
});

const settingsFile = () => JSON.parse(readFileSync(join(userData, "ai-settings.json"), "utf8"));

test("with nothing configured the AI features stay off", async () => {
  userData = freshUserData(true);
  assert.equal(existsSync(join(userData, "ai-settings.json")), false, "no settings file at all");
  const { bridge } = await makeBridge();
  const v = await bridge.getSettings();
  assert.deepEqual(v.connections, []);
  assert.equal(v.enabled, false);
  assert.equal(v.defaultId, undefined);
  assert.equal(v.agent.model, "mid", "agent defaults are filled in");
  assert.equal(v.agent.permission, "read");
});

// AiBridge used to start from `{ ...EMPTY_AI_SETTINGS }` — a SHALLOW copy — so
// until a settings file was read, `settings.connections` WAS the shared
// EMPTY_AI_SETTINGS.connections array exported by @gitstudio/ai, and
// addConnection() pushed into that module constant.
test("a bridge with no settings file does not leak its connections into the next one", async () => {
  userData = freshUserData(true);
  const { bridge } = await makeBridge();
  await bridge.addConnection("ollama");
  userData = freshUserData(true);
  const { bridge: other } = await makeBridge();
  assert.deepEqual((await other.getSettings()).connections, [], "a different profile starts empty");
});

test("the first connection becomes the default, and connections survive a restart", async () => {
  const { bridge } = await makeBridge();
  const v1 = await bridge.addConnection("ollama");
  const v2 = await bridge.addConnection("openai");
  const [ollama, openai] = v2.connections;
  assert.equal(v1.defaultId, ollama.id);
  assert.equal(v2.defaultId, ollama.id, "adding another does not move the default");
  assert.equal(ollama.preset, "ollama");
  assert.equal(ollama.local, true);
  assert.equal(ollama.usable, true, "a local server needs no key");
  assert.equal(openai.needsKey, true);
  assert.equal(openai.usable, false, "a keyed provider without its key is not usable");
  assert.equal(v2.enabled, true, "one usable connection turns the features on");

  const { bridge: restarted } = await makeBridge();
  const v3 = await restarted.getSettings();
  assert.deepEqual(v3.connections.map((c) => c.id), [ollama.id, openai.id]);
  assert.equal(v3.defaultId, ollama.id);
});

test("editing a connection changes only what was sent", async () => {
  const { bridge } = await makeBridge();
  const { connections } = await bridge.addConnection("ollama");
  const id = connections[0].id;
  let v = await bridge.updateConnection({ id, label: "Home box" });
  assert.equal(v.connections[0].label, "Home box");
  assert.equal(v.connections[0].baseUrl, "http://localhost:11434/v1", "untouched");
  v = await bridge.updateConnection({ id, baseUrl: "http://127.0.0.1:9/v1", models: { fast: "a", mid: "b", deep: "c" } });
  assert.equal(v.connections[0].baseUrl, "http://127.0.0.1:9/v1");
  assert.deepEqual(v.connections[0].models, { fast: "a", mid: "b", deep: "c" });
  assert.equal(settingsFile().connections[0].label, "Home box", "persisted");

  const before = JSON.stringify(await bridge.getSettings());
  await bridge.updateConnection({ id: "missing", label: "x" });
  assert.equal(JSON.stringify(await bridge.getSettings()), before, "an unknown id changes nothing");
});

test("the default can only be a connection that exists", async () => {
  const { bridge } = await makeBridge();
  await bridge.addConnection("ollama");
  const { connections } = await bridge.addConnection("lmstudio");
  let v = await bridge.setDefault(connections[1].id);
  assert.equal(v.defaultId, connections[1].id);
  v = await bridge.setDefault("stale-id");
  assert.equal(v.defaultId, connections[1].id);
});

test("removing the default connection promotes the next one and deletes its key", async () => {
  const { bridge } = await makeBridge();
  const a = (await bridge.addConnection("openai")).connections[0].id;
  const b = (await bridge.addConnection("ollama")).connections[1].id;
  await bridge.setKey(a, "sk-secret-a");
  let v = await bridge.removeConnection(a);
  assert.deepEqual(v.connections.map((c) => c.id), [b]);
  assert.equal(v.defaultId, b);
  // Re-adding under the same id is impossible; prove the key file is gone.
  const secretsDir = join(userData, "secrets");
  assert.ok(!readdirSync(secretsDir).some((f) => f.startsWith(a)), "the key is deleted with the connection");
  v = await bridge.removeConnection(b);
  assert.equal(v.defaultId, undefined, "nothing left to default to");
});

test("a key makes a keyed connection usable, and is never shown or written in plain text", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("openai")).connections[0].id;
  const v = await bridge.setKey(id, "  sk-live-1234567890  ");
  assert.equal(v.connections[0].hasKey, true);
  assert.equal(v.connections[0].usable, true);
  assert.ok(!JSON.stringify(v).includes("sk-live"), "the renderer's view carries no key");
  assert.ok(!readFileSync(join(userData, "ai-settings.json"), "utf8").includes("sk-live"));
  for (const f of readdirSync(join(userData, "secrets"))) {
    assert.ok(!readFileSync(join(userData, "secrets", f), "utf8").includes("sk-live"), `${f} is encrypted`);
  }

  // The key is used — trimmed — as the bearer token for the provider.
  model.replies.push({ content: "OK" });
  await bridge.test(id);
  assert.equal(model.chats[0].headers.Authorization, "Bearer sk-live-1234567890");

  const cleared = await bridge.setKey(id, "   ");
  assert.equal(cleared.connections[0].hasKey, false, "a blank key removes the stored one");
  assert.equal(cleared.connections[0].usable, false);
});

test("Test: the provider's answer about the connection is a condition; a request it could not read still reports (#28, #29)", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("openai")).connections[0].id;
  await bridge.setKey(id, "sk-wrong");
  // A refused key, a rate limit: the Test button's whole answer.
  for (const status of [401, 429]) {
    model.replies.push(new Response("{}", { status }));
    const r = await bridge.test(id);
    assert.equal(r.ok, false);
    assert.equal(r.expected, true, `${status}: ${r.message}`);
    assert.equal(reportableResultMessage(r), undefined);
  }
  // A 400 is the provider saying it could not read what WE sent; a 404 is a
  // wrong URL, which may be the user's or one our endpoint() joined.
  for (const status of [400, 404]) {
    model.replies.push(new Response("{}", { status }));
    const bad = await bridge.test(id);
    assert.equal(bad.expected, undefined, `${status}: ${bad.message}`);
    assert.equal(reportableResultMessage(bad), bad.message);
  }
});

test("Test: a 404 from the user's own base URL or model id is their configuration; from our preset defaults it reports", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("groq")).connections[0].id;
  await bridge.setKey(id, "gsk-k");
  // Our URL, our default model: a 404 is a default the provider retired (the
  // Groq/Gemini reports) or a path we joined wrong — ours to hear about.
  model.replies.push(new Response("{}", { status: 404 }));
  const ours = await bridge.test(id);
  assert.equal(ours.expected, undefined, ours.message);
  assert.equal(reportableResultMessage(ours), ours.message);

  // A model id the user typed.
  await bridge.updateConnection({ id, models: { fast: "my-finetune", mid: "", deep: "" } });
  model.replies.push(new Response("{}", { status: 404 }));
  const typed = await bridge.test(id);
  assert.equal(typed.expected, true, typed.message);
  assert.match(typed.message, /api\.groq\.com returned 404/);
  assert.equal(reportableResultMessage(typed), undefined);

  // A base URL the user changed, with our default model.
  await bridge.updateConnection({ id, baseUrl: "https://llm-proxy.example.com/v1", models: { fast: "openai/gpt-oss-20b", mid: "", deep: "" } });
  model.replies.push(new Response("{}", { status: 404 }));
  const moved = await bridge.test(id);
  assert.equal(moved.expected, true, moved.message);
  assert.equal(reportableResultMessage(moved), undefined);
});

test("Test: Gemini's 400 for a bad key or an unserved region is the user's condition, in Google's words", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("google")).connections[0].id;
  await bridge.setKey(id, "AIza-wrong");
  const google = (error: Record<string, unknown>) =>
    new Response(JSON.stringify([{ error: { code: 400, ...error } }]), { status: 400 });

  model.replies.push(
    google({
      message: "API key not valid. Please pass a valid API key.",
      status: "INVALID_ARGUMENT",
      details: [{ reason: "API_KEY_INVALID" }],
    }),
  );
  const key = await bridge.test(id);
  assert.equal(key.expected, true, key.message);
  assert.match(key.message, /generativelanguage\.googleapis\.com rejected the API key \(HTTP 400\)/);

  model.replies.push(google({ message: "User location is not supported for the API use.", status: "FAILED_PRECONDITION" }));
  const region = await bridge.test(id);
  assert.equal(region.expected, true, region.message);
  assert.match(region.message, /User location is not supported/);
  assert.equal(reportableResultMessage(region), undefined);

  // A 400 about the request we sent keeps reporting.
  model.replies.push(google({ message: "Invalid JSON payload received.", status: "INVALID_ARGUMENT" }));
  const ours = await bridge.test(id);
  assert.equal(ours.expected, undefined, ours.message);
});

test("a stored connection on a default its provider retired is moved to the current one on load", async () => {
  writeFileSync(
    join(userData, "ai-settings.json"),
    JSON.stringify({
      defaultId: "g",
      connections: [
        {
          id: "g", label: "Google Gemini", preset: "google", wire: "openai-compat",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          models: { fast: "gemini-2.5-flash", mid: "gemini-2.5-flash", deep: "gemini-2.5-pro" }, needsKey: true,
        },
        {
          id: "q", label: "Groq", preset: "groq", wire: "openai-compat",
          baseUrl: "https://api.groq.com/openai/v1",
          models: { fast: "llama-3.1-8b-instant", mid: "my-own-model", deep: "llama-3.3-70b-versatile" }, needsKey: true,
        },
        {
          id: "p", label: "Proxy", preset: "groq", wire: "openai-compat",
          baseUrl: "https://llm-proxy.example.com/v1",
          models: { fast: "llama-3.1-8b-instant", mid: "", deep: "" }, needsKey: false,
        },
      ],
    }),
  );
  const { bridge } = await makeBridge();
  const [g, q, p] = (await bridge.getSettings()).connections;
  assert.deepEqual(g.models, { fast: "gemini-3.5-flash-lite", mid: "gemini-3.6-flash", deep: "gemini-3.8-flash" });
  assert.deepEqual(q.models, { fast: "openai/gpt-oss-20b", mid: "my-own-model", deep: "openai/gpt-oss-120b" }, "the user's own id stays");
  assert.deepEqual(p.models, { fast: "llama-3.1-8b-instant", mid: "", deep: "" }, "another URL's models are the user's");
  assert.deepEqual(settingsFile().connections[0].models, g.models, "persisted");

  // And the Test asks the current model.
  await bridge.setKey("g", "AIza-k");
  model.replies.push({ content: "OK" });
  await bridge.test("g");
  assert.equal(model.chats[0].body.model, "gemini-3.5-flash-lite");
});

test("a pre-1.4 keyring blob is never read, and is deleted on the way", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("openai")).connections[0].id;
  const legacy = join(userData, "ai-keys", `${id}.bin`);
  mkdirSync(join(userData, "ai-keys"), { recursive: true });
  writeFileSync(legacy, "keyring-encrypted-bytes");
  const v = await bridge.getSettings();
  assert.equal(v.connections[0].hasKey, false, "a leftover blob does not count as a key");
  assert.equal(v.connections[0].usable, false);

  // Asking for the key (the model list does) drops the blob unread.
  await bridge.listModels(id);
  assert.equal(existsSync(legacy), false);

  writeFileSync(legacy, "again");
  await bridge.setKey(id, "sk-new");
  assert.equal(existsSync(legacy), false, "entering a key supersedes the blob");
});

test("the catalog lists every preset for the Add menu", async () => {
  const { bridge } = await makeBridge();
  const cat = bridge.catalog();
  const ids = cat.map((p) => p.id);
  for (const id of ["anthropic", "openai", "claude-code", "codex", "ollama"]) assert.ok(ids.includes(id), id);
  const cc = cat.find((p) => p.id === "claude-code")!;
  assert.equal(cc.wire, "cli");
  assert.equal(cc.local, true);
  assert.equal(cc.needsKey, false);
  const anthropic = cat.find((p) => p.id === "anthropic")!;
  assert.equal(anthropic.local, false);
  assert.deepEqual(anthropic.models, { fast: "claude-haiku-4-5", mid: "claude-sonnet-4-6", deep: "claude-opus-4-8" });
});

test("agent settings merge over the defaults and persist", async () => {
  const { bridge } = await makeBridge();
  let v = await bridge.setAgentConfig({ thinking: "extended" });
  assert.equal(v.agent.thinking, "extended");
  assert.equal(v.agent.model, "mid");
  v = await bridge.setAgentConfig({ permission: "write", modelId: "gpt-x" });
  assert.equal(v.agent.thinking, "extended", "earlier choices are kept");
  assert.deepEqual(settingsFile().agent, { model: "mid", thinking: "extended", permission: "write", modelId: "gpt-x" });
});

test("a corrupt or foreign settings file starts empty instead of failing", async () => {
  writeFileSync(join(userData, "ai-settings.json"), JSON.stringify({ connections: "nope" }));
  let { bridge } = await makeBridge();
  assert.deepEqual((await bridge.getSettings()).connections, []);
  writeFileSync(join(userData, "ai-settings.json"), "{{{");
  ({ bridge } = await makeBridge());
  assert.deepEqual((await bridge.getSettings()).connections, []);
});

test("a settings write that fails never fails the action", async () => {
  const file = join(userData, "blocked");
  writeFileSync(file, "");
  // userData is a file: mkdir/writeFile underneath fail.
  const { setUserData } = await import("./aiBridge.fakes");
  setUserData(file);
  const { bridge } = await makeBridge();
  const v = await bridge.addConnection("ollama");
  assert.equal(v.connections.length, 1, "kept in memory for this run");
});

// ── local CLIs ───────────────────────────────────────────────────────────────

test("a CLI connection shows as usable only when its binary is found", async () => {
  const { bridge } = await makeBridge();
  await bridge.addConnection("claude-code");
  onNextSpawn((c) => {
    c.out("2.0.1 (Claude Code)\n");
    void c.exit(0);
  });
  let v = await bridge.getSettings();
  assert.equal(spawned[0].command, "claude");
  assert.deepEqual(spawned[0].args, ["--version"]);
  assert.equal(v.connections[0].usable, true);
  assert.equal(v.enabled, true);

  onNextSpawn((c) => c.fail("ENOENT"));
  v = await bridge.getSettings();
  assert.equal(v.connections[0].usable, false, "not installed");
  assert.equal(v.enabled, false);
});

test("Test on a CLI connection only checks the binary — it spends no quota", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("codex")).connections[0].id;
  onNextSpawn((c) => {
    c.out("codex-cli 0.9\n");
    void c.exit(0);
  });
  assert.deepEqual(await bridge.test(id), { ok: true, message: "Found `codex` (codex-cli 0.9)." });
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, ["--version"], "never a prompt");

  onNextSpawn((c) => void c.exit(0));
  assert.deepEqual(await bridge.test(id), { ok: true, message: "Found `codex`." }, "no version line");

  onNextSpawn((c) => c.fail("ENOENT"));
  const missing = await bridge.test(id);
  assert.equal(missing.ok, false);
  assert.equal(missing.expected, true, "a missing CLI is the user's setup, not our defect");
  assert.match(missing.message, /`codex` isn't installed or not on PATH\. Install the Codex CLI/);
  assert.equal(spawned.length, 3);
  onNextSpawn((c) => void c.exit(0));
  assert.equal((await bridge.getSettings()).connections[0].usable, true, "getSettings probes again, and it is back");
  assert.equal(spawned.length, 4);
});

// A Windows machine whose CLI came from Yarn v1's global install: its bin
// launcher hands over to the npm-style launcher in Yarn's own .bin, which
// runs a script under Node.
const YARN = "C:\\gs-fake-machine\\yarn";
const YARN_BIN = `${YARN}\\bin`;
const YARN_INNER = `${YARN}\\Data\\global\\node_modules\\.bin\\codex.cmd`;
const YARN_SCRIPT = `${YARN}\\Data\\global\\node_modules\\@openai\\codex\\bin\\codex.js`;
const NODE = "C:\\gs-fake-machine\\nodejs\\node.exe";
const LAUNCHERS: Record<string, string> = {
  [`${YARN_BIN}\\codex.cmd`.toLowerCase()]: '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\codex.cmd" %*\r\n',
  [YARN_INNER.toLowerCase()]:
    '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
};
function yarnMachine(withNode: boolean) {
  const files = new Set([`${YARN_BIN}\\codex.cmd`, YARN_INNER, YARN_SCRIPT, ...(withNode ? [NODE] : [])].map((f) => f.toLowerCase()));
  return fakeMachine({
    platform: "win32",
    env: { Path: `C:\\Windows\\system32;${YARN_BIN};C:\\gs-fake-machine\\nodejs`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    home: "C:\\gs-fake-machine\\home",
    isFile: (p) => files.has(p.toLowerCase()),
    readText: (p) => LAUNCHERS[p.toLowerCase()],
  });
}

test("Test on a Yarn-installed CLI follows its launchers to the script, and a real task runs it the same way", async () => {
  // Yarn's bin launcher names ANOTHER launcher; read as "not a package shim",
  // every task was refused while Settings said Ready.
  useMachine(yarnMachine(true));
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("codex")).connections[0].id;
  onNextSpawn((c) => {
    c.out("codex-cli 0.9\n");
    void c.exit(0);
  });
  assert.deepEqual(await bridge.test(id), { ok: true, message: "Found `codex` (codex-cli 0.9)." });
  assert.equal(spawned[0].file, NODE);
  assert.deepEqual(spawned[0].args, [YARN_SCRIPT, "--version"]);
});

test("Test on a launcher whose Node.js is missing says that — not 'isn't installed' — as the user's setup", async () => {
  useMachine(yarnMachine(false));
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("codex")).connections[0].id;
  const r = await bridge.test(id);
  assert.equal(r.ok, false);
  assert.match(r.message, /runs on Node\.js/);
  assert.equal(r.expected, true);
  assert.equal(spawned.length, 0);
});

test("Test on a CLI preset the app does not know says so", async () => {
  writeFileSync(
    join(userData, "ai-settings.json"),
    JSON.stringify({
      connections: [{ id: "m", label: "Mystery", preset: "mystery-cli", wire: "cli", baseUrl: "", models: { fast: "", mid: "", deep: "" }, needsKey: false }],
    }),
  );
  const { bridge } = await makeBridge();
  assert.deepEqual(await bridge.test("m"), { ok: false, message: "Unknown local CLI." });
  assert.equal(spawned.length, 0);
});

// ── Test on an HTTP connection ────────────────────────────────────────────────

test("Test on an HTTP connection asks the fast model for a one-word reply", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("ollama")).connections[0].id;
  model.replies.push({ content: "OK" });
  const r = await bridge.test(id);
  assert.deepEqual(r, { ok: true, message: "Connected — llama3.2 responded.", model: "llama3.2" });
  const req = model.chats[0];
  assert.equal(req.url, "http://localhost:11434/v1/chat/completions");
  assert.equal(req.body.model, "llama3.2", "the fast tier");
  // Room for a reasoning model to think before its one word (see the next test).
  assert.equal(req.body.max_tokens, 256);
  assert.match(String(req.body.messages?.[0].content), /Reply with exactly: OK/);
});

test("Test reports an empty reply, and a model that stopped cleanly with no text still counts", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("ollama")).connections[0].id;
  model.replies.push({ content: "", finish: "content_filter" });
  assert.deepEqual(await bridge.test(id), { ok: false, expected: true, message: "The model returned an empty response." });
  model.replies.push({ content: "", finish: "stop" });
  assert.equal((await bridge.test(id)).ok, true);
});

test("Test: a reasoning model that spent the whole cap thinking still answered — the connection works", async () => {
  // "The model returned an empty response." (two users): Gemini, gpt-oss and
  // the o-series think before they write, and a 200 with no text and a
  // `length` stop is the key, URL and model id all working.
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("ollama")).connections[0].id;
  model.replies.push({ content: "", finish: "length" });
  const r = await bridge.test(id);
  assert.deepEqual(r, { ok: true, message: "Connected — llama3.2 responded.", model: "llama3.2" });
  assert.equal(model.chats[0].body.max_tokens, 256);
});

test("Test explains a rejected key in the provider's words", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("openai")).connections[0].id;
  await bridge.setKey(id, "sk-bad");
  model.replies.push(new Response("{}", { status: 401 }));
  const r = await bridge.test(id);
  assert.equal(r.ok, false);
  assert.match(r.message, /api\.openai\.com rejected the API key \(HTTP 401\)/);
});

test("Test on a connection removed a moment ago is an expected condition", async () => {
  const { bridge } = await makeBridge();
  assert.deepEqual(await bridge.test("gone"), { ok: false, expected: true, message: "Connection not found." });
});

// ── the model picker ─────────────────────────────────────────────────────────

test("with no connection the model picker is empty", async () => {
  const { bridge } = await makeBridge();
  assert.deepEqual(await bridge.listModels(), []);
});

test("the model picker offers configured models, then live ones, then known ones — once each", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("openai")).connections[0].id;
  await bridge.setKey(id, "sk-k");
  model.models = new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }, { id: "gpt-live-1" }, { name: "named-model" }, {}] }));
  const ids = (await bridge.listModels(id)).map((m) => m.id);
  // configured: mid gpt-6.1-terra, deep gpt-6.1-sol, fast gpt-6-luna (also live: once);
  // then live, then the known ones not already listed
  assert.deepEqual(ids, ["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-luna", "gpt-live-1", "named-model", "gpt-6-astra"]);
  const listing = model.all.find((r) => r.url.endsWith("/models"))!;
  assert.equal(listing.url, "https://api.openai.com/v1/models");
  assert.equal(listing.headers.Authorization, "Bearer sk-k");
});

test("a keyless server is listed without an Authorization header, from a `models` array", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("ollama")).connections[0].id;
  await bridge.updateConnection({ id, baseUrl: "http://localhost:11434/v1///" });
  model.models = new Response(JSON.stringify({ models: [{ name: "qwen3" }] }));
  const ids = (await bridge.listModels()).map((m) => m.id);
  assert.deepEqual(ids, ["qwen2.5-coder", "qwen2.5-coder:32b", "llama3.2", "qwen3"], "the default connection is used");
  const listing = model.all.find((r) => r.url.endsWith("/models"))!;
  assert.equal(listing.url, "http://localhost:11434/v1/models", "trailing slashes trimmed");
  assert.equal(listing.headers.Authorization, undefined);
});

test("Anthropic's model list needs the key, sent as x-api-key", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("anthropic")).connections[0].id;
  model.models = new Response(JSON.stringify({ data: [{ id: "claude-live" }] }));
  let ids = (await bridge.listModels(id)).map((m) => m.id);
  assert.equal(model.all.length, 0, "no key: no request");
  assert.deepEqual(ids, ["claude-sonnet-4-6", "claude-opus-4-8", "claude-haiku-4-5"]);

  await bridge.setKey(id, "sk-ant");
  ids = (await bridge.listModels(id)).map((m) => m.id);
  const listing = model.all[0];
  assert.equal(listing.url, "https://api.anthropic.com/v1/models");
  assert.equal(listing.headers["x-api-key"], "sk-ant");
  assert.equal(listing.headers["anthropic-version"], "2023-06-01");
  assert.ok(ids.includes("claude-live"));
});

test("a failing or unreachable model list falls back to the known catalog", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("ollama")).connections[0].id;
  model.models = new Response("oops", { status: 500 });
  assert.deepEqual((await bridge.listModels(id)).map((m) => m.id), ["qwen2.5-coder", "qwen2.5-coder:32b", "llama3.2"]);
  model.models = () => {
    throw new TypeError("fetch failed");
  };
  assert.deepEqual((await bridge.listModels(id)).map((m) => m.id), ["qwen2.5-coder", "qwen2.5-coder:32b", "llama3.2"]);
  model.models = new Response("not json");
  assert.equal((await bridge.listModels(id)).length, 3);
});

test("a CLI connection's models come from the known catalog, with no request", async () => {
  const { bridge } = await makeBridge();
  const id = (await bridge.addConnection("claude-code")).connections[0].id;
  assert.deepEqual((await bridge.listModels(id)).map((m) => m.id), ["sonnet", "opus", "haiku"]);
  assert.equal(model.all.length, 0);
  assert.equal(spawned.length, 0);
});
