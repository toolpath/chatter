import net from 'net';
import type { MachineSimulator, MachineState } from './simulator.js';

/**
 * Fake HEIDENHAIN TNC control on the LSV2 port (19000).
 *
 * A telegram is [u32 big-endian payload length][4 ASCII characters][payload]; an error answer is
 * T_ER with [error type][error code]. The layouts follow the public pyLSV2 documentation, the same
 * facts Chatter's connector uses (apps/server/src/machines/heidenhain/lsv2Protocol.ts).
 *
 * The control answers the version, the system parameters, the logins (INSPECT and DNC; nothing else),
 * and the run info: execution mode, program status, program stack, overrides and tool in spindle.
 * An iTNC 530 also gives its error list; a TNC 640 answers "unknown telegram", as a real one does.
 */

export type HeidenhainControl = 'TNC640' | 'iTNC530';

const VERSIONS: Record<HeidenhainControl, string> = {
  TNC640: ['TNC640', '340595 10 SP2', 'PLCBASIS_640', '010101010000000000000000', ''].join('\0'),
  iTNC530: ['iTNC530', '340490 08 SP6', 'PLCBASIS_530', '010101010000000000000000', ''].join('\0'),
};

const ERROR = {
  UNKNOWN_TELEGRAM: 22,
  NO_PRIVILEGE: 23,
  WRONG_PARAMETER: 24,
  NO_LOGIN: 49,
  NO_NEXT_ERROR: 57,
} as const;

const LOGINS = new Set(['INSPECT', 'DNC']);
const SET_BUFFER_CODES = new Set([3, 4, 5, 6, 7]);

const EXEC_MODE = { MANUAL: 0, MDI: 1, AUTOMATIC: 4 } as const;
const PROGRAM_STATUS = { STARTED: 0, STOPPED: 1, FINISHED: 2, ERROR: 5, IDLE: 7 } as const;

const HEADER_LENGTH = 8;

export function telegram(command: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(HEADER_LENGTH);
  header.writeUInt32BE(payload.length, 0);
  header.write(command, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

const ok = () => telegram('T_OK');
const refuse = (code: number) => telegram('T_ER', Buffer.from([1, code]));

function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value);
  return buffer;
}

/** The execution mode as the control reports it */
export function execModeOf(state: MachineState): number {
  if (state.mode === 'MEMORY') return EXEC_MODE.AUTOMATIC;
  if (state.mode === 'MDI') return EXEC_MODE.MDI;
  return EXEC_MODE.MANUAL;
}

/**
 * The program status. The simulator counts a part and then loads the next blank (READY),
 * which on a TNC is a program that ended with M30: FINISHED. Setup (READY in MDI) is IDLE.
 */
export function programStatusOf(state: MachineState): number {
  switch (state.execution) {
    case 'ACTIVE': return PROGRAM_STATUS.STARTED;
    case 'INTERRUPTED': return PROGRAM_STATUS.STOPPED;
    case 'STOPPED': return PROGRAM_STATUS.ERROR;
    case 'READY': return state.mode === 'MEMORY' ? PROGRAM_STATUS.FINISHED : PROGRAM_STATUS.IDLE;
  }
}

function programPath(state: MachineState): string {
  return `TNC:\\nc_prog\\${state.program.name}.h`;
}

function programStack(state: MachineState): Buffer {
  const line = Buffer.alloc(4);
  // The block of the tool call of the step that runs, a little like a real program
  line.writeUInt32BE(state.toolNumber * 10);
  const path = programPath(state);
  return Buffer.concat([line, Buffer.from(`${path}\0${path}\0`, 'latin1')]);
}

function overrides(): Buffer {
  const payload = Buffer.alloc(12);
  payload.writeUInt32BE(100 * 100, 0);
  payload.writeUInt32BE(100 * 100, 4);
  payload.writeUInt32BE(100 * 100, 8);
  return payload;
}

function spindleTool(state: MachineState): Buffer {
  const payload = Buffer.alloc(24);
  payload.writeUInt32BE(state.toolNumber, 0);
  payload.writeUInt16BE(0, 4);
  payload.writeUInt16BE(2, 6); // tool axis Z
  payload.writeDoubleLE(80 + state.toolNumber, 8);
  payload.writeDoubleLE(5, 16);
  return payload;
}

function errorMessage(state: MachineState): Buffer | null {
  if (!state.alarm) return null;
  const head = Buffer.alloc(8);
  head.writeUInt16BE(1, 0);
  head.writeUInt16BE(0, 2);
  head.writeInt32BE(Number.parseInt(state.alarm.code, 10) || 0, 4);
  return Buffer.concat([head, Buffer.from(`${state.alarm.text}\0`, 'latin1')]);
}

