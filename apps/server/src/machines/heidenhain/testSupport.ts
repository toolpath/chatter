import net from 'net';
import type { Duplex } from 'stream';
import ssh2 from 'ssh2';
import type { AuthContext, Connection, ParsedKey, Server as SshServer } from 'ssh2';
import { encodeAnswer, TelegramReader, u16, type Telegram } from './lsv2Protocol.js';
import { hostKeyFingerprint } from './lsv2Transport.js';

const { Server, utils } = ssh2;

/** Answers one telegram; null sends nothing */
export type Lsv2Answer = (telegram: Telegram) => Buffer | null;

export const ok = () => encodeAnswer('T_OK');
export const refuse = (code: number) => encodeAnswer('T_ER', Buffer.from([1, code]));

export function systemParameters(maxBlockLength: number): Buffer {
  const payload = Buffer.alloc(120);
  payload.writeUInt16BE(maxBlockLength, 98);
  return encodeAnswer('S_PR', payload);
}

/** A TNC 640 with the DNC option, running a program. `overrides` replace answers by key, e.g. "A_LG DNC" or "R_RI 26". */
export function tnc640(overrides: Partial<Record<string, Lsv2Answer>> = {}): Lsv2Answer {
  return telegram => {
    const login = telegram.payload.toString('latin1').replace(/\0/g, '');
    const key = telegram.command === 'A_LG' ? `A_LG ${login}` : telegram.command === 'R_RI' ? `R_RI ${telegram.payload.readUInt16BE(0)}` : telegram.command;
    const override = overrides[key];
    if (override) return override(telegram);
    switch (key) {
      case 'A_LG INSPECT':
      case 'A_LG DNC':
      case 'C_CC': return ok();
      case 'R_VR': return encodeAnswer('S_VR', Buffer.from('TNC640\x00340595 10 SP2\x00PLC\x00000\x00', 'latin1'));
      case 'R_PR': return systemParameters(4096);
      case 'R_RI 23': return encodeAnswer('S_RI', u16(4));
      case 'R_RI 26': return encodeAnswer('S_RI', u16(0));
      default: return refuse(22);
    }
  };
}

/** Answer LSV2 telegrams on a stream (a TCP socket or an SSH channel) */
export function serveLsv2(stream: Duplex, answer: Lsv2Answer, received: Telegram[] = []): void {
  const reader = new TelegramReader();
  stream.on('data', (chunk: Buffer) => {
    reader.push(chunk);
    for (let telegram = reader.next(); telegram; telegram = reader.next()) {
      received.push(telegram);
      const reply = answer(telegram);
      if (reply) stream.write(reply);
    }
  });
  stream.on('error', () => undefined);
}

/** A small LSV2 server on this computer. `answer` replies to each telegram; null sends nothing. */
export class TestControl {
  readonly received: Telegram[] = [];
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  /** Split each answer in two writes, as TCP may */
  splitAnswers = true;

  constructor(private readonly answer: Lsv2Answer) {}

  async start(): Promise<number> {
    this.server = net.createServer(socket => {
      this.sockets.add(socket);
      const reader = new TelegramReader();
      socket.on('data', chunk => {
        reader.push(chunk);
        for (let telegram = reader.next(); telegram; telegram = reader.next()) {
          this.received.push(telegram);
          const reply = this.answer(telegram);
          if (!reply) continue;
          if (this.splitAnswers && reply.length > 5) {
            socket.write(reply.subarray(0, 5));
            setTimeout(() => socket.write(reply.subarray(5)), 2);
          } else {
            socket.write(reply);
          }
        }
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    return (this.server!.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => this.server?.close(resolve));
  }

  commands(): string[] {
    return this.received.map(telegram => `${telegram.command} ${telegram.payload.toString('latin1')}`.trim());
  }
}

export interface TestSshUser {
  username: string;
  password?: string;
  /** The public key the user may log in with (OpenSSH text) */
  publicKey?: string;
}

export interface TestSshServerOptions {
  user: TestSshUser;
  /** What the LSV2 port behind SSH answers */
  answer: Lsv2Answer;
  /** Refuse the forwarding, like a control that does not allow it */
  refuseForward?: boolean;
}

/** An SSH server like the one of a TNC: it checks the login and forwards 127.0.0.1:<port> to an LSV2 control */
export class TestSshServer {
  readonly hostKey = utils.generateKeyPairSync('ed25519');
  readonly connections = new Set<Connection>();
  /** The LSV2 port that each forward asked for */
  readonly forwardedPorts: number[] = [];
  private server: SshServer | null = null;

  constructor(private readonly options: TestSshServerOptions) {}

  /** The fingerprint a client sees, as ssh-keygen -l shows it */
  get fingerprint(): string {
    const key = utils.parseKey(this.hostKey.public) as ParsedKey;
    return hostKeyFingerprint(key.getPublicSSH());
  }

  async start(): Promise<number> {
    this.server = new Server({ hostKeys: [this.hostKey.private] }, client => {
      this.connections.add(client);
      client.on('authentication', context => this.authenticate(context));
      client.on('ready', () => {
        client.on('tcpip', (accept, reject, info) => {
          this.forwardedPorts.push(info.destPort);
          if (this.options.refuseForward || info.destIP !== '127.0.0.1') return reject();
          serveLsv2(accept(), this.options.answer);
        });
      });
      client.on('close', () => this.connections.delete(client));
      client.on('error', () => undefined);
    });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as net.AddressInfo).port;
  }

  /** End every client connection, like a control that restarts or a cable that is pulled */
  dropClients(): void {
    this.connections.forEach(client => client.end());
  }

  async stop(): Promise<void> {
    this.dropClients();
    await new Promise(resolve => this.server?.close(resolve));
  }

  private authenticate(context: AuthContext): void {
    const { user } = this.options;
    const methods = [...(user.publicKey ? ['publickey' as const] : []), ...(user.password ? ['password' as const] : [])];
    if (context.username !== user.username) return context.reject(methods);
    if (context.method === 'password' && user.password && context.password === user.password) return context.accept();
    if (context.method === 'publickey' && user.publicKey) {
      const allowed = utils.parseKey(user.publicKey) as ParsedKey;
      const sameKey = context.key.algo === allowed.type && context.key.data.equals(allowed.getPublicSSH());
      if (sameKey && (!context.signature || allowed.verify(context.blob!, context.signature, context.hashAlgo) === true)) {
        return context.accept();
      }
    }
    context.reject(methods);
  }
}
