// Routine list and run while a Bot's computer is asleep: the Bot is asked instead (0.1.8 items 2 and 4).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CDP } from "../src/base/cdp.ts";
import { PAGE_BOT_PHASE, PAGE_SELECT_BOT } from "../src/base/page.ts";
import { escapeControlInStrings, parseRoutineList, repairQuotes } from "../src/base/routines.ts";
import type { Jobs } from "../src/daemon/jobs.ts";
import { daemonMethods, type Link } from "../src/daemon/server.ts";
import { ProtocolError } from "../src/shared/protocol.ts";

const bot = (id: string, name: string) => ({
  id,
  name,
  description: "",
  hidden: false,
  running: false,
  needsInput: false,
  unread: 0,
  lastActivity: null,
  preview: null,
});

const STORE_ROUTINE = { id: "r1", name: "Daily", prompt: "Summarise the news", trigger: "cron 0 9 * * *", enabled: true, lastRun: null };

const listReply = (routines: unknown[]) => `Here you go.\nGROKBOT_RESULT ${JSON.stringify({ ok: true, routines })}`;

/**
 * A fake app with Bots whose computers are awake or asleep. An asleep Bot's computer never wakes, so the store read
 * fails and the Bot is asked. `replies[botId]` are the Bot's answers to the messages it gets, in order.
 */
function fakeApp(o: { awake: string[]; replies: Record<string, string[]> }) {
  const bots = [bot("a", "Alpha"), bot("b", "Beta"), bot("c", "Gamma")];
  const state = { open: "a", sent: [] as { id: string; text: string }[] };
  const answer = (fn: string, args: unknown[]): unknown => {
    const id = args[0] as string;
    if (fn === PAGE_SELECT_BOT) {
      state.open = id;
      return true;
    }
    if (fn === PAGE_BOT_PHASE) return state.open === id ? (o.awake.includes(id) ? "settled" : "away") : null;
    if (fn.includes("automations")) return o.awake.includes(args[1] as string) ? { value: [STORE_ROUTINE] } : { asleep: "away" };
    if (fn.includes("sendPrompt")) {
      state.sent.push({ id, text: args[1] as string });
      return `k${state.sent.length}`;
    }
    // The page-side wait (bot id, since, timeout, settle, heartbeat, sink): the Bot's next answer.
    if (args.length === 6) {
      const text = o.replies[id]?.shift() ?? "";
      return {
        status: "done",
        messages: [{ key: `r${state.sent.length}`, role: "assistant", kind: "message", text, links: [], at: null }],
        elapsedMs: 1,
      };
    }
    return bots;
  };
  const cdp = {
    eval: async () => null,
    call: async (fn: string, ...args: unknown[]) => answer(fn, args),
    send: async () => ({}),
  } as unknown as CDP;
  const link: Link = { mode: "pipe", connected: true, appVersion: "1.6.0", requireCdp: () => cdp, wake: async () => {} };
  return { link, state };
}

/** The policy and usage checks routines get from Jobs: "post this on X" is blocked. */
const jobs = {
  checkPolicy(text: string) {
    if (/post this on x/i.test(text))
      throw new ProtocolError("blocked_by_policy", "Blocked by Grok Link's safety policy (rule x_write). Nothing was sent.");
  },
  async checkUsage() {},
} as unknown as Jobs;

function methods(app: ReturnType<typeof fakeApp>) {
  const lines: string[] = [];
  const m = daemonMethods(app.link, { jobs, log: (l) => lines.push(l), wake: { waitMs: 20, pollMs: 5 } });
  return { m, lines };
}

test("list for an asleep Bot asks the Bot and returns its routines with source: bot", async () => {
  const app = fakeApp({
    awake: [],
    replies: { b: [listReply([{ id: "r9", name: "Weekly", schedule: "0 9 * * 1", enabled: true, lastRun: null, prompt: "Check mail" }])] },
  });
  const { m, lines } = methods(app);
  const r = (await m.routines({ action: "list", bot: "Beta" })) as Record<string, unknown>;
  assert.equal(r.source, "bot");
  assert.equal(r.untrusted, true);
  assert.equal(r.bot, "Beta");
  assert.deepEqual(r.routines, [{ id: "r9", name: "Weekly", schedule: "0 9 * * 1", enabled: true, lastRun: null, prompt: "Check mail" }]);
  assert.equal(app.state.sent.length, 1);
  assert.match(app.state.sent[0].text, /list your routines\. Change nothing\./);
  assert.ok(lines.includes("routines list for Beta: computer asleep, asking the Bot"));
});

