import { mustTypePasswordAgain } from '@local-chatter/shared';
import { BaseMachineConnector, DEFAULT_FTP_USER } from '../machines/BaseMachineConnector.js';
import type { BrotherConnector } from '../machines/brother/BrotherConnector.js';
import type { HaasConnector } from '../machines/haas/HaasConnector.js';
import { MTConnectConnector } from '../machines/mtconnect/MTConnectConnector.js';
import { DmgMoriConnector } from '../machines/mtconnect/DmgMoriConnector.js';
import type { FanucConnector } from '../machines/fanuc/FanucConnector.js';
import { SiemensConnector } from '../machines/siemens/SiemensConnector.js';
import { HeidenhainConnector } from '../machines/heidenhain/HeidenhainConnector.js';
import { DEFAULT_SSH_PORT, DEFAULT_SSH_USER } from '@local-chatter/shared';
import { DEFAULT_DATA_PORTS, DEFAULT_HAAS_QUERY_PORT } from './machinePorts.js';
import type {
  BaseMachineConfig,
  BrotherMachineConfig,
  BrotherMachineUpdate,
  FanucMachineConfig,
  FanucMachineUpdate,
  HaasMachineConfig,
  HaasMachineUpdate,
  HeidenhainMachineConfig,
  HeidenhainMachineUpdate,
  MacroConfig,
  MTConnectMachineConfig,
  MTConnectMachineUpdate,
  SiemensMachineConfig,
  SiemensMachineUpdate,
  UpdateMachineRequest,
  AddMachineRequest,
} from '../types/index.js';

/**
 * Settings rules for machines:
 * the defaults for a new machine, and how changed settings reach a live connector.
 */

const DEFAULT_FTP_PORT = 21;
const DEFAULT_BROTHER_UNIT = 'in';
const DEFAULT_MTCONNECT_AGENT = 'generic';

/** A config with every default filled in. `Optional` fields may still be empty. */
type Complete<Config, Optional extends keyof Config = never> =
  Required<Omit<Config, 'timeout' | Optional>> & Pick<Config, Optional>;

export type NewBrotherMachine = Complete<BrotherMachineConfig>;
export type NewHaasMachine = Complete<HaasMachineConfig>;
export type NewMTConnectMachine = Complete<MTConnectMachineConfig, 'mtConnectDeviceId'>;
export type NewFanucMachine = Complete<FanucMachineConfig, 'toolNumberVariable' | 'partCounterVariable'>;
export type NewSiemensMachine = Complete<SiemensMachineConfig, 'opcuaServerThumbprint'>;
export type NewHeidenhainMachine = Complete<HeidenhainMachineConfig>;

type FtpSettings = Pick<BaseMachineConfig, 'ftpPort' | 'ftpUser' | 'ftpPassword'>;

/** The FTP settings, with a default for each one that is empty */
export function withFtpDefaults(settings: FtpSettings): Required<FtpSettings> {
  return {
    ftpPort: settings.ftpPort || DEFAULT_FTP_PORT,
    ftpUser: settings.ftpUser || DEFAULT_FTP_USER,
    ftpPassword: settings.ftpPassword || '',
  };
}

/** An ID made from the machine type and the time, for a new machine that has no ID */
function newMachineId(type: string): string {
  return `${type}_${Date.now()}`;
}

export function newBrotherMachine(config: BrotherMachineConfig): NewBrotherMachine {
  return {
    id: config.id || newMachineId('brother'),
    name: config.name,
    host: config.host,
    dataPort: config.dataPort || DEFAULT_DATA_PORTS.brother,
    ...withFtpDefaults(config),
    defaultUnit: config.defaultUnit || DEFAULT_BROTHER_UNIT,
    macros: config.macros || [],
  };
}

export function newHaasMachine(config: HaasMachineConfig): NewHaasMachine {
  return {
    id: config.id || newMachineId('haas'),
    name: config.name,
    host: config.host,
    dataPort: config.dataPort || DEFAULT_DATA_PORTS.haas,
    queryPort: config.queryPort || DEFAULT_HAAS_QUERY_PORT,
    ...withFtpDefaults(config),
    macros: config.macros || [],
  };
}

export function newMTConnectMachine(config: MTConnectMachineConfig): NewMTConnectMachine {
  return {
    id: config.id || newMachineId('mtconnect'),
    name: config.name,
    host: config.host,
    // The port scan runs on the first poll, so the default is only a first guess
    mtConnectPort: config.mtConnectPort || DEFAULT_DATA_PORTS.mtconnect,
    mtConnectDeviceId: config.mtConnectDeviceId || undefined,
    agentType: config.agentType || DEFAULT_MTCONNECT_AGENT,
    ...withFtpDefaults(config),
    macros: config.macros || [],
  };
}

