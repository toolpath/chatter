import { describe, expect, it } from 'vitest';
import {
  bufferSizeFor,
  checkReadOnly,
  controlFamily,
  cString,
  decodeAxisPositions,
  decodeExecMode,
  decodeMaxBlockLength,
  decodeNcError,
  decodeOverrides,
  decodePlcLayout,
  decodeProgramStack,
  decodeProgramStatus,
  decodeSpindleTool,
  decodeVersion,
  encodeRequest,
  isUnsupported,
  LOGIN,
  Lsv2Refused,
  plcMemoryRequest,
  programFileName,
  READ_ONLY_COMMANDS,
  refusalOf,
  TelegramReader,
  u16,
} from './lsv2Protocol.js';
import { PLC_READS, plcReadTable } from './plcReads.js';
import { encodeAnswer, hermleSystemParameters } from './testSupport.js';

/** The payloads below follow the layouts that pyLSV2 documents; the values are examples */
const hex = (text: string) => Buffer.from(text.replace(/\s/g, ''), 'hex');

describe('encodeRequest', () => {
  it('writes the payload length, then the command, then the payload', () => {
    expect(encodeRequest('A_LG', Buffer.from('INSPECT\0', 'latin1')).toString('hex'))
      .toBe('00000008' + '415f4c47' + '494e5350454354' + '00');
  });

  it('sends a command without a payload as 8 bytes', () => {
    expect(encodeRequest('R_VR').toString('hex')).toBe('00000000' + '525f5652');
  });

  it('refuses a command that is not in the read-only list', () => {
    expect(() => encodeRequest('R_V')).toThrow('not a read-only LSV2 command');
    expect(() => encodeRequest('C_FL')).toThrow('not a read-only LSV2 command');
  });

  it('refuses a C_CC that does not set the telegram size', () => {
    expect(() => encodeRequest('C_CC', u16(1))).toThrow('telegram size');
  });
});

describe('encodeAnswer', () => {
  it('builds the answers of a control', () => {
    expect(encodeAnswer('T_OK').toString('hex')).toBe('00000000' + '545f4f4b');
    expect(encodeAnswer('S_RI', hex('0004')).toString('hex')).toBe('00000002' + '535f5249' + '0004');
  });

  it('cannot build a request', () => {
    for (const command of ['A_LG', 'C_CC', 'R_RI', 'C_FL', 'T_O', 'S_RIX']) {
      expect(() => encodeAnswer(command)).toThrow('is not an LSV2 answer');
    }
  });
});

describe('checkReadOnly', () => {
  it('lets through only the commands that read, and the session commands', () => {
    expect(() => checkReadOnly('R_RI', u16(23))).not.toThrow();
    expect(() => checkReadOnly('A_LG', Buffer.from('DNC\0'))).not.toThrow();
  });

  it('refuses file transfer, delete, parameter, PLC and key commands', () => {
    for (const command of ['C_FL', 'R_FL', 'C_FD', 'C_DD', 'C_MC', 'C_EK', 'C_LK', 'C_DT']) {
      expect(() => checkReadOnly(command, Buffer.alloc(0))).toThrow('not a read-only');
    }
  });

  it('allows C_CC only to set the telegram size', () => {
    expect(() => checkReadOnly('C_CC', u16(7))).not.toThrow();
    expect(() => checkReadOnly('C_CC', u16(1))).toThrow('telegram size'); // RESET_TNC
    expect(() => checkReadOnly('C_CC', u16(12))).toThrow('telegram size'); // screen dump
    expect(() => checkReadOnly('C_CC', Buffer.concat([u16(7), u16(0)]))).toThrow('telegram size');
  });
});

