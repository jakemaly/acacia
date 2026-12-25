import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const exhausted = /all predefined address pools have been fully subnetted/i;
const overlap = /pool overlaps with other one on this address space/i;

function ipv4Range(cidr) {
  const [address, prefixText] = String(cidr).split('/');
  const octets = address.split('.');
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (octets.length !== 4 || octets.some(part => !/^\d+$/.test(part) || Number(part) > 255) ||
      !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const value = octets.reduce((sum, part) => sum * 256 + Number(part), 0);
  const size = 2 ** (32 - prefix);
  const first = Math.floor(value / size) * size;
  return [first, first + size - 1];
}

async function hostRoutes(signal) {
  const { stdout } = await exec('ip', ['-j', '-4', 'route', 'show', 'table', 'all'], { timeout: 10_000, signal });
  const routes = JSON.parse(stdout);
  if (!Array.isArray(routes)) throw new Error('Could not read the host IPv4 routes.');
  return routes;
}

export async function createRunNetwork({ name, label, docker, signal, routes = hostRoutes }) {
  const common = ['network', 'create', '--internal', '--opt',
    'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', label];
  const create = extra => docker([...common, ...extra, name], { timeout: 15_000, signal });
  signal?.throwIfAborted();
  try {
    return await create([]);
  } catch (error) {
    if (!exhausted.test(String(error.stderr ?? ''))) throw error;
  }

  const occupied = (await routes(signal)).map(route => route.dst === 'default' ? null : ipv4Range(route.dst))
    .filter(range => range && !(range[0] === 0 && range[1] === 0xffffffff));
  for (const second of [253, 252, 254, 251]) {
    for (let third = 0; third < 256; third++) {
      signal?.throwIfAborted();
      const subnet = `10.${second}.${third}.0/24`;
      const [first, last] = ipv4Range(subnet);
      if (occupied.some(([start, end]) => first <= end && start <= last)) continue;
      try {
        return await create(['--subnet', subnet]);
      } catch (error) {
        if (!overlap.test(String(error.stderr ?? ''))) throw error;
      }
    }
  }
  throw new Error('No non-conflicting private subnet is available for the Minecraft network.');
}
