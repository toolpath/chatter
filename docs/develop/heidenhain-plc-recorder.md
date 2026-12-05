# HEIDENHAIN PLC recorder

The PLC recorder reads the PLC memory of a HEIDENHAIN TNC7 at an interval and writes each sample to a folder.
The operator marks each event (for example a feed hold) on the keyboard. Then the diff script finds the bytes
that change with the events. We use these bytes to make the PLC map of a machine.
It is a tool for developers. Users do not need it.

## The recorder only reads

The recorder never writes to the control or to its PLC. It uses the PLC reader of Chatter, and the encoder of
Chatter refuses each command that is not a read. The recorder sends only these commands:

- `A_LG` with `INSPECT` and `PLCDEBUG` (the logins), and `A_LO` (the log out)
- `R_VR` (the version), `R_PR` (the PLC memory layout), and `C_CC` only to set the telegram size
- `R_RI 23` (the mode) and `R_RI 22` (the axis positions)
- `R_MB` (read PLC memory)

Each `R_MB` reads at most 255 bytes. Each read must be inside a range of the survey table `PLC_SURVEY_READS`
(the word region, the marker region, and the text slots of the connector), and inside the region that the control
reports with `R_PR`. The encoder and the PLC reader of Chatter apply these rules when the recorder runs: they refuse
each read that breaks a rule, before a byte goes out.

The tests in `tools/guardrails` check the code. The recorder imports from Chatter only `openPlcReader` and the
survey table. It opens no connection itself, and it writes to no stream. The connector of Chatter cannot import the
survey table: it reads only `PLC_READS`.

Do not use pyLSV2 or another LSV2 library for a recording. These libraries can write to the control.

## Record

Run the recorder from `apps/server` on a computer on the shop network.
A TNC7 takes LSV2 only through SSH. Give the SSH password in the environment variable `CHATTER_SSH_PASSWORD`,
not on the command line, because the shell keeps the command line. Then give `--ssh`:

```bash
cd apps/server
read -rs CHATTER_SSH_PASSWORD && export CHATTER_SSH_PASSWORD
npx tsx scripts/heidenhain-plc-record.ts <IP address> --ssh --out ~/chatter-plc-recordings/plc-2026-12-10
```

- `--out <folder>`: a new or empty folder. The default is `~/chatter-plc-recordings/<host>-<time>`, in your home
  folder. Keep each recording outside the repo.
- `--interval <s>`: the time between two samples. The default is 1.5 s. One sample reads about 57 KB.
- `--ssh-key <file>`, `--ssh-user <name>`, `--ssh-port <n>`: the other SSH options, as for
  [the probe](../guide/heidenhain.md#set-up-the-control).
- `--ssh-host-key <SHA256:...>`: the host key that the control must show. At the first connection, the recorder
  shows the host key of the control. Give it with this option the next time.
- `--help` shows all the options.

The control can show a window that asks to allow the connection. Click **Allow always** on the control.

If the connection is lost, the recorder connects again. After each failed try, it waits longer: 1 s, 2 s, 4 s, and
so on, up to 60 s. It writes one line when the connection is lost, one line for the first failed try, and one line
when it is connected again. It stops when the control refuses the login 3 times in a row.

Each new connection must show the SSH host key of the first connection. If the key changes, the recorder stops.
If the PLC memory layout changes, the recorder also stops. Then start a new recording.

While the recorder runs:

- Type a short label and push Enter to mark an event, for example `hold`, `resume` or `ovr 50`.
- Type `q` and push Enter, or push Ctrl-C, to stop. The recorder logs out and closes the connection.
  Push Ctrl-C a second time to exit at once.

The output folder holds:

- `index.json`: the control, the PLC version, the layout, the raw `R_PR` answer (hex), and the PLC address of
  each byte of a sample file.
- `0000.bin`, `0001.bin`, ...: the bytes of each sample.
- `samples.jsonl`: one line for each sample, with the time, the mode, the axis positions and the texts of the slots.
- `events.jsonl`: one line for each mark, with the time, the label and the first sample that can show the event.

A recording holds the program names and the tool texts of the shop. Do not put a recording in git.
If the recorder stops while it writes a sample file, the diff script leaves out that last file and shows a warning.

## The steps for the operator

Mark each step with a label. Use the same label each time for the same event.
Push the button on the machine first. Then type the label and push Enter at once. Each mark comes later than the
event by your reaction time. The `--margin` option of the diff script allows for this delay.

1. Idle, with no program selected, for 1 minute (`idle`).
2. Select a program (`select`).
3. Start the program, and let it run for 1 minute (`start`).
4. Feed hold and resume, 3 times, each time for a different length (`hold`, `resume`).
5. Turn the feed override from 100 % to 0 %, 50 %, 120 % and 100 %. Stay 10 s at each value (`ovr 100`, `ovr 0`, ...).
6. Turn the spindle override from 100 % to 50 %, 120 % and 100 % (`sovr 100`, `sovr 50`, ...).
7. If the control has a rapid override, turn it in the same way (`rovr 100`, ...).
8. NC stop, then internal stop to cancel the program (`stop`, `cancel`).
9. Start a short program again, and let it end (`start`, `end`).
10. Run one block in MDI (`mdi`).
11. Manual mode, and jog an axis (`manual`, `jog`).
12. Only if the operator agrees and it is safe: emergency stop, then reset (`estop`, `reset`).

After the session, look in the logbook of the control for a `REMOTE #CONNECT` line from the PLCDEBUG login.

## Find the bytes

The diff script reads a recording folder. It does not connect to the control.
Run it on a laptop or a desktop computer, not on a Pi. The script keeps all the samples in memory: about 57 KB
for each sample, so about 136 MB for each hour at 1.5 s.

```bash
npx tsx scripts/heidenhain-plc-diff.ts ~/chatter-plc-recordings/plc-2026-12-10
npx tsx scripts/heidenhain-plc-diff.ts ~/chatter-plc-recordings/plc-2026-12-10 --between stop cancel --ignore 34-43
npx tsx scripts/heidenhain-plc-diff.ts ~/chatter-plc-recordings/plc-2026-12-10 --window 113-130 --track ovr
```

- By default, each window goes from a mark `hold` to the next mark `resume`. `--between <start> <end>` sets other
  labels. `--window <a-b>` gives a window of samples.
- The script lists each byte that has one value in each window and a different value in each sample outside.
  Then it lists the bits of the other bytes that do the same.
- `--ignore <a-b>` takes samples out of the outside samples, for example a tool change.
- `--margin <n>` takes samples away at each end of a window (default 1). The script does not use the first `n` and
  the last `n` samples of a window. It also does not use the `n` samples before and after a window. A sample that
  was read while the state changed holds old and new bytes. A late mark moves the end of a window.
  If your marks come late, give a bigger margin: `--margin 2` allows a mark that comes 1 sample late.
- `--track ovr` lists the bytes and words (8, 16 and 32 bits, both byte orders) whose value follows the marks
  `ovr <number>`. The margin also applies at each end of these segments. A word does not cross the end of a range
  of the survey. A word with a scale comes first. A word has a scale when each value is the label × the scale, plus
  or minus 1, because the control can round the value. The label 0 must then give 0.
- When the control did not give some bytes of a sample (the `missing` list in `samples.jsonl`), the script does not
  use these bytes of that sample.

A byte goes into the PLC map only when it agrees with each event in two recordings.
