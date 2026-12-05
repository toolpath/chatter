import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openPlcReader } from '../../src/machines/heidenhain/lsv2PlcReader.js';
import type { PlcLayout } from '../../src/machines/heidenhain/lsv2Protocol.js';
import { PLC_READS } from '../../src/machines/heidenhain/plcReads.js';
import { PLC_SURVEY_READS } from '../../src/machines/heidenhain/plcSurveyReads.js';
import {
  encodeAnswer,
  HERMLE_AXES,
  HERMLE_PLC_LAYOUT,
  hermleSystemParameters,
  hermleTnc7,
  onlyReads,
  plcMemory,
  refuse,
  TestControl,
  type Lsv2Answer,
} from '../../src/machines/heidenhain/testSupport.js';
import { PlcRecording, readRecording, runRecording, type RecordingIndex } from './recorder.js';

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
    await control.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  async function start(overrides: Parameters<typeof hermleTnc7>[1] = {}, answer?: Lsv2Answer): Promise<PlcRecording> {
    control = new TestControl(answer ?? hermleTnc7(memory, { R_PR: () => hermleSystemParameters(LAYOUT), ...overrides }));
    control.splitAnswers = false;
    const port = await control.start();
    return PlcRecording.start({
      openReader: () => openPlcReader({ host: '127.0.0.1', port, timeoutMs: 1000 }, undefined, PLC_SURVEY_READS),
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

  it('stops when the PLC layout changes after a new connection', async () => {
    let layout = LAYOUT;
    const recording = await start({ R_PR: () => hermleSystemParameters(layout) });
    control.dropClients();
    await disconnected(recording);
    layout = { ...LAYOUT, word: { start: 7000, end: 7500 } };
    await expect(recording.sample()).rejects.toThrow('PLC memory layout changed');
    await recording.stop();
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

  it('records at the interval until the signal stops it', async () => {
    const recording = await start();
    const stop = new AbortController();
    const run = runRecording(recording, 5, stop.signal);
    while (recording.sampleCount < 3) await new Promise(resolve => setTimeout(resolve, 5));
    stop.abort();
    await run;
    await recording.stop();
    expect(readdirSync(out).filter(file => file.endsWith('.bin')).length).toBeGreaterThanOrEqual(3);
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
