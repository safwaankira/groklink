// Whether the open Bot's computer is asleep, and since when: for groklink_health.
import { listBots } from "../base/bot.ts";
import type { CDP } from "../base/cdp.ts";
import { PAGE_OPEN_BOT } from "../base/page.ts";

/** What still works while a Bot's computer is asleep: Bot turns run in the cloud either way. */
export const WORKS_WHILE_ASLEEP = [
  "task",
  "job",
  "read",
  "download (tried, then retried once)",
  "routines add",
  "routines remove",
  "routines enable",
  "routines disable",
  "routines list (asks the Bot)",
  "routines run (asks the Bot)",
];

const ASLEEP = ["away", "asleep"];

export type OpenBot = { agentId: string | null; phase: unknown };

/** The open Bot's id and its computer's phase, as the page reports them; nulls if the answer isn't that shape. */
export async function readOpenBot(cdp: CDP): Promise<OpenBot> {
  const r = await cdp.call<unknown>(PAGE_OPEN_BOT);
  const o = r && typeof r === "object" ? (r as Record<string, unknown>) : {};
  return { agentId: typeof o.agentId === "string" ? o.agentId : null, phase: typeof o.phase === "string" ? o.phase : null };
}

/**
 * Follows the phase of the open Bot's computer. `asleepSince` is when Grok Link first saw it change to asleep (or first
 * saw it asleep at all); it's null while awake. `asleep` is null until a phase has been read.
 */
export class PhaseWatch {
  asleep: boolean | null = null;
  asleepSince: string | null = null;
  /** The Bot whose computer it is (the one open in the window), by name; null if unknown. */
  bot: string | null = null;

  note(phase: unknown, bot: string | null, at = new Date()): void {
    if (typeof phase !== "string") return;
    const asleep = ASLEEP.includes(phase);
    if (asleep && this.asleep !== true) this.asleepSince = at.toISOString();
    if (!asleep) this.asleepSince = null;
    this.asleep = asleep;
    this.bot = bot;
  }

  /** Read the phase now (the daemon does this every 30 s while connected). */
  async check(cdp: CDP): Promise<void> {
    const open = await readOpenBot(cdp);
    const name = open.agentId ? ((await listBots(cdp).catch(() => [])).find((b) => b.id === open.agentId)?.name ?? null) : null;
    this.note(open.phase, name);
  }

  snapshot(): { asleep: boolean | null; asleepSince: string | null; asleepBot: string | null; worksWhileAsleep: string[] } {
    return {
      asleep: this.asleep,
      asleepSince: this.asleepSince,
      asleepBot: this.asleep ? this.bot : null,
      worksWhileAsleep: WORKS_WHILE_ASLEEP,
    };
  }
}