export function newFanucMachine(config: FanucMachineConfig): NewFanucMachine {
  return {
    id: config.id || newMachineId('fanuc'),
    name: config.name,
    host: config.host,
    focasPort: config.focasPort || DEFAULT_DATA_PORTS.fanuc,
    ...withFtpDefaults(config),
    toolNumberVariable: config.toolNumberVariable || undefined,
    partCounterVariable: config.partCounterVariable || undefined,
    ignoredMessageTypes: config.ignoredMessageTypes || [],
    macros: config.macros || [],
  };
}

export function newSiemensMachine(config: SiemensMachineConfig): NewSiemensMachine {
  return {
    id: config.id || newMachineId('siemens'),
    name: config.name,
    host: config.host,
    opcuaPort: config.opcuaPort || DEFAULT_DATA_PORTS.siemens,
    opcuaUser: config.opcuaUser?.trim() || '',
    opcuaPassword: config.opcuaPassword || '',
    opcuaSecurity: config.opcuaSecurity || 'none',
    ...withFtpDefaults(config),
    macros: config.macros || [],
  };
}

export function newHeidenhainMachine(config: HeidenhainMachineConfig): NewHeidenhainMachine {
  return {
    id: config.id || newMachineId('heidenhain'),
    name: config.name,
    host: config.host,
    lsv2Port: config.lsv2Port || DEFAULT_DATA_PORTS.heidenhain,
    ...withFtpDefaults(config),
    sshTunnel: config.sshTunnel ?? false,
    sshPort: config.sshPort || DEFAULT_SSH_PORT,
    sshUser: config.sshUser?.trim() || DEFAULT_SSH_USER,
    sshPassword: config.sshPassword || '',
    sshPrivateKey: normalizePrivateKey(config.sshPrivateKey),
    sshPassphrase: config.sshPassphrase || '',
    // Learned at the first SSH connection, never set from a request
    sshHostKey: '',
  };
}

/** A pasted key often lost its last line break, or got Windows ones. ssh2 wants the plain text. */
export function normalizePrivateKey(key: string | undefined): string {
  const trimmed = (key ?? '').replace(/\r\n/g, '\n').trim();
  return trimmed ? `${trimmed}\n` : '';
}

/**
 * Copy only the fields an add request may set.
 * A JSON body can carry more, such as an id, and those must not reach the database.
 */
export function fieldsOfAddRequest(request: AddMachineRequest): Omit<AddMachineRequest, 'type'> {
  return {
    name: request.name,
    host: request.host,
    dataPort: request.dataPort,
    queryPort: request.queryPort,
    ftpPort: request.ftpPort,
    ftpUser: request.ftpUser,
    ftpPassword: request.ftpPassword,
    defaultUnit: request.defaultUnit,
    macros: request.macros,
    mtConnectPort: request.mtConnectPort,
    mtConnectDeviceId: request.mtConnectDeviceId,
    agentType: request.agentType,
    focasPort: request.focasPort,
    opcuaPort: request.opcuaPort,
    opcuaUser: request.opcuaUser,
    opcuaPassword: request.opcuaPassword,
    opcuaSecurity: request.opcuaSecurity,
    lsv2Port: request.lsv2Port,
    sshTunnel: request.sshTunnel,
    sshPort: request.sshPort,
    sshUser: request.sshUser,
    sshPassword: request.sshPassword,
    sshPrivateKey: request.sshPrivateKey,
    sshPassphrase: request.sshPassphrase,
  };
}

/** Pick the MTConnect connector that fits the agent type */
export function createMTConnectConnector(config: MTConnectMachineConfig): MTConnectConnector {
  return config.agentType === 'dmg_mori' ? new DmgMoriConnector(config) : new MTConnectConnector(config);
}

interface CommonUpdate {
  name?: string;
  host?: string;
  ftpPort?: number;
  ftpUser?: string;
  ftpPassword?: string;
  macros?: MacroConfig[];
}

type ConnectorWithMacros = BaseMachineConnector & { updateMacros(macros: MacroConfig[]): void };

/** A change that would send a saved password to a new address, with no password in the change */
export class PasswordNeededError extends Error {}

/** The fields of a change that tell where each saved password goes */
interface DestinationUpdate {
  host?: string;
  ftpPort?: number;
  ftpPassword?: string;
  opcuaPort?: number;
  opcuaPassword?: string;
  sshPort?: number;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
}

/**
 * A saved password goes only to the address where the user saved it, so a typing error cannot send it to a different device.
 * A new IP address, or a new port of the password (FTP port, OPC UA port, SSH port), moves the password.
 * The SSH secrets of a HEIDENHAIN machine (password, private key, key passphrase) go to the SSH port, also while the tunnel is off,
 * because a later tunnel sends them there.
 * Then the change must have the password again. An empty password removes it.
 * A new username does not move the password: it still goes to the same machine and port.
 * The rule is in the shared package (mustTypePasswordAgain), so the web form shows the same rule.
 * Throws PasswordNeededError, before anything is saved.
 */
