import { constants } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';

const mib = 1024 ** 2;

export async function reclaimDashboardMemory(deficit, { read = readFile, write = writeFile } = {}) {
  if (!(deficit > 0 && deficit <= 256 * mib)) return false;
  const group = (await read('/proc/self/cgroup', 'utf8')).trim();
  if (!/^0::\/user\.slice\/user-\d+\.slice\/user@\d+\.service\/app\.slice\/acacia-instabox\.service$/.test(group)) return false;
  const path = '/sys/fs/cgroup' + group.slice(3);
  const swapKiB = Number(/^SwapFree:\s+(\d+)/m.exec(await read('/proc/meminfo', 'utf8'))?.[1]);
  const pressure = Number(/^full avg10=([\d.]+)/m.exec(await read('/proc/pressure/memory', 'utf8'))?.[1]);
  const anon = Number(/^anon (\d+)/m.exec(await read(path + '/memory.stat', 'utf8'))?.[1]);
  const amount = Math.min(256, Math.ceil(deficit / mib) + 128, Math.floor(anon / mib) - 192);
  if (!(swapKiB >= 3 * 1024 ** 2 && pressure < 1 && amount * mib >= deficit)) return false;
  await write(path + '/memory.reclaim', amount + 'M swappiness=max', { flag: constants.O_WRONLY });
  console.info(`[capacity] Requested ${amount} MiB of dashboard reclaim.`);
  return true;
}
