import type { Duplex } from 'stream';
import {
  bufferSizeFor,
  controlFamily,
  cString,
  decodeExecMode,
  decodeMaxBlockLength,
  decodeNcError,
  decodeOverrides,
  decodeProgramStack,
  decodeProgramStatus,
  decodeSpindleTool,
  decodeVersion,
  DEFAULT_BUFFER_SIZE,
  encodeRequest,
  LOGIN,
  LSV2_ERROR,
  Lsv2Refused,
  refusalOf,
  RUN_INFO,
  TelegramReader,
  u16,
  type ControlFamily,
  type ControlVersion,
  type NcError,
  type Overrides,
  type ProgramStack,
  type SpindleTool,
  type Telegram,
} from './lsv2Protocol.js';
import { openSshTunnel, openTcpStream, type Lsv2Stream, type SshTunnelOptions } from './lsv2Transport.js';
import { PLC_READS, type PlcReadTable } from './plcReads.js';

/** At most this many errors are read from the error list in one poll */
const MAX_NC_ERRORS = 50;

export interface Lsv2ConnectionOptions {
  host: string;
  /** The LSV2 port: on the network, or on the control's own 127.0.0.1 through the SSH tunnel */
  port: number;
  /** The time limit to connect, and for each answer */
  timeoutMs: number;
  /** Reach the LSV2 port through an SSH tunnel */
  ssh?: SshTunnelOptions;
}

/** Open the byte stream to the LSV2 port, straight or through SSH */
export function openLsv2Stream(options: Lsv2ConnectionOptions): Promise<Lsv2Stream> {
  return options.ssh
    ? openSshTunnel(options.host, options.port, options.ssh, options.timeoutMs)
    : openTcpStream(options.host, options.port, options.timeoutMs);
}

/**
 * One connection to the LSV2 port of a control: a TCP socket, or a channel of an SSH tunnel.
 * It sends one telegram at a time and waits for the answer.
 * A timeout or a stream error closes the connection (and the SSH tunnel under it):
 * after a lost answer, the next bytes could belong to it.
 */
export class Lsv2Connection {
  private socket: Duplex | null = null;
  private closeStream: (() => void) | null = null;
  /** The SSH host key fingerprint of the control, when the connection goes through SSH */
  hostKey: string | undefined;
  private readonly reader = new TelegramReader();
  private waiting: { resolve: (telegram: Telegram) => void; reject: (error: Error) => void } | null = null;
  /** Requests wait here, so only one is on the wire at a time */
  private queue: Promise<unknown> = Promise.resolve();
  /** The biggest telegram the control takes from us */
  private bufferSize = DEFAULT_BUFFER_SIZE;
  /** Counts the streams that connect() opened */
  private streams = 0;

  constructor(
    private readonly options: Lsv2ConnectionOptions,
    private readonly openStream: (options: Lsv2ConnectionOptions) => Promise<Lsv2Stream> = openLsv2Stream,
    /** The only PLC memory that this connection may read (R_MB). The connector keeps PLC_READS. */
    readonly plcReads: PlcReadTable = PLC_READS,
  ) {}

  get isOpen(): boolean {
    return this.socket !== null;
  }

  /** A new number for each stream that connect() opens, and null while no stream is open. A login holds for one stream only. */
  get streamId(): number | null {
    return this.socket ? this.streams : null;
  }

  async connect(): Promise<void> {
    this.close();
    const opened = await this.openStream(this.options);
    const socket = opened.stream;
    this.streams += 1;
    this.socket = socket;
    this.closeStream = opened.close;
    this.hostKey = opened.hostKey;
    this.reader.clear();
    socket.on('data', (chunk: Buffer) => {
      if (this.socket === socket) this.onData(chunk);
    });
    socket.on('error', (error: Error) => {
      if (this.socket === socket) this.fail(error);
    });
    socket.on('close', () => {
      if (this.socket === socket) this.fail(new Error(this.options.ssh ? 'The SSH tunnel to the control closed' : 'The control closed the connection'));
    });
  }

  /** Send one telegram, and return the payload of the expected answer. A T_ER answer throws Lsv2Refused. */
  request(command: string, payload: Buffer, expected: string): Promise<Buffer> {
    const next = this.queue.then(() => this.send(command, payload, expected));
    // The next request waits for this one, whatever its result
    this.queue = next.catch(() => undefined);
    return next;
  }

  setBufferSize(size: number): void {
    this.bufferSize = size;
  }

