# HEIDENHAIN machines

Chatter reads HEIDENHAIN TNC controls (iTNC 530, TNC 320, TNC 620, TNC 640, TNC7) over LSV2, the protocol that
HEIDENHAIN's own TNCremo uses. LSV2 is plain TCP on port `19000`. Chatter needs no extra software for it.

Chatter only reads. It never sends a program, deletes a file, changes a parameter or the PLC, or presses a key on the control.

## Set up the control

1. The control needs the **DNC option (#18)** on most TNC 6xx controls. Without it, the control refuses the DNC login,
   and Chatter cannot read the run status. You can see the options on the control under **MOD > options** (or ask the machine maker).
2. The control must allow remote access over LSV2 (TNCremo). On many controls this is a setting under **MOD**
   (for example "External access"), and in the firewall settings of the control port `19000` must be open.
3. Newer controls can allow LSV2 only through an SSH tunnel, with a user and a key. Chatter cannot use an SSH tunnel yet.
   If TNCremo on a PC needs SSH to reach the control, Chatter cannot reach it either.

To check the network from a computer on the same network: `nc -vz <IP address> 19000`.
The read-only probe in `apps/server/scripts/heidenhain-probe.ts` shows what a control answers
(`cd apps/server && npx tsx scripts/heidenhain-probe.ts <IP address>`).

## Add the machine

Add the machine with the type **HEIDENHAIN TNC** and the IP address of the control.
On the machine page, **Settings** has the **LSV2 port** (`19000`). The control has no password for these reads.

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

The LSV2 facts come from the open pyLSV2 project and from field notes on iTNC 530 and TNC 640 controls.
Chatter has been tried against fake controls only so far; check each value on your control.
