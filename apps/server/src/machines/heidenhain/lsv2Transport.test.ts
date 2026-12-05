import net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import ssh2 from 'ssh2';
import { openLsv2Session, type Lsv2Session } from './lsv2Client.js';
import { hostKeyFingerprint, openSshTunnel, SshTunnelError, type SshTunnelOptions } from './lsv2Transport.js';
import { serveLsv2, TestSshServer, tnc640, type TestSshServerOptions } from './testSupport.js';

const { utils } = ssh2;
const USER_KEY = utils.generateKeyPairSync('ed25519');
const OTHER_KEY = utils.generateKeyPairSync('ed25519');

let server: TestSshServer | null = null;
let session: Lsv2Session | null = null;

afterEach(async () => {
  session?.close();
  session = null;
  await server?.stop();
  server = null;
});

async function startServer(options: Partial<TestSshServerOptions> = {}): Promise<number> {
  server = new TestSshServer({ user: { username: 'user', publicKey: USER_KEY.public }, answer: tnc640(), ...options });
  return server.start();
}

const keyLogin = (port: number, extra: Partial<SshTunnelOptions> = {}): SshTunnelOptions =>
  ({ port, username: 'user', privateKey: USER_KEY.private, ...extra });

async function tunnelError(promise: Promise<unknown>): Promise<SshTunnelError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(SshTunnelError);
  return error as SshTunnelError;
}

describe('LSV2 through an SSH tunnel', () => {
  it('logs in with a key, forwards to 127.0.0.1:19000 on the control, and runs LSV2 through it', async () => {
    const sshPort = await startServer();
    session = await openLsv2Session({ host: '127.0.0.1', port: 19000, timeoutMs: 3000, ssh: keyLogin(sshPort) });

    expect(session.version.control).toBe('TNC640');
    expect(await session.readProgramStatus()).toBe('STARTED');
    expect(server!.forwardedPorts).toEqual([19000]);
    expect(session.hostKey).toBe(server!.fingerprint);
    expect(session.hostKey).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('logs in with a password', async () => {
    const sshPort = await startServer({ user: { username: 'user', password: 'user' } });
    session = await openLsv2Session({ host: '127.0.0.1', port: 19000, timeoutMs: 3000, ssh: { port: sshPort, username: 'user', password: 'user' } });
    expect(session.isOpen).toBe(true);
  });

  it('takes the saved host key, and refuses a control whose host key changed', async () => {
    const sshPort = await startServer();
    session = await openLsv2Session({
      host: '127.0.0.1', port: 19000, timeoutMs: 3000, ssh: keyLogin(sshPort, { hostKey: server!.fingerprint }),
    });
    session.close();

    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, keyLogin(sshPort, { hostKey: 'SHA256:somethingElse' }), 3000));
    expect(error.failure).toBe('hostKey');
    expect(error.message).toContain('The SSH host key of the control changed');
    expect(error.message).toContain(server!.fingerprint);
    expect(error.message).toContain('trust the new host key on the machine page');
    expect(error.presentedHostKey).toBe(server!.fingerprint);
  });

  it('says that the control accepts only key logins when it has no password login', async () => {
    const sshPort = await startServer();
    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, { port: sshPort, username: 'user', password: 'user' }, 3000));
    expect(error.failure).toBe('auth');
    expect(error.message).toBe('The control refused the SSH login of user "user" on 127.0.0.1:' + sshPort
      + '. It accepts: publickey. The control accepts only key logins: add a private key to the SSH tunnel settings.');
  });

  it('says when the control does not know the key', async () => {
    const sshPort = await startServer();
    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, keyLogin(sshPort, { privateKey: OTHER_KEY.private }), 3000));
    expect(error.failure).toBe('auth');
    expect(error.message).toContain('did not accept the private key: add its public key for user "user" on the control');
  });

  it('says when the private key text cannot be read', async () => {
    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, { port: 22, username: 'user', privateKey: 'not a key' }, 3000));
    expect(error.failure).toBe('key');
    expect(error.message).toContain('The private key cannot be read');
  });

  it('needs a key or a password', async () => {
    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, { port: 22, username: 'user' }, 3000));
    expect(error.message).toBe('The SSH tunnel needs a private key or a password');
  });

  it('says when the control refuses to forward to the LSV2 port', async () => {
    const sshPort = await startServer({ refuseForward: true });
    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, keyLogin(sshPort), 3000));
    expect(error.failure).toBe('forward');
    expect(error.message).toContain('refused to forward the SSH tunnel to its LSV2 port 127.0.0.1:19000');
  });

  it('says when nothing answers on the SSH port', async () => {
    const closed = net.createServer();
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise(resolve => closed.close(resolve));

    const error = await tunnelError(openSshTunnel('127.0.0.1', 19000, keyLogin(port), 3000));
    expect(error.failure).toBe('unreachable');
    expect(error.message).toContain('Cannot reach SSH on 127.0.0.1:');
  });

  it('closes the LSV2 session when the SSH connection drops', async () => {
    const sshPort = await startServer();
    session = await openLsv2Session({ host: '127.0.0.1', port: 19000, timeoutMs: 3000, ssh: keyLogin(sshPort) });
    server!.dropClients();
    await expect(session.readExecMode()).rejects.toThrow();
    expect(session.isOpen).toBe(false);
  });

  it('ends the SSH connection when the LSV2 session is closed', async () => {
    const sshPort = await startServer();
    session = await openLsv2Session({ host: '127.0.0.1', port: 19000, timeoutMs: 3000, ssh: keyLogin(sshPort) });
    expect(server!.connections.size).toBe(1);
    session.close();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(server!.connections.size).toBe(0);
  });

  it('says that LSV2 did not answer through the tunnel, and ends the SSH connection', async () => {
    const sshPort = await startServer({ answer: tnc640({ 'A_LG INSPECT': () => null }) });
    await expect(openLsv2Session({ host: '127.0.0.1', port: 19000, timeoutMs: 300, ssh: keyLogin(sshPort) }))
      .rejects.toThrow('The control did not answer LSV2 through the SSH tunnel (A_LG: no answer within 300 ms). '
        + 'The control may wait for someone to allow the connection: click "Allow always" in the window on the control screen. '
        + 'Or another client holds the session.');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(server!.connections.size).toBe(0);
  });
});

describe('a control that takes TCP on 19000 but never answers LSV2', () => {
  it('suggests the approval window on the control screen, and the SSH tunnel', async () => {
    const silent = net.createServer(socket => serveLsv2(socket, () => null));
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
    const port = (silent.address() as net.AddressInfo).port;
    try {
      await expect(openLsv2Session({ host: '127.0.0.1', port, timeoutMs: 200 }))
        .rejects.toThrow('The control did not answer LSV2 (A_LG: no answer within 200 ms). '
          + 'The control may wait for someone to allow the connection: click "Allow always" in the window on the control screen. '
          + 'Or it needs LSV2 through SSH (turn on the SSH tunnel), or another client holds the session.');
    } finally {
      await new Promise(resolve => silent.close(resolve));
    }
  });
});

describe('hostKeyFingerprint', () => {
  it('gives the OpenSSH SHA256 form, without base64 padding', () => {
    expect(hostKeyFingerprint(Buffer.from('abc'))).toBe('SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0');
  });
});
