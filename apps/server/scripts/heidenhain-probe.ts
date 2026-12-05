/**
 * Probe a HEIDENHAIN TNC control (iTNC 530, TNC 320/620/640, TNC7) over LSV2, READ-ONLY, before Chatter has a
 * HEIDENHAIN connector. It shows what this control answers and writes every raw answer to a JSON file.
 *
 * Run it from apps/server (pure TCP, no native library, so it runs on the Mac, Linux or a Pi):
 *   npx tsx scripts/heidenhain-probe.ts <host> [options]
 *
 * Options:
 *   --port <n>            LSV2 port (default 19000)
 *   --timeout <ms>        time limit per request (default 5000)
 *   --out <file>          JSON file (default heidenhain-probe-<host>-<time>.json in the current folder)
 *   --no-dnc              do not log in as DNC (then only version/parameter info is read)
 *   --no-buffer           keep the 256-byte telegram size, do not ask for a bigger one
 *   --watch <s>           after the one-time reads, read the run status every --interval ms for <s> seconds
 *                         and log each change (have the operator start, hold, stop and end a program)
 *   --interval <ms>       watch interval (default 1000)
 *   --plc <addr>          OPT-IN, needs the PLCDEBUG login: read one PLC operand, e.g. D17032 (double word,
 *                         byte address), W1024, B10 or M2000 (marker). Repeat for more. Read only.
 *
 *   --ssh-key <file>      reach LSV2 through an SSH tunnel, logging in with this private key file (OpenSSH/PEM)
 *   --ssh-password <pw>   ... or with this password (the key is tried first when both are given)
 *   --ssh-passphrase <p>  the passphrase of the private key
 *   --ssh-user <name>     SSH user (default "user", as on a TNC)
 *   --ssh-port <n>        SSH port (default 22)
 *
 * Newer controls accept TCP on port 19000 but never answer LSV2: they take LSV2 only through SSH.
 * Any --ssh-* option turns the tunnel on, the way Chatter's connector does it: log in over SSH and forward
 * a channel to 127.0.0.1:<port> on the control. For example:
 *   npx tsx scripts/heidenhain-probe.ts 192.168.1.80 --ssh-key ~/.ssh/tnc_ed25519
 *
 * WHAT IT SENDS (enforced by ALLOWED_COMMANDS below; anything else throws before it reaches the socket):
 *   A_LG  log in: INSPECT, then DNC, and PLCDEBUG only with --plc. No password is sent.
 *   A_LO  log out of everything at the end
 *   C_CC  only the "set telegram buffer size" system commands (SET_BUF512..4096), as every LSV2 client does
 *   R_VR  version info (control model, NC software, PLC, option bits, ID, release, SPLC)
 *   R_PR  system parameters (PLC memory layout, LSV2 version, max telegram size)
 *   R_CI  system info: turbo mode, DNC allowed, axes sampling rate
 *   R_RI  run info: execution mode, program status, program stack, overrides, tool in spindle, axis positions,
 *         NC error list, uptime/run time counters
 *   R_MB  PLC memory read, only with --plc
 * It never transfers or deletes files, writes parameters or PLC memory, sends keys, locks the keyboard or
 * takes screen dumps.
 *
 * Protocol facts come from the public, MIT-licensed pyLSV2 project (github.com/drunsinn/pyLSV2) and are
 * re-implemented here. The telegram framing follows the user's own @tnc/lsv2 client (TNCTransfer).
 * Telegram: [u32 BE payload length][4 ASCII chars command][payload]. An error answer is T_ER with 2 bytes:
 * [error type][error code].
 */

import { readFileSync, writeFileSync } from 'fs';
import type { Duplex } from 'stream';
import { openSshTunnel, openTcpStream, type Lsv2Stream, type SshTunnelOptions } from '../src/machines/heidenhain/lsv2Transport.js';

// ============================================
// Arguments
// ============================================

interface Options {
  host: string;
  port: number;
  timeoutMs: number;
  out: string;
  dnc: boolean;
  buffer: boolean;
  watchSeconds: number;
  intervalMs: number;
  plc: string[];
  /** Set when any --ssh-* option is given */
  ssh?: SshTunnelOptions;
}