/** One client connection: its logins and where it is in the error list */
class Lsv2Session {
  private readonly logins = new Set<string>();
  private errorListRead = false;

  constructor(private readonly control: HeidenhainControl, private readonly simulator: MachineSimulator) {}

  answer(command: string, payload: Buffer): Buffer {
    switch (command) {
      case 'A_LG': return this.login(payload);
      case 'A_LO': this.logins.clear(); return ok();
      case 'R_VR': return this.needs('INSPECT') ?? (payload.length === 0
        ? telegram('S_VR', Buffer.from(VERSIONS[this.control], 'latin1'))
        : refuse(ERROR.WRONG_PARAMETER));
      case 'R_PR': return this.needs('INSPECT') ?? telegram('S_PR', systemParameters());
      case 'C_CC': return payload.length === 2 && SET_BUFFER_CODES.has(payload.readUInt16BE(0)) ? ok() : refuse(ERROR.WRONG_PARAMETER);
      case 'R_RI': return payload.length < 2 ? refuse(ERROR.WRONG_PARAMETER) : this.needs('DNC') ?? this.runInfo(payload.readUInt16BE(0));
      default: return refuse(ERROR.UNKNOWN_TELEGRAM);
    }
  }

  private login(payload: Buffer): Buffer {
    const name = payload.toString('latin1').split('\0')[0];
    if (!LOGINS.has(name)) return refuse(ERROR.NO_LOGIN);
    this.logins.add(name);
    return ok();
  }

  private needs(login: string): Buffer | null {
    return this.logins.has(login) ? null : refuse(ERROR.NO_PRIVILEGE);
  }

  private runInfo(parameter: number): Buffer {
    const state = this.simulator.getState();
    switch (parameter) {
      case 23: return telegram('S_RI', u16(execModeOf(state)));
      case 24: return telegram('S_RI', programStack(state));
      case 25: return telegram('S_RI', overrides());
      case 26: return telegram('S_RI', u16(programStatusOf(state)));
      case 27:
      case 28: return this.errorList(parameter === 27, state);
      case 51: return telegram('S_RI', spindleTool(state));
      default: return refuse(ERROR.WRONG_PARAMETER);
    }
  }

  /** The simulator has at most one alarm: the first request gives it, the next says there is no other */
  private errorList(first: boolean, state: MachineState): Buffer {
    if (this.control !== 'iTNC530') return refuse(ERROR.UNKNOWN_TELEGRAM);
    if (first) this.errorListRead = false;
    const message = errorMessage(state);
    if (!message || this.errorListRead) return refuse(ERROR.NO_NEXT_ERROR);
    this.errorListRead = true;
    return telegram('S_RI', message);
  }
}

/** R_PR: 120 bytes. Chatter reads the biggest telegram size at byte 98. */
function systemParameters(): Buffer {
  const payload = Buffer.alloc(120);
  payload.writeUInt32BE(10000, 4); // markers
  payload.writeUInt32BE(10000, 44); // words
  payload.writeUInt8(3, 96); // LSV2 version
  payload.writeUInt16BE(4096, 98);
  return payload;
}

/**
 * A TNC that takes LSV2 only through SSH: it takes the TCP connection on port 19000, but never answers.
 * (Seen on a real TNC 640; pyLSV2 gets no answer either.)
 */
export function startSilentLsv2Server(host: string, port: number): net.Server {
  const server = net.createServer(socket => {
    socket.on('data', () => undefined);
    socket.on('error', () => socket.destroy());
  });
  server.listen(port, host);
  return server;
}

export function startHeidenhainServer(simulator: MachineSimulator, control: HeidenhainControl, host: string, port: number): net.Server {
  const server = net.createServer(socket => {
    const session = new Lsv2Session(control, simulator);
    let buffered = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= HEADER_LENGTH) {
        const length = buffered.readUInt32BE(0);
        if (buffered.length < HEADER_LENGTH + length) break;
        const command = buffered.toString('latin1', 4, HEADER_LENGTH);
        const payload = buffered.subarray(HEADER_LENGTH, HEADER_LENGTH + length);
        buffered = buffered.subarray(HEADER_LENGTH + length);
        if (!socket.destroyed) socket.write(session.answer(command, payload));
      }
    });
    socket.on('error', () => socket.destroy());
  });
  server.listen(port, host);
  return server;
}
