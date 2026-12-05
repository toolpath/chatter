import { Lsv2Connection, openLsv2Stream, startInspectSession, type Lsv2ConnectionOptions } from './lsv2Client.js';
import {
  cString,
  decodeAxisPositions,
  decodeExecMode,
  decodePlcLayout,
  LOGIN,
  plcMemoryRequest,
  RUN_INFO,
  u16,
  type ControlVersion,
  type PlcLayout,
} from './lsv2Protocol.js';
import { MAX_PLC_READ, PLC_READS, plcReadFor, plcReadTableName, type PlcReadTable } from './plcReads.js';
import type { Lsv2Stream } from './lsv2Transport.js';

/** The answer to one PLC memory read */
export interface PlcMemoryRead {
  address: number;
  /** The bytes Chatter asked for */
  length: number;
  /** The bytes the control gave: fewer than `length` when the answer is short. Never padded. */
  bytes: Buffer;
  short: boolean;
}

/**
 * Reads PLC memory (R_MB) over one LSV2 connection, and only reads it.
 *
 * Before a byte goes out, a read must: come after the PLCDEBUG login, be 1 to 255 bytes, lie fully inside a range
 * of the read table of the connection (PLC_READS, a table in the code), and lie inside the region that the control
 * reported with R_PR. The encoder checks the range of the table again (checkReadOnly in lsv2Protocol.ts).
 *
 * [U] Whether every control takes INSPECT and then PLCDEBUG on one connection. The recording of 2026-12-04 did so.
 * Not used by the connector yet.
 */
export class Lsv2PlcReader {
  /** The stream on which the PLCDEBUG login holds. A dropped or closed connection ends the login. */
  private plcDebugStream: number | null = null;

  constructor(
    private readonly connection: Lsv2Connection,
    readonly version: ControlVersion,
    /** The PLC memory regions from R_PR. Null when the control did not report them: then every read is refused. */
    readonly layout: PlcLayout | null,
    /** The raw answer to R_PR, or null */
    readonly systemParameters: Buffer | null = null,
  ) {}

  /** The SSH host key fingerprint of the control, when the reader goes through an SSH tunnel */
  get hostKey(): string | undefined {
    return this.connection.hostKey;
  }

  get isOpen(): boolean {
    return this.connection.isOpen;
  }

  /** The only PLC memory that this reader may read: the table of its connection */
  get plcReads(): PlcReadTable {
    return this.connection.plcReads;
  }

  get isPlcDebug(): boolean {
    return this.plcDebugStream !== null && this.plcDebugStream === this.connection.streamId;
  }

  /** The second login on the same connection. A refusal throws Lsv2Refused, and reads stay refused. */
  async loginPlcDebug(): Promise<void> {
    const stream = this.connection.streamId;
    await this.connection.request('A_LG', cString(LOGIN.PLCDEBUG), 'T_OK');
    this.plcDebugStream = stream;
  }

  async readPlcMemory(address: number, length: number): Promise<PlcMemoryRead> {
    this.checkRead(address, length);
    const bytes = await this.connection.request('R_MB', plcMemoryRequest(address, length), 'S_MB');
    if (bytes.length > length) throw new Error(`R_MB: the control gave ${bytes.length} bytes, but Chatter asked for ${length}`);
    return { address, length, bytes, short: bytes.length < length };
  }

  /** R_RI 23, for example AUTOMATIC. Run info that reads only. */
  async readExecMode(): Promise<string> {
    return decodeExecMode(await this.connection.request('R_RI', u16(RUN_INFO.EXEC_STATE), 'S_RI'));
  }

  /** R_RI 22: the axis positions, as the control writes them. Run info that reads only. */
  async readAxisPositions(): Promise<Record<string, string>> {
    return decodeAxisPositions(await this.connection.request('R_RI', u16(RUN_INFO.AXIS_POSITIONS), 'S_RI'));
  }

  /** Log out of every login (an empty A_LO). Then the reader reads no PLC memory. */
  async logout(): Promise<void> {
    this.plcDebugStream = null;
    await this.connection.request('A_LO', Buffer.alloc(0), 'T_OK');
  }

  close(): void {
    this.plcDebugStream = null;
    this.connection.close();
  }

  private checkRead(address: number, length: number): void {
    if (!this.isPlcDebug) throw new Error('Log in as PLCDEBUG before a PLC memory read');
    if (!Number.isInteger(length) || length < 1 || length > MAX_PLC_READ) {
      throw new Error(`A PLC memory read is from 1 to ${MAX_PLC_READ} bytes, not ${length}`);
    }
    const table = this.connection.plcReads;
    const read = plcReadFor(address, length, table);
    if (!read) throw new Error(`${length} bytes from PLC address ${address} are not in ${plcReadTableName(table) ?? 'the PLC read table'}`);
    if (!this.layout) throw new Error('The control did not report its PLC memory layout (R_PR), so Chatter reads no PLC memory');
    const region = this.layout[read.region];
    if (address < region.start || address + length > region.end) {
      throw new Error(`${length} bytes from PLC address ${address} are not inside the ${read.region} region that the control reported`);
    }
  }
}

/**
 * Connect and log in as INSPECT. Call loginPlcDebug() before the first read.
 * `plcReads` is the only PLC memory that the reader may read: PLC_READS for the connector.
 */
export async function openPlcReader(
  options: Lsv2ConnectionOptions,
  openStream: (options: Lsv2ConnectionOptions) => Promise<Lsv2Stream> = openLsv2Stream,
  plcReads: PlcReadTable = PLC_READS,
): Promise<Lsv2PlcReader> {
  const connection = new Lsv2Connection(options, openStream, plcReads);
  await connection.connect();
  try {
    const { version, systemParameters } = await startInspectSession(connection, options);
    return new Lsv2PlcReader(connection, version, systemParameters ? decodePlcLayout(systemParameters) : null, systemParameters);
  } catch (error) {
    connection.close();
    throw error;
  }
}
