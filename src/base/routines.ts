// A Bot's routines: saved prompts the Bot runs on a schedule.
//
// Changes go through the Bot itself: a message asks it to use its own routine tools. That works while
// Grok Bot has put the Bot's computer to sleep (see BOX_PHASE in page.ts) and never needs the Grok Bot
// window in front. Routines added through the app's store from here didn't persist in testing, so the
// store is only used to read routines and to run one now, and only while the computer is awake.

import { BotAsleepError, ProtocolError } from "../shared/protocol.ts";
import { ask, findBot, type Message, type WaitOptions, type WaitStatus } from "./bot.ts";
import type { CDP } from "./cdp.ts";
import { BOX_PHASE, PAGE_ERROR, PAGE_PARKED, store } from "./page.ts";

export type Routine = {
  id: string;
  name: string;
  prompt: string;
  /** e.g. "cron 0 9 * * 1-5", "webhook", "email". */
  trigger: string;
  enabled: boolean;
  lastRun: { at: string | null; status: string | null; trigger: string | null } | null;
};
export type RoutineSpec = { name: string; prompt: string; schedule: string; enabled?: boolean };

// Reads the Bot's routines through the app's store, or runs one now. Errors come back as values.
const PAGE_ROUTINES = `async (op, id, arg) => {
  const phase = ${BOX_PHASE};
  if (phase !== "settled") return { asleep: phase || "unknown" };
  const routines = ${store("automations", "snapshotsFor")};
  if (!routines) return { error: "Couldn't reach Grok Bot's routines. This app version may not support them." };
  const errorText = ${PAGE_ERROR};
  const iso = (ms) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : typeof ms === "string" ? ms : null);
  const trigger = (t) => !t ? "" : t.type === "cron" ? "cron " + t.schedule : t.type === "group" ? (t.listeners || []).map(trigger).join(" + ") : t.type;
  const toRoutine = (a) => {
    const runs = Array.isArray(a.runs) ? a.runs : [];
    const last = runs.slice().sort((x, y) => (Date.parse(iso(y.startedAt ?? y.createdAt ?? y.at) || "") || 0) - (Date.parse(iso(x.startedAt ?? x.createdAt ?? x.at) || "") || 0))[0];
    const spec = a.spec || a;
    return { id: a.id, name: spec.name ?? a.name ?? "", prompt: spec.prompt ?? a.prompt ?? "", trigger: trigger(spec.trigger ?? a.trigger),
      enabled: (a.isEnabled ?? spec.isEnabled ?? a.enabled) !== false,
      lastRun: last ? { at: iso(last.startedAt ?? last.createdAt ?? last.at), status: last.status ?? last.state ?? last.outcome ?? null, trigger: last.trigger ?? null } : null };
  };
  routines.connect();
  const snaps = routines.snapshotsFor(id);
  const unsubscribe = snaps.subscribe(() => {});
  const installed = () => { const s = snaps.get() || {}; return s.installed ?? (s.value && s.value.installed) ?? (Array.isArray(s.value) ? s.value : []); };
  try {
    routines.refresh(id);
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 200))) {
      const s = snaps.get() || {};
      if (s.status !== "loading" && s.status !== "idle") {
        if (s.status === "failed") throw new Error("Couldn't load routines: " + errorText(s.failure || s.error || "failed"));
        break;
      }
      if (Date.now() - t0 > 20000) throw new Error("Timed out loading routines.");
    }
    // The computer can fall asleep while loading, which also reads as no routines.
    if (${BOX_PHASE} !== "settled") return { asleep: ${BOX_PHASE} || "unknown" };
    if (op === "list") return { value: installed().map(toRoutine) };
    if (op === "run") {
      const target = installed().find((a) => a.id === arg);
      if (!target) return { error: "That routine is gone." };
      await routines.runNow(id, target.id);
      return { value: toRoutine(target) };
    }
    return { error: "Unknown routines operation " + op };
  } catch (e) {
    const why = (${PAGE_PARKED})(e);
    return why ? { asleep: why } : { error: errorText(e) };
  } finally {
    unsubscribe();
  }
}`;

