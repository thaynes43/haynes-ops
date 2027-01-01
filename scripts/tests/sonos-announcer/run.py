#!/usr/bin/env python3
"""Tests of the Sonos announcer (OP887). Needs the package `zeroconf`, the library Home Assistant finds speakers with.

Unit tests use the real responder without a network. The live test starts the real program against fake speakers on
127.0.0.x and watches it with zeroconf, on this machine's own address only.
"""
import html
import http.server
import io
import os
import pathlib
import plistlib
import random
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
import urllib.request

APP = pathlib.Path(__file__).resolve().parents[3] / "kubernetes/main/apps/home-automation/sonos-announcer/app/resources"
sys.path.insert(0, str(APP))
import announcer as s  # noqa: E402

TXT = ["acl=0", "deviceid=AA", "features=0x1,0x2", "fv=p20.1", "flags=0x4", "model=Beam", "srcvers=366.0", "pk=00ff", "bat=W"]
GROUP, PHONE = (s.GROUP, 5353), ("10.0.0.9", 5353)


def ask(name, qclass=1, qtype=s.PTR, ident=0, known=(), authority=()):
    head = struct.pack("!6H", ident, 0, 1, len(known), len(authority), 0)
    return head + s.enc_name(name.split(".") if isinstance(name, str) else name) + struct.pack("!HH", qtype, qclass) + b"".join((*known, *authority))


def speaker_says(service, instance, ttl=4500):
    return s.message([s.record(service.split("."), s.PTR, s.enc_name(s.labels(instance, service)), ttl, False)])


class Silent(s.Responder):
    """The real responder; what it would send is kept in `out`."""

    GAP = 0

    def __init__(self):
        self.ip, self.lock, self.active, self.sent, self.spoke, self.out = "10.0.0.1", threading.RLock(), {}, {}, {}, []
        self.net, self.received, self.answered, self.failed = s.ipaddress.ip_network("10.0.0.0/8"), 0, 0, 0

    def send(self, payload, dest=GROUP):
        self.out.append((payload, dest))

    def add(self, ip, room, mac=1, items=TXT):
        host, entries = s.build(ip, room, f"RINCON_{mac:012X}01400", items)
        for service, entry in entries.items():
            self.active[ip, service] = (host, entry)
        return host, entries

    def take(self):
        out, self.out[:] = [(s.parse(b), d, b) for b, d in self.out], []
        return out


