import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const renderScript = fileURLToPath(new URL('../scripts/render-dashboard-video.py', import.meta.url));

const root = process.env.ACACIA_RUNS ?? join(homedir(), '.local/share/acacia');
const agentDir = join(root, 'agent');
const resumeId = process.argv[2];
await mkdir(agentDir, { recursive: true, mode: 0o700 });
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) delete process.env[name];
process.env.PI_CODING_AGENT_DIR = agentDir;

const { claudeBridgeConfig } = await import('./pi.mjs');
const { recoverRuns, startRun } = await import('./run.mjs');
const claudePath = process.env.CLAUDE_PATH ?? (await exec('which', ['claude'])).stdout.trim();
await writeFile(join(agentDir, 'claude-bridge.json'), JSON.stringify({ provider: {
  ...claudeBridgeConfig.provider, pathToClaudeCodeExecutable: claudePath } }));
await recoverRuns(root);
const run = startRun({
  root, agentDir, id: resumeId, resume: Boolean(resumeId), image: process.env.ACACIA_IMAGE,
  host: '127.0.0.1', viewerPort: 3177, gamePort: 25677, allowed: new Set(['127.0.0.1']),
  jar: process.env.MINECRAFT_SERVER_JAR,
});
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => run.stop());
const directory = join(root, run.id);
console.log(JSON.stringify({ id: run.id, seed: run.seed, directory, viewer: 'http://127.0.0.1:3177', spectate: '127.0.0.1:25677' }));
await run.done;
console.log(JSON.stringify({ id: run.id, state: run.state, detail: run.detail, death: run.death }));

async function after(command, args) {
  try {
    const { stdout, stderr } = await exec(command, args, { timeout: 60 * 60_000, maxBuffer: 8 * 1024 * 1024 });
    if (stderr.trim()) console.error(stderr.trim());
    if (stdout.trim()) console.log(stdout.trim());
  } catch (error) {
    console.error(`${command} failed: ${error.stderr || error.message}`);
  }
}
if (process.env.ACACIA_DASHBOARD_VIDEO !== '0') await after('python3', [renderScript, directory]);
if (process.env.ACACIA_AFTER_RUN) await after(process.env.ACACIA_AFTER_RUN, [directory]);