function usage(message?: string): never {
  if (message) console.error(message);
  console.error('Usage: npx tsx scripts/heidenhain-probe.ts <host> [--port 19000] [--timeout 5000] [--out file.json]');
  console.error('       [--no-dnc] [--no-buffer] [--watch <s>] [--interval <ms>] [--plc D17032 ...]');
  console.error('       [--ssh-key <file>] [--ssh-password <pw>] [--ssh-passphrase <p>] [--ssh-user user] [--ssh-port 22]');
  process.exit(2);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  const options: Omit<Options, 'host' | 'out'> & { out?: string } = {
    port: 19000, timeoutMs: 5000, dnc: true, buffer: true, watchSeconds: 0, intervalMs: 1000, plc: [],
  };
  const ssh: Partial<SshTunnelOptions> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) usage(`${arg} needs a value`);
      return next;
    };
    const number = (): number => {
      const n = Number(value());
      if (!Number.isFinite(n) || n < 0) usage(`${arg} needs a number`);
      return n;
    };
    switch (arg) {
      case '--port': options.port = number(); break;
      case '--timeout': options.timeoutMs = number(); break;
      case '--out': options.out = value(); break;
      case '--no-dnc': options.dnc = false; break;
      case '--no-buffer': options.buffer = false; break;
      case '--watch': options.watchSeconds = number(); break;
      case '--interval': options.intervalMs = Math.max(200, number()); break;
      case '--plc': options.plc.push(value()); break;
      case '--ssh-key': ssh.privateKey = readFileSync(value(), 'utf8'); break;
      case '--ssh-password': ssh.password = value(); break;
      case '--ssh-passphrase': ssh.passphrase = value(); break;
      case '--ssh-user': ssh.username = value(); break;
      case '--ssh-port': ssh.port = number(); break;
      case '--help': case '-h': usage(); break;
      default:
        if (arg.startsWith('--')) usage(`Unknown option ${arg}`);
        positional.push(arg);
    }
  }
  const host = positional[0];
  if (!host) usage('Give the host (IP address) of the control');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const useSsh = Object.keys(ssh).length > 0;
  return {
    ...options,
    host,
    out: options.out ?? `heidenhain-probe-${host}-${stamp}.json`,
    ssh: useSsh ? { ...ssh, port: ssh.port ?? 22, username: ssh.username ?? 'user' } : undefined,
  };
}

// ============================================
// LSV2 protocol facts (from pyLSV2, MIT)
// ============================================

/** The only commands this script may send. Everything here only reads, except the session commands. */
const ALLOWED_COMMANDS = new Set(['A_LG', 'A_LO', 'C_CC', 'R_VR', 'R_PR', 'R_CI', 'R_RI', 'R_MB']);

/** C_CC system commands: only the telegram buffer sizes */
const SET_BUFFER = [
  { size: 4096, code: 7 },
  { size: 3072, code: 6 },
  { size: 2048, code: 5 },
  { size: 1024, code: 3 },
  { size: 512, code: 4 },
] as const;
const ALLOWED_SYSTEM_COMMANDS = new Set<number>(SET_BUFFER.map(b => b.code));

/** Login names as the control knows them */
const LOGIN = { INSPECT: 'INSPECT', DNC: 'DNC', PLCDEBUG: 'PLCDEBUG' } as const;

/** R_VR parameters (one byte). No parameter gives control, NC software, PLC, [SPLC,] option bits. */
const R_VR = { ID: 5, RELEASE_TYPE: 6, SPLC_VERSION: 7 } as const;

/** R_CI parameters (u32) */
const R_CI = { TURBO_MODE: 1, DNC_ALLOWED: 2, AXES_SAMPLING_RATE: 3 } as const;

/** R_RI parameters (u16). Most need the DNC login. */
const R_RI = {
  AXIS_LOCATION: 22,
  EXEC_STATE: 23,
  SELECTED_PGM: 24,
  OVERRIDE: 25,
  PGM_STATE: 26,
  FIRST_ERROR: 27,
  NEXT_ERROR: 28,
  NC_UPTIME: 30,
  MACH_UPTIME: 31,
  MACH_RUNTIME: 32,
  SPINDLE_RUNTIME_0: 33,
  SPINDLE_RUNTIME_1: 34,
  CURRENT_TOOL: 51,
} as const;