class Protocol(unittest.TestCase):
    def setUp(self):
        self.r = Silent()

    def test_question_is_answered_with_all_details(self):
        self.r.add("10.0.1.1", "Kid’s R&B v1.5")
        self.r.answer(ask(s.AIRPLAY), PHONE)
        ((_, flags, _, answers, _), dest, _), = self.r.take()
        self.assertEqual((flags, dest), (0x8400, GROUP))
        self.assertEqual([a[1] for a in answers], [s.PTR, s.SRV, s.TXT, s.A])
        self.assertEqual(answers[0][4], ("Kid’s R&B v1.5", "_airplay", "_tcp", "local"))
        self.assertEqual(answers[2][3], s.txt(TXT))
        self.assertEqual(answers[3][3], socket.inet_aton("10.0.1.1"))

    def test_direct_question_gets_a_direct_answer(self):
        self.r.add("10.0.1.1", "Den")
        self.r.answer(ask(s.AIRPLAY, 0x8001), PHONE)
        self.assertEqual([d for _, d, _ in self.r.take()], [PHONE])

    def test_group_hears_one_record_at_most_once_a_second(self):
        self.r.add("10.0.1.1", "Den")
        for _ in range(50):
            self.r.answer(ask(s.AIRPLAY), PHONE)
        self.assertEqual(len(self.r.take()), 1)
        self.r.sent = {k: t - 1.1 for k, t in self.r.sent.items()}
        self.r.answer(ask(s.AIRPLAY), PHONE)
        self.assertEqual(len(self.r.take()), 1)

    def test_known_answer_is_not_repeated(self):
        _, e = self.r.add("10.0.1.1", "Den")
        known = s.record(s.AIRPLAY.split("."), s.PTR, s.enc_name(s.labels(e[s.AIRPLAY][0], s.AIRPLAY)), 200, False)
        self.r.answer(ask(s.AIRPLAY, known=[known]), PHONE)
        self.assertEqual(self.r.take(), [])

    def test_ordinary_resolver_gets_its_id_and_question_back(self):
        self.r.add("10.0.1.1", "Den")
        self.r.answer(ask(s.AIRPLAY, ident=77), ("10.0.0.9", 40000))
        ((ident, _, questions, answers, _), dest, raw), = self.r.take()
        self.assertEqual((ident, len(questions), len(answers), dest[1]), (77, 1, 4, 40000))
        self.assertNotIn(b"\x80\x01", raw[12:])  # no cache-flush bit

    def test_twelve_silent_speakers_fit_whole_packets(self):
        for k in range(12):
            self.r.add(f"10.0.1.{k}", f"Room number {k} with a long name", k, [*TXT, "x=" + "y" * 200])
        for service in s.SERVICES:
            self.r.answer(ask(service), PHONE)
        names = set()
        for (_, _, _, answers, _), _, raw in self.r.take():
            self.assertLess(len(raw), 1472)
            told = {a[4] for a in answers if a[1] == s.PTR}
            self.assertLessEqual(told, {a[0] for a in answers if a[1] == s.SRV})
            names |= told
        self.assertEqual(len(names), 36)

    def test_nothing_else_is_answered(self):
        self.r.add("10.0.1.1", "Den")
        self.r.answer(ask("_ipp._tcp.local"), PHONE)
        self.r.answer(ask(["Other", *s.AIRPLAY.split(".")], qtype=s.ANY), PHONE)
        self.r.answer(speaker_says(s.AIRPLAY, "Den"), PHONE)  # an answer from a third device
        self.r.answer(s.message([]), PHONE)
        self.assertEqual(self.r.take(), [])
        self.r.net = s.ipaddress.ip_network("10.0.0.0/24")
        self.r.answer(ask(s.AIRPLAY), ("10.9.9.9", 5353))  # not from the home network
        self.assertEqual(self.r.take(), [])
        self.assertEqual(len(self.r.active), 3)

    def test_a_phone_that_already_knows_the_details_is_no_speaker(self):
        host, e = self.r.add("10.0.1.1", "Den")
        full = s.labels("Den", s.AIRPLAY)
        srv = s.record(full, s.SRV, struct.pack("!3H", 0, 0, 7000) + s.enc_name([host, "local"]), 200, False)
        self.r.answer(ask(full, qtype=s.TXT, known=[srv]), PHONE)
        self.assertEqual((len(self.r.take()), len(self.r.active)), (1, 3))

    def test_damaged_packets_raise_only_what_serve_catches(self):
        self.r.add("10.0.1.1", "Den")
        rnd = random.Random(1)
        for _ in range(20000):
            raw = bytearray(ask(s.AIRPLAY))
            for _ in range(rnd.randrange(1, 6)):
                raw[rnd.randrange(len(raw))] = rnd.randrange(256)
            try:
                self.r.answer(bytes(raw[: rnd.randrange(1, len(raw) + 1)]), PHONE)
            except (ValueError, IndexError, struct.error):
                pass


