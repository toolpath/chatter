import { mustTypePasswordAgain } from '@local-chatter/shared';
import type { Machine, MacroConfig, OpcUaSecurity } from '../../types';
import { DEFAULT_LSV2_PORT, DEFAULT_MTCONNECT_PORT, DEFAULT_OPCUA_PORT } from '../../types';
import { EMPTY_SSH_TUNNEL, type SshTunnelValues } from './SshTunnelFields';

/** The values in the "Edit Machine" form. Each machine type uses only some of them. */
export interface EditFormState extends SshTunnelValues {
  name: string;
  host: string;
  dataPort: number;
  queryPort: number;
  ftpPort: number;
  ftpUser: string;
  /** A new FTP password. Empty means "keep the saved password". */
  ftpPassword: string;
  /** True after the user clicks "Remove password" */
  removeFtpPassword: boolean;
  macros: MacroConfig[];
  // MTConnect-specific
  mtConnectPort: number;
  mtConnectDeviceId: string;
  agentType: string;
  // FANUC-specific
  focasPort: number;
  // Text, because the input can be empty
  toolNumberVariable: string;
  partCounterVariable: string;
  ignoredMessageTypes: string[];
  // Siemens-specific
  opcuaPort: number;
  /** Empty for an anonymous login */
  opcuaUser: string;
  /** A new OPC UA password. Empty means "keep the saved password". */
  opcuaPassword: string;
  /** True after the user clicks "Remove password" */
  removeOpcuaPassword: boolean;
  opcuaSecurity: OpcUaSecurity;
  // HEIDENHAIN-specific (the SSH tunnel values come from SshTunnelValues)
  lsv2Port: number;
  /** True after the user clicks "Remove" next to a saved SSH secret */
  removeSshPassword: boolean;
  removeSshPrivateKey: boolean;
  removeSshPassphrase: boolean;
  /** True after the user clicks "Forget host key" */
  forgetSshHostKey: boolean;
}

export const DEFAULT_PORTS = {
  brotherData: 10000,
  haasData: 9998,
  haasQuery: 5051,
  ftp: 21,
  focas: 8193,
  opcua: DEFAULT_OPCUA_PORT,
  lsv2: DEFAULT_LSV2_PORT,
} as const;

const DEFAULT_FTP_USER = 'anonymous';
const DEFAULT_AGENT_TYPE = 'generic';

export const EMPTY_EDIT_FORM: EditFormState = {
  name: '',
  host: '',
  dataPort: DEFAULT_PORTS.brotherData,
  queryPort: DEFAULT_PORTS.haasQuery,
  ftpPort: DEFAULT_PORTS.ftp,
  ftpUser: DEFAULT_FTP_USER,
  ftpPassword: '',
  removeFtpPassword: false,
  macros: [],
  mtConnectPort: DEFAULT_MTCONNECT_PORT,
  mtConnectDeviceId: '',
  agentType: DEFAULT_AGENT_TYPE,
  focasPort: DEFAULT_PORTS.focas,
  toolNumberVariable: '',
  partCounterVariable: '',
  ignoredMessageTypes: [],
  opcuaPort: DEFAULT_PORTS.opcua,
  opcuaUser: '',
  opcuaPassword: '',
  removeOpcuaPassword: false,
  opcuaSecurity: 'none',
  lsv2Port: DEFAULT_PORTS.lsv2,
  ...EMPTY_SSH_TUNNEL,
  removeSshPassword: false,
  removeSshPrivateKey: false,
  removeSshPassphrase: false,
  forgetSshHostKey: false,
};

