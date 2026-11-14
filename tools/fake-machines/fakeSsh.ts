import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import ssh2 from 'ssh2';
import type { AuthContext, ParsedKey } from 'ssh2';

/**
 * The SSH server of a fake HEIDENHAIN control (npm run fake-machines -- --ssh).
 * Like a TNC with newer software, the control then answers LSV2 only through SSH: Chatter logs in as "user"
 * (password "user", or the fake's private key) and forwards a channel to 127.0.0.1:<LSV2 port>.
 *
 * ssh2 comes from the root node_modules (the server depends on it). It is a CommonJS package,
 * so Node gives its exports only as the default import.
 */
const { Server, utils } = ssh2;

/** Git ignores this folder. Delete it to get new keys (the host key then changes, and Chatter refuses it). */
export const KEYS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '.fake-ssh');

export const FAKE_SSH_USER = 'user';
export const FAKE_SSH_PASSWORD = 'user';

export interface FakeSshKeys {
  /** The host key of every fake control (private, OpenSSH text) */
  hostKey: string;
  /** The private key file that Chatter may log in with: paste it in the machine settings */
  clientKeyFile: string;
  /** The public key that the fake controls accept */
  clientPublicKey: string;
}

/** The keys from KEYS_DIR, made the first time, so the host key stays the same between starts */
export function loadOrCreateKeys(dir = KEYS_DIR): FakeSshKeys {
  const hostKeyFile = path.join(dir, 'host_ed25519');
  const clientKeyFile = path.join(dir, 'id_ed25519');
  const clientPublicFile = `${clientKeyFile}.pub`;
  if (!existsSync(hostKeyFile) || !existsSync(clientKeyFile) || !existsSync(clientPublicFile)) {
    mkdirSync(dir, { recursive: true });
    const host = utils.generateKeyPairSync('ed25519');
    const client = utils.generateKeyPairSync('ed25519', { comment: 'chatter-fake-machines' });
    writeFileSync(hostKeyFile, host.private, { mode: 0o600 });
    writeFileSync(clientKeyFile, client.private, { mode: 0o600 });
    writeFileSync(clientPublicFile, `${client.public}\n`);
  }
  return {
    hostKey: readFileSync(hostKeyFile, 'utf8'),
    clientKeyFile,
    clientPublicKey: readFileSync(clientPublicFile, 'utf8').trim(),
  };
}

function authenticate(context: AuthContext, publicKey: ParsedKey): void {
  const methods: ('publickey' | 'password')[] = ['publickey', 'password'];
  if (context.username !== FAKE_SSH_USER) return context.reject(methods);
  if (context.method === 'password' && context.password === FAKE_SSH_PASSWORD) return context.accept();
  if (context.method === 'publickey' && context.key.algo === publicKey.type && context.key.data.equals(publicKey.getPublicSSH())) {
    if (!context.signature) return context.accept();
    if (publicKey.verify(context.blob!, context.signature, context.hashAlgo) === true) return context.accept();
  }
  context.reject(methods);
}

/**
 * An SSH server that forwards 127.0.0.1:<lsv2Port> to the fake control's own LSV2 server.
 * `target()` gives the port that LSV2 server listens on now.
 */
export function startFakeSshServer(keys: FakeSshKeys, host: string, port: number, lsv2Port: number, target: () => number | null): net.Server {
  const publicKey = utils.parseKey(keys.clientPublicKey) as ParsedKey;
  const server = new Server({ hostKeys: [keys.hostKey] }, client => {
    client.on('authentication', context => authenticate(context, publicKey));
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        const targetPort = target();
        if (info.destIP !== '127.0.0.1' || info.destPort !== lsv2Port || targetPort === null) return reject();
        const channel = accept();
        const socket = net.connect(targetPort, '127.0.0.1');
        channel.pipe(socket).pipe(channel);
        const close = () => { socket.destroy(); channel.destroy(); };
        socket.on('error', close);
        channel.on('error', close);
        channel.on('close', close);
      });
    });
    client.on('error', () => undefined);
  });
  server.listen(port, host);
  return server;
}
