import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BotDataScope } from "../bot-data/bot-data-identity.js";
import { SqlBotData, type BotDataLogRecord } from "../bot-data/sql-bot-data.js";

export interface TemporaryBotDataOptions {
  readonly botId?: string;
  readonly closeAfter?: { after(fn: () => void): void };
}

export function temporaryBotData({ botId, closeAfter }: TemporaryBotDataOptions = {}): SqlBotData {
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "test-world", scope: botId ? { kind: "bot", botId } : { kind: "shared" } },
  });
  closeAfter?.after(() => data.close());
  return data;
}

export function persistentBotData(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(path.join(tmpdir(), "mine-ai-bot-data-"));
  const closers: (() => void)[] = [];
  const log: BotDataLogRecord[] = [];
  t.after(() => {
    for (const close of closers) close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    log: log as readonly BotDataLogRecord[],
    alsoClose(close: () => void) {
      closers.push(close);
    },
    open(worldId: string, scope: BotDataScope = { kind: "shared" }): SqlBotData {
      const data = SqlBotData.create({
        storage: { kind: "persistent", root },
        identity: { worldId, scope },
        log: (record) => log.push(record),
      });
      closers.push(() => data.close());
      return data;
    },
  };
}
