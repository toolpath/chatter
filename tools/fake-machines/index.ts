import type { Server } from 'net';
import { networkInterfaces } from 'os';
import { startBrotherServer } from './brother.js';
import { addToChatter, loginFromEnvironment, PASSWORD_VARIABLE, USERNAME_VARIABLE } from './chatterApi.js';
import { startFtpServer } from './ftp.js';
import { startHaasServers } from './haas.js';
import { startHeidenhainServer, startSilentLsv2Server } from './heidenhain.js';
import { FAKE_SSH_PASSWORD, FAKE_SSH_USER, loadOrCreateKeys, startFakeSshServer, type FakeSshKeys } from './fakeSsh.js';
import { startMTConnectAgent } from './mtconnect.js';
import { hostsFor, type Hosts } from './network.js';
import { readOptions } from './options.js';
import { PROFILES, type HeidenhainProfile, type MachineProfile } from './profiles.js';
import { ftpRootFor, prepareSampleFiles } from './sampleFiles.js';
import { MachineSimulator } from './simulator.js';
import { slowStartOf, type SlowStart } from './tcp.js';

/**
 * Start fake CNC machines on this computer so ChatterBox V2 has data to show.
 *
 *   npm run fake-machines                 start the machines
 *   npm run fake-machines -- --add        also add them to Chatter (needs CHATTER_USERNAME and CHATTER_PASSWORD)
 *   npm run fake-machines -- --speed 10   run 10 times faster than real time
 *   npm run fake-machines -- --lan        let other devices on the local network find them, like real machines
 *   npm run fake-machines -- --slow-start 0   answer at once; by default Brother and Haas answer slowly for 10 seconds after Chatter connects
 *   npm run fake-machines -- --reply-delay 1.5   after the slow start, Brother and Haas take 1.5 seconds for each answer, like a busy control
 *   npm run fake-machines -- --ssh        the HEIDENHAIN fakes answer LSV2 only through SSH (ports 2222 and 2223)
 */

function startMachine(profile: MachineProfile, speed: number, host: string, slowStart: SlowStart, sshKeys: FakeSshKeys | null): Server[] {
  const simulator = new MachineSimulator({ programs: profile.programs, alarms: profile.alarms, speed });
  simulator.start();
  const control = profile.kind === 'heidenhain' && sshKeys
    ? startHeidenhainBehindSsh(profile, simulator, host, sshKeys)
    : startControlServers(profile, simulator, host, slowStart);
  return [...control, startFtpServer(ftpRootFor(profile.name), host, profile.ftpPort)];
}

/**
 * A HEIDENHAIN fake with newer software: port 19000 takes TCP but never answers,
 * and LSV2 answers only through the SSH server, which forwards 127.0.0.1:19000 to a private LSV2 server.
 */
function startHeidenhainBehindSsh(profile: HeidenhainProfile, simulator: MachineSimulator, host: string, keys: FakeSshKeys): Server[] {
  const lsv2 = startHeidenhainServer(simulator, profile.control, '127.0.0.1', 0);
  const lsv2Port = () => {
    const address = lsv2.address();
    return address && typeof address === 'object' ? address.port : null;
  };
  return [lsv2, startSilentLsv2Server(host, profile.port), startFakeSshServer(keys, host, profile.sshPort, profile.port, lsv2Port)];
}

/** A real MTConnect agent is a PC that answers at once, so only Brother and Haas start slowly. The HEIDENHAIN fake answers at once too. */
function startControlServers(profile: MachineProfile, simulator: MachineSimulator, host: string, slowStart: SlowStart): Server[] {
  switch (profile.kind) {
    case 'brother': return [startBrotherServer(simulator, host, profile.port, slowStart)];
    case 'haas': return startHaasServers(simulator, host, profile, slowStart);
    case 'mtconnect': return [startMTConnectAgent(simulator, profile.identity, host, profile.port)];
    case 'heidenhain': return [startHeidenhainServer(simulator, profile.control, host, profile.port)];
  }
}

function portsOf(profile: MachineProfile, ssh: boolean): string {
  if (profile.kind === 'haas') return `${profile.dataPort} + ${profile.queryPort}`;
  if (profile.kind === 'heidenhain' && ssh) return `${profile.port} (SSH ${profile.sshPort})`;
  return String(profile.port);
}

function whereTheyAre(hosts: Hosts): string {
  return hosts.listen === hosts.machine
    ? `on ${hosts.machine} (only this computer)`
    : `on ${hosts.machine} (other devices on the local network can find them)`;
}

/** Make the sample programs of each machine, the first time it starts */
function prepareAllSampleFiles(): Promise<void[]> {
  return Promise.all(PROFILES.map(profile => prepareSampleFiles(ftpRootFor(profile.name), profile.programFolder, profile.programs)));
}

/** Add the machines to Chatter with the login from the environment variables. The machines run either way. */
async function addAllMachines(api: string, machineHost: string, ssh: boolean): Promise<void> {
  const login = loginFromEnvironment(process.env);
  if (!login) {
    console.error(`Not adding the machines: Chatter needs a login. Set ${USERNAME_VARIABLE} and ${PASSWORD_VARIABLE}, for example:`);
    console.error(`  ${USERNAME_VARIABLE}=admin ${PASSWORD_VARIABLE}='your password' npm run fake-machines -- --add`);
    return;
  }
  console.log(`Adding machines to Chatter at ${api}:`);
  await addToChatter(api, login, PROFILES, machineHost, ssh).catch(error => {
    console.error(`  Could not reach Chatter (${error.message}). Is "npm run dev" running?`);
  });
}

async function main(): Promise<void> {
  const options = readOptions(process.argv.slice(2));
  const hosts = hostsFor(options.lan, networkInterfaces());
  await prepareAllSampleFiles();
  const slowStart = slowStartOf(options.slowStartSeconds, options.replyDelaySeconds);
  const sshKeys = options.ssh ? loadOrCreateKeys() : null;
  const servers = PROFILES.flatMap(profile => startMachine(profile, options.speed, hosts.listen, slowStart, sshKeys));
  servers.forEach(server => server.on('error', error => {
    console.error(`Could not open a port: ${error.message}`);
    process.exit(1);
  }));

  console.log(`Fake machines running at ${options.speed}x speed ${whereTheyAre(hosts)}:`);
  console.table(PROFILES.map(p => ({ machine: p.name, type: p.request.type, ports: portsOf(p, sshKeys !== null), ftp: p.ftpPort })));
  if (sshKeys) {
    console.log(`HEIDENHAIN fakes answer LSV2 only through SSH: user "${FAKE_SSH_USER}", password "${FAKE_SSH_PASSWORD}",`);
    console.log(`or the private key in ${sshKeys.clientKeyFile} (paste it in the machine settings).`);
  }

  if (options.add) await addAllMachines(options.api, hosts.machine, options.ssh);
  console.log('Press Ctrl+C to stop.');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
