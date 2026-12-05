import { DEFAULT_LSV2_PORT, DEFAULT_SSH_PORT, DEFAULT_SSH_USER } from '@local-chatter/shared';
import { createLogger } from '../../logging/logger.js';
import { BaseMachineConnector, errorMessage } from '../BaseMachineConnector.js';
import type {
  HeidenhainMachineConfig,
  HeidenhainMachineData,
  HeidenhainMachineStatus,
  MachineDataSnapshot,
  MachineType,
} from '../../types/index.js';
import { executionOf, programFinished } from './heidenhainValues.js';
import { openLsv2Session, type Lsv2Session, type OpenLsv2Session } from './lsv2Client.js';
import { SshTunnelError, type SshTunnelOptions } from './lsv2Transport.js';
import { isUnsupported, programFileName, type NcError } from './lsv2Protocol.js';

const DEFAULT_TIMEOUT_MS = 5000;

/** The values that a control may not offer. Once it says it does not know one, Chatter stops asking. */
type OptionalValue = 'program' | 'overrides' | 'tool' | 'errors';

/** The SSH tunnel settings. The secrets stay in the connector: getStatus() gives only whether each one is set. */
export interface SshSettings {
  enabled: boolean;
  port: number;
  username: string;
  password: string;
  privateKey: string;
  passphrase: string;
  /** The SHA256 fingerprint saved at the first connection; empty trusts the next key the control shows */
  hostKey: string;
}

/** Emitted with the fingerprint when the first SSH connection learns the host key. The poller saves it. */
export const SSH_HOST_KEY_LEARNED = 'sshHostKeyLearned';

/** Emitted when Chatter forgets the saved host key, for example at a new address. The poller saves the empty key. */
export const SSH_HOST_KEY_FORGOTTEN = 'sshHostKeyForgotten';

/** What an Admin's "trust the new host key" did, as for a Siemens certificate (TrustCertificateResult) */
export type TrustHostKeyResult =
  | 'trusted'
  /** The control shows a different host key from the one that the Admin saw */
  | 'stale'
  /** The control shows the saved host key: there is nothing to trust */
  | 'nothing-to-trust';

const log = createLogger('heidenhain');

/** The alarm of the poll: undefined fields when Chatter cannot tell */
interface AlarmValues {
  alarm?: boolean;
  alarmCode?: string;
  alarmText?: string;
}

/**
 * Connector for HEIDENHAIN TNC controls (iTNC 530, TNC 320/620/640, TNC7) over LSV2 (TCP 19000).
 * The control needs the DNC option (#18) for the run status. Chatter only reads; it never sends a command
 * that changes the control (see READ_ONLY_COMMANDS in lsv2Protocol.ts).
 *
 * Newer TNC software answers LSV2 only through SSH. With the SSH tunnel on, Chatter logs in over SSH (key or
 * password) and runs LSV2 through a forwarded channel. The host key is trusted at the first connection
 * and must stay the same after that.
 *
 * LSV2 gives no spindle speed, spindle load or part counter. The part count is the number of programs
 * that ended normally (FINISHED) since Chatter started watching the machine.
 */
export class HeidenhainConnector extends BaseMachineConnector {
  readonly type: MachineType = 'heidenhain';

  public lsv2Port: number;
  private ssh: SshSettings;

  private session: Lsv2Session | null = null;
  private data: HeidenhainMachineData = {};
  private readonly unsupported = new Set<OptionalValue>();
  private previousStatus: string | undefined;
  private partsFinished = 0;
  /** Counts the disconnects, so a connect that ends after a disconnect does not keep its session, as for Siemens */
  private disconnects = 0;
  /** The host key that the control showed in place of the saved one, or null */
  private presentedHostKey: string | null = null;