class SpeakerGoesFirst(unittest.TestCase):
    def setUp(self):
        self.r = Silent()
        self.r.add("10.0.1.1", "Den", 1)
        self.r.add("10.0.1.2", "Attic", 2)

    def test_a_speaker_that_checks_its_name_hears_nothing(self):
        mine = s.labels("Den", s.AIRPLAY)
        claim = s.record(mine, s.SRV, struct.pack("!3H", 0, 0, 7000) + s.enc_name(["Sonos-X", "local"]), 120, False)
        for source in ("10.0.1.1", "10.0.0.254"):  # itself, and the gateway that repeats it
            self.setUp()
            self.r.answer(ask(mine, qtype=s.ANY, authority=[claim]), (source, 5353))
            self.r.answer(ask(s.AIRPLAY), PHONE)  # a phone asks in the middle of the check
            self.assertEqual({k[0] for k in self.r.active}, {"10.0.1.2"})  # all services: it is starting
            told = [a[4][0] for (_, _, _, answers, _), _, _ in self.r.take() for a in answers if a[1] == s.PTR]
            self.assertEqual(told, ["Attic"])
            host, entries = s.build("10.0.1.1", "Den", "RINCON_00000000000101400", TXT)
            self.assertFalse(self.r.announce(("10.0.1.1", s.AIRPLAY), host, entries[s.AIRPLAY]))
            self.r.spoke = {k: t - s.YIELD for k, t in self.r.spoke.items()}
            self.assertTrue(self.r.announce(("10.0.1.1", s.AIRPLAY), host, entries[s.AIRPLAY]))

    def test_an_announcement_counts_before_we_ever_spoke(self):
        self.r.active.clear()
        self.r.answer(speaker_says(s.AIRPLAY, "Den"), ("10.0.1.1", 5353))
        host, entries = s.build("10.0.1.1", "Den", "RINCON_00000000000101400", TXT)
        self.assertFalse(self.r.announce(("10.0.1.1", s.AIRPLAY), host, entries[s.AIRPLAY]))
        self.assertTrue(self.r.announce(("10.0.1.1", s.RAOP), host, entries[s.RAOP]))

    def test_a_name_check_counts_before_we_ever_spoke(self):
        self.r.active.clear()
        host, entries = s.build("10.0.1.1", "Den", "RINCON_00000000000101400", TXT)
        claim = s.record([host, "local"], s.A, b"\n\0\1\1", 120, False)
        self.r.answer(ask([host, "local"], qtype=s.ANY, authority=[claim]), ("10.0.1.1", 5353))
        self.assertFalse(self.r.announce(("10.0.1.1", s.AIRPLAY), host, entries[s.AIRPLAY]))

    def test_its_first_announcement_ends_ours_without_a_goodbye(self):
        self.r.answer(speaker_says(s.AIRPLAY, "Den"), ("10.0.1.1", 5353))
        self.assertNotIn(("10.0.1.1", s.AIRPLAY), self.r.active)
        self.assertEqual(self.r.take(), [])  # a goodbye would remove the speaker's own record
        self.assertEqual(len(self.r.active), 5)  # its other services and the other room stay

    def test_another_name_gets_a_goodbye_for_the_old_one(self):
        self.r.answer(speaker_says(s.AIRPLAY, "Den (2)"), ("10.0.1.1", 5353))
        ((_, _, _, answers, _), _, _), = self.r.take()
        self.assertEqual([(a[1], a[2], a[4][0]) for a in answers], [(s.PTR, 0, "Den")])

    def test_its_goodbye_does_not_end_ours(self):
        self.r.answer(speaker_says(s.AIRPLAY, "Den", ttl=0), ("10.0.1.1", 5353))
        self.assertIn(("10.0.1.1", s.AIRPLAY), self.r.active)

    def test_new_details_replace_the_old_without_a_gap(self):
        host, entries = s.build("10.0.1.1", "Den", "RINCON_00000000000101400", [*TXT, "gid=7"])
        self.assertTrue(self.r.announce(("10.0.1.1", s.AIRPLAY), host, entries[s.AIRPLAY]))
        self.assertTrue(all(a[2] > 0 for (_, _, _, answers, _), _, _ in self.r.take() for a in answers))