export function checkSavedPasswordsStay(connector: BaseMachineConnector, updates: DestinationUpdate): void {
  const moves = (hasSavedPassword: boolean, newPassword: string | undefined, port: number, newPort: number | undefined) =>
    mustTypePasswordAgain({
      hasSavedPassword,
      isPasswordSent: newPassword !== undefined,
      saved: { host: connector.host, port },
      change: { host: updates.host, port: newPort },
    });
  const secrets: [string, boolean][] = [
    ['FTP password', moves(connector.hasFtpPassword, updates.ftpPassword, connector.ftpPort, updates.ftpPort)],
  ];
  if (connector instanceof SiemensConnector) {
    secrets.push(['OPC UA password', moves(connector.hasOpcuaPassword, updates.opcuaPassword, connector.opcuaPort, updates.opcuaPort)]);
  }
  if (connector instanceof HeidenhainConnector) {
    const sshMoves = (hasSaved: boolean, newSecret: string | undefined) => moves(hasSaved, newSecret, connector.sshPort, updates.sshPort);
    secrets.push(
      ['SSH password', sshMoves(connector.hasSshPassword, updates.sshPassword)],
      ['SSH private key', sshMoves(connector.hasSshPrivateKey, updates.sshPrivateKey)],
      ['SSH key passphrase', sshMoves(connector.hasSshPassphrase, updates.sshPassphrase)],
    );
  }
  const missing = secrets.filter(([, isMoved]) => isMoved).map(([name]) => name);
  if (missing.length === 0) return;
  // The last word of each name is the kind (password, key, passphrase), and the form has a Remove button for each kind
  const kinds = [...new Set(missing.map(name => name.slice(name.lastIndexOf(' ') + 1)))];
  const what = orList(kinds);
  throw new PasswordNeededError(`Type the ${missing.join(' and the ')} again. `
    + `You changed the IP address or a port. Chatter does not send a saved ${what} to a new address. `
    + `To use no ${what}, click ${orList(kinds.map(kind => `Remove ${kind}`))}.`);
}