  constructor(config: HeidenhainMachineConfig, private readonly openSession: OpenLsv2Session = openLsv2Session) {
    super({
      id: config.id,
      name: config.name || 'HEIDENHAIN TNC',
      host: config.host,
      ftpPort: config.ftpPort,
      ftpUser: config.ftpUser,
      ftpPassword: config.ftpPassword,
      timeout: config.timeout || DEFAULT_TIMEOUT_MS,
    });

    this.id = config.id || `heidenhain_${Date.now()}`;
    this.lsv2Port = config.lsv2Port || DEFAULT_LSV2_PORT;
    this.ssh = {
      enabled: config.sshTunnel ?? false,
      port: config.sshPort || DEFAULT_SSH_PORT,
      username: config.sshUser || DEFAULT_SSH_USER,
      password: config.sshPassword || '',
      privateKey: config.sshPrivateKey || '',
      passphrase: config.sshPassphrase || '',
      hostKey: config.sshHostKey || '',
    };
  }

  async connect(): Promise<void> {
    this.disconnect();
    const disconnects = this.disconnects;
    try {
      const session = await this.openSession({ host: this.host, port: this.lsv2Port, timeoutMs: this.timeout, ssh: this.sshOptions() });
      if (disconnects !== this.disconnects) {
        // The machine was disconnected while the session opened, for example at a poll timeout or a new IP address.
        // It must not keep the session, nor learn its host key.
        session.close();
        throw new Error('Disconnected while connecting');
      }
      this.session = session;
      this.connected = true;
      this.presentedHostKey = null;
      this.clearErrors();
      this.learnHostKey(this.session.hostKey);
    } catch (error) {
      this.connected = false;
      // A connect that ends after a disconnect (for example to the old IP address) must not show its host key
      if (error instanceof SshTunnelError && error.presentedHostKey && disconnects === this.disconnects) {
        this.refusedHostKey(error.presentedHostKey);
      }
      this.addError(`Connection failed: ${errorMessage(error, 'Unknown connection error')}`);
      throw error;
    }
    // A new connection may reach a control with other software, so ask for everything again
    this.unsupported.clear();
    this.previousStatus = undefined;
    this.data.control = this.session.version.control || undefined;
    this.data.ncSoftware = this.session.version.ncSoftware || undefined;
  }

  /** The tunnel options, or undefined when LSV2 goes straight over TCP */
  private sshOptions(): SshTunnelOptions | undefined {
    if (!this.ssh.enabled) return undefined;
    return {
      port: this.ssh.port,
      username: this.ssh.username,
      password: this.ssh.password || undefined,
      privateKey: this.ssh.privateKey || undefined,
      passphrase: this.ssh.passphrase || undefined,
      hostKey: this.ssh.hostKey || undefined,
    };
  }

  /** Trust on first use: keep the host key of the first SSH connection, and tell the poller to save it */
  private learnHostKey(hostKey: string | undefined): void {
    if (!this.ssh.enabled || !hostKey || this.ssh.hostKey) return;
    this.ssh.hostKey = hostKey;
    this.emit(SSH_HOST_KEY_LEARNED, hostKey);
  }

  /** Keep the refused host key for the status, and log it once for each new key */
  private refusedHostKey(presented: string): void {
    if (this.presentedHostKey !== presented) {
      log.warn('The SSH host key of the control changed. Chatter did not send the login.', {
        machine: this.id, saved: this.ssh.hostKey, presented,
      });
    }
    this.presentedHostKey = presented;
  }

  /**
   * An Admin trusts the new host key of the control. The key must be the one that the Admin saw in the status,
   * so the Admin trusts only a key that they checked, as for a Siemens certificate. The next poll connects with it.
   */
  trustSshHostKey(hostKey: string): TrustHostKeyResult {
    if (this.presentedHostKey === null) return 'nothing-to-trust';
    if (this.presentedHostKey !== hostKey) return 'stale';
    log.info('An Admin trusted the new SSH host key of the control', { machine: this.id, hostKey });
    this.presentedHostKey = null;
    this.ssh.hostKey = hostKey;
    this.emit(SSH_HOST_KEY_LEARNED, hostKey);
    this.disconnect();
    return 'trusted';
  }

