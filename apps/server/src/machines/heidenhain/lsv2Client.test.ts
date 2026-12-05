import { afterEach, describe, expect, it } from 'vitest';
import { openLsv2Session, type Lsv2Session } from './lsv2Client.js';
import { Lsv2Refused, u16 } from './lsv2Protocol.js';
import { encodeAnswer, refuse, systemParameters, TestControl, tnc640, type Lsv2Answer } from './testSupport.js';

type Answer = Lsv2Answer;

describe('openLsv2Session', () => {
  let control: TestControl;
  let session: Lsv2Session | null = null;

  afterEach(async () => {
    session?.close();
    session = null;
    await control.stop();
  });

  async function open(answer: Answer, timeoutMs = 1000): Promise<Lsv2Session> {
    control = new TestControl(answer);
    const port = await control.start();
    session = await openLsv2Session({ host: '127.0.0.1', port, timeoutMs });
    return session;
  }

  it('logs in as INSPECT, reads the version, sets the telegram size, then logs in as DNC', async () => {
    const opened = await open(tnc640());
    expect(control.commands()).toEqual(['A_LG INSPECT\0', 'R_VR', 'R_PR', `C_CC ${u16(7).toString('latin1')}`, 'A_LG DNC\0']);
    expect(opened.version).toEqual({ control: 'TNC640', ncSoftware: '340595 10 SP2', plc: 'PLC' });
    expect(opened.family).toBe('TNC 640');
  });

  it('reads the run values, with answers that arrive in pieces', async () => {
    const opened = await open(tnc640());
    expect(await opened.readExecMode()).toBe('AUTOMATIC');
    expect(await opened.readProgramStatus()).toBe('STARTED');
  });

  it('keeps 256 bytes when the control takes no bigger telegram', async () => {
    await open(tnc640({ R_PR: () => systemParameters(256) }));
    expect(control.commands()).not.toContain(`C_CC ${u16(7).toString('latin1')}`);
  });

  it('says what is missing when the control refuses the DNC login, and closes the connection', async () => {
    control = new TestControl(tnc640({ 'A_LG DNC': () => refuse(49) }));
    const port = await control.start();
    await expect(openLsv2Session({ host: '127.0.0.1', port, timeoutMs: 1000 }))
      .rejects.toThrow('refused the DNC login (error 49). Chatter needs it to read the run status: the control needs the DNC option (#18)');
  });

  it('reads the error list until the control says there is no next error', async () => {
    const errors = [encodeAnswer('S_RI', Buffer.concat([Buffer.from('0001000200000457', 'hex'), Buffer.from('Door open\0', 'latin1')]))];
    const opened = await open(tnc640({
      'R_RI 27': () => errors[0],
      'R_RI 28': () => refuse(57),
    }));
    expect(await opened.readNcErrors()).toEqual([{ errorClass: 1, group: 2, number: 1111, text: 'Door open' }]);
  });

  it('gives an empty error list when the first request says there is no error', async () => {
    const opened = await open(tnc640({ 'R_RI 27': () => refuse(57) }));
    expect(await opened.readNcErrors()).toEqual([]);
  });

  it('throws the refusal where the control does not offer the error list', async () => {
    const opened = await open(tnc640());
    const error = await opened.readNcErrors().catch(e => e);
    expect(error).toBeInstanceOf(Lsv2Refused);
    expect(error.code).toBe(22);
    expect(opened.isOpen).toBe(true);
  });

  it('closes the connection when an answer does not come in time', async () => {
    const opened = await open(tnc640({ 'R_RI 23': () => null }), 200);
    await expect(opened.readExecMode()).rejects.toThrow('no answer within 200 ms');
    expect(opened.isOpen).toBe(false);
    await expect(opened.readProgramStatus()).rejects.toThrow('Not connected');
  });

  it('notices when the control closes the connection', async () => {
    const opened = await open(tnc640());
    await control.stop();
    await expect(opened.readExecMode()).rejects.toThrow();
    expect(opened.isOpen).toBe(false);
  });

  it('fails to connect when nothing listens', async () => {
    control = new TestControl(tnc640());
    const port = await control.start();
    await control.stop();
    await expect(openLsv2Session({ host: '127.0.0.1', port, timeoutMs: 500 })).rejects.toThrow();
  });
});
