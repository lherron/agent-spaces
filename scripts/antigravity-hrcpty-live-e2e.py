#!/usr/bin/env python3
"""Drive the installed Tabularasagem seat through HRC and preserve each gate's evidence.

Run on max3 from a live prae caller after validating and publishing the profile:
  python3 scripts/antigravity-hrcpty-live-e2e.py --out /absolute/evidence/path --reply-to <caller-seat>
Use --gate N with the same --out to run a single gate on that seat.
The successful successor remains live for the operator to archive.
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
from uuid import uuid4

from lib.hrcpty_acceptance import PTY_LOGS, SeatAcceptance


class AntigravityAcceptance(SeatAcceptance):
    INTERRUPT_PROMPT = "Run shell command sleep 20 now. Set the tool wait timeout to 30000 milliseconds."

    def native_log(self, key):
        path = (Path(self.state["home"]) / "antigravity-cli/brain" / key
                / ".system_generated/logs/transcript_full.jsonl")
        with path.open() as contents:
            rows = [json.loads(line) for line in contents if line.endswith("\n")]
        return str(path), rows

    def turn_rows(self, rows, marker):
        source = [row for row in rows if marker in (row.get("content") or "")]
        assert any(row["type"] == "USER_INPUT" and row["source"] == "USER_EXPLICIT" for row in source)
        assert any(row["type"] == "PLANNER_RESPONSE" and row["content"] == marker for row in source)
        return source

    def steer_row(self, rows, marker):
        return next(row for row in rows if marker in (row.get("content") or "")
                    and row["type"] in {"USER_INPUT", "SYSTEM_MESSAGE"})

    def stop_rows(self, rows, marker):
        return [row for row in rows if row["type"] == "SYSTEM_MESSAGE"
                and "Stop hook blocked termination: Turn finish paused:" in (row.get("content") or "")
                and marker in row["content"]]

    def starts(self):
        # Exercise the macOS /tmp alias as well as the physical workspace trust path.
        directory = Path(tempfile.mkdtemp(prefix="agy-acceptance-", dir="/tmp"))
        subprocess.run(["git", "init", "-q", directory], check=True)
        # HRC creates SCRATCH from the standing seat name. Keep it in the
        # primary seat family recognized by scratch hygiene.
        lane = "primary-agy-" + uuid4().hex[:10]
        self.seat = f"tabularasagem@agent-spaces:{lane}"
        self.state = {}
        self.save_state(seat=self.seat, directory=str(directory))
        summon = self.prae("summon", "seat", "summon", self.seat, "--idle", "--no-viewer",
                           "--cwd", str(directory), "--project-root", str(directory))
        assert summon["transport"] == "hrcpty"
        self.save_state(runtime=summon["runtimeId"])
        ready = self.event(0, "invocation.ready")
        started = self.event(0, "invocation.started")
        home = next(arg.split("=", 1)[1] for arg in started["payload"]["args"]
                    if arg.startswith("--gemini_dir="))
        assert Path(home).parent.name == "antigravity-homes"
        assert (Path.home() / "praesidium/var").resolve() in Path(home).resolve().parents
        self.save_state(home=home)
        screen = self.prae("screen", "runtime", "get", self.state["runtime"], "--screen")["screen"]
        assert "Antigravity CLI" in screen["text"] and screen["cursor"]["x"] == 2, screen
        assert any(line.rstrip() == ">" or line.startswith("> ") for line in screen["text"].splitlines()), screen
        assert "trust this workspace" not in screen["text"].lower(), screen
        log_path = PTY_LOGS / f"{self.state['runtime']}.log"
        log = log_path.read_text()
        clients = log.count("event client.attached")
        assert "spawned child pid" in log and clients == 0
        (self.gate_dir / "hrc-pty.log").write_text(log)
        return dict(ready=ready, home=home, screen=screen, runtime=self.state["runtime"],
                    hrcPtyLog=str(log_path), clientAttachCount=clients)

    def exit_child(self, runtime):
        processes = {}
        for line in subprocess.check_output(["ps", "-axww", "-o", "pid=,ppid=,command="],
                                            text=True).splitlines():
            pid, parent, command = line.split(maxsplit=2)
            processes[int(pid)] = (int(parent), command.split())
        supervisors = {pid for pid, (_, argv) in processes.items()
                       if Path(argv[0]).name == "hrc-pty" and "--runtime-id" in argv
                       and argv[argv.index("--runtime-id") + 1:][:1] == [runtime]}
        children = [pid for pid, (parent, argv) in processes.items()
                    if parent in supervisors and Path(argv[0]).name in {"agy", "antigravity"}
                    and f"--gemini_dir={self.state['home']}" in argv]
        assert len(children) == 1, (runtime, self.state["home"], children)
        child = children[0]
        os.kill(child, signal.SIGTERM)
        return dict(pid=child, parentPid=processes[child][0], signal="SIGTERM", runtime=runtime)

    def resume(self):
        runtime = self.state["runtime"]
        child_record = self.gate_dir / "child-exit.json"
        before = self.prae("predecessor-before", "runtime", "get", runtime, retry_read=True)["hrc"]
        continuation = before["continuation"]
        assert continuation["kind"] == "conversation" and continuation["provider"] == "google"
        key = continuation["key"]
        if child_record.exists():
            exit_evidence = json.loads(child_record.read_text())
            assert exit_evidence["runtime"] == runtime, exit_evidence
        else:
            exit_evidence = self.exit_child(runtime)
            self.write(child_record, exit_evidence)
        child = exit_evidence["pid"]
        # An idle child exit is visible first in hrc-pty. HRC's five-minute
        # aging pass then settles the dead runtime and permits a successor.
        deadline = time.monotonic() + 330
        while True:
            retired = self.prae("predecessor", "runtime", "get", runtime, retry_read=True)["hrc"]
            if retired["status"] in {"archived", "terminated", "exited", "failed", "stale"}:
                break
            assert time.monotonic() < deadline, retired["status"]
            time.sleep(3)
        assert retired["continuation"] == continuation
        exit_log = next(line for line in (PTY_LOGS / f"{runtime}.log").read_text().splitlines()
                        if "event child.exited" in line and f'"pid":{child},' in line)
        successor = self.prae("summon-resume", "seat", "summon", self.seat, "--idle", "--no-viewer",
                              "--cwd", self.state["directory"], "--project-root", self.state["directory"],
                              "--continuation", "resume")
        assert successor["continuation"] == continuation, successor
        successor_runtime = successor["runtime"]["runtimeId"]
        assert successor_runtime != runtime
        self.save_state(runtime=successor_runtime)
        start = self.event(0, "invocation.started")
        args = start["payload"]["args"]
        assert Path(start["payload"]["cwd"]).resolve() == Path(self.state["directory"]).resolve(), start
        assert args[args.index("--conversation") + 1] == key
        assert f"--gemini_dir={self.state['home']}" in args
        turn = self.start_turn("send", "Recall the exact ORBIT code from our first turn. Do not use tools or read files. Reply with only that code.")
        done = self.terminal(turn)
        assert done["type"] == "turn.completed" and done["payload"]["finalOutput"] == self.state["marker"], done
        resumed = self.event(0, "continuation.updated")
        assert resumed["payload"] == continuation, resumed
        log, rows = self.native_log(key)
        answer = [row for row in rows if row["type"] == "PLANNER_RESPONSE"
                  and row.get("content") == self.state["marker"]][-1]
        return dict(predecessor=runtime, predecessorStatus=retired["status"], childExit=exit_log, successor=successor,
                    start=start, continuation=resumed, terminal=done, nativeLog=log, answer=answer)


if __name__ == "__main__":
    AntigravityAcceptance.main(__doc__)