const EXEC_STATE_NAMES = ['MANUAL', 'MDI', 'PASS_REFERENCES', 'SINGLE_STEP', 'AUTOMATIC', 'UNDEFINED'];
const PGM_STATE_NAMES = ['STARTED', 'STOPPED', 'FINISHED', 'CANCELLED', 'INTERRUPTED', 'ERROR', 'ERROR_CLEARED', 'IDLE', 'UNDEFINED'];

/** The T_ER codes that matter here (pyLSV2 LSV2StatusCode) */
const ERROR_NAMES: Record<number, string> = {
  20: 'T_ER_BAD_FORMAT',
  21: 'T_ER_UNEXPECTED_TELE',
  22: 'T_ER_UNKNOWN_TELE (this control does not know the request)',
  23: 'T_ER_NO_PRIV (login level missing)',
  24: 'T_ER_WRONG_PARA (parameter not supported)',
  46: 'T_ER_WRONG_DNC_STATUS',
  49: 'T_ER_NO_LOGIN (login refused: option missing or not allowed)',
  50: 'T_ER_BAD_PARAMETER',
  52: 'T_ER_BAD_MEMADR',
  56: 'T_ER_OPERATING_MODE',
  57: 'T_ER_NO_NEXT_ERROR (no more errors)',
  58: 'T_ER_ACCESS_TIMEOUT',
  67: 'T_ER_NOT_ACTIVATED',
  80: 'T_ER_TO_MANY_OPEN_TCP',
  81: 'T_ER_NO_FREE_HANDLE',
};

// ============================================
// Connection
// ============================================

interface Telegram {
  command: string;
  payload: Buffer;
}

interface LsvError {
  type: number;
  code: number;
  name: string;
}

class LsvRefused extends Error {
  constructor(readonly request: string, readonly error: LsvError) {
    super(`control answered T_ER type ${error.type} code ${error.code} ${error.name}`);
  }
}

function errorOf(payload: Buffer): LsvError {
  const type = payload.length >= 1 ? payload[0] : -1;
  const code = payload.length >= 2 ? payload[1] : -1;
  return { type, code, name: ERROR_NAMES[code] ?? '' };
}

/** A null-terminated string */
function cString(text: string): Buffer {
  return Buffer.concat([Buffer.from(text, 'latin1'), Buffer.from([0])]);
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

class Lsv2Connection {
  private socket: Duplex | null = null;
  private opened: Lsv2Stream | null = null;
  private received = Buffer.alloc(0);
  private waiter: { resolve: (t: Telegram) => void; reject: (e: Error) => void } | null = null;
  private closedError: Error | null = null;
  /** The biggest telegram the control accepts from us; the answers are framed by their length either way */
  bufferSize = 256;

  /** The SSH host key fingerprint, when the probe goes through SSH */
  hostKey: string | undefined;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs: number,
    private readonly ssh?: SshTunnelOptions,
  ) {}

  async connect(): Promise<void> {
    const opened = this.ssh
      ? await openSshTunnel(this.host, this.port, this.ssh, this.timeoutMs)
      : await openTcpStream(this.host, this.port, this.timeoutMs);
    const socket = opened.stream;
    this.opened = opened;
    this.socket = socket;
    this.hostKey = opened.hostKey;
    this.received = Buffer.alloc(0);
    this.closedError = null;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error: Error) => this.fail(error));
    socket.on('close', () => this.fail(new Error(this.ssh ? 'the SSH tunnel closed' : 'connection closed by the control')));
  }

  private onData(chunk: Buffer): void {
    this.received = Buffer.concat([this.received, chunk]);
    this.deliver();
  }

  private deliver(): void {
    if (!this.waiter || this.received.length < 8) return;
    const length = this.received.readUInt32BE(0);
    if (this.received.length < 8 + length) return;
    const telegram = {
      command: this.received.toString('latin1', 4, 8),
      payload: Buffer.from(this.received.subarray(8, 8 + length)),
    };
    this.received = this.received.subarray(8 + length);
    const waiter = this.waiter;
    this.waiter = null;
    waiter.resolve(telegram);
  }

  private fail(error: Error): void {
    this.closedError = error;
    this.socket = null;
    this.opened?.close();
    this.opened = null;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.reject(error);
  }

  get isOpen(): boolean {
    return this.socket !== null;
  }

  /** Send one telegram and wait for the one answer */
  async request(command: string, payload: Buffer = Buffer.alloc(0)): Promise<Telegram> {
    if (!ALLOWED_COMMANDS.has(command)) throw new Error(`refusing to send ${command}: not a read-only command`);
    if (command === 'C_CC' && (payload.length !== 2 || !ALLOWED_SYSTEM_COMMANDS.has(payload.readUInt16BE(0)))) {
      throw new Error('refusing to send C_CC: only the buffer size system commands are allowed');
    }
    if (!this.socket) throw this.closedError ?? new Error('not connected');
    const telegram = Buffer.concat([u32(payload.length), Buffer.from(command, 'latin1'), payload]);
    if (telegram.length > this.bufferSize) throw new Error(`telegram of ${telegram.length} bytes is bigger than the buffer`);

    const answer = new Promise<Telegram>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        // After a timeout the next bytes may belong to this answer, so the stream cannot be trusted
        this.close();
        reject(new Error(`${command}: no answer within ${this.timeoutMs} ms (connection closed)`));
      }, this.timeoutMs);
      this.waiter = {
        resolve: t => { clearTimeout(timer); resolve(t); },
        reject: e => { clearTimeout(timer); reject(e); },
      };
    });
    this.socket.write(telegram);
    this.deliver();
    return answer;
  }

  close(): void {
    this.socket = null;
    this.opened?.close();
    this.opened = null;
  }
}

