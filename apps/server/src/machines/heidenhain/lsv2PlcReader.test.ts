import { afterEach, describe, expect, it } from 'vitest';
import { Lsv2Connection } from './lsv2Client.js';
import { openPlcReader, type Lsv2PlcReader } from './lsv2PlcReader.js';
import { cString, Lsv2Refused, SET_BUFFER_COMMANDS, type PlcLayout, type Telegram } from './lsv2Protocol.js';
import { PLC_READS, type PlcRead } from './plcReads.js';
import { encodeAnswer, hermleSystemParameters, hermleTnc7, HERMLE_PLC_LAYOUT, plcMemory, refuse, TestControl, type Lsv2Answer } from './testSupport.js';

const readNamed = (name: string): PlcRead => PLC_READS.find(read => read.name === name)!;
const tool = readNamed('tool');
const running = readNamed('running');

describe('openPlcReader', () => {
  let control: TestControl;
  let reader: Lsv2PlcReader | null = null;

  afterEach(async () => {
    reader?.close();
    reader = null;
    await control.stop();
  });

  async function open(answer: Lsv2Answer = hermleTnc7()): Promise<Lsv2PlcReader> {
    control = new TestControl(answer);
    const port = await control.start();
    reader = await openPlcReader({ host: '127.0.0.1', port, timeoutMs: 1000 });
    return reader;
  }

  async function openAsPlcDebug(answer?: Lsv2Answer): Promise<Lsv2PlcReader> {
    const opened = await open(answer);
    await opened.loginPlcDebug();
    return opened;
  }

  /** Expect the call to throw, and the control to receive nothing for it */
  async function expectRefusedBeforeSending(call: () => Promise<unknown>, message: string): Promise<void> {
    const before = control.received.length;
    await expect(call()).rejects.toThrow(message);
    expect(control.received.length).toBe(before);
  }

  it('logs in as INSPECT, reads the version and the PLC layout, and does not log in as PLCDEBUG by itself', async () => {
    const opened = await open();
    expect(control.received.map(telegram => telegram.command)).toEqual(['A_LG', 'R_VR', 'R_PR', 'C_CC']);
    expect(opened.version.plc).toBe('H366.01.04SP4');
    expect(opened.layout).toEqual(HERMLE_PLC_LAYOUT);
    expect(opened.isPlcDebug).toBe(false);
  });

  it('logs in as PLCDEBUG on the same connection, when asked', async () => {
    const opened = await openAsPlcDebug();
    expect(control.commands().at(-1)).toBe('A_LG PLCDEBUG\0');
    expect(opened.isPlcDebug).toBe(true);
  });

  it('reads the bytes of a range of PLC_READS', async () => {
    const opened = await openAsPlcDebug();
    const read = await opened.readPlcMemory(tool.address, tool.length);
    expect(read).toEqual({ address: tool.address, length: tool.length, bytes: plcMemory().subarray(tool.address, tool.address + tool.length), short: false });
    expect(control.received.at(-1)!.payload).toEqual(Buffer.from([0, 0, 0xf9, 0x8c, 240]));
  });

  it('reads a part of a range', async () => {
    const opened = await openAsPlcDebug();
    const read = await opened.readPlcMemory(tool.address + 10, 20);
    expect(read.bytes).toEqual(plcMemory().subarray(tool.address + 10, tool.address + 30));
  });

  it('reports a short answer as short, and does not pad it', async () => {
    const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_MB: () => encodeAnswer('S_MB', Buffer.from('T-Nr', 'latin1')) }));
    const read = await opened.readPlcMemory(tool.address, tool.length);
    expect(read.short).toBe(true);
    expect(read.bytes.toString('latin1')).toBe('T-Nr');
  });

  it('refuses an answer with more bytes than asked', async () => {
    const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_MB: () => encodeAnswer('S_MB', Buffer.alloc(2)) }));
    await expect(opened.readPlcMemory(running.address, 1)).rejects.toThrow('2 bytes, but Chatter asked for 1');
  });

  it('throws the refusal of the control', async () => {
    const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_MB: () => refuse(52) }));
    await expect(opened.readPlcMemory(running.address, 1)).rejects.toBeInstanceOf(Lsv2Refused);
  });

  it('rejects a read after the control dropped the connection, and forgets the PLCDEBUG login', async () => {
    const opened = await openAsPlcDebug();
    control.dropClients();
    await expect(opened.readPlcMemory(running.address, 1)).rejects.toThrow();
    expect(opened.isOpen).toBe(false);
    expect(opened.isPlcDebug).toBe(false);
  });

  describe('guards, checked before a byte goes out', () => {
    it('refuses a read before the PLCDEBUG login', async () => {
      const opened = await open();
      await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 1), 'PLCDEBUG');
    });

    it('refuses a read when the PLCDEBUG login failed', async () => {
      const opened = await open(hermleTnc7(plcMemory(), { 'A_LG PLCDEBUG': () => refuse(49) }));
      await expect(opened.loginPlcDebug()).rejects.toBeInstanceOf(Lsv2Refused);
      await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 1), 'PLCDEBUG');
    });

    it('refuses a length of 0, of 256, and a length that is not a whole number', async () => {
      const opened = await openAsPlcDebug();
      for (const length of [0, 256, 1.5, -1]) {
        await expectRefusedBeforeSending(() => opened.readPlcMemory(tool.address, length), 'from 1 to 255');
      }
    });

    it('refuses an address outside PLC_READS', async () => {
      const opened = await openAsPlcDebug();
      for (const address of [0, 64, 110203, running.address + 1, -1, 2 ** 32]) {
        await expectRefusedBeforeSending(() => opened.readPlcMemory(address, 1), 'PLC_READS');
      }
    });

    it('refuses a read that crosses the end or the start of a range', async () => {
      const opened = await openAsPlcDebug();
      await expectRefusedBeforeSending(() => opened.readPlcMemory(tool.address + 1, tool.length), 'PLC_READS');
      await expectRefusedBeforeSending(() => opened.readPlcMemory(tool.address - 1, 2), 'PLC_READS');
      await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 2), 'PLC_READS');
    });

    it('refuses a range that is not inside the region that the control reported', async () => {
      const smallStrings: PlcLayout = { ...HERMLE_PLC_LAYOUT, string: { start: 62204, end: 62204 + 10 * 240 } };
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => hermleSystemParameters(smallStrings) }));
      await expectRefusedBeforeSending(() => opened.readPlcMemory(readNamed('mode').address, 1), 'string region');
      await expect(opened.readPlcMemory(tool.address, 1)).resolves.toMatchObject({ short: false });
    });

    it('refuses every read when the control did not report its PLC layout', async () => {
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => refuse(22) }));
      expect(opened.layout).toBeNull();
      await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 1), 'did not report');
    });
  });
});

