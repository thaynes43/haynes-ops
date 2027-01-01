#!/usr/bin/env python3
"""Unit tests of the upgrade exporter, on two recorded ConfigMaps.

    python3 scripts/tests/upgrade-exporter/test_exporter.py

fixtures/ is cut from the live ConfigMaps of 2026-12-28: 8 waiting updates and 11 merges.
The expected numbers were counted by hand from the events. No cluster access.
"""

from collections import Counter
from contextlib import redirect_stdout
import http.server
import io
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "kubernetes/main/apps/observability/upgrade-exporter/app/resources"))
sys.dont_write_bytecode = True
import exporter as X  # noqa: E402

NOW = X.stamp("2026-12-28T12:00:00Z")
LAST_RUN = X.stamp("2026-12-28T10:45:06.050Z")


def recorded(name):
    return json.loads((HERE / "fixtures" / f"{name}.json").read_text())["data"]


def samples(ledger=None, state=None, now=NOW):
    """What /metrics says for these ConfigMaps: {(name, label values): value}."""
    def source(name, parse, data):
        def read(_):
            if isinstance(data, Exception):
                raise data
            return data
        return X.Source(name, parse, read).get()
    with redirect_stdout(io.StringIO()):
        parsed = (source(X.LEDGER, X.parse_ledger, recorded(X.LEDGER) if ledger is None else ledger),
                  source(X.LANE_STATE, X.parse_lane_state, recorded(X.LANE_STATE) if state is None else state))
    return {(name, *labels.values()): value for name, labels, value in X.metrics(*parsed, now)}


def of(found, name):
    return {key[1:]: value for key, value in found.items() if key[0] == name and value}


def edited(name, key, change):
    data = recorded(name)
    value = json.loads(data[key])
    change(value)
    data[key] = json.dumps(value)
    return data


def with_morning(**facts):
    """The recorded lane state, which is from before OP595, with these facts in the morning record."""
    return edited(X.LANE_STATE, "morning", lambda morning: morning["facts"].update(facts))


# As the lane writes it since OP595: scripts/upgrade-agent/lane-summary-selftest.mjs, section 11b.
RENOVATE = {"renovate_awaiting_schedule": {"count": 7, "names": ["esphome to v2026.12.3"]},
            "renovate_issue_updated_at": "2026-12-28T08:54:57.000Z"}


# The lane's note of a pause, and what a paused run with nothing owed writes: a short summary
# without "history". "verify" and "morning" stay as the last full run left them. The lane's
# side is pinned by scripts/upgrade-agent/lane-night-dryrun-selftest.mjs (OP754 and OP1558).
PAUSED_AT = "2026-12-28T11:30:00.000Z"
PAUSED = {"built": True, "mode": "dryrun", "paused": True, "revert": None, "ran": [], "note": "pause stops new upgrades",
          "outstanding": [], "control": "paused"}


def paused(**more):
    summary = {"mode": "dryrun", "at": PAUSED_AT, "owed_work": PAUSED, "activity": None, "would_merge": None,
               "why_none": "paused at the start of the tick: data.pause is set", "github_writes": 0, **more}
    return {**recorded(X.LANE_STATE), "updated": PAUSED_AT, "summary": json.dumps(summary)}


def with_events(*events, item="renovate-pr:new", about=None):
    """The recorded ledger and one more item with these events."""
    data = edited(X.LEDGER, "items", lambda items: items.update({item: {"name": "x", "type": "minor", "pr": 9001, **(about or {})}}))
    base = {"item_id": item, "from": None, "recorded_by": "lane", "carrier": {"repo": "x/y", "pr": 9001}}
    data["events"] += "".join(json.dumps({**base, **event}) + "\n" for event in events)
    return data


def event(kind, to, at, actor="lane", **more):
    return {"type": kind, "to": to, "at": at, "actor": {"kind": actor}, **more}


