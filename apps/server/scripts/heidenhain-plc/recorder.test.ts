import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPlcReader, type Lsv2PlcReader } from '../../src/machines/heidenhain/lsv2PlcReader.js';
import type { PlcLayout } from '../../src/machines/heidenhain/lsv2Protocol.js';
import { SshTunnelError } from '../../src/machines/heidenhain/lsv2Transport.js';
import { PLC_READS } from '../../src/machines/heidenhain/plcReads.js';
import { PLC_SURVEY_READS } from '../../src/machines/heidenhain/plcSurveyReads.js';
import {
  encodeAnswer,
  HERMLE_AXES,
  HERMLE_PLC_LAYOUT,
  hermleSystemParameters,
  hermleTnc7,
  ok,
  onlyReads,
  plcMemory,
  refuse,
  TestControl,
  type Lsv2Answer,
} from '../../src/machines/heidenhain/testSupport.js';
import {
  MAX_AUTH_FAILURES,
  PlcRecording,
  readRecording,
  RECONNECT_MAX_MS,
  runRecording,
  sampleFile,
  sampleNumbers,
  type RecordingIndex,
} from './recorder.js';

/** A small layout, so that a sample takes few reads: it holds the candidates 7264 and 48356 */
const LAYOUT: PlcLayout = { ...HERMLE_PLC_LAYOUT, word: { start: 7000, end: 7600 }, marker: { start: 48200, end: 48600 } };
const SAMPLE_BYTES = 600 + 400 + 7 * 240;
const slot = (name: string) => PLC_READS.find(read => read.name === name)!;

function writeText(memory: Buffer, name: string, text: string): void {
  const { address, length } = slot(name);
  memory.fill(0, address, address + length);
  memory.write(text, address, 'latin1');
}