/** "a", "a or b", "a, b or c" */
function orList(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

/** An empty FTP password removes the saved one. A missing one keeps it. */
function applyCommonUpdate(connector: ConnectorWithMacros, updates: CommonUpdate): void {
  if (updates.name !== undefined) connector.name = updates.name;
  connector.updateFTPConfig({
    host: updates.host,
    ftpPort: updates.ftpPort,
    ftpUser: updates.ftpUser,
    ftpPassword: updates.ftpPassword,
  });
  if (updates.macros !== undefined) connector.updateMacros(updates.macros);
}

/** Drop the connection, so the next poll connects with the new settings */
function reconnect(connector: BaseMachineConnector): void {
  connector.disconnect();
  connector.connected = false;
}

export function applyBrotherUpdate(connector: BrotherConnector, updates: BrotherMachineUpdate): void {
  const addressChanged = (updates.host !== undefined && updates.host !== connector.host)
    || (updates.dataPort !== undefined && updates.dataPort !== connector.dataPort);
  if (addressChanged) connector.forgetControl();
  applyCommonUpdate(connector, updates);
  if (updates.dataPort !== undefined) connector.dataPort = updates.dataPort;
  if (updates.host !== undefined || updates.dataPort !== undefined) reconnect(connector);
}

export function applyHaasUpdate(connector: HaasConnector, updates: HaasMachineUpdate): void {
  applyCommonUpdate(connector, updates);
  if (updates.dataPort !== undefined) connector.dataPort = updates.dataPort;
  if (updates.queryPort !== undefined) connector.queryPort = updates.queryPort;
  if (updates.host !== undefined || updates.dataPort !== undefined || updates.queryPort !== undefined) {
    reconnect(connector);
  }
}

export function applyMTConnectUpdate(connector: MTConnectConnector, updates: MTConnectMachineUpdate): void {
  applyCommonUpdate(connector, updates);
  if (updates.mtConnectPort !== undefined) connector.mtConnectPort = updates.mtConnectPort;
  if (updates.mtConnectDeviceId !== undefined) connector.mtConnectDeviceId = updates.mtConnectDeviceId || undefined;
  if (updates.agentType !== undefined) connector.agentType = updates.agentType;
  if (updates.host !== undefined || updates.mtConnectPort !== undefined || updates.mtConnectDeviceId !== undefined) {
    reconnect(connector);
  }
}

export function applyFanucUpdate(connector: FanucConnector, updates: FanucMachineUpdate): void {
  applyCommonUpdate(connector, updates);
  if (updates.focasPort !== undefined) connector.updateFocasPort(updates.focasPort);
  if (updates.toolNumberVariable !== undefined) connector.updateToolNumberVariable(updates.toolNumberVariable);
  if (updates.partCounterVariable !== undefined) connector.updatePartCounterVariable(updates.partCounterVariable);
  if (updates.ignoredMessageTypes !== undefined) connector.updateIgnoredMessageTypes(updates.ignoredMessageTypes);
  if (updates.host !== undefined) reconnect(connector);
}

export function applySiemensUpdate(connector: SiemensConnector, updates: SiemensMachineUpdate): void {
  // A different device can answer at a new address, so its certificate is not the trusted one (F-11).
  // The next connect trusts the certificate that it gets there, as at the first connect.
  const addressChanged = (updates.host !== undefined && updates.host !== connector.host)
    || (updates.opcuaPort !== undefined && updates.opcuaPort !== connector.opcuaPort);
  if (addressChanged) connector.forgetServerCertificate();
  applyCommonUpdate(connector, updates);
  const opcua = {
    port: updates.opcuaPort,
    user: updates.opcuaUser?.trim(),
    password: updates.opcuaPassword,
    security: updates.opcuaSecurity,
  };
  if (Object.values(opcua).some(value => value !== undefined)) {
    connector.updateOpcUaSettings(opcua);
  } else if (updates.host !== undefined) {
    reconnect(connector);
  }
}

export function applyHeidenhainUpdate(connector: HeidenhainConnector, updates: HeidenhainMachineUpdate): void {
  // A different device can answer at a new address, so its host key is not the trusted one, as for a Siemens certificate.
  // The next SSH connection trusts the key that it gets there, as at the first connection.
  const addressChanged = (updates.host !== undefined && updates.host !== connector.host)
    || (updates.sshPort !== undefined && updates.sshPort !== connector.sshPort);
  if (addressChanged) connector.forgetSshHostKey();
  applyCommonUpdate(connector, updates);
  const ssh = {
    enabled: updates.sshTunnel,
    port: updates.sshPort,
    username: updates.sshUser,
    password: updates.sshPassword,
    privateKey: updates.sshPrivateKey,
    passphrase: updates.sshPassphrase,
    hostKey: updates.sshHostKey,
  };
  const sshChanged = Object.values(ssh).some(value => value !== undefined);
  if (sshChanged) connector.updateSshSettings(ssh);
  if (updates.lsv2Port !== undefined) connector.updateLsv2Port(updates.lsv2Port);
  else if (updates.host !== undefined || sshChanged) reconnect(connector);
}

/** Only the fields that a HEIDENHAIN machine has */
export function toHeidenhainUpdate(updates: UpdateMachineRequest): HeidenhainMachineUpdate {
  return {
    name: updates.name,
    host: updates.host,
    lsv2Port: updates.lsv2Port,
    ftpPort: updates.ftpPort,
    ftpUser: updates.ftpUser,
    ftpPassword: updates.ftpPassword,
    sshTunnel: updates.sshTunnel,
    sshPort: updates.sshPort,
    // An empty user means the TNC default
    sshUser: updates.sshUser === undefined ? undefined : updates.sshUser.trim() || DEFAULT_SSH_USER,
    sshPassword: updates.sshPassword,
    sshPrivateKey: updates.sshPrivateKey === undefined ? undefined : normalizePrivateKey(updates.sshPrivateKey),
    sshPassphrase: updates.sshPassphrase,
    // A request may only forget the saved host key; the connector learns it from the control
    sshHostKey: updates.sshHostKey === '' ? '' : undefined,
  };
}

/** Only the fields that a Siemens machine has */
export function toSiemensUpdate(updates: UpdateMachineRequest): SiemensMachineUpdate {
  return {
    name: updates.name,
    host: updates.host,
    opcuaPort: updates.opcuaPort,
    opcuaUser: updates.opcuaUser?.trim(),
    opcuaPassword: updates.opcuaPassword,
    opcuaSecurity: updates.opcuaSecurity,
    ftpPort: updates.ftpPort,
    ftpUser: updates.ftpUser,
    ftpPassword: updates.ftpPassword,
    macros: updates.macros,
  };
}

/** The web UI may send the FANUC macro variable numbers as text */
export function toFanucUpdate(updates: UpdateMachineRequest): FanucMachineUpdate {
  return {
    name: updates.name,
    host: updates.host,
    focasPort: updates.focasPort,
    ftpPort: updates.ftpPort,
    ftpUser: updates.ftpUser,
    ftpPassword: updates.ftpPassword,
    toolNumberVariable: toOptionalNumber(updates.toolNumberVariable),
    partCounterVariable: toOptionalNumber(updates.partCounterVariable),
    ignoredMessageTypes: updates.ignoredMessageTypes,
    macros: updates.macros,
  };
}

function toOptionalNumber(value: number | string | undefined): number | undefined {
  return value === '' || value === undefined ? undefined : Number(value);
}