// ============================================
// Decoding (layouts from pyLSV2)
// ============================================

function latin1(buffer: Buffer): string {
  return buffer.toString('latin1').replace(/\0+$/, '').trimEnd();
}

function nullStrings(buffer: Buffer): string[] {
  return buffer.toString('latin1').split('\u0000');
}

/** R_VR without a parameter: control, NC software, PLC, [SPLC,] option bits, separated by null bytes */
function decodeVersion(payload: Buffer): Record<string, string> {
  const parts = latin1(payload).split('\0');
  const [control = '', ncSoftware = '', plc = ''] = parts;
  const optionBits = parts.length >= 5 ? parts[4] : parts[3] ?? '';
  return { control, ncSoftware, plc, optionBits, ...(parts.length >= 5 ? { splc: parts[3] } : {}) };
}

/** The control family, from the control name as pyLSV2 tells them apart */
function familyOf(control: string): string {
  const c = control.replace(/\s/g, '').toUpperCase();
  if (c.startsWith('ITNC530')) return 'iTNC 530 (old mill)';
  if (c.startsWith('TNC7')) return 'TNC7';
  if (/^TNC(640|620|320|128)/.test(c)) return `TNC ${c.slice(3, 6)} (new mill)`;
  if (c.startsWith('CNCPILOT640') || c.startsWith('MANUALPLUS')) return 'lathe (CNC PILOT / MANUALplus)';
  if (c.startsWith('MILLPLUS')) return 'MillPlus';
  return 'unknown';
}

/** R_PR: 120 or 124 bytes */
function decodeSystemParameters(p: Buffer): Record<string, number> {
  if (p.length !== 120 && p.length !== 124) throw new Error(`unexpected R_PR length ${p.length}`);
  return {
    markersStart: p.readUInt32BE(0),
    markers: p.readUInt32BE(4),
    inputsStart: p.readUInt32BE(8),
    inputs: p.readUInt32BE(12),
    outputsStart: p.readUInt32BE(16),
    outputs: p.readUInt32BE(20),
    countersStart: p.readUInt32BE(24),
    counters: p.readUInt32BE(28),
    timersStart: p.readUInt32BE(32),
    timers: p.readUInt32BE(36),
    wordsStart: p.readUInt32BE(40),
    words: p.readUInt32BE(44),
    stringsStart: p.readUInt32BE(48),
    strings: p.readUInt32BE(52),
    maxStringLength: p.readUInt8(56),
    inputWordsStart: p.readUInt32BE(64),
    inputWords: p.readUInt32BE(68),
    outputWordsStart: p.readUInt32BE(72),
    outputWords: p.readUInt32BE(76),
    lsv2Version: p.readUInt8(96),
    lsv2VersionFlags: p.readUInt8(97),
    maxBlockLength: p.readUInt16BE(98),
    binVersion: p.readUInt8(100),
    binRevision: p.readUInt8(101),
    isoVersion: p.readUInt8(102),
    isoRevision: p.readUInt8(103),
    hardwareVersion: p.readUInt32BE(104),
    lsv2VersionFlagsEx: p.readUInt32BE(108),
    maxTraceLine: p.readUInt16BE(112),
    scopeChannels: p.readUInt16BE(114),
  };
}

