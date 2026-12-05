import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { CDP } from "../src/base/cdp.ts";
import { BOX_PHASE, PAGE_BOT_PHASE, PAGE_SELECT_BOT } from "../src/base/page.ts";
import { TOOLS } from "../src/client/mcp.ts";
import { call } from "../src/client/socket.ts";
import { checkAttachment, SLEEP_WARNING } from "../src/daemon/jobs.ts";
import { WORKS_WHILE_ASLEEP } from "../src/daemon/phase.ts";
import { daemonMethods, isAsleep, type Link, logLine, startServer, Waker } from "../src/daemon/server.ts";
import { ensureState, statePaths } from "../src/daemon/state.ts";
import { BotAsleepError, botAsleepMessage, ProtocolError } from "../src/shared/protocol.ts";

const BOT = {
  id: "b1",
  name: "Alpha",
  description: "",
  hidden: false,
  running: false,
  needsInput: false,
  unread: 0,
  lastActivity: null,
  preview: null,
};
/** What the app's own error says when the computer is parked. The daemon must never decide "asleep" from this text. */
const APP_ASLEEP =
  "Couldn't read /home/out.csv from the Bot's computer: Grok Bot has put the Bot's computer to sleep because its window hasn't been in front for 10 minutes (SAND_AWAY_PARK).";
/** What a page function returns when the app's failure code says the computer is parked. */
const PARKED = { groklinkAsleep: "SAND_AWAY_PARK" };