  disconnect(): void {
    this.disconnects++;
    this.session?.close();
    this.session = null;
    this.connected = false;
  }

  async poll(): Promise<HeidenhainMachineStatus> {
    this.clearErrors();

    if (!this.session || !this.connected) {
      if (!(await this.ensureConnected())) {
        return this.getStatus();
      }
    }

    const previous = { ...this.data };
    try {
      await this.readValues(this.connectedSession());
      this.updatePollTime();
      this.emitDataChanges(previous, this.data);
    } catch (error) {
      this.handlePollError(error);
    }
    return this.getStatus();
  }

  /** The execution mode and the program status must come, or the poll fails. The other values may not. */
  private async readValues(session: Lsv2Session): Promise<void> {
    const mode = await session.readExecMode();
    const status = await session.readProgramStatus();

    if (programFinished(this.previousStatus, status)) this.partsFinished += 1;
    this.previousStatus = status;

    this.data.mode = mode;
    this.data.programStatus = status;
    this.data.execution = executionOf(status);
    this.data.partCount = this.partsFinished;

    const stack = await this.readOptional(session, 'program', () => session.readProgramStack());
    this.data.program = stack?.main ? programFileName(stack.main) : undefined;
    this.data.currentProgram = stack?.current ? programFileName(stack.current) : undefined;
    this.data.line = stack?.line;

    const overrides = await this.readOptional(session, 'overrides', () => session.readOverrides());
    this.data.feedOverride = overrides?.feed;
    this.data.spindleOverride = overrides?.spindle;
    this.data.rapidOverride = overrides?.rapid;

    const tool = await this.readOptional(session, 'tool', () => session.readSpindleTool());
    this.data.toolNumber = tool?.number;

    Object.assign(this.data, await this.readAlarm(session, status));
  }