describe('TelegramReader', () => {
  it('waits until a split telegram has all arrived', () => {
    const reader = new TelegramReader();
    const telegram = encodeAnswer('S_RI', hex('0004'));
    reader.push(telegram.subarray(0, 5));
    expect(reader.next()).toBeNull();
    expect(reader.pendingBytes).toBe(5);
    reader.push(telegram.subarray(5));
    expect(reader.next()).toEqual({ command: 'S_RI', payload: hex('0004') });
    expect(reader.pendingBytes).toBe(0);
  });

  it('refuses a payload length of more than 64 KB, which no control sends', () => {
    const header = (length: number) => {
      const bytes = Buffer.alloc(8);
      bytes.writeUInt32BE(length, 0);
      bytes.write('S_RI', 4, 'latin1');
      return bytes;
    };
    const reader = new TelegramReader();
    reader.push(Buffer.concat([header(65536), Buffer.alloc(65536)]));
    expect(reader.next()?.payload.length).toBe(65536);
    expect(() => reader.push(header(65537))).toThrow('65537 bytes');
    const second = new TelegramReader();
    second.push(Buffer.concat([encodeAnswer('T_OK'), header(0xffffffff)]));
    expect(second.next()?.command).toBe('T_OK');
    expect(() => second.next()).toThrow('4294967295 bytes');
  });

  it('cuts two telegrams that came in one chunk', () => {
    const reader = new TelegramReader();
    reader.push(Buffer.concat([encodeAnswer('T_OK'), encodeAnswer('S_RI', hex('0007'))]));
    expect(reader.next()).toEqual({ command: 'T_OK', payload: Buffer.alloc(0) });
    expect(reader.next()?.command).toBe('S_RI');
    expect(reader.next()).toBeNull();
  });
});

/**
 * LSV2 commands that write, send a file, delete, move, set a parameter, the clock or PLC memory, press a key or lock
 * the keyboard (the command set of pyLSV2 and the HEIDENHAIN docs, as far as we know it), and reads that Chatter
 * does not use. The guard is a list of allowed commands, so a command that is missing here is refused all the same.
 */
const NOT_ALLOWED = [
  'C_DC', 'C_DD', 'C_DM', 'C_DS', 'C_DT', 'C_EK', 'C_FC', 'C_FD', 'C_FL', 'C_FR', 'C_GC', 'C_LK', 'C_MB', 'C_MC',
  'C_OP', 'C_ST', 'C_TP', 'R_CI', 'R_DI', 'R_DR', 'R_DT', 'R_FI', 'R_FL', 'R_MC', 'R_ST',
];

describe('the read-only guard of the encoder', () => {
  it('allows only the session commands and the reads that Chatter uses', () => {
    expect([...READ_ONLY_COMMANDS]).toEqual(['A_LG', 'A_LO', 'C_CC', 'R_VR', 'R_PR', 'R_RI', 'R_MB']);
  });

  it('allows only the logins INSPECT, DNC and PLCDEBUG in LOGIN', () => {
    expect(Object.values(LOGIN)).toEqual(['INSPECT', 'DNC', 'PLCDEBUG']);
  });

  it('refuses every other name of the LSV2 form, A_AA to Z_ZZ', () => {
    const allowed = new Set<string>(READ_ONLY_COMMANDS);
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let refused = 0;
    for (const first of letters) {
      for (const second of letters) {
        for (const third of letters) {
          const command = `${first}_${second}${third}`;
          if (allowed.has(command)) continue;
          expect(() => encodeRequest(command), command).toThrow('not a read-only LSV2 command');
          refused++;
        }
      }
    }
    expect(refused).toBe(26 ** 3 - READ_ONLY_COMMANDS.length);
  });

  it.each(NOT_ALLOWED)('refuses %s, with any payload', command => {
    for (const payload of [Buffer.alloc(0), u16(7), plcMemoryRequest(PLC_READS[0].address, 1), cString('PLCDEBUG')]) {
      expect(() => encodeRequest(command, payload)).toThrow('not a read-only LSV2 command');
    }
  });

  it('allows only the logins INSPECT, DNC and PLCDEBUG, with no password', () => {
    for (const name of ['INSPECT', 'DNC', 'PLCDEBUG']) expect(() => encodeRequest('A_LG', cString(name))).not.toThrow();
    for (const payload of [cString('FILE'), cString('DATA'), cString('MONITOR'), cString('inspect'), Buffer.from('PLCDEBUG'),
      Buffer.concat([cString('PLCDEBUG'), cString('secret')]), Buffer.alloc(0)]) {
      expect(() => encodeRequest('A_LG', payload)).toThrow('login');
    }
  });

  it('allows a log out with no name or with a known name', () => {
    expect(() => encodeRequest('A_LO')).not.toThrow();
    expect(() => encodeRequest('A_LO', cString('PLCDEBUG'))).not.toThrow();
    expect(() => encodeRequest('A_LO', cString('FILE'))).toThrow('login');
  });

  it('allows R_MB only inside a range of PLC_READS', () => {
    for (const read of PLC_READS) {
      expect(() => encodeRequest('R_MB', plcMemoryRequest(read.address, read.length))).not.toThrow();
      expect(() => encodeRequest('R_MB', plcMemoryRequest(read.address + read.length - 1, 1))).not.toThrow();
    }
  });

  it('refuses R_MB outside PLC_READS, across the end of a range, and with 0 bytes', () => {
    const tool = PLC_READS.find(read => read.name === 'tool')!;
    const requests = [
      plcMemoryRequest(64, 1),
      plcMemoryRequest(tool.address - 1, 2),
      plcMemoryRequest(tool.address + 1, tool.length),
      plcMemoryRequest(tool.address, 0),
    ];
    for (const payload of requests) expect(() => encodeRequest('R_MB', payload)).toThrow('PLC_READS');
  });

  it('refuses an R_MB payload that is not a u32 address and a u8 byte count', () => {
    const read = Buffer.concat([plcMemoryRequest(PLC_READS[0].address, 1), Buffer.from([0])]);
    expect(() => encodeRequest('R_MB', read)).toThrow('u32 address and a u8 byte count');
    expect(() => encodeRequest('R_MB', Buffer.alloc(0))).toThrow('u32 address and a u8 byte count');
  });
});

