import net from 'net';
import type { Duplex } from 'stream';
import ssh2 from 'ssh2';
import type { AuthContext, Connection, ParsedKey, Server as SshServer } from 'ssh2';
import { SET_BUFFER_COMMANDS, TelegramReader, u16, type PlcLayout, type Telegram } from './lsv2Protocol.js';
import { PLC_READS, PLC_REGIONS, type PlcReadTable } from './plcReads.js';
import { hostKeyFingerprint } from './lsv2Transport.js';

const { Server, utils } = ssh2;

/**
 * An answer of the control (T_xx or S_xx), for the fake controls of the tests. It cannot build a request.
 * It lives here, not in lsv2Protocol.ts, so that the code of Chatter can build only the requests of encodeRequest.
 */
export function encodeAnswer(answer: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (!/^[TS]_[A-Z]{2}$/.test(answer)) throw new Error(`"${answer}" is not an LSV2 answer`);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header.write(answer, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

/** Answers one telegram; null sends nothing */
export type Lsv2Answer = (telegram: Telegram) => Buffer | null;

export const ok = () => encodeAnswer('T_OK');
export const refuse = (code: number) => encodeAnswer('T_ER', Buffer.from([1, code]));

/**
 * The system parameters (S_PR). `layout` sets the PLC memory regions; a string region is counted in strings of
 * `stringSize` bytes.
 */
export function systemParameters(maxBlockLength: number, layout?: PlcLayout, stringSize = 0): Buffer {
  const payload = Buffer.alloc(120);
  PLC_REGIONS.forEach((region, index) => {
    const { start, end } = layout?.[region] ?? { start: 0, end: 0 };
    payload.writeUInt32BE(start, index * 8);
    payload.writeUInt32BE(region === 'string' && stringSize ? (end - start) / stringSize : end - start, index * 8 + 4);
  });
  payload.writeUInt8(stringSize, 56);
  payload.writeUInt16BE(maxBlockLength, 98);
  return encodeAnswer('S_PR', payload);
}

/** The PLC memory regions that a Hermle TNC7 reported (field notes, 2026-12-04) */
export const HERMLE_PLC_LAYOUT: PlcLayout = {
  marker: { start: 43062, end: 58062 },
  input: { start: 58062, end: 59561 },
  output: { start: 59561, end: 61060 },
  counter: { start: 61060, end: 61204 },
  timer: { start: 61204, end: 62204 },
  word: { start: 64, end: 40064 },
  string: { start: 62204, end: 110204 },
};

export const hermleSystemParameters = (layout: PlcLayout = HERMLE_PLC_LAYOUT) => systemParameters(4088, layout, 240);

/** The key of a telegram in the answer tables: "A_LG DNC", "R_RI 26", or the command */
function keyOf(telegram: Telegram): string {
  if (telegram.command === 'A_LG') return `A_LG ${telegram.payload.toString('latin1').replace(/\0/g, '')}`;
  if (telegram.command === 'R_RI') return `R_RI ${telegram.payload.readUInt16BE(0)}`;
  return telegram.command;
}

type Answers = Partial<Record<string, Lsv2Answer>>;

/** Answers by key, `overrides` first. A telegram that no table knows gets error 22 (unknown telegram). */
function answerFrom(answers: Answers, overrides: Answers): Lsv2Answer {
  return telegram => {
    const key = keyOf(telegram);
    const answer = overrides[key] ?? answers[key];
    return answer ? answer(telegram) : refuse(22);
  };
}

/** A TNC 640 with the DNC option, running a program. `overrides` replace answers by key, e.g. "A_LG DNC" or "R_RI 26". */
export function tnc640(overrides: Answers = {}): Lsv2Answer {
  return answerFrom({
    'A_LG INSPECT': ok,
    'A_LG DNC': ok,
    C_CC: ok,
    R_VR: () => encodeAnswer('S_VR', Buffer.from('TNC640\x00340595 10 SP2\x00PLC\x00000\x00', 'latin1')),
    R_PR: () => systemParameters(4096),
    'R_RI 23': () => encodeAnswer('S_RI', u16(4)),
    'R_RI 26': () => encodeAnswer('S_RI', u16(0)),
  }, overrides);
}

/** PLC memory for the fake TNC7: each byte holds the low byte of its address */
export function plcMemory(size = HERMLE_PLC_LAYOUT.string.end): Buffer {
  return Buffer.from(Array.from({ length: size }, (_, address) => address & 0xff));
}

/** The axis positions of the fake TNC7 (R_RI 22) */
export const HERMLE_AXES: Record<string, string> = { X: '12.500', Y: '-3.250', Z: '100.000' };

function axisPositions(axes: Record<string, string>): Buffer {
  const names = Object.keys(axes);
  const strings = [...names.map(name => axes[name]), ...names].map(text => `${text}\0`).join('');
  return Buffer.concat([Buffer.from([0, names.length]), Buffer.from(strings, 'latin1')]);
}

/**
 * A Hermle TNC7 with no DNC option: it refuses the DNC login, allows PLCDEBUG, and answers R_MB from `memory`.
 * An address below 64 or past the end gives error 52, and a read past the end comes back short, as on the real control.
 * Each read takes the bytes that `memory` holds at that time, so a test can change them between two samples.
 */
export function hermleTnc7(memory: Buffer = plcMemory(), overrides: Answers = {}): Lsv2Answer {
  return answerFrom({
    'A_LG INSPECT': ok,
    'A_LG DNC': () => refuse(49),
    'A_LG PLCDEBUG': ok,
    A_LO: ok,
    C_CC: ok,
    R_VR: () => encodeAnswer('S_VR', Buffer.from('TNC7\x00817625 18 SP1\x00H366.01.04SP4\x00SPLC\x00000\x00', 'latin1')),
    R_PR: () => hermleSystemParameters(),
    'R_RI 23': () => encodeAnswer('S_RI', u16(4)),
    'R_RI 22': () => encodeAnswer('S_RI', axisPositions(HERMLE_AXES)),
    R_MB: telegram => {
      const address = telegram.payload.readUInt32BE(0);
      if (address < 64 || address >= memory.length) return refuse(52);
      return encodeAnswer('S_MB', memory.subarray(address, Math.min(address + telegram.payload[4], memory.length)));
    },
  }, overrides);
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

const SIZE_CODES = new Set<number>(SET_BUFFER_COMMANDS.map(option => option.code));
const LOGINS = new Set(['INSPECT\0', 'DNC\0', 'PLCDEBUG\0']);
const READS = new Set(['R_VR', 'R_PR', 'R_RI']);

/**
 * True when the telegram only reads, or is a session command that changes nothing. This is the check of the tests,
 * written apart from checkReadOnly (lsv2Protocol.ts), so that a fault in one does not hide in the other.
 * An R_MB read must lie in a range of `plcReads`, the table of the connection.
 */
export function onlyReads(telegram: Telegram, plcReads: PlcReadTable = PLC_READS): boolean {
  const { command, payload } = telegram;
  switch (command) {
    case 'C_CC': return payload.length === 2 && SIZE_CODES.has(payload.readUInt16BE(0));
    case 'A_LG': return LOGINS.has(payload.toString('latin1'));
    case 'A_LO': return payload.length === 0 || LOGINS.has(payload.toString('latin1'));
    case 'R_MB': return payload.length === 5 && payload[4] >= 1 && plcReads.some(read =>
      payload.readUInt32BE(0) >= read.address && payload.readUInt32BE(0) + payload[4] <= read.address + read.length);
    default: return READS.has(command);
  }
}

/** A small LSV2 server on this computer. `answer` replies to each telegram; null sends nothing. */
export class TestControl {
  readonly received: Telegram[] = [];
  /** Every byte that came from the clients, also the bytes of no whole telegram */
  rawBytes = 0;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly socketsClosed: Promise<void>[] = [];
  private readonly readers = new Set<TelegramReader>();
  /** Split each answer in two writes, as TCP may */
  splitAnswers = true;

  constructor(private readonly answer: Lsv2Answer) {}

  /** The bytes that came, but that make no whole telegram yet */
  get leftoverBytes(): number {
    return [...this.readers].reduce((sum, reader) => sum + reader.pendingBytes, 0);
  }

  /** Resolves when the control has seen each connection close */
  async closed(): Promise<void> {
    await Promise.all(this.socketsClosed);
  }

  async start(): Promise<number> {
    this.server = net.createServer(socket => {
      this.sockets.add(socket);
      this.socketsClosed.push(new Promise(resolve => socket.on('close', () => resolve())));
      const reader = new TelegramReader();
      this.readers.add(reader);
      socket.on('data', chunk => {
        this.rawBytes += chunk.length;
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

  /** Close each connection from the control side, like a control that restarts. The server still listens. */
  dropClients(): void {
    this.sockets.forEach(socket => socket.destroy());
  }

  async stop(): Promise<void> {
    this.dropClients();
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