describe('Lsv2Connection', () => {
  let control: TestControl;

  afterEach(() => control.stop());

  it('refuses a login name that is not INSPECT, DNC or PLCDEBUG, and sends nothing', async () => {
    control = new TestControl(hermleTnc7());
    const port = await control.start();
    const connection = new Lsv2Connection({ host: '127.0.0.1', port, timeoutMs: 1000 });
    await connection.connect();
    for (const name of ['FILE', 'DATA', 'MONITOR', 'DIAGNOSTICS', 'OSZI']) {
      await expect(connection.request('A_LG', cString(name), 'T_OK')).rejects.toThrow('is not allowed');
    }
    await expect(connection.request('C_MB', Buffer.alloc(5), 'T_OK')).rejects.toThrow('not a read-only');
    expect(control.received).toEqual([]);
    connection.close();
  });
});

describe('a whole PLC read session', () => {
  const ALLOWED = new Set(['A_LG', 'A_LO', 'C_CC', 'R_VR', 'R_PR', 'R_RI', 'R_MB']);
  const SIZE_CODES = new Set<number>(SET_BUFFER_COMMANDS.map(option => option.code));
  const LOGINS = new Set(['INSPECT\0', 'DNC\0', 'PLCDEBUG\0']);

  /** True when the telegram only reads, or is a session command that changes nothing */
  function onlyReads(telegram: Telegram): boolean {
    switch (telegram.command) {
      case 'C_CC': return telegram.payload.length === 2 && SIZE_CODES.has(telegram.payload.readUInt16BE(0));
      case 'A_LG': return LOGINS.has(telegram.payload.toString('latin1'));
      case 'R_MB': return telegram.payload.length === 5 && PLC_READS.some(read =>
        telegram.payload.readUInt32BE(0) >= read.address
        && telegram.payload.readUInt32BE(0) + telegram.payload[4] <= read.address + read.length
        && telegram.payload[4] >= 1);
      default: return ALLOWED.has(telegram.command);
    }
  }

  it('sends only A_LG, A_LO, C_CC (telegram size), R_VR, R_PR, R_RI and R_MB of PLC_READS', async () => {
    const control = new TestControl(hermleTnc7());
    const port = await control.start();
    try {
      const reader = await openPlcReader({ host: '127.0.0.1', port, timeoutMs: 1000 });
      await reader.loginPlcDebug();
      for (let round = 0; round < 5; round++) {
        for (const read of PLC_READS) {
          const result = await reader.readPlcMemory(read.address, read.length);
          expect(result.bytes).toEqual(plcMemory().subarray(read.address, read.address + read.length));
        }
      }
      // Reads that the guards refuse send nothing
      await reader.readPlcMemory(64, 255).catch(() => undefined);
      await reader.readPlcMemory(tool.address, 0).catch(() => undefined);
      reader.close();

      expect(control.received.length).toBe(5 + 5 * PLC_READS.length);
      expect(control.received.filter(telegram => !onlyReads(telegram))).toEqual([]);
      expect(new Set(control.received.map(telegram => telegram.command))).toEqual(new Set(['A_LG', 'R_VR', 'R_PR', 'C_CC', 'R_MB']));
    } finally {
      await control.stop();
    }
  });
});