class Decisions(unittest.TestCase):
    """Watch and House with a clock and a speaker made of variables."""

    def setUp(self):
        self.now, self.up, self.own, self.r = 1000.0, True, {}, Silent()
        self.rooms = {("10.0.1.1", "RINCON_00000000000101400"): "Den"}
        self.scans = self.reads = self.asked = 0
        self.broken = None
        real = {n: getattr(s, n) for n in ("reachable", "own_services", "airplay_txt", "household", "scan", "log")}
        self.addCleanup(lambda: [setattr(s, n, f) for n, f in real.items()])
        s.reachable, s.own_services, s.log = lambda ip: self.up, self.own_services, lambda *a, **k: None
        s.airplay_txt = self.read_txt
        s.household, s.scan = self.household, self.scan
        self.house = s.House("10.0.0.1")

    def read_txt(self, ip):
        self.reads += 1
        if self.broken:
            raise self.broken
        return TXT

    def own_services(self, ip, services):
        self.asked += 1
        return dict(self.own) if self.up else {}

    def household(self, ip):
        if not self.up:
            raise OSError
        return dict(self.rooms)

    def scan(self, ip):
        self.scans += 1
        return ["10.0.1.1"] if self.up else []

    def run_for(self, seconds, step=10):
        end = self.now + seconds
        while self.now < end:
            self.house.refresh(self.r, lambda: self.now)
            for w in list(self.house.watches.values()):
                w.check(self.r, s.SERVICES, lambda: self.now)
            self.now += step

    def start(self, seconds=100):
        """Into the normal state: the app has run for a while and announces the silent room."""
        self.run_for(seconds)
        self.r.take()

    def test_a_new_app_takes_over_before_the_old_records_expire(self):
        self.run_for(30)
        self.assertEqual(len(self.r.active), 0)
        self.run_for(20)  # 20% of TTL are 60 seconds
        self.assertEqual(len(self.r.active), 3)
        self.assertEqual(self.scans, 1)

    def test_a_healthy_speaker_is_never_announced_for(self):
        self.own = dict.fromkeys(s.SERVICES, "x")
        self.run_for(3600)
        self.assertEqual((self.r.take(), self.r.active, self.reads), ([], {}, 0))
        self.assertLessEqual(self.asked, 61)  # once a minute

    def test_two_lost_answers_are_not_silence(self):
        self.own = dict.fromkeys(s.SERVICES, "x")
        self.run_for(400)
        for _ in range(20):
            self.own = {}
            before = self.asked
            while self.asked < before + 2:
                self.run_for(10)
            self.own = dict.fromkeys(s.SERVICES, "x")
            self.run_for(20)
        self.assertEqual(self.r.take(), [])

    def test_lost_answers_of_a_partly_silent_speaker(self):
        self.own = {s.SPOTIFY: "x"}
        self.start()
        for _ in range(20):
            self.own = {}
            self.run_for(20)
            self.own = {s.SPOTIFY: "x"}
            self.run_for(20)
        self.assertEqual({k[1] for k in self.r.active}, {s.AIRPLAY, s.RAOP})
        self.assertEqual(self.r.take(), [])  # no word about Spotify in between

    def test_only_the_missing_service_is_announced(self):
        self.own = {s.SPOTIFY: "x"}
        self.run_for(300)
        self.assertEqual({k[1] for k in self.r.active}, {s.AIRPLAY, s.RAOP})

    def test_restart_of_a_speaker(self):
        self.start()
        self.up = False
        self.run_for(10)
        self.assertEqual(len(self.r.active), 3)  # one lost packet changes nothing
        self.run_for(10)
        self.assertEqual(len(self.r.active), 0)
        self.up = True
        self.run_for(170)
        self.assertEqual(len(self.r.active), 0)  # time for the speaker to speak for itself
        self.run_for(30)
        self.assertEqual(len(self.r.active), 3)

    def test_restart_that_falls_between_two_questions(self):
        for late in range(0, 60, 5):  # seconds between the last question and the power loss
            self.setUp()
            self.own = dict.fromkeys(s.SERVICES, "x")
            self.run_for(200)
            before = self.asked
            while self.asked == before:
                self.run_for(5, 5)
            self.run_for(late, 5)
            self.own, self.up = {}, False
            self.run_for(45, 5)
            self.up = True  # reachable, but not yet speaking
            self.run_for(100, 5)
            self.assertEqual(self.r.active, {}, late)

    def test_first_scan_in_vain(self):
        self.up = False
        self.run_for(10)
        self.up = True
        self.run_for(90)
        self.assertEqual(len(self.r.active), 3)

    def test_new_address_new_name_and_removal(self):
        self.start()
        self.rooms = {("10.0.1.7", "RINCON_00000000000101400"): "Den"}
        self.run_for(70)
        self.assertEqual({k[0] for k in self.r.active}, set())
        self.run_for(300)
        self.assertEqual({k[0] for k in self.r.active}, {"10.0.1.7"})
        self.rooms = {("10.0.1.7", "RINCON_00000000000101400"): "Study"}
        self.run_for(400)
        self.assertEqual(self.r.active["10.0.1.7", s.AIRPLAY][1][0], "Study")
        self.rooms = {("10.0.1.8", "RINCON_00000000000801400"): "Other"}
        self.run_for(250)
        self.assertNotIn("10.0.1.7", {k[0] for k in self.r.active})

    def test_one_short_room_list_removes_nobody(self):
        attic = ("10.0.1.2", "RINCON_00000000000201400")
        self.rooms[attic] = "Attic"
        self.start()
        del self.rooms[attic]
        self.run_for(110)
        self.rooms[attic] = "Attic"
        self.run_for(100)
        self.assertEqual(len(self.r.active), 6)
        self.assertEqual(self.r.take(), [])

    def test_strange_answers_hurt_only_their_own_room(self):
        self.broken = TypeError("not a text")
        self.start()
        self.assertEqual(self.r.active, {})
        self.broken = None
        self.run_for(70)
        self.assertEqual(len(self.r.active), 3)
        s.household = lambda ip: (_ for _ in ()).throw(s.http.client.BadStatusLine("SSH-2.0"))
        self.run_for(1000)
        self.assertEqual(len(self.r.active), 3)  # the last list stays

    def test_old_details_are_not_kept_for_ever(self):
        self.start()
        self.broken = ConnectionRefusedError()
        self.run_for(130)
        self.assertEqual(len(self.r.active), 3)
        self.run_for(120)
        self.assertEqual(self.r.active, {})
        self.broken = None
        self.run_for(70)
        self.assertEqual(len(self.r.active), 3)

    def test_the_next_silence_reads_fresh_details(self):
        self.start()
        self.own = dict.fromkeys(s.SERVICES, "x")
        self.run_for(300)
        self.assertIsNone(next(iter(self.house.watches.values())).entries)

    def test_rooms_limits_what_is_announced(self):
        self.house = s.House("10.0.0.1", ["attic"])
        self.rooms["10.0.1.2", "RINCON_00000000000201400"] = "Attic"
        self.run_for(400)
        self.assertEqual({k[0] for k in self.r.active}, {"10.0.1.2"})

    def test_details_are_read_once_a_minute_and_scans_are_rare(self):
        self.run_for(1180)
        self.assertLessEqual(self.reads, 20)
        self.up = False
        self.run_for(3600)
        self.assertLessEqual(self.scans, 14)


