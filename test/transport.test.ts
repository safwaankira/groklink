import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { recoverWindow, Transport } from "../src/daemon/transport.ts";

const MAIN = { type: "page", url: "file:///Applications/Grok%20Bot.app/Contents/Resources/app.asar/renderer/index.html" };
const OTHER = { type: "service_worker", url: "chrome-extension://x/sw.js" };

/**
 * Stands in for the pipe's Target.getTargets, plus fake `open -a` and relaunch. `reopenBrings` says
 * whether a reopen makes the window come back.
 */
function fakeApp(opts: { window: boolean; reopenBrings: boolean }) {
  const app = { window: opts.window, reopens: 0, relaunches: 0, logs: [] as string[] };
  return {
    app,
    deps: {
      getTargets: async () => (app.window ? [OTHER, MAIN] : [OTHER]),
      reopen: async () => {
        app.reopens++;
        if (opts.reopenBrings) setTimeout(() => (app.window = true), 15);
      },
      relaunch: async () => {
        app.relaunches++;
        app.window = true;
      },
      log: (line: string) => app.logs.push(line),
      waitMs: 60,
      pollMs: 5,
    },
  };
}

test("a main window exists: neither reopen nor relaunch is called", async () => {
  const { app, deps } = fakeApp({ window: true, reopenBrings: true });
  assert.equal(await recoverWindow(deps), "present");
  assert.equal(app.reopens, 0);
  assert.equal(app.relaunches, 0);
  assert.deepEqual(app.logs, []);
});

test("the window comes back after the reopen: no relaunch", async () => {
  const { app, deps } = fakeApp({ window: false, reopenBrings: true });
  assert.equal(await recoverWindow(deps), "back");
  assert.equal(app.reopens, 1);
  assert.equal(app.relaunches, 0);
  assert.deepEqual(app.logs, ["window closed; reopening", "window back"]);
});

test("the window stays gone: relaunch after 2 tries", async () => {
  const { app, deps } = fakeApp({ window: false, reopenBrings: false });
  const t0 = Date.now();
  assert.equal(await recoverWindow(deps), "relaunched");
  assert.equal(app.reopens, 2);
  assert.equal(app.relaunches, 1);
  assert.ok(Date.now() - t0 >= 2 * 60, "waited for each try");
  assert.deepEqual(app.logs, ["window closed; reopening", "window closed; reopening", "window still gone; relaunching"]);
});

// ---- the app quits by itself (0.1.8 item 7) ----

/** A stand-in for the spawned Grok Bot: fd 3/4 pipes that never answer, and an exit the test triggers. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdio: [null, null, null, new PassThrough(), new PassThrough()],
    kill: () => true,
  });
  const exit = (code: number) => {
    // The pipe closes first, then the process exit is seen.
    (child.stdio[4] as PassThrough).destroy();
    setTimeout(() => {
      child.exitCode = code;
      child.emit("exit", code, null);
    }, 5);
  };
  return { child: child as unknown as ChildProcess, exit };
}

async function until(check: () => boolean, ms: number): Promise<void> {
  for (const t0 = Date.now(); !check(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() - t0 > ms) throw new Error("timed out");
}

function transport(quickExitMs: number) {
  const saved = process.env.GROKLINK_APP;
  process.env.GROKLINK_APP = "/nonexistent/Grok Bot.app";
  const children: ReturnType<typeof fakeChild>[] = [];
  const calls = { quits: 0 };
  const logs: string[] = [];
  const t = new Transport("pipe", (l) => logs.push(l), {
    quit: async () => {
      calls.quits++;
    },
    spawn: () => {
      const c = fakeChild();
      children.push(c);
      return c.child;
    },
    quickExitMs,
  });
  const done = async () => {
    await t.stop();
    if (saved === undefined) delete process.env.GROKLINK_APP;
    else process.env.GROKLINK_APP = saved;
  };
  return { t, children, calls, logs, done };
}

test("app exits on its own: no quit step, relaunched straight away", async () => {
  const x = transport(0);
  try {
    x.t.start();
    await until(() => x.children.length === 1, 1000);
    assert.equal(x.calls.quits, 1, "the first launch quits any copy already running");
    x.children[0].exit(0);
    // Well under the usual 5 s retry.
    await until(() => x.children.length === 2, 1000);
    assert.equal(x.calls.quits, 1, "no quit before the relaunch");
    assert.ok(x.logs.includes("app exited (code 0, signal null)"));
    assert.ok(x.logs.includes("relaunching Grok Bot without quitting it first (it exited on its own)"));
  } finally {
    await x.done();
  }
});

test("app exits right after launch: the usual quit and wait, never a tight relaunch loop", async () => {
  const x = transport(60_000);
  try {
    x.t.start();
    await until(() => x.children.length === 1, 1000);
    x.children[0].exit(0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(x.children.length, 1, "not relaunched at once");
    assert.ok(!x.logs.some((l) => l.startsWith("relaunching")));
  } finally {
    await x.done();
  }
});