class Normal(unittest.TestCase):
    def test_waiting_updates(self):
        found = samples()
        self.assertEqual(of(found, "upgrade_items"), {
            ("A-night", "image-pin", "needed"): 1,      # PR 5324
            ("A-night", "renovate-pr", "needed"): 1,    # PR 4984
            ("A-night", "own-image", "blocked"): 1,     # PR 5030
            ("B-agent", "own-image", "needed"): 1,      # PR 5338
            ("B-owner", "renovate-pr", "needed"): 2,    # PRs 4758 and 5527
            ("B-owner", "own-image", "held"): 1,        # PR 4943
            ("excluded", "renovate-pr", "needed"): 1,   # PR 5339
        })

    def test_age_counts_from_the_first_version_of_the_pull_request(self):
        found = of(samples(), "upgrade_item_age_days")
        self.assertEqual(found["B-owner", "renovate-pr", "needed"], 41.25)  # PR 4758, 2026-11-17 06:00
        self.assertEqual(found["B-owner", "own-image", "held"], 40.25)      # PR 4943, 2026-11-18 06:00
        self.assertNotIn(("B-agent", "image-pin", "needed"), found)         # an empty group has no age

    def test_ages_and_sizes_count_the_same_updates(self):
        found = samples()
        ages = Counter()
        for (age, _), value in of(found, "upgrade_items_by_age").items():
            ages[age] += value
        self.assertEqual(ages, {"over 4 weeks": 4, "1 to 4 weeks": 3, "under 1 week": 1})
        self.assertEqual(sum(ages.values()), sum(of(found, "upgrade_items").values()))

    def test_recent_merges(self):
        found = of(samples(), "upgrade_attempts_recent")
        self.assertEqual({key: value for key, value in found.items() if key[2] == "30d"}, {
            ("auto", "verified", "30d"): 4, ("auto", "given_up", "30d"): 1, ("auto", "failed", "30d"): 1,
            ("shepherd", "verified", "30d"): 2, ("hand", "verified", "30d"): 2, ("hand", "failed", "30d"): 1})
        self.assertEqual({key: value for key, value in found.items() if key[2] == "7d"}, {
            ("auto", "verified", "7d"): 4, ("auto", "given_up", "7d"): 1, ("shepherd", "verified", "7d"): 2})

    def test_the_rest(self):
        found = samples()
        self.assertEqual(found["upgrade_lane_live",], 0)
        self.assertEqual(found["upgrade_lane_paused",], 0)
        self.assertEqual(found["upgrade_renovate_pending_approval",], 4)
        for name in (X.LEDGER, X.LANE_STATE):
            self.assertEqual(found["upgrade_source_readable", name], 1)
            self.assertEqual(found["upgrade_source_data_timestamp_seconds", name], LAST_RUN)

    def test_updates_that_renovate_has_not_opened(self):
        found = samples(state=with_morning(**RENOVATE))
        self.assertEqual(found["upgrade_renovate_pending_approval",], 4)
        self.assertEqual(found["upgrade_renovate_awaiting_schedule",], 7)
        self.assertEqual(found["upgrade_renovate_issue_updated_timestamp_seconds",], X.stamp("2026-12-28T08:54:57Z"))
        none = samples(state=with_morning(renovate_pending_approval={"count": 0, "names": []}, renovate_awaiting_schedule={"count": 0, "names": []}))
        self.assertEqual((none["upgrade_renovate_pending_approval",], none["upgrade_renovate_awaiting_schedule",]), (0, 0))
        self.assertEqual(sum(of(found, "upgrade_items").values()), 8)  # they are not in the updates waiting

    def test_the_state_from_before_awaiting_schedule(self):
        """Until the first night with the new version: the old number as before, the new ones left out."""
        found = samples()
        self.assertEqual([key for key in found if "renovate" in key[0]], [("upgrade_renovate_pending_approval",)])
        self.assertEqual({key: value for key, value in samples(state=with_morning(**RENOVATE)).items() if key in found}, found)

    def test_no_free_text_and_a_bounded_number_of_series(self):
        parsed = X.parse_ledger(recorded(X.LEDGER)), X.parse_lane_state(with_morning(**RENOVATE))
        page = X.render(X.metrics(*parsed, NOW))
        self.assertNotIn("esphome", page)
        for about in json.loads(recorded(X.LEDGER)["items"]).values():
            self.assertNotIn(f'"{about["name"]}"', page)
            self.assertNotIn(str(about["pr"]), page)
        self.assertLess(page.count("\n"), 200)


