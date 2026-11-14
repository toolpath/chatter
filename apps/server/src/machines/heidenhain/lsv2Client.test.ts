import net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkReadOnly, openLsv2Session, type Lsv2Session } from './lsv2Client.js';
import { encodeTelegram, Lsv2Refused, TelegramReader, u16, type Telegram } from './lsv2Protocol.js';

type Answer = (telegram: Telegram) => Buffer | null;

const ok = () => encodeTelegram('T_OK');
const refuse = (code: number) => encodeTelegram('T_ER', Buffer.from([1, code]));

function systemParameters(maxBlockLength: number): Buffer {
  const payload = Buffer.alloc(120);
  payload.writeUInt16BE(maxBlockLength, 98);
  return encodeTelegram('S_PR', payload);
}

/** A small LSV2 server on this computer. `answer` replies to each telegram; null sends nothing. */
class TestControl {
  readonly received: Telegram[] = [];
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  /** Split each answer in two writes, as TCP may */
  splitAnswers = true;

  constructor(private readonly answer: Answer) {}

  async start(): Promise<number> {
    this.server = net.createServer(socket => {
      this.sockets.add(socket);
      const reader = new TelegramReader();
      socket.on('data', chunk => {
        reader.push(chunk);
        for (let telegram = reader.next(); telegram; telegram = reader.next()) {
          this.received.push(telegram);
          const reply = this.answer(telegram);
          if (!reply) continue;
          if (this.splitAnswers && reply.length > 5) {
            socket.write(reply.subarray(0, 5));
            setTimeout(() => socket.write(reply.subarray(5)), 2);
          } else {
            socket.write(reply);
          }
        }
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    return (this.server!.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => this.server?.close(resolve));
  }

  commands(): string[] {
    return this.received.map(telegram => `${telegram.command} ${telegram.payload.toString('latin1')}`.trim());
  }
}

/** A TNC 640 with the DNC option, running PART.h */
function tnc640(overrides: Partial<Record<string, Answer>> = {}): Answer {
  return telegram => {
    const login = telegram.payload.toString('latin1').replace(/\0/g, '');
    const key = telegram.command === 'A_LG' ? `A_LG ${login}` : telegram.command === 'R_RI' ? `R_RI ${telegram.payload.readUInt16BE(0)}` : telegram.command;
    const override = overrides[key];
    if (override) return override(telegram);
    switch (key) {
      case 'A_LG INSPECT':
      case 'A_LG DNC':
      case 'C_CC': return ok();
      case 'R_VR': return encodeTelegram('S_VR', Buffer.from('TNC640\x00340595 10 SP2\x00PLC\x00000\x00', 'latin1'));
      case 'R_PR': return systemParameters(4096);
      case 'R_RI 23': return encodeTelegram('S_RI', u16(4));
      case 'R_RI 26': return encodeTelegram('S_RI', u16(0));
      case 'R_RI 27': return refuse(22);
      default: return refuse(22);
    }
  };
}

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
    const errors = [encodeTelegram('S_RI', Buffer.concat([Buffer.from('0001000200000457', 'hex'), Buffer.from('Door open\0', 'latin1')]))];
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

describe('checkReadOnly', () => {
  it('lets through only the commands that read, and the session commands', () => {
    expect(() => checkReadOnly('R_RI', u16(23))).not.toThrow();
    expect(() => checkReadOnly('A_LG', Buffer.from('DNC\0'))).not.toThrow();
  });

  it('refuses file transfer, delete, parameter, PLC and key commands', () => {
    for (const command of ['C_FL', 'R_FL', 'C_FD', 'C_DD', 'C_MC', 'R_MB', 'C_EK', 'C_LK', 'C_DT']) {
      expect(() => checkReadOnly(command, Buffer.alloc(0))).toThrow('not a read-only');
    }
  });

  it('allows C_CC only to set the telegram size', () => {
    expect(() => checkReadOnly('C_CC', u16(7))).not.toThrow();
    expect(() => checkReadOnly('C_CC', u16(1))).toThrow('telegram size'); // RESET_TNC
    expect(() => checkReadOnly('C_CC', u16(12))).toThrow('telegram size'); // screen dump
  });
});