/** R_CI: [u32 type][value]; type 1 = bool in the last byte, 2 = u32 */
function decodeSystemInfo(p: Buffer): boolean | number {
  if (p.length !== 8) throw new Error(`unexpected R_CI length ${p.length}`);
  const type = p.readUInt32BE(0);
  if (type === 1) return p[7] !== 0;
  if (type === 2) return p.readUInt32BE(4);
  throw new Error(`unknown R_CI type ${type}`);
}

function stateName(p: Buffer, names: string[]): { code: number; name: string } {
  const code = p.readUInt16BE(0);
  return { code, name: names[code] ?? `UNKNOWN_${code}` };
}

/** R_RI 24: [u32 line][main program\0][current program\0] */
function decodeStack(p: Buffer): { line: number; main: string; current: string } {
  const [main = '', current = ''] = nullStrings(p.subarray(4));
  return { line: p.readUInt32BE(0), main, current };
}

/** R_RI 25: feed, spindle, rapid override, each u32 in hundredths of a percent */
function decodeOverride(p: Buffer): { feed: number; spindle: number; rapid: number } {
  return { feed: p.readUInt32BE(0) / 100, spindle: p.readUInt32BE(4) / 100, rapid: p.readUInt32BE(8) / 100 };
}

/** R_RI 51: [u32 tool][u16 index][u16 axis 0/1/2 = X/Y/Z][double LE length][double LE radius] */
function decodeTool(p: Buffer): Record<string, number | string> {
  const tool: Record<string, number | string> = {
    number: p.readUInt32BE(0),
    index: p.readUInt16BE(4),
    axis: ['X', 'Y', 'Z'][p.readUInt16BE(6)] ?? `unknown ${p.readUInt16BE(6)}`,
  };
  // pyLSV2 reads these two as little-endian, unlike the rest of the protocol
  if (p.length >= 24) {
    tool.length = p.readDoubleLE(8);
    tool.radius = p.readDoubleLE(16);
  }
  return tool;
}

/** R_RI 27/28: [u16 class][u16 group][i32 number][text] */
function decodeError(p: Buffer): Record<string, number | string> {
  return { class: p.readUInt16BE(0), group: p.readUInt16BE(2), number: p.readInt32BE(4), text: latin1(p.subarray(8)) };
}

/** R_RI 22: [byte ?][i8 axis count][values\0 ...][names\0 ...] */
function decodeAxes(p: Buffer): Record<string, number | string> {
  const count = p.readInt8(1);
  const strings = nullStrings(p.subarray(2));
  const axes: Record<string, number | string> = {};
  for (let i = 0; i < count; i++) {
    const value = strings[i];
    axes[strings[count + i] ?? `axis${i}`] = Number.isFinite(Number(value)) ? Number(value) : value;
  }
  return axes;
}

// ============================================
// Probe
// ============================================

interface StepResult {
  step: string;
  request: string;
  ok: boolean;
  ms: number;
  answer?: string;
  rawHex?: string;
  decoded?: unknown;
  error?: string;
}

const results: StepResult[] = [];
const summary: Record<string, unknown> = {};
const watchLog: Array<Record<string, unknown>> = [];

function describe(command: string, payload: Buffer): string {
  return payload.length > 0 ? `${command} ${payload.toString('hex')}` : command;
}

/**
 * One guarded request: logs the answer or the failure and goes on.
 * Returns the payload of the expected answer, or null.
 */
