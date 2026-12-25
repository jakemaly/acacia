import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMcpSupervisor } from "./runtime-supervisor.js";

const LIVENESS = { unresponsiveMs: 1_500, incidentHistoryMs: 1_000 };
const SUPERVISOR_PAUSE_MS = LIVENESS.unresponsiveMs + 1_500;
const FIXTURE_TIMING = {
  wedgeAfterMs: LIVENESS.incidentHistoryMs + 250,
  slowMs: LIVENESS.unresponsiveMs + 1_000,
  pauseMs: SUPERVISOR_PAUSE_MS + 500,
};

const executable = process.execPath;
const args = [
  ...process.execArgv,
  fileURLToPath(new URL("../test-support/wedged-runtime.ts", import.meta.url)),
  JSON.stringify(FIXTURE_TIMING),
];

async function supervised(instanceId: string, launch?: (directory: string) => { executable: string; args: string[] },
  liveness = LIVENESS) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `mcp-watchdog-${instanceId}-`));
  const child = launch?.(directory) ?? { executable, args };
  const failures: string[] = [];
  const supervisor = await startMcpSupervisor({
    ...child,
    host: "127.0.0.1",
    port: 0,
    instanceId,
    source: { kind: "unavailable", reason: "test fixture" },
    incidents: { directory, retention: { days: 1, maxBytes: 1024 * 1024 } },
    liveness,
    notices: { stderr: (line) => failures.push(line) },
  });
  const address = supervisor.server.address();
  assert.ok(address && typeof address !== "string");
  return {
    supervisor,
    failures: failures as readonly string[],
    url: `http://127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function whenHealthy(url: string): Promise<void> {
  while (!(await fetch(`${url}/health`)).ok) await delay(20);
}

async function whenHeartbeat(url: string): Promise<void> {
  while (!(await (await fetch(`${url}/diagnostics/runtime`)).json()).heartbeat) await delay(25);
}

function concurrentTests(cases: Record<string, () => Promise<void>>): void {
  let started: Map<string, Promise<void>> | undefined;
  for (const name of Object.keys(cases)) {
    test(name, { timeout: 60_000 }, () => {
      started ??= new Map(
        Object.entries(cases).map(([key, run]) => {
          const running = run();
          running.catch(() => {});
          return [key, running];
        }),
      );
      return started.get(name)!;
    });
  }
}

test(
  "a shared scheduling pause gets a fresh liveness window when the supervisor resumes",
  { timeout: 15_000 },
  async () => {
    await using run = await supervised("observer-stall");
    const { url } = run;
    await whenHealthy(url);
    await delay(350);
    assert.equal(await (await fetch(`${url}/pause`)).text(), "accepted");
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SUPERVISOR_PAUSE_MS);
        resolve();
      }, 100),
    );
    await delay(1000);

    assert.equal((await fetch(`${url}/health`)).status, 200);
    const diagnostics = await (await fetch(`${url}/diagnostics/runtime`)).json();
    assert.ok(
      diagnostics.heartbeatAgeMs < 1000,
      "Fresh child heartbeats must resume after the supervisor can observe them.",
    );
  },
);

async function supervisorSavesFailure(fault: "hang" | "microtask" | "sse-hang" | "crash") {
  await using run = await supervised(fault);
  const { url } = run;
  await whenHealthy(url);

  const response = await fetch(`${url}/${fault}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 73, method: "tools/call", params: { name: fault } }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, "MCP errors must remain protocol responses, not transport errors.");
  assert.match(body, fault === "crash" ? /RUNTIME_EXITED/ : /RUNTIME_UNRESPONSIVE/);
  assert.match(body, /"id":73/);

  const health = await fetch(`${url}/health`);
  assert.equal(health.status, 503);
  const status = await health.json();
  assert.equal(status.runtime.state, "failed");
  assert.ok(Number.isFinite(Date.parse(status.runtime.failure.observedAt)));
  assert.match(status.runtime.failure.message, /runtime has been stopped and requires a restart/);
  assert.equal(status.runtime.failure.incident.artifact.kind, "written");
  assert.equal(
    run.failures.filter((line) => line.includes(status.runtime.failure.incident.incidentId)).length,
    1,
    "The operator's log names the same incident health reports.",
  );
  const incident = await readFile(status.runtime.failure.incident.artifact.path, "utf8");
  assert.match(incident, /runtime_failure/);
  assert.match(incident, /"tool":"(?:hang|microtask|sse-hang|crash)"/);
  if (fault !== "crash") assert.match(incident, /fault_injection/);

  const subsequent = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 74, method: "tools/list" }),
  });
  assert.equal(subsequent.status, 200);
  assert.match(await subsequent.text(), /"id":74/);
}