/** Fill the form from the machine's saved settings */
export function editFormFromMachine(machine: Machine): EditFormState {
  const common: EditFormState = {
    ...EMPTY_EDIT_FORM,
    name: machine.name,
    host: machine.host,
    ftpPort: machine.ftpPort || DEFAULT_PORTS.ftp,
    ftpUser: machine.ftpUser || DEFAULT_FTP_USER,
    macros: machine.macros || [],
  };

  switch (machine.type) {
    case 'brother':
      return { ...common, dataPort: machine.dataPort || DEFAULT_PORTS.brotherData };
    case 'haas':
      return {
        ...common,
        dataPort: machine.dataPort || DEFAULT_PORTS.haasData,
        queryPort: machine.queryPort || DEFAULT_PORTS.haasQuery,
      };
    case 'mtconnect':
      return {
        ...common,
        mtConnectPort: machine.mtConnectPort || DEFAULT_MTCONNECT_PORT,
        mtConnectDeviceId: machine.mtConnectDeviceId || '',
        agentType: machine.agentType || DEFAULT_AGENT_TYPE,
      };
    case 'fanuc':
      return {
        ...common,
        focasPort: machine.focasPort || DEFAULT_PORTS.focas,
        toolNumberVariable: machine.toolNumberVariable?.toString() || '',
        partCounterVariable: machine.partCounterVariable?.toString() || '',
        ignoredMessageTypes: (machine.ignoredMessageTypes || []).map(String),
      };
    case 'siemens':
      return {
        ...common,
        opcuaPort: machine.opcuaPort || DEFAULT_PORTS.opcua,
        opcuaUser: machine.opcuaUser || '',
        opcuaSecurity: machine.opcuaSecurity || 'none',
      };
    case 'heidenhain':
      return {
        ...common,
        lsv2Port: machine.lsv2Port || DEFAULT_PORTS.lsv2,
        sshTunnel: machine.sshTunnel ?? false,
        sshUser: machine.sshUser || EMPTY_SSH_TUNNEL.sshUser,
        sshPort: machine.sshPort || EMPTY_SSH_TUNNEL.sshPort,
      };
  }
}

/**
 * The server never sends a saved password back, so the form only says what to change:
 * a new password, an empty one to remove it, or nothing to keep it.
 */
function passwordChange(newPassword: string, remove: boolean): string | undefined {
  if (newPassword !== '') return newPassword;
  if (remove) return '';
  return undefined;
}

/**
 * The form as the server wants it: the message types become numbers, and bad entries are dropped.
 * A macro row with no location yet is not sent.
 * An empty password box keeps the saved password.
 */
export function editFormToUpdate(form: EditFormState) {
  const {
    ftpPassword, removeFtpPassword, opcuaPassword, removeOpcuaPassword,
    sshPassword, removeSshPassword, sshPrivateKey, removeSshPrivateKey, sshPassphrase, removeSshPassphrase, forgetSshHostKey,
    ...fields
  } = form;
  const newFtpPassword = passwordChange(ftpPassword, removeFtpPassword);
  const newOpcuaPassword = passwordChange(opcuaPassword, removeOpcuaPassword);
  const newSshPassword = passwordChange(sshPassword, removeSshPassword);
  const newSshPrivateKey = passwordChange(sshPrivateKey, removeSshPrivateKey);
  const newSshPassphrase = passwordChange(sshPassphrase, removeSshPassphrase);
  return {
    ...fields,
    // A secret is sent only when it changes: a new one, or "" to remove it
    ...(newFtpPassword !== undefined && { ftpPassword: newFtpPassword }),
    ...(newOpcuaPassword !== undefined && { opcuaPassword: newOpcuaPassword }),
    ...(newSshPassword !== undefined && { sshPassword: newSshPassword }),
    ...(newSshPrivateKey !== undefined && { sshPrivateKey: newSshPrivateKey }),
    ...(newSshPassphrase !== undefined && { sshPassphrase: newSshPassphrase }),
    // "" forgets the saved host key; the server takes no other value
    ...(forgetSshHostKey && { sshHostKey: '' as const }),
    macros: form.macros.filter(macro => Number.isInteger(macro.location)),
    ignoredMessageTypes: form.ignoredMessageTypes
      .map(text => parseInt(text, 10))
      .filter(number => !isNaN(number)),
  };
}