class Unreadable(unittest.TestCase):
    """A value that cannot be read is left out. It is never 0."""

    def no_ledger(self, data):
        found = samples(ledger=data)
        self.assertEqual(found["upgrade_source_readable", X.LEDGER], 0)
        self.assertEqual({key[0] for key in found}, {"upgrade_source_readable", "upgrade_source_data_timestamp_seconds",
                                                     "upgrade_lane_live", "upgrade_lane_paused", "upgrade_renovate_pending_approval"})
        self.assertNotIn(("upgrade_source_data_timestamp_seconds", X.LEDGER), found)

    def no_state(self, data):
        found = samples(state=data)
        self.assertEqual(found["upgrade_source_readable", X.LANE_STATE], 0)
        self.assertEqual(sum(of(found, "upgrade_items").values()), 8)
        for name in ("upgrade_attempts_recent", "upgrade_lane_live", "upgrade_lane_paused", "upgrade_renovate_pending_approval"):
            self.assertNotIn(name, {key[0] for key in found})
        self.assertNotIn(("upgrade_source_data_timestamp_seconds", X.LANE_STATE), found)

    def test_missing_or_refused(self):
        for code in (403, 404, 500):
            self.no_ledger(urllib.error.HTTPError("", code, "no", {}, None))
            self.no_state(urllib.error.HTTPError("", code, "no", {}, None))
        self.no_ledger(TimeoutError())

    def test_missing_key(self):
        for key in ("events", "items", "meta"):
            self.no_ledger({name: value for name, value in recorded(X.LEDGER).items() if name != key})
        for key in ("mode", "summary", "verify", "updated"):
            self.no_state({name: value for name, value in recorded(X.LANE_STATE).items() if name != key})

    def test_empty_ledger(self):
        self.no_ledger({**recorded(X.LEDGER), "events": ""})

    def test_cut_off_or_not_json(self):
        data = recorded(X.LEDGER)
        self.no_ledger({**data, "events": data["events"][:-40]})
        self.no_ledger({**data, "items": "{"})
        self.no_state({**recorded(X.LANE_STATE), "verify": "null"})

    def test_changed_format(self):
        self.no_ledger(edited(X.LEDGER, "meta", lambda meta: meta.update(schema="haynes.upgrade-ledger/v2")))
        self.no_state(edited(X.LANE_STATE, "verify", lambda verify: verify.update(schema="haynes.upgrade-verify/v2")))
        data = recorded(X.LEDGER)
        self.no_ledger({**data, "events": data["events"].replace('"to":', '"state":')})

    def test_a_run_without_a_pause_that_says_nothing_of_the_ledger(self):
        self.no_state(edited(X.LANE_STATE, "summary", lambda summary: summary.pop("history")))
        self.no_state(edited(X.LANE_STATE, "summary", lambda summary: summary["owed_work"].update(paused="yes")))

    def test_unknown_mode(self):
        self.no_state({**recorded(X.LANE_STATE), "mode": "paused"})

    def test_no_morning_message_leaves_out_one_number(self):
        data = recorded(X.LANE_STATE)
        del data["morning"]
        found = samples(state=data)
        self.assertNotIn(("upgrade_renovate_pending_approval",), found)
        self.assertEqual(found["upgrade_source_readable", X.LANE_STATE], 1)

    def test_unknown_to_the_lane_is_left_out(self):
        unknown = {"count": None, "names": []}
        found = samples(state=with_morning(renovate_pending_approval=unknown, renovate_awaiting_schedule=unknown, renovate_issue_updated_at=None))
        self.assertEqual([key for key in found if "renovate" in key[0]], [])
        self.assertEqual(found["upgrade_source_readable", X.LANE_STATE], 1)

    def test_a_failed_read_drops_the_old_values_and_is_tried_again(self):
        answers = [recorded(X.LEDGER), OSError("down"), recorded(X.LEDGER)]
        reads = []
        source = X.Source(X.LEDGER, X.parse_ledger, lambda name: reads.append(name) or self.answer(answers))
        with redirect_stdout(io.StringIO()) as log, mock.patch.object(X.time, "monotonic") as clock:
            clock.return_value = 1000
            self.assertIsNotNone(source.get())
            self.assertIsNotNone(source.get())
            self.assertEqual(len(reads), 1)  # kept
            clock.return_value += X.KEEP_SECONDS + 1
            self.assertIsNone(source.get())
            self.assertIsNotNone(source.get())
        self.assertEqual(len(reads), 3)
        self.assertEqual(log.getvalue(), "upgrade-ledger: OSError: down\nupgrade-ledger: readable\n")

    @staticmethod
    def answer(answers):
        answer = answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


