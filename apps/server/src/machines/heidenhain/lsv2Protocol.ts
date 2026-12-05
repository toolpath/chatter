/**
 * The LSV2 protocol of HEIDENHAIN TNC controls: telegrams, the values Chatter reads, and how to decode them.
 *
 * LSV2 runs on TCP port 19000. A telegram is
 *   [u32 big-endian payload length][4 ASCII characters: the command or answer][payload]
 * An error answer is T_ER (or T_BD) with 2 bytes: [error type][error code].
 *
 * The facts here come from the public, MIT-licensed pyLSV2 project (github.com/drunsinn/pyLSV2)
 * and from field notes on iTNC 530 and TNC 640 controls. No code was copied.
 */

/** The telegram size every control accepts before a bigger one is agreed */
export const DEFAULT_BUFFER_SIZE = 256;

const HEADER_LENGTH = 8;

/**
 * The commands Chatter may send. All of them only read, apart from the session commands
 * (log in, log out, and the telegram size). Anything else is refused before it reaches the socket,
 * so Chatter can never send a file, delete one, write a parameter or PLC memory, or press a key.
 */
export const READ_ONLY_COMMANDS = ['A_LG', 'A_LO', 'C_CC', 'R_VR', 'R_PR', 'R_RI'] as const;
export type Lsv2Command = typeof READ_ONLY_COMMANDS[number];

/** C_CC system commands that set the telegram size: the only C_CC commands Chatter sends */
export const SET_BUFFER_COMMANDS = [
  { size: 4096, code: 7 },
  { size: 3072, code: 6 },
  { size: 2048, code: 5 },
  { size: 1024, code: 3 },
  { size: 512, code: 4 },
] as const;

/** Login names, as the control knows them */
export const LOGIN = {
  /** Read version and system information. Every control allows it. */
  INSPECT: 'INSPECT',
  /** Read the run status and the program. Needs the DNC option (#18) on most TNC 6xx controls. */
  DNC: 'DNC',
} as const;

/** R_RI (run info) parameters, u16. The run values need the DNC login. */
export const RUN_INFO = {
  EXEC_STATE: 23,
  SELECTED_PGM: 24,
  OVERRIDE: 25,
  PGM_STATE: 26,
  FIRST_ERROR: 27,
  NEXT_ERROR: 28,
  CURRENT_TOOL: 51,
} as const;

/** Error codes that change what Chatter does */
export const LSV2_ERROR = {
  /** The control does not know the request at all (for example the error list on a TNC 640) */
  UNKNOWN_TELEGRAM: 22,
  NO_PRIVILEGE: 23,
  WRONG_PARAMETER: 24,
  NO_LOGIN: 49,
  /** The end of the error list */
  NO_NEXT_ERROR: 57,
} as const;

const ERROR_NAMES: Record<number, string> = {
  20: 'bad format',
  21: 'unexpected telegram',
  22: 'unknown telegram',
  23: 'no privilege',
  24: 'wrong parameter',
  46: 'wrong DNC status',
  49: 'login refused',
  50: 'bad parameter',
  56: 'operating mode',
  57: 'no next error',
  58: 'access timeout',
  67: 'not activated',
  80: 'too many open TCP connections',
  81: 'no free handle',
};

/** The execution mode (R_RI 23), in the words Chatter shows */
export const EXEC_MODES = ['MANUAL', 'MDI', 'REFERENCE', 'SINGLE_BLOCK', 'AUTOMATIC'] as const;

/** The program status (R_RI 26) */
export const PROGRAM_STATUSES = [
  'STARTED', 'STOPPED', 'FINISHED', 'CANCELLED', 'INTERRUPTED', 'ERROR', 'ERROR_CLEARED', 'IDLE',
] as const;
export type ProgramStatus = typeof PROGRAM_STATUSES[number];

// ============================================
// Telegrams
// ============================================

export interface Telegram {
  command: string;
  payload: Buffer;
}

const ALLOWED_COMMANDS = new Set<string>(READ_ONLY_COMMANDS);
const ALLOWED_SYSTEM_COMMANDS = new Set<number>(SET_BUFFER_COMMANDS.map(option => option.code));

