import { afterEach, describe, expect, it } from 'vitest';
import { Lsv2Connection } from './lsv2Client.js';
import { openPlcReader, type Lsv2PlcReader } from './lsv2PlcReader.js';
import { cString, Lsv2Refused, u16, type PlcLayout } from './lsv2Protocol.js';
import { PLC_READS, plcReadTable, type PlcRead } from './plcReads.js';
import {
  encodeAnswer,
  hermleSystemParameters,
  HERMLE_AXES,
  hermleTnc7,
  HERMLE_PLC_LAYOUT,
  onlyReads,
  plcMemory,
  refuse,
  systemParameters,
  TestControl,
  type Lsv2Answer,
} from './testSupport.js';

const readNamed = (name: string): PlcRead => PLC_READS.find(read => read.name === name)!;
const tool = readNamed('tool');
const running = readNamed('running');
const words = readNamed('feedHoldWords');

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

  /**
   * Expect the call to throw, and the control to receive nothing for it. A barrier makes sure: after the refusal,
   * an allowed request (the PLCDEBUG login) goes out and its answer comes back. A telegram of the refused call
   * would have reached the control before the barrier.
   */
  async function expectRefusedBeforeSending(call: () => Promise<unknown>, message: string): Promise<void> {
    const before = control.received.length;
    await expect(call()).rejects.toThrow(message);
    await reader!.loginPlcDebug().catch(error => {
      if (!(error instanceof Lsv2Refused)) throw error;
    });
    expect(control.commands().slice(before)).toEqual(['A_LG PLCDEBUG\0']);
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

  it('reports an answer with no bytes as short', async () => {
    const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_MB: () => encodeAnswer('S_MB') }));
    expect(await opened.readPlcMemory(running.address, 1)).toEqual({ address: running.address, length: 1, bytes: Buffer.alloc(0), short: true });
  });

  it('closes the connection when the answer to R_MB is of another type', async () => {
    const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_MB: () => encodeAnswer('S_RI', u16(4)) }));
    await expect(opened.readPlcMemory(running.address, 1)).rejects.toThrow('expected S_MB, got S_RI');
    expect(opened.isOpen).toBe(false);
  });

  it('rejects a read after close(), and sends nothing', async () => {
    const opened = await openAsPlcDebug();
    const before = control.received.length;
    opened.close();
    await expect(opened.readPlcMemory(running.address, 1)).rejects.toThrow('PLCDEBUG');
    await control.closed();
    expect(control.received.length).toBe(before);
  });

  it('closes the connection when the control refuses the INSPECT login', async () => {
    control = new TestControl(hermleTnc7(plcMemory(), { 'A_LG INSPECT': () => refuse(49) }));
    const port = await control.start();
    await expect(openPlcReader({ host: '127.0.0.1', port, timeoutMs: 1000 })).rejects.toBeInstanceOf(Lsv2Refused);
    await control.closed();
    expect(control.commands()).toEqual(['A_LG INSPECT\0']);
  });

  it('reads the mode (R_RI 23) and the axis positions (R_RI 22) on the PLCDEBUG login', async () => {
    const opened = await openAsPlcDebug();
    expect(await opened.readExecMode()).toBe('AUTOMATIC');
    expect(await opened.readAxisPositions()).toEqual(HERMLE_AXES);
    expect(control.commands().slice(-2)).toEqual([`R_RI ${u16(23).toString('latin1')}`, `R_RI ${u16(22).toString('latin1')}`]);
  });

  it('keeps the raw system parameters (S_PR), and has no SSH host key on a TCP connection', async () => {
    const opened = await open();
    expect(opened.systemParameters).toEqual(hermleSystemParameters().subarray(8));
    expect(opened.hostKey).toBeUndefined();
  });

  it('logs out of everything with an empty A_LO, and then reads no PLC memory', async () => {
    const opened = await openAsPlcDebug();
    await opened.logout();
    expect(control.commands().at(-1)).toBe('A_LO');
    expect(control.received.at(-1)!.payload.length).toBe(0);
    expect(opened.isPlcDebug).toBe(false);
    await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 1), 'PLCDEBUG');
  });

  describe('the PLC layout from R_PR', () => {
    it('is null when the system parameters have a wrong length, and then every read is refused', async () => {
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => encodeAnswer('S_PR', Buffer.alloc(100)) }));
      expect(opened.layout).toBeNull();
      await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 1), 'did not report');
    });

    it('refuses every read when the control reports no regions', async () => {
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => systemParameters(4088) }));
      for (const read of PLC_READS) {
        await expectRefusedBeforeSending(() => opened.readPlcMemory(read.address, 1), `${read.region} region`);
      }
    });

    it('refuses the strings when the control reports a string size of 0', async () => {
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => systemParameters(4088, HERMLE_PLC_LAYOUT, 0) }));
      await expectRefusedBeforeSending(() => opened.readPlcMemory(tool.address, 1), 'string region');
      await expect(opened.readPlcMemory(running.address, 1)).resolves.toMatchObject({ short: false });
    });

    it('is kept when the control refuses the telegram size, and the reads work', async () => {
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { C_CC: () => refuse(24) }));
      expect(opened.layout).toEqual(HERMLE_PLC_LAYOUT);
      await expect(opened.readPlcMemory(tool.address, tool.length)).resolves.toMatchObject({ short: false });
    });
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

    it('refuses a read before the start of the region that the control reported', async () => {
      const lateStrings: PlcLayout = { ...HERMLE_PLC_LAYOUT, string: { start: tool.address + 1, end: tool.address + 1 + 10 * 240 } };
      const lateWords: PlcLayout = { ...lateStrings, word: { start: words.address + 1, end: 40064 } };
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => hermleSystemParameters(lateWords) }));
      await expectRefusedBeforeSending(() => opened.readPlcMemory(tool.address, tool.length), 'string region');
      await expectRefusedBeforeSending(() => opened.readPlcMemory(words.address, 1), 'word region');
      await expect(opened.readPlcMemory(words.address + 1, 1)).resolves.toMatchObject({ short: false });
    });

    it('allows a read that ends exactly at the end of the region, and refuses it when the region is 1 byte shorter', async () => {
      const exact = await openAsPlcDebug(hermleTnc7(plcMemory(), {
        R_PR: () => hermleSystemParameters({ ...HERMLE_PLC_LAYOUT, word: { start: 64, end: words.address + words.length } }),
      }));
      await expect(exact.readPlcMemory(words.address, words.length)).resolves.toMatchObject({ short: false });
      exact.close();
      await control.stop();

      const short = await openAsPlcDebug(hermleTnc7(plcMemory(), {
        R_PR: () => hermleSystemParameters({ ...HERMLE_PLC_LAYOUT, word: { start: 64, end: words.address + words.length - 1 } }),
      }));
      await expectRefusedBeforeSending(() => short.readPlcMemory(words.address, words.length), 'word region');
      await expect(short.readPlcMemory(words.address, words.length - 1)).resolves.toMatchObject({ short: false });
    });

    it('refuses every read when the control did not report its PLC layout', async () => {
      const opened = await openAsPlcDebug(hermleTnc7(plcMemory(), { R_PR: () => refuse(22) }));
      expect(opened.layout).toBeNull();
      await expectRefusedBeforeSending(() => opened.readPlcMemory(running.address, 1), 'did not report');
    });
  });
});

