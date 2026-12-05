import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { isMachineRunning } from '@local-chatter/shared';
import { applyHeidenhainUpdate } from '../../polling/machineSettings.js';
import { HeidenhainConnector, SSH_HOST_KEY_FORGOTTEN, SSH_HOST_KEY_LEARNED } from './HeidenhainConnector.js';
import { executionOf, programFinished } from './heidenhainValues.js';
import type { Lsv2ConnectionOptions, Lsv2Session } from './lsv2Client.js';
import { SshTunnelError } from './lsv2Transport.js';
import {
  controlFamily, Lsv2Refused, type ControlFamily, type ControlVersion, type NcError, type Overrides, type ProgramStack, type SpindleTool,
} from './lsv2Protocol.js';

const unknownTelegram = (request: string) => new Lsv2Refused(request, 1, 22);

/** A TNC 640 running PART.h, unless a test changes it */
class FakeSession implements Lsv2Session {
  version: ControlVersion = { control: 'TNC640', ncSoftware: '340595 10 SP2', plc: 'PLC' };
  isOpen = true;
  hostKey: string | undefined = undefined;
  execMode = 'AUTOMATIC';
  programStatus = 'STARTED';
  stack: ProgramStack | Error = { line: 42, main: 'TNC:\\nc_prog\\PART.h', current: 'TNC:\\nc_prog\\TOOLCHANGE.h' };
  overrides: Overrides | Error = { feed: 100, spindle: 95, rapid: 50 };
  tool: SpindleTool | Error = { number: 59, index: 0, axis: 'Z' };
  ncErrors: NcError[] | Error = unknownTelegram('R_RI');
  statusError: Error | null = null;
  closed = false;

  get family(): ControlFamily {
    return controlFamily(this.version.control);
  }

  async readExecMode(): Promise<string> {
    return this.execMode;
  }

  async readProgramStatus(): Promise<string> {
    if (this.statusError) throw this.statusError;
    return this.programStatus;
  }

  readProgramStack = vi.fn(async () => FakeSession.give(this.stack));
  readOverrides = vi.fn(async () => FakeSession.give(this.overrides));
  readSpindleTool = vi.fn(async () => FakeSession.give(this.tool));
  readNcErrors = vi.fn(async () => FakeSession.give(this.ncErrors));

  close(): void {
    this.closed = true;
    this.isOpen = false;
  }

  private static give<T>(value: T | Error): T {
    if (value instanceof Error) throw value;
    return value;
  }
}