let home: string;
let saved: string | undefined;
let server: Server | null = null;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gl-asleep-"));
  saved = process.env.GROKLINK_HOME;
  process.env.GROKLINK_HOME = join(home, "state");
});
afterEach(() => {
  server?.close();
  server = null;
  if (saved === undefined) delete process.env.GROKLINK_HOME;
  else process.env.GROKLINK_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

type Page = {
  phase: string;
  /** Messages in the Bot's conversation. */
  messages: object[];
  /** How many file reads fail as asleep before one works. */
  asleepReads: number;
  /** How many routine reads come back { asleep } before one works. */
  asleepRoutines: number;
};

/** A fake page: Bots, a transcript, file reads and routines, with the Bot computer's phase. `wake` sets it to settled. */
function fakeApp(p: Partial<Page> = {}) {
  const page: Page = { phase: "away", messages: [], asleepReads: 0, asleepRoutines: 0, ...p };
  const counts = { wakes: 0, fileReads: 0, routineReads: 0 };
  const answer = (code: string, args: unknown[]): unknown => {
    // File reads first: the download page also reads the phase (to tag a parked no-bytes answer).
    if (code.includes("readAttachmentBytes")) {
      counts.fileReads++;
      if (page.asleepReads-- > 0) return PARKED;
      return Buffer.from("hello").toString("base64");
    }
    if (code.includes("boxHostPhase") && !code.includes("automations")) return page.phase;
    if (code.includes("automations")) {
      counts.routineReads++;
      if (page.asleepRoutines-- > 0) return { asleep: "away" };
      return { value: [] };
    }
    if (args.length === 3) return page.messages;
    return [BOT];
  };
  const cdp = {
    eval: async (expr: string) => answer(expr, []),
    call: async (fn: string, ...args: unknown[]) => answer(fn, args),
    send: async () => ({}),
  } as unknown as CDP;
  const link: Link = {
    mode: "pipe",
    connected: true,
    appVersion: "1.2.3",
    requireCdp: () => cdp,
    wake: async () => {
      counts.wakes++;
      page.phase = "settled";
    },
  };
  return { page, counts, link, cdp };
}

const fileMessage = {
  key: "m1",
  role: "assistant",
  kind: "file",
  text: "",
  links: [],
  at: null,
  file: { name: "out.csv", path: "/home/out.csv" },
};

function methods(app: ReturnType<typeof fakeApp>, now = { t: 0 }, extraLink: Partial<Link> = {}) {
  const lines: string[] = [];
  const m = daemonMethods(
    { ...app.link, ...extraLink },
    { log: (l) => lines.push(l), wake: { waitMs: 200, pollMs: 5, retryMs: 1, now: () => now.t } },
  );
  return { m, lines };
}

// ---- asleep → wake → retry ----

test("asleep → wake succeeds → the retry works (download), the file is saved once, and the log says so", async () => {
  const app = fakeApp({ messages: [fileMessage], asleepReads: 1 });
  const { m, lines } = methods(app);
  const r = (await m.download({ bot: "Alpha" })) as { files: { savedTo: string }[] };
  assert.equal(r.files.length, 1);
  assert.equal(app.counts.wakes, 1);
  assert.equal(app.counts.fileReads, 2);
  const dir = join(process.env.GROKLINK_HOME ?? "", "downloads", "Alpha");
  assert.deepEqual(readdirSync(dir), ["out.csv"]);
  assert.ok(lines.includes("woke Alpha for download"));
});

test("asleep → wake succeeds → the retry works (routines list)", async () => {
  const app = fakeApp({ asleepRoutines: 1 });
  const { m, lines } = methods(app);
  const r = (await m.routines({ action: "list", bot: "Alpha" })) as { routines: unknown[]; untrusted: boolean };
  assert.deepEqual(r.routines, []);
  assert.equal(app.counts.wakes, 1);
  assert.ok(lines.includes("woke Alpha for routines"));
});

test("asleep → wake succeeds → the retry works (read)", async () => {
  const app = fakeApp();
  let first = true;
  const cdp = app.link.requireCdp();
  const inner = cdp.call.bind(cdp);
  (cdp as unknown as { call: (fn: string, ...args: unknown[]) => Promise<unknown> }).call = async (fn: string, ...args: unknown[]) => {
    if (args.length === 3 && first) {
      first = false;
      return PARKED;
    }
    return inner(fn, ...args);
  };
  const { m, lines } = methods(app);
  assert.deepEqual(((await m.read({ bot: "Alpha" })) as { messages: unknown[] }).messages, []);
  assert.ok(lines.includes("woke Alpha for read"));
});

test("asleep → wake fails (still away) → one plain retry → bot_asleep with retryAfterSec 10, never internal; the log says why", async () => {
  const app = fakeApp({ messages: [fileMessage], asleepReads: 5 });
  const { m, lines } = methods(app, { t: 0 }, { wake: async () => {} }); // the window came forward but the phase stays away
  await assert.rejects(
    Promise.resolve().then(() => m.download({ bot: "Alpha" })),
    (e: Error & { code?: string; retryAfterSec?: number }) => {
      assert.ok(e instanceof BotAsleepError);
      assert.equal(e.code, "bot_asleep");
      assert.equal(e.retryAfterSec, 10);
      assert.equal(
        e.message,
        "Alpha's computer is asleep; this step needs it. Retry once after ~10 s. Only if that fails, ask the user to bring the Grok Bot window to the front.",
      );
      return true;
    },
  );
  assert.ok(lines.some((l) => l.startsWith("wake failed for Alpha (download)")));
  assert.ok(lines.includes("download for Alpha: still asleep on the retry"));
  assert.equal(app.counts.fileReads, 2, "one retry even when the wake didn't work, and only one");
});

test("asleep → woke but still asleep on the retry → bot_asleep (one retry only)", async () => {
  const app = fakeApp({ messages: [fileMessage], asleepReads: 5 });
  const { m, lines } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.download({ bot: "Alpha" })),
    { code: "bot_asleep" },
  );
  assert.equal(app.counts.fileReads, 2);
  assert.equal(app.counts.wakes, 1);
  assert.ok(!lines.some((l) => l.startsWith("woke")), "woke is logged only when the retry works");
});