async function step<T>(
  con: Lsv2Connection,
  name: string,
  command: string,
  payload: Buffer,
  expected: string,
  decode?: (p: Buffer) => T,
  quiet = false,
): Promise<{ payload: Buffer; decoded?: T } | null> {
  const started = Date.now();
  const result: StepResult = { step: name, request: describe(command, payload), ok: false, ms: 0 };
  results.push(result);
  try {
    const answer = await con.request(command, payload);
    result.ms = Date.now() - started;
    result.answer = answer.command;
    result.rawHex = answer.payload.toString('hex');
    if (answer.command === 'T_ER' || answer.command === 'T_BD') throw new LsvRefused(name, errorOf(answer.payload));
    if (answer.command !== expected) throw new Error(`expected ${expected}, got ${answer.command}`);
    result.ok = true;
    let decoded: T | undefined;
    if (decode) {
      try {
        decoded = decode(answer.payload);
        result.decoded = decoded;
      } catch (error) {
        result.error = `decode failed: ${(error as Error).message}`;
      }
    }
    if (!quiet) console.log(`  ok   ${name}: ${decoded !== undefined ? JSON.stringify(decoded) : `${answer.command} (${answer.payload.length} bytes)`}`);
    return { payload: answer.payload, decoded };
  } catch (error) {
    result.ms = Date.now() - started;
    result.error = (error as Error).message;
    if (!quiet) console.log(`  FAIL ${name}: ${result.error}`);
    return null;
  }
}

async function login(con: Lsv2Connection, level: string): Promise<boolean> {
  return (await step(con, `login ${level}`, 'A_LG', cString(level), 'T_OK')) !== null;
}

async function openSession(con: Lsv2Connection): Promise<void> {
  await con.connect();
  await login(con, LOGIN.INSPECT);
}

async function negotiateBuffer(con: Lsv2Connection, maxBlockLength: number): Promise<void> {
  const choice = SET_BUFFER.find(b => maxBlockLength >= b.size);
  if (!choice) {
    console.log('  --   buffer: control allows only 256 bytes, kept');
    return;
  }
  const result = await step(con, `set buffer ${choice.size}`, 'C_CC', u16(choice.code), 'T_OK');
  if (result) con.bufferSize = choice.size;
}

/** The PLC operand, as the R_MB address and the number of bytes */
function plcAddress(operand: string, sys: Record<string, number>): { address: number; bytes: number; kind: string } {
  const match = /^([MBWD])(\d+)$/i.exec(operand.trim());
  if (!match) throw new Error(`${operand}: give M<n>, B<n>, W<n> or D<n>`);
  const kind = match[1].toUpperCase();
  const n = Number(match[2]);
  if (kind === 'M') {
    if (n >= sys.markers) throw new Error(`${operand}: the control has ${sys.markers} markers`);
    return { address: sys.markersStart + n, bytes: 1, kind };
  }
  // B/W/D are byte addresses in the word memory (D17032 = 4 bytes from byte 17032)
  const bytes = kind === 'B' ? 1 : kind === 'W' ? 2 : 4;
  if (n + bytes > sys.words * 2) throw new Error(`${operand}: outside the word memory`);
  return { address: sys.wordsStart + n, bytes, kind };
}

function plcValue(p: Buffer, kind: string): number {
  // PLC memory comes little-endian (pyLSV2)
  if (kind === 'M') return p[0] ? 1 : 0;
  if (kind === 'B') return p.readInt8(0);
  if (kind === 'W') return p.readInt16LE(0);
  return p.readInt32LE(0);
}

async function readRunInfo(con: Lsv2Connection, quiet = false): Promise<Record<string, unknown>> {
  const ri = (n: number) => u16(n);
  const exec = await step(con, 'execution mode (R_RI 23)', 'R_RI', ri(R_RI.EXEC_STATE), 'S_RI', p => stateName(p, EXEC_STATE_NAMES), quiet);
  const pgm = await step(con, 'program status (R_RI 26)', 'R_RI', ri(R_RI.PGM_STATE), 'S_RI', p => stateName(p, PGM_STATE_NAMES), quiet);
  const stack = await step(con, 'program stack (R_RI 24)', 'R_RI', ri(R_RI.SELECTED_PGM), 'S_RI', decodeStack, quiet);
  const override = await step(con, 'overrides (R_RI 25)', 'R_RI', ri(R_RI.OVERRIDE), 'S_RI', decodeOverride, quiet);
  const tool = await step(con, 'tool in spindle (R_RI 51)', 'R_RI', ri(R_RI.CURRENT_TOOL), 'S_RI', decodeTool, quiet);
  return {
    execMode: exec?.decoded?.name,
    programStatus: pgm?.decoded?.name,
    stack: stack?.decoded,
    override: override?.decoded,
    tool: tool?.decoded,
  };
}