describe('a PLC reader with another read table', () => {
  const markers = plcReadTable('TEST_READS', [{ name: 'markers', region: 'marker', address: 43062, length: 15000 }]);
  let control: TestControl;

  afterEach(() => control.stop());

  async function openWith(answer: Lsv2Answer = hermleTnc7()): Promise<Lsv2PlcReader> {
    control = new TestControl(answer);
    const port = await control.start();
    const opened = await openPlcReader({ host: '127.0.0.1', port, timeoutMs: 1000 }, undefined, markers);
    await opened.loginPlcDebug();
    return opened;
  }

  it('reads the ranges of its table, and sends only reads that the oracle finds in that table', async () => {
    const opened = await openWith();
    const read = await opened.readPlcMemory(43062 + 255, 255);
    expect(read.bytes).toEqual(plcMemory().subarray(43062 + 255, 43062 + 510));
    opened.close();
    expect(control.received.filter(telegram => !onlyReads(telegram, markers))).toEqual([]);
    expect(control.received.filter(telegram => !onlyReads(telegram))).toHaveLength(1);
  });

  it('refuses a range of PLC_READS that is not in its table, before a byte goes out', async () => {
    const opened = await openWith();
    const before = control.received.length;
    await expect(opened.readPlcMemory(tool.address, 1)).rejects.toThrow('not in TEST_READS');
    await opened.readPlcMemory(43062, 1);
    expect(control.received.length).toBe(before + 1);
    opened.close();
  });

  it('still refuses a read outside the region that the control reported', async () => {
    const opened = await openWith(hermleTnc7(plcMemory(), {
      R_PR: () => hermleSystemParameters({ ...HERMLE_PLC_LAYOUT, marker: { start: 43062, end: 50000 } }),
    }));
    await expect(opened.readPlcMemory(50000 - 1, 2)).rejects.toThrow('marker region');
    await expect(opened.readPlcMemory(50000 - 2, 2)).resolves.toMatchObject({ short: false });
    opened.close();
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
    // A barrier: an allowed request and its answer. A refused telegram would have arrived before it.
    await connection.request('R_VR', Buffer.alloc(0), 'S_VR');
    expect(control.commands()).toEqual(['R_VR']);
    connection.close();
  });
});

describe('a whole PLC read session', () => {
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
      await control.closed();

      expect(control.received.length).toBe(5 + 5 * PLC_READS.length);
      expect(control.received.filter(telegram => !onlyReads(telegram))).toEqual([]);
      expect(new Set(control.received.map(telegram => telegram.command))).toEqual(new Set(['A_LG', 'R_VR', 'R_PR', 'C_CC', 'R_MB']));
      // Every byte that went out is in a telegram above: no part of a telegram, and nothing else
      expect(control.leftoverBytes).toBe(0);
      expect(control.rawBytes).toBe(control.received.reduce((sum, telegram) => sum + 8 + telegram.payload.length, 0));
    } finally {
      await control.stop();
    }
  });
});