test("focus rate limit: at most one wake per Bot per 60 s; within it, the call still gets its one plain retry", async () => {
  const app = fakeApp({ messages: [fileMessage], asleepReads: 1 });
  const now = { t: 1_000_000 };
  const { m, lines } = methods(app, now);
  await m.download({ bot: "Alpha" });
  assert.equal(app.counts.wakes, 1);
  // Asleep again 30 s later: no second focus grab.
  app.page.phase = "away";
  app.page.asleepReads = 1;
  now.t += 30_000;
  await m.download({ bot: "Alpha" });
  assert.equal(app.counts.wakes, 1);
  assert.ok(lines.some((l) => l.startsWith("wake skipped for Alpha (download)")));
  assert.ok(lines.includes("download for Alpha worked on the retry"));
  // Still asleep on that retry too: now it's bot_asleep.
  app.page.phase = "away";
  app.page.asleepReads = 2;
  await assert.rejects(
    Promise.resolve().then(() => m.download({ bot: "Alpha" })),
    { code: "bot_asleep" },
  );
  assert.equal(app.counts.wakes, 1);
  // After 60 s it may wake again.
  now.t += 31_000;
  app.page.asleepReads = 1;
  await m.download({ bot: "Alpha" });
  assert.equal(app.counts.wakes, 2);
});

test("the rate limit is per Bot", async () => {
  const app = fakeApp();
  const lines: string[] = [];
  let wakes = 0;
  const w = new Waker({ ...app.link, wake: async () => void wakes++ }, (l) => lines.push(l), {
    waitMs: 20,
    pollMs: 5,
    retryMs: 1,
    now: () => 0,
  });
  const asleep = (bot: string) => () => Promise.reject(new BotAsleepError(bot));
  const alpha = { id: "b1", name: "Alpha" };
  await assert.rejects(w.attempt("read", alpha, asleep("Alpha")), { code: "bot_asleep" });
  await assert.rejects(w.attempt("read", { id: "b2", name: "Beta" }, asleep("Beta")), { code: "bot_asleep" });
  assert.equal(wakes, 2);
  await assert.rejects(w.attempt("read", alpha, asleep("Alpha")), { code: "bot_asleep" });
  assert.equal(wakes, 2);
  // The limit follows the Bot's id: the same Bot under another name (its id, a prefix, different case) isn't woken again.
  await assert.rejects(w.attempt("read", { id: "b1", name: "b1" }, asleep("b1")), { code: "bot_asleep" });
  await assert.rejects(w.attempt("read", { id: "b1", name: "ALPHA" }, asleep("ALPHA")), { code: "bot_asleep" });
  assert.equal(wakes, 2);
  // And a different Bot that happens to share a name isn't held back by it.
  await assert.rejects(w.attempt("read", { id: "b3", name: "Alpha" }, asleep("Alpha")), { code: "bot_asleep" });
  assert.equal(wakes, 3);
});

test("non-asleep errors are passed through untouched, with no wake", async () => {
  const app = fakeApp();
  const w = new Waker(app.link, () => {}, { waitMs: 20, pollMs: 5, retryMs: 1 });
  await assert.rejects(
    w.attempt("read", { id: "b1", name: "Alpha" }, () => Promise.reject(new ProtocolError("not_found", "nope"))),
    { code: "not_found" },
  );
  assert.equal(app.counts.wakes, 0);
  assert.equal(isAsleep(new Error("Couldn't read usage")), false);
});