class ReturningSpeaker:
    """RFC 6762 in short: checks its name three times (8.1), announces it twice (8.3), renames itself on a conflict (9).

    Its data differ from ours on purpose, so that one wrong packet is enough for a new name.
    """

    IP, GATEWAY = "10.0.1.1", "10.0.0.254"

    def __init__(self, app, repeated):
        self.app, self.repeated, self.number, self.listening, self.conflict = app, repeated, 1, False, threading.Event()
        app.send = lambda raw, dest=GROUP: self.hear(raw)

    def full(self):
        return s.labels("Den" + (f" ({self.number})" if self.number > 1 else ""), s.AIRPLAY)

    def records(self):
        srv = struct.pack("!3H", 0, 0, 7000) + s.enc_name(["Sonos-000000000001", "local"])
        return {s.SRV: s.record(self.full(), s.SRV, srv, 120, True), s.TXT: s.record(self.full(), s.TXT, s.txt(["other=1"]), 4500, True)}

    def say(self, raw):
        for source in (self.IP, self.GATEWAY)[: 1 + self.repeated]:
            self.app.answer(raw, (source, 5353))

    def hear(self, raw):
        for name, rtype, _, rdata, _ in s.parse(raw)[3]:
            if self.listening and rtype == s.TXT and name == tuple(self.full()) and rdata != s.txt(["other=1"]):
                self.conflict.set()

    def come_back(self):
        self.listening = True
        for _ in range(3):
            self.conflict.clear()
            for _ in range(3):
                self.say(ask(self.full(), qtype=s.ANY, authority=self.records().values()))
                if self.conflict.wait(0.25):
                    break
            for _ in range(0 if self.conflict.is_set() else 2):
                self.say(s.message([s.record(s.AIRPLAY.split("."), s.PTR, s.enc_name(self.full()), 4500, False), *self.records().values()]))
                if self.conflict.wait(0.5):
                    break
            if not self.conflict.is_set():
                break
            self.number += 1
        return self.full()[0]