/** Throws for any command that could change the control */
export function checkReadOnly(command: string, payload: Buffer): void {
  if (!ALLOWED_COMMANDS.has(command)) throw new Error(`${command} is not a read-only LSV2 command`);
  if (command === 'C_CC' && (payload.length !== 2 || !ALLOWED_SYSTEM_COMMANDS.has(payload.readUInt16BE(0)))) {
    throw new Error('Only the telegram size may be set with C_CC');
  }
}

/**
 * A request to the control. This is the only way to build one: a command that is not in READ_ONLY_COMMANDS,
 * or a payload that could change the control, throws here.
 */
export function encodeRequest(command: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  checkReadOnly(command, payload);
  return frame(command, payload);
}

/** An answer of the control (T_xx or S_xx), for the fake controls of the tests. It cannot build a request. */
export function encodeAnswer(answer: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (!/^[TS]_[A-Z]{2}$/.test(answer)) throw new Error(`"${answer}" is not an LSV2 answer`);
  return frame(answer, payload);
}

function frame(command: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_LENGTH);
  header.writeUInt32BE(payload.length, 0);
  header.write(command, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

/**
 * Collects the bytes from the socket and cuts them into telegrams.
 * TCP may split one telegram into several chunks, or put two into one.
 */
export class TelegramReader {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): void {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
  }

  /** The next whole telegram, or null while it has not all arrived */
  next(): Telegram | null {
    if (this.buffered.length < HEADER_LENGTH) return null;
    const length = this.buffered.readUInt32BE(0);
    if (this.buffered.length < HEADER_LENGTH + length) return null;
    const telegram = {
      command: this.buffered.toString('latin1', 4, HEADER_LENGTH),
      payload: Buffer.from(this.buffered.subarray(HEADER_LENGTH, HEADER_LENGTH + length)),
    };
    this.buffered = this.buffered.subarray(HEADER_LENGTH + length);
    return telegram;
  }

  clear(): void {
    this.buffered = Buffer.alloc(0);
  }
}

// ============================================
// Errors
// ============================================

/** The control answered T_ER or T_BD */
export class Lsv2Refused extends Error {
  constructor(readonly request: string, readonly errorType: number, readonly code: number) {
    const name = ERROR_NAMES[code];
    super(`${request}: the control answered error ${code}${name ? ` (${name})` : ''}`);
    this.name = 'Lsv2Refused';
  }
}

export function refusalOf(request: string, payload: Buffer): Lsv2Refused {
  return new Lsv2Refused(request, payload.length >= 1 ? payload[0] : -1, payload.length >= 2 ? payload[1] : -1);
}

/** True when the control does not offer this request at all, so asking again is no use */
export function isUnsupported(error: unknown): boolean {
  return error instanceof Lsv2Refused
    && (error.code === LSV2_ERROR.UNKNOWN_TELEGRAM || error.code === LSV2_ERROR.WRONG_PARAMETER);
}

// ============================================
// Payloads
// ============================================

/** A text with a null byte at the end */
export function cString(text: string): Buffer {
  return Buffer.concat([Buffer.from(text, 'latin1'), Buffer.from([0])]);
}

export function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value);
  return buffer;
}

/** Latin-1 text without the null bytes and spaces at the end */
function text(buffer: Buffer): string {
  return buffer.toString('latin1').replace(/\0+$/, '').trimEnd();
}

function nullSeparated(buffer: Buffer): string[] {
  return buffer.toString('latin1').split('\0');
}

function needLength(payload: Buffer, length: number, what: string): void {
  if (payload.length < length) throw new Error(`${what}: ${payload.length} bytes, expected at least ${length}`);
}

// ============================================
// Decoders
// ============================================

export interface ControlVersion {
  /** For example "TNC640" or "iTNC530" */
  control: string;
  /** For example "340595 10 SP2" */
  ncSoftware: string;
  plc: string;
}

/** R_VR without a parameter: control, NC software, PLC, [SPLC,] option bits, separated by null bytes */
export function decodeVersion(payload: Buffer): ControlVersion {
  const [control = '', ncSoftware = '', plc = ''] = text(payload).split('\0');
  return { control: control.trim(), ncSoftware: ncSoftware.trim(), plc: plc.trim() };
}

/** The family of the control, from its name */
export type ControlFamily = 'iTNC 530' | 'TNC 640' | 'TNC 620' | 'TNC 320' | 'TNC 128' | 'TNC7' | 'lathe' | 'MillPlus' | 'unknown';