test("asleep is decided by the error's class, never by message text", async () => {
  assert.equal(isAsleep(new BotAsleepError("Alpha")), true);
  // Text that used to match: the app's own wording, our wording, the app's failure code.
  for (const text of [APP_ASLEEP, "Alpha's computer is asleep.", "sand-box-blocked", "SAND_AWAY_PARK"]) {
    assert.equal(isAsleep(new Error(text)), false, text);
    assert.equal(isAsleep(new ProtocolError("internal", text)), false, text);
  }
  // A routine named like an asleep error: the "no such routine" error names it, and is not treated as asleep.
  const app = fakeApp({ phase: "settled" });
  const { m, lines } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "run", bot: "Alpha", routine: "computer is asleep" })),
    (e: Error & { code?: string }) => e.code === undefined && /^No routine "computer is asleep"/.test(e.message),
  );
  assert.equal(app.counts.wakes, 0);
  assert.deepEqual(lines, []);
});

test("routine actions that message the Bot are never retried; an asleep failure there is still bot_asleep", async () => {
  const app = fakeApp();
  const { m } = methods(app);
  // "remove" goes through the Bot (a message). The send reports the computer parked.
  const cdp = app.link.requireCdp();
  const inner = cdp.call.bind(cdp);
  let sends = 0;
  (cdp as unknown as { call: (fn: string, ...args: unknown[]) => Promise<unknown> }).call = async (fn: string, ...args: unknown[]) => {
    if (fn.includes("sendPrompt")) {
      sends++;
      return PARKED;
    }
    return inner(fn, ...args);
  };
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "remove", bot: "Alpha", routine: "Daily", confirm: "Daily" })),
    {
      code: "bot_asleep",
      message:
        "Alpha's computer is asleep; this step needs it. Retry once after ~10 s. Only if that fails, ask the user to bring the Grok Bot window to the front.",
    },
  );
  assert.equal(sends, 1, "not retried");
  assert.equal(app.counts.wakes, 0);
});

// ---- the wake waits on the target Bot's own computer ----

/**
 * Two Bots: Alpha open in the window and awake, Beta asleep. The app keeps one phase, for the open Bot's computer, as
 * Grok Bot 1.6 does. Beta's computer turns settled after `betaWakesAfter` phase reads once Beta is open.
 */
function twoBots(betaWakesAfter: number) {
  const phases: Record<string, string> = { a: "settled", b: "away" };
  const state = { open: "a", betaReads: 0, selects: [] as string[], wakes: 0 };
  const cdp = {
    eval: async (expr: string) => (expr === BOX_PHASE ? phases[state.open] : null),
    call: async (fn: string, ...args: unknown[]) => {
      const id = args[0] as string;
      if (fn === PAGE_SELECT_BOT) {
        state.selects.push(id);
        if (!(id in phases)) return false;
        state.open = id;
        return true;
      }
      if (fn === PAGE_BOT_PHASE) {
        if (state.open !== id) return null;
        if (id === "b" && ++state.betaReads >= betaWakesAfter) phases.b = "settled";
        return phases[id];
      }
      throw new Error("unexpected page call");
    },
    send: async () => ({}),
  } as unknown as CDP;
  const link: Link = {
    mode: "pipe",
    connected: true,
    appVersion: "1.6.0",
    requireCdp: () => cdp,
    wake: async () => {
      state.wakes++;
    },
  };
  /** Beta's routines, read from the store: asleep unless Beta's own computer is settled. */
  const routinesB = async () => {
    if (phases.b !== "settled") throw new BotAsleepError("Beta");
    return { bot: "Beta", routines: [] };
  };
  return { phases, state, link, routinesB };
}

test("wake: Alpha being awake never counts for Beta; the call fails with bot_asleep and nothing logs woke", async () => {
  const app = twoBots(Number.POSITIVE_INFINITY);
  const lines: string[] = [];
  const w = new Waker(app.link, (l) => lines.push(l), { waitMs: 40, pollMs: 5, retryMs: 1 });
  await assert.rejects(w.attempt("routines", { id: "b", name: "Beta" }, app.routinesB), { code: "bot_asleep" });
  assert.deepEqual(app.state.selects, ["b"], "Beta was opened, as a sidebar click would");
  assert.ok(!lines.some((l) => l.startsWith("woke")));
  assert.ok(lines.includes("wake failed for Beta (routines): still asleep after 0 s"));
});

