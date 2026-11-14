import { mkdtempSync, readFileSync, rmSync } from 'fs';
import net from 'net';
import { tmpdir } from 'os';
import path from 'path';
import ssh2 from 'ssh2';
import type { ClientChannel, ConnectConfig } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateKeys, startFakeSshServer, type FakeSshKeys } from './fakeSsh.js';
import { startHeidenhainServer, startSilentLsv2Server, telegram } from './heidenhain.js';
import { HEAVY_PROGRAMS } from './programs.js';
import { MachineSimulator } from './simulator.js';

const { Client } = ssh2;

let dir: string;
let keys: FakeSshKeys;
const servers: net.Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'fake-ssh-'));
  keys = loadOrCreateKeys(dir);
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
  rmSync(dir, { recursive: true, force: true });
});

async function listening(server: net.Server): Promise<number> {
  servers.push(server);
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  return (server.address() as net.AddressInfo).port;
}

/** A fake TNC behind SSH; gives the SSH port */
async function startControl(): Promise<number> {
  const simulator = new MachineSimulator({ programs: HEAVY_PROGRAMS, alarms: [], speed: 1 });
  const lsv2 = startHeidenhainServer(simulator, 'TNC640', '127.0.0.1', 0);
  const lsv2Port = await listening(lsv2);
  return listening(startFakeSshServer(keys, '127.0.0.1', 0, 19000, () => lsv2Port));
}

/** Log in, forward to 127.0.0.1:<port> and send A_LG INSPECT; gives the answer command */
function loginThroughSsh(sshPort: number, auth: Partial<ConnectConfig>, forwardPort = 19000): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.on('error', reject);
    client.on('ready', () => {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', forwardPort, (error: Error | undefined, channel: ClientChannel) => {
        if (error) {
          client.end();
          reject(error);
          return;
        }
        channel.on('data', (chunk: Buffer) => {
          resolve(chunk.toString('latin1', 4, 8));
          client.end();
        });
        channel.write(telegram('A_LG', Buffer.from('INSPECT\0', 'latin1')));
      });
    });
    client.connect({ host: '127.0.0.1', port: sshPort, username: 'user', ...auth });
  });
}

describe('the fake HEIDENHAIN SSH server', () => {
  it('keeps its keys between starts', () => {
    const again = loadOrCreateKeys(dir);
    expect(again.hostKey).toBe(keys.hostKey);
    expect(readFileSync(keys.clientKeyFile, 'utf8')).toContain('PRIVATE KEY');
  });

  it('answers LSV2 through the tunnel after a key login', async () => {
    const sshPort = await startControl();
    expect(await loginThroughSsh(sshPort, { privateKey: readFileSync(keys.clientKeyFile, 'utf8') })).toBe('T_OK');
  });

  it('answers LSV2 through the tunnel after the password login user/user', async () => {
    const sshPort = await startControl();
    expect(await loginThroughSsh(sshPort, { password: 'user' })).toBe('T_OK');
  });

  it('refuses a wrong password', async () => {
    const sshPort = await startControl();
    await expect(loginThroughSsh(sshPort, { password: 'wrong' })).rejects.toThrow(/authentication/i);
  });

  it('forwards only to its own LSV2 port', async () => {
    const sshPort = await startControl();
    await expect(loginThroughSsh(sshPort, { password: 'user' }, 22)).rejects.toThrow();
  });
});

describe('the silent LSV2 port', () => {
  it('takes the connection but never answers', async () => {
    const port = await listening(startSilentLsv2Server('127.0.0.1', 0));
    const answered = await new Promise<boolean>(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(telegram('A_LG', Buffer.from('INSPECT\0', 'latin1'))));
      socket.on('data', () => { socket.destroy(); resolve(true); });
      setTimeout(() => { socket.destroy(); resolve(false); }, 300);
    });
    expect(answered).toBe(false);
  });
});