async function pageOp<T>(cdp: CDP, op: "list" | "run", bot: { id: string; name: string }, arg?: string): Promise<T> {
  const r = await cdp.call<{ value?: T; error?: string; asleep?: string }>(PAGE_ROUTINES, op, bot.id, arg ?? null);
  // Reading or running routines needs the Bot's computer awake; the caller may wake it and retry.
  if (r.asleep !== undefined) throw new BotAsleepError(bot.name);
  if (r.error !== undefined) throw new Error(r.error);
  return r.value as T;
}

/** List a Bot's routines. Needs the Bot's computer awake; throws a clear error when it's asleep. */
export async function listRoutines(cdp: CDP, botQuery: string): Promise<{ bot: string; routines: Routine[] }> {
  const bot = await findBot(cdp, botQuery);
  return { bot: bot.name, routines: await pageOp<Routine[]>(cdp, "list", bot) };
}

/** Match a routine by id or exact name, or by unique name prefix. */
function matchRoutine(routines: Routine[], query: string): Routine {
  const q = query.trim().toLowerCase();
  const hits = routines.filter((r) => r.id === query.trim() || r.name.toLowerCase() === q);
  if (hits.length === 1) return hits[0];
  const partial = hits.length ? [] : routines.filter((r) => r.name.toLowerCase().startsWith(q));
  if (partial.length === 1) return partial[0];
  const names = routines.map((r) => `${r.name} (${r.id})`).join(", ") || "none";
  throw new Error(
    hits.length + partial.length > 1
      ? `"${query}" matches several routines. Use the id: ${names}`
      : `No routine "${query}". Routines: ${names}`,
  );
}

/** Run a routine now. Only possible while the Bot's computer is awake. */
export async function runRoutine(cdp: CDP, botQuery: string, routineQuery: string): Promise<{ bot: string; routine: Routine }> {
  const bot = await findBot(cdp, botQuery);
  const target = matchRoutine(await pageOp<Routine[]>(cdp, "list", bot), routineQuery);
  return { bot: bot.name, routine: await pageOp<Routine>(cdp, "run", bot, target.id) };
}

/** "run" is used only when the store can't be read (the Bot's computer is asleep): the Bot is asked to run it now. */
export type RoutineChange = "add" | "enable" | "disable" | "remove" | "run";
export type RoutineChangeResult = {
  bot: string;
  /** The Bot's turn: "needs_input" means it's waiting for the user to approve the change in Grok Bot. */
  status: WaitStatus;
  /** True only when the Bot confirmed the change. */
  ok: boolean;
  routine: { id?: string; name?: string; schedule?: string; enabled?: boolean } | null;
  error: string | null;
  /** The Bot's reply, without the result line. */
  reply: string;
  key: string;
};

const RESULT_TAG = "GROKBOT_RESULT";

/**
 * How the Bot should write the JSON. It goes in a code block because Bots' chat text loses the backslashes in \" and
 * \n outside one; the parser copes either way (see `tryJson`).
 */
const JSON_RULES = 'It must be valid JSON: inside strings write a quote as \\" and a line break as \\n.';

function instruction(change: RoutineChange, target: string | RoutineSpec): string {
  const q = (s: string) => JSON.stringify(s);
  const match = (s: string) =>
    `the routine whose id or name is exactly ${q(s)} (name match ignores case). If no routine or more than one matches, change nothing and say so`;
  if (change === "add") {
    const s = target as RoutineSpec;
    return [
      "Create a routine with these exact settings:",
      `- Name: ${q(s.name)}`,
      `- Schedule (cron): ${q(s.schedule)}`,
      `- State: ${s.enabled === false ? "paused" : "active"}`,
      `- Prompt, used word for word: ${q(s.prompt)}`,
    ].join("\n");
  }
  if (change === "run") return `Run ${match(target as string)} now, once, as if its schedule fired. Don't change its settings.`;
  const verb = { enable: "Resume (turn on)", disable: "Pause (turn off)", remove: "Delete" }[change];
  return `${verb} ${match(target as string)}.`;
}

/** The text of the Bot's own messages in a reply, joined. */
const replyText = (messages: Message[]) =>
  messages
    .filter((m) => m.role === "assistant" && m.text)
    .map((m) => m.text)
    .join("\n");

const MAX_REPLY_CHARS = 200_000;

