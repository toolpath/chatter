import net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { execModeOf, programStatusOf, startHeidenhainServer, telegram, type HeidenhainControl } from './heidenhain.js';
import { HEAVY_PROGRAMS } from './programs.js';
import { MachineSimulator, type MachineState } from './simulator.js';

let server: net.Server | null = null;

afterEach(() => new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve())));

async function start(control: HeidenhainControl, simulator = new MachineSimulator({ programs: HEAVY_PROGRAMS, alarms: [], speed: 1 })): Promise<number> {
  server = startHeidenhainServer(simulator, control, '127.0.0.1', 0);
  await new Promise(resolve => server!.once('listening', resolve));
  return (server!.address() as net.AddressInfo).port;
}

interface Answer {
  command: string;
  payload: Buffer;
}

/** Send each telegram and collect one answer for each */
function talk(port: number, telegrams: Buffer[]): Promise<Answer[]> {
  return new Promise((resolve, reject) => {
    const answers: Answer[] = [];
    let buffered = Buffer.alloc(0);
    const socket = net.connect(port, '127.0.0.1', () => socket.write(Buffer.concat(telegrams)));
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 8 && buffered.length >= 8 + buffered.readUInt32BE(0)) {
        const length = buffered.readUInt32BE(0);
        answers.push({ command: buffered.toString('latin1', 4, 8), payload: buffered.subarray(8, 8 + length) });
        buffered = buffered.subarray(8 + length);
      }
      if (answers.length === telegrams.length) {
        socket.end();
        resolve(answers);
      }
    });
    socket.on('error', reject);
  });
}

const login = (name: string) => telegram('A_LG', Buffer.from(`${name}\0`, 'latin1'));
const runInfo = (parameter: number) => {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(parameter);
  return telegram('R_RI', payload);
};

describe('the fake HEIDENHAIN control', () => {
  it('tells its version after the INSPECT login', async () => {
    const port = await start('TNC640');
    const [loggedIn, version] = await talk(port, [login('INSPECT'), telegram('R_VR')]);
    expect(loggedIn.command).toBe('T_OK');
    expect(version.command).toBe('S_VR');
    expect(version.payload.toString('latin1').split('\0').slice(0, 2)).toEqual(['TNC640', '340595 10 SP2']);
  });

  it('gives the run status only after the DNC login', async () => {
    const port = await start('TNC640');
    const [refused, , status] = await talk(port, [runInfo(26), login('DNC'), runInfo(26)]);
    expect(refused).toMatchObject({ command: 'T_ER' });
    expect([...refused.payload]).toEqual([1, 23]);
    expect(status.command).toBe('S_RI');
  });

  it('refuses any other login', async () => {
    const [answer] = await talk(await start('TNC640'), [login('FILE')]);
    expect([...answer.payload]).toEqual([1, 49]);
  });

  it('answers "unknown telegram" for the error list on a TNC 640, and for commands it does not know', async () => {
    const port = await start('TNC640');
    const [, errors, file] = await talk(port, [login('DNC'), runInfo(27), telegram('R_FL', Buffer.from('TNC:\\x.h\0'))]);
    expect([...errors.payload]).toEqual([1, 22]);
    expect([...file.payload]).toEqual([1, 22]);
  });

  it('gives the alarm in the error list of an iTNC 530, then "no next error"', async () => {
    // random 0: the first program, an alarm after each part, and the shortest alarm (30 s)
    const simulator = new MachineSimulator({
      programs: HEAVY_PROGRAMS, alarms: [{ code: '279', text: 'Machine guard is open' }], speed: 1, alarmChance: 1, setupSeconds: 1,
      random: () => 0,
    });
    // Run the first part to its end, so the alarm shows
    simulator.advance(1 + HEAVY_PROGRAMS[0].steps.reduce((sum, step) => sum + step.seconds, 0) + 1);
    expect(simulator.getState().alarm?.code).toBe('279');
    const port = await start('iTNC530', simulator);
    const [, first, next] = await talk(port, [login('DNC'), runInfo(27), runInfo(28)]);
    expect(first.command).toBe('S_RI');
    expect(first.payload.readInt32BE(4)).toBe(279);
    expect(first.payload.subarray(8).toString('latin1')).toContain('Machine guard is open');
    expect([...next.payload]).toEqual([1, 57]);
  });

  it('gives the program stack with the program as a TNC path', async () => {
    const port = await start('TNC640');
    const [, stack] = await talk(port, [login('DNC'), runInfo(24)]);
    const [main] = stack.payload.subarray(4).toString('latin1').split('\0');
    expect(main).toMatch(/^TNC:\\nc_prog\\.+\.h$/);
  });
});

describe('the HEIDENHAIN states of the simulator', () => {
  const state = (fields: Partial<MachineState>) => ({ mode: 'MEMORY', execution: 'ACTIVE', ...fields }) as MachineState;

  it('reports a running program as AUTOMATIC and STARTED', () => {
    expect(execModeOf(state({}))).toBe(4);
    expect(programStatusOf(state({}))).toBe(0);
  });

  it('reports the end of a part as FINISHED, a feed hold as STOPPED and an alarm as ERROR', () => {
    expect(programStatusOf(state({ execution: 'READY' }))).toBe(2);
    expect(programStatusOf(state({ execution: 'INTERRUPTED' }))).toBe(1);
    expect(programStatusOf(state({ execution: 'STOPPED' }))).toBe(5);
  });

  it('reports setup as MDI and IDLE', () => {
    expect(execModeOf(state({ mode: 'MDI', execution: 'READY' }))).toBe(1);
    expect(programStatusOf(state({ mode: 'MDI', execution: 'READY' }))).toBe(7);
  });
});