test("wake: succeeds once Beta's own phase turns settled, and logs woke only after the retry works", async () => {
  const app = twoBots(3);
  const lines: string[] = [];
  const debug: string[] = [];
  const w = new Waker(app.link, (l) => lines.push(l), { waitMs: 2000, pollMs: 5, retryMs: 1, debug: (l) => debug.push(l) });
  assert.deepEqual(await w.attempt("routines", { id: "b", name: "Beta" }, app.routinesB), { bot: "Beta", routines: [] });
  assert.equal(app.state.open, "b");
  assert.equal(app.state.wakes, 1);
  assert.deepEqual(lines, ["woke Beta for routines"]);
  // Each phase reading during the wait is a debug line.
  assert.deepEqual(debug, ["wake Beta (routines): phase away", "wake Beta (routines): phase away", "wake Beta (routines): phase settled"]);
});

test("wake: settled, but the retry is still asleep → bot_asleep and no woke line", async () => {
  const app = twoBots(1);
  const lines: string[] = [];
  const w = new Waker(app.link, (l) => lines.push(l), { waitMs: 200, pollMs: 5, retryMs: 1 });
  await assert.rejects(
    w.attempt("routines", { id: "b", name: "Beta" }, () => Promise.reject(new BotAsleepError("Beta"))),
    { code: "bot_asleep" },
  );
  assert.deepEqual(lines, ["routines for Beta: still asleep on the retry"]);
});

test("wake: a Bot that can't be opened in the window isn't waited on", async () => {
  const app = twoBots(1);
  const lines: string[] = [];
  const w = new Waker(app.link, (l) => lines.push(l), { waitMs: 200, pollMs: 5, retryMs: 1 });
  await assert.rejects(
    w.attempt("read", { id: "gone", name: "Gone" }, () => Promise.reject(new BotAsleepError("Gone"))),
    { code: "bot_asleep" },
  );
  assert.deepEqual(lines, [
    "wake failed for Gone (read): couldn't open it in the Grok Bot window",
    "read for Gone: still asleep on the retry",
  ]);
});

// ---- no_files ----

test("download: a Bot with no file messages is no_files, not internal", async () => {
  const app = fakeApp({ messages: [{ key: "m1", role: "assistant", kind: "text", text: "hi", links: [], at: null }] });
  const { m } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.download({ bot: "Alpha" })),
    (e: Error & { code?: string }) => {
      assert.equal(e.code, "no_files");
      assert.equal(e.message, "Alpha hasn't sent any files.");
      return true;
    },
  );
  await assert.rejects(
    Promise.resolve().then(() => m.download({ bot: "Alpha", keys: ["nope"] })),
    { code: "not_found" },
  );
  await assert.rejects(
    Promise.resolve().then(() => m.download({ bot: "Alpha", keys: ["m1"] })),
    { code: "bad_request" },
  );
  assert.equal(app.counts.wakes, 0);
});

// ---- log lines and the wire ----

async function serve(methods: Record<string, (p: Record<string, unknown>) => unknown>) {
  const paths = statePaths(join(home, "sock"));
  const { token } = ensureState(paths);
  const lines: string[] = [];
  server = await startServer({ socketPath: paths.socket, token, methods, log: (l) => lines.push(l) });
  return { paths, lines };
}