/**
 * `t` with raw newlines, carriage returns and tabs inside JSON string literals escaped (`\n`, `\r`, `\t`), as Bots
 * write multi-line prompts. One pass that follows quote and backslash state; whitespace between tokens is left as is.
 */
export function escapeControlInStrings(t: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inString) {
      if (c === "\\") {
        out += c + (t[i + 1] ?? "");
        i++;
        continue;
      }
      if (c === '"') inString = false;
      else if (c === "\n") {
        out += "\\n";
        continue;
      } else if (c === "\r") {
        out += "\\r";
        continue;
      } else if (c === "\t") {
        out += "\\t";
        continue;
      }
    } else if (c === '"') inString = true;
    out += c;
  }
  return out;
}

/**
 * A last repair for JSON a Bot wrote with bare quotes inside string values (`an "anchored 0x..." line`) as well as raw
 * newlines. One quote-aware pass: inside a string, a `"` closes it only if the next non-space character is `,` `}` `]`
 * or `:` (or nothing follows); any other `"` is escaped. Raw `\n`, `\r` and `\t` inside strings are escaped too, and
 * whitespace between tokens is left alone. A quote that happens to sit before a comma inside a value can't be told apart
 * and still fails to parse, which ends as `bad_reply`, never a wrong reading of a well-formed value.
 */
export function repairQuotes(t: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (!inString) {
      if (c === '"') inString = true;
      out += c;
      continue;
    }
    if (c === "\\") {
      out += c + (t[i + 1] ?? "");
      i++;
    } else if (c === '"') {
      let j = i + 1;
      while (j < t.length && /\s/.test(t[j])) j++;
      if (j >= t.length || ",}]:".includes(t[j])) {
        inString = false;
        out += c;
      } else out += '\\"';
    } else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

/**
 * `t` as JSON. If that fails: once more with raw control characters inside strings escaped, then once more with bare
 * quotes inside strings repaired as well (`repairQuotes`). Undefined if none works.
 */
const tryJson = (t: string): unknown => {
  for (const fix of [(x: string) => x, escapeControlInStrings, repairQuotes]) {
    try {
      return JSON.parse(fix(t));
    } catch {}
  }
  return undefined;
};

/** At most this many tag lines are read. */
const MAX_TAGS = 10;

/** At most this many bracketed candidates are tried as JSON. */
const MAX_CANDIDATES = 50;

/**
 * Balanced `{…}` and `[…]` spans in `t`, outermost and earliest first, found in one pass. Quotes count only inside
 * brackets (prose apostrophes and stray quotes outside JSON don't matter); a mismatched closing bracket starts over.
 */
function bracketed(t: string, max = MAX_CANDIDATES): string[] {
  const spans: [number, number][] = [];
  const stack: { close: string; at: number }[] = [];
  let inString = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"' && stack.length) inString = true;
    else if (c === "{" || c === "[") stack.push({ close: c === "{" ? "}" : "]", at: i });
    else if (c === "}" || c === "]") {
      const top = stack.pop();
      if (!top || top.close !== c) {
        stack.length = 0;
        continue;
      }
      spans.push([top.at, i + 1]);
    }
  }
  return spans
    .sort((x, y) => x[0] - y[0] || y[1] - x[1])
    .slice(0, max)
    .map(([from, to]) => t.slice(from, to));
}

/**
 * The JSON a Bot put in its reply, tolerating how Bots actually answer: the last `GROKBOT_RESULT` line that parses,
 * else the first ```json (or bare ```) fenced block that parses, else the first JSON object or array that parses from
 * the surrounding prose. `accept` can reject a parse (e.g. an object that isn't the expected shape) so the search
 * goes on. Undefined if there's none.
 */
