/**
 * The command-line options of the PLC recorder (heidenhain-plc-record.ts) and of the diff (heidenhain-plc-diff.ts).
 * A wrong option throws UsageError: the CLI shows the message and the usage text. --help throws it with no message.
 */
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { SshTunnelOptions } from '../../src/machines/heidenhain/lsv2Transport.js';
import { parseWindow, type SampleWindow } from './diff.js';

export class UsageError extends Error {}

/** The options of `parse`. On a UsageError: show the message and the usage text, and exit (0 for --help, else 2). */
export function argsOrExit<T>(parse: () => T, usage: string): T {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (error.message) console.error(error.message);
    console.error(usage);
    return process.exit(error.message ? 2 : 0);
  }
}

/** The environment variable with the SSH password. A password on the command line goes into the shell history. */
export const SSH_PASSWORD_ENV = 'CHATTER_SSH_PASSWORD';

export const RECORD_USAGE = [
  'Usage: npx tsx scripts/heidenhain-plc-record.ts <host> [--out <folder>] [--interval 1.5] [--port 19000] [--timeout 5000]',
  '       [--ssh] [--ssh-key <file>] [--ssh-passphrase <p>] [--ssh-user user] [--ssh-port 22] [--ssh-host-key SHA256:...]',
  `The SSH password comes from the environment variable ${SSH_PASSWORD_ENV}.`,
  'Records the PLC memory of a HEIDENHAIN TNC7. It only reads. Type a label and push Enter to mark an event. Type q to stop.',
].join('\n');

export const DIFF_USAGE = 'Usage: npx tsx scripts/heidenhain-plc-diff.ts <folder> [--between hold resume] [--window 113-130 ...] '
  + '[--ignore 34-43 ...] [--margin 1] [--track ovr ...] [--limit 40]';

/** Reads the options one by one. Each reader throws UsageError with the option name. */
class Options {
  private position = -1;
  constructor(private readonly argv: string[]) {}

  next(): string | undefined {
    this.position += 1;
    return this.argv[this.position];
  }

  value(option: string): string {
    const value = this.next();
    if (value === undefined) throw new UsageError(`${option} needs a value`);
    return value;
  }

  integer(option: string, min: number, max = Number.MAX_SAFE_INTEGER, what = `a whole number from ${min} to ${max}`): number {
    const text = this.value(option);
    const n = Number(text);
    if (!/^\d+$/.test(text) || n < min || n > max) throw new UsageError(`${option} needs ${what}`);
    return n;
  }

  port(option: string): number {
    return this.integer(option, 1, 65535);
  }

  window(option: string): SampleWindow {
    const text = this.value(option);
    try {
      return parseWindow(text);
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
  }
}

const isHelp = (arg: string) => arg === '--help' || arg === '-h';

export interface RecordArgs {
  host: string;
  out: string;
  intervalMs: number;
  port: number;
  timeoutMs: number;
  ssh?: SshTunnelOptions;
  /** Things that the CLI shows before it starts */
  warnings: string[];
}

/**
 * The options of the recorder. The default output folder is in the home folder (~/chatter-plc-recordings), outside
 * the repo, because a recording holds the program names of the shop.
 */
export function parseRecordArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, now = new Date(), home = homedir()): RecordArgs {
  const options = new Options(argv);
  const args: RecordOptions = { intervalMs: 1500, port: 19000, timeoutMs: 5000, positional: [] };
  const ssh: Partial<SshTunnelOptions> = {};
  let useSsh = false;
  for (let arg = options.next(); arg !== undefined; arg = options.next()) {
    if (isHelp(arg)) throw new UsageError('');
    useSsh ||= arg.startsWith('--ssh');
    if (arg.startsWith('--ssh')) sshOption(arg, options, ssh);
    else recordOption(arg, options, args);
  }
  const { positional: [host], ...rest } = args;
  if (!host) throw new UsageError('Give the host (IP address) of the control');
  const password = env[SSH_PASSWORD_ENV];
  return {
    ...rest,
    host,
    out: rest.out ?? defaultFolder(home, host, now),
    ssh: useSsh ? sshTunnel(ssh, password) : undefined,
    warnings: unusedPassword(password, useSsh),
  };
}