test("log lines: every failed call logs <method> failed (<code>[, rule <rule>]): <first line>", async () => {
  const fileErr = Object.assign(
    new ProtocolError("file_blocked", "Attachment key.pem is a credential file (rule secret_name); Grok Link won't send it.\nsecond line"),
    {
      rule: "secret_name",
    },
  );
  const { paths, lines } = await serve({
    task: () => {
      throw fileErr;
    },
    read: () => {
      throw new BotAsleepError("Alpha");
    },
    routines: () => {
      throw new Error(APP_ASLEEP);
    },
    bots: () => {
      throw new Error("boom\nBot said: secret reply text");
    },
  });
  await assert.rejects(
    call("task", {}, paths),
    (e: Error & { code?: string; rule?: string }) => e.code === "file_blocked" && e.rule === "secret_name",
  );
  await assert.rejects(call("read", {}, paths), (e: Error & { code?: string; retryAfterSec?: number }) => {
    assert.equal(e.code, "bot_asleep");
    assert.equal(e.retryAfterSec, 10);
    assert.match(e.message, /\nretryAfterSec: 10$/, "MCP clients see it in the text");
    return true;
  });
  // An app error whose text mentions sleep is not bot_asleep: only BotAsleepError is.
  await assert.rejects(call("routines", {}, paths), { code: "internal" });
  await assert.rejects(call("bots", {}, paths), { code: "internal" });
  // Every failed call keeps its first line only (0.1.8: internal ones too, so the log says why).
  assert.deepEqual(lines, [
    "task failed (file_blocked, rule secret_name): Attachment key.pem is a credential file (rule secret_name); Grok Link won't send it.",
    "read failed (bot_asleep): Alpha's computer is asleep; this step needs it. Retry once after ~10 s. Only if that fails, ask the user to bring the Grok Bot window to the front.",
    `routines failed (internal): ${APP_ASLEEP}`,
    "bots failed (internal): boom",
  ]);
  for (const l of lines) assert.ok(!l.includes("secret reply text"));
});

test("logLine: first line only, at most 200 characters", () => {
  assert.equal(logLine("one\ntwo"), "one");
  assert.equal(logLine("x".repeat(300)), `${"x".repeat(200)}…`);
});

// ---- file_blocked ----