export function controlFamily(control: string): ControlFamily {
  const name = control.replace(/\s/g, '').toUpperCase();
  if (name.startsWith('ITNC530')) return 'iTNC 530';
  if (name.startsWith('TNC640')) return 'TNC 640';
  if (name.startsWith('TNC620')) return 'TNC 620';
  if (name.startsWith('TNC320')) return 'TNC 320';
  if (name.startsWith('TNC128')) return 'TNC 128';
  if (name.startsWith('TNC7')) return 'TNC7';
  if (name.startsWith('CNCPILOT') || name.startsWith('MANUALPLUS')) return 'lathe';
  if (name.startsWith('MILLPLUS')) return 'MillPlus';
  return 'unknown';
}

/** R_PR, 120 or 124 bytes. Chatter needs only the biggest telegram the control takes. */
export function decodeMaxBlockLength(payload: Buffer): number {
  if (payload.length !== 120 && payload.length !== 124) {
    throw new Error(`system parameters: ${payload.length} bytes, expected 120 or 124`);
  }
  return payload.readUInt16BE(98);
}

/** The biggest telegram size that both sides take, and the C_CC code that sets it */
export function bufferSizeFor(maxBlockLength: number): { size: number; code: number } | null {
  return SET_BUFFER_COMMANDS.find(option => maxBlockLength >= option.size) ?? null;
}

/** R_RI 23 */
export function decodeExecMode(payload: Buffer): string {
  needLength(payload, 2, 'execution mode');
  const code = payload.readUInt16BE(0);
  return EXEC_MODES[code] ?? `UNKNOWN_${code}`;
}

/** R_RI 26 */
export function decodeProgramStatus(payload: Buffer): ProgramStatus | `UNKNOWN_${number}` {
  needLength(payload, 2, 'program status');
  const code = payload.readUInt16BE(0);
  return PROGRAM_STATUSES[code] ?? `UNKNOWN_${code}`;
}

export interface ProgramStack {
  /** The block number in the current program */
  line: number;
  /** The program selected in Program Run, for example TNC:\nc_prog\PART.h */
  main: string;
  /** The program that runs now: the main program, or one it called */
  current: string;
}

/** R_RI 24: [u32 line][main program\0][current program\0] */
export function decodeProgramStack(payload: Buffer): ProgramStack {
  needLength(payload, 4, 'program stack');
  const [main = '', current = ''] = nullSeparated(payload.subarray(4));
  return { line: payload.readUInt32BE(0), main: main.trim(), current: current.trim() };
}

export interface Overrides {
  /** Percent */
  feed: number;
  spindle: number;
  rapid: number;
}

/** R_RI 25: feed, spindle and rapid override, each a u32 in hundredths of a percent */
export function decodeOverrides(payload: Buffer): Overrides {
  needLength(payload, 12, 'overrides');
  return {
    feed: payload.readUInt32BE(0) / 100,
    spindle: payload.readUInt32BE(4) / 100,
    rapid: payload.readUInt32BE(8) / 100,
  };
}

export interface SpindleTool {
  number: number;
  index: number;
  axis: string;
  length?: number;
  radius?: number;
}

/** R_RI 51: [u32 tool][u16 index][u16 axis 0/1/2 = X/Y/Z][length][radius]. pyLSV2 reads the two doubles little-endian. */
export function decodeSpindleTool(payload: Buffer): SpindleTool {
  needLength(payload, 8, 'tool in spindle');
  const axisCode = payload.readUInt16BE(6);
  const tool: SpindleTool = {
    number: payload.readUInt32BE(0),
    index: payload.readUInt16BE(4),
    axis: ['X', 'Y', 'Z'][axisCode] ?? `UNKNOWN_${axisCode}`,
  };
  if (payload.length >= 24) {
    tool.length = payload.readDoubleLE(8);
    tool.radius = payload.readDoubleLE(16);
  }
  return tool;
}

export interface NcError {
  errorClass: number;
  group: number;
  number: number;
  text: string;
}

/** R_RI 27 and 28: [u16 class][u16 group][i32 number][text] */
export function decodeNcError(payload: Buffer): NcError {
  needLength(payload, 8, 'NC error');
  return {
    errorClass: payload.readUInt16BE(0),
    group: payload.readUInt16BE(2),
    number: payload.readInt32BE(4),
    text: text(payload.subarray(8)),
  };
}

/** TNC:\nc_prog\demo\PART.h gives PART.h: the name the operator sees */
export function programFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}
