// `groklink feedback`: a pre-filled GitHub issue form, opened in the user's browser. Nothing is collected or sent here;
// the user submits the form themselves or nothing happens. Also the one-line hint that points at the command.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const FORM = "https://github.com/safwaankira/groklink/issues/new?template=usage.yml";

export const HINT = "Used Grok Link for something? Tell us in one line: groklink feedback";

/** `setup` is the id of an input in .github/ISSUE_TEMPLATE/usage.yml, so GitHub pre-fills it. */
export function feedbackUrl(platform: string, release: string, version: string): string {
  const setup = `${platform} ${release}, groklink ${version}`;
  return `${FORM}&title=${encodeURIComponent("Usage: ")}&setup=${encodeURIComponent(setup)}`;
}

/** The platform's opener, with the URL as an argument (never a shell string). */
export function openCommand(platform: string, url: string): { cmd: string; args: string[]; verbatim?: boolean } {
  if (platform === "darwin") return { cmd: "open", args: [url] };
  // cmd.exe reads an unquoted `&` as a command separator, so the URL is quoted and Node must not re-quote it.
  if (platform === "win32") return { cmd: "cmd", args: ["/c", "start", '""', `"${url}"`], verbatim: true };
  return { cmd: "xdg-open", args: [url] };
}

/** Best effort: a failure is ignored, because the printed URL is the fallback. */
export function openUrl(platform: string, url: string): void {
  const { cmd, args, verbatim } = openCommand(platform, url);
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsVerbatimArguments: verbatim });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

type Stream = { isTTY?: boolean; write(s: string): unknown };

/** The hint, for a person at a terminal only. Call it from human-readable CLI commands, never MCP or JSON paths. */
export function hint(err: Stream = process.stderr): void {
  if (err.isTTY) err.write(`${HINT}\n`);
}

/**
 * The hint, once ever: a marker in the state folder remembers it. Nothing is written or printed when stderr isn't a
 * terminal, or when the marker can't be created (it exists already, or there is no state folder).
 */
export function hintOnce(stateHome: string, err: Stream = process.stderr): void {
  if (!err.isTTY) return;
  try {
    writeFileSync(join(stateHome, "feedback-hint"), "", { mode: 0o600, flag: "wx" });
  } catch {
    return;
  }
  hint(err);
}