/** After a save, the typed passwords are gone from the page. The server now has them. */
export function withoutPasswordChange(form: EditFormState): EditFormState {
  return {
    ...form,
    ftpPassword: '',
    removeFtpPassword: false,
    opcuaPassword: '',
    removeOpcuaPassword: false,
    sshPassword: '',
    removeSshPassword: false,
    sshPrivateKey: '',
    removeSshPrivateKey: false,
    sshPassphrase: '',
    removeSshPassphrase: false,
    forgetSshHostKey: false,
  };
}

/** The text under a password box. It tells what happens to the password on save. */
export interface PasswordHint {
  text: string;
  /** The server refuses the save until the user types the password again or removes it */
  mustTypeAgain: boolean;
}

type PasswordPort = 'ftpPort' | 'opcuaPort' | 'sshPort';

/**
 * The server sends a saved password only to the address where the user saved it (checkSavedPasswordsStay).
 * The rule is in the shared package (mustTypePasswordAgain), and the server uses it too.
 * The server removes the spaces around the IP address.
 */
function movesSavedPassword(form: EditFormState, saved: EditFormState, hasSavedPassword: boolean, port: PasswordPort, isPasswordSent: boolean): boolean {
  return mustTypePasswordAgain({
    hasSavedPassword,
    isPasswordSent,
    saved: { host: saved.host.trim(), port: saved[port] },
    // An empty IP address is no new address: the server refuses it with "Host is required" first
    change: { host: form.host.trim() || undefined, port: form[port] },
  });
}

/** The text has the same sentences as the refusal of the server */
function passwordHint(form: EditFormState, saved: EditFormState, hasSavedPassword: boolean, port: 'ftpPort' | 'opcuaPort'): PasswordHint {
  const [newPassword, remove, portName] = port === 'ftpPort'
    ? [form.ftpPassword, form.removeFtpPassword, 'FTP port']
    : [form.opcuaPassword, form.removeOpcuaPassword, 'OPC UA port'];
  const hint = (text: string, mustTypeAgain = false) => ({ text, mustTypeAgain });
  if (newPassword !== '') return hint('This new password is saved when you click Save changes.');
  if (remove) return hint('The saved password is removed when you click Save changes.');
  if (movesSavedPassword(form, saved, hasSavedPassword, port, false)) {
    return hint(`Type the password again. You changed the IP address or the ${portName}. `
      + 'Chatter does not send a saved password to a new address. To use no password, click Remove password.', true);
  }
  if (hasSavedPassword) return hint('A password is saved. Leave this empty to keep it.');
  return hint('No password is saved.');
}

/** A secret of the SSH tunnel of a HEIDENHAIN machine */
export type SshSecret = 'sshPassword' | 'sshPrivateKey' | 'sshPassphrase';

const REMOVE_SSH_SECRET = {
  sshPassword: 'removeSshPassword',
  sshPrivateKey: 'removeSshPrivateKey',
  sshPassphrase: 'removeSshPassphrase',
} as const;

/** True when the form moves a saved SSH secret to a new IP address or SSH port, and does not type it again or remove it */
export function sshSecretMustTypeAgain(form: EditFormState, saved: EditFormState, secret: SshSecret, hasSavedSecret: boolean): boolean {
  const isSent = form[secret] !== '' || form[REMOVE_SSH_SECRET[secret]];
  return movesSavedPassword(form, saved, hasSavedSecret, 'sshPort', isSent);
}

/** True when the form moves a saved SSH secret to a new IP address or SSH port, also when the user typed it again or removed it */
export function sshSecretMoves(form: EditFormState, saved: EditFormState, hasSavedSecret: boolean): boolean {
  return movesSavedPassword(form, saved, hasSavedSecret, 'sshPort', false);
}

/** `saved`: the form as the server has it, to find a new address */
export function ftpPasswordHint(form: EditFormState, hasSavedPassword: boolean, saved: EditFormState): PasswordHint {
  return passwordHint(form, saved, hasSavedPassword, 'ftpPort');
}

export function opcuaPasswordHint(form: EditFormState, hasSavedPassword: boolean, saved: EditFormState): PasswordHint {
  return passwordHint(form, saved, hasSavedPassword, 'opcuaPort');
}