test("file_blocked names the rule and the basename, and says not to retry", () => {
  const user = join(home, "user");
  const state = join(user, ".groklink");
  mkdirSync(join(user, ".ssh"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(join(user, "work"), { recursive: true });
  const key = join(user, "work", "key.pem");
  const inSsh = join(user, ".ssh", "config");
  writeFileSync(key, "x");
  writeFileSync(inSsh, "x");
  const check = (file: string) => {
    try {
      checkAttachment(file, { home: user, stateHome: state });
      return null;
    } catch (e) {
      return e as ProtocolError & { rule?: string };
    }
  };
  const k = check(key);
  assert.equal(k?.code, "file_blocked");
  assert.equal(k?.rule, "secret_name");
  assert.equal(
    k?.message,
    "Attachment key.pem is a credential file by its name (rule secret_name); Grok Link won't send it. Don't retry with the same file or a renamed copy. Nothing was sent.",
  );
  assert.ok(!k?.message.includes(user), "basename only, not the full path");
  const s = check(inSsh);
  assert.equal(s?.rule, "credential_folder");
  assert.match(s?.message ?? "", /^Attachment config is in a folder that holds keys or credentials \(rule credential_folder\)/);
  writeFileSync(join(state, "attach-roots.json"), JSON.stringify([join(user, "elsewhere")]));
  const fine = join(user, "work", "notes.md");
  writeFileSync(fine, "x");
  const r = check(fine);
  assert.equal(r?.rule, "attach_roots");
  assert.match(r?.message ?? "", /^Attachment notes\.md is outside the folders listed in attach-roots\.json \(rule attach_roots\)/);
  assert.ok(existsSync(fine));
});

// ---- 0.1.9: try first, one retry, and texts addressed to the agent ----

test("read while the Bot's computer is asleep: tried at once and works, with no wake, no retry and no log line", async () => {
  const app = fakeApp({ phase: "away", messages: [fileMessage] });
  const { m, lines } = methods(app);
  const r = (await m.read({ bot: "Alpha" })) as { messages: unknown[] };
  assert.equal(r.messages.length, 1);
  assert.equal(app.counts.wakes, 0);
  assert.deepEqual(lines, []);
});

test("download while asleep and nothing can wake it: one plain retry, which works, so no bot_asleep", async () => {
  const app = fakeApp({ messages: [fileMessage], asleepReads: 1 });
  const { m, lines } = methods(app, { t: 0 }, { wake: undefined });
  const r = (await m.download({ bot: "Alpha" })) as { files: unknown[] };
  assert.equal(r.files.length, 1);
  assert.equal(app.counts.fileReads, 2);
  assert.equal(app.counts.wakes, 0);
  assert.deepEqual(lines, ["wake failed for Alpha (download): no window to bring to the front", "download for Alpha worked on the retry"]);
});

test("bot_asleep only after the attempt and exactly one retry both fail, with a pause before the retry", async () => {
  const lines: string[] = [];
  const app = fakeApp();
  const w = new Waker({ ...app.link, wake: undefined }, (l) => lines.push(l), { retryMs: 30 });
  let tries = 0;
  const t0 = Date.now();
  await assert.rejects(
    w.attempt("read", { id: "b1", name: "Alpha" }, async () => {
      tries++;
      throw new BotAsleepError("Alpha");
    }),
    (e: Error & { code?: string; retryAfterSec?: number }) => {
      assert.equal(e.code, "bot_asleep");
      assert.equal(e.retryAfterSec, 10);
      assert.equal(e.message, botAsleepMessage("Alpha"));
      return true;
    },
  );
  assert.equal(tries, 2);
  assert.ok(Date.now() - t0 >= 25, "paused before the retry");
  assert.equal(lines.at(-1), "read for Alpha: still asleep on the retry");
});

test("bot_asleep's message speaks to the agent: retry once first, ask the user only if that fails", () => {
  const msg = new BotAsleepError("Beta").message;
  assert.equal(
    msg,
    "Beta's computer is asleep; this step needs it. Retry once after ~10 s. Only if that fails, ask the user to bring the Grok Bot window to the front.",
  );
  assert.ok(!msg.startsWith("Bring"), "not an order to the user");
  assert.ok(msg.indexOf("Retry once") < msg.indexOf("ask the user"));
});

test("a job's parked warning says no action is needed", () => {
  assert.match(SLEEP_WARNING, /^No action needed: the job is still running\./);
  assert.match(SLEEP_WARNING, /Keep polling; don't ask the user to do anything\./);
  assert.doesNotMatch(SLEEP_WARNING, /bring|front is/i);
});

test("health lists read, download and job among what works while asleep", () => {
  for (const what of ["task", "job", "read", "download (tried, then retried once)"]) assert.ok(WORKS_WHILE_ASLEEP.includes(what), what);
});

test("tool descriptions: asleep is no reason to ask the user; parked is informational; ask only after a retried bot_asleep", () => {
  const d = Object.fromEntries(TOOLS.map((t) => [t.name.replace("groklink_", ""), t.description]));
  assert.match(d.task, /Tasks work while the Bot's computer is asleep; don't ask the user to bring the window forward\./);
  assert.match(
    d.job,
    /a "parked" warning is informational \(the job keeps running\): keep polling; don't tell the user it's stuck or ask them to do anything\./,
  );
  assert.match(d.read, /Works while the Bot's computer is asleep; just call it\./);
  assert.match(d.download, /Tried even while the Bot's computer is asleep; just call it\./);
  assert.match(d.routines, /All actions work while the Bot's computer is asleep\./);
  const ask =
    "bot_asleep: retry once after retryAfterSec; only if that fails too, ask the user to bring the Grok Bot window to the front. Never loop.";
  for (const name of ["read", "download", "routines"]) assert.ok(d[name].includes(ask), name);
  // Nowhere does a description tell the agent to ask the user first.
  for (const [name, text] of Object.entries(d)) assert.doesNotMatch(text, /If it fails with bot_asleep, ask the user/, name);
});
