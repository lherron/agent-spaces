#!/usr/bin/env python3
"""Optional paid live check. From the checkout on the signed-in ASP host run

    python3 scripts/hrcpty-scrolled-draft.py --out /path/to/new-evidence

Requires Bun, installed aspd and hrc-pty, Claude and Muse logins and the same
local registry as the admission matrix. Uses fresh temporary projects and PTYs,
never an existing seat. Uses normal CLI authentication and session storage.
Claude uses its full-screen renderer for the 40x41 scrolled divider.
Only Claude /rename and /help are opened. No CI or admission gate calls this.
The helper records private controller RPCs and broker events. Both cases must
pass. A changed viewport, blocked login or missing observation fails the run.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile

from lib.hrcpty_acceptance import SeatAcceptance, TERMINALS


class Trace(SeatAcceptance):
    """Use the live acceptance turn matcher on the finished broker stream."""

    def __init__(self, rows):
        self.rows = rows

    def wait_event(self, after, label, predicate):
        for row in self.rows:
            if row["seq"] > after and predicate(row):
                return row
        raise AssertionError(f"Missing {label} after {after}")

    def check(self, sends, writes):
        starts = [e for e in self.rows if e["type"] == "turn.started"]
        assert len({e["invocationId"] for e in self.rows}) == 1
        assert len(starts) == len(sends) + 1
        assert len({self.turn_id(e) for e in starts}) == len(starts)
        assert not any(e["type"] == "capture.warning" for e in self.rows)
        previous = self.terminal(starts[0])
        assert previous["type"] == "turn.completed"
        turns = {}
        for i, (send, start) in enumerate(zip(sends, starts[1:])):
            assert writes[4*i+3]["ms"] < start["observedMs"], "turn before Enter acknowledgement"
            sid = send["submissionId"]
            assert start["seq"] > previous["seq"] and start["payload"]["inputId"] == sid, sid
            turn = self.turn_id(start)
            assert turn
            credit, = [e for e in self.rows if e["type"] == "submission.executed"
                       and e["payload"]["submissionId"] == sid]
            assert credit["turnId"] == turn
            assert [e for e in self.rows if e["type"].startswith("submission.")
                    and e["payload"].get("submissionId") == sid] == [credit]
            same = [e for e in self.rows if self.turn_id(e) == turn]
            assert [e for e in same if e["type"].startswith("submission.")] == [credit]
            assert [e["payload"]["content"] for e in same if e["type"] == "user.message"] == [send["body"]]
            previous = self.terminal(start)
            assert previous["type"] == "turn.completed"
            assert start["seq"] < credit["seq"] < previous["seq"]
            assert [e for e in same if e["type"] in TERMINALS] == [previous]
            turns[sid] = turn
        return turns


def check(harness, data):
    meta, *trace = data["trace"]
    marker = meta["marker"]
    labels = ["draft", "follow"]
    if harness == "claude":
        labels.append("help")
    sends = [r for r in trace if "label" in r]
    assert [r["label"] for r in sends] == labels
    writes = [r for r in trace if "id" in r]
    assert len(writes) == 4 * len(sends)
    for i, send in enumerate(sends):
        paste, accepted, enter, ack = writes[4*i:4*i+4]
        assert not paste["covered"] and not enter["covered"]
        assert send["ms"] < paste["ms"] < accepted["ms"] < enter["ms"] < ack["ms"]
        assert paste["bytes"] == "\x1b[200~" + send["body"] + "\x1b[201~"
        assert accepted["id"] == paste["id"]
        assert accepted["result"]["written"] == len(paste["bytes"].encode())
        assert enter["bytes"] == "\r" and ack["id"] == enter["id"] and ack["result"]["written"] == 1
    view = writes[2]["viewport"]
    assert writes[1]["ms"] < view["capturedMs"] < writes[2]["ms"]
    assert (view["cols"], view["rows"]) == (meta["cols"], meta["rows"])
    lines = view["text"].splitlines()
    y = view["cursor"]["y"]
    assert view["cursor"]["visible"] and lines[y+1].startswith("─")
    if harness == "claude":
        dividers = [i for i, line in enumerate(lines) if re.search(r"↑ [1-9]\d* more", line)]
        assert len(dividers) == 1, "no unique scrolled Claude divider"
        divider = dividers[0]
        assert view["screen"] == "alternate"
        assert meta["name"][:20] in lines[divider]
        draft = " ".join(line.strip() for line in lines[divider+1:y+1])
        assert draft.startswith("word") and not draft.startswith("word0 ")
        assert sends[0]["body"].endswith(draft) and "word89" in draft and marker in draft
        panel, held = [r for r in trace if "panel" in r]
        dismissed, = [r for r in trace if "dismissed" in r]
        assert panel["ms"] < sends[2]["ms"] < held["ms"] < dismissed["ms"] < writes[8]["ms"]
        assert held["coveredCaptures"] > 0
        assert "esc to close" in held["panel"]["text"]
        assert "esc to close" not in dismissed["dismissed"]["text"]
    else:
        number = int(lines[1].split()[-1])
        assert 1 < number < 30
        assert [line.strip() for line in lines[1:y+1]] == [
            f"{marker} line {i}" for i in range(number, 31)]
    return Trace(data["events"]).check(sends, writes)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True, type=Path)
    out = parser.parse_args().out.resolve()
    out.mkdir(mode=0o700, parents=True)
    active = Path.home() / "praesidium/var/aspd/service/active.json"
    broker = Path(json.loads(active.read_text())["releasePath"]) / "harness-broker"
    settings = [Path.home() / name for name in (".claude/settings.json", ".config/muse/settings.json")]

    def preferences():
        return [p.read_bytes() if p.exists() else None for p in settings]

    before = preferences()
    results = {}
    for harness in ("claude", "muse"):
        with tempfile.TemporaryDirectory() as scratch:
            try:
                run = subprocess.run(["bun", "scripts/lib/scrolled-draft.ts", harness, scratch, broker])
                data = json.loads((Path(scratch) / f"{harness}.json").read_text())
                # Never persist the spawn environment, token or unrelated raw stream.
                clean = json.dumps(data).replace(str(Path.home()), "~")
                clean = re.sub(r"[\w.+-]+@[\w.-]+\.[a-zA-Z]+", "<email>", clean)
                SeatAcceptance.write(out / f"{harness}.json", json.loads(clean))
                assert preferences() == before, "operator settings changed during run"
                run.check_returncode()
                turns = check(harness, data)
                results[harness] = {"pass": True, "turns": turns}
            except Exception as error:
                import traceback
                traceback.print_exc()
                results[harness] = {"pass": False, "error": repr(error)}
            print(harness, results[harness], flush=True)
            SeatAcceptance.write(out / "results.json", results)
    return int(not all(result["pass"] for result in results.values()))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions required")
    raise SystemExit(main())