describe('HeidenhainConnector', () => {
  let session: FakeSession;
  let openSession: Mock<(options: Lsv2ConnectionOptions) => Promise<Lsv2Session>>;
  let connector: HeidenhainConnector;

  beforeEach(() => {
    session = new FakeSession();
    openSession = vi.fn<(options: Lsv2ConnectionOptions) => Promise<Lsv2Session>>(async () => session);
    connector = new HeidenhainConnector({ id: 'tnc1', name: 'DVF 5000', host: '192.168.1.80' }, openSession);
  });

  it('connects to port 19000 by default with the connector timeout', async () => {
    await connector.connect();
    expect(openSession).toHaveBeenCalledWith({ host: '192.168.1.80', port: 19000, timeoutMs: 5000 });
    expect(connector.checkConnection()).toBe(true);
  });

  it('reads the run status, the program, the overrides and the tool of a running TNC 640', async () => {
    const status = await connector.poll();
    expect(status.connected).toBe(true);
    expect(status.type).toBe('heidenhain');
    expect(status.lsv2Port).toBe(19000);
    expect(status.data).toMatchObject({
      control: 'TNC640',
      ncSoftware: '340595 10 SP2',
      mode: 'AUTOMATIC',
      programStatus: 'STARTED',
      execution: 'ACTIVE',
      program: 'PART.h',
      currentProgram: 'TOOLCHANGE.h',
      line: 42,
      feedOverride: 100,
      spindleOverride: 95,
      rapidOverride: 50,
      toolNumber: 59,
      partCount: 0,
    });
    expect(isMachineRunning(status.data)).toBe(true);
    expect(status.data.spindleSpeed).toBeUndefined();
    expect(status.data.spindleLoad).toBeUndefined();
  });

  it('says that alarms cannot be read where the control has no error list over LSV2, rather than "no alarm"', async () => {
    const status = await connector.poll();
    expect(status.data.alarm).toBeUndefined();
    expect(status.errors).toEqual(['Alarms cannot be read: this control (TNC640) does not give its error list over LSV2']);
    await connector.poll();
    // The control said it does not know the request, so Chatter stops asking
    expect(session.readNcErrors).toHaveBeenCalledTimes(1);
  });

  it('still shows an alarm when the program stopped with an error and the error list cannot be read', async () => {
    session.programStatus = 'ERROR';
    const status = await connector.poll();
    expect(status.data).toMatchObject({ alarm: true, alarmText: 'The program stopped with an error', execution: 'STOPPED' });
  });

  it('shows the first message of the error window on an iTNC 530', async () => {
    session.version = { control: 'iTNC530', ncSoftware: '340490 08 SP6', plc: 'PLC' };
    session.ncErrors = [{ errorClass: 1, group: 2, number: 1111, text: 'Door open' }, { errorClass: 1, group: 2, number: 2, text: 'Second' }];
    const status = await connector.poll();
    expect(status.data).toMatchObject({ alarm: true, alarmCode: '1111', alarmText: 'Door open' });
    expect(status.errors).toEqual([]);

    session.ncErrors = [];
    const cleared = await connector.poll();
    expect(cleared.data.alarm).toBe(false);
    expect(cleared.data.alarmCode).toBeUndefined();
  });

  it('maps a held program to feed hold and a finished one to ready', async () => {
    session.programStatus = 'STOPPED';
    expect((await connector.poll()).data.execution).toBe('FEED_HOLD');
    session.programStatus = 'FINISHED';
    const finished = await connector.poll();
    expect(finished.data.execution).toBe('READY');
    expect(isMachineRunning(finished.data)).toBe(false);
  });

  it('counts a part when the program finishes, or goes from STARTED straight to IDLE', async () => {
    await connector.poll();
    session.programStatus = 'FINISHED';
    expect((await connector.poll()).data.partCount).toBe(1);
    // FINISHED for several polls is still one part
    expect((await connector.poll()).data.partCount).toBe(1);
    session.programStatus = 'STARTED';
    await connector.poll();
    session.programStatus = 'IDLE';
    expect((await connector.poll()).data.partCount).toBe(2);
    // An internal stop (CANCELLED) is no part
    session.programStatus = 'STARTED';
    await connector.poll();
    session.programStatus = 'CANCELLED';
    expect((await connector.poll()).data.partCount).toBe(2);
  });

  it('leaves out the values that the control does not offer, and stops asking for them', async () => {
    session.tool = new Lsv2Refused('R_RI', 1, 22);
    session.overrides = new Lsv2Refused('R_RI', 1, 24);
    const status = await connector.poll();
    expect(status.connected).toBe(true);
    expect(status.data.toolNumber).toBeUndefined();
    expect(status.data.feedOverride).toBeUndefined();
    await connector.poll();
    expect(session.readSpindleTool).toHaveBeenCalledTimes(1);
    expect(session.readOverrides).toHaveBeenCalledTimes(1);
  });

  it('reports another refusal of an optional value, and asks again next time', async () => {
    session.stack = new Lsv2Refused('R_RI', 1, 23);
    const status = await connector.poll();
    expect(status.data.program).toBeUndefined();
    expect(status.errors[0]).toContain('Cannot read the program: R_RI: the control answered error 23 (no privilege)');
    await connector.poll();
    expect(session.readProgramStack).toHaveBeenCalledTimes(2);
  });

  it('disconnects when the program status cannot be read, and connects again on the next poll', async () => {
    await connector.poll();
    session.statusError = new Error('R_RI: no answer within 5000 ms');
    const failed = await connector.poll();
    expect(failed.connected).toBe(false);
    expect(failed.errors).toEqual(['Poll failed: R_RI: no answer within 5000 ms']);
    expect(session.closed).toBe(true);

    session = new FakeSession();
    openSession.mockResolvedValue(session);
    const again = await connector.poll();
    expect(again.connected).toBe(true);
    expect(openSession).toHaveBeenCalledTimes(2);
  });

  it('fails the poll when the connection drops during an optional read', async () => {
    session.readSpindleTool.mockImplementation(async () => {
      session.isOpen = false;
      throw new Error('The control closed the connection');
    });
    const status = await connector.poll();
    expect(status.connected).toBe(false);
    expect(status.errors).toEqual(['Poll failed: The control closed the connection']);
  });

  it('shows why it cannot connect, for example a refused DNC login', async () => {
    openSession.mockRejectedValue(new Error('The control (TNC640) refused the DNC login (error 49).'));
    const status = await connector.poll();
    expect(status.connected).toBe(false);
    expect(status.errors).toContain('Connection failed: The control (TNC640) refused the DNC login (error 49).');
  });

  it('gives the snapshot in the shared field names', async () => {
    await connector.poll();
    const snapshot = connector.getDataSnapshot();
    expect(snapshot).toMatchObject({
      machineId: 'tnc1',
      machineType: 'heidenhain',
      connected: true,
      mode: 'AUTOMATIC',
      execution: 'ACTIVE',
      program: 'PART.h',
      toolNumber: 59,
      partCount: 0,
      custom: { programStatus: 'STARTED', currentProgram: 'TOOLCHANGE.h', feedOverride: 100, spindleOverride: 95 },
    });
    expect(snapshot.spindleSpeed).toBeUndefined();
  });

  it('connects on the new port after the port changes', async () => {
    await connector.poll();
    connector.updateLsv2Port(19001);
    expect(session.closed).toBe(true);
    session = new FakeSession();
    openSession.mockResolvedValue(session);
    await connector.poll();
    expect(openSession).toHaveBeenLastCalledWith({ host: '192.168.1.80', port: 19001, timeoutMs: 5000 });
  });
});