test("list for an awake Bot reads the store first, with source: store, and sends nothing", async () => {
  const app = fakeApp({ awake: ["a"], replies: {} });
  const { m } = methods(app);
  const r = (await m.routines({ action: "list", bot: "Alpha" })) as Record<string, unknown>;
  assert.equal(r.source, "store");
  assert.deepEqual(r.routines, [STORE_ROUTINE]);
  assert.equal(app.state.sent.length, 0);
});

test("invalid replies: one stricter re-ask, then bad_reply quoting the first 200 chars of the reply, never a crash", async () => {
  for (const text of [
    "I couldn't do that.",
    "GROKBOT_RESULT {not json",
    'GROKBOT_RESULT {"ok":true,"routines":"none"}',
    "GROKBOT_RESULT [1,2,3]",
    "```json\n{ broken: true, }\n```",
    'Here are some numbers: [1, 2] and {"weather": "sunny"}',
  ]) {
    const second = `Still no JSON here. ${"x".repeat(300)}`;
    const app = fakeApp({ awake: [], replies: { b: [text, second] } });
    const { m } = methods(app);
    await assert.rejects(
      Promise.resolve().then(() => m.routines({ action: "list", bot: "Beta" })),
      (e: Error & { code?: string }) => {
        assert.equal(e.code, "bad_reply", text);
        const [first, quoted] = e.message.split("\n");
        // daemon.log records only the first line: fixed wording, no Bot text.
        assert.equal(first, "Beta didn't reply with its routines as JSON.", text);
        assert.equal(quoted, `The reply began (untrusted text): ${JSON.stringify(second.slice(0, 200))}`);
        return true;
      },
    );
    assert.equal(app.state.sent.length, 2, `asked once more: ${text}`);
    assert.match(app.state.sent[1].text, /Reply with only a ```json code block holding the JSON, with no other text/);
    assert.ok(!app.state.sent[1].text.includes("no code fence"));
  }
});

test("a Bot that says it can't list its routines isn't asked again; the error quotes its reply", async () => {
  const reply = 'GROKBOT_RESULT {"ok":false,"error":"no routine tools here"}';
  const app = fakeApp({ awake: [], replies: { b: [reply] } });
  const { m } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "list", bot: "Beta" })),
    { code: "bad_reply", message: `Beta said it couldn't list its routines.\nThe reply began (untrusted text): ${JSON.stringify(reply)}` },
  );
  assert.equal(app.state.sent.length, 1);
});

test("the re-ask works: the stricter second answer is used", async () => {
  const app = fakeApp({
    awake: [],
    replies: { b: ["Sure! You have one routine, Weekly, every Monday.", '{"ok":true,"routines":[{"id":"r9","name":"Weekly"}]}'] },
  });
  const { m } = methods(app);
  const r = (await m.routines({ action: "list", bot: "Beta" })) as { routines: { id: string }[]; source: string };
  assert.deepEqual(
    r.routines.map((x) => x.id),
    ["r9"],
  );
  assert.equal(r.source, "bot");
  assert.equal(app.state.sent.length, 2);
});

const msg = (text: string) => [{ key: "m1", role: "assistant" as const, kind: "message", text, links: [], at: null }];
const WEEKLY = { id: "r9", name: "Weekly", schedule: "0 9 * * 1", enabled: true, lastRun: null, prompt: "Check mail" };

test("tolerant parsing: fenced JSON, with or without a language, and a fence after the tag line", () => {
  const body = JSON.stringify({ ok: true, routines: [WEEKLY] }, null, 2);
  for (const text of [
    `\`\`\`json\n${body}\n\`\`\``,
    `Here you go:\n\n\`\`\`\n${body}\n\`\`\`\nLet me know if you need anything else.`,
    `GROKBOT_RESULT\n\`\`\`json\n${body}\n\`\`\``,
    `GROKBOT_RESULT \`${JSON.stringify({ ok: true, routines: [WEEKLY] })}\``,
    `GROKBOT_RESULT: ${JSON.stringify({ ok: true, routines: [WEEKLY] })}`,
  ])
    assert.deepEqual(parseRoutineList(msg(text), "Beta"), { routines: [WEEKLY], skipped: 0 }, text);
});

test("tolerant parsing: JSON inside prose, a bare array, and JSON that isn't the list is passed over", () => {
  const cases = [
    `I checked my routines. ${JSON.stringify({ ok: true, routines: [WEEKLY] })} That's everything!`,
    `Your routines are ${JSON.stringify([WEEKLY])}.`,
    // An unrelated object first (with braces inside a string), then the list.
    `Config {"note": "use {braces} and [brackets]"} then the list: ${JSON.stringify({ routines: [WEEKLY] })}`,
  ];
  for (const text of cases) assert.deepEqual(parseRoutineList(msg(text), "Beta").routines, [WEEKLY], text);
  assert.deepEqual(parseRoutineList(msg("No routines yet: []"), "Beta"), { routines: [], skipped: 0 });
});

test("tolerant parsing: common key variants", () => {
  const text = JSON.stringify({
    items: [
      { routine_id: "r1", title: "Daily", cron: "0 9 * * *", status: "active", last_run_at: "2026-12-01T09:00:00Z", instructions: "News" },
      {
        automationId: 7,
        label: "Paused one",
        trigger: { type: "cron", schedule: "0 8 * * 1" },
        isEnabled: false,
        lastRun: { at: "2026-11-30T08:00:00Z" },
      },
      { uuid: "r3", name: "Odd", state: "maybe" },
    ],
  });
  assert.deepEqual(parseRoutineList(msg(text), "Beta").routines, [
    { id: "r1", name: "Daily", schedule: "0 9 * * *", enabled: true, lastRun: "2026-12-01T09:00:00Z", prompt: "News" },
    { id: "7", name: "Paused one", schedule: "0 8 * * 1", enabled: false, lastRun: "2026-11-30T08:00:00Z", prompt: null },
    { id: "r3", name: "Odd", schedule: null, enabled: null, lastRun: null, prompt: null },
  ]);
  const nested = JSON.stringify({ ok: true, result: { automations: [{ id: "r1", name: "Daily" }] } });
  assert.deepEqual(
    parseRoutineList(msg(nested), "Beta").routines.map((r) => r.id),
    ["r1"],
  );
});

// ---- raw newlines inside string values (a multi-line routine prompt) ----

/** The JSON a Bot wrote with a multi-line prompt: real newlines, a CRLF and a tab inside the string, as JSON.parse rejects. */
const MULTILINE_PROMPT = 'Every morning:\n1. Read the news\r\n2. Summarise it\tbriefly\n3. Say "done"';
const rawJson = (o: object) =>
  JSON.stringify(o).replace(JSON.stringify(MULTILINE_PROMPT).slice(1, -1), MULTILINE_PROMPT.replace(/"/g, '\\"'));
const MULTI = { id: "r1", name: "Morning", schedule: "0 7 * * *", enabled: true, lastRun: null, prompt: MULTILINE_PROMPT };

test("raw newlines in a string: a GROKBOT_RESULT line whose prompt runs over several lines", () => {
  const json = rawJson({ ok: true, routines: [MULTI] });
  assert.throws(() => JSON.parse(json), "the Bot's JSON really is invalid as written");
  const text = `Here are your routines.\nGROKBOT_RESULT ${json}\nAnything else?`;
  assert.deepEqual(parseRoutineList(msg(text), "Beta"), { routines: [MULTI], skipped: 0 });
});

test("raw newlines in a string: a bare-JSON reply", () => {
  const json = rawJson([MULTI]);
  assert.throws(() => JSON.parse(json));
  assert.deepEqual(parseRoutineList(msg(json), "Beta"), { routines: [MULTI], skipped: 0 });
  // Pretty-printed too: the newlines between tokens stay whitespace, only the ones inside strings are escaped.
  const pretty = rawJson({ ok: true, routines: [MULTI] }).replace('{"ok":true,', '{\n  "ok": true,\n  ');
  assert.deepEqual(parseRoutineList(msg(pretty), "Beta").routines, [MULTI]);
});

test("raw newlines in a string: list for an asleep Bot reads it on the first answer, no re-ask", async () => {
  const app = fakeApp({ awake: [], replies: { b: [`Done.\nGROKBOT_RESULT ${rawJson({ ok: true, routines: [MULTI] })}`] } });
  const { m } = methods(app);
  const r = (await m.routines({ action: "list", bot: "Beta" })) as { routines: unknown[] };
  assert.deepEqual(r.routines, [MULTI]);
  assert.equal(app.state.sent.length, 1);
});

// ---- bare quotes and raw newlines inside string values (live message t369s1789) ----

/**
 * The shape of message t369s1789, as Grok Link read it from the transcript: one GROKBOT_RESULT line, a routine whose
 * "prompt" has raw newlines and bare inner quotes (`an "anchored 0x..." line`), backticks, `$`, `~` paths and a URL.
 * The wording is neutral (the real one names a person, a wallet and a live site); the punctuation is the same.
 */
const T369_PROMPT = [
  "Daily run of the Example Radar (project in ~/er on my computer, Vercel project example-radar, live at https://example-radar.invalid). It spends about $0.02 of real USDC from the agent wallet 0x0000000000000000000000000000000000000001 on a test chain.",
  "",
  "Steps:",
  "1. Balance check first: in ~/er run `npm run check` and read the agent's USDC balance. If it is below 0.30 USDC, do NOT run anything else today. Instead, message the owner that the run was skipped for low balance, giving the balance.",
  "2. Before paying, check whether a paid step already failed today (UTC date). Look at ~/er-daily.log and my earlier messages in this chat. If a paid step failed earlier today, do not re-run it; stop.",
  '3. Otherwise run `cd ~/er && npm run daily`. Append its output to ~/er-daily.log with a dated header. Only if it succeeds (exit 0, an "anchored 0x..." line, and an empty errors list), run `npx vercel deploy --prod --yes` in ~/er, also appended to the log.',
  "4. If anything fails (non-zero exit, errors in the output or feed/run.json, a missing anchor, or a deploy failure), never re-run a failed paid step that day. Message the owner with what failed and the relevant raw error lines.",
  "",
  "Hard rules: never print or send the contents of any .env file or any private key. Never run other paid commands, change code, or touch ~/example/agent/.env. Do not set GITHUB_TOKEN or use a gh login.",
  "",
  "Delivery: message the owner in this Grok Bot chat only on failure or a low-balance skip. When the run and deploy succeed, send nothing.",
].join("\n");
const T369_ROUTINE = {
  id: "example-radar-daily-feed",
  name: "Example Radar daily feed",
  schedule: "CRON_TZ=UTC 17 3 * * *",
  enabled: false,
  lastRun: "2026-11-20T08:47:50+05:30",
  prompt: T369_PROMPT,
};
/** The JSON exactly as the transcript showed it: no backslashes before the inner quotes or for the line breaks. */
const T369_JSON = `{"ok": true, "routines": [{"id": "${T369_ROUTINE.id}", "name": "${T369_ROUTINE.name}", "schedule": "${T369_ROUTINE.schedule}", "enabled": false, "lastRun": "${T369_ROUTINE.lastRun}", "prompt": "${T369_PROMPT}"}]}`;
const T369_TEXT = `GROKBOT_RESULT ${T369_JSON}`;

test("t369s1789 shape: a GROKBOT_RESULT line with bare inner quotes and raw newlines in prompt is read", () => {
  assert.throws(() => JSON.parse(T369_JSON), "invalid as written");
  assert.throws(() => JSON.parse(escapeControlInStrings(T369_JSON)), "escaping newlines alone isn't enough: the quotes break it");
  assert.deepEqual(parseRoutineList(msg(T369_TEXT), "Grok Bot"), { routines: [T369_ROUTINE], skipped: 0 });
  assert.match(parseRoutineList(msg(T369_TEXT), "Grok Bot").routines[0].prompt ?? "", /an "anchored 0x\.\.\." line/);
});

test("t369s1789 shape: also inside a ```json block below the tag, and as a bare-JSON reply", () => {
  for (const text of [`Here you go.\nGROKBOT_RESULT\n\`\`\`json\n${T369_JSON}\n\`\`\``, T369_JSON, `\`\`\`json\n${T369_JSON}\n\`\`\``])
    assert.deepEqual(parseRoutineList(msg(text), "Grok Bot").routines, [T369_ROUTINE], text.slice(0, 40));
});

test("t369s1789 shape: list for an asleep Bot reads it on the first answer, with no re-ask", async () => {
  const app = fakeApp({ awake: [], replies: { b: [T369_TEXT] } });
  const { m } = methods(app);
  const r = (await m.routines({ action: "list", bot: "Beta" })) as { routines: unknown[] };
  assert.deepEqual(r.routines, [T369_ROUTINE]);
  assert.equal(app.state.sent.length, 1);
});

test("the request and the re-ask ask for a ```json code block with escaped quotes and line breaks", async () => {
  const app = fakeApp({ awake: [], replies: { b: ["no", "still no"] } });
  const { m } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "list", bot: "Beta" })),
    { code: "bad_reply" },
  );
  for (const sent of app.state.sent) {
    assert.match(sent.text, /```json code block/);
    assert.ok(sent.text.includes('write a quote as \\" and a line break as \\n'), sent.text);
  }
});

test("t369s1789 shape: run for an asleep Bot reads both the list and the run confirmation through the same repairs", async () => {
  const confirm =
    'Ran it.\nGROKBOT_RESULT\n```json\n{"ok": true, "routine": {"id": "example-radar-daily-feed", "name": "Example "Radar"\ndaily feed"}}\n```';
  const app = fakeApp({ awake: [], replies: { b: [T369_TEXT, confirm] } });
  const { m } = methods(app);
  const r = (await m.routines({ action: "run", bot: "Beta", routine: "example-radar-daily-feed" })) as Record<string, unknown>;
  assert.equal(r.ok, true);
  assert.deepEqual(r.routine, { id: "example-radar-daily-feed", name: 'Example "Radar"\ndaily feed' });
  assert.match(app.state.sent[1].text, /```json code block/);
});