  /**
   * One value that the control may not offer. Undefined when the control does not give it.
   * A lost connection still fails the poll, so the next one connects again.
   */
  private async readOptional<T>(session: Lsv2Session, name: OptionalValue, read: () => Promise<T>): Promise<T | undefined> {
    if (this.unsupported.has(name)) return undefined;
    try {
      return await read();
    } catch (error) {
      if (!session.isOpen) throw error;
      if (isUnsupported(error)) this.unsupported.add(name);
      else this.addError(`Cannot read the ${name}: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * The error window of the control. LSV2 gives it on the iTNC 530; TNC 640/620/TNC7 do not know the request,
   * and then Chatter says that it cannot read the alarms, rather than "no alarm".
   * A program status of ERROR is an alarm either way.
   */
  private async readAlarm(session: Lsv2Session, status: string): Promise<AlarmValues> {
    const errorStatus = status === 'ERROR';
    let errors: NcError[] | undefined;
    if (!this.unsupported.has('errors')) {
      try {
        errors = await session.readNcErrors();
      } catch (error) {
        if (!session.isOpen) throw error;
        if (isUnsupported(error)) this.unsupported.add('errors');
        else this.addError(`Alarms cannot be read: ${errorMessage(error)}`);
      }
    }

    if (errors === undefined) {
      if (this.unsupported.has('errors')) {
        this.addError(`Alarms cannot be read: this control (${this.data.control ?? 'HEIDENHAIN'}) does not give its error list over LSV2`);
      }
      return errorStatus
        ? { alarm: true, alarmCode: undefined, alarmText: 'The program stopped with an error' }
        : { alarm: undefined, alarmCode: undefined, alarmText: undefined };
    }

    const [first] = errors;
    if (first) return { alarm: true, alarmCode: String(first.number), alarmText: first.text || undefined };
    if (errorStatus) return { alarm: true, alarmCode: undefined, alarmText: 'The program stopped with an error' };
    return { alarm: false, alarmCode: undefined, alarmText: undefined };
  }

  private connectedSession(): Lsv2Session {
    if (!this.session) throw new Error('Not connected');
    return this.session;
  }

  getStatus(): HeidenhainMachineStatus {
    return {
      id: this.id,
      name: this.name,
      host: this.host,
      type: 'heidenhain',
      lsv2Port: this.lsv2Port,
      sshTunnel: this.ssh.enabled,
      sshPort: this.ssh.port,
      sshUser: this.ssh.username,
      hasSshPassword: this.hasSshPassword,
      hasSshPrivateKey: this.hasSshPrivateKey,
      hasSshPassphrase: this.hasSshPassphrase,
      sshHostKey: this.ssh.hostKey,
      ...(this.presentedHostKey !== null && { sshHostKeyChanged: { presentedHostKey: this.presentedHostKey } }),
      ftpPort: this.ftpPort,
      ftpUser: this.ftpUser,
      hasFtpPassword: this.hasFtpPassword,
      connected: this.connected,
      lastPollTime: this.lastPollTime,
      errors: this.errors,
      data: { ...this.data },
    };
  }

  /** True while connected. A failed poll disconnects, and a closed socket shows here too. */
  checkConnection(): boolean {
    return this.session !== null && this.session.isOpen && this.connected;
  }

  getDataSnapshot(): MachineDataSnapshot {
    const custom: Record<string, string | number | boolean> = {};
    if (this.data.programStatus !== undefined) custom.programStatus = this.data.programStatus;
    if (this.data.currentProgram !== undefined) custom.currentProgram = this.data.currentProgram;
    if (this.data.feedOverride !== undefined) custom.feedOverride = this.data.feedOverride;
    if (this.data.spindleOverride !== undefined) custom.spindleOverride = this.data.spindleOverride;

    return this.buildSnapshot({
      mode: this.data.mode,
      execution: this.data.execution,
      program: this.data.program,
      toolNumber: this.data.toolNumber,
      partCount: this.data.partCount,
      alarm: this.data.alarm,
      alarmCode: this.data.alarmCode,
      alarmMessage: this.data.alarmText,
    }, custom);
  }

  /** HEIDENHAIN has no macro variables over LSV2. The settings code calls this for every machine type. */
  updateMacros(): void {
    // Nothing to read
  }

  /**
   * Change the SSH tunnel settings that are set; the next poll connects with them.
   * An empty secret removes it; an empty host key forgets the saved one.
   */
  updateSshSettings(settings: Partial<SshSettings>): void {
    for (const [key, value] of Object.entries(settings) as [keyof SshSettings, SshSettings[keyof SshSettings] | undefined][]) {
      if (value !== undefined) (this.ssh as unknown as Record<string, unknown>)[key] = value;
    }
    if (settings.hostKey === '') this.presentedHostKey = null;
    this.disconnect();
  }

  /**
   * Forget the saved host key, and tell the poller to save that. The next SSH connection trusts the key that it gets,
   * as at the first connection. With no saved key, it only disconnects, as SiemensConnector.forgetServerCertificate.
   */
  forgetSshHostKey(): void {
    this.presentedHostKey = null;
    if (this.ssh.hostKey !== '') {
      this.ssh.hostKey = '';
      this.emit(SSH_HOST_KEY_FORGOTTEN);
    }
    this.disconnect();
  }

  /** The port of the SSH server, where the saved SSH secrets go */
  get sshPort(): number {
    return this.ssh.port;
  }

  get hasSshPassword(): boolean {
    return this.ssh.password !== '';
  }

  get hasSshPrivateKey(): boolean {
    return this.ssh.privateKey !== '';
  }

  get hasSshPassphrase(): boolean {
    return this.ssh.passphrase !== '';
  }

  /** The next poll connects on the new port */
  updateLsv2Port(port: number): void {
    this.lsv2Port = port;
    this.disconnect();
  }
}
