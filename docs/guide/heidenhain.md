# HEIDENHAIN machines

Chatter reads HEIDENHAIN TNC controls (iTNC 530, TNC 320, TNC 620, TNC 640, TNC7) over LSV2, the protocol that
HEIDENHAIN's own TNCremo uses. LSV2 is plain TCP on port `19000`. Chatter needs no extra software for it.

Chatter only reads. It never sends a program, deletes a file, changes a parameter or the PLC, or presses a key on the control.

## Set up the control

1. The control needs the **DNC option (#18)** on most TNC 6xx controls. Without it, the control refuses the DNC login,
   and Chatter cannot read the run status. You can see the options on the control under **MOD > options** (or ask the machine maker).
2. The control must allow remote access over LSV2 (TNCremo). On many controls this is a setting under **MOD**
   (for example "External access"), and in the firewall settings of the control port `19000` must be open.
3. Newer controls allow LSV2 only through SSH. Then turn on the [SSH tunnel](#ssh-tunnel).
4. A TNC7 can ask the operator to allow each new connection. See [Allow the connection](#allow-the-connection).

To check the network from a computer on the same network: `nc -vz <IP address> 19000`.
The read-only probe in `apps/server/scripts/heidenhain-probe.ts` shows what a control answers
(`cd apps/server && npx tsx scripts/heidenhain-probe.ts <IP address>`; add `--ssh-key <file>` or `--ssh-password <password>`
to go through the SSH tunnel).

## Add the machine

Add the machine with the type **HEIDENHAIN TNC** and the IP address of the control.
On the machine page, **Settings** has the **LSV2 port** (`19000`). The control has no password for these reads.

## SSH tunnel

Newer TNC software (for example a TNC 640 with recent NC software, and the TNC7) takes LSV2 only through SSH.
You can tell: the control takes the connection on port 19000 but never answers, and the machine page says
"The control did not answer LSV2 ... It may need LSV2 through SSH". HEIDENHAIN's TNCremo then also asks for an SSH key.

With the tunnel on, Chatter logs in to the control over SSH (port 22) and sends LSV2 through an encrypted channel
to port 19000 on the control itself. In **Settings** of the machine (or when you add it), turn on
**Reach LSV2 through an SSH tunnel** and set:

- **SSH username**: `user` on a TNC.
- **SSH port**: `22`.
- **Private key**: paste the private key (from `-----BEGIN` to `-----END`), or pick the key file. Add the **Key passphrase** if the key has one.
- **SSH password**: only if the control still takes a password login (some older software takes `user` / `user`).
  Many controls take only key logins; then the machine page says "The control accepts only key logins".

The password, the key and the passphrase are saved on the Chatter server, as plain text in its database like the
FTP passwords, and never sent back to the browser: the settings show only whether each one is saved.
**The key gives a shell on the control as `user`.** Make a key for Chatter only, and keep the Chatter server safe.

When you change the IP address or the SSH port, type each saved SSH secret again: the password, the key and the passphrase.
Chatter does not send a saved secret to a new address. Before you save, the text under each box tells you to type it again.
If a box is empty, Chatter saves nothing and shows "Type the SSH password again" (or the key, or the passphrase).
To use no secret at the new address, click **Remove password**, **Remove key** or **Remove passphrase**.
This rule also applies when the tunnel is off, because a tunnel that you turn on later sends the secrets to the new address.
The boxes then show until you type or remove each secret. A new SSH username or LSV2 port does not move the secrets.

### Make a key and add it to the control

On any computer with OpenSSH (macOS, Linux, Windows 10 and later):

```bash
ssh-keygen -t ed25519 -C chatter -f chatter_tnc
```

This makes `chatter_tnc` (the private key, for Chatter) and `chatter_tnc.pub` (the public key, for the control).
Leave the passphrase empty, or type it in Chatter as the **Key passphrase**.

Add the public key to the control for the user `user`. On a TNC 640 this is done on the control, in the settings
for secure remote connections (the same place where TNCremo's key is allowed), usually with the key file on a USB stick.
The exact menu depends on the NC software, and may need the code number of the machine maker: see the user manual of
your control ("SSH", "secure connection" or "remote access"). To check the key from a PC on the same network:
`ssh -i chatter_tnc user@<IP address>` should log in.

### Allow the connection

A TNC7 can hold each new LSV2 connection until someone allows it. Then a window on the control screen
shows **Allow once** and **Allow always**. Until someone clicks, the control does not answer, and the machine page says
"The control did not answer LSV2 ... The control may wait for someone to allow the connection".

Click **Allow always**. **Allow once** lets in only one connection, and Chatter connects again after each
restart and each network fault. When nobody is at the control, the next connection waits again.

To get the window, add the machine in Chatter (or run the probe with `--timeout 90000`), then go to the control.
When the window shows, click **Allow always**. Chatter connects at its next try.

### Host key

The control proves who it is with its SSH host key. At the first connection, Chatter saves the key's fingerprint
(`SHA256:...`) and shows it in the settings. After that, Chatter refuses a control that shows another key, and the
machine page shows the box **SSH host key changed**, with the fingerprint of the key that the control shows now.
That happens after the control's software was reinstalled or the control was replaced, but it can also mean that
another device answers on its address. Chatter does not send the SSH login to that device.

When you know why it changed, an Admin trusts the new key:

1. Compare the fingerprint in the box with the host key of the control.
2. Click **Trust new host key**. The confirm box shows the fingerprint again.
3. If the fingerprint is the same, click **Trust this host key**. If not, click **Cancel**.

Chatter trusts only the fingerprint that the box shows, and only when the control shows that key now. If the key changed
again, Chatter trusts nothing and shows "The host key of the control changed again". Check the new fingerprint.
When Chatter trusts the key, it connects at once. The audit log records who trusted which key.
The API is `POST /api/machine/<machine ID>/ssh/trust-host-key` with `{"hostKey":"SHA256:..."}`.

An Admin can also click **Forget host key** in the settings and save. Then the next connection trusts the key that
it gets, from any device at the address, and sends the SSH login to it. So use **Trust new host key** when you can.

When you change the IP address or the SSH port of the machine, Chatter also forgets the saved host key, because a
different device can answer there. The next connection saves the key of the device at the new address. Chatter does
the same with the certificate of a Siemens control.

## What Chatter reads

Each poll reads these LSV2 values (run info):

| Value | What Chatter shows |
|-------|--------------------|
| Execution mode | Mode: MANUAL, MDI, REFERENCE, SINGLE_BLOCK or AUTOMATIC |
| Program status | Running while STARTED. STOPPED is a feed hold; INTERRUPTED is interrupted; ERROR is an alarm; FINISHED, CANCELLED and IDLE are ready |
| Program stack | Program: the main program selected in Program Run, for example `PART.h`. **Running now**: the program it called (CALL PGM), and the block number |
| Overrides | Feed, spindle and rapid override, in percent |
| Tool in spindle | Tool number, where the control gives it |

The execution mode and the program status must be readable. A control that does not give one of the other values leaves it empty.

**Parts**: LSV2 has no part counter. Chatter counts a part each time the program ends normally:
the status goes to FINISHED (M2/M30), or straight from STARTED to IDLE (FINISHED can be shorter than one poll).
An internal stop (CANCELLED) is no part. The count starts at 0 when Chatter starts.

**Not read**: spindle speed, spindle load and feed rate. LSV2 does not give them. Macro variables (Q parameters) are not read either.

### Alarms

- **iTNC 530**: Chatter reads the error window of the control and shows the first message with its number.
- **TNC 640, TNC 620, TNC 320, TNC7**: these controls do not give the error window over LSV2. The machine page says
  "Alarms cannot be read". Chatter still shows an alarm when the program stops with an error (status ERROR).
  The full alarm texts need the HEIDENHAIN OPC UA option, which Chatter does not read yet.

## Check

When a machine does not connect, the machine page shows the reason:

| Message | Meaning |
|---------|---------|
| `refused the DNC login` | The DNC option (#18) is missing, or remote access is not allowed on the control |
| `No answer from ... within ... ms` or `ECONNREFUSED` | The IP address or port is wrong, port 19000 is closed in the control firewall, or the control wants SSH |
| `the control answered error 80` | Too many LSV2 connections are open (for example TNCremo on several PCs) |
| `did not answer LSV2 ... may wait for someone to allow the connection` | Look at the control screen. Click **Allow always** (see [Allow the connection](#allow-the-connection)). If no window shows: the control takes LSV2 only through SSH, so turn on the [SSH tunnel](#ssh-tunnel). Or another client holds the LSV2 session |
| `Cannot reach SSH on ...` | Port 22 is closed, or the IP address is wrong |
| `refused the SSH login ... accepts only key logins` | Add a private key; the control takes no password |
| `did not accept the private key` | The public key is not on the control for this user |
| `The private key cannot be read` | The key text is cut, or the passphrase is wrong |
| `The SSH host key of the control changed` | See [Host key](#host-key) |
| `refused to forward the SSH tunnel` | The control does not allow forwarding to its LSV2 port for this user |

## Field notes: TNC7

One TNC7 (NC software 817620 18 SP4, on a Hermle machine) gave these results:

- LSV2 worked only through the SSH tunnel. Port 19000 took the connection on the network, but did not answer.
- SSH took only key logins at first. After the operator turned on password logins on the control,
  `user` / `user` worked. A public key that the operator imported did not work. We do not know why yet.
- Each new connection showed the window with **Allow once** and **Allow always**.
- Without the DNC option (#18), the control refused the DNC login. Then LSV2 gives only the execution mode
  (for example MANUAL or AUTOMATIC) and the axis positions. The program status, the program name, the overrides
  and the tool need the DNC option.
- The OPC UA NC Server did not start. The control log said that it needs a software option (SIK option).

Without the DNC option, the logins INSPECT, FILE, MONITOR, PLCDEBUG and DIAGNOSTICS still worked.
These logins give the version of the control, the execution mode, the axis list and the axis positions.
They do not give the program status, the program, the overrides or the tool.

The control writes its own log files. The SSH user `user` can read them. On this TNC7:

- The logbook (`/var/log/oem/logbook.log`) has one line for each event. It shows the selected program,
  the start, the NC stop and the end of each program run, with the block number. The end line also gives the reason
  (`regular`, `cancel` or `ncError`).
- The logbook also shows the operating mode, each tool change (number, name, length and radius),
  and each error message from the control and from the machine maker, with its number and text.
- At 2 MB, the logbook starts a new file. It keeps the 8 older files.

Chatter does not read these files yet. Chatter does not change them.

The LSV2 facts come from the open pyLSV2 project and from field notes on iTNC 530, TNC 640 and TNC7 controls.
Check each value on your control.
