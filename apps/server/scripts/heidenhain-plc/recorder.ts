/**
 * The read-only PLC recorder of a HEIDENHAIN TNC7 (Hermle): it reads the PLC survey (PLC_SURVEY_READS) at an
 * interval and writes each sample to a folder, with the event marks of the operator.
 *
 * It only reads. It sends its requests through the PLC reader of Chatter (lsv2PlcReader.ts), so the encoder refuses
 * each command that is not a read, and each R_MB outside PLC_SURVEY_READS or outside the regions of R_PR.
 * It opens no socket and no SSH connection itself (tools/guardrails checks it).
 *
 * The folder:
 *   index.json     written once: the control, the PLC version, the layout, the raw R_PR answer (hex), and the
 *                  ranges: where the bytes of each PLC address are in a sample file
 *   NNNN.bin       the survey bytes of sample NNNN
 *   samples.jsonl  one line for each sample: index, time, mode (R_RI 23), axis positions (R_RI 22), the texts
 *   events.jsonl   one line for each mark: time, label, and the first sample that can show the event
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Lsv2PlcReader } from '../../src/machines/heidenhain/lsv2PlcReader.js';
import type { PlcLayout } from '../../src/machines/heidenhain/lsv2Protocol.js';
import type { PlcRegion } from '../../src/machines/heidenhain/plcReads.js';
import { surveyChunks, type SurveyChunk } from '../../src/machines/heidenhain/plcSurveyReads.js';

/** A byte that the control did not give (a short or refused read) */
export const MISSING_BYTE = 0xee;

/** Where the bytes of a PLC range are in each sample file */
export interface RecordingRange {
  name: string;
  region: PlcRegion;
  address: number;
  length: number;
  /** The first byte in the sample file */
  offset: number;
}

export interface RecordingIndex {
  startedAt: string;
  control: string;
  ncSoftware: string;
  plc: string;
  layout: PlcLayout;
  /** The raw answer to R_PR (S_PR payload), as hex */
  systemParametersHex: string | null;
  sampleBytes: number;
  ranges: RecordingRange[];
}

/** A read that did not give all its bytes */
export interface MissingBytes {
  address: number;
  length: number;
  got: number;
  error?: string;
}

export interface SampleLine {
  index: number;
  /** The time when the sample started */
  time: string;
  readMs: number;
  /** R_RI 23, or null when the control refused it */
  mode: string | null;
  /** R_RI 22, or null when the control refused it */
  positions: Record<string, string> | null;
  /** The texts of the string slots, for example the tool in the spindle */
  texts: Record<string, string>;
  missing?: MissingBytes[];
}

export interface EventLine {
  time: string;
  label: string;
  /** The first sample that can show the event: the sample that is read now, or the next one */
  sample: number;
}

export interface RecordingOptions {
  /** Opens a PLC reader with PLC_SURVEY_READS, logged in as INSPECT */
  openReader: () => Promise<Lsv2PlcReader>;
  /** The output folder: new or empty */
  out: string;
  log?: (line: string) => void;
}

export const sampleFile = (index: number) => `${String(index).padStart(4, '0')}.bin`;

/** The chunks of one range, joined: each range has one place in the file */
function rangesOf(chunks: SurveyChunk[]): RecordingRange[] {
  const ranges: RecordingRange[] = [];
  for (const chunk of chunks) {
    const last = ranges.at(-1);
    if (last && last.name === chunk.name && last.address + last.length === chunk.address) last.length += chunk.length;
    else ranges.push({ name: chunk.name, region: chunk.region, address: chunk.address, length: chunk.length, offset: chunk.offset });
  }
  return ranges;
}