async function readErrors(con: Lsv2Connection): Promise<unknown> {
  const errors: unknown[] = [];
  const first = await step(con, 'first NC error (R_RI 27)', 'R_RI', u16(R_RI.FIRST_ERROR), 'S_RI', decodeError);
  if (!first) {
    const last = results[results.length - 1];
    if (last.error?.includes('code 57')) return { errors: [], note: 'no error active' };
    if (last.error?.includes('code 22')) return { errors: null, note: 'error list not readable over LSV2 on this control (expected on TNC 640/620/TNC7)' };
    return { errors: null, note: last.error };
  }
  errors.push(first.decoded);
  for (let i = 0; i < 50; i++) {
    const next = await step(con, `next NC error (R_RI 28) #${i + 1}`, 'R_RI', u16(R_RI.NEXT_ERROR), 'S_RI', decodeError);
    if (!next) break; // T_ER code 57 here is the normal end of the list
    errors.push(next.decoded);
  }
  return { errors };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const con = new Lsv2Connection(options.host, options.port, options.timeoutMs, options.ssh);
  summary.target = `${options.host}:${options.port}`;
  summary.ssh = options.ssh ? { user: options.ssh.username, port: options.ssh.port, key: Boolean(options.ssh.privateKey) } : false;
  summary.startedAt = new Date().toISOString();
  console.log(`HEIDENHAIN LSV2 probe (read-only) -> ${options.host}:${options.port}`
    + (options.ssh ? ` through SSH as ${options.ssh.username}@${options.host}:${options.ssh.port}` : ''));

  try {
    await openSession(con);
  } catch (error) {
    console.error(`Cannot connect: ${(error as Error).message}`);
    if (!options.ssh) console.error('Check: the control is on, the IP, and port 19000 open in the control firewall.');
    summary.connectError = (error as Error).message;
    save(options);
    process.exit(1);
  }
  summary.inspectLogin = results.some(r => r.step === 'login INSPECT' && r.ok);
  if (con.hostKey) {
    summary.sshHostKey = con.hostKey;
    console.log(`       SSH host key: ${con.hostKey}`);
  }
  if (!summary.inspectLogin) {
    const refused = results.find(r => r.step === 'login INSPECT')?.answer === 'T_ER';
    console.error(refused
      ? 'The control refused the INSPECT login.'
      : options.ssh
        ? 'The control did not answer LSV2 through the SSH tunnel. The control may wait for someone to allow the connection: '
          + 'click "Allow always" in the window on the control screen (a longer --timeout gives more time). '
          + 'Or another client holds the session.'
        : 'The control did not answer LSV2. The control may wait for someone to allow the connection: '
          + 'click "Allow always" in the window on the control screen (a longer --timeout gives more time). '
          + 'Or it needs LSV2 through SSH (try --ssh-key or --ssh-password), or another client holds the session.');
    con.close();
    save(options);
    process.exit(1);
  }

  console.log('\nVersion and system info');
  const version = await step(con, 'version (R_VR)', 'R_VR', Buffer.alloc(0), 'S_VR', decodeVersion);
  if (version?.decoded) {
    summary.version = version.decoded;
    summary.family = familyOf(version.decoded.control);
    console.log(`       family: ${summary.family}`);
  }
  for (const [label, param] of Object.entries(R_VR)) {
    const r = await step(con, `version ${label} (R_VR ${param})`, 'R_VR', Buffer.from([param]), 'S_VR', latin1);
    if (r?.decoded) summary[`version_${label}`] = r.decoded;
  }
  const sys = await step(con, 'system parameters (R_PR)', 'R_PR', Buffer.alloc(0), 'S_PR', decodeSystemParameters);
  if (sys?.decoded) summary.systemParameters = sys.decoded;
  for (const [label, param] of Object.entries(R_CI)) {
    const r = await step(con, `system info ${label} (R_CI ${param})`, 'R_CI', u32(param), 'S_CI', decodeSystemInfo);
    if (r) summary[`systemInfo_${label}`] = r.decoded;
  }
  if (options.buffer && sys?.decoded) await negotiateBuffer(con, sys.decoded.maxBlockLength);

  if (options.dnc) {
    console.log('\nDNC login and run info');
    summary.dncLogin = await login(con, LOGIN.DNC);
    if (!summary.dncLogin) {
      console.log('       The DNC login was refused. Status and program need it (DNC option #18 on most TNC 6xx).');
    }
    summary.runInfo = await readRunInfo(con);
    const axes = await step(con, 'axis positions (R_RI 22)', 'R_RI', u16(R_RI.AXIS_LOCATION), 'S_RI', decodeAxes);
    if (axes) summary.axes = axes.decoded;
    for (const [label, param] of Object.entries(R_RI).filter(([k]) => k.includes('UPTIME') || k.includes('RUNTIME'))) {
      const r = await step(con, `${label} (R_RI ${param})`, 'R_RI', u16(param), 'S_RI', p => (p.length >= 4 ? p.readUInt32BE(0) : p.toString('hex')));
      if (r) summary[label] = r.decoded;
    }
    console.log('\nNC error list');
    summary.ncErrors = await readErrors(con);
    if (!con.isOpen) await reconnect(con, options);
  }

  if (options.plc.length > 0) {
    console.log('\nPLC (opt-in)');
    const parameters = summary.systemParameters as Record<string, number> | undefined;
    if (!parameters) {
      console.log('  FAIL PLC: no system parameters, so the memory layout is unknown');
    } else if (await login(con, LOGIN.PLCDEBUG)) {
      const values: Record<string, unknown> = {};
      for (const operand of options.plc) {
        try {
          const { address, bytes, kind } = plcAddress(operand, parameters);
          const r = await step(con, `PLC ${operand} (R_MB)`, 'R_MB', Buffer.concat([u32(address), Buffer.from([bytes])]), 'S_MB', p => plcValue(p, kind));
          values[operand] = r?.decoded ?? null;
        } catch (error) {
          console.log(`  FAIL PLC ${operand}: ${(error as Error).message}`);
          values[operand] = (error as Error).message;
        }
      }
      summary.plc = values;
    }
  }

  if (options.dnc && options.watchSeconds > 0) {
    console.log(`\nWatching the run status for ${options.watchSeconds} s (every ${options.intervalMs} ms). Changes:`);
    await watch(con, options);
  }

  // Log out of everything (empty A_LO), then close
  if (con.isOpen) await step(con, 'logout', 'A_LO', Buffer.alloc(0), 'T_OK');
  con.close();
  save(options);
}