export function extractJson(t: string, accept: (v: unknown) => boolean = (v) => v !== null && typeof v === "object"): unknown {
  // A reply this long isn't a routine list; capping it keeps the bracket scan cheap.
  if (t.length > MAX_REPLY_CHARS) t = t.slice(0, MAX_REPLY_CHARS);
  let tagged: unknown;
  // The JSON after each tag, which can run over several lines (a multi-line prompt): the balanced span it starts with.
  for (let at = t.indexOf(RESULT_TAG), n = 0; at >= 0 && n < MAX_TAGS; at = t.indexOf(RESULT_TAG, at + 1), n++) {
    const rest = t.slice(at + RESULT_TAG.length).replace(/^[ \t]*:?[ \t]*(`+(json)?[ \t]*\n?)?\s*/, "");
    if (rest[0] !== "{" && rest[0] !== "[") continue;
    // A bare quote inside a value can throw the bracket scan off, so also try everything up to the last closing bracket.
    const last = rest.lastIndexOf(rest[0] === "{" ? "}" : "]");
    for (const candidate of [bracketed(rest, 1)[0], last > 0 ? rest.slice(0, last + 1) : undefined]) {
      const v = candidate === undefined ? undefined : tryJson(candidate);
      if (v !== undefined && accept(v)) {
        tagged = v;
        break;
      }
    }
  }
  if (tagged !== undefined) return tagged;
  for (const m of t.matchAll(/```[a-zA-Z]*[ \t]*\n?([\s\S]*?)```/g)) {
    const v = tryJson(m[1].trim());
    if (v !== undefined && accept(v)) return v;
  }
  for (const candidate of bracketed(t.replace(/```[a-zA-Z]*/g, ""))) {
    const v = tryJson(candidate);
    if (v !== undefined && accept(v)) return v;
  }
  return undefined;
}

function parseResult(messages: Message[]): { result: Record<string, unknown> | null; reply: string } {
  const text = replyText(messages);
  const v = extractJson(text, (x) => x !== null && typeof x === "object" && !Array.isArray(x) && "ok" in x);
  return {
    result: (v as Record<string, unknown> | undefined) ?? null,
    reply: text
      .split("\n")
      .filter((l) => !l.includes(RESULT_TAG))
      .join("\n")
      .trim(),
  };
}

/**
 * Add, turn on, turn off or delete a routine by asking the Bot to do it with its own routine tools.
 * Works while the Bot's computer is asleep. It's one short Bot turn, so it uses a little of the
 * user's weekly usage, and Grok Bot may ask the user to approve the change ("Allow <Bot> to save a
 * routine?"), which comes back as status "needs_input".
 */
export async function changeRoutine(
  cdp: CDP,
  botQuery: string,
  change: RoutineChange,
  target: string | RoutineSpec,
  opts: Pick<WaitOptions, "timeoutMs" | "settleMs" | "onUpdate"> = {},
): Promise<RoutineChangeResult> {
  if (change === "add") {
    const s = target as RoutineSpec;
    const spec = { ...s, name: s.name.trim(), prompt: s.prompt.trim(), schedule: s.schedule.trim() };
    if (!spec.name || !spec.prompt || !spec.schedule) throw new Error("A routine needs a name, a prompt and a schedule.");
    if (spec.schedule.split(/\s+/).length !== 5) throw new Error(`"${spec.schedule}" isn't a 5-field cron schedule, e.g. "0 9 * * 1-5".`);
    target = spec;
  } else if (!(target as string).trim()) {
    throw new Error("Which routine? Give its name or id.");
  }
  const message = [
    "Request from grokbot, the command-line tool the user runs on their Mac. Use your routine tools and change nothing else.",
    "",
    instruction(change, target),
    "",
    `When you're done, end your reply with a line that says ${RESULT_TAG}, then a \`\`\`json code block holding either {"ok":true,"routine":{"id":"…","name":"…","schedule":"…","enabled":true}} or {"ok":false,"error":"what went wrong"}. ${JSON_RULES}`,
  ].join("\n");
  const r = await ask(cdp, botQuery, message, { timeoutMs: 300_000, ...opts });
  const { result, reply } = parseResult(r.messages);
  const routine = result && typeof result.routine === "object" ? (result.routine as RoutineChangeResult["routine"]) : null;
  const ok = r.status === "done" && result?.ok === true;
  const error = ok
    ? null
    : typeof result?.error === "string"
      ? result.error
      : r.status === "needs_input"
        ? `${r.bot} is waiting for you to approve the change in Grok Bot.`
        : r.status === "timeout"
          ? `${r.bot} hasn't finished yet. Run \`grokbot wait ${r.bot}\` to see its reply.`
          : `${r.bot} didn't confirm the change. Check its reply.`;
  return { bot: r.bot, status: r.status, ok, routine, error, reply, key: r.key };
}

