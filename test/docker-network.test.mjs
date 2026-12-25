import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunNetwork } from '../src/docker-network.mjs';

const exhausted = () => Object.assign(new Error('Docker failed'), {
  stderr: 'Error response from daemon: all predefined address pools have been fully subnetted',
});
const overlap = () => Object.assign(new Error('Docker failed'), {
  stderr: 'Error response from daemon: Pool overlaps with other one on this address space',
});

test('recovers from exhausted default pools without overlapping host routes', async () => {
  const attempts = [];
  const docker = async args => {
    attempts.push(args);
    if (attempts.length === 1) throw exhausted();
    return { stdout: 'network-id' };
  };
  const routes = async () => [{ dst: '10.253.0.0/16', dev: 'vpn0' }, { dst: 'default' }];
  await createRunNetwork({ name: 'mineai-test', label: 'minecraft-mine-ai=/runs', docker, routes });
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1].includes('--internal'));
  assert.ok(attempts[1].includes('10.252.0.0/24'));
  assert.ok(attempts[1].includes('minecraft-mine-ai=/runs'));
});

test('retries a conflicting Docker subnet without touching existing networks', async () => {
  const attempts = [];
  const docker = async args => {
    attempts.push(args);
    if (attempts.length === 1) throw exhausted();
    if (attempts.length === 2) throw overlap();
    return { stdout: 'network-id' };
  };
  await createRunNetwork({ name: 'mineai-test', label: 'minecraft-mine-ai=/runs', docker, routes: async () => [] });
  assert.ok(attempts[1].includes('10.253.0.0/24'));
  assert.ok(attempts[2].includes('10.253.1.0/24'));
  assert.ok(attempts.every(args => args[0] === 'network' && args[1] === 'create'));
});

test('unrelated Docker failures do not trigger subnet allocation', async () => {
  let calls = 0;
  await assert.rejects(createRunNetwork({ name: 'mineai-test', label: 'x',
    docker: async () => { calls++; throw new Error('Docker unavailable'); },
    routes: async () => { throw new Error('Should not query routes'); },
  }), /Docker unavailable/);
  assert.equal(calls, 1);
});

test('fails safely when route information is unavailable', async () => {
  let calls = 0;
  await assert.rejects(createRunNetwork({ name: 'mineai-test', label: 'x',
    docker: async () => { calls++; throw exhausted(); },
    routes: async () => { throw new Error('route table unavailable'); },
  }), /route table unavailable/);
  assert.equal(calls, 1);
});
