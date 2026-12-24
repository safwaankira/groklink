import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { feedbackUrl, HINT, hint, hintOnce, openCommand } from "../src/client/feedback.ts";
import { VERSION } from "../src/shared/version.ts";

let home: string | null = null;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = null;
});
const temp = () => {
  home = mkdtempSync(join(tmpdir(), "gl-fb-"));
  return home;
};

const stream = (isTTY?: boolean) => {
  const written: string[] = [];
  return { isTTY, written, write: (s: string) => written.push(s) };
};

/** The built CLI, with fake `open` and `xdg-open` first on PATH that record their argument in `opened`. */
function cli(dir: string, ...args: string[]) {
  const opened = join(dir, "opened");
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s\\n' "$@" > "${opened}"\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const r = spawnSync(process.execPath, ["dist/groklink.js", ...args], {
    env: { HOME: dir, GROKLINK_HOME: dir, PATH: `${dir}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  return { ...r, opened };
}

const URL_HERE = feedbackUrl(process.platform, release(), VERSION);

test("feedback URL: exact, with the title and setup encoded", () => {
  assert.equal(
    feedbackUrl("darwin", "25.1.0", "1.2.3"),
    "https://github.com/safwaankira/groklink/issues/new?template=usage.yml&title=Usage%3A%20&setup=darwin%2025.1.0%2C%20groklink%201.2.3",
  );
  const odd = new URL(feedbackUrl("linux", "6.8.0+rt&x=1#y", "1.2.3"));
  assert.equal(odd.searchParams.get("setup"), "linux 6.8.0+rt&x=1#y, groklink 1.2.3");
  assert.deepEqual([...odd.searchParams.keys()], ["template", "title", "setup"]);
});

test("feedback URL: `setup` is an input of the issue form", () => {
  assert.match(readFileSync(".github/ISSUE_TEMPLATE/usage.yml", "utf8"), /- type: input\n\s+id: setup\n/);
});

test("the opener gets the URL as one argument on each platform", () => {
  const url = "https://example.test/?a=1&b=2";
  assert.deepEqual(openCommand("darwin", url), { cmd: "open", args: [url] });
  assert.deepEqual(openCommand("linux", url), { cmd: "xdg-open", args: [url] });
  assert.deepEqual(openCommand("win32", url), { cmd: "cmd", args: ["/c", "start", '""', `"${url}"`], verbatim: true });
});

test("feedback --print: prints only the URL and opens nothing", async () => {
  const r = cli(temp(), "feedback", "--print");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${URL_HERE}\n`);
  assert.equal(r.stderr, "");
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(existsSync(r.opened), false);
});

test("feedback: says what it opens, prints the URL, then opens it", { skip: process.platform === "win32" }, async () => {
  const r = cli(temp(), "feedback");
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /nothing is sent unless you submit the form/);
  assert.equal(lines[1], URL_HERE);
  const read = () => (existsSync(r.opened) ? readFileSync(r.opened, "utf8") : "");
  for (let i = 0; i < 200 && !read(); i++) await new Promise((done) => setTimeout(done, 10));
  assert.equal(read(), `${URL_HERE}\n`);
});

test("feedback: exits 0 with the URL when there is no opener", () => {
  const r = spawnSync(process.execPath, ["dist/groklink.js", "feedback"], { env: { PATH: temp() }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(URL_HERE));
});

test("feedback: an unknown argument exits 2", () => {
  assert.equal(cli(temp(), "feedback", "--open").status, 2);
});

test("hint: nothing is printed or written when stderr is not a terminal", () => {
  const dir = temp();
  const err = stream();
  hint(err);
  hintOnce(dir, err);
  assert.deepEqual(err.written, []);
  assert.equal(existsSync(join(dir, "feedback-hint")), false);
});

test("hint: once ever, remembered by a marker in the state folder", () => {
  const dir = temp();
  const err = stream(true);
  hintOnce(dir, err);
  hintOnce(dir, err);
  assert.deepEqual(err.written, [`${HINT}\n`]);
  assert.ok(existsSync(join(dir, "feedback-hint")));
});

test("hint: without a state folder nothing is created or printed", () => {
  const missing = join(temp(), "none");
  const err = stream(true);
  hintOnce(missing, err);
  assert.deepEqual(err.written, []);
  assert.equal(existsSync(missing), false);
});

test("the CLI piped: a successful command prints no hint and leaves no marker", () => {
  const dir = temp();
  const r = cli(dir, "policy");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(existsSync(join(dir, "feedback-hint")), false);
});
