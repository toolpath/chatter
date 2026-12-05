import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockAccess = vi.fn();
vi.mock('basic-ftp', () => ({
  Client: vi.fn(function () { return { access: mockAccess, list: vi.fn().mockResolvedValue([]), close: vi.fn(), ftp: {} }; }),
}));

import { BrotherConnector } from '../machines/brother/BrotherConnector.js';
import { FanucConnector } from '../machines/fanuc/FanucConnector.js';
import { HaasConnector } from '../machines/haas/HaasConnector.js';
import { MTConnectConnector } from '../machines/mtconnect/MTConnectConnector.js';
import { SiemensConnector } from '../machines/siemens/SiemensConnector.js';
import { HeidenhainConnector, SSH_HOST_KEY_FORGOTTEN } from '../machines/heidenhain/HeidenhainConnector.js';
import type { BaseMachineConnector } from '../machines/BaseMachineConnector.js';
import {
  applyBrotherUpdate, applyFanucUpdate, applyHaasUpdate, applyHeidenhainUpdate, applyMTConnectUpdate, applySiemensUpdate,
  newHeidenhainMachine, newSiemensMachine, normalizePrivateKey, toHeidenhainUpdate, toSiemensUpdate,
} from './machineSettings.js';

const HOST = '192.168.1.50';

/** The login that the next FTP transfer uses */
async function ftpLoginOf(connector: BaseMachineConnector) {
  mockAccess.mockClear();
  await connector.listFiles('/');
  const { host, port, user, password } = mockAccess.mock.calls[0][0];
  return { host, port, user, password };
}

const MACHINE_TYPES = [
  { type: 'brother', create: () => new BrotherConnector({ name: 'B', host: HOST }), apply: applyBrotherUpdate },
  { type: 'haas', create: () => new HaasConnector({ name: 'H', host: HOST }), apply: applyHaasUpdate },
  { type: 'mtconnect', create: () => new MTConnectConnector({ name: 'M', host: HOST }), apply: applyMTConnectUpdate },
  { type: 'fanuc', create: () => new FanucConnector({ name: 'F', host: HOST }), apply: applyFanucUpdate },
  { type: 'siemens', create: () => new SiemensConnector({ name: 'S', host: HOST }), apply: applySiemensUpdate },
  { type: 'heidenhain', create: () => new HeidenhainConnector({ name: 'T', host: HOST }), apply: applyHeidenhainUpdate },
] as const;

describe.each(MACHINE_TYPES)('an FTP login update of a $type machine', ({ create, apply }) => {
  let connector: BaseMachineConnector;
  const applyUpdate = (updates: object) => (apply as (c: BaseMachineConnector, u: object) => void)(connector, updates);

  beforeEach(() => {
    connector = create();
  });

  it('reaches the FTP client at once, with no restart', async () => {
    applyUpdate({ host: '192.168.1.60', ftpPort: 2121, ftpUser: 'operator', ftpPassword: 'secret' });

    expect(await ftpLoginOf(connector)).toEqual({ host: '192.168.1.60', port: 2121, user: 'operator', password: 'secret' });
  });

  it('keeps the saved password when the update has no password', async () => {
    applyUpdate({ ftpPassword: 'secret' });
    applyUpdate({ name: 'New name' });

    expect((await ftpLoginOf(connector)).password).toBe('secret');
  });

  it('removes the saved password when the update has an empty password', async () => {
    applyUpdate({ ftpPassword: 'secret' });
    applyUpdate({ ftpPassword: '' });

    expect((await ftpLoginOf(connector)).password).toBe('');
  });

  it('uses "anonymous" when the username is made empty', async () => {
    applyUpdate({ ftpUser: '' });

    expect((await ftpLoginOf(connector)).user).toBe('anonymous');
  });

  it('gives only whether a password is saved in the status, never the password', () => {
    expect(connector.getStatus()).toMatchObject({ hasFtpPassword: false });

    applyUpdate({ ftpPassword: 'secret' });
    const status = connector.getStatus();

    expect(status).toMatchObject({ hasFtpPassword: true });
    expect(JSON.stringify(status)).not.toContain('secret');
  });
});

