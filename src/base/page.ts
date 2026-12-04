// Grok Bot's renderer keeps its stores (Bot list, transcripts, send queue, routines) in
// React context rather than on window, so they're found by walking up the component tree
// from a rendered element. This is internal to Grok Bot (0.71.x) and may change on app
// updates; keep the lookups here.
import { BotAsleepError } from "../shared/protocol.ts";

/** Page-side expression for the first React context value that passes `test` (a JS expression over `v`). Null if none. */
function contextValue(test: string): string {
  return `(() => {
    for (const start of [document.querySelector(".sand-agent-item[data-agent-id]"), document.querySelector("button")]) {
      const key = start && Object.keys(start).find((k) => k.startsWith("__reactFiber"));
      for (let f = key ? start[key] : null; f; f = f.return) {
        const v = f.memoizedProps && f.memoizedProps.value;
        if (v && typeof v === "object" && (${test})) return v;
      }
    }
    return null;
  })()`;
}

/** Page-side expression for the app store `name`, recognized by one of its methods. Null if not found. */
export function store(name: string, method: string): string {
  const n = JSON.stringify(name);
  return `(${contextValue(`v[${n}] && typeof v[${n}][${JSON.stringify(method)}] === "function"`)} || {})[${n}] || null`;
}

/** Page-side expression for the signed-in account's slot, which the app passes when reading files from a Bot's computer. */
export const ACCOUNT_SLOT = `(${contextValue(`typeof v.accountSlot === "string"`)} || {}).accountSlot || null`;

/**
 * Page-side expression for the app's Bot-computer phase: "settled" (awake), "connecting", "waking",
 * "creating", "following", "asleep" or "away". Null if not found.
 * Grok Bot puts the computer to sleep ("away") when the Mac is locked or asleep, or when the Grok Bot
 * window has been in the background for 10 minutes; only bringing the window back wakes it. Bot turns
 * (messages, routines on their schedule) still run in the cloud while it sleeps.
 */
export const BOX_PHASE = `((${contextValue(`v.boxHostPhase && v.boxHostPhase.snapshots && typeof v.boxHostPhase.snapshots.get === "function"`)} || {}).boxHostPhase || { snapshots: { get: () => null } }).snapshots.get()`;

/** Page-side `(id)`: the sidebar item for Bot `id` (matched by attribute value, so no id is ever parsed as a selector). */
const AGENT_ITEM = `(id) => [...document.querySelectorAll("[data-agent-id]")].find((el) => el.getAttribute("data-agent-id") === id) || null`;

/** Page-side `(el)`: whether a sidebar item is the Bot open in the window (Grok Bot 1.6 marks it aria-current="page"). */
const IS_OPEN = `(el) => !!el && (el.getAttribute("aria-current") === "page" || el.getAttribute("data-active") === "true")`;

/** Page-side `(id)`: open Bot `id` in the window, as a click on it in the sidebar does. False if it isn't in the sidebar. */
export const PAGE_SELECT_BOT = `(id) => {
  const el = (${AGENT_ITEM})(id);
  if (!el) return false;
  el.click();
  return true;
}`;

/**
 * Page-side `(id)`: the phase of Bot `id`'s computer, or null while another Bot is open. The app keeps one phase, for
 * the computer of the Bot open in the window, so it only counts as this Bot's phase once this Bot is the open one.
 */
export const PAGE_BOT_PHASE = `(id) => (${IS_OPEN})((${AGENT_ITEM})(id)) ? ${BOX_PHASE} : null`;

/** Page-side `()`: the id of the Bot open in the window (null if none is) and the phase of its computer. */
export const PAGE_OPEN_BOT = `() => {
  const el = [...document.querySelectorAll("[data-agent-id]")].find(${IS_OPEN});
  return { agentId: el ? el.getAttribute("data-agent-id") : null, phase: ${BOX_PHASE} };
}`;

/** Turns an app failure (which carries a code) or any thrown value into a readable message. Page-side. */
export const PAGE_ERROR = `(e) => {
  const f = e && e.failure;
  if (f && f.code === "sand-box-blocked" && /PARK/.test(f.sandBoxBlockReason || ""))
    return "Grok Bot has put the Bot's computer to sleep because its window hasn't been in front for 10 minutes (" + f.sandBoxBlockReason + "). This change needs the computer, so it will work after you next open Grok Bot.";
  if (f && f.code) return f.code + (e.message && e.message !== f.code ? ": " + e.message : "");
  return String((e && e.message) || e);
}`;

/**
 * Page-side `(agentId, fn)` that runs `fn` against the Bot's cloud computer. The app parks the
 * computer while nobody is at the Mac; signalBoxIntent is the same wake-up the app sends when
 * you click into a message box, and the call is retried while the computer comes back.
 */
export const PAGE_AWAKE = `async (id, fn) => {
  for (let i = 0; ; i++) {
    await Promise.resolve(window.desktop?.main?.signalBoxIntent?.({ agentId: id, intent: "composer_focus" })).catch(() => {});
    try { return await fn(); } catch (e) {
      const f = e && e.failure;
      // Away-park lasts until the Grok Bot window is in front again, so retrying won't help.
      if (i >= 8 || !(f && f.code === "sand-box-blocked") || f.sandBoxBlockReason === "SAND_AWAY_PARK") throw e;
      await new Promise((s) => setTimeout(s, 1500));
    }
  }
}`;

/**
 * Page-side `(e)`: the park reason if an app failure (or a thrown value that carries one) says the app has parked the
 * Bot's computer, else null. It reads the app's own failure code, never message text.
 */
export const PAGE_PARKED = `(e) => {
  const f = e && (e.failure || e);
  return f && f.code === "sand-box-blocked" && /PARK/.test(f.sandBoxBlockReason || "") ? String(f.sandBoxBlockReason) : null;
}`;

/** What a page function returns in place of its result when the Bot's computer is parked. */
export type Parked = { groklinkAsleep: string };

/**
 * Wraps a page function so that an error tagged as parked (see `PAGE_PARKED`) comes back as a `Parked` value: an
 * exception crosses the debug connection as text only, and asleep must never be guessed from text.
 */
export const parkable = (fn: string) => `async (...a) => {
  try { return await (${fn})(...a); }
  catch (e) { if (e && typeof e.groklinkAsleep === "string") return { groklinkAsleep: e.groklinkAsleep }; throw e; }
}`;

/** `r`, or a BotAsleepError for `bot` if a `parkable` page function reported the computer parked. */
export function unparked<T>(r: T | Parked, bot: string): T {
  if (r && typeof r === "object" && !Array.isArray(r) && typeof (r as Parked).groklinkAsleep === "string") throw new BotAsleepError(bot);
  return r as T;
}