class Later(unittest.TestCase):
    """What the ledger does not hold today, by .agents/reference/upgrade-records.md."""

    def test_new_words_count_as_other(self):
        ledger = with_events(event("observed", "frozen", "2026-12-28T09:00:00Z", lane="C-new"),
                             item="robot-arm:1", about={"type": "sideways"})
        found = samples(ledger=ledger)
        self.assertEqual(found["upgrade_items", "other", "other", "other"], 1)
        self.assertEqual(sum(of(found, "upgrade_items").values()), 9)

    def test_updates_without_a_pull_request_have_their_own_age(self):
        data, none = recorded(X.LEDGER), {"repo": "x/y", "pr": None}
        for number, at in ((1, "2026-12-08T12:00:00Z"), (2, "2026-12-26T12:00:00Z")):
            one = with_events(event("observed", "needed", at, lane="A-night", carrier=none), item=f"platform:{number}", about={"pr": None})
            data["events"] += one["events"].splitlines()[-1] + "\n"
            data["items"] = json.dumps({**json.loads(data["items"]), f"platform:{number}": {"name": "x", "type": "minor", "pr": None}})
        found, before = samples(ledger=data), samples()
        self.assertEqual(found["upgrade_item_age_days", "A-night", "platform", "needed"], 20)
        for age, more in (("under 1 week", 1), ("1 to 4 weeks", 1), ("over 4 weeks", 0)):
            self.assertEqual(found["upgrade_items_by_age", age, "minor"] - before["upgrade_items_by_age", age, "minor"], more, age)

    def test_an_update_whose_first_event_was_refused(self):
        """The lane can list an item and still refuse its event. It counts, with nothing known about it."""
        found = samples(ledger=with_events())
        self.assertEqual(found["upgrade_source_readable", X.LEDGER], 1)
        self.assertEqual(found["upgrade_items", "unknown", "renovate-pr", "unknown"], 1)
        self.assertEqual(sum(of(found, "upgrade_items").values()), 9)
        self.assertEqual(sum(of(found, "upgrade_items_by_age").values()), 8)
        self.assertNotIn(("upgrade_item_age_days", "unknown", "renovate-pr", "unknown"), found)

    def test_a_merge_of_the_night_lane(self):
        merged = [event("observed", "needed", "2026-12-28T06:00:00Z", lane="A-night"),
                  event("merge-attempted", "in_progress", "2026-12-28T07:00:00Z", attempt=1),
                  event("merged", "merged_unverified", "2026-12-28T07:01:00Z", attempt=1)]
        found = samples(ledger=with_events(*merged))
        self.assertEqual(found["upgrade_items", "A-night", "renovate-pr", "merged_unverified"], 1)
        self.assertEqual(found["upgrade_attempts_recent", "A-night", "waiting", "7d"], 1)
        for kind, to, result in (("verified", "done", "verified"), ("verification-failed", "failed", "failed"),
                                 ("escalated", "escalated", "given_up")):
            found = samples(ledger=with_events(*merged, event(kind, to, "2026-12-28T07:30:00Z", attempt=1)))
            self.assertEqual(found["upgrade_attempts_recent", "A-night", result, "7d"], 1, kind)
            self.assertEqual(found["upgrade_attempts_recent", "A-night", "waiting", "7d"], 0, kind)

    def test_what_the_practice_check_said_about_a_merge(self):
        """The words that night-verify.mjs keeps in data.verify "done", replaced since OP1600."""
        ledger = with_events(event("merged", "merged_unverified", "2026-12-28T07:01:00Z", actor="person", attempt=1))
        for word, result in (("verified", "verified"), ("failed", "failed"), ("given-up", "given_up"),
                             ("replaced", "given_up"), (None, "unchecked")):
            done = {"renovate-pr:new": f"{word} 2026-12-28T07:30:00.000Z"} if word else {}
            found = samples(ledger=ledger, state=edited(X.LANE_STATE, "verify", lambda verify: verify["done"].update(done)))
            self.assertEqual({key[1]: value for key, value in of(found, "upgrade_attempts_recent").items()
                              if key[0] == "person" and key[2] == "7d"}, {result: 1}, word)

    def test_a_refused_merge_is_not_a_merge(self):
        found = samples(ledger=with_events(
            event("observed", "needed", "2026-12-28T06:00:00Z", lane="A-night"),
            event("merge-attempted", "in_progress", "2026-12-28T07:00:00Z", attempt=1),
            event("merge-refused", "blocked", "2026-12-28T07:01:00Z", attempt=1)))
        self.assertEqual(found["upgrade_attempts_recent", "A-night", "not_merged", "7d"], 1)
        self.assertEqual(found["upgrade_items", "A-night", "renovate-pr", "blocked"], 1)

    def test_a_drill_is_not_counted(self):
        found = samples(ledger=with_events(
            event("observed", "needed", "2026-12-28T06:00:00Z", lane="A-night"),
            event("merged", "closed", "2026-12-28T07:00:00Z", attempt=1, drill=True)))
        self.assertEqual(of(found, "upgrade_attempts_recent"), of(samples(), "upgrade_attempts_recent"))

    def test_a_merge_the_lane_is_still_checking(self):
        merge = event("merged", "merged_unverified", "2026-12-28T08:00:00Z", actor="renovate", attempt=1)
        found = samples(ledger=with_events(merge))
        self.assertEqual(found["upgrade_attempts_recent", "auto", "unchecked", "7d"], 1)
        state = edited(X.LANE_STATE, "verify", lambda verify: verify["items"].update({"renovate-pr:new": {}}))
        found = samples(ledger=with_events(merge), state=state)
        self.assertEqual(found["upgrade_attempts_recent", "auto", "waiting", "7d"], 1)
        self.assertEqual(sum(of(found, "upgrade_items").values()), 8)  # merged by Renovate, so not waiting

    def test_live_mode(self):
        self.assertEqual(samples(state={**recorded(X.LANE_STATE), "mode": "live"})["upgrade_lane_live",], 1)

    def test_after_rotation(self):
        """The oldest events are gone. Their items keep a base, and a cut window is left out."""
        def rotated(since):
            data = recorded(X.LEDGER)
            events = [json.loads(line) for line in data["events"].splitlines()]
            gone = [entry for entry in events if entry["at"] < since]
            items, meta = json.loads(data["items"]), json.loads(data["meta"])
            for entry in gone:
                base = items[entry["item_id"]].setdefault("base", {"seen": entry["at"]})
                base.update(state=entry["to"], at=entry["at"], pr=entry["carrier"]["pr"])
                if entry["type"] == "observed":
                    base["lane"] = entry["lane"]
            meta["rotation"] = {"at": since, "dropped": len(gone)}
            return {"items": json.dumps(items), "meta": json.dumps(meta),
                    "events": "".join(json.dumps(entry) + "\n" for entry in events if entry["at"] >= since)}
        whole = samples()
        for since, windows in (("2026-11-28T00:00:00Z", {"7d", "30d"}), ("2026-12-15T06:00:00Z", {"7d"}), ("2026-12-28T00:00:00Z", set())):
            found = samples(ledger=rotated(since))
            for name in ("upgrade_items", "upgrade_items_by_age", "upgrade_item_age_days"):
                self.assertEqual(of(found, name), of(whole, name), (name, since))
            self.assertEqual({key[3] for key in found if key[0] == "upgrade_attempts_recent"}, windows, since)