/** A routine as the Bot itself reported it (see `listRoutinesFromBot`). Fields the Bot left out are null. */
export type BotRoutine = {
  id: string;
  name: string;
  schedule: string | null;
  enabled: boolean | null;
  lastRun: string | null;
  /** The stored prompt, when the Bot gave it; the safety policy reads it before a run. */
  prompt: string | null;
};

const MAX_BOT_ROUTINES = 500;

/** A string of at most `max` characters (a number becomes its string), else null. */
const text = (v: unknown, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" && v.length <= max ? v : null;

/** The first of `keys` that `o` has (not null or undefined). */
const pick = (o: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

/** Keys Bots use for the list itself, in the order they're tried. */
const LIST_KEYS = ["routines", "items", "automations", "results", "data", "list"];

const KEYS = {
  id: ["id", "routineId", "routine_id", "automationId", "automation_id", "uuid"],
  name: ["name", "title", "label"],
  schedule: ["schedule", "cron", "cronSchedule", "cron_schedule", "cronExpression", "cron_expression", "trigger"],
  enabled: ["enabled", "isEnabled", "is_enabled", "active", "isActive", "is_active", "status", "state"],
  lastRun: ["lastRun", "last_run", "lastRunAt", "last_run_at", "lastRunTime", "last_run_time", "lastRanAt"],
  prompt: ["prompt", "instructions", "instruction", "task"],
};

/** true/false from a boolean or a status word ("active", "paused", "on", "off", …); null if unclear. */
function enabledOf(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v !== "string") return null;
  const w = v.trim().toLowerCase();
  if (["active", "enabled", "on", "running", "true", "yes", "resumed"].includes(w)) return true;
  if (["paused", "disabled", "off", "inactive", "false", "no", "stopped"].includes(w)) return false;
  return null;
}

/** A last-run time from a string, or from an object such as { at } or { startedAt }. */
function lastRunOf(v: unknown): string | null {
  if (v && typeof v === "object" && !Array.isArray(v))
    v = pick(v as Record<string, unknown>, ["at", "startedAt", "started_at", "time", "date"]);
  return text(v, 100);
}

/** A schedule string; a trigger object like { type: "cron", schedule } gives its schedule. */
function scheduleOf(v: unknown): string | null {
  if (v && typeof v === "object" && !Array.isArray(v)) v = pick(v as Record<string, unknown>, ["schedule", "cron", "expression"]);
  return text(v, 200);
}

type Listed = { kind: "list"; items: unknown[] } | { kind: "refused" } | { kind: "none" };

/** Where the routine list is in a parsed reply: a bare array, or an object holding one under a known key. */
function listIn(v: unknown): Listed {
  if (Array.isArray(v)) return { kind: "list", items: v };
  if (!v || typeof v !== "object") return { kind: "none" };
  const o = v as Record<string, unknown>;
  const items = pick(o, LIST_KEYS);
  if (Array.isArray(items)) return o.ok === false ? { kind: "refused" } : { kind: "list", items };
  // { ok: true, result: { routines: [...] } } and similar.
  for (const k of ["result", "data"])
    if (o[k] && typeof o[k] === "object" && !Array.isArray(o[k])) {
      const inner = listIn(o[k]);
      if (inner.kind === "list") return inner;
    }
  return o.ok === false ? { kind: "refused" } : { kind: "none" };
}

/** Whether a parsed value looks like a routine list answer (so prose JSON that isn't one is passed over). */
const looksLikeList = (v: unknown) => {
  const l = listIn(v);
  if (l.kind === "refused") return true;
  if (l.kind !== "list") return false;
  // A bare array counts only if it's empty or holds objects.
  return l.items.length === 0 || l.items.some((x) => x !== null && typeof x === "object" && !Array.isArray(x));
};

/** The start of a reply, for an error message: one line, at most 200 characters, quoted. */
export function replyExcerpt(messages: Message[]): string {
  const t = replyText(messages).replace(/\s+/g, " ").trim();
  return JSON.stringify(t.length > 200 ? t.slice(0, 200) : t);
}

/**
 * The routine list from a Bot's reply, tolerating fences, surrounding prose and common key variants (see
 * `extractJson`, `LIST_KEYS` and `KEYS`). The reply is untrusted data: it's never run or followed, entries that don't
 * have an id and a name are skipped and counted, and a reply with no usable list is a `bad_reply` error. The error's
 * first line has fixed wording (it's what daemon.log records); its second line quotes the start of the reply.
 */
export function parseRoutineList(messages: Message[], bot: string): { routines: BotRoutine[]; skipped: number } {
  const v = extractJson(replyText(messages), looksLikeList);
  const listed = listIn(v);
  const began = `\nThe reply began (untrusted text): ${replyExcerpt(messages)}`;
  if (listed.kind === "refused") throw new ProtocolError("bad_reply", `${bot} said it couldn't list its routines.${began}`);
  if (listed.kind !== "list") throw new ProtocolError("bad_reply", `${bot} didn't reply with its routines as JSON.${began}`);
  if (listed.items.length > MAX_BOT_ROUTINES)
    throw new ProtocolError("bad_reply", `${bot} listed more than ${MAX_BOT_ROUTINES} routines; Grok Link won't read that many.${began}`);
  const routines: BotRoutine[] = [];
  let skipped = 0;
  for (const r of listed.items) {
    const o = r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : null;
    const id = o ? text(pick(o, KEYS.id), 200) : null;
    const name = o ? text(pick(o, KEYS.name), 500) : null;
    if (!o || !id || name === null) {
      skipped++;
      continue;
    }
    routines.push({
      id,
      name,
      schedule: scheduleOf(pick(o, KEYS.schedule)),
      enabled: enabledOf(pick(o, KEYS.enabled)),
      lastRun: lastRunOf(pick(o, KEYS.lastRun)),
      prompt: text(pick(o, KEYS.prompt), 20_000),
    });
  }
  return { routines, skipped };
}

const LIST_FORMAT = `{"ok":true,"routines":[{"id":"…","name":"…","schedule":"cron schedule or null","enabled":true,"lastRun":"ISO time or null","prompt":"…"}]} (an empty list if you have none) or {"ok":false,"error":"what went wrong"}`;

/**
 * List a Bot's routines by asking the Bot (one short Bot turn), for when the store can't be read because its
 * computer is asleep: Bot turns run in the cloud either way. The reply is parsed as untrusted data. If it can't be
 * read, the Bot is asked once more, strictly for the JSON alone, before failing with `bad_reply`.
 */
export async function listRoutinesFromBot(
  cdp: CDP,
  botQuery: string,
  opts: Pick<WaitOptions, "timeoutMs" | "settleMs"> = {},
): Promise<{ bot: string; routines: BotRoutine[]; skipped: number; source: "bot" }> {
  const turn = async (message: string) => {
    const r = await ask(cdp, botQuery, message, { timeoutMs: 300_000, ...opts });
    if (r.status === "needs_input")
      throw new ProtocolError("bad_reply", `${r.bot} is waiting for you in Grok Bot before it lists its routines.`);
    if (r.status !== "done")
      throw new ProtocolError("bad_reply", `${r.bot} didn't finish listing its routines in time. Open Grok Bot to see its reply.`);
    return r;
  };
  const first = await turn(
    [
      "Request from Grok Link, the tool the user runs on their Mac. Use your routine tools to list your routines. Change nothing.",
      "",
      `End your reply with a line that says ${RESULT_TAG}, then a \`\`\`json code block holding either ${LIST_FORMAT}. ${JSON_RULES}`,
    ].join("\n"),
  );
  try {
    return { bot: first.bot, ...parseRoutineList(first.messages, first.bot), source: "bot" };
  } catch (e) {
    // A Bot that said it can't list them won't do better when asked again.
    if (!(e instanceof ProtocolError) || /said it couldn't/.test(e.message)) throw e;
  }
  const again = await turn(
    `Grok Link couldn't read that. Reply with only a \`\`\`json code block holding the JSON, with no other text before or after it. Use exactly this shape: ${LIST_FORMAT}. ${JSON_RULES}`,
  );
  return { bot: again.bot, ...parseRoutineList(again.messages, again.bot), source: "bot" };
}
