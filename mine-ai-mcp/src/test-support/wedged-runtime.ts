import { createServer } from "node:http";
import { reportRuntimeLiveness } from "../server/runtime-liveness.js";
import { ExecutionScope } from "../execution/execution-scope.js";

const timing = JSON.parse(process.argv[2] ?? "") as {
  readonly wedgeAfterMs: number;
  readonly slowMs: number;
  readonly pauseMs: number;
};

reportRuntimeLiveness();
function spinForever(): never {
  while (true) {}
}
process.once("disconnect", () => process.exit(0));
const server = createServer(async (request, response) => {
  if (request.url === "/background") {
    const execution = new ExecutionScope({
      bot: "WatchdogTest",
      operation: "navigate",
      targetId: null,
      requestId: 812,
      actionId: "background-action-812",
    });
    void execution.run("route", async () => {
      await execution.run("brief_nested_phase", async () => {});
      response.end("accepted");
      await new Promise<void>((resolve) => setTimeout(resolve, timing.wedgeAfterMs));
      while (true) {}
    });
    return;
  }
  if (request.url === "/health") {
    response.end('{"ok":true}');
    return;
  }
  if (request.url === "/slow") {
    setTimeout(() => response.end("finished"), timing.slowMs);
    return;
  }
  if (request.url === "/pause" || request.url === "/brief-pause") {
    response.end("accepted");
    setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, request.url === "/pause" ? timing.pauseMs : 1_500), 100);
    return;
  }
  if (request.url === "/http-reset") {
    request.socket.destroy();
    return;
  }
  if (request.url === "/crash") {
    process.exit(23);
  }
  if (request.url === "/sse-hang") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": ready\n\n");
  }
  using execution = new ExecutionScope({ bot: "WatchdogTest", operation: "fault_injection", targetId: null });
  await execution.run(request.url ?? "unknown", async () => {
    if (request.url === "/blocking-hang") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    if (request.url === "/sync-hang") execution.runSync("deliberate_spin", () => spinForever());
    if (request.url === "/after-sync-hang") {
      execution.runSync("finished_before_spin", () => {});
      spinForever();
    }
    if (request.url === "/microtask") while (true) await Promise.resolve();
    while (true) {}
  });
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") process.send?.({ kind: "ready", port: address.port });
});
