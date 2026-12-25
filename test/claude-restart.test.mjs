import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claude, claudeModelId } from '../src/pi.mjs';

test('claude() registers claude-bridge on repeated calls in the same process (runtime restart)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acacia-claude-restart-'));
  try {
    const first = await claude(dir);
    assert.equal(first.model.id, claudeModelId);

    const second = await claude(dir);
    assert.equal(second.model.id, claudeModelId);
    assert.notEqual(first.runtime, second.runtime);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