describe('HeidenhainConnector with the SSH tunnel', () => {
  let session: FakeSession;
  let openSession: Mock<(options: Lsv2ConnectionOptions) => Promise<Lsv2Session>>;

  beforeEach(() => {
    session = new FakeSession();
    session.hostKey = 'SHA256:first';
    openSession = vi.fn<(options: Lsv2ConnectionOptions) => Promise<Lsv2Session>>(async () => session);
  });

  const tunnelled = (extra = {}) => new HeidenhainConnector({
    id: 'tnc1', name: 'TNC 640', host: '192.168.1.80', sshTunnel: true, sshPrivateKey: 'KEY', ...extra,
  }, openSession);

  it('connects through SSH as "user" on port 22, with the key, by default', async () => {
    await tunnelled().poll();
    expect(openSession).toHaveBeenCalledWith({
      host: '192.168.1.80', port: 19000, timeoutMs: 5000,
      ssh: { port: 22, username: 'user', privateKey: 'KEY', password: undefined, passphrase: undefined, hostKey: undefined },
    });
  });

  it('connects straight over TCP when the tunnel is off', async () => {
    await new HeidenhainConnector({ name: 'T', host: '192.168.1.80', sshPrivateKey: 'KEY' }, openSession).poll();
    expect(openSession.mock.calls[0][0].ssh).toBeUndefined();
  });

  it('trusts the host key of the first connection, tells the poller, and asks for the same key after that', async () => {
    const connector = tunnelled();
    const learned = vi.fn();
    connector.on(SSH_HOST_KEY_LEARNED, learned);

    const status = await connector.poll();
    expect(learned).toHaveBeenCalledWith('SHA256:first');
    expect(status.sshHostKey).toBe('SHA256:first');

    connector.disconnect();
    session = new FakeSession();
    session.hostKey = 'SHA256:first';
    openSession.mockResolvedValue(session);
    await connector.poll();
    expect(openSession.mock.calls[1][0].ssh?.hostKey).toBe('SHA256:first');
    expect(learned).toHaveBeenCalledTimes(1);
  });

  it('forgets the saved host key, so the next connection learns the new one', async () => {
    const connector = tunnelled({ sshHostKey: 'SHA256:old' });
    connector.updateSshSettings({ hostKey: '' });
    await connector.poll();
    expect(openSession.mock.calls[0][0].ssh?.hostKey).toBeUndefined();
    expect(connector.getStatus().sshHostKey).toBe('SHA256:first');
  });

  describe('a connect that ends after a disconnect', () => {
    it('closes the late session and does not learn its host key, for example from the device at the old IP address', async () => {
      const connector = tunnelled();
      const learned = vi.fn();
      connector.on(SSH_HOST_KEY_LEARNED, learned);
      let openNow: (late: Lsv2Session) => void = () => {};
      openSession.mockImplementationOnce(() => new Promise(resolve => { openNow = resolve; }));
      const connecting = connector.connect();
      // The user changes the IP address while the SSH connection to the old address opens
      applyHeidenhainUpdate(connector, { host: '192.168.1.99' });
      openNow(session);

      await expect(connecting).rejects.toThrow('Disconnected while connecting');
      expect(session.closed).toBe(true);
      expect(learned).not.toHaveBeenCalled();
      expect(connector.getStatus()).toMatchObject({ connected: false, sshHostKey: '' });
      expect(connector.checkConnection()).toBe(false);
    });
  });

  describe('a changed host key', () => {
    const changed = (presented = 'SHA256:new') => new SshTunnelError('hostKey', `The SSH host key of the control changed: ${presented}`, presented);

    it('shows the key that the control presents, and trusts nothing', async () => {
      const connector = tunnelled({ sshHostKey: 'SHA256:old' });
      const learned = vi.fn();
      connector.on(SSH_HOST_KEY_LEARNED, learned);
      openSession.mockRejectedValue(changed());

      const status = await connector.poll();

      expect(status).toMatchObject({ connected: false, sshHostKey: 'SHA256:old', sshHostKeyChanged: { presentedHostKey: 'SHA256:new' } });
      expect(learned).not.toHaveBeenCalled();
    });

    it('lets an Admin trust exactly the presented key; then the next connection asks for that key', async () => {
      const connector = tunnelled({ sshHostKey: 'SHA256:old' });
      const learned = vi.fn();
      connector.on(SSH_HOST_KEY_LEARNED, learned);
      openSession.mockRejectedValueOnce(changed());
      await connector.poll();

      expect(connector.trustSshHostKey('SHA256:other')).toBe('stale');
      expect(connector.getStatus().sshHostKey).toBe('SHA256:old');
      expect(connector.trustSshHostKey('SHA256:new')).toBe('trusted');

      expect(learned).toHaveBeenCalledWith('SHA256:new');
      expect(connector.getStatus().sshHostKeyChanged).toBeUndefined();
      session.hostKey = 'SHA256:new';
      await connector.poll();
      expect(openSession.mock.calls.at(-1)![0].ssh?.hostKey).toBe('SHA256:new');
    });

    it('has nothing to trust when the control shows the saved key', async () => {
      const connector = tunnelled({ sshHostKey: 'SHA256:first' });
      await connector.poll();
      expect(connector.trustSshHostKey('SHA256:first')).toBe('nothing-to-trust');
    });

    it('stops showing the presented key after a new address or a forget', async () => {
      const connector = tunnelled({ sshHostKey: 'SHA256:old' });
      openSession.mockRejectedValue(changed());
      await connector.poll();

      applyHeidenhainUpdate(connector, { host: '192.168.1.99' });

      expect(connector.getStatus().sshHostKeyChanged).toBeUndefined();
      expect(connector.trustSshHostKey('SHA256:new')).toBe('nothing-to-trust');
      await connector.poll();
      connector.updateSshSettings({ hostKey: '' });
      expect(connector.getStatus().sshHostKeyChanged).toBeUndefined();
    });

    it('does not show the key of a connect that ends after a disconnect, for example to the old IP address', async () => {
      const connector = tunnelled({ sshHostKey: 'SHA256:old' });
      let failNow: (error: Error) => void = () => {};
      openSession.mockImplementationOnce(() => new Promise((_resolve, reject) => { failNow = reject; }));
      const connecting = connector.connect();
      connector.disconnect();
      failNow(changed());

      await expect(connecting).rejects.toBeInstanceOf(SshTunnelError);
      expect(connector.getStatus().sshHostKeyChanged).toBeUndefined();
    });
  });

  describe('forgetSshHostKey', () => {
    it('tells the poller to save the empty key, and disconnects', async () => {
      const connector = tunnelled({ sshHostKey: 'SHA256:old' });
      const forgotten = vi.fn();
      connector.on(SSH_HOST_KEY_FORGOTTEN, forgotten);
      await connector.poll();

      connector.forgetSshHostKey();

      expect(forgotten).toHaveBeenCalledTimes(1);
      expect(session.closed).toBe(true);
      expect(connector.getStatus()).toMatchObject({ connected: false, sshHostKey: '' });
    });

    it('tells nothing when no host key is saved, but still disconnects', async () => {
      const connector = tunnelled();
      session.hostKey = undefined;
      const forgotten = vi.fn();
      connector.on(SSH_HOST_KEY_FORGOTTEN, forgotten);
      await connector.poll();

      connector.forgetSshHostKey();

      expect(forgotten).not.toHaveBeenCalled();
      expect(session.closed).toBe(true);
      expect(connector.connected).toBe(false);
    });
  });

  it('shows the SSH error and stays disconnected when the tunnel fails', async () => {
    openSession.mockRejectedValue(new Error('The control refused the SSH login of user "user" on 192.168.1.80:22. It accepts: publickey.'));
    const status = await tunnelled().poll();
    expect(status.connected).toBe(false);
    expect(status.errors).toContain('Connection failed: The control refused the SSH login of user "user" on 192.168.1.80:22. It accepts: publickey.');
  });

  it('reconnects through the tunnel when it closed between polls', async () => {
    const connector = tunnelled();
    await connector.poll();
    session.isOpen = false;
    session.statusError = new Error('The SSH tunnel to the control closed');
    expect((await connector.poll()).connected).toBe(false);
    session = new FakeSession();
    openSession.mockResolvedValue(session);
    expect((await connector.poll()).connected).toBe(true);
    expect(openSession).toHaveBeenCalledTimes(2);
  });
});

describe('heidenhainValues', () => {
  it('gives the MTConnect execution of each program status', () => {
    expect(executionOf('STARTED')).toBe('ACTIVE');
    expect(executionOf('STOPPED')).toBe('FEED_HOLD');
    expect(executionOf('INTERRUPTED')).toBe('INTERRUPTED');
    expect(executionOf('ERROR')).toBe('STOPPED');
    expect(executionOf('IDLE')).toBe('READY');
    expect(executionOf(undefined)).toBeUndefined();
  });

  it('finds a normal end of the program', () => {
    expect(programFinished(undefined, 'FINISHED')).toBe(false);
    expect(programFinished('STARTED', 'FINISHED')).toBe(true);
    expect(programFinished('FINISHED', 'FINISHED')).toBe(false);
    expect(programFinished('STARTED', 'IDLE')).toBe(true);
    expect(programFinished('STOPPED', 'IDLE')).toBe(false);
    expect(programFinished('STARTED', 'CANCELLED')).toBe(false);
  });
});