test("repairQuotes: bare inner quotes are escaped, closing quotes kept, valid JSON untouched", () => {
  assert.equal(
    repairQuotes('{"a": "an "x" line", "b": ["c", "d"], "e": {"f": "g"}}'),
    '{"a": "an \\"x\\" line", "b": ["c", "d"], "e": {"f": "g"}}',
  );
  const valid = JSON.stringify({ a: 'q "x" \\ y\nz', b: [1, { c: "d" }] }, null, 2);
  assert.equal(repairQuotes(valid), valid);
  // A bare quote right before a comma can't be told from a closing one: it still fails, so it's bad_reply, not a misreading.
  assert.throws(() => JSON.parse(repairQuotes('{"a": "say "hi", then go"}')));
  assert.throws(() => parseRoutineList(msg('GROKBOT_RESULT {"routines": [{"id": "r1", "name": "say "hi", then go"}]}'), "Beta"), {
    code: "bad_reply",
  });
});

test("escapeControlInStrings: only control characters inside strings change; escapes and token whitespace are kept", () => {
  const src = '{\n\t"a": "x\ny",\r\n "b": "q\\"\n\\\\", "c": 1}';
  const out = escapeControlInStrings(src);
  assert.equal(out, '{\n\t"a": "x\\ny",\r\n "b": "q\\"\\n\\\\", "c": 1}');
  assert.deepEqual(JSON.parse(out), { a: "x\ny", b: 'q"\n\\', c: 1 });
  assert.equal(escapeControlInStrings('{"ok": true}'), '{"ok": true}');
});