describe('encodeRequest with another PLC read table', () => {
  const markers = plcReadTable('TEST_READS', [{ name: 'markers', region: 'marker', address: 43062, length: 15000 }]);

  it('allows R_MB in a range of the table of the connection, and only there', () => {
    expect(() => encodeRequest('R_MB', plcMemoryRequest(43062 + 300, 255), markers)).not.toThrow();
    expect(() => checkReadOnly('R_MB', plcMemoryRequest(58062 - 255, 255), markers)).not.toThrow();
    expect(() => encodeRequest('R_MB', plcMemoryRequest(58062 - 254, 255), markers)).toThrow('not in TEST_READS');
    // A range of PLC_READS is not in this table
    expect(() => encodeRequest('R_MB', plcMemoryRequest(PLC_READS[0].address, 1), markers)).toThrow('not in TEST_READS');
  });

  it('refuses a list that plcReadTable did not make, also when it is frozen', () => {
    const list = Object.freeze([...PLC_READS]);
    expect(() => encodeRequest('R_MB', plcMemoryRequest(PLC_READS[0].address, 1), list)).toThrow('not a PLC read table');
  });

  it.each(NOT_ALLOWED)('still refuses %s with each table', command => {
    for (const table of [PLC_READS, markers]) {
      expect(() => encodeRequest(command, plcMemoryRequest(43062, 1), table)).toThrow('not a read-only LSV2 command');
    }
  });
});

describe('plcMemoryRequest', () => {
  it('writes the address as a big-endian u32 and the byte count as a u8', () => {
    expect(plcMemoryRequest(62204, 240).toString('hex')).toBe('0000f2fc' + 'f0');
  });

  it('refuses a byte count that does not fit in one byte', () => {
    expect(() => plcMemoryRequest(62204, 256)).toThrow();
  });
});

