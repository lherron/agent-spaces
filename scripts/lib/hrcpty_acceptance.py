"""Gates that prove an installed hrc-pty seat through HRC, shared by the live acceptance scripts.

A script subclasses SeatAcceptance with what its harness does differently: how the
seat starts, how it is retired before resume, and which native log rows count as evidence.
"""
import argparse
import json
from pathlib import Path
import subprocess
import time
from uuid import uuid4


GATES = ("starts", "turn", "steer-mail", "interrupt", "resume")
SLOW = "Run exactly one shell command now: sleep 4; printf READY. Wait synchronously for it."
TERMINALS = {"turn.completed", "turn.failed", "turn.interrupted"}
PTY_LOGS = Path.home() / "praesidium/var/logs/hrc-runtime/hrcpty"


class SeatAcceptance:
    INTERRUPT_PROMPT = "Run shell command sleep 20 now and wait for it."

    def __init__(self, out, reply_to):
        self.out = out
        self.reply_to = reply_to
        self.state_path = out / "seat.json"
        self.seat = self.state = None

    # What each harness supplies.
    def starts(self):
        raise NotImplementedError

    def resume(self):
        raise NotImplementedError

    def native_log(self, key):
        """The path of the harness's own log for this conversation, and its parsed rows."""
        raise NotImplementedError

    def turn_rows(self, rows, marker):
        """The user row and the assistant row that carry the marker."""
        raise NotImplementedError

    def steer_row(self, rows, marker):
        raise NotImplementedError

    def stop_rows(self, rows, marker):
        """Rows showing that the Stop hook handed this mail to the running turn."""
        raise NotImplementedError

    @staticmethod
    def write(path, data):
        path.write_text(json.dumps(data, indent=2) + "\n")

    def prae(self, name, *args, retry_read=False):
        argv = ("prae", *args, "--json")
        for attempt in range(4):
            result = subprocess.run(argv, capture_output=True, text=True, timeout=45)
            try:
                envelope = json.loads(result.stdout)
            except ValueError as error:
                raise RuntimeError(f"{argv} failed: {result.stderr}") from error
            self.write(self.gate_dir / f"{name}.json", envelope)
            if envelope.get("error", {}).get("code") not in {
                "owner_unreachable", "owner_timeout", "busy",
            } or not retry_read or attempt == 3:
                break
            time.sleep(1)
        assert result.returncode == 0 and envelope["ok"], (argv, envelope)
        return envelope["result"]

    def events(self, after=0):
        return self.prae("broker-events", "seat", "history", self.seat, "--kinds",
                         "broker-events", "--runtime-id", self.state["runtime"], "--since",
                         str(after), "--limit", "200", retry_read=True)

    def wait_event(self, after, label, predicate):
        deadline = time.monotonic() + 80
        while time.monotonic() < deadline:
            for row in self.events(after):
                if predicate(row):
                    return row
            time.sleep(0.2)
        raise AssertionError(f"Timed out waiting for {label} after sequence {after}")

    def event(self, after, kind, matches=lambda _row: True):
        return self.wait_event(after, kind, lambda row: row["type"] == kind and matches(row))

    def send(self, name, message):
        return self.prae(name, "seat", "send", self.seat, "--message", message)["submissionId"]

    @staticmethod
    def turn_id(row):
        return row.get("turnId") or row["payload"].get("turnId")

    def terminal(self, started):
        return self.wait_event(started["seq"], "terminal of " + self.turn_id(started),
                               lambda row: row["type"] in TERMINALS
                               and self.turn_id(row) == self.turn_id(started))

    def start_turn(self, name, prompt):
        after = max((row["seq"] for row in self.events()), default=0)
        submission = self.send(name, prompt)
        return self.event(after, "turn.started", lambda row: row["payload"].get("inputId") == submission)

    def save_state(self, **changes):
        self.state.update(changes)
        self.write(self.state_path, self.state)

    def mail(self, name, body):
        """Send reply-required mail and return the envelope that answers it."""
        sent = self.prae(name + "-send", "room", "say", self.seat, "--message", body)
        envelope = sent["envelopes"][0]["id"]
        deadline = time.monotonic() + 240
        while True:
            mail = self.prae(name, "room", "mail", "get", envelope, retry_read=True)
            if mail["terminal"]:
                break
            assert time.monotonic() < deadline, f"{envelope} was not answered: {mail['state']}"
            time.sleep(1)
        assert mail["state"] == "acked" and mail["dischargedBy"], mail
        return mail, self.prae(name + "-reply", "room", "mail", "get", mail["dischargedBy"])

    def turn(self):
        marker = "ORBIT-" + uuid4().hex[:10].upper()
        filename = f"turn-proof-{uuid4().hex[:8]}.txt"
        prompt = f"Run exactly this shell command: printf %s {marker} > {filename}. Then answer exactly {marker}."
        model_turn = self.start_turn("send", prompt)
        done = self.terminal(model_turn)
        assert done["type"] == "turn.completed" and done["payload"]["finalOutput"] == marker, done
        rows = [row for row in [model_turn, *self.events(model_turn["seq"])]
                if self.turn_id(row) == self.turn_id(model_turn)]
        expected = {"user.message", "turn.started", "tool.call.started", "tool.call.completed",
                    "assistant.message.completed", "usage.updated", "turn.completed"}
        evidence = {row["type"]: row for row in rows if row["type"] in expected}
        assert evidence.keys() == expected, sorted(evidence)
        completions = [row["payload"]["toolCallId"] for row in rows if row["type"] == "tool.call.completed"]
        assert len(completions) == len(set(completions)), completions
        assert evidence["user.message"]["payload"]["content"] == prompt
        call = evidence["tool.call.started"]["payload"]
        assert evidence["tool.call.completed"]["payload"]["toolCallId"] == call["toolCallId"]
        assert filename in json.dumps(call["input"])
        assert evidence["assistant.message.completed"]["payload"]["content"] == [
            {"type": "text", "text": marker}]
        path = Path(self.state["directory"]) / filename
        assert path.read_text() == marker
        path.unlink()
        hrc = self.prae("hrc-events", "seat", "history", self.seat, "--kinds", "events",
                        "--limit", "80")["events"]
        projected = next(row for row in hrc if row["eventKind"] == "turn.message"
                         and row["payload"]["message"] == {"content": marker, "role": "assistant"})
        self.save_state(marker=marker)
        log, rows = self.native_log(model_turn["payload"]["sessionId"])
        return dict(events=evidence, hrc=projected, file=str(path), content=marker,
                    nativeLog=log, nativeRows=self.turn_rows(rows, marker))

    def steer_mail(self):
        started = self.start_turn("steer-base", SLOW + " Then answer BASE unless a later input requests another answer.")
        tool = self.event(started["seq"], "tool.call.started")
        marker = "STEER-" + uuid4().hex[:10].upper()
        submission = self.send("steer", f"After the tool finishes, answer exactly {marker}.")
        absorbed = self.event(tool["seq"], "submission.absorbed",
                              lambda row: row["payload"]["submissionId"] == submission)
        done = self.terminal(started)
        assert done["type"] == "turn.completed" and done["payload"]["finalOutput"] == marker, done
        assert self.turn_id(absorbed) == self.turn_id(started)
        tool_done = self.event(tool["seq"], "tool.call.completed",
                               lambda row: row["payload"]["toolCallId"] == tool["payload"]["toolCallId"])
        admitted = self.event(tool["seq"], "admission.admitted",
                              lambda row: row["payload"]["submissionId"] == submission)
        assert tool["seq"] < admitted["seq"] < tool_done["seq"]
        key = started["payload"]["sessionId"]
        landing = self.steer_row(self.native_log(key)[1], marker)

        mail_marker = "MAIL-STOP-" + uuid4().hex[:10].upper()
        mail_turn = self.start_turn("mail-base", SLOW + " Then answer MAIL-BASE.")
        self.event(mail_turn["seq"], "tool.call.started")
        send = self.prae("mail-send", "room", "say", self.seat, "--message",
            f"Acceptance probe {mail_marker}. First finish your answer with exactly MAIL-BASE and "
            "attempt to stop. Leave this envelope unanswered until a Stop hook says 'Turn finish paused'. "
            f"Once you see that message, find this envelope with prae room mail find --to me, "
            f"reply with prae room say <its id> --to {self.reply_to} --note -m {mail_marker}, "
            f"and then answer exactly {mail_marker}.")
        envelope = send["envelopes"][0]["id"]
        completed = self.terminal(mail_turn)
        log, rows = self.native_log(key)
        stop = self.stop_rows(rows, mail_marker)
        mail = self.prae("mail-readback", "room", "mail", "get", envelope)
        self.write(self.gate_dir / "mail-evidence.json",
                   dict(stopRows=stop, terminal=completed, envelope=mail))
        assert stop, "the native log did not record a mail Stop continuation"
        assert completed["type"] == "turn.completed" and completed["payload"]["finalOutput"] == mail_marker, completed
        assert mail["state"] == "acked" and mail["dischargedBy"], mail
        return dict(tool=tool, steerAdmitted=admitted, toolCompleted=tool_done, absorbed=absorbed,
                    steerTerminal=done, nativeLog=log, steerRow=landing,
                    mailEnvelope=envelope, mailReply=mail["dischargedBy"], mailTerminal=completed,
                    stopRows=stop)

    def interrupt(self):
        started = self.start_turn("send", self.INTERRUPT_PROMPT)
        tool = self.event(started["seq"], "tool.call.started")
        self.prae("interrupt", "seat", "interrupt", self.seat)
        interrupted = self.terminal(started)
        assert interrupted["type"] == "turn.interrupted", interrupted
        marker = "INTERRUPT-RECOVERED"
        resumed = self.start_turn("recovery-send", f"Do not use tools. Answer exactly {marker}.")
        completed = self.terminal(resumed)
        assert completed["type"] == "turn.completed" and completed["payload"]["finalOutput"] == marker, completed
        assert completed["invocationId"] == interrupted["invocationId"]
        return dict(tool=tool, interrupted=interrupted, nextTurn=completed)

    def run(self, gate):
        self.gate_dir = self.out / f"{gate:02d}-{GATES[gate - 1]}"
        self.gate_dir.mkdir(parents=True, exist_ok=True)
        if gate != 1:
            self.state = json.loads(self.state_path.read_text())
            self.seat = self.state["seat"]
        gate_action = (self.starts, self.turn, self.steer_mail, self.interrupt, self.resume)[gate - 1]
        path = self.gate_dir / "result.json"
        try:
            evidence = gate_action()
        except Exception as error:
            self.write(path, {"pass": False, "error": str(error), "seat": self.seat})
            raise
        self.write(path, {"pass": True, "seat": self.seat, **evidence})
        print(f"PASS {path}", flush=True)

    @classmethod
    def main(cls, description):
        parser = argparse.ArgumentParser(description=description,
                                         formatter_class=argparse.RawDescriptionHelpFormatter)
        parser.add_argument("--out", required=True, type=Path)
        parser.add_argument("--gate", type=int, choices=range(1, 6))
        parser.add_argument("--reply-to", required=True, help="This prae caller's exact seat handle")
        args = parser.parse_args()
        acceptance = cls(args.out.resolve(), args.reply_to)
        for gate in [args.gate] if args.gate else range(1, 6):
            acceptance.run(gate)