test("tolerant parsing: a huge or bracket-heavy reply doesn't hang", () => {
  const t0 = Date.now();
  assert.throws(() => parseRoutineList(msg("[".repeat(300_000)), "Beta"), { code: "bad_reply" });
  assert.ok(Date.now() - t0 < 5000);
});

test("parseRoutineList skips entries without the expected shape and caps field sizes", () => {
  const messages = [
    {
      key: "m1",
      role: "assistant" as const,
      kind: "message",
      text: listReply([
        { id: "r1", name: "Ok", schedule: ["0 9 * * *"], enabled: "maybe", lastRun: "2026-12-01T09:00:00Z" },
        { id: true, name: "Bad id" },
        null,
        "text",
        { id: "r2", name: "x".repeat(501) },
      ]),
      links: [],
      at: null,
    },
  ];
  const r = parseRoutineList(messages, "Beta");
  assert.equal(r.skipped, 4);
  assert.deepEqual(r.routines, [{ id: "r1", name: "Ok", schedule: null, enabled: null, lastRun: "2026-12-01T09:00:00Z", prompt: null }]);
});

test("run for an asleep Bot lists through the Bot, checks the stored prompt, then asks the Bot to run it", async () => {
  const app = fakeApp({
    awake: [],
    replies: {
      b: [
        listReply([{ id: "r9", name: "Weekly", schedule: "0 9 * * 1", enabled: true, lastRun: null, prompt: "Check mail" }]),
        'Done.\nGROKBOT_RESULT {"ok":true,"routine":{"id":"r9","name":"Weekly"}}',
      ],
    },
  });
  const { m } = methods(app);
  const r = (await m.routines({ action: "run", bot: "Beta", routine: "weekly" })) as Record<string, unknown>;
  assert.equal(r.source, "bot");
  assert.equal(r.ok, true);
  assert.equal(app.state.sent.length, 2);
  assert.match(app.state.sent[1].text, /^Request from grokbot[\s\S]*Run the routine whose id or name is exactly "r9"/);
});