describe('decodePlcLayout', () => {
  /**
   * The S_PR payload of the Hermle TNC7, written by hand from the field notes (2026-12-04), not by the encoder of the
   * tests. For each region in the order of the decoder (markers, inputs, outputs, counters, timers, words, strings):
   * [u32 first address][u32 count]; byte 56: the size of one string; bytes 98–99: the max block length (4088).
   * TODO: after the next probe, replace it with the raw S_PR bytes of the real TNC7, so that the order is proven too.
   */
  const HERMLE_S_PR = hex(`
    0000a836 00003a98   0000e2ce 000005db   0000e8a9 000005db   0000ee84 00000090
    0000ef14 000003e8   00000040 00009c40   0000f2fc 000000c8
    f0 ${'00'.repeat(41)} 0ff8 ${'00'.repeat(20)}`);
  const HERMLE_LAYOUT = {
    marker: { start: 43062, end: 58062 },
    input: { start: 58062, end: 59561 },
    output: { start: 59561, end: 61060 },
    counter: { start: 61060, end: 61204 },
    timer: { start: 61204, end: 62204 },
    word: { start: 64, end: 40064 },
    string: { start: 62204, end: 110204 },
  };

  it('reads the PLC memory regions of the Hermle TNC7 from its system parameters (120 bytes)', () => {
    expect(HERMLE_S_PR.length).toBe(120);
    expect(decodeMaxBlockLength(HERMLE_S_PR)).toBe(4088);
    expect(decodePlcLayout(HERMLE_S_PR)).toEqual(HERMLE_LAYOUT);
  });

  it('reads the same regions from system parameters of 124 bytes', () => {
    expect(decodePlcLayout(Buffer.concat([HERMLE_S_PR, hex('ffffffff')]))).toEqual(HERMLE_LAYOUT);
  });

  it('reads the first address and the end of each PLC memory region from the system parameters', () => {
    expect(decodePlcLayout(hermleSystemParameters().subarray(8))).toEqual({
      marker: { start: 43062, end: 58062 },
      input: { start: 58062, end: 59561 },
      output: { start: 59561, end: 61060 },
      counter: { start: 61060, end: 61204 },
      timer: { start: 61204, end: 62204 },
      word: { start: 64, end: 40064 },
      string: { start: 62204, end: 110204 },
    });
  });

  it('refuses system parameters of a wrong size', () => {
    expect(() => decodePlcLayout(Buffer.alloc(56))).toThrow('expected 120 or 124');
  });
});

describe('refusalOf', () => {
  it('reads the error type and code from the two bytes of T_ER', () => {
    const refusal = refusalOf('R_RI', hex('0116'));
    expect(refusal).toBeInstanceOf(Lsv2Refused);
    expect(refusal.errorType).toBe(1);
    expect(refusal.code).toBe(22);
    expect(refusal.message).toBe('R_RI: the control answered error 22 (unknown telegram)');
    expect(isUnsupported(refusal)).toBe(true);
  });

  it('does not call a missing login unsupported', () => {
    expect(isUnsupported(refusalOf('R_RI', hex('0117')))).toBe(false);
    expect(isUnsupported(new Error('timeout'))).toBe(false);
  });
});

describe('decodeVersion', () => {
  it('reads control, NC software and PLC from the null-separated list', () => {
    const payload = Buffer.from('TNC640\x00340595 10 SP2\x00PLCBASIS 3.2\x00010101000000\x00', 'latin1');
    expect(decodeVersion(payload)).toEqual({ control: 'TNC640', ncSoftware: '340595 10 SP2', plc: 'PLCBASIS 3.2' });
  });

  it('reads the five-part list of controls with an SPLC the same way', () => {
    const payload = Buffer.from('TNC7\x00817625 17\x00PLC\x00SPLC 1\x00011\x00', 'latin1');
    expect(decodeVersion(payload).control).toBe('TNC7');
  });
});

describe('controlFamily', () => {
  it('tells the controls apart by their name', () => {
    expect(controlFamily('iTNC530')).toBe('iTNC 530');
    expect(controlFamily('TNC640')).toBe('TNC 640');
    expect(controlFamily('TNC 620')).toBe('TNC 620');
    expect(controlFamily('TNC7')).toBe('TNC7');
    expect(controlFamily('CNCPILOT640')).toBe('lathe');
    expect(controlFamily('something')).toBe('unknown');
  });
});