class Paused(unittest.TestCase):
    """data.pause is set: the lane runs and takes up nothing new. That is no fault (OP1558)."""

    def test_a_pause_reads_as_a_pause(self):
        found, before = samples(state=paused()), samples()
        self.assertEqual(found["upgrade_source_readable", X.LANE_STATE], 1)
        self.assertEqual(found["upgrade_lane_paused",], 1)
        self.assertEqual(found["upgrade_source_data_timestamp_seconds", X.LANE_STATE], X.stamp(PAUSED_AT))
        same = [key for key in before if key[0] not in ("upgrade_lane_paused", "upgrade_source_data_timestamp_seconds")]
        self.assertEqual({key: found.get(key) for key in same}, {key: before[key] for key in same})

    def test_it_does_not_bring_the_ledger_up_to_date(self):
        self.assertAlmostEqual(samples(state=paused())["upgrade_source_data_timestamp_seconds", X.LEDGER],
                               X.stamp("2026-12-28T06:00:00Z"), delta=60)

    def test_a_paused_run_that_still_owes_work_writes_the_ledger(self):
        found = samples(state=edited(X.LANE_STATE, "summary", lambda summary: summary.update(owed_work={**PAUSED, "outstanding": [{"pr": 1}]})))
        self.assertEqual(found["upgrade_lane_paused",], 1)
        self.assertEqual(found["upgrade_source_data_timestamp_seconds", X.LEDGER], LAST_RUN)

    def test_a_paused_run_that_could_not_read_the_ledger_is_no_good_run(self):
        state = paused(error="paused with unreadable history: owed verification and rollback are unknown")
        found = samples(state=state)
        self.assertEqual(found["upgrade_lane_paused",], 1)
        self.assertEqual(found["upgrade_source_data_timestamp_seconds", X.LANE_STATE], X.stamp(json.loads(state["verify"])["at"]))

    def test_a_run_that_failed_does_not_say(self):
        """An error record has no word about a pause: the number is left out, not 0."""
        summary = json.dumps({"mode": "dryrun", "at": PAUSED_AT, "error": "boom", "would_merge": None})
        found = samples(state={**recorded(X.LANE_STATE), "error": "boom", "updated": PAUSED_AT, "summary": summary})
        self.assertNotIn(("upgrade_lane_paused",), found)
        self.assertEqual(found["upgrade_source_readable", X.LANE_STATE], 1)