describe('HEIDENHAIN settings', () => {
  it('fills in the LSV2 port and the FTP defaults of a new machine', () => {
    expect(newHeidenhainMachine({ id: 'h1', name: 'T', host: HOST })).toEqual({
      id: 'h1', name: 'T', host: HOST, lsv2Port: 19000, ftpPort: 21, ftpUser: 'anonymous', ftpPassword: '',
      sshTunnel: false, sshPort: 22, sshUser: 'user', sshPassword: '', sshPrivateKey: '', sshPassphrase: '', sshHostKey: '',
    });
  });

  it('never takes a host key from an add request: the connector learns it from the control', () => {
    expect(newHeidenhainMachine({ name: 'T', host: HOST, sshHostKey: 'SHA256:fake' }).sshHostKey).toBe('');
  });

  it('cleans up a pasted private key', () => {
    expect(normalizePrivateKey('  -----BEGIN KEY-----\r\nabc\r\n-----END KEY-----')).toBe('-----BEGIN KEY-----\nabc\n-----END KEY-----\n');
    expect(normalizePrivateKey('')).toBe('');
  });

  it('lets a request only forget the host key, and gives an empty SSH user the TNC default', () => {
    expect(toHeidenhainUpdate({ sshHostKey: 'SHA256:fake' as '' }).sshHostKey).toBeUndefined();
    expect(toHeidenhainUpdate({ sshHostKey: '' }).sshHostKey).toBe('');
    expect(toHeidenhainUpdate({ sshUser: ' ' }).sshUser).toBe('user');
  });

  it('connects again with new SSH settings, and keeps the secrets out of the status', () => {
    const connector = new HeidenhainConnector({ name: 'T', host: HOST });
    connector.connected = true;
    applyHeidenhainUpdate(connector, { sshTunnel: true, sshPrivateKey: 'SECRET KEY', sshPassword: 'SECRET PW', sshPassphrase: 'SECRET PP' });
    expect(connector.connected).toBe(false);
    const status = connector.getStatus();
    expect(status).toMatchObject({ sshTunnel: true, hasSshPrivateKey: true, hasSshPassword: true, hasSshPassphrase: true });
    expect(JSON.stringify(status)).not.toContain('SECRET');

    applyHeidenhainUpdate(connector, { sshPassword: '' });
    expect(connector.getStatus().hasSshPassword).toBe(false);
    expect(connector.getStatus().hasSshPrivateKey).toBe(true);
  });

  it('takes only the HEIDENHAIN fields of an update', () => {
    const update = toHeidenhainUpdate({ lsv2Port: 19001, opcuaPort: 4840, focasPort: 8193, name: 'T' });
    expect(update).toMatchObject({ lsv2Port: 19001, name: 'T' });
    expect(update).not.toHaveProperty('opcuaPort');
    expect(update).not.toHaveProperty('focasPort');
  });

  describe('the saved SSH host key of the control', () => {
    const HOST_KEY = 'SHA256:saved';
    let connector: HeidenhainConnector;
    let forgotten: number;

    beforeEach(() => {
      connector = new HeidenhainConnector({ name: 'T', host: HOST, sshTunnel: true, sshPort: 22, sshHostKey: HOST_KEY });
      forgotten = 0;
      connector.on(SSH_HOST_KEY_FORGOTTEN, () => forgotten++);
    });

    it('is forgotten when the IP address changes, because a different device can answer there', () => {
      applyHeidenhainUpdate(connector, { host: '192.168.1.99' });
      expect(connector.getStatus().sshHostKey).toBe('');
      expect(forgotten).toBe(1);
    });

    it('is forgotten when the SSH port changes', () => {
      applyHeidenhainUpdate(connector, { sshPort: 2222 });
      expect(connector.getStatus().sshHostKey).toBe('');
      expect(forgotten).toBe(1);
    });

    it('stays when the address comes back the same, or when other settings change', () => {
      applyHeidenhainUpdate(connector, {
        host: HOST, sshPort: 22, name: 'Renamed', sshUser: 'operator', sshPassword: 'p', lsv2Port: 19001, ftpPort: 2121,
      });
      expect(connector.getStatus().sshHostKey).toBe(HOST_KEY);
      expect(forgotten).toBe(0);
    });
  });

  it('connects again on a new port', () => {
    const connector = new HeidenhainConnector({ name: 'T', host: HOST });
    connector.connected = true;
    applyHeidenhainUpdate(connector, { lsv2Port: 19001 });
    expect(connector.lsv2Port).toBe(19001);
    expect(connector.connected).toBe(false);
  });
});

