// daemon.log and daemon.out rotation (0.1.8 item 6).
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { logger, ROTATE_BYTES, ROTATE_KEEP, rotate, statePaths } from "../src/daemon/state.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gl-rotate-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("defaults: rotate at 1 MB, keep 3; daemon.out sits next to daemon.log", () => {
  assert.equal(ROTATE_BYTES, 1024 * 1024);
  assert.equal(ROTATE_KEEP, 3);
  assert.equal(statePaths(dir).out, join(dir, "daemon.out"));
});

test("daemon.log: rotates once it reaches the limit, keeps .1 to .3, drops older ones, files stay 0600", () => {
  const file = join(dir, "daemon.log");
  const log = logger(file, { maxBytes: 100 });
  for (let i = 0; i < 40; i++) log(`line ${i} ${"x".repeat(20)}`);
  for (const f of [file, `${file}.1`, `${file}.2`, `${file}.3`]) {
    assert.ok(existsSync(f), f);
    assert.equal(statSync(f).mode & 0o777, 0o600, f);
  }
  assert.ok(!existsSync(`${file}.4`));
  assert.ok(statSync(file).size < 100 + 60);
  // Newest lines in the live file, older ones in .1, .2, .3 in order.
  const last = (f: string) => Number(/line (\d+)/.exec(readFileSync(f, "utf8").trim().split("\n").at(-1) ?? "")?.[1]);
  assert.equal(last(file), 39);
  assert.ok(last(`${file}.1`) < 39 && last(`${file}.2`) < last(`${file}.1`) && last(`${file}.3`) < last(`${file}.2`));
});

test("rotate: under the limit or missing, nothing happens", () => {
  const file = join(dir, "daemon.log");
  assert.equal(rotate(file, { maxBytes: 10 }), false);
  writeFileSync(file, "short");
  assert.equal(rotate(file, { maxBytes: 10 }), false);
  assert.ok(!existsSync(`${file}.1`));
});

test("daemon.out: copied away and emptied in place, so a writer that keeps it open (launchd) writes to the live file", () => {
  const file = join(dir, "daemon.out");
  const fd = openSync(file, "a", 0o600);
  writeSync(fd, "old output\n".repeat(20));
  assert.equal(rotate(file, { maxBytes: 100, copy: true }), true);
  assert.equal(readFileSync(`${file}.1`, "utf8"), "old output\n".repeat(20));
  assert.equal(statSync(file).size, 0);
  writeSync(fd, "new output\n");
  assert.equal(readFileSync(file, "utf8"), "new output\n");
  assert.equal(readFileSync(`${file}.1`, "utf8"), "old output\n".repeat(20));
  appendFileSync(file, "x".repeat(200));
  assert.equal(rotate(file, { maxBytes: 100, copy: true }), true);
  assert.ok(existsSync(`${file}.2`));
});
