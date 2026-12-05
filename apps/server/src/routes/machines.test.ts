import Database from 'better-sqlite3';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggedInAuth } from '../auth/testSupport.js';
import type { Auth } from '../auth/Auth.js';
import type { UserAccounts } from '../auth/userAccounts.js';
import { captureLog } from '../logging/testSupport.js';
import { Focas } from '../machines/fanuc/focas.js';
import { SSH_HOST_KEY_LEARNED, type HeidenhainConnector } from '../machines/heidenhain/HeidenhainConnector.js';
import { HardwarePoller } from '../polling/poller.js';
import { applySchema } from '../storage/schema.js';
import type { AddMachineRequest } from '../types/index.js';
import { errorOf, testApp } from './testSupport.js';

const HOST = '192.168.1.50';
const NEW_HOST = '192.168.1.99';
const SAVED_PASSWORD = 'saved-secret';
const NEW_PASSWORD = 'new-secret';

interface SavedRow {
  name: string;
  host: string;
  ftp_port: number;
  ftp_user: string;
  ftp_password: string;
  opcua_port?: number;
  opcua_password?: string;
  ssh_port?: number;
  ssh_password?: string;
  ssh_private_key?: string;
  ssh_passphrase?: string;
}

// F-10: a saved password must not go to an address that the user typed wrong
describe('PUT /api/machine/:id and the saved passwords', () => {
  let auth: Auth;
  let accounts: UserAccounts;
  let cookie: string;
  let db: Database.Database;
  let poller: HardwarePoller;

  beforeAll(async () => {
    ({ auth, accounts, cookie } = await loggedInAuth());
  });

  beforeEach(() => {
    db = new Database(':memory:');
    applySchema(db);
    poller = new HardwarePoller(db);
    // The FANUC library is not in the repo. These tests never connect, so the library is not loaded.
    vi.spyOn(Focas, 'isAvailable').mockReturnValue(true);
  });

  async function addMachine(request: AddMachineRequest): Promise<string> {
    return (await poller.addMachine(request)).id;
  }

  const update = (id: string, body: object) => testApp({ auth, accounts, poller }).request(`/api/machine/${id}`, {
    method: 'PUT',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const savedRow = (type: string, id: string) =>
    db.prepare(`SELECT * FROM ${type}_machines WHERE id = ?`).get(id) as SavedRow;

  describe.each(['brother', 'haas', 'mtconnect', 'fanuc', 'siemens', 'heidenhain'] as const)('a %s machine with a saved FTP password', type => {
    let id: string;

    beforeEach(async () => {
      // A Siemens machine has a second password, for OPC UA
      const opcua = type === 'siemens' ? { opcuaPassword: SAVED_PASSWORD } : {};
      id = await addMachine({ type, name: 'Mill', host: HOST, ftpPassword: SAVED_PASSWORD, ...opcua });
    });

    // The web form fills from the status and sends each field back. An empty password box is not sent.
    it('keeps the passwords when the status comes back with no change', async () => {
      const status = poller.getConnector(id)?.getStatus();

      const res = await update(id, { ...status, name: 'Renamed' });

      expect(res.status).toBe(200);
      expect(savedRow(type, id)).toMatchObject({ name: 'Renamed', host: HOST, ftp_password: SAVED_PASSWORD });
      expect(poller.getConnector(id)).toMatchObject({ name: 'Renamed', host: HOST, ftpPassword: SAVED_PASSWORD });
      if (type === 'siemens') expect(savedRow(type, id)).toMatchObject({ opcua_password: SAVED_PASSWORD });
    });

    it('keeps the password when the IP address comes with spaces around it', async () => {
      const res = await update(id, { host: ` ${HOST} ` });

      expect(res.status).toBe(200);
      expect(savedRow(type, id)).toMatchObject({ host: HOST, ftp_password: SAVED_PASSWORD });
    });

    it('refuses a new IP address with no password, and saves nothing', async () => {
      const res = await update(id, { name: 'Renamed', host: NEW_HOST });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(/^Type the FTP password (again|and the OPC UA password again)\. /);
      expect(savedRow(type, id)).toMatchObject({ name: 'Mill', host: HOST, ftp_password: SAVED_PASSWORD });
      expect(poller.getConnector(id)).toMatchObject({ name: 'Mill', host: HOST, ftpPassword: SAVED_PASSWORD });
    });
  });

  describe('a Brother machine with a saved FTP password', () => {
    let id: string;

    beforeEach(async () => {
      id = await addMachine({ type: 'brother', name: 'Speedio', host: HOST, ftpPort: 21, ftpPassword: SAVED_PASSWORD });
    });

    // The web form sends each field, also the fields that did not change, and leaves out an empty password box
    const webForm = { name: 'Speedio', host: HOST, dataPort: 10000, ftpPort: 21, ftpUser: 'anonymous', macros: [] };

    it('keeps the password when the address does not change', async () => {
      const res = await update(id, { ...webForm, name: 'Speedio 2' });

      expect(res.status).toBe(200);
      expect(savedRow('brother', id)).toMatchObject({ name: 'Speedio 2', host: HOST, ftp_password: SAVED_PASSWORD });
      expect(poller.getConnector(id)?.ftpPassword).toBe(SAVED_PASSWORD);
    });

    it('keeps the password when only the FTP username changes, because the password goes to the same machine', async () => {
      const res = await update(id, { ...webForm, ftpUser: 'operator' });

      expect(res.status).toBe(200);
      expect(savedRow('brother', id)).toMatchObject({ ftp_user: 'operator', ftp_password: SAVED_PASSWORD });
    });

    it('saves a new IP address with the new password that comes with it', async () => {
      const res = await update(id, { ...webForm, host: NEW_HOST, ftpPassword: NEW_PASSWORD });

      expect(res.status).toBe(200);
      expect(savedRow('brother', id)).toMatchObject({ host: NEW_HOST, ftp_password: NEW_PASSWORD });
      expect(poller.getConnector(id)).toMatchObject({ host: NEW_HOST, ftpPassword: NEW_PASSWORD });
    });

    it('refuses a new FTP port with no password, and saves nothing', async () => {
      const res = await update(id, { ...webForm, ftpPort: 2121 });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(/^Type the FTP password again/);
      expect(savedRow('brother', id)).toMatchObject({ ftp_port: 21, ftp_password: SAVED_PASSWORD });
      expect(poller.getConnector(id)?.ftpPort).toBe(21);
    });

    it('removes the password with a new IP address when the password is empty', async () => {
      const res = await update(id, { ...webForm, host: NEW_HOST, ftpPassword: '' });

      expect(res.status).toBe(200);
      expect(savedRow('brother', id)).toMatchObject({ host: NEW_HOST, ftp_password: '' });
      expect(poller.getConnector(id)?.ftpPassword).toBe('');
    });
  });

  it('changes the IP address and the FTP port of a machine with no saved password', async () => {
    const id = await addMachine({ type: 'brother', name: 'Speedio', host: HOST });

    const res = await update(id, { host: NEW_HOST, ftpPort: 2121 });

    expect(res.status).toBe(200);
    expect(savedRow('brother', id)).toMatchObject({ host: NEW_HOST, ftp_port: 2121, ftp_password: '' });
  });

  describe('a Siemens machine', () => {
    const SINUMERIK = { type: 'siemens', name: 'Sinumerik', host: HOST, opcuaPort: 4840, opcuaUser: 'OpcUaClient' } as const;

    it('refuses a new OPC UA port with no OPC UA password, and saves nothing', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD });

      const res = await update(id, { opcuaPort: 4841 });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(/^Type the OPC UA password again/);
      expect(savedRow('siemens', id)).toMatchObject({ opcua_port: 4840, opcua_password: SAVED_PASSWORD });
      expect(poller.getConnector(id)).toMatchObject({ opcuaPort: 4840 });
    });

    it('saves a new OPC UA port with the new OPC UA password', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD });

      const res = await update(id, { opcuaPort: 4841, opcuaPassword: NEW_PASSWORD });

      expect(res.status).toBe(200);
      expect(savedRow('siemens', id)).toMatchObject({ opcua_port: 4841, opcua_password: NEW_PASSWORD });
    });

    it('changes the FTP port when only the OPC UA password is saved, because that password does not go to the FTP port', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD });

      const res = await update(id, { ftpPort: 2121 });

      expect(res.status).toBe(200);
      expect(savedRow('siemens', id)).toMatchObject({ ftp_port: 2121, opcua_password: SAVED_PASSWORD });
    });

    it('asks for each saved password that a new IP address would move, and saves nothing', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD, ftpPassword: SAVED_PASSWORD });

      const res = await update(id, { host: NEW_HOST, ftpPassword: NEW_PASSWORD });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(/^Type the OPC UA password again/);
      expect(savedRow('siemens', id)).toMatchObject({ host: HOST, ftp_password: SAVED_PASSWORD, opcua_password: SAVED_PASSWORD });
      expect(poller.getConnector(id)).toMatchObject({ host: HOST, ftpPassword: SAVED_PASSWORD });
    });

    it('asks for the two passwords in one message when both are missing', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD, ftpPassword: SAVED_PASSWORD });

      const res = await update(id, { host: NEW_HOST });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe('Type the FTP password and the OPC UA password again. '
        + 'You changed the IP address or a port. Chatter does not send a saved password to a new address. '
        + 'To use no password, click Remove password.');
      expect(poller.getConnector(id)).toMatchObject({ host: HOST });
    });

    it('saves a new IP address when each saved password comes again or is removed', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD, ftpPassword: SAVED_PASSWORD });

      const res = await update(id, { host: NEW_HOST, ftpPassword: '', opcuaPassword: NEW_PASSWORD });

      expect(res.status).toBe(200);
      expect(savedRow('siemens', id)).toMatchObject({ host: NEW_HOST, ftp_password: '', opcua_password: NEW_PASSWORD });
    });

    it('saves a new IP address when the OPC UA password is removed', async () => {
      const id = await addMachine({ ...SINUMERIK, opcuaPassword: SAVED_PASSWORD });

      const res = await update(id, { host: NEW_HOST, opcuaPassword: '' });

      expect(res.status).toBe(200);
      expect(savedRow('siemens', id)).toMatchObject({ host: NEW_HOST, opcua_password: '' });
      expect(poller.getConnector(id)).toMatchObject({ host: NEW_HOST, hasOpcuaPassword: false });
    });

    it('changes the IP address and the OPC UA port when only the FTP password is saved and comes again', async () => {
      const id = await addMachine({ ...SINUMERIK, ftpPassword: SAVED_PASSWORD });

      const res = await update(id, { host: NEW_HOST, opcuaPort: 4841, ftpPassword: SAVED_PASSWORD });

      expect(res.status).toBe(200);
      expect(savedRow('siemens', id)).toMatchObject({ host: NEW_HOST, opcua_port: 4841, ftp_password: SAVED_PASSWORD, opcua_password: '' });
    });

    it('changes the IP address and the OPC UA port when no password is saved', async () => {
      const id = await addMachine(SINUMERIK);

      const res = await update(id, { host: NEW_HOST, opcuaPort: 4841 });

      expect(res.status).toBe(200);
      expect(savedRow('siemens', id)).toMatchObject({ host: NEW_HOST, opcua_port: 4841, ftp_password: '', opcua_password: '' });
    });
  });

  describe('a HEIDENHAIN machine with saved SSH secrets', () => {
    const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nsaved\n-----END OPENSSH PRIVATE KEY-----\n';
    const NEW_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nnew\n-----END OPENSSH PRIVATE KEY-----\n';
    const TNC = { type: 'heidenhain', name: 'TNC 640', host: HOST, sshTunnel: true, sshPort: 22 } as const;
    const ALL_SECRETS = { sshPassword: SAVED_PASSWORD, sshPrivateKey: KEY, sshPassphrase: SAVED_PASSWORD };
    const sshStatus = (id: string) => poller.getConnector(id)?.getStatus();
    const savedHostKey = (id: string) => db.prepare('SELECT ssh_host_key FROM heidenhain_machines WHERE id = ?').get(id);
    /** What the first SSH connection does: the connector keeps the host key, and the poller saves it */
    const learnHostKey = (id: string, hostKey: string) => {
      const connector = poller.getConnector(id) as HeidenhainConnector;
      connector.updateSshSettings({ hostKey });
      connector.emit(SSH_HOST_KEY_LEARNED, hostKey);
    };

    it('refuses a new IP address with no SSH secrets, names each one, and saves nothing', async () => {
      const id = await addMachine({ ...TNC, ...ALL_SECRETS });

      const res = await update(id, { host: NEW_HOST });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe('Type the SSH password and the SSH private key and the SSH key passphrase again. '
        + 'You changed the IP address or a port. Chatter does not send a saved password, key or passphrase to a new address. '
        + 'To use no password, key or passphrase, click Remove password, Remove key or Remove passphrase.');
      expect(savedRow('heidenhain', id)).toMatchObject({
        host: HOST, ssh_password: SAVED_PASSWORD, ssh_private_key: KEY, ssh_passphrase: SAVED_PASSWORD,
      });
      expect(poller.getConnector(id)).toMatchObject({ host: HOST });
    });

    it('refuses a new SSH port with no SSH secrets, names each one, and saves nothing', async () => {
      const id = await addMachine({ ...TNC, ...ALL_SECRETS });

      const res = await update(id, { sshPort: 2222 });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe('Type the SSH password and the SSH private key and the SSH key passphrase again. '
        + 'You changed the IP address or a port. Chatter does not send a saved password, key or passphrase to a new address. '
        + 'To use no password, key or passphrase, click Remove password, Remove key or Remove passphrase.');
      expect(savedRow('heidenhain', id)).toMatchObject({
        ssh_port: 22, ssh_password: SAVED_PASSWORD, ssh_private_key: KEY, ssh_passphrase: SAVED_PASSWORD,
      });
      expect(sshStatus(id)).toMatchObject({ sshPort: 22 });
    });

    it('refuses a new IP address when only the private key comes again, and the passphrase stays behind', async () => {
      const id = await addMachine({ ...TNC, sshPrivateKey: KEY, sshPassphrase: SAVED_PASSWORD });

      const res = await update(id, { host: NEW_HOST, sshPrivateKey: NEW_KEY });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe('Type the SSH key passphrase again. '
        + 'You changed the IP address or a port. Chatter does not send a saved passphrase to a new address. '
        + 'To use no passphrase, click Remove passphrase.');
      expect(savedRow('heidenhain', id)).toMatchObject({ host: HOST, ssh_private_key: KEY });
    });

    it('names the FTP password and the SSH key, and both Remove buttons, when both are saved', async () => {
      const id = await addMachine({ ...TNC, ftpPassword: SAVED_PASSWORD, sshPrivateKey: KEY });

      const res = await update(id, { host: NEW_HOST });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe('Type the FTP password and the SSH private key again. '
        + 'You changed the IP address or a port. Chatter does not send a saved password or key to a new address. '
        + 'To use no password or key, click Remove password or Remove key.');
    });

    it('saves a new IP address and SSH port when each saved SSH secret comes again or is removed', async () => {
      const id = await addMachine({ ...TNC, ...ALL_SECRETS });

      const res = await update(id, { host: NEW_HOST, sshPort: 2222, sshPassword: '', sshPrivateKey: NEW_KEY, sshPassphrase: NEW_PASSWORD });

      expect(res.status).toBe(200);
      expect(savedRow('heidenhain', id)).toMatchObject({
        host: NEW_HOST, ssh_port: 2222, ssh_password: '', ssh_private_key: NEW_KEY, ssh_passphrase: NEW_PASSWORD,
      });
      expect(sshStatus(id)).toMatchObject({ host: NEW_HOST, sshPort: 2222, hasSshPassword: false, hasSshPrivateKey: true });
    });

    it('keeps the SSH secrets after a change of the SSH user, the LSV2 port or the FTP port, because they go to the same SSH server', async () => {
      const id = await addMachine({ ...TNC, ...ALL_SECRETS });

      const res = await update(id, { sshUser: 'operator', lsv2Port: 19001, ftpPort: 2121, sshTunnel: false });

      expect(res.status).toBe(200);
      expect(savedRow('heidenhain', id)).toMatchObject({ ssh_password: SAVED_PASSWORD, ssh_private_key: KEY, ssh_passphrase: SAVED_PASSWORD });
    });

    it.each([
      ['the tunnel is off', false, { host: NEW_HOST }],
      ['the tunnel is off and the update says so again', false, { host: NEW_HOST, sshTunnel: false }],
      ['the same update turns the tunnel off', true, { host: NEW_HOST, sshTunnel: false }],
    ])('refuses a new IP address also when %s, because a later tunnel would send the saved secret there', async (_case, sshTunnel, body) => {
      const id = await addMachine({ ...TNC, sshTunnel, sshPassword: SAVED_PASSWORD });

      const res = await update(id, body);

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(/^Type the SSH password again\. /);
      expect(savedRow('heidenhain', id)).toMatchObject({ host: HOST, ssh_tunnel: sshTunnel ? 1 : 0, ssh_password: SAVED_PASSWORD });
    });

    it('keeps the saved SSH host key when it refuses the save', async () => {
      const id = await addMachine({ ...TNC, sshPassword: SAVED_PASSWORD });
      learnHostKey(id, 'SHA256:saved');

      const res = await update(id, { host: NEW_HOST });

      expect(res.status).toBe(400);
      expect(savedHostKey(id)).toEqual({ ssh_host_key: 'SHA256:saved' });
      expect(sshStatus(id)).toMatchObject({ host: HOST, sshHostKey: 'SHA256:saved' });
    });

    it('forgets the saved SSH host key with a new IP address, also in the database, as it forgets a Siemens certificate', async () => {
      const id = await addMachine(TNC);
      learnHostKey(id, 'SHA256:saved');
      expect(savedHostKey(id)).toEqual({ ssh_host_key: 'SHA256:saved' });

      const res = await update(id, { host: NEW_HOST });

      expect(res.status).toBe(200);
      expect(savedHostKey(id)).toEqual({ ssh_host_key: '' });
      expect(sshStatus(id)).toMatchObject({ sshHostKey: '' });
    });

    it('logs the forgotten host key, and a restart of Chatter does not bring it back', async () => {
      const id = await addMachine(TNC);
      learnHostKey(id, 'SHA256:saved');
      const log = captureLog();
      try {
        expect((await update(id, { sshPort: 2222 })).status).toBe(200);
        expect(log.text('info')).toContain('Forgot the SSH host key of the control');
        expect(log.text('info')).toContain(id);
      } finally {
        log.restore();
      }

      poller.stop();
      poller = new HardwarePoller(db);
      await poller.loadFromDatabase();
      expect(sshStatus(id)).toMatchObject({ sshPort: 2222, sshHostKey: '' });
    });

    it('changes the IP address and the SSH port when no SSH secret is saved', async () => {
      const id = await addMachine(TNC);

      const res = await update(id, { host: NEW_HOST, sshPort: 2222 });

      expect(res.status).toBe(200);
      expect(savedRow('heidenhain', id)).toMatchObject({ host: NEW_HOST, ssh_port: 2222 });
    });
  });
});
