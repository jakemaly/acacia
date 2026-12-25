import { writeSync } from "node:fs";

let descriptor: number | null = null;
if (process.env.MINE_AI_DIAGNOSTIC_FD === "4" && process.versions.bun &&
    (process.platform === "linux" || process.platform === "darwin")) {
  try {
    const ffiModule: string = "bun:ffi";
    const { dlopen, FFIType } = await import(ffiModule);
    const libc = dlopen(process.platform === "linux" ? "libc.so.6" : "/usr/lib/libSystem.B.dylib", {
      fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    try {
      const flags = libc.symbols.fcntl(4, 3, 0);
      const nonblocking = process.platform === "linux" ? 0x800 : 0x4;
      if (flags >= 0 && libc.symbols.fcntl(4, 4, flags | nonblocking) === 0) descriptor = 4;
    } finally {
      libc.close();
    }
  } catch {
  }
}
let sequence = 0;
let omitted = 0;
if (descriptor !== null) {
  try {
    writeSync(descriptor, Buffer.from(`${JSON.stringify({
      id: 0, state: "returned", operation: "diagnostic", phase: "channel_ready", at: Date.now(), omitted: 0,
    })}\n`));
  } catch {
    omitted++;
  }
}

export function synchronousDiagnostic<T>(operation: string, phase: string, effect: () => T): T {
  if (descriptor === null) return effect();
  const id = ++sequence;
  const send = (state: "entered" | "returned") => {
    const record = JSON.stringify({ id, state, operation, phase, at: Date.now(), omitted,
      ...(state === "entered" ? { stack: String(new Error().stack ?? "").slice(0, 2000) } : {}),
    }) + "\n";
    try {
      const bytes = Buffer.from(record);
      if (bytes.length > 3800 || writeSync(descriptor, bytes) !== bytes.length) omitted++;
      else omitted = 0;
    } catch {
      omitted++;
    }
  };
  send("entered");
  try {
    return effect();
  } finally {
    send("returned");
  }
}
