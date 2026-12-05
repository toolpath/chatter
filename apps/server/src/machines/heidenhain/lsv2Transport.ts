import { createHash } from 'crypto';
import net from 'net';
import type { Duplex } from 'stream';
import ssh2 from 'ssh2';
import type { AuthenticationType, AuthHandlerMiddleware, ConnectConfig } from 'ssh2';

// ssh2 is a CommonJS package: Node gives its exports only as the default import
const { Client, utils } = ssh2;

/**
 * How Chatter reaches the LSV2 port of a control: straight over TCP, or through an SSH tunnel.
 * Newer TNC software can take LSV2 only through SSH: the control accepts TCP on port 19000
 * but never answers. Then Chatter logs in over SSH and forwards a channel to 127.0.0.1:19000 on the control,
 * as HEIDENHAIN's TNCremo does.
 */

/** An open byte stream to the LSV2 port. close() also ends the SSH connection under it. */
export interface Lsv2Stream {
  stream: Duplex;
  /** The SHA256 fingerprint of the control's SSH host key, when the stream goes through SSH */
  hostKey?: string;
  close(): void;
}

export interface SshTunnelOptions {
  /** The SSH port of the control (22) */
  port: number;
  /** "user" on a TNC */
  username: string;
  password?: string;
  /** An OpenSSH or PEM private key, as text */
  privateKey?: string;
  passphrase?: string;
  /** The host key fingerprint saved from an earlier connection. Empty: trust the first key (and report it). */
  hostKey?: string;
}

/** Why the SSH tunnel did not open. The message says what to do. */
export type SshFailure = 'unreachable' | 'timeout' | 'auth' | 'hostKey' | 'key' | 'forward' | 'closed';

export class SshTunnelError extends Error {
  /** presentedHostKey: for a changed host key, the fingerprint that the control shows now */
  constructor(readonly failure: SshFailure, message: string, readonly presentedHostKey?: string) {
    super(message);
    this.name = 'SshTunnelError';
  }
}

export function openTcpStream(host: string, port: number, timeoutMs: number): Promise<Lsv2Stream> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`No answer from ${host}:${port} within ${timeoutMs} ms`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve({ stream: socket, close: () => socket.destroy() });
    });
    socket.once('error', error => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}

/** "SHA256:..." as OpenSSH shows it (ssh-keygen -l), from the raw host key */
export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/** The methods to try, in order, with what is set: the key first, then the password */
function configuredMethods(options: SshTunnelOptions): AuthenticationType[] {
  const methods: AuthenticationType[] = [];
  if (options.privateKey) methods.push('publickey');
  if (options.password) methods.push('password', 'keyboard-interactive');
  return methods;
}

const SOCKET_ERRORS = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND']);

/**
 * Log in over SSH and open a channel to 127.0.0.1:<lsv2Port> on the control.
 * Every failure ends the SSH connection, and says which step failed.
 */
