import net from 'net';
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
  encodeTelegram,
  LOGIN,
  LSV2_ERROR,
  Lsv2Refused,
  READ_ONLY_COMMANDS,
  refusalOf,
  RUN_INFO,
  SET_BUFFER_COMMANDS,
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

/** At most this many errors are read from the error list in one poll */
const MAX_NC_ERRORS = 50;

const ALLOWED_COMMANDS = new Set<string>(READ_ONLY_COMMANDS);
const ALLOWED_SYSTEM_COMMANDS = new Set<number>(SET_BUFFER_COMMANDS.map(option => option.code));

export interface Lsv2ConnectionOptions {
  host: string;
  port: number;
  /** The time limit to connect, and for each answer */
  timeoutMs: number;
}

/**
 * One TCP connection to the LSV2 port of a control. It sends one telegram at a time and waits for the answer.
 * A timeout or a socket error closes the connection: after a lost answer, the next bytes could belong to it.
 */
export class Lsv2Connection {
  private socket: net.Socket | null = null;
  private readonly reader = new TelegramReader();
  private waiting: { resolve: (telegram: Telegram) => void; reject: (error: Error) => void } | null = null;
  /** Requests wait here, so only one is on the wire at a time */
  private queue: Promise<unknown> = Promise.resolve();
  /** The biggest telegram the control takes from us */
  private bufferSize = DEFAULT_BUFFER_SIZE;

  constructor(private readonly options: Lsv2ConnectionOptions) {}

  get isOpen(): boolean {
    return this.socket !== null;
  }

  connect(): Promise<void> {
    this.close();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.options.host, port: this.options.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`No answer from ${this.options.host}:${this.options.port} within ${this.options.timeoutMs} ms`));
      }, this.options.timeoutMs);

      socket.once('connect', () => {
        clearTimeout(timer);
        this.socket = socket;
        this.reader.clear();
        resolve();
      });
      socket.on('data', chunk => {
        if (this.socket === socket) this.onData(chunk);
      });
      socket.on('error', error => {
        clearTimeout(timer);
        if (this.socket === socket) this.fail(error);
        else reject(error);
      });
      socket.on('close', () => {
        if (this.socket === socket) this.fail(new Error('The control closed the connection'));
      });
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
    const socket = this.socket;
    this.socket = null;
    this.reader.clear();
    socket?.destroy();
    this.rejectWaiting(new Error('Connection closed'));
  }

  private async send(command: string, payload: Buffer, expected: string): Promise<Buffer> {
    checkReadOnly(command, payload);
    const socket = this.socket;
    if (!socket) throw new Error('Not connected');
    const telegram = encodeTelegram(command, payload);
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
    this.reader.push(chunk);
    this.deliver();
  }

  private deliver(): void {
    if (!this.waiting) return;
    const telegram = this.reader.next();
    if (!telegram) return;
    const waiting = this.waiting;
    this.waiting = null;
    waiting.resolve(telegram);
  }

  private fail(error: Error): void {
    this.socket?.destroy();
    this.socket = null;
    this.reader.clear();
    this.rejectWaiting(error);
  }

  private rejectWaiting(error: Error): void {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error);
  }
}

/** Throws for any command that could change the control */
export function checkReadOnly(command: string, payload: Buffer): void {
  if (!ALLOWED_COMMANDS.has(command)) throw new Error(`${command} is not a read-only LSV2 command`);
  if (command === 'C_CC' && (payload.length !== 2 || !ALLOWED_SYSTEM_COMMANDS.has(payload.readUInt16BE(0)))) {
    throw new Error('Only the telegram size may be set with C_CC');
  }
}

/** What the connector reads from a control. Tests give the connector a fake one. */
export interface Lsv2Session {
  readonly version: ControlVersion;
  readonly family: ControlFamily;
  readonly isOpen: boolean;
  readExecMode(): Promise<string>;
  readProgramStatus(): Promise<string>;
  readProgramStack(): Promise<ProgramStack>;
  readOverrides(): Promise<Overrides>;
  readSpindleTool(): Promise<SpindleTool>;
  /** The messages in the error window. Throws Lsv2Refused (unknown telegram) where LSV2 does not offer them. */
  readNcErrors(): Promise<NcError[]>;
  close(): void;
}

export type OpenLsv2Session = (options: Lsv2ConnectionOptions) => Promise<Lsv2Session>;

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
export const openLsv2Session: OpenLsv2Session = async options => {
  const connection = new Lsv2Connection(options);
  await connection.connect();
  try {
    await connection.request('A_LG', cString(LOGIN.INSPECT), 'T_OK');
    const version = decodeVersion(await connection.request('R_VR', Buffer.alloc(0), 'S_VR'));
    await agreeOnBufferSize(connection);
    try {
      await connection.request('A_LG', cString(LOGIN.DNC), 'T_OK');
    } catch (error) {
      if (error instanceof Lsv2Refused) {
        throw new Error(`The control (${version.control || 'HEIDENHAIN'}) refused the DNC login (error ${error.code}). `
          + 'Chatter needs it to read the run status: the control needs the DNC option (#18), and remote access allowed.');
      }
      throw error;
    }
    return new ConnectedSession(connection, version);
  } catch (error) {
    connection.close();
    throw error;
  }
};

/** A bigger telegram size lets long program paths through. When the control does not tell its limit, 256 stays. */
async function agreeOnBufferSize(connection: Lsv2Connection): Promise<void> {
  try {
    const maxBlockLength = decodeMaxBlockLength(await connection.request('R_PR', Buffer.alloc(0), 'S_PR'));
    const option = bufferSizeFor(maxBlockLength);
    if (!option) return;
    await connection.request('C_CC', u16(option.code), 'T_OK');
    connection.setBufferSize(option.size);
  } catch (error) {
    // A refusal or an answer Chatter cannot read keeps the 256 bytes. A lost connection is a real failure.
    if (!connection.isOpen) throw error;
  }
}