class NoRename(unittest.TestCase):
    """A speaker that comes back keeps its name, whatever happens meanwhile."""

    def setUp(self):
        self.app = Silent()
        self.app.add("10.0.1.1", "Den")

    def come_back(self, repeated=False, meanwhile=()):
        speaker = ReturningSpeaker(self.app, repeated)
        for after, job in meanwhile:
            timer = threading.Timer(after, job)
            timer.start()
            self.addCleanup(timer.join)
        return speaker.come_back()

    def phones(self):
        return [(k / 10, lambda: self.app.answer(ask(s.AIRPLAY), PHONE)) for k in range(18)]

    def test_the_simulation_can_rename(self):
        self.app.yield_to = lambda *a: None
        self.assertNotEqual(self.come_back(meanwhile=self.phones()), "Den")

    def test_gateway_repeats_the_check(self):
        self.assertEqual(self.come_back(repeated=True), "Den")

    def test_phones_ask_all_the_time(self):
        self.assertEqual(self.come_back(meanwhile=self.phones()), "Den")

    def test_it_comes_back_while_we_wait_for_its_answer(self):
        room = s.Watch("10.0.1.1", "RINCON_00000000000101400", "Den", 0)
        room.misses, room.since = dict.fromkeys(s.SERVICES, 9), 0.0
        real = s.own_services, s.airplay_txt
        self.addCleanup(lambda: [setattr(s, n, f) for n, f in zip(("own_services", "airplay_txt"), real, strict=True)])
        s.own_services, s.airplay_txt = lambda *a: time.sleep(0.9) or {}, lambda ip: TXT  # an answer from before
        self.app.active.clear()
        polls = [(k / 10, lambda: room.check(self.app, s.SERVICES)) for k in range(0, 12, 3)]
        self.assertEqual(self.come_back(meanwhile=polls), "Den")


class RoomList(unittest.TestCase):
    def rooms(self, rows):
        body = f"<s><ZoneGroupState>{html.escape(rows)}</ZoneGroupState></s>".encode()
        real = s.urllib.request.urlopen
        self.addCleanup(setattr, s.urllib.request, "urlopen", real)
        s.urllib.request.urlopen = lambda *a, **k: io.BytesIO(body)
        return s.household("10.0.1.1")

    @staticmethod
    def row(ip, n, room, more=""):
        return f'<ZoneGroupMember UUID="RINCON_{n:012X}01400" Location="http://{ip}:1400/x" ZoneName="{html.escape(room)}"{more}/>'

    def test_only_the_speaker_that_answers_for_a_room(self):
        rows = self.row("10.0.1.1", 1, "R&B “Den”") + self.row("10.0.1.2", 2, "R&B “Den”", ' Invisible="1"')
        rows += self.row("evil/../", 3, "Attic") + '<ZoneGroupMember UUID="x" Location="http://10.0.1.4:1400/x" ZoneName="Old"/>'
        self.assertEqual(self.rooms(rows), {("10.0.1.1", "RINCON_00000000000101400"): "R&B “Den”"})

    def test_an_empty_list_is_an_error_not_an_empty_house(self):
        with self.assertRaises(ValueError):
            self.rooms("")