export function openSshTunnel(host: string, lsv2Port: number, options: SshTunnelOptions, timeoutMs: number): Promise<Lsv2Stream> {
  const methods = configuredMethods(options);
  if (methods.length === 0) {
    return Promise.reject(new SshTunnelError('auth', 'The SSH tunnel needs a private key or a password'));
  }
  if (options.privateKey) {
    const parsed = utils.parseKey(options.privateKey, options.passphrase || undefined);
    if (parsed instanceof Error) {
      return Promise.reject(new SshTunnelError('key', `The private key cannot be read: ${parsed.message}. `
        + 'Paste the whole key, from -----BEGIN to -----END, and check the passphrase.'));
    }
  }

  const where = `${host}:${options.port}`;
  const client = new Client();
  let seenHostKey: string | undefined;
  let offered: string[] | null = null;
  const tried: AuthenticationType[] = [];

  const authHandler: AuthHandlerMiddleware = (methodsLeft, _partialSuccess, next) => {
    // The first try is "none", so the control tells which methods it takes
    if (methodsLeft === null) return next({ type: 'none', username: options.username });
    offered = methodsLeft;
    const method = methods.find(m => !tried.includes(m) && methodsLeft.includes(m));
    if (!method) return next(false as never);
    tried.push(method);
    switch (method) {
      case 'publickey':
        return next({ type: 'publickey', username: options.username, key: options.privateKey!, passphrase: options.passphrase || undefined });
      case 'password':
        return next({ type: 'password', username: options.username, password: options.password! });
      default:
        return next({
          type: 'keyboard-interactive',
          username: options.username,
          prompt: (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => options.password!)),
        });
    }
  };

  const config: ConnectConfig = {
    host,
    port: options.port,
    username: options.username,
    readyTimeout: timeoutMs,
    // A dead control or network shows as a closed tunnel within about 30 s, also while no request waits
    keepaliveInterval: 10_000,
    keepaliveCountMax: 3,
    authHandler,
    hostVerifier: (key: Buffer) => {
      seenHostKey = hostKeyFingerprint(key);
      return !options.hostKey || options.hostKey === seenHostKey;
    },
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      client.end();
      client.destroy();
      reject(error);
    };

    client.on('error', (error: Error & { level?: string; code?: string }) => {
      fail(describeSshError(error, { where, host, options, offered, tried, seenHostKey, timeoutMs }));
    });
    client.on('close', () => fail(new SshTunnelError('closed', `The SSH connection to ${where} closed before the tunnel opened`)));
    client.on('ready', () => {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', lsv2Port, (error, channel) => {
        if (error) {
          fail(new SshTunnelError('forward', `The control refused to forward the SSH tunnel to its LSV2 port 127.0.0.1:${lsv2Port} (${error.message})`));
          return;
        }
        settled = true;
        // When the SSH connection ends (keepalive, network), the LSV2 stream on it ends too
        client.on('close', () => channel.destroy());
        resolve({
          stream: channel,
          hostKey: seenHostKey,
          close: () => {
            channel.destroy();
            client.end();
            client.destroy();
          },
        });
      });
    });
    client.connect(config);
  });
}

interface FailureContext {
  where: string;
  host: string;
  options: SshTunnelOptions;
  offered: string[] | null;
  tried: AuthenticationType[];
  seenHostKey?: string;
  timeoutMs: number;
}

function describeSshError(error: Error & { level?: string; code?: string }, context: FailureContext): SshTunnelError {
  const { where, options, offered, tried, seenHostKey } = context;
  if (options.hostKey && seenHostKey && seenHostKey !== options.hostKey) {
    return new SshTunnelError('hostKey', `The SSH host key of the control changed: Chatter saved ${options.hostKey}, `
      + `the control now shows ${seenHostKey}. If the control was replaced or its software reinstalled, `
      + 'an admin can trust the new host key on the machine page. Otherwise, check the network.', seenHostKey);
  }
  if (error.level === 'client-authentication') {
    const accepts = offered?.filter(method => method !== 'none') ?? [];
    let message = `The control refused the SSH login of user "${options.username}" on ${where}.`;
    if (accepts.length > 0) message += ` It accepts: ${accepts.join(', ')}.`;
    if (accepts.length === 1 && accepts[0] === 'publickey' && !options.privateKey) {
      message += ' The control accepts only key logins: add a private key to the SSH tunnel settings.';
    } else if (tried.includes('publickey')) {
      message += ` The control did not accept the private key: add its public key for user "${options.username}" on the control.`;
    } else if (tried.includes('password') || tried.includes('keyboard-interactive')) {
      message += ' Check the password.';
    }
    return new SshTunnelError('auth', message);
  }
  if (error.level === 'client-timeout') {
    return new SshTunnelError('timeout', `No SSH answer from ${where} within ${context.timeoutMs} ms`);
  }
  if (error.code && SOCKET_ERRORS.has(error.code)) {
    return new SshTunnelError('unreachable', `Cannot reach SSH on ${where} (${error.code}). Check the IP address, the SSH port and the control firewall.`);
  }
  return new SshTunnelError('closed', `SSH to ${where} failed: ${error.message}`);
}
