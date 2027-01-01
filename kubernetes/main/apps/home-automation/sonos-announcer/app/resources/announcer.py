#!/usr/bin/env python3
"""Announce Sonos speakers that have stopped announcing themselves.

Sonos 27.x speakers stay reachable but drop their mDNS services (AirPlay, RAOP, Spotify Connect, Sonos) until
they lose power (OP887). This asks every speaker directly, over unicast, which services it still announces. For a
service the speaker no longer answers for, it answers on the speaker's behalf with the speaker's own data, read from
the speaker's AirPlay port. The speaker always goes first: its packets are never answered, and its first own
announcement ends ours, so it has no reason to rename itself ("Blue Room (2)").

Speakers are found without a fixed list: one speaker on the own subnet names all the others. It only reads from
speakers and never plays, groups or changes anything. Standard library only.
"""
import html
import http.server
import ipaddress
import json
import os
import plistlib
import re
import signal
import socket
import struct
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

GROUP, PORT = "224.0.0.251", 5353
AIRPLAY, RAOP = "_airplay._tcp.local", "_raop._tcp.local"
SPOTIFY, SONOS = "_spotify-connect._tcp.local", "_sonos._tcp.local"
SERVICES = (AIRPLAY, RAOP, SPOTIFY, SONOS)
ENUM = "_services._dns-sd._udp.local"
A, PTR, TXT, SRV, ANY = 1, 12, 16, 33, 255
TTL = 120


def log(event, **fields):
    print(json.dumps({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event, **fields}), flush=True)


# --- DNS wire format -------------------------------------------------------------------------------------------------
def labels(instance, service):
    """Labels of a name; an instance is ONE label even when it has dots."""
    return ([instance] if instance else []) + service.split(".")


def enc_name(parts):
    out = b""
    for part in parts:
        raw = part.encode()
        if not 0 < len(raw) < 64:
            raise ValueError("bad label length")
        out += bytes([len(raw)]) + raw
    return out + b"\0"


def dec_name(buf, off):
    parts, pos, end, hops = [], off, None, 0
    while True:
        n = buf[pos]
        if n == 0:
            pos += 1
            break
        if n & 0xC0 == 0xC0:
            if end is None:
                end = pos + 2
            pos = ((n & 0x3F) << 8) | buf[pos + 1]
            hops += 1
            if hops > 30:
                raise ValueError("pointer loop")
            continue
        parts.append(buf[pos + 1 : pos + 1 + n].decode("utf-8", "replace"))
        pos += 1 + n
    return tuple(parts), end if end is not None else pos


def parse(buf):
    """(id, flags, questions, answers); answers are (name, type, ttl, raw rdata, decoded PTR target or None)."""
    ident, flags, qd, an, ns, ar = struct.unpack("!6H", buf[:12])
    off, questions, answers = 12, [], []
    for _ in range(qd):
        name, off = dec_name(buf, off)
        qtype, qclass = struct.unpack("!HH", buf[off : off + 4])
        off += 4
        questions.append((name, qtype, qclass))
    for _ in range(an + ns + ar):
        name, off = dec_name(buf, off)
        rtype, _, ttl, size = struct.unpack("!HHIH", buf[off : off + 10])
        off += 10
        target = dec_name(buf, off)[0] if rtype == PTR else None
        answers.append((name, rtype, ttl, buf[off : off + size], target))
        off += size
    return ident, flags, questions, answers


def record(name, rtype, rdata, ttl, unique):
    return enc_name(name) + struct.pack("!HHIH", rtype, 0x8001 if unique else 1, ttl, len(rdata)) + rdata


def message(answers, extra=(), ident=0, question=b"", nq=0):
    return struct.pack("!6H", ident, 0x8400, nq, len(answers), 0, len(extra)) + question + b"".join(answers) + b"".join(extra)


def txt(items):
    return b"".join(bytes([len(i)]) + i for i in (x.encode() for x in items)) or b"\0"