class Speaker:
    """A fake speaker on 127.0.0.x: room list, AirPlay port, and direct mDNS answers while `speaks`."""

    speaks, up = False, True

    def __init__(self, ip, room, mac, house):
        self.ip, self.room, self.uuid, self.house = ip, room, f"RINCON_{mac:012X}01400", house
        house.append(self)
        for job in (self.airplay, self.web, self.dns):
            threading.Thread(target=job, daemon=True).start()

    def airplay(self):
        srv = socket.create_server((self.ip, 7000))
        while True:
            con, _ = srv.accept()
            con.recv(8192)
            body = plistlib.dumps({"txtAirPlay": s.txt(TXT)}, fmt=plistlib.FMT_BINARY)
            con.sendall(b"RTSP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
            con.close()

    def web(self):
        me = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                rows = "".join(
                    f'<ZoneGroupMember UUID="{x.uuid}" Location="http://{x.ip}:1400/xml/device_description.xml" '
                    f'ZoneName="{html.escape(x.room)}"><Satellite UUID="RINCON_00000000009901400" Invisible="1" '
                    f'Location="http://127.0.0.99:1400/x" ZoneName="Sub"/></ZoneGroupMember>' for x in me.house)
                body = f"<s><ZoneGroupState>{html.escape(rows)}</ZoneGroupState></s>".encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        while True:
            if self.up:
                try:
                    srv = http.server.ThreadingHTTPServer((self.ip, 1400), Handler)
                except OSError:
                    time.sleep(0.1)
                    continue
                threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
                while self.up:
                    time.sleep(0.05)
                srv.shutdown()
                srv.server_close()
            time.sleep(0.05)

    def dns(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        sock.bind((self.ip, 5353))
        while True:
            raw, source = sock.recvfrom(9000)
            if self.speaks:
                name = s.parse(raw)[2][0][0]
                sock.sendto(s.message([s.record(name, s.PTR, s.enc_name(["x", *name]), 10, False)]), source)


class Live(unittest.TestCase):
    """One run of the real program, seen by the real client library."""

    def test_silent_then_speaking_then_offline_then_back(self):
        from zeroconf import ServiceBrowser, Zeroconf

        me, house, events = socket.gethostbyname(socket.gethostname()), [], []
        den = Speaker("127.0.0.2", "Kid’s R&B v1.5", 0x804AF2477824, house)
        well = Speaker("127.0.0.3", "Attic", 0x804AF2470003, house)
        well.speaks = True
        time.sleep(0.5)
        start = "import announcer as s, sys; s.Watch.HEALTHY = 0; s.scan = lambda ip: ['127.0.0.3']; s.House.REFRESH = 2; sys.exit(s.main())"
        env = {"INTERFACE_IP": me, "SETTLE_SECONDS": "3", "INTERVAL_SECONDS": "0.5", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "18099", "PATH": os.environ["PATH"]}
        prog = subprocess.Popen([sys.executable, "-B", "-c", start], cwd=APP, env=env, stdout=subprocess.PIPE, text=True)
        self.addCleanup(prog.stdout.close)
        self.addCleanup(prog.kill)

        class Listener:
            def add_service(self, zc, kind, name):
                events.append(("+", name))

            def remove_service(self, zc, kind, name):
                events.append(("-", name))

            def update_service(self, zc, kind, name):
                pass

        zc = Zeroconf(interfaces=[me])
        self.addCleanup(zc.close)
        began = time.monotonic()
        ServiceBrowser(zc, [f"{x}." for x in s.SERVICES], Listener())

        def all_three(sign, seconds):
            end = time.monotonic() + seconds
            while time.monotonic() < end and len({n for o, n in events if o == sign}) < 3:
                time.sleep(0.05)
            names = {n for o, n in events if o == sign}
            events.clear()
            self.assertEqual(len(names), 3, (sign, names))
            return names

        names = all_three("+", 20)
        self.assertGreater(time.monotonic() - began, 2)
        self.assertFalse([n for n in names if "Attic" in n or "Sub" in n])
        late = Zeroconf(interfaces=[me])
        self.addCleanup(late.close)
        info = late.get_service_info("_airplay._tcp.local.", "Kid’s R&B v1.5._airplay._tcp.local.", 4000)
        self.assertEqual((info.port, info.parsed_addresses(), info.server.lower()), (7000, ["127.0.0.2"], "sonos-804af2477824.local."))
        self.assertEqual({k.decode() + "=" + (v or b"").decode() for k, v in info.properties.items()}, set(TXT))
        info = late.get_service_info("_raop._tcp.local.", "804AF2477824@Kid’s R&B v1.5._raop._tcp.local.", 4000)
        self.assertEqual((info.port, info.properties[b"am"]), (7000, b"Beam"))
        page = urllib.request.urlopen("http://127.0.0.1:18099/metrics").read().decode()
        self.assertEqual(page.count('announced_by_helper{room="Kid’s R&B v1.5",'), 3)
        self.assertIn('sonos_speaker_announces_itself{room="Attic",service="airplay"} 1', page)
        self.assertEqual(urllib.request.urlopen("http://127.0.0.1:18099/healthz").status, 200)
        den.speaks = True  # under other names, so the old ones must go
        all_three("-", 15)
        den.speaks = False
        all_three("+", 20)
        den.up = False
        all_three("-", 15)
        began, den.up = time.monotonic(), True
        all_three("+", 15)
        self.assertGreater(time.monotonic() - began, 3)
        prog.terminate()
        self.assertEqual(prog.wait(5), 0)
        time.sleep(1)
        self.assertEqual(events, [])  # a restart of the app takes nothing away


if __name__ == "__main__":
    unittest.main(verbosity=1)