describe('Siemens settings', () => {
  it('fills in the defaults of a new machine: port 4840, anonymous, no security', () => {
    expect(newSiemensMachine({ id: 's1', name: 'S', host: HOST })).toEqual({
      id: 's1', name: 'S', host: HOST, opcuaPort: 4840, opcuaUser: '', opcuaPassword: '', opcuaSecurity: 'none',
      ftpPort: 21, ftpUser: 'anonymous', ftpPassword: '', macros: [],
    });
  });

  it('takes only the Siemens fields of an update, with the user trimmed', () => {
    expect(toSiemensUpdate({ opcuaUser: ' OpcUaClient ', opcuaSecurity: 'signAndEncrypt', focasPort: 8193, dataPort: 1 }))
      .toEqual(expect.objectContaining({ opcuaUser: 'OpcUaClient', opcuaSecurity: 'signAndEncrypt' }));
    expect(toSiemensUpdate({ focasPort: 8193 })).not.toHaveProperty('focasPort', 8193);
  });

  it('keeps the saved OPC UA password when the update has none, and removes it with an empty one', () => {
    const connector = new SiemensConnector({ name: 'S', host: HOST, opcuaUser: 'u', opcuaPassword: 'secret' });
    applySiemensUpdate(connector, { name: 'Renamed' });
    expect(connector.getStatus().hasOpcuaPassword).toBe(true);

    applySiemensUpdate(connector, { opcuaPassword: '' });
    expect(connector.getStatus().hasOpcuaPassword).toBe(false);
  });

  describe('the trusted certificate of the control', () => {
    const THUMBPRINT = 'c'.repeat(64);
    let connector: SiemensConnector;
    let saved: (string | null)[];

    beforeEach(() => {
      connector = new SiemensConnector({ name: 'S', host: HOST, opcuaPort: 4840, opcuaServerThumbprint: THUMBPRINT });
      saved = [];
      connector.onTrustedThumbprintChange = thumbprint => saved.push(thumbprint);
    });

    it('is forgotten when the IP address changes, because a different device can answer there', () => {
      applySiemensUpdate(connector, { host: '192.168.1.99' });
      expect(connector.getStatus().opcuaServerThumbprint).toBeNull();
      expect(saved).toEqual([null]);
    });

    it('is forgotten when the OPC UA port changes', () => {
      applySiemensUpdate(connector, { opcuaPort: 4841 });
      expect(connector.getStatus().opcuaServerThumbprint).toBeNull();
    });

    it('stays when the address comes back the same, or when other settings change', () => {
      applySiemensUpdate(connector, {
        host: HOST, opcuaPort: 4840, name: 'Renamed', opcuaUser: 'u', opcuaPassword: 'p', opcuaSecurity: 'signAndEncrypt', ftpPort: 2121,
      });
      expect(connector.getStatus().opcuaServerThumbprint).toBe(THUMBPRINT);
      expect(saved).toEqual([]);
    });
  });

  it('applies new OPC UA settings to the connector', () => {
    const connector = new SiemensConnector({ name: 'S', host: HOST });
    applySiemensUpdate(connector, { opcuaPort: 4841, opcuaUser: 'u', opcuaSecurity: 'signAndEncrypt' });
    expect(connector.getStatus()).toMatchObject({ opcuaPort: 4841, opcuaUser: 'u', opcuaSecurity: 'signAndEncrypt' });
  });
});
