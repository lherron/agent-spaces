#!/usr/bin/env python3
"""Drive an installed Muse seat through HRC and preserve each gate's evidence.

Run on the node that hosts muse seats, from a live prae caller that may archive runtimes there:
  python3 scripts/muse-hrcpty-live-e2e.py --out /absolute/evidence/path --reply-to <caller-seat>
Use --gate N with the same --out to run a single gate on that seat, and MUSE_LIVE_SEAT
to start a named seat instead of a throwaway one. The seat must not have a conversation yet.
The successful successor remains live for the operator to archive.
"""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import time
from uuid import uuid4

from lib.hrcpty_acceptance import PTY_LOGS, SeatAcceptance

HOMES = Path.home() / "praesidium/var/spaces-repo/muse-homes"
OPERATOR_DIRS = (Path.home() / ".config/muse", Path.home() / ".local/share/muse")


def operator_files():
    """Every operator file but the sign-in, which a seat refreshes through its link on purpose."""
    return {str(path): path.stat().st_mtime_ns
            for root in OPERATOR_DIRS for path in root.rglob("*")
            if path.is_file() and not path.name.startswith((".auth.json", "auth.json"))}


def seconds_between(earlier, later):
    start, end = (datetime.fromisoformat(row["time"].replace("Z", "+00:00")) for row in (earlier, later))
    return (end - start).total_seconds()


class MuseAcceptance(SeatAcceptance):
    def native_log(self, key):
        path, = HOMES.glob(f"*/data/muse/sessions/*/*/*/{key}/session.jsonl")
        with path.open() as contents:
            return str(path), [json.loads(line) for line in contents if line.endswith("\n")]

    @staticmethod
    def run_events(rows, kind):
        payloads = (row.get("payload") for row in rows)
        events = (payload.get("event") for payload in payloads if isinstance(payload, dict))
        return [event for event in events if isinstance(event, dict) and event.get("kind") == kind]

    def turn_rows(self, rows, marker):
        user = [event for event in self.run_events(rows, "started") if marker in event.get("prompt", "")]
        answer = [event for event in self.run_events(rows, "assistant_message_committed")
                  if event["text"] == marker]
        assert user and answer, (user, answer)
        return [user[0], answer[0]]

    def steer_row(self, rows, marker):
        return next(event for event in self.run_events(rows, "inbox_item_drained")
                    if marker in json.dumps(event))

    def stop_rows(self, rows, marker):
        return [event for event in self.run_events(rows, "context_block_updated")
                if event.get("lifecycle") == "stop" and marker in event["text"]]

    def type_in_terminal(self, text):
        """Attach as a person does and type; mail and seat send would make it a message to the model."""
        plan = json.loads(subprocess.check_output(
            [Path.home() / ".bun/bin/hrc", "attach", self.state["runtime"]], text=True))
        tmux = ("tmux", "-L", f"muse-live-{os.getpid()}")
        env = {name: value for name, value in os.environ.items() if name != "TMUX"}
        subprocess.run([*tmux, "new-session", "-d", "-x", "120", "-y", "40", *plan["argv"]], check=True, env=env)
        try:
            time.sleep(3)
            subprocess.run([*tmux, "send-keys", "-l", text], check=True)
            time.sleep(1)
            subprocess.run([*tmux, "send-keys", "Enter"], check=True)
            time.sleep(4)
        finally:
            subprocess.run([*tmux, "kill-server"], check=False)

    def starts(self):
        """Mail alone starts the seat, and its first turn answers that mail."""
        self.seat = os.environ.get("MUSE_LIVE_SEAT") or f"muse@agent-spaces:primary-muse-{uuid4().hex[:10]}"
        self.state = {}
        self.save_state(seat=self.seat)
        marker = "BIRTH-" + uuid4().hex[:10].upper()
        account = re.search(r"account (\S+)", subprocess.run(
            ["gh", "auth", "status"], capture_output=True, text=True, check=True).stdout)[1]
        before = operator_files()
        mail, reply = self.mail("mail", f"Acceptance probe {marker}.\n"
            "Run gh auth status in your shell and read the active account name from it.\n"
            f"Then reply once with prae room say <this envelope's id> --to {self.reply_to} --note "
            f'-m "{marker} <account name>", and finish.')
        assert reply["body"].split() == [marker, account], reply["body"]
        self.save_state(runtime=mail["presentedTo"][-1]["runtimeId"])
        invocation = self.event(0, "invocation.started")
        assert invocation["driver"]["kind"] == "muse-cli-hrcpty", invocation
        assert invocation["payload"]["args"][0] != "resume", invocation
        first = self.event(0, "turn.started")
        opening = self.event(0, "user.message")
        assert self.turn_id(opening) == self.turn_id(first) and marker in opening["payload"]["content"], opening
        done = self.terminal(first)
        assert done["type"] == "turn.completed", done
        key = first["payload"]["sessionId"]
        log, _ = self.native_log(key)
        after = operator_files()
        changed = sorted(path for path in after if before.get(path) != after[path])
        assert not changed, changed
        sign_in = Path(log.split("/data/muse/")[0]) / "config/muse/auth.json"
        assert sign_in.readlink() == OPERATOR_DIRS[0] / "auth.json", sign_in
        self.save_state(directory=invocation["payload"]["cwd"], session=key)
        pty = (PTY_LOGS / f"{self.state['runtime']}.log").read_text()
        (self.gate_dir / "hrc-pty.log").write_text(pty)
        return dict(runtime=self.state["runtime"], start=invocation, terminal=done, mail=mail["id"],
                    reply=reply["body"], nativeLog=log, operatorFilesChanged=changed,
                    clientAttachCount=pty.count("event client.attached"))

    def turn(self):
        evidence = super().turn()
        events = evidence["events"]
        return dict(evidence, secondsFromAnswerToTurnCompleted=seconds_between(
            events["assistant.message.completed"], events["turn.completed"]))

    def resume(self):
        """Archive the runtime, keep its conversation, and let mail bring the seat back."""
        predecessor = self.state["runtime"]
        archived = self.prae("archive", "runtime", "archive", predecessor, "--continuation", "keep",
                             "--reason", "Muse live acceptance: resume gate")
        mail, reply = self.mail("mail", "Recall the exact ORBIT code from earlier in our conversation. "
            "Do not read files or search for it.\n"
            f"Reply once with prae room say <this envelope's id> --to {self.reply_to} --note "
            '-m "<the code>", and finish.')
        assert reply["body"].strip() == self.state["marker"], reply["body"]
        successor = mail["presentedTo"][-1]["runtimeId"]
        assert successor != predecessor
        self.save_state(runtime=successor)
        invocation = self.event(0, "invocation.started")
        assert invocation["payload"]["args"][:2] == ["resume", self.state["session"]], invocation
        first = self.event(0, "turn.started")
        done = self.terminal(first)
        assert done["type"] == "turn.completed", done
        assert first["payload"]["sessionId"] == self.state["session"], first
        # A person clearing the conversation in the TUI opens a session the seat must follow.
        self.type_in_terminal("/clear")
        fresh = self.start_turn("after-clear", "Do not use tools. Answer exactly AFTER-CLEAR.")
        cleared = self.terminal(fresh)
        assert cleared["type"] == "turn.completed" and cleared["payload"]["finalOutput"] == "AFTER-CLEAR", cleared
        assert fresh["payload"]["sessionId"] != self.state["session"], fresh
        return dict(afterClear=cleared, predecessor=predecessor, archived=archived, successor=successor, start=invocation,
                    mail=mail["id"], reply=reply["body"], terminal=done)


if __name__ == "__main__":
    MuseAcceptance.main(__doc__)