/** The text of a string slot: Latin-1, up to the first null byte */
function slotText(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? bytes.length : end).toString('latin1').trimEnd();
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class PlcRecording {
  private samplesWritten = 0;

  private constructor(
    private reader: Lsv2PlcReader,
    private readonly options: RecordingOptions,
    private readonly chunks: SurveyChunk[],
    readonly index: RecordingIndex,
  ) {}

  /** Connect, read R_VR and R_PR, log in as PLCDEBUG, and write index.json */
  static async start(options: RecordingOptions): Promise<PlcRecording> {
    const log = options.log ?? (() => undefined);
    checkEmptyFolder(options.out);
    const reader = await options.openReader();
    try {
      const { version, layout } = reader;
      log(`Connected: ${version.control} ${version.ncSoftware}, PLC ${version.plc}.`);
      if (reader.hostKey) log(`SSH host key: ${reader.hostKey}. To check it next time, give --ssh-host-key ${reader.hostKey}`);
      if (!layout) throw new Error('The control did not report its PLC memory layout (R_PR). The recorder cannot read PLC memory.');
      await reader.loginPlcDebug();
      log('Logged in as PLCDEBUG. The recorder only reads PLC memory.');
      const chunks = surveyChunks(layout);
      const index: RecordingIndex = {
        startedAt: new Date().toISOString(),
        control: version.control,
        ncSoftware: version.ncSoftware,
        plc: version.plc,
        layout,
        systemParametersHex: reader.systemParameters?.toString('hex') ?? null,
        sampleBytes: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
        ranges: rangesOf(chunks),
      };
      mkdirSync(options.out, { recursive: true });
      writeFileSync(join(options.out, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
      writeFileSync(join(options.out, 'samples.jsonl'), '');
      writeFileSync(join(options.out, 'events.jsonl'), '');
      log(`Each sample reads ${index.sampleBytes} bytes in ${chunks.length} reads. Output: ${options.out}`);
      return new PlcRecording(reader, options, chunks, index);
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  get sampleCount(): number {
    return this.samplesWritten;
  }

  get isConnected(): boolean {
    return this.reader.isOpen;
  }

  /**
   * Read one sample and write it. Gives null when the sample failed (for example a lost connection): then no file
   * is written, and the next sample connects again. Throws when the PLC layout changed after a new connection.
   */
  async sample(): Promise<SampleLine | null> {
    const index = this.samplesWritten;
    if (!this.reader.isOpen && !(await this.reconnect())) return null;
    const started = Date.now();
    const time = new Date(started).toISOString();
    try {
      const mode = await this.reader.readExecMode().catch(error => this.refusedOrThrow(error));
      const positions = await this.reader.readAxisPositions().catch(error => this.refusedOrThrow(error));
      const { bytes, missing } = await this.readSurvey();
      const line: SampleLine = { index, time, readMs: Date.now() - started, mode, positions, texts: this.textsOf(bytes) };
      if (missing.length > 0) line.missing = missing;
      writeFileSync(join(this.options.out, sampleFile(index)), bytes);
      appendFileSync(join(this.options.out, 'samples.jsonl'), `${JSON.stringify(line)}\n`);
      this.samplesWritten += 1;
      return line;
    } catch (error) {
      this.log(`Sample ${index} failed: ${errorText(error)}. The next sample connects again.`);
      this.reader.close();
      return null;
    }
  }

  /** Write an event mark. The label is the text of the operator, for example "hold" or "ovr 50". */
  mark(label: string): EventLine {
    const event: EventLine = { time: new Date().toISOString(), label: label.trim(), sample: this.samplesWritten };
    appendFileSync(join(this.options.out, 'events.jsonl'), `${JSON.stringify(event)}\n`);
    return event;
  }

  /** Log out (an empty A_LO) and close the connection */
  async stop(): Promise<void> {
    if (this.reader.isOpen) await this.reader.logout().catch(error => this.log(`The log out failed: ${errorText(error)}`));
    this.reader.close();
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  /** A refusal of the control gives null. A lost connection throws, so the sample fails. */
  private refusedOrThrow(error: unknown): null {
    if (!this.reader.isOpen) throw error;
    return null;
  }

  private async readSurvey(): Promise<{ bytes: Buffer; missing: MissingBytes[] }> {
    const bytes = Buffer.alloc(this.index.sampleBytes, MISSING_BYTE);
    const missing: MissingBytes[] = [];
    for (const chunk of this.chunks) {
      try {
        const read = await this.reader.readPlcMemory(chunk.address, chunk.length);
        read.bytes.copy(bytes, chunk.offset);
        if (read.short) missing.push({ address: chunk.address, length: chunk.length, got: read.bytes.length });
      } catch (error) {
        if (!this.reader.isOpen) throw error;
        missing.push({ address: chunk.address, length: chunk.length, got: 0, error: errorText(error) });
      }
    }
    return { bytes, missing };
  }

  private textsOf(bytes: Buffer): Record<string, string> {
    const texts: Record<string, string> = {};
    for (const range of this.index.ranges.filter(item => item.region === 'string')) {
      texts[range.name] = slotText(bytes.subarray(range.offset, range.offset + range.length));
    }
    return texts;
  }

  /** True when the reader is open again. Throws only when the PLC layout changed. */
  private async reconnect(): Promise<boolean> {
    this.log('The connection is lost. The recorder connects again.');
    let reader: Lsv2PlcReader;
    try {
      reader = await this.options.openReader();
    } catch (error) {
      this.log(`The recorder cannot connect: ${errorText(error)}. It tries again at the next sample.`);
      return false;
    }
    if (JSON.stringify(reader.layout) !== JSON.stringify(this.index.layout)) {
      reader.close();
      throw new Error('The PLC memory layout changed after the new connection. Start a new recording.');
    }
    this.reader = reader;
    try {
      await reader.loginPlcDebug();
    } catch (error) {
      this.log(`The PLCDEBUG login failed: ${errorText(error)}. The recorder tries again at the next sample.`);
      reader.close();
      return false;
    }
    return true;
  }
}

function checkEmptyFolder(folder: string): void {
  if (existsSync(folder) && readdirSync(folder).length > 0) {
    throw new Error(`The folder ${folder} is not empty. Give a new folder with --out.`);
  }
}

/** Take a sample at each interval until the signal stops the recording. A slow sample starts the next one at once. */
export async function runRecording(recording: PlcRecording, intervalMs: number, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const started = Date.now();
    await recording.sample();
    const wait = Math.max(0, intervalMs - (Date.now() - started));
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, wait);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done);
    });
  }
}

export interface Recording {
  index: RecordingIndex;
  /** The sample files, in the order of their index */
  samples: Buffer[];
  lines: SampleLine[];
  events: EventLine[];
}

const jsonLines = <T>(file: string): T[] => (existsSync(file) ? readFileSync(file, 'utf8') : '')
  .split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as T);

/** Read a recording folder. A sample file of the wrong size stops the read. */
export function readRecording(folder: string): Recording {
  const index = JSON.parse(readFileSync(join(folder, 'index.json'), 'utf8')) as RecordingIndex;
  const files = readdirSync(folder).filter(file => /^\d+\.bin$/.test(file)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const samples = files.map(file => {
    const bytes = readFileSync(join(folder, file));
    if (bytes.length !== index.sampleBytes) throw new Error(`${file} has ${bytes.length} bytes, not ${index.sampleBytes}`);
    return bytes;
  });
  return { index, samples, lines: jsonLines<SampleLine>(join(folder, 'samples.jsonl')), events: jsonLines<EventLine>(join(folder, 'events.jsonl')) };
}
