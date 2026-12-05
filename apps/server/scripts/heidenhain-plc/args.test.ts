import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { parseDiffArgs, parseRecordArgs, UsageError } from './args.js';

const NOW = new Date('2026-12-10T08:15:30.123Z');
const HOME = '/home/operator';
const record = (argv: string[], env: Record<string, string> = {}) => parseRecordArgs(argv, env, NOW, HOME);

describe('parseRecordArgs', () => {
  it('gives the defaults, and an output folder in the home folder, outside the repo', () => {
    expect(record(['192.168.0.29'])).toEqual({
      host: '192.168.0.29',
      out: join(HOME, 'chatter-plc-recordings', '192.168.0.29-2026-12-10T08-15-30-123Z'),
      intervalMs: 1500,
      port: 19000,
      timeoutMs: 5000,
      ssh: undefined,
      warnings: [],
    });
  });

  it('reads the interval in seconds, and the other options', () => {
    expect(record(['tnc', '--interval', '0.25', '--port', '19001', '--timeout', '800', '--out', 'here'])).toMatchObject({
      host: 'tnc', intervalMs: 250, port: 19001, timeoutMs: 800, out: 'here',
    });
  });

  it('takes the SSH password only from CHATTER_SSH_PASSWORD, and turns the tunnel on with --ssh', () => {
    expect(record(['tnc', '--ssh'], { CHATTER_SSH_PASSWORD: 'secret' }).ssh).toEqual({ password: 'secret', port: 22, username: 'user' });
    expect(record(['tnc', '--ssh-user', 'oem', '--ssh-port', '2222', '--ssh-host-key', 'SHA256:abc'], { CHATTER_SSH_PASSWORD: 'pw' }).ssh)
      .toEqual({ password: 'pw', port: 2222, username: 'oem', hostKey: 'SHA256:abc' });
    expect(() => record(['tnc', '--ssh-password', 'secret'])).toThrow('CHATTER_SSH_PASSWORD');
  });

  it('warns when CHATTER_SSH_PASSWORD is set but the tunnel is off', () => {
    const args = record(['tnc'], { CHATTER_SSH_PASSWORD: 'secret' });
    expect(args.ssh).toBeUndefined();
    expect(args.warnings).toEqual([expect.stringContaining('--ssh')]);
  });

  it('takes only whole port numbers from 1 to 65535', () => {
    for (const port of ['19000.5', '0', '65536', '-1', 'x', '1e3']) {
      expect(() => record(['tnc', '--port', port]), port).toThrow('--port needs a whole number from 1 to 65535');
      expect(() => record(['tnc', '--ssh-port', port]), port).toThrow('--ssh-port needs a whole number from 1 to 65535');
    }
    expect(record(['tnc', '--ssh-port', '65535']).ssh?.port).toBe(65535);
  });

  it('refuses a bad interval or timeout, a missing value, an unknown option and a missing host', () => {
    expect(() => record(['tnc', '--interval', '0'])).toThrow('--interval needs a number greater than 0');
    expect(() => record(['tnc', '--timeout', '1.5'])).toThrow('--timeout needs a whole number greater than 0');
    expect(() => record(['tnc', '--out'])).toThrow('--out needs a value');
    expect(() => record(['tnc', '--write'])).toThrow('Unknown option --write');
    expect(() => record([])).toThrow('Give the host');
  });

  it('asks for the usage text with --help', () => {
    expect(() => record(['--help'])).toThrow(UsageError);
    expect(() => record(['-h'])).toThrow(expect.objectContaining({ message: '' }));
  });
});

describe('parseDiffArgs', () => {
  it('gives the defaults', () => {
    expect(parseDiffArgs(['rec'])).toEqual({ folder: 'rec', windows: [], ignore: [], margin: 1, track: [], limit: 40 });
  });

  it('reads --between, the windows, the ignored samples, the margin, the tracks and the limit', () => {
    expect(parseDiffArgs(['rec', '--between', 'stop', 'cancel', '--window', '113-130', '--window', '7', '--ignore', '34-43',
      '--margin', '2', '--track', 'ovr', '--track', 'sovr', '--limit', '5'])).toEqual({
      folder: 'rec',
      between: ['stop', 'cancel'],
      windows: [{ from: 113, to: 130 }, { from: 7, to: 7 }],
      ignore: [{ from: 34, to: 43 }],
      margin: 2,
      track: ['ovr', 'sovr'],
      limit: 5,
    });
  });

  it('says what is wrong with a window, an ignored range, a count, or a second folder', () => {
    expect(() => parseDiffArgs(['rec', '--window', '130-113'])).toThrow('"130-113" is not a window of samples');
    expect(() => parseDiffArgs(['rec', '--ignore', 'a-b'])).toThrow('"a-b" is not a window of samples');
    expect(() => parseDiffArgs(['rec', '--margin', '-1'])).toThrow('--margin needs a whole number');
    expect(() => parseDiffArgs(['rec', '--between', 'hold'])).toThrow('--between needs a value');
    expect(() => parseDiffArgs(['rec', 'other'])).toThrow('Unknown option other');
    expect(() => parseDiffArgs([])).toThrow('Give the folder of a recording');
  });
});
