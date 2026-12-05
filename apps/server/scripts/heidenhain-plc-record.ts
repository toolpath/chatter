/**
 * Record the PLC memory of a HEIDENHAIN TNC7 (Hermle), READ-ONLY, to find the bytes that show the run state.
 * See docs/develop/heidenhain-plc-recorder.md for the steps of a recording session.
 *
 * Run it from apps/server:
 *   npx tsx scripts/heidenhain-plc-record.ts <host> [options]
 *
 * Options:
 *   --out <folder>        the output folder, new or empty (default heidenhain-plc-<host>-<time>)
 *   --interval <s>        the time between two samples, in seconds (default 1.5)
 *   --port <n>            the LSV2 port (default 19000)
 *   --timeout <ms>        the time limit for each request (default 5000)
 *   --ssh-key <file>      reach LSV2 through an SSH tunnel, with this private key file (OpenSSH or PEM)
 *   --ssh-password <pw>   ... or with this password
 *   --ssh-passphrase <p>  the passphrase of the private key
 *   --ssh-user <name>     the SSH user (default "user", as on a TNC)
 *   --ssh-port <n>        the SSH port (default 22)
 *   --ssh-host-key <fp>   the SSH host key that the control must show (SHA256:...). Without it, the recorder
 *                         trusts the first key and prints it.
 *
 * While it records, type a short label and push Enter to mark an event, for example "hold", "resume" or "ovr 50".
 * Type q and push Enter, or push Ctrl-C, to stop.
 *
 * It only reads. It uses the PLC reader of Chatter, so the encoder refuses each command that is not a read:
 *   A_LG INSPECT and PLCDEBUG, R_VR, R_PR, C_CC (only the telegram size), R_RI 23 and 22, R_MB, A_LO.
 * Each R_MB is in PLC_SURVEY_READS (the word and marker regions and the text slots), inside the regions that
 * the control reports (R_PR), and at most 255 bytes.
 */
import { readFileSync } from 'fs';
import { createInterface } from 'readline';
import { openPlcReader } from '../src/machines/heidenhain/lsv2PlcReader.js';
import type { SshTunnelOptions } from '../src/machines/heidenhain/lsv2Transport.js';
import { PLC_SURVEY_READS } from '../src/machines/heidenhain/plcSurveyReads.js';
import { PlcRecording, runRecording } from './heidenhain-plc/recorder.js';

interface Options {
  host: string;
  out: string;
  intervalMs: number;
  port: number;
  timeoutMs: number;
  ssh?: SshTunnelOptions;
}

const USAGE = [
  'Usage: npx tsx scripts/heidenhain-plc-record.ts <host> [--out <folder>] [--interval 1.5] [--port 19000] [--timeout 5000]',
  '       [--ssh-key <file>] [--ssh-password <pw>] [--ssh-passphrase <p>] [--ssh-user user] [--ssh-port 22] [--ssh-host-key SHA256:...]',
  'Records the PLC memory of a HEIDENHAIN TNC7. It only reads. Type a label and push Enter to mark an event. Type q to stop.',
].join('\n');

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(message ? 2 : 0);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  const options = { intervalMs: 1500, port: 19000, timeoutMs: 5000, out: undefined as string | undefined };
  const ssh: Partial<SshTunnelOptions> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => argv[++i] ?? usage(`${arg} needs a value`);
    const number = (): number => {
      const n = Number(value());
      return Number.isFinite(n) && n > 0 ? n : usage(`${arg} needs a number greater than 0`);
    };
    switch (arg) {
      case '--out': options.out = value(); break;
      case '--interval': options.intervalMs = Math.round(number() * 1000); break;
      case '--port': options.port = number(); break;
      case '--timeout': options.timeoutMs = number(); break;
      case '--ssh-key': ssh.privateKey = readFileSync(value(), 'utf8'); break;
      case '--ssh-password': ssh.password = value(); break;
      case '--ssh-passphrase': ssh.passphrase = value(); break;
      case '--ssh-user': ssh.username = value(); break;
      case '--ssh-port': ssh.port = number(); break;
      case '--ssh-host-key': ssh.hostKey = value(); break;
      case '--help': case '-h': usage(); break;
      default:
        if (arg.startsWith('-')) usage(`Unknown option ${arg}`);
        positional.push(arg);
    }
  }
  const host = positional[0] ?? usage('Give the host (IP address) of the control');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const useSsh = Object.keys(ssh).length > 0;
  return {
    ...options,
    host,
    out: options.out ?? `heidenhain-plc-${host}-${stamp}`,
    ssh: useSsh ? { ...ssh, port: ssh.port ?? 22, username: ssh.username ?? 'user' } : undefined,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { host, port, timeoutMs, ssh } = options;
  console.log(`HEIDENHAIN PLC recorder (read-only): ${host}:${port}${ssh ? ` through SSH as ${ssh.username}@${host}:${ssh.port}` : ''}`);
  console.log('The recorder only reads. It never writes to the control or to its PLC.');

  const recording = await PlcRecording.start({
    // A new connection must show the SSH host key of the first one
    openReader: hostKey => openPlcReader({ host, port, timeoutMs, ssh: ssh && { ...ssh, hostKey: hostKey ?? ssh.hostKey } }, undefined, PLC_SURVEY_READS),
    out: options.out,
    log: line => console.log(line),
  });

  const stop = new AbortController();
  const keyboard = createInterface({ input: process.stdin });
  const finish = () => {
    if (stop.signal.aborted) return;
    console.log('The recorder stops.');
    stop.abort();
    keyboard.close();
  };
  keyboard.on('line', text => {
    const label = text.trim();
    if (label === 'q') return finish();
    if (label === '' || stop.signal.aborted) return;
    const event = recording.mark(label);
    console.log(`Mark "${event.label}" at sample ${event.sample}.`);
  });
  process.on('SIGINT', finish);

  console.log(`It takes a sample each ${options.intervalMs / 1000} s. Type a label and push Enter to mark an event. Type q to stop.`);
  const progress = setInterval(() => console.log(`${recording.sampleCount} samples.`), 30_000);
  try {
    await runRecording(recording, options.intervalMs, stop.signal);
  } finally {
    clearInterval(progress);
    await recording.stop();
    keyboard.close();
  }
  console.log(`${recording.sampleCount} samples are in ${options.out}.`);
}

main().catch(error => {
  console.error(`The recorder stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
