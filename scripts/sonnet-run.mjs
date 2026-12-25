import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const offloadScript = fileURLToPath(new URL('./drive-offload.py', import.meta.url));
const dashboardScript = fileURLToPath(new URL('./render-dashboard-video.py', import.meta.url));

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
await recoverRuns(root);
const run = startRun({
  root, agentDir, id: resumeId, resume: Boolean(resumeId), image: process.env.ACACIA_IMAGE ?? 'minecraft-mine-ai:sonnet', inference: claude,
  modelId: claudeModelId, thinkingLevel: 'low', hardcore: true, stagedHardcore: false, recoverRuntime: true,
  host: '127.0.0.1', viewerPort: 3177, gamePort: 25677, allowed: new Set(['127.0.0.1']),
  jar: process.env.MINECRAFT_SERVER_JAR,
});
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => run.stop());
console.log(JSON.stringify({ id: run.id, seed: run.seed, directory: join(root, run.id) }));
await run.done;
console.log(JSON.stringify({ id: run.id, state: run.state, detail: run.detail, death: run.death }));
if (process.env.ACACIA_DASHBOARD_VIDEO !== '0') {
  try {
    const { stdout, stderr } = await execFileAsync('python3', [dashboardScript, join(root, run.id)], {
      timeout: 60 * 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (stderr.trim()) console.error(stderr.trim());
    if (stdout.trim()) console.log(stdout.trim());
  } catch (error) {
    console.error(`[dashboard-video] Failed for ${run.id}: ${error.stderr || error.message}`);
  }
}
if (process.env.ACACIA_DRIVE_OFFLOAD !== '0') {
  try {
    const { stdout, stderr } = await execFileAsync('python3', [offloadScript, '--root', root, '--run-id', run.id], {
      timeout: 60 * 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (stderr.trim()) console.error(stderr.trim());
    if (stdout.trim()) console.log(stdout.trim());
  } catch (error) {
    console.error(`[drive-offload] Failed for ${run.id}: ${error.stderr || error.message}`);
  }
}
