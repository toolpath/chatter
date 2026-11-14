import { describe, expect, it } from 'vitest';
import {
  bufferSizeFor,
  controlFamily,
  decodeExecMode,
  decodeMaxBlockLength,
  decodeNcError,
  decodeOverrides,
  decodeProgramStack,
  decodeProgramStatus,
  decodeSpindleTool,
  decodeVersion,
  encodeTelegram,
  isUnsupported,
  Lsv2Refused,
  programFileName,
  refusalOf,
  TelegramReader,
} from './lsv2Protocol.js';

/** The payloads below follow the layouts that pyLSV2 documents; the values are examples */
const hex = (text: string) => Buffer.from(text.replace(/\s/g, ''), 'hex');

describe('encodeTelegram', () => {
  it('writes the payload length, then the command, then the payload', () => {
    expect(encodeTelegram('A_LG', Buffer.from('INSPECT\0', 'latin1')).toString('hex'))
      .toBe('00000008' + '415f4c47' + '494e5350454354' + '00');
  });

  it('sends a command without a payload as 8 bytes', () => {
    expect(encodeTelegram('R_VR').toString('hex')).toBe('00000000' + '525f5652');
  });

  it('refuses a command that is not 4 characters', () => {
    expect(() => encodeTelegram('R_V')).toThrow('4 characters');
  });
});

describe('TelegramReader', () => {
  it('waits until a split telegram has all arrived', () => {
    const reader = new TelegramReader();
    const telegram = encodeTelegram('S_RI', hex('0004'));
    reader.push(telegram.subarray(0, 5));
    expect(reader.next()).toBeNull();
    reader.push(telegram.subarray(5));
    expect(reader.next()).toEqual({ command: 'S_RI', payload: hex('0004') });
  });

  it('cuts two telegrams that came in one chunk', () => {
    const reader = new TelegramReader();
    reader.push(Buffer.concat([encodeTelegram('T_OK'), encodeTelegram('S_RI', hex('0007'))]));
    expect(reader.next()).toEqual({ command: 'T_OK', payload: Buffer.alloc(0) });
    expect(reader.next()?.command).toBe('S_RI');
    expect(reader.next()).toBeNull();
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