# --- what a speaker says about itself --------------------------------------------------------------------------------
def airplay_txt(ip, timeout=4):
    """The speaker's own AirPlay announcement, read from its AirPlay port the way a phone reads it."""
    body = plistlib.dumps({"qualifier": ["txtAirPlay"]}, fmt=plistlib.FMT_BINARY)
    head = (
        "GET /info RTSP/1.0\r\nCSeq: 0\r\nContent-Type: application/x-apple-binary-plist\r\n"
        f"Content-Length: {len(body)}\r\n\r\n"
    ).encode()
    with socket.create_connection((ip, 7000), timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(head + body)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = sock.recv(8192)
            if not chunk or len(data) > 65536:
                raise ValueError("no answer")
            data += chunk
        header, rest = data.split(b"\r\n\r\n", 1)
        size = int(re.search(rb"(?i)content-length:\s*(\d+)", header).group(1))
        if size > 65536:
            raise ValueError("answer too large")
        while len(rest) < size:
            chunk = sock.recv(8192)
            if not chunk:
                raise ValueError("short answer")
            rest += chunk
    raw, items, pos = plistlib.loads(rest[:size])["txtAirPlay"], [], 0
    while pos < len(raw):
        items.append(raw[pos + 1 : pos + 1 + raw[pos]].decode())
        pos += 1 + raw[pos]
    return items


TOPOLOGY = "urn:schemas-upnp-org:service:ZoneGroupTopology:1"
ENVELOPE = (
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
    f'<u:GetZoneGroupState xmlns:u="{TOPOLOGY}"></u:GetZoneGroupState></s:Body></s:Envelope>'
).encode()


def household(ip, timeout=4):
    """{(address, uuid): room} of every room, as one speaker knows it. Surrounds, subs and pair slaves are left out."""
    req = urllib.request.Request(f"http://{ip}:1400/ZoneGroupTopology/Control", ENVELOPE, {
        "Content-Type": 'text/xml; charset="utf-8"', "SOAPACTION": f'"{TOPOLOGY}#GetZoneGroupState"'})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        state = html.unescape(res.read(1_000_000).decode())
    rooms = {}
    for tag in re.findall(r"<ZoneGroupMember\s[^>]*>", state):
        attr = dict(re.findall(r'(\w+)="([^"]*)"', tag))
        where = re.match(r"http://([0-9.]+):1400/", attr.get("Location", ""))
        if where and attr.get("Invisible", "0") != "1" and re.fullmatch(r"RINCON_[0-9A-F]{12}\d+", attr.get("UUID", "")):
            rooms[str(ipaddress.IPv4Address(where[1])), attr["UUID"]] = html.unescape(attr["ZoneName"])
    if not rooms:
        raise ValueError("no rooms")
    return rooms


def scan(iface_ip, port=1400, timeout=1.0):
    """Addresses of the own /24 that answer on the Sonos port. Runs only while no speaker is known."""
    def probe(ip):
        try:
            socket.create_connection((ip, port), timeout).close()
            return ip
        except OSError:
            return None
    net = ipaddress.ip_network(f"{iface_ip}/24", strict=False)
    with ThreadPoolExecutor(16) as pool:
        return [ip for ip in pool.map(probe, (str(h) for h in net.hosts() if str(h) != iface_ip)) if ip]


def build(ip, room, rincon, items):
    """{service: (instance, port, TXT items)} and the host name, shaped like a healthy speaker's records."""
    mac = rincon[len("RINCON_") :][:12]
    kv = dict(i.split("=", 1) for i in items if "=" in i)
    raop = ["cn=0,1", "da=true", "et=0,4", f"ft={kv['features']}", f"fv={kv['fv']}", "md=0,1,2", f"am={kv['model']}",
            f"sf={kv['flags']}", "tp=UDP", "vn=65537", f"vs={kv['srcvers']}", f"pk={kv['pk']}"]
    sonos = [f"info=/api/v1/players/{rincon}/info", "vers=5", "protovers=1.55.0", "minApiVersion=1.1.0",
             f"location=http://{ip}:1400/xml/device_description.xml", "sslport=1443", "hhsslport=1843",
             "wss=/websocket/api", f"uuid={rincon}"]
    return f"Sonos-{mac}", {
        AIRPLAY: (room, 7000, items),
        RAOP: (f"{mac}@{room}", 7000, raop),
        SPOTIFY: (f"sonos{rincon}", 1400, ["CPath=/spotifyzc", "VERSION=1"]),
        SONOS: (f"{rincon}@{room}", 1443, sonos),
    }


def own_services(ip, services, timeout=1.0, tries=2):
    """{service: instance name} the speaker itself still answers with. Direct questions, so our answers cannot count."""
    found = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.connect((ip, PORT))
        for _ in range(tries):
            try:
                for ident, service in enumerate(services, 1):
                    if service not in found:
                        sock.send(struct.pack("!6H", ident, 0, 1, 0, 0, 0) + enc_name(service.split(".")) + struct.pack("!HH", PTR, 1))
                end = time.monotonic() + timeout
                while len(found) < len(services) and (left := end - time.monotonic()) > 0:
                    sock.settimeout(left)
                    for name, rtype, ttl, _, target in parse(sock.recv(9000))[3]:
                        if rtype == PTR and ttl and ".".join(name).lower() in services:
                            found[".".join(name).lower()] = ".".join(target)
            except (OSError, ValueError, IndexError, struct.error):
                continue
            if len(found) == len(services):
                break
    return found


def reachable(ip, timeout=1.5):
    try:
        socket.create_connection((ip, 1400), timeout).close()
        return True
    except OSError:
        return False


# --- the responder ---------------------------------------------------------------------------------------------------
class Responder:
    def __init__(self, iface_ip):
        self.ip, self.lock, self.active = iface_ip, threading.RLock(), {}  # (speaker ip, service) -> record set
        self.answered, self.sent = 0, {}
        mreq = socket.inet_aton(GROUP) + socket.inet_aton(iface_ip)
        self.rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.rx.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.rx.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        self.rx.bind((GROUP, PORT))
        self.rx.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
        self.tx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.tx.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.tx.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        self.tx.bind((iface_ip, PORT))
        self.tx.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(iface_ip))
        self.tx.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)

    @staticmethod
    def records(ip, host, service, entry, ttl):
        instance, port, items = entry
        full, hostname = labels(instance, service), [host, "local"]
        return {
            "ptr": record(service.split("."), PTR, enc_name(full), ttl, False),
            "srv": record(full, SRV, struct.pack("!3H", 0, 0, port) + enc_name(hostname), ttl, True),
            "txt": record(full, TXT, txt(items), ttl, True),
            "a": record(hostname, A, socket.inet_aton(ip), ttl, True),
        }

    def send(self, payload, dest=(GROUP, PORT)):
        try:
            self.tx.sendto(payload, dest)
        except OSError as err:
            log("send_failed", error=str(err))

    def announce(self, key, host, entry):
        with self.lock:
            before = self.active.get(key)
            if before == (host, entry):
                return False
            if before and before[1][0] != entry[0]:  # the room has a new name; new details just replace the old ones
                self.withdraw(key)
            self.active[key] = (host, entry)
        rec = self.records(key[0], host, key[1], entry, TTL)
        for _ in range(2):
            self.send(message([rec["ptr"], rec["srv"], rec["txt"], rec["a"]]))
            time.sleep(0.25)
            if self.active.get(key) != (host, entry):  # the speaker spoke up in between
                break
        return True

    def withdraw(self, key, instance=None):
        """instance: the name the speaker itself announces now, if it does."""
        with self.lock:
            entry = self.active.pop(key, None)
        if entry is None:
            return False
        if instance is not None and instance.lower() == ".".join(labels(entry[1][0], key[1])).lower():
            return True  # a goodbye would delete the speaker's own, equal record from every phone
        # Only the PTR says goodbye: SRV, TXT and A may by now be the speaker's own again.
        self.send(message([self.records(key[0], entry[0], key[1], entry[1], 0)["ptr"]]))
        return True

    def answer(self, buf, source):
        ident, flags, questions, known = parse(buf)
        speakers = {ip for ip, _ in list(self.active)}
        if source[0] in speakers:
            # A speaker asks whether its name is free, or announces. It must hear nothing from us.
            if flags & 0x8000:
                for name, rtype, ttl, _, target in known:
                    key = (source[0], ".".join(name).lower())
                    if rtype == PTR and ttl and self.withdraw(key, ".".join(target)):
                        log("withdrawn", speaker=key[0], service=key[1], why="speaker announces again")
            return
        if flags & 0x8000 or not questions:  # answers, our own included, are never answered
            return
        legacy = source[1] != PORT
        have = {t for n, rt, ttl, _, t in known if rt == PTR and ttl >= TTL // 2}
        with self.lock:
            active = dict(self.active)
        # A client on this host shares port 5353 with us, so a direct reply may reach the wrong socket: use the group.
        replies, unicast = {}, source[0] != self.ip  # answer -> the details that belong to it
        for name, qtype, qclass in questions:
            # Joined, because some clients split an instance name at its dots.
            low, hit = ".".join(name).lower(), False
            for (ip, service), (host, entry) in active.items():
                rec = self.records(ip, host, service, entry, 10 if legacy else TTL)
                full = tuple(labels(entry[0], service))
                if low == service and qtype in (PTR, ANY) and full not in have:
                    replies[rec["ptr"]] = [rec["srv"], rec["txt"], rec["a"]]
                elif low == ".".join(full).lower() and qtype in (SRV, TXT, ANY):
                    for key, rtype in (("srv", SRV), ("txt", TXT)):
                        if qtype in (rtype, ANY):
                            replies[rec[key]] = [rec["a"]]
                elif low == f"{host}.local".lower() and qtype in (A, ANY):
                    replies[rec["a"]] = []
                elif low == ENUM and qtype in (PTR, ANY):
                    replies[record(ENUM.split("."), PTR, enc_name(service.split(".")), 10 if legacy else TTL, False)] = []
                else:
                    continue
                hit = True
            if hit and not qclass & 0x8000:
                unicast = False
        if not replies:
            return
        self.answered += 1
        if legacy:  # an ordinary resolver: echo its id and question, no cache-flush bit
            question = b"".join(enc_name(n) + struct.pack("!HH", t, c & 0x7FFF) for n, t, c in questions)
            for answers, extra in self.pack(replies, len(question)):
                plain = [[self.no_flush(r) for r in part] for part in (answers, extra)]
                self.send(message(*plain, ident, question, len(questions)), source)
            return
        if not unicast:  # RFC 6762: one record goes to the group at most once a second
            now = time.monotonic()
            self.sent = {r: t for r, t in self.sent.items() if now - t < 1}
            replies = {r: d for r, d in replies.items() if r not in self.sent}
            self.sent.update(dict.fromkeys(replies, now))
            if not replies:
                return
        for answers, extra in self.pack(replies):
            self.send(message(answers, extra), source if unicast else (GROUP, PORT))

    @staticmethod
    def pack(replies, used=0, limit=1400):
        """Packets of (answers, details). An answer and its details stay together; a packet fits one network frame."""
        out, answers, extra, size = [], [], [], used
        for rec, details in replies.items():
            fresh = [d for d in details if d not in extra and d not in answers]
            if answers and size + len(rec) + sum(map(len, fresh)) > limit:
                out.append((answers, extra))
                answers, extra, size, fresh = [], [], used, details
            answers.append(rec)
            extra += fresh
            size += len(rec) + sum(map(len, fresh))
        return [*out, (answers, extra)]

    @staticmethod
    def no_flush(rec):
        end = dec_name(rec, 0)[1]
        rtype, rclass = struct.unpack("!HH", rec[end : end + 4])
        return rec[:end] + struct.pack("!HH", rtype, rclass & 0x7FFF) + rec[end + 4 :]

    def serve(self):
        while True:
            buf, source = self.rx.recvfrom(9000)
            try:
                self.answer(buf, source)
            except (ValueError, IndexError, struct.error):
                continue


# --- the loop --------------------------------------------------------------------------------------------------------
class Watch:
    """One room. It is announced for only after SILENT misses in a row and SETTLE seconds of being reachable."""

    SILENT, SETTLE, GONE, REREAD = 3, 180, 2, 60

    def __init__(self, ip, rincon, room):
        self.ip, self.rincon, self.room = ip, rincon, room
        self.since, self.away, self.misses, self.own, self.entries, self.read, self.error = None, 0, {}, {}, None, None, None

    def drop(self, responder, why):
        for service in SERVICES:
            if responder.withdraw((self.ip, service)):
                log("withdrawn", room=self.room, service=service, why=why)

    def check(self, responder, services, clock=time.monotonic):
        now = clock()
        if not reachable(self.ip):
            self.away += 1
            if self.away >= self.GONE:
                self.since, self.misses, self.own = None, {}, {}
                self.drop(responder, "speaker offline")
            return
        self.away, self.since = 0, now if self.since is None else self.since
        self.own = own_services(self.ip, services)
        for service in services:
            if service in self.own:
                self.misses[service] = 0
                if responder.withdraw((self.ip, service), self.own[service]):
                    log("withdrawn", room=self.room, service=service, why="speaker announces again")
            else:
                self.misses[service] = self.misses.get(service, 0) + 1
        silent = [s for s in services if self.misses.get(s, 0) >= self.SILENT]
        if not silent or now - self.since < self.SETTLE:
            return
        if self.read is None or now - self.read >= self.REREAD:
            self.read = now
            try:
                self.entries, self.error = build(self.ip, self.room, self.rincon, airplay_txt(self.ip)), None
            except (OSError, ValueError, KeyError, IndexError, AttributeError, plistlib.InvalidFileException) as err:
                if self.error != type(err).__name__:
                    self.error = type(err).__name__
                    log("speaker_unreadable", room=self.room, error=self.error)
        if self.entries is None:
            return
        host, entries = self.entries
        for service in silent:
            if responder.announce((self.ip, service), host, entries[service]):
                log("announced", room=self.room, service=service)


class House:
    """The rooms, read again every REFRESH seconds from any speaker that answers."""

    REFRESH, RESCAN = 60, 300

    def __init__(self, iface_ip, only=()):
        self.ip, self.only, self.watches, self.read, self.scanned = iface_ip, {o.casefold() for o in only}, {}, None, None

    def refresh(self, responder, clock=time.monotonic):
        now = clock()
        if self.read is not None and now - self.read < self.REFRESH:
            return
        rooms = None
        for ip in [w.ip for w in self.watches.values() if w.since is not None] + [None]:
            if ip is None:
                if self.scanned is not None and now - self.scanned < self.RESCAN:
                    return  # keep what is known; nobody answered
                self.scanned = now
            for candidate in [ip] if ip else scan(self.ip):
                try:
                    rooms = household(candidate)
                    break
                except (OSError, ValueError, KeyError, AttributeError):
                    continue
            if rooms:
                break
        if not rooms:
            log("no_speaker_found")
            return
        self.read = now
        if self.only:
            rooms = {k: r for k, r in rooms.items() if r.casefold() in self.only}
        for key in [k for k, w in self.watches.items() if rooms.get(k) != w.room]:
            self.watches.pop(key).drop(responder, "room moved, renamed or gone")
        for key in rooms.keys() - self.watches.keys():
            self.watches[key] = Watch(*key, rooms[key])
            log("room", room=rooms[key])


def metrics(house, responder, services):
    esc = lambda v: v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")  # noqa: E731
    out = {"reachable": [], "announces_itself": [], "announced_by_helper": []}
    for w in list(house.watches.values()):
        out["reachable"].append(f'{{room="{esc(w.room)}"}} {int(w.since is not None)}')
        for s in services if w.since is not None else ():
            tag = f'{{room="{esc(w.room)}",service="{s.split(".")[0].lstrip("_")}"}}'
            out["announces_itself"].append(f"{tag} {int(s in w.own)}")
            out["announced_by_helper"].append(f"{tag} {int((w.ip, s) in responder.active)}")
    lines = []
    for name, rows in out.items():
        lines += [f"# TYPE sonos_speaker_{name} gauge", *(f"sonos_speaker_{name}{r}" for r in rows)]
    lines += ["# TYPE sonos_announcer_answers_total counter", f"sonos_announcer_answers_total {responder.answered}"]
    return "\n".join(lines) + "\n"


def main():
    env = os.environ
    wanted = env.get("SERVICES", "airplay,raop,spotify-connect,sonos").split(",")
    services = [s for s in SERVICES if s.split(".")[0].lstrip("_") in wanted]
    Watch.SETTLE = int(env.get("SETTLE_SECONDS", Watch.SETTLE))
    interval, end = float(env.get("INTERVAL_SECONDS", "10")), time.monotonic() + float(env.get("RUN_SECONDS", "inf"))
    responder = Responder(env["INTERFACE_IP"])
    house = House(responder.ip, [r.strip() for r in env.get("ROOMS", "").split(",") if r.strip()])
    stop, state = threading.Event(), {"round": time.monotonic()}
    listener = threading.Thread(target=responder.serve, daemon=True)

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            fine = listener.is_alive() and time.monotonic() - state["round"] < 120
            if self.path == "/metrics":
                code, body = 200, metrics(house, responder, services).encode()
            else:
                code, body = (200, b"ok\n") if fine else (503, b"stale\n")
            self.send_response(code)
            self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    listener.start()
    if env.get("HTTP_PORT"):
        server = http.server.ThreadingHTTPServer(("", int(env["HTTP_PORT"])), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
    log("started", services=services, only=sorted(house.only))
    try:
        with ThreadPoolExecutor(16) as pool:
            while not stop.is_set() and time.monotonic() < end:
                house.refresh(responder)
                list(pool.map(lambda w: w.check(responder, services), list(house.watches.values())))
                state["round"] = time.monotonic()
                stop.wait(interval)
    finally:  # an error ends the process; the pod starts again. Either way nothing stays announced.
        for key in list(responder.active):
            responder.withdraw(key)
        log("stopped", answers=responder.answered)


if __name__ == "__main__":
    sys.exit(main())
