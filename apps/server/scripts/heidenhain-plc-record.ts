/**
 * Record the PLC memory of a HEIDENHAIN TNC7 (Hermle), READ-ONLY, to find the bytes that show the run state.
 * See docs/develop/heidenhain-plc-recorder.md for the steps of a recording session.
 *
 * Run it from apps/server:
 *   npx tsx scripts/heidenhain-plc-record.ts <host> [options]
 *
 * Options:
 *   --out <folder>        the output folder, new or empty (default ~/chatter-plc-recordings/<host>-<time>, outside the repo)
 *   --interval <s>        the time between two samples, in seconds (default 1.5)
 *   --port <n>            the LSV2 port (default 19000)
 *   --timeout <ms>        the time limit for each request (default 5000)
 *   --ssh                 reach LSV2 through an SSH tunnel, with the password in CHATTER_SSH_PASSWORD
 *   --ssh-key <file>      ... or with this private key file (OpenSSH or PEM)
 *   --ssh-passphrase <p>  the passphrase of the private key
 *   --ssh-user <name>     the SSH user (default "user", as on a TNC)
 *   --ssh-port <n>        the SSH port (default 22)
 *   --ssh-host-key <fp>   the SSH host key that the control must show (SHA256:...). Without it, the recorder
 *                         trusts the key of the first connection, prints it, and each new connection must show it.
 * The SSH password comes only from the environment variable CHATTER_SSH_PASSWORD, not from the command line.
 *
 * While it records, type a short label and push Enter to mark an event, for example "hold", "resume" or "ovr 50".
 * Type q and push Enter, or push Ctrl-C, to stop.
 *
 * It only reads. It uses the PLC reader of Chatter, so the encoder refuses each command that is not a read:
 *   A_LG INSPECT and PLCDEBUG, R_VR, R_PR, C_CC (only the telegram size), R_RI 23 and 22, R_MB, A_LO.
 * Each R_MB is in PLC_SURVEY_READS (the word and marker regions and the text slots), inside the regions that
 * the control reports (R_PR), and at most 255 bytes.
 */
import { createInterface } from 'readline';
import { openPlcReader } from '../src/machines/heidenhain/lsv2PlcReader.js';
import { PLC_SURVEY_READS } from '../src/machines/heidenhain/plcSurveyReads.js';
import { argsOrExit, parseRecordArgs, RECORD_USAGE } from './heidenhain-plc/args.js';
import { PlcRecording, runRecording } from './heidenhain-plc/recorder.js';

async function main(): Promise<void> {
  const options = argsOrExit(() => parseRecordArgs(process.argv.slice(2)), RECORD_USAGE);
  const { host, port, timeoutMs, ssh } = options;
  options.warnings.forEach(warning => console.warn(warning));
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
  // The first Ctrl-C stops after the sample that is read now. A second Ctrl-C exits at once.
  process.on('SIGINT', () => {
    if (stop.signal.aborted) {
      console.log('The recorder exits now.');
      process.exit(130);
    }
    console.log('Push Ctrl-C again to exit at once.');
    finish();
  });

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