class Age(unittest.TestCase):
    """The age is that of the last good run, not of the last sign of life."""

    def test_a_failed_run_does_not_count(self):
        state = {**recorded(X.LANE_STATE), "error": "boom", "updated": "2026-12-28T11:59:00Z"}
        self.assertEqual(samples(state=state)["upgrade_source_data_timestamp_seconds", X.LANE_STATE],
                         X.stamp(json.loads(state["verify"])["at"]))

    def test_a_ledger_the_lane_could_not_write(self):
        newest = X.stamp("2026-12-28T06:00:00Z")
        for write in ("failed", "conflict", "stuck", "not-attempted", "planned"):
            state = edited(X.LANE_STATE, "summary", lambda summary: summary["history"].update(write=write))
            found = samples(state=state)["upgrade_source_data_timestamp_seconds", X.LEDGER]
            self.assertLess(found, LAST_RUN, write)
            self.assertAlmostEqual(found, newest, delta=60)


class OverHttp(unittest.TestCase):
    def test_it_asks_for_two_configmaps_and_nothing_else(self):
        asked = []

        class Api(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                body = json.dumps({"data": recorded(self.path.rsplit("/", 1)[1])}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        servers = [http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) for handler in (Api, X.Handler)]
        for server in servers:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        api, page = (f"http://127.0.0.1:{server.server_port}" for server in servers)
        with mock.patch.object(X, "KUBE_API", api), redirect_stdout(io.StringIO()):
            self.assertEqual(urllib.request.urlopen(page + "/healthz").read(), b"ok\n")
            self.assertEqual(asked, [])
            text = urllib.request.urlopen(page + "/metrics").read().decode()
        self.assertIn('upgrade_items{lane="B-owner",source="renovate-pr",state="needed"} 2\n', text)
        self.assertEqual(sorted(asked), [f"/api/v1/namespaces/upgrade-agent/configmaps/{name}" for name in ("upgrade-lane-state", "upgrade-ledger")])


if __name__ == "__main__":
    unittest.main()
