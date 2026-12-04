// Grok Link's state folder ($GROKLINK_HOME or ~/.groklink): socket, token, policy, jobs, events and log.
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Paths = { home: string; socket: string; token: string; policy: string; jobs: string; events: string; log: string; out: string };

export function statePaths(home = process.env.GROKLINK_HOME || join(homedir(), ".groklink")): Paths {
  return {
    home,
    socket: join(home, "groklink.sock"),
    token: join(home, "token"),
    policy: join(home, "policy.json"),
    jobs: join(home, "jobs"),
    events: join(home, "events.jsonl"),
    log: join(home, "daemon.log"),
    /** The daemon's stdout and stderr (the LaunchAgent's StandardOutPath and StandardErrorPath). */
    out: join(home, "daemon.out"),
  };
}

/** Create the folder (0700) and the token (0600) if missing, tighten both modes, and return the token. */
export function ensureState(paths = statePaths()): { paths: Paths; token: string } {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  chmodSync(paths.home, 0o700);
  try {
    writeFileSync(paths.token, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  chmodSync(paths.token, 0o600);
  const token = readFileSync(paths.token, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error(`${paths.token} isn't a 64-character hex token. Delete it and restart groklinkd.`);
  return { paths, token };
}

export type Log = (line: string) => void;

export type Rotation = { maxBytes?: number; keep?: number };

/** Rotate at 1 MB, keeping daemon.log.1 (newest) to .3. */
export const ROTATE_BYTES = 1024 * 1024;
export const ROTATE_KEEP = 3;

/**
 * If `file` has reached `maxBytes`, shift `file.1`…`file.<keep-1>` up one (dropping `file.<keep>`) and move the current
 * file to `file.1`. With `copy`, the current file is copied and then emptied instead of moved: for a file another
 * process keeps open for appending (launchd's daemon.out), which would otherwise go on writing to `file.1`.
 * Returns true if it rotated.
 */
export function rotate(file: string, o: Rotation & { copy?: boolean } = {}): boolean {
  const max = o.maxBytes ?? ROTATE_BYTES;
  const keep = o.keep ?? ROTATE_KEEP;
  try {
    if (statSync(file).size < max) return false;
  } catch {
    return false;
  }
  try {
    rmSync(`${file}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      try {
        renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      } catch {}
    }
    if (o.copy) {
      copyFileSync(file, `${file}.1`);
      truncateSync(file, 0);
    } else renameSync(file, `${file}.1`);
    chmodSync(`${file}.1`, 0o600);
    return true;
  } catch {
    return false;
  }
}

/**
 * Append timestamped lines to daemon.log, rotating it at 1 MB (3 old files kept). Callers pass fixed text only: never
 * the token, the port or message text.
 */
export function logger(file: string, o: Rotation = {}): Log {
  return (line) => {
    try {
      rotate(file, o);
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {}
  };
}

/** Debug-level lines, written to daemon.log only when GROKLINK_DEBUG=1; otherwise dropped. Same rules as `logger`. */
export function debugLogger(log: Log, env: NodeJS.ProcessEnv = process.env): Log {
  return env.GROKLINK_DEBUG === "1" ? (line) => log(`debug: ${line}`) : () => {};
}