test("a child-only heartbeat gap can recover before the failure deadline", { timeout: 10_000 }, async () => {
  await using run = await supervised("child-stall", undefined, { ...LIVENESS, unresponsiveMs: 2_000 });
  await whenHealthy(run.url);
  await whenHeartbeat(run.url);
  assert.equal(await (await fetch(`${run.url}/brief-pause`)).text(), "accepted");
  await delay(1_300);
  const during = await (await fetch(`${run.url}/diagnostics/runtime`)).json();
  assert.equal(during.state, "ready");
  assert.equal(during.heartbeatDelayed, true);
  await delay(600);
  assert.equal((await fetch(`${run.url}/health`)).status, 200);
  const after = await (await fetch(`${run.url}/diagnostics/runtime`)).json();
  assert.equal(after.heartbeatDelayed, false);
  assert.deepEqual(run.failures, []);
});

concurrentTests({
  "an isolated HTTP reset leaves a healthy child running": async () => {
    await using run = await supervised("http-reset");
    await whenHealthy(run.url);
    assert.equal((await fetch(`${run.url}/http-reset`)).status, 502);
    assert.equal((await fetch(`${run.url}/health`)).status, 200);
    assert.deepEqual(run.failures, []);
  },
  "a synchronous freeze records the last entered operation before the watchdog kills the runtime": async () => {
    await using run = await supervised("sync-attribution");
    await whenHealthy(run.url);
    await whenHeartbeat(run.url);
    const response = await fetch(`${run.url}/sync-hang`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 75, method: "tools/call", params: { name: "sync-hang" } }),
    });
    assert.match(await response.text(), /RUNTIME_UNRESPONSIVE/);
    const status = await (await fetch(`${run.url}/health`)).json();
    const records = (await readFile(status.runtime.failure.incident.artifact.path, "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    const diagnostic = records.find((row) => row.kind === "synchronous_diagnostic");
    assert.equal(diagnostic?.available, true);
    assert.equal(diagnostic?.latest?.state, "entered");
    assert.equal(diagnostic.latest.operation, "fault_injection");
    assert.equal(diagnostic.latest.phase, "deliberate_spin");
    assert.match(diagnostic.latest.stack, /wedged-runtime/);
    assert.equal(diagnostic.active.at(-1).phase, "deliberate_spin");
    assert.equal(diagnostic.incomplete, false);
    assert.ok(records.some((row) => row.kind === "heartbeat"), "The incident retains the child’s pre-stall heartbeat.");
    const gap = records.find((row) => row.kind === "heartbeat_gap");
    assert.ok(gap?.lastHeartbeat.memory.rss > 0);
    if (process.platform === "linux") {
      const { firstProbe, lastProbe } = gap;
      assert.equal(firstProbe.thread.state, "R");
      assert.equal(lastProbe.thread.state, "R");
      assert.ok(lastProbe.thread.userTicks > firstProbe.thread.userTicks, "The wedged main thread was consuming CPU.");
    }
  },
  "a native wait stands apart from a CPU spin even when both lose heartbeats": async () => {
    await using run = await supervised("blocked-thread");
    await whenHealthy(run.url);
    await whenHeartbeat(run.url);
    const response = await fetch(`${run.url}/blocking-hang`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "blocking-hang" } }),
    });
    assert.match(await response.text(), /RUNTIME_UNRESPONSIVE/);
    const status = await (await fetch(`${run.url}/health`)).json();
    const records = (await readFile(status.runtime.failure.incident.artifact.path, "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    const gap = records.find((row) => row.kind === "heartbeat_gap");
    assert.ok(gap?.lastHeartbeat);
    if (process.platform === "linux") {
      const { firstProbe, lastProbe } = gap;
      assert.ok(["S", "D"].includes(firstProbe.thread.state));
      assert.ok(["S", "D"].includes(lastProbe.thread.state));
      assert.equal(lastProbe.thread.userTicks, firstProbe.thread.userTicks, "The sleeping main thread consumed no user CPU.");
    }
  },
  "a completed synchronous operation is not presented as the active freeze": async () => {
    await using run = await supervised("sync-returned");
    await whenHealthy(run.url);
    await fetch(`${run.url}/after-sync-hang`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 76, method: "tools/call", params: { name: "after-sync-hang" } }),
    });
    const status = await (await fetch(`${run.url}/health`)).json();
    const records = (await readFile(status.runtime.failure.incident.artifact.path, "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    const diagnostic = records.find((row) => row.kind === "synchronous_diagnostic");
    assert.equal(diagnostic.latest.state, "returned");
    assert.equal(diagnostic.latest.phase, "finished_before_spin");
    assert.deepEqual(diagnostic.active, []);
  },
  "retains active request and restored phase after the client and entry event are gone": async () => {
    await using run = await supervised("attribution");
    const { url } = run;
    await whenHealthy(url);
    assert.equal(await (await fetch(`${url}/background`)).text(), "accepted");
    await delay(350);
    const diagnostics = await (await fetch(`${url}/diagnostics/runtime`)).json();
    assert.equal(diagnostics.activity.active[0].owner.requestId, 812);
    assert.ok(diagnostics.heartbeat.memory.rss > 0);

    await delay(FIXTURE_TIMING.wedgeAfterMs + 500);

    assert.equal((await fetch(`${url}/health`)).status, 503);
    const status = await (await fetch(`${url}/health`)).json();
    const reference = status.runtime.failure.incident;
    assert.equal(status.runtime.failure.actionId, "background-action-812");
    assert.equal(status.runtime.failure.activity.active[0].owner.requestId, 812);
    assert.equal(reference.requestId, 812);
    const records = (await readFile(reference.artifact.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records[0].requestId, 812);
    assert.ok(!records.some((row) => row.kind === "execution"), "The original transitions have aged out.");
    const failure = records.find((row) => row.kind === "runtime_failure");
    assert.equal(failure.activity.active.length, 1);
    assert.equal(failure.activity.active[0].owner.operation, "navigate");
    assert.equal(failure.activity.active[0].activePhase, "route", "Nested return must restore the outer phase.");
    assert.ok(
      failure.pending.every(
        (entry: { tool: string | null; path: string }) => entry.tool === null && entry.path === "/health",
      ),
    );
  },
  "supervisor returns a saved failure when the runtime hangs": () => supervisorSavesFailure("hang"),
  "supervisor returns a saved failure when the runtime microtasks": () => supervisorSavesFailure("microtask"),
  "supervisor returns a saved failure when the runtime sse-hangs": () => supervisorSavesFailure("sse-hang"),
  "supervisor returns a saved failure when the runtime crashes": () => supervisorSavesFailure("crash"),
  "a long operation with a live event loop is not timed out": async () => {
    await using run = await supervised("healthy");
    const { supervisor, url } = run;
    await whenHealthy(url);

    const cancellation = new AbortController();
    const cancelled = fetch(`${url}/slow`, { signal: cancellation.signal });
    await delay(50);
    cancellation.abort();
    await assert.rejects(cancelled);

    assert.equal((await fetch(`${url}/health`)).status, 200, "Client cancellation must not kill a healthy runtime.");
    assert.equal(await (await fetch(`${url}/slow`)).text(), "finished");
    assert.equal((await fetch(`${url}/health`)).status, 200);
    await supervisor.close();
    assert.ok(supervisor.child.exitCode !== null || supervisor.child.signalCode !== null, "close must reap its runtime.");
  },
});

test("a full diagnostic pipe cannot block the runtime", { timeout: 10_000 }, async () => {
  const child = spawn(executable, [
    ...process.execArgv, fileURLToPath(new URL("../test-support/diagnostic-backpressure.ts", import.meta.url)),
  ], {
    env: { ...process.env, MINE_AI_DIAGNOSTIC_FD: "4" },
    stdio: ["ignore", "pipe", "inherit", "ignore", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  try {
    const code = await Promise.race([
      new Promise<number | null>((resolve) => child.once("exit", resolve)),
      delay(7000).then(() => { throw new Error("Diagnostic backpressure blocked the runtime."); }),
    ]);
    assert.equal(code, 0);
    assert.match(output, /finished/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a runtime launch failure stays observable and can be closed", { timeout: 5000 }, async () => {
  await using run = await supervised("launch-failure", (directory) => ({
    executable: path.join(directory, "missing-runtime-executable"),
    args: [],
  }));
  const { supervisor, url } = run;

  let body: string;
  do {
    await delay(20);
    body = await (await fetch(`${url}/health`)).text();
  } while (!body.includes('"state":"failed"'));
  assert.match(body, /RUNTIME_EXITED/);

  await Promise.all([supervisor.close(), supervisor.close()]);
});