  close(): void {
    this.socket = null;
    this.reader.clear();
    this.endStream();
    this.rejectWaiting(new Error('Connection closed'));
  }

  /** Close the stream, and the SSH connection under it */
  private endStream(): void {
    const closeStream = this.closeStream;
    this.closeStream = null;
    closeStream?.();
  }

  private async send(command: string, payload: Buffer, expected: string): Promise<Buffer> {
    // Build the telegram first: a command that could change the control throws here, before any check of the socket
    const telegram = encodeRequest(command, payload, this.plcReads);
    const socket = this.socket;
    if (!socket) throw new Error('Not connected');
    if (telegram.length > this.bufferSize) {
      throw new Error(`${command}: a telegram of ${telegram.length} bytes is bigger than the agreed ${this.bufferSize}`);
    }

    const answer = await new Promise<Telegram>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        this.close();
        reject(new Error(`${command}: no answer within ${this.options.timeoutMs} ms`));
      }, this.options.timeoutMs);
      this.waiting = {
        resolve: received => { clearTimeout(timer); resolve(received); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      socket.write(telegram);
      this.deliver();
    });

    if (answer.command === 'T_ER' || answer.command === 'T_BD') throw refusalOf(command, answer.payload);
    if (answer.command !== expected) {
      // The answer does not fit the question, so the stream cannot be trusted
      this.close();
      throw new Error(`${command}: expected ${expected}, got ${answer.command}`);
    }
    return answer.payload;
  }

  private onData(chunk: Buffer): void {
    try {
      this.reader.push(chunk);
    } catch (error) {
      this.fail(error as Error);
      return;
    }
    this.deliver();
  }

  private deliver(): void {
    if (!this.waiting) return;
    let telegram: Telegram | null;
    try {
      telegram = this.reader.next();
    } catch (error) {
      this.fail(error as Error);
      return;
    }
    if (!telegram) return;
    const waiting = this.waiting;
    this.waiting = null;
    waiting.resolve(telegram);
  }

  private fail(error: Error): void {
    this.socket = null;
    this.endStream();
    this.reader.clear();
    this.rejectWaiting(error);
  }

  private rejectWaiting(error: Error): void {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error);
  }
}

/** What the connector reads from a control. Tests give the connector a fake one. */
export interface Lsv2Session {
  readonly version: ControlVersion;
  readonly family: ControlFamily;
  readonly isOpen: boolean;
  /** The SSH host key fingerprint of the control, when the session goes through an SSH tunnel */
  readonly hostKey?: string;
  readExecMode(): Promise<string>;
  readProgramStatus(): Promise<string>;
  readProgramStack(): Promise<ProgramStack>;
  readOverrides(): Promise<Overrides>;
  readSpindleTool(): Promise<SpindleTool>;
  /** The messages in the error window. Throws Lsv2Refused (unknown telegram) where LSV2 does not offer them. */
  readNcErrors(): Promise<NcError[]>;
  close(): void;
}

export type OpenLsv2Session = (
  options: Lsv2ConnectionOptions,
  openStream?: (options: Lsv2ConnectionOptions) => Promise<Lsv2Stream>,
) => Promise<Lsv2Session>;

class ConnectedSession implements Lsv2Session {
  constructor(
    private readonly connection: Lsv2Connection,
    readonly version: ControlVersion,
  ) {}

  get family(): ControlFamily {
    return controlFamily(this.version.control);
  }

  get isOpen(): boolean {
    return this.connection.isOpen;
  }

  get hostKey(): string | undefined {
    return this.connection.hostKey;
  }

  async readExecMode(): Promise<string> {
    return decodeExecMode(await this.runInfo(RUN_INFO.EXEC_STATE));
  }

  async readProgramStatus(): Promise<string> {
    return decodeProgramStatus(await this.runInfo(RUN_INFO.PGM_STATE));
  }

  async readProgramStack(): Promise<ProgramStack> {
    return decodeProgramStack(await this.runInfo(RUN_INFO.SELECTED_PGM));
  }

  async readOverrides(): Promise<Overrides> {
    return decodeOverrides(await this.runInfo(RUN_INFO.OVERRIDE));
  }

  async readSpindleTool(): Promise<SpindleTool> {
    return decodeSpindleTool(await this.runInfo(RUN_INFO.CURRENT_TOOL));
  }