describe('PlcRecording', () => {
  let control: TestControl;
  let memory: Buffer;
  let folder: string;
  let out: string;
  let lines: string[];

  beforeEach(() => {
    memory = plcMemory();
    writeText(memory, 'tool', 'Spindel:8 T-Nr.:50 Mag.:1 Platz:14');
    writeText(memory, 'plcVersion', 'H366.01.04SP4');
    folder = mkdtempSync(join(tmpdir(), 'plc-recording-'));
    out = join(folder, 'recording');
    lines = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    await control.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  /** Each call of openReader, with the host key that the recording gave */
  let opened: (string | undefined)[];
  /** When set, openReader fails with this error */
  let openError: Error | null;
  /** The SSH host key of each new reader, when set: the fake control has no SSH */
  let hostKey: string | undefined;

  async function start(
    overrides: Parameters<typeof hermleTnc7>[1] = {},
    answer?: Lsv2Answer,
    { table = PLC_SURVEY_READS, key }: { table?: typeof PLC_SURVEY_READS; key?: string } = {},
  ): Promise<PlcRecording> {
    control = new TestControl(answer ?? hermleTnc7(memory, { R_PR: () => hermleSystemParameters(LAYOUT), ...overrides }));
    control.splitAnswers = false;
    const port = await control.start();
    opened = [];
    openError = null;
    hostKey = key;
    return PlcRecording.start({
      openReader: async (pinned?: string): Promise<Lsv2PlcReader> => {
        opened.push(pinned);
        if (openError) throw openError;
        const reader = await openPlcReader({ host: '127.0.0.1', port, timeoutMs: 1000 }, undefined, table);
        const shown = hostKey;
        if (shown) Object.defineProperty(reader, 'hostKey', { get: () => shown });
        return reader;
      },
      out,
      log: line => lines.push(line),
    });
  }

  const index = (): RecordingIndex => JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  const jsonLines = (file: string) => readFileSync(join(out, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  /** The byte of the sample file at a PLC address, through the index */
  const byteAt = (sample: Buffer, address: number) => {
    const range = index().ranges.find(item => address >= item.address && address < item.address + item.length)!;
    return sample[range.offset + address - range.address];
  };

  it('logs in as INSPECT, reads R_VR and R_PR, then logs in as PLCDEBUG, and writes the index once', async () => {
    const recording = await start();
    expect(control.commands().map(command => command.split(' ')[0])).toEqual(['A_LG', 'R_VR', 'R_PR', 'C_CC', 'A_LG']);
    expect(control.commands().at(-1)).toBe('A_LG PLCDEBUG\0');
    expect(index()).toMatchObject({
      control: 'TNC7',
      plc: 'H366.01.04SP4',
      layout: LAYOUT,
      systemParametersHex: hermleSystemParameters(LAYOUT).subarray(8).toString('hex'),
      sampleBytes: SAMPLE_BYTES,
    });
    expect(index().ranges.slice(0, 2)).toEqual([
      { name: 'words', region: 'word', address: 7000, length: 600, offset: 0 },
      { name: 'markers', region: 'marker', address: 48200, length: 400, offset: 600 },
    ]);
    await recording.stop();
  });

  it('writes one file of PLC bytes and one line for each sample, with the bytes of that moment', async () => {
    const recording = await start();
    memory[48356] = 0xff;
    await recording.sample();
    memory[48356] = 0x00;
    memory[7264] = 0xff;
    writeText(memory, 'tool', 'Spindel:8 T-Nr.:12 Mag.:1 Platz:3');
    await recording.sample();
    await recording.stop();

    expect(readdirSync(out).sort()).toEqual(['0000.bin', '0001.bin', 'events.jsonl', 'index.json', 'samples.jsonl']);
    const [first, second] = [0, 1].map(sample => readFileSync(join(out, `000${sample}.bin`)));
    expect(first.length).toBe(SAMPLE_BYTES);
    expect([byteAt(first, 48356), byteAt(second, 48356)]).toEqual([0xff, 0x00]);
    expect(byteAt(second, 7264)).toBe(0xff);
    expect(byteAt(first, 7001)).toBe(7001 & 0xff);

    const samples = jsonLines('samples.jsonl');
    expect(samples.map(sample => sample.index)).toEqual([0, 1]);
    expect(samples[0]).toMatchObject({ mode: 'AUTOMATIC', positions: HERMLE_AXES });
    expect(samples[0].texts).toMatchObject({ tool: 'Spindel:8 T-Nr.:50 Mag.:1 Platz:14', plcVersion: 'H366.01.04SP4' });
    expect(samples[1].texts.tool).toBe('Spindel:8 T-Nr.:12 Mag.:1 Platz:3');
    expect(Date.parse(samples[0].time)).not.toBeNaN();
  });

  it('marks an event with the time and the first sample that can show it', async () => {
    const recording = await start();
    expect(recording.mark('idle')).toMatchObject({ label: 'idle', sample: 0 });
    await recording.sample();
    recording.mark('  hold ');
    await recording.sample();
    recording.mark('resume');
    await recording.stop();
    expect(jsonLines('events.jsonl').map(event => [event.label, event.sample])).toEqual([['idle', 0], ['hold', 1], ['resume', 2]]);
    expect(Date.parse(jsonLines('events.jsonl')[0].time)).not.toBeNaN();
  });

  it('sends only read telegrams of PLC_SURVEY_READS, and logs out at the end', async () => {
    const recording = await start();
    for (let sample = 0; sample < 3; sample++) await recording.sample();
    await recording.stop();
    await control.closed();

    expect(control.received.filter(telegram => !onlyReads(telegram, PLC_SURVEY_READS))).toEqual([]);
    expect(new Set(control.received.map(telegram => telegram.command))).toEqual(new Set(['A_LG', 'R_VR', 'R_PR', 'C_CC', 'R_RI', 'R_MB', 'A_LO']));
    expect(control.commands().at(-1)).toBe('A_LO');
    expect(control.leftoverBytes).toBe(0);
    expect(control.rawBytes).toBe(control.received.reduce((sum, telegram) => sum + 8 + telegram.payload.length, 0));
    // Each R_MB is 1 to 255 bytes, inside the layout that the control reported
    for (const telegram of control.received.filter(item => item.command === 'R_MB')) {
      const address = telegram.payload.readUInt32BE(0);
      const length = telegram.payload[4];
      const inside = Object.values(LAYOUT).some(region => address >= region.start && address + length <= region.end);
      expect(inside && length >= 1 && length <= 255).toBe(true);
    }
  });

  it('fills a short or refused read with 0xEE, and says so in the sample line', async () => {
    const answer = hermleTnc7(memory, { R_PR: () => hermleSystemParameters(LAYOUT) });
    const recording = await start({}, telegram => {
      const address = telegram.command === 'R_MB' ? telegram.payload.readUInt32BE(0) : -1;
      if (address === 7000) return encodeAnswer('S_MB', Buffer.from([1, 2]));
      if (address === 48200) return refuse(52);
      return answer(telegram);
    });
    const line = await recording.sample();
    await recording.stop();
    const sample = readFileSync(join(out, '0000.bin'));
    expect([...sample.subarray(0, 4)]).toEqual([1, 2, 0xee, 0xee]);
    expect(sample[600]).toBe(0xee);
    expect(line?.missing).toEqual([{ address: 7000, length: 255, got: 2 }, { address: 48200, length: 255, got: 0, error: expect.stringContaining('52') }]);
  });

  const disconnected = async (recording: PlcRecording) => {
    while (recording.isConnected) await new Promise(resolve => setTimeout(resolve, 2));
  };

  it('connects again after the control drops the connection, and logs in as PLCDEBUG again', async () => {
    const recording = await start();
    await recording.sample();
    control.dropClients();
    await disconnected(recording);
    await expect(recording.sample()).resolves.toMatchObject({ index: 1 });
    await recording.stop();
    expect(readdirSync(out).filter(file => file.endsWith('.bin'))).toEqual(['0000.bin', '0001.bin']);
    expect(control.commands().filter(command => command === 'A_LG PLCDEBUG\0')).toHaveLength(2);
    expect(lines.some(line => line.includes('connects again'))).toBe(true);
  });

  it('writes no file for a sample that fails, says so, and takes the next sample on a new connection', async () => {
    let fail = true;
    const answer = hermleTnc7(memory, { R_PR: () => hermleSystemParameters(LAYOUT) });
    const recording = await start({}, telegram => {
      if (telegram.command === 'R_MB' && fail) return encodeAnswer('S_RI', Buffer.alloc(2));
      return answer(telegram);
    });
    await expect(recording.sample()).resolves.toBeNull();
    expect(lines.some(line => line.includes('Sample 0 failed'))).toBe(true);
    fail = false;
    await expect(recording.sample()).resolves.toMatchObject({ index: 0 });
    await recording.stop();
    expect(readdirSync(out).filter(file => file.endsWith('.bin'))).toEqual(['0000.bin']);
  });

  it('goes on when it cannot connect again, and tries again at the next sample', async () => {
    const recording = await start();
    await control.stop();
    await disconnected(recording);
    await expect(recording.sample()).resolves.toBeNull();
    expect(lines.some(line => line.includes('cannot connect'))).toBe(true);
    await recording.stop();
  });

  it('stops when the PLC layout changes after a new connection, and closes the new connection', async () => {
    let layout = LAYOUT;
    const recording = await start({ R_PR: () => hermleSystemParameters(layout) });
    control.dropClients();
    await disconnected(recording);
    layout = { ...LAYOUT, word: { start: 7000, end: 7500 } };
    await expect(recording.sample()).rejects.toThrow('PLC memory layout changed');
    await control.closed();
    expect(control.commands().filter(command => command === 'A_LG PLCDEBUG\0')).toHaveLength(1);
    await recording.stop();
  });

  it('stops as a changed layout when the control refuses R_PR after a new connection', async () => {
    let refused = false;
    const recording = await start({ R_PR: () => (refused ? refuse(22) : hermleSystemParameters(LAYOUT)) });
    control.dropClients();
    await disconnected(recording);
    refused = true;
    await expect(recording.sample()).rejects.toThrow('PLC memory layout changed');
    await control.closed();
    await recording.stop();
  });

  it('writes a sample with no mode and no positions when the control refuses R_RI 23 and 22, and stays connected', async () => {
    const recording = await start({ 'R_RI 23': () => refuse(22), 'R_RI 22': () => refuse(22) });
    const line = await recording.sample();
    expect(line).toMatchObject({ index: 0, mode: null, positions: null });
    expect(recording.isConnected).toBe(true);
    expect(readFileSync(join(out, '0000.bin')).length).toBe(SAMPLE_BYTES);
    expect(jsonLines('samples.jsonl')[0]).toMatchObject({ mode: null, positions: null });
    await recording.stop();
  });

  it('does not start with a reader of another PLC read table, and closes it', async () => {
    await expect(start({}, undefined, { table: PLC_READS })).rejects.toThrow('PLC_SURVEY_READS');
    await control.closed();
    expect(control.received.map(telegram => telegram.command)).not.toContain('R_MB');
  });

  describe('a lost connection', () => {
    const lose = async (recording: PlcRecording) => {
      control.dropClients();
      await disconnected(recording);
    };
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

    it('tries again after 1 s, 2 s, 4 s ... up to 60 s, and logs once for the outage', async () => {
      const recording = await start();
      vi.useFakeTimers({ toFake: ['Date'] });
      await lose(recording);
      openError = new Error('connect ECONNREFUSED');
      await expect(recording.sample()).resolves.toBeNull();
      const waits = [1000, 2000, 4000, 8000, 16000, 32000, RECONNECT_MAX_MS, RECONNECT_MAX_MS];
      for (const wait of waits) {
        const tries = opened.length;
        later(wait - 1);
        await expect(recording.sample()).resolves.toBeNull();
        expect(opened.length, `before ${wait} ms`).toBe(tries);
        later(1);
        await expect(recording.sample()).resolves.toBeNull();
        expect(opened.length, `at ${wait} ms`).toBe(tries + 1);
      }
      expect(lines.filter(line => line.includes('cannot connect'))).toHaveLength(1);
      expect(lines.filter(line => line.includes('connection is lost'))).toHaveLength(1);

      openError = null;
      later(RECONNECT_MAX_MS);
      await expect(recording.sample()).resolves.toMatchObject({ index: 0 });
      expect(lines.filter(line => line.includes('connected again'))).toHaveLength(1);
      // A new outage starts with a short wait again, and logs again
      await lose(recording);
      openError = new Error('connect ECONNREFUSED');
      await recording.sample();
      later(1000);
      const tries = opened.length;
      await recording.sample();
      expect(opened.length).toBe(tries + 1);
      expect(lines.filter(line => line.includes('connection is lost'))).toHaveLength(2);
      await recording.stop();
    });

    it(`stops after ${MAX_AUTH_FAILURES} SSH login failures in a row`, async () => {
      const recording = await start();
      vi.useFakeTimers({ toFake: ['Date'] });
      await lose(recording);
      openError = new SshTunnelError('auth', 'The control refused the SSH login.');
      for (let attempt = 1; attempt < MAX_AUTH_FAILURES; attempt++) {
        await expect(recording.sample()).resolves.toBeNull();
        later(RECONNECT_MAX_MS);
      }
      await expect(recording.sample()).rejects.toThrow(`refused the login ${MAX_AUTH_FAILURES} times in a row`);
      await recording.stop();
    });

    it('counts a refused PLCDEBUG login as a login failure, and a failure of another kind starts the count again', async () => {
      let refusePlcDebug = false;
      const recording = await start({ 'A_LG PLCDEBUG': () => (refusePlcDebug ? refuse(49) : ok()) });
      vi.useFakeTimers({ toFake: ['Date'] });
      await lose(recording);
      refusePlcDebug = true;
      for (let attempt = 1; attempt < MAX_AUTH_FAILURES; attempt++) {
        await expect(recording.sample()).resolves.toBeNull();
        later(RECONNECT_MAX_MS);
      }
      openError = new Error('connect ETIMEDOUT');
      await expect(recording.sample()).resolves.toBeNull();
      later(RECONNECT_MAX_MS);
      openError = null;
      for (let attempt = 1; attempt < MAX_AUTH_FAILURES; attempt++) {
        await expect(recording.sample()).resolves.toBeNull();
        later(RECONNECT_MAX_MS);
      }
      await expect(recording.sample()).rejects.toThrow('PLCDEBUG');
      await control.closed();
      await recording.stop();
    });
  });

  describe('the SSH host key', () => {
    it('gives the host key of the first connection to each new connection, and writes it in the index', async () => {
      const recording = await start({}, undefined, { key: 'SHA256:first' });
      expect(opened).toEqual([undefined]);
      expect(index().sshHostKey).toBe('SHA256:first');
      control.dropClients();
      await disconnected(recording);
      await expect(recording.sample()).resolves.toMatchObject({ index: 0 });
      expect(opened).toEqual([undefined, 'SHA256:first']);
      await recording.stop();
    });

    it('stops when a new connection shows another host key, and closes that connection', async () => {
      const recording = await start({}, undefined, { key: 'SHA256:first' });
      control.dropClients();
      await disconnected(recording);
      hostKey = 'SHA256:other';
      await expect(recording.sample()).rejects.toThrow('The SSH host key of the control changed');
      await control.closed();
      await recording.stop();
    });

    it('stops when the tunnel refuses the new connection because the host key changed', async () => {
      const recording = await start({}, undefined, { key: 'SHA256:first' });
      control.dropClients();
      await disconnected(recording);
      openError = new SshTunnelError('hostKey', 'The SSH host key of the control changed: Chatter saved SHA256:first, the control shows SHA256:other.');
      await expect(recording.sample()).rejects.toThrow('The recorder stops');
      await recording.stop();
    });
  });

  it('does not start when the control reports no PLC layout, and reads no PLC memory', async () => {
    await expect(start({ R_PR: () => refuse(22) })).rejects.toThrow('R_PR');
    await control.closed();
    expect(control.received.map(telegram => telegram.command)).not.toContain('R_MB');
  });

  it('does not write into a folder that has files', async () => {
    const recording = await start();
    await recording.stop();
    writeFileSync(join(out, 'other.txt'), 'x');
    await expect(start()).rejects.toThrow('not empty');
  });

  it('prints the SSH host key line only when the reader has one', async () => {
    const recording = await start();
    await recording.stop();
    expect(lines.some(line => line.includes('SSH host key'))).toBe(false);
    expect(lines.some(line => line.includes('only reads'))).toBe(true);
  });

  it('reads back a recording: the index, each sample, the lines and the events', async () => {
    const recording = await start();
    await recording.sample();
    recording.mark('hold');
    await recording.sample();
    await recording.stop();
    const read = readRecording(out);
    expect(read.index.sampleBytes).toBe(SAMPLE_BYTES);
    expect(read.samples).toHaveLength(2);
    expect(read.samples[1]).toEqual(readFileSync(join(out, '0001.bin')));
    expect(read.lines.map(line => line.index)).toEqual([0, 1]);
    expect(read.events).toEqual([expect.objectContaining({ label: 'hold', sample: 1 })]);
  });
});

describe('readRecording', () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'plc-read-'));
    writeFileSync(join(folder, 'index.json'), JSON.stringify({ sampleBytes: 2, ranges: [], layout: HERMLE_PLC_LAYOUT }));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  const writeSample = (number: number, bytes: number[]) => writeFileSync(join(folder, `${String(number).padStart(4, '0')}.bin`), Buffer.from(bytes));

  it('keys each sample by the number of its file', () => {
    for (const number of [2, 0, 1]) writeSample(number, [number, 0xaa]);
    writeFileSync(join(folder, 'notes.txt'), 'x');
    const { samples, warnings } = readRecording(folder);
    expect(samples.map(sample => sample[0])).toEqual([0, 1, 2]);
    expect(warnings).toEqual([]);
  });

  it('orders the files by number, so that 9999.bin comes before 10000.bin', () => {
    expect(sampleNumbers(['10000.bin', '9999.bin', '0000.bin', '10001.bin', 'index.json', '0001.bin.tmp'])).toEqual([0, 9999, 10000, 10001]);
    expect(sampleFile(9999)).toBe('9999.bin');
    expect(sampleFile(10000)).toBe('10000.bin');
  });

  it('leaves out a short last file with a warning: the recorder stopped while it wrote it', () => {
    writeSample(0, [1, 2]);
    writeSample(1, [3, 4]);
    writeSample(2, [5]);
    const { samples, warnings } = readRecording(folder);
    expect(samples.map(sample => [...sample])).toEqual([[1, 2], [3, 4]]);
    expect(warnings).toEqual(['0002.bin has 1 bytes, not 2. It is the last file, so the recorder stopped while it wrote it. It is left out.']);
  });

  it('stops at a short file that is not the last, and at a missing file', () => {
    writeSample(0, [1, 2]);
    writeSample(1, [3]);
    writeSample(2, [5, 6]);
    expect(() => readRecording(folder)).toThrow('0001.bin has 1 bytes, not 2');
    writeSample(1, [3, 4]);
    writeSample(4, [7, 8]);
    expect(() => readRecording(folder)).toThrow('0003.bin is missing');
  });
});

describe('runRecording', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A recording whose samples take `readMs` each */
  const fakeRecording = (readMs: number) => {
    const sample = vi.fn(() => (readMs === 0 ? Promise.resolve(null) : new Promise<null>(resolve => setTimeout(() => resolve(null), readMs))));
    return { recording: { sample } as unknown as PlcRecording, sample };
  };

  it('takes a sample at once, then one at each interval, until the signal stops it', async () => {
    vi.useFakeTimers();
    const { recording, sample } = fakeRecording(0);
    const stop = new AbortController();
    const run = runRecording(recording, 1500, stop.signal);
    await vi.advanceTimersByTimeAsync(1499);
    expect(sample).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1501);
    expect(sample).toHaveBeenCalledTimes(3);
    stop.abort();
    await run;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sample).toHaveBeenCalledTimes(3);
  });

  it('starts the next sample at once after a slow sample', async () => {
    vi.useFakeTimers();
    const { recording, sample } = fakeRecording(2000);
    const stop = new AbortController();
    const run = runRecording(recording, 1500, stop.signal);
    await vi.advanceTimersByTimeAsync(3999);
    expect(sample).toHaveBeenCalledTimes(2);
    // Sample 2 ends at about 4000 ms, and sample 3 starts with no wait, not at 4000 + 1500 ms
    await vi.advanceTimersByTimeAsync(1000);
    expect(sample).toHaveBeenCalledTimes(3);
    stop.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await run;
    expect(sample).toHaveBeenCalledTimes(3);
  });
});