describe('decodeMaxBlockLength and bufferSizeFor', () => {
  it('reads the biggest telegram from byte 98 of the system parameters', () => {
    const payload = Buffer.alloc(124);
    payload.writeUInt16BE(4096, 98);
    expect(decodeMaxBlockLength(payload)).toBe(4096);
    expect(() => decodeMaxBlockLength(Buffer.alloc(10))).toThrow('expected 120 or 124');
  });

  it('picks the biggest size the control takes, or none below 512', () => {
    expect(bufferSizeFor(4096)).toEqual({ size: 4096, code: 7 });
    expect(bufferSizeFor(2500)).toEqual({ size: 2048, code: 5 });
    expect(bufferSizeFor(1024)).toEqual({ size: 1024, code: 3 });
    expect(bufferSizeFor(256)).toBeNull();
  });
});

describe('run info decoders', () => {
  it('names the execution mode and the program status', () => {
    expect(decodeExecMode(hex('0004'))).toBe('AUTOMATIC');
    expect(decodeExecMode(hex('0000'))).toBe('MANUAL');
    expect(decodeExecMode(hex('0009'))).toBe('UNKNOWN_9');
    expect(decodeProgramStatus(hex('0000'))).toBe('STARTED');
    expect(decodeProgramStatus(hex('0002'))).toBe('FINISHED');
    expect(decodeProgramStatus(hex('0005'))).toBe('ERROR');
    expect(decodeProgramStatus(hex('0007'))).toBe('IDLE');
  });

  it('reads the line, the main program and the current program from the stack', () => {
    const payload = Buffer.concat([hex('0000002a'), Buffer.from('TNC:\\nc_prog\\PART.h\x00TNC:\\nc_prog\\SUB.h\x00', 'latin1')]);
    expect(decodeProgramStack(payload)).toEqual({ line: 42, main: 'TNC:\\nc_prog\\PART.h', current: 'TNC:\\nc_prog\\SUB.h' });
  });

  it('reads the overrides in hundredths of a percent', () => {
    expect(decodeOverrides(hex('00002710 0000251c 00001388'))).toEqual({ feed: 100, spindle: 95, rapid: 50 });
  });

  it('reads the tool in the spindle, with length and radius as little-endian doubles', () => {
    const payload = Buffer.alloc(24);
    payload.writeUInt32BE(59, 0);
    payload.writeUInt16BE(2, 6);
    payload.writeDoubleLE(100.5, 8);
    payload.writeDoubleLE(4, 16);
    expect(decodeSpindleTool(payload)).toEqual({ number: 59, index: 0, axis: 'Z', length: 100.5, radius: 4 });
    expect(decodeSpindleTool(hex('00000003 0000 0002'))).toEqual({ number: 3, index: 0, axis: 'Z' });
  });

  it('reads an NC error', () => {
    const payload = Buffer.concat([hex('0001 0002 000004d2'), Buffer.from('Door open\x00', 'latin1')]);
    expect(decodeNcError(payload)).toEqual({ errorClass: 1, group: 2, number: 1234, text: 'Door open' });
  });

  it('refuses a payload that is too short', () => {
    expect(() => decodeOverrides(hex('0000'))).toThrow('overrides');
  });
});

describe('programFileName', () => {
  it('keeps the file name of a path', () => {
    expect(programFileName('TNC:\\nc_prog\\demo\\PART.h')).toBe('PART.h');
    expect(programFileName('PART.h')).toBe('PART.h');
  });
});

describe('decodeAxisPositions', () => {
  it('gives each axis name with the value as the control writes it', () => {
    const payload = Buffer.concat([Buffer.from([0, 3]), Buffer.from('12.500\x00-3.25\x00100\x00X\x00Y\x00Z\x00', 'latin1')]);
    expect(decodeAxisPositions(payload)).toEqual({ X: '12.500', Y: '-3.25', Z: '100' });
  });

  it('names an axis with no name by its number, and reads no axis from a short answer', () => {
    expect(decodeAxisPositions(Buffer.concat([Buffer.from([0, 2]), Buffer.from('1\x002\x00', 'latin1')]))).toEqual({ axis0: '1', axis1: '2' });
    expect(decodeAxisPositions(Buffer.from([0]))).toEqual({});
    expect(decodeAxisPositions(Buffer.from([0, 0xff]))).toEqual({});
  });
});