async function reconnect(con: Lsv2Connection, options: Options): Promise<void> {
  console.log('  ..   reconnecting after a lost connection');
  try {
    await openSession(con);
    if (options.dnc) await login(con, LOGIN.DNC);
  } catch (error) {
    console.log(`  FAIL reconnect: ${(error as Error).message}`);
  }
}

async function watch(con: Lsv2Connection, options: Options): Promise<void> {
  const end = Date.now() + options.watchSeconds * 1000;
  let previous = '';
  let slowest = 0;
  while (Date.now() < end) {
    const started = Date.now();
    if (!con.isOpen) await reconnect(con, options);
    const info = await readRunInfo(con, true);
    const took = Date.now() - started;
    slowest = Math.max(slowest, took);
    const tool = info.tool as { number?: number } | undefined;
    const stack = info.stack as { main?: string; current?: string; line?: number } | undefined;
    const override = info.override as { feed?: number; spindle?: number; rapid?: number } | undefined;
    const key = JSON.stringify([info.execMode, info.programStatus, stack?.main, stack?.current, tool?.number, override]);
    if (key !== previous) {
      previous = key;
      const at = new Date().toISOString();
      watchLog.push({ at, ...info, readMs: took });
      console.log(`  ${at.slice(11, 19)} mode=${info.execMode} status=${info.programStatus} main=${stack?.main ?? '-'} `
        + `current=${stack?.current ?? '-'} line=${stack?.line ?? '-'} T=${tool?.number ?? '-'} `
        + `F%=${override?.feed ?? '-'} S%=${override?.spindle ?? '-'} R%=${override?.rapid ?? '-'} (${took} ms)`);
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, options.intervalMs - took)));
  }
  summary.watchSlowestReadMs = slowest;
}

function save(options: Options): void {
  summary.finishedAt = new Date().toISOString();
  const failed = results.filter(r => !r.ok).length;
  writeFileSync(options.out, JSON.stringify({ summary, steps: results, watch: watchLog }, null, 2));
  console.log(`\n${results.length} requests, ${failed} refused or failed. Written to ${options.out}`);
}

main().catch(error => {
  console.error(`Probe stopped: ${(error as Error).stack ?? error}`);
  process.exit(1);
});