test("run for an asleep Bot is refused by the policy when the stored prompt the Bot reports is blocked", async () => {
  const app = fakeApp({
    awake: [],
    replies: {
      b: [listReply([{ id: "r9", name: "Weekly", schedule: "0 9 * * 1", enabled: true, lastRun: null, prompt: "Post this on X" }])],
    },
  });
  const { m } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "run", bot: "Beta", routine: "Weekly" })),
    { code: "blocked_by_policy" },
  );
  assert.equal(app.state.sent.length, 1, "only the list was sent, never the run");
});

test("run for an asleep Bot: no single match is not_found, and nothing is run", async () => {
  const app = fakeApp({ awake: [], replies: { b: [listReply([])] } });
  const { m } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "run", bot: "Beta", routine: "Weekly" })),
    { code: "not_found" },
  );
  assert.equal(app.state.sent.length, 1);
});

test("list with no bot returns { bot, routines | error } for every Bot, one at a time", async () => {
  const app = fakeApp({
    awake: ["a"],
    replies: { b: [listReply([{ id: "r9", name: "Weekly", schedule: null, enabled: false, lastRun: null }])], c: ["no idea"] },
  });
  const { m } = methods(app);
  const r = (await m.routines({ action: "list" })) as { bots: Record<string, unknown>[]; untrusted: boolean };
  assert.equal(r.untrusted, true);
  assert.deepEqual(
    r.bots.map((b) => [b.bot, b.source ?? null, (b.error as { code?: string } | undefined)?.code ?? null]),
    [
      ["Alpha", "store", null],
      ["Beta", "bot", null],
      ["Gamma", null, "bad_reply"],
    ],
  );
  assert.deepEqual(
    app.state.sent.map((s) => s.id),
    ["b", "c", "c"],
  );
});

test("actions other than list still need a bot", async () => {
  const app = fakeApp({ awake: ["a"], replies: {} });
  const { m } = methods(app);
  await assert.rejects(
    Promise.resolve().then(() => m.routines({ action: "run", routine: "Daily" })),
    { code: "bad_request" },
  );
});
