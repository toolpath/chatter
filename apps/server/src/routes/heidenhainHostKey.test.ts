import Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE } from '../auth/authRoutes.js';
import { loggedInAuth } from '../auth/testSupport.js';
import type { Auth } from '../auth/Auth.js';
import type { UserAccounts } from '../auth/userAccounts.js';
import { captureAudit, type CapturedAudit } from '../logging/testSupport.js';
import type { Lsv2ConnectionOptions, Lsv2Session } from '../machines/heidenhain/lsv2Client.js';
import { SshTunnelError } from '../machines/heidenhain/lsv2Transport.js';
import { HardwarePoller } from '../polling/poller.js';
import { applySchema } from '../storage/schema.js';
import { errorOf, testApp } from './testSupport.js';

/** The control: the host key that it shows now, and the host key that each connection asked for */
const control = vi.hoisted(() => ({
  hostKey: '',
  connects: [] as (string | undefined)[],
}));

// The HeidenhainConnector of the poller opens its sessions here, as the real tunnel does: it refuses a changed host key
vi.mock('../machines/heidenhain/lsv2Client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../machines/heidenhain/lsv2Client.js')>()),
  openLsv2Session: async (options: Lsv2ConnectionOptions): Promise<Lsv2Session> => {
    const saved = options.ssh?.hostKey;
    if (saved && saved !== control.hostKey) {
      throw new SshTunnelError('hostKey', `The SSH host key of the control changed: the control now shows ${control.hostKey}`, control.hostKey);
    }
    control.connects.push(saved);
    return {
      version: { control: 'TNC640', ncSoftware: '340595 10', plc: '' },
      family: 'TNC 640',
      isOpen: true,
      hostKey: control.hostKey,
      readExecMode: async () => 'AUTOMATIC',
      readProgramStatus: async () => 'IDLE',
      readProgramStack: async () => ({ line: 0, main: '', current: '' }),
      readOverrides: async () => ({ feed: 100, spindle: 100, rapid: 100 }),
      readSpindleTool: async () => ({ number: 1, index: 0, axis: 'Z' }),
      readNcErrors: async () => [],
      close: () => undefined,
    } satisfies Lsv2Session;
  },
}));

const FIRST = `SHA256:${'A'.repeat(43)}`;
const SECOND = `SHA256:${'B'.repeat(43)}`;
const THIRD = `SHA256:${'C'.repeat(43)}`;

describe('POST /api/machine/:id/ssh/trust-host-key', () => {
  let auth: Auth;
  let accounts: UserAccounts;
  let cookie: string;
  let operatorCookie: string;
  let db: Database.Database;
  let poller: HardwarePoller;
  let id: string;
  let audit: CapturedAudit;

  beforeAll(async () => {
    ({ auth, accounts, cookie } = await loggedInAuth());
    await accounts.add({ username: 'operator', password: 'test-password', role: 'operator' });
    operatorCookie = `${SESSION_COOKIE}=${await auth.logIn({ username: 'operator', password: 'test-password' }, { userAgent: 'test browser', address: '127.0.0.1' })}`;
  });

  beforeEach(async () => {
    control.hostKey = FIRST;
    control.connects = [];
    db = new Database(':memory:');
    applySchema(db);
    poller = new HardwarePoller(db);
    id = (await poller.addMachine({ type: 'heidenhain', name: 'TNC 640', host: '192.168.1.80', sshTunnel: true, sshPassword: 'secret' })).id;
    audit = captureAudit();
  });

  afterEach(() => {
    audit.restore();
    poller.stop();
  });

  const app = () => testApp({ auth, accounts, poller });
  const savedHostKey = () => (db.prepare('SELECT ssh_host_key FROM heidenhain_machines WHERE id = ?').get(id) as { ssh_host_key: string }).ssh_host_key;
  const machine = async () => (await (await app().request(`/api/machine/${id}`, { headers: { Cookie: cookie } })).json()) as {
    connected: boolean; sshHostKey: string; sshHostKeyChanged?: { presentedHostKey: string };
  };
  const trust = (body: unknown, as = cookie, machineId = id) => app().request(`/api/machine/${machineId}/ssh/trust-host-key`, {
    method: 'POST',
    headers: { Cookie: as, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  /** The first connection learns FIRST. Then the control shows SECOND, and Chatter refuses it. */
  async function controlChangesItsHostKey(): Promise<void> {
    await poller.poll();
    control.hostKey = SECOND;
    poller.getConnector(id)?.disconnect();
    await poller.poll();
  }

  it('shows the changed host key in the status, and does not log in to the control', async () => {
    await controlChangesItsHostKey();

    expect(await machine()).toMatchObject({ connected: false, sshHostKey: FIRST, sshHostKeyChanged: { presentedHostKey: SECOND } });
    expect(control.connects).toEqual([undefined]);
    expect(savedHostKey()).toBe(FIRST);
  });

  it('lets an Admin trust the host key that the status shows, and Chatter connects again with it', async () => {
    await controlChangesItsHostKey();

    const res = await trust({ hostKey: SECOND });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sshHostKey: SECOND });
    expect(savedHostKey()).toBe(SECOND);
    await poller.poll();
    expect(await machine()).toMatchObject({ connected: true, sshHostKey: SECOND });
    expect((await machine()).sshHostKeyChanged).toBeUndefined();
    expect(control.connects.at(-1)).toBe(SECOND);
  });

  it('writes the trusted host key in the audit log', async () => {
    await controlChangesItsHostKey();
    await trust({ hostKey: SECOND });
    const line = audit.lines.find(text => text.includes('/ssh/trust-host-key'));
    expect(line).toContain(SECOND);
    expect(line).toContain('admin');
  });

  it('refuses an Operator with 403, and trusts nothing', async () => {
    await controlChangesItsHostKey();
    expect((await trust({ hostKey: SECOND }, operatorCookie)).status).toBe(403);
    expect(savedHostKey()).toBe(FIRST);
  });

  it('refuses a host key that is not the one that the control shows now (it changed again)', async () => {
    await controlChangesItsHostKey();
    control.hostKey = THIRD;
    await poller.poll();

    const res = await trust({ hostKey: SECOND });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain('changed again');
    expect(savedHostKey()).toBe(FIRST);
    expect((await machine()).sshHostKeyChanged).toEqual({ presentedHostKey: THIRD });
  });

  it('refuses when the control shows the saved host key, so there is nothing new to trust', async () => {
    await poller.poll();
    const res = await trust({ hostKey: SECOND });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain('no new host key');
    expect(savedHostKey()).toBe(FIRST);
  });

  it.each([{}, { hostKey: 'abc' }, { hostKey: 'SHA256:short' }, { hostKey: 42 }, []])('refuses the body %j with 400', async body => {
    await controlChangesItsHostKey();
    expect((await trust(body)).status).toBe(400);
    expect(savedHostKey()).toBe(FIRST);
  });

  it('gives 404 for an unknown machine, and 400 for a machine that is not a HEIDENHAIN machine', async () => {
    expect((await trust({ hostKey: SECOND }, cookie, 'no-such-machine')).status).toBe(404);
    const brother = (await poller.addMachine({ type: 'brother', name: 'B', host: '192.168.1.61' })).id;
    const res = await trust({ hostKey: SECOND }, cookie, brother);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain('HEIDENHAIN');
  });
});
