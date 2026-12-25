import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = process.env.MINECRAFT_RUNS ?? join(homedir(), '.local/share/acacia-sonnet');
const agentDir = join(root, 'agent');
const resumeId = process.argv[2];
await mkdir(agentDir, { recursive: true, mode: 0o700 });
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) delete process.env[name];
process.env.PI_CODING_AGENT_DIR = agentDir;

const { claude, claudeBridgeConfig, claudeModelId } = await import('../src/pi.mjs');
const { recoverRuns, startRun } = await import('../src/run.mjs');
await writeFile(join(agentDir, 'claude-bridge.json'), JSON.stringify({ provider: {
  ...claudeBridgeConfig.provider, pathToClaudeCodeExecutable: join(homedir(), '.local/bin/claude') } }));
const release = JSON.parse(await readFile(new URL('../deploy/sonnet-release.json', import.meta.url), 'utf8'));
await recoverRuns(root);
const run = startRun({
  root, agentDir, id: resumeId, resume: Boolean(resumeId), pinnedRelease: release, inference: claude,
  modelId: claudeModelId, thinkingLevel: 'low', hardcore: true, stagedHardcore: false, recoverRuntime: true,
  host: '127.0.0.1', viewerPort: 3177, gamePort: 25677, allowed: new Set(['127.0.0.1']),
  jar: process.env.MINECRAFT_SERVER_JAR,
});
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => run.stop());
console.log(JSON.stringify({ id: run.id, seed: run.seed, directory: join(root, run.id) }));
await run.done;
console.log(JSON.stringify({ id: run.id, state: run.state, detail: run.detail, death: run.death }));