  async readNcErrors(): Promise<NcError[]> {
    const errors: NcError[] = [];
    let parameter: number = RUN_INFO.FIRST_ERROR;
    while (errors.length < MAX_NC_ERRORS) {
      try {
        errors.push(decodeNcError(await this.runInfo(parameter)));
      } catch (error) {
        // "No next error" ends the list, and as the answer to the first request it means no error is shown
        if (error instanceof Lsv2Refused && error.code === LSV2_ERROR.NO_NEXT_ERROR) break;
        throw error;
      }
      parameter = RUN_INFO.NEXT_ERROR;
    }
    return errors;
  }

  close(): void {
    this.connection.close();
  }

  private runInfo(parameter: number): Promise<Buffer> {
    return this.connection.request('R_RI', u16(parameter), 'S_RI');
  }
}

/**
 * Connect and log in: INSPECT, read the version, agree on the telegram size, then DNC.
 * Fails when the DNC login is refused, because the run status needs it.
 */
export const openLsv2Session: OpenLsv2Session = (options, openStream = openLsv2Stream) =>
  openSessionOn(new Lsv2Connection(options, openStream), options);

async function openSessionOn(connection: Lsv2Connection, options: Lsv2ConnectionOptions): Promise<Lsv2Session> {
  await connection.connect();
  try {
    const { version } = await startInspectSession(connection, options);
    try {
      await connection.request('A_LG', cString(LOGIN.DNC), 'T_OK');
    } catch (error) {
      if (error instanceof Lsv2Refused) {
        throw new Error(`The control (${version.control || 'HEIDENHAIN'}) refused the DNC login (error ${error.code}). `
          + 'Chatter needs it to read the run status: the control needs the DNC option (#18), and remote access allowed.', { cause: error });
      }
      throw error;
    }
    return new ConnectedSession(connection, version);
  } catch (error) {
    connection.close();
    throw error;
  }
}

export interface InspectSession {
  version: ControlVersion;
  /** The system parameters (R_PR), or null when the control refused them or Chatter cannot read them */
  systemParameters: Buffer | null;
}

/** On an open connection: log in as INSPECT, read the version and the system parameters, and agree on the telegram size */
export async function startInspectSession(connection: Lsv2Connection, options: Lsv2ConnectionOptions): Promise<InspectSession> {
  await loginInspect(connection, options);
  const version = decodeVersion(await connection.request('R_VR', Buffer.alloc(0), 'S_VR'));
  const systemParameters = await agreeOnBufferSize(connection);
  return { version, systemParameters };
}

/** A TNC7 holds each new LSV2 connection until someone clicks "Allow once" or "Allow always" on its screen */
const APPROVAL_HINT = 'The control may wait for someone to allow the connection: '
  + 'click "Allow always" in the window on the control screen.';

/**
 * The first login. A control that takes TCP on port 19000 but never answers (or closes the connection)
 * waits for the operator to allow the connection, wants LSV2 through SSH, or another client holds its
 * LSV2 session: say so, rather than a bare timeout.
 */
async function loginInspect(connection: Lsv2Connection, options: Lsv2ConnectionOptions): Promise<void> {
  try {
    await connection.request('A_LG', cString(LOGIN.INSPECT), 'T_OK');
  } catch (error) {
    if (error instanceof Lsv2Refused) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(options.ssh
      ? `The control did not answer LSV2 through the SSH tunnel (${reason}). ${APPROVAL_HINT} Or another client holds the session.`
      : `The control did not answer LSV2 (${reason}). ${APPROVAL_HINT} `
        + 'Or it needs LSV2 through SSH (turn on the SSH tunnel), or another client holds the session.', { cause: error });
  }
}

/**
 * A bigger telegram size lets long program paths through. When the control does not tell its limit, 256 stays.
 * Gives the system parameters, or null when the control refused them or Chatter cannot read them.
 */
async function agreeOnBufferSize(connection: Lsv2Connection): Promise<Buffer | null> {
  let systemParameters: Buffer | null = null;
  try {
    const answer = await connection.request('R_PR', Buffer.alloc(0), 'S_PR');
    const option = bufferSizeFor(decodeMaxBlockLength(answer));
    systemParameters = answer;
    if (!option) return systemParameters;
    await connection.request('C_CC', u16(option.code), 'T_OK');
    connection.setBufferSize(option.size);
  } catch (error) {
    // A refusal or an answer Chatter cannot read keeps the 256 bytes. A lost connection is a real failure.
    if (!connection.isOpen) throw error;
  }
  return systemParameters;
}