const unusedPassword = (password: string | undefined, useSsh: boolean) =>
  (password && !useSsh ? [`${SSH_PASSWORD_ENV} is set, but the SSH tunnel is off. Give --ssh to use it.`] : []);

/** ~/chatter-plc-recordings/<host>-<time>: outside the repo */
const defaultFolder = (home: string, host: string, now: Date) =>
  join(home, 'chatter-plc-recordings', `${host.replace(/[^\w.-]/g, '-')}-${now.toISOString().replace(/[:.]/g, '-')}`);

/** The tunnel options, with the password of the environment and the defaults of a TNC */
function sshTunnel(ssh: Partial<SshTunnelOptions>, password: string | undefined): SshTunnelOptions {
  return { ...ssh, ...(password ? { password } : {}), port: ssh.port ?? 22, username: ssh.username ?? 'user' };
}

interface RecordOptions {
  out?: string;
  intervalMs: number;
  port: number;
  timeoutMs: number;
  positional: string[];
}

/** One option of the recorder that is not an --ssh option, or the host */
function recordOption(arg: string, options: Options, args: RecordOptions): void {
  switch (arg) {
    case '--out': args.out = options.value(arg); break;
    case '--interval': args.intervalMs = seconds(options.value(arg)); break;
    case '--port': args.port = options.port(arg); break;
    case '--timeout': args.timeoutMs = options.integer(arg, 1, undefined, 'a whole number greater than 0'); break;
    default:
      if (arg.startsWith('-')) throw new UsageError(`Unknown option ${arg}`);
      args.positional.push(arg);
  }
}

/** One --ssh option. --ssh only turns the tunnel on. */
function sshOption(arg: string, options: Options, ssh: Partial<SshTunnelOptions>): void {
  switch (arg) {
    case '--ssh': break;
    case '--ssh-key': ssh.privateKey = readFileSync(options.value(arg), 'utf8'); break;
    case '--ssh-password':
      throw new UsageError(`Do not give the SSH password on the command line: the shell keeps it, and other users can see it. Set ${SSH_PASSWORD_ENV}.`);
    case '--ssh-passphrase': ssh.passphrase = options.value(arg); break;
    case '--ssh-user': ssh.username = options.value(arg); break;
    case '--ssh-port': ssh.port = options.port(arg); break;
    case '--ssh-host-key': ssh.hostKey = options.value(arg); break;
    default: throw new UsageError(`Unknown option ${arg}`);
  }
}

function seconds(text: string): number {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError('--interval needs a number greater than 0');
  return Math.round(n * 1000);
}

export interface DiffArgs {
  folder: string;
  between?: [string, string];
  windows: SampleWindow[];
  ignore: SampleWindow[];
  margin: number;
  track: string[];
  limit: number;
}

export function parseDiffArgs(argv: string[]): DiffArgs {
  const options = new Options(argv);
  const args: Omit<DiffArgs, 'folder'> & { folder?: string } = { windows: [], ignore: [], margin: 1, track: [], limit: 40 };
  for (let arg = options.next(); arg !== undefined; arg = options.next()) {
    if (isHelp(arg)) throw new UsageError('');
    switch (arg) {
      case '--between': args.between = [options.value(arg), options.value(arg)]; break;
      case '--window': args.windows.push(options.window(arg)); break;
      case '--ignore': args.ignore.push(options.window(arg)); break;
      case '--margin': args.margin = options.integer(arg, 0, undefined, 'a whole number'); break;
      case '--track': args.track.push(options.value(arg)); break;
      case '--limit': args.limit = options.integer(arg, 0, undefined, 'a whole number'); break;
      default:
        if (arg.startsWith('-') || args.folder) throw new UsageError(`Unknown option ${arg}`);
        args.folder = arg;
    }
  }
  if (!args.folder) throw new UsageError('Give the folder of a recording');
  return { ...args, folder: args.folder };
}
