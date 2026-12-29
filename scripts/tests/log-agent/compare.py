#!/usr/bin/env python3
"""Run the cluster's Alloy config, and Promtail with its own, on made-up pod logs and
compare what each one pushes: labels, timestamps and lines (OP578).

Both agents run the config from this repository. Only the addresses and the log
directory are replaced, each replacement is counted, and everything else, the relabel
rules and every masking expression included, is what the cluster runs:

  - a fake Kubernetes API (list and watch of pods) feeds service discovery, so the label
    rules run on real discovery metadata;
  - a fake Loki decodes the pushes (snappy + protobuf), one path per agent;
  - the log files are in the CRI format, written before and while the agents run.

All names, tokens and lines are invented here. Python standard library only.

  compare.py --alloy BIN [--promtail BIN --promtail-config FILE] [--work DIR]

The Alloy config is read from the HelmRelease with `yq`. --promtail-config is the
`promtail.yaml` that the Promtail chart (6.17.1) renders from its last HelmRelease values,
in git history under kubernetes/main/apps/observability/promtail. Without
--promtail only the checks on Alloy's own output run (labels, masking, joined lines).
"""
import argparse
import collections
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

ROOT = Path(__file__).resolve().parents[3]
HELMRELEASE = ROOT / 'kubernetes/main/apps/observability/alloy/app/helmrelease.yaml'
NODE = 'node-a'
SECRET = 'S3cr3tValue0123456789abcdefABCDEF99'   # 35 characters, invented
LABELS = {'app', 'component', 'container', 'filename', 'instance', 'job', 'namespace',
          'node_name', 'pod', 'stream'}


# ---------------------------------------------------------------- fake Loki
def varint(b, i):
    n = s = 0
    while True:
        c = b[i]
        i += 1
        n |= (c & 127) << s
        s += 7
        if c < 128:
            return n, i


def snappy(b):
    size, i = varint(b, 0)
    out = bytearray()
    while i < len(b):
        tag = b[i]
        i += 1
        kind = tag & 3
        if kind == 0:
            n = tag >> 2
            if n > 59:
                extra = n - 59
                n = int.from_bytes(b[i:i + extra], 'little')
                i += extra
            out += b[i:i + n + 1]
            i += n + 1
            continue
        if kind == 1:
            n, off = ((tag >> 2) & 7) + 4, ((tag >> 5) << 8) | b[i]
            i += 1
        elif kind == 2:
            n, off = (tag >> 2) + 1, int.from_bytes(b[i:i + 2], 'little')
            i += 2
        else:
            n, off = (tag >> 2) + 1, int.from_bytes(b[i:i + 4], 'little')
            i += 4
        for _ in range(n):
            out.append(out[-off])
    assert len(out) == size
    return bytes(out)


def fields(b):
    i = 0
    while i < len(b):
        key, i = varint(b, i)
        if key & 7 == 0:
            v, i = varint(b, i)
        elif key & 7 == 2:
            n, i = varint(b, i)
            v, i = b[i:i + n], i + n
        elif key & 7 == 1:
            v, i = struct.unpack('<q', b[i:i + 8])[0], i + 8
        else:
            raise ValueError(key)
        yield key >> 3, v


def decode_push(body):
    """logproto.PushRequest -> (labels, ns timestamp, line, structured metadata)"""
    for f, stream in fields(snappy(body)):
        if f != 1:
            continue
        labels, entries = '', []
        for g, v in fields(stream):
            if g == 1:
                labels = v.decode()
            elif g == 2:
                entries.append(v)
        labels = tuple(sorted((k, json.loads(f'"{v}"')) for k, v in
                              re.findall(r'(\w+)="((?:[^"\\]|\\.)*)"', labels)))
        for e in entries:
            ts, line, meta = 0, '', []
            for g, v in fields(e):
                if g == 1:
                    t = dict(fields(v))
                    ts = t.get(1, 0) * 10**9 + t.get(2, 0)
                elif g == 2:
                    line = v.decode('utf-8', 'surrogateescape')
                elif g == 3:
                    meta.append(v)
            yield labels, ts, line, tuple(meta)


class Fake:
    """Fake Kubernetes API and fake Loki on one port."""

    def __init__(self):
        self.pods, self.rv, self.watchers = {}, 100, []
        self.pushed = collections.defaultdict(list)
        self.selectors = collections.Counter()
        self.lock = threading.Lock()
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def reply(self, code, body=b'', kind='application/json'):
                self.send_response(code)
                self.send_header('Content-Type', kind)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                entries = list(decode_push(body))
                with fake.lock:
                    fake.pushed[self.path.split('/')[1]] += entries
                self.reply(204)

            def do_GET(self):
                u = urllib.parse.urlparse(self.path)
                q = dict(urllib.parse.parse_qsl(u.query))
                if u.path != '/api/v1/pods':
                    return self.reply(404, b'{"kind":"Status","status":"Failure","code":404}')
                sel = q.get('fieldSelector', '')
                fake.selectors[sel] += 1
                keep = (lambda p: p['spec']['nodeName'] == sel.split('=')[1]) if sel else (lambda p: True)
                if q.get('sendInitialEvents') == 'true':
                    return self.reply(422, b'{"kind":"Status","apiVersion":"v1","status":"Failure",'
                                           b'"reason":"Invalid","code":422}')
                if q.get('watch') not in ('1', 'true'):
                    with fake.lock:
                        items = [p for p in fake.pods.values() if keep(p)]
                        rv = str(fake.rv)
                    return self.reply(200, json.dumps({'kind': 'PodList', 'apiVersion': 'v1', 'metadata':
                                      {'resourceVersion': rv}, 'items': items}).encode())
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Transfer-Encoding', 'chunked')
                self.end_headers()
                since, at = int(q.get('resourceVersion') or 0), 0
                try:
                    while True:
                        with fake.lock:
                            events, at = fake.watchers[at:], len(fake.watchers)
                        for rv, kind, pod in events:
                            if rv > since and keep(pod):
                                d = json.dumps({'type': kind, 'object': pod}).encode() + b'\n'
                                self.wfile.write(b'%x\r\n%s\r\n' % (len(d), d))
                        self.wfile.flush()
                        time.sleep(0.2)
                except OSError:
                    self.close_connection = True

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self.server = Server(('127.0.0.1', 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def event(self, kind, pod):
        with self.lock:
            self.rv += 1
            pod['metadata']['resourceVersion'] = str(self.rv)
            if kind == 'DELETED':
                self.pods.pop(pod['metadata']['name'], None)
            else:
                self.pods[pod['metadata']['name']] = pod
            self.watchers.append((self.rv, kind, pod))


# ---------------------------------------------------------------- fixtures
class Logs:
    """Writes CRI log files and keeps the timestamps strictly increasing."""

    def __init__(self, root):
        self.root, self.ns = Path(root), time.time_ns() - 60 * 10**9

    def path(self, pod, container):
        m = pod['metadata']
        uid = m.get('annotations', {}).get('kubernetes.io/config.hash', m['uid'])
        d = self.root / f'{m["namespace"]}_{m["name"]}_{uid}' / container
        d.mkdir(parents=True, exist_ok=True)
        return d / '0.log'

    def stamp(self):
        self.ns += 1_234_567
        s, n = divmod(self.ns, 10**9)
        return time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(s)) + f'.{n:09d}'.rstrip('0') + 'Z'

    def write(self, path, *lines):
        """(stream, flag, text) triples, or a str written as it is."""
        with open(path, 'a', encoding='utf-8') as f:
            for x in lines:
                f.write(x + '\n' if isinstance(x, str) else f'{self.stamp()} {x[0]} {x[1]} {x[2]}\n')


def pod(name, namespace, labels=None, containers=('app',), node=NODE, owner=None, init=(), mirror=None):
    n = abs(hash((name, namespace))) % 10**12
    meta = {'name': name, 'namespace': namespace, 'uid': f'00000000-0000-4000-8000-{n:012d}',
            'resourceVersion': '1', 'labels': labels or {}}
    if owner:
        meta['ownerReferences'] = [{'apiVersion': 'v1', 'kind': owner[0], 'name': owner[1], 'uid': 'x', 'controller': True}]
    if mirror:
        meta['annotations'] = {'kubernetes.io/config.hash': mirror}

    def spec(c):
        c, ports = c if isinstance(c, tuple) else (c, 0)
        return {'name': c, 'image': 'example/x:1',
                'ports': [{'containerPort': 8080 + i, 'name': f'p{i}', 'protocol': 'TCP'} for i in range(ports)]}
    return {'kind': 'Pod', 'apiVersion': 'v1', 'metadata': meta,
            'spec': {'nodeName': node, 'containers': [spec(c) for c in containers],
                     'initContainers': [spec(c) for c in init]},
            'status': {'phase': 'Running', 'podIP': '192.0.2.10', 'hostIP': '192.0.2.1',
                       'conditions': [{'type': 'Ready', 'status': 'True'}]}}


def access(host, path, referer=None):
    d = {'ClientAddr': '192.0.2.7:41000', 'DownstreamStatus': 200, 'RequestHost': host, 'RequestMethod': 'GET',
         'RequestPath': path, 'level': 'info', 'msg': '', 'time': '2026-01-01T00:00:00Z'}
    if referer:
        d['request_Referer'] = referer
    # Go's encoder: no spaces, and & written as \u0026. The RequestPath rules rely on both.
    return json.dumps(d, separators=(',', ':')).replace('&', '\\u0026')


# (host, path, referer): every one of these holds SECRET, and none may reach Loki.
MASKED = [
    ('any.example.org', f'/x?token={SECRET}&page=2', None),
    ('any.example.org', f'/x?page=2&X-Plex-Token={SECRET}', None),
    ('any.example.org', f'/x?client_secret={SECRET}', None),
    ('any.example.org', f'/x?user%5Bpassword%5D={SECRET}', None),
    ('any.example.org', f'/cb?code={SECRET}&state=keepme', None),
    ('any.example.org', f'/x?key={SECRET}', None),
    ('any.example.org', '/ok', f'https://any.example.org/x?api_key={SECRET}'),
    ('any.example.org', '/ok', f'https://user:{SECRET}@any.example.org/x'),
    ('any.example.org', f'/auth?rd=https%3A%2F%2Fa.example.org%2F%3Ftoken%3D{SECRET}', None),
    ('any.example.org', f'/api/webhook/{SECRET}', None),
    ('any.example.org', f'/dashboard/snapshot/{SECRET}', None),
    ('any.example.org', '/ok', f'https://ha.example.org/api/webhook/{SECRET}'),
    ('any.example.org', '/ok', f'https://immich.haynesops.com/share/{SECRET}'),
    ('any.example.org', '/ok', 'https://tautulli.haynesops.com/newsletter/0123456789abcdef0123'),
    ('immich.haynesnetwork.com', f'/share/{SECRET}', None),
    ('immich.haynesops.com', f'/api/x?slug={SECRET}', None),
    ('kavita.haynesnetwork.com', f'/api/opds/{SECRET}/series', None),
    ('cigars.haynesnetwork.com', f'/api/photo-drops/{SECRET}', None),
    ('www.sigoalumni.org', f'/invite/{SECRET}', None),
    ('paperless.haynesops.com', f'/accounts/password/reset/key/{SECRET}/', None),
    ('audiobookshelf.haynesnetwork.com', f'/audiobookshelf/public/share/{SECRET}', None),
    ('ai.haynesnetwork.com', f'/api/v1/chats/share/{SECRET}', None),
    ('wiki.sigoalumni.org', f'/s/{SECRET}', None),
    ('overseerr.haynesnetwork.com', f'/api/v1/auth/reset-password/{SECRET}', None),
    ('tautulli.haynesops.com', '/newsletter/0123456789abcdef0123', None),
    ('tautulli.haynesops.com', f'/newsletter/image?key={SECRET}', None),
]
UNMASKED = [
    ('any.example.org', '/library?ratingKey=12345&X-Plex-Client-Identifier=abc', None),
    ('any.example.org', '/share/not-immich', None),
    ('tautulli.haynesops.com', '/newsletter/image/banner.png', None),
]


def fixtures(logs):
    """The pods and the log lines that exist before the agents start."""
    app = 'app.kubernetes.io/'
    pods = {
        'plain': pod('web-7d9f8b6c5d-abcde', 'apps', {app + 'name': 'web'}, owner=('ReplicaSet', 'web-7d9f8b6c5d')),
        'full': pod('api-0', 'apps', {app + 'name': 'api', app + 'instance': 'api-main', app + 'component': 'server'},
                    [('app', 3), 'sidecar'], owner=('StatefulSet', 'api'), init=('migrate',)),
        'oldlabels': pod('old-1', 'legacy', {'app': 'old', 'instance': 'i1', 'component': 'c1'}),
        'owneronly': pod('job-28912345-x7k2p', 'batch', {}, owner=('Job', 'job-28912345')),
        'deploy': pod('svc-5c9d8f7b64-zzzzz', 'batch', {}, owner=('ReplicaSet', 'svc-5c9d8f7b64')),
        'bare': pod('naked', 'batch'),
        'static': pod('kube-scheduler-node-a', 'kube-system', {'component': 'kube-scheduler', 'tier': 'control-plane'},
                      ['kube-scheduler'], owner=('Node', NODE), mirror='0123456789abcdef0123456789abcdef'),
        'traefik': pod('traefik-external-abcde', 'network', {app + 'name': 'traefik', app + 'instance': 'traefik-external-network'},
                       ['traefik-external'], owner=('DaemonSet', 'traefik-external')),
        'other': pod('other-1', 'apps', {app + 'name': 'other'}, node='node-b'),
    }
    w = logs.write
    p = logs.path(pods['plain'], 'app')
    w(p, ('stdout', 'F', 'plain line'), ('stderr', 'F', 'warning: on stderr'),
      ('stdout', 'F', 'Traceback (most recent call last):'), ('stdout', 'F', '  File "x.py", line 1, in <module>'),
      ('stdout', 'F', '\tat com.example.Main(Main.java:1)'), ('stdout', 'F', ''), ('stdout', 'F', '   padded   '),
      ('stdout', 'F', 'unicode \u00e9\u4e16\u754c \U0001f600'), ('stdout', 'F', 'a "quoted" \\ backslash'),
      ('stdout', 'F', json.dumps({'level': 'error', 'msg': 'json', 'n': {'a': [1, 2]}})),
      ('stdout', 'F', f'GET /x?token={SECRET} not a traefik pod, so it stays'))
    p = logs.path(pods['full'], 'app')
    w(p, ('stdout', 'P', 'part one, '), ('stderr', 'F', 'stderr in between'), ('stdout', 'P', 'part two, '),
      ('stdout', 'F', 'the end'), ('stdout', 'P', 'A' * 16384), ('stdout', 'P', 'B' * 16384), ('stdout', 'F', 'C' * 100),
      ('stderr', 'P', 'err one '), ('stdout', 'P', 'out one '), ('stderr', 'F', 'err two'), ('stdout', 'F', 'out two'),
      ('stdout', 'P', 'json split {"a":'), ('stdout', 'F', '1}'))
    w(p, 'not a CRI line at all', ('stdout', 'F', 'after the broken line'))
    w(logs.path(pods['full'], 'sidecar'), *[('stdout', 'F', f'sidecar {i}') for i in range(2000)])
    w(logs.path(pods['full'], 'migrate'), ('stdout', 'F', 'init container line'))
    for k in ('oldlabels', 'owneronly', 'deploy', 'bare'):
        w(logs.path(pods[k], 'app'), ('stdout', 'F', f'line of {k}'))
    w(logs.path(pods['static'], 'kube-scheduler'), ('stderr', 'F', 'I0101 static pod line'))
    w(logs.path(pods['traefik'], 'traefik-external'),
      *[('stdout', 'F', access(*x)) for x in MASKED + UNMASKED], ('stdout', 'F', 'plain traefik start line'))
    w(logs.path(pods['other'], 'app'), ('stdout', 'F', 'other node, must not be shipped'))
    return pods


# ---------------------------------------------------------------- agents
def swap(text, old, new, count):
    assert text.count(old) == count, f'{old!r}: expected {count}, found {text.count(old)}'
    return text.replace(old, new)


def alloy_config(work, fake, legacy):
    text = subprocess.run(['yq', '.spec.values.configMaps.config.data["config.alloy"]', str(HELMRELEASE)],
                          capture_output=True, text=True, check=True).stdout
    text = swap(text, 'http://loki-headless.observability.svc.cluster.local:3100/', f'http://127.0.0.1:{fake.port}/alloy/', 1)
    text = swap(text, '"/var/log/pods/', f'"{work}/pods/', 2)
    text = swap(text, 'role = "pod"\n\n', f'role = "pod"\n  api_server = "http://127.0.0.1:{fake.port}"\n\n', 1)
    if 'legacy_positions_file' in text:
        text = swap(text, '"/run/promtail/positions.yaml"', json.dumps(str(legacy)), 1)
    (work / 'config.alloy').write_text(text)


def promtail_config(work, fake, source):
    text = Path(source).read_text()
    text = swap(text, 'http://loki-headless.observability.svc.cluster.local:3100/', f'http://127.0.0.1:{fake.port}/promtail/', 1)
    text = swap(text, '/var/log/pods/', f'{work}/pods/', 2)
    text = swap(text, '/run/promtail/positions.yaml', f'{work}/promtail-positions.yaml', 1)
    text = swap(text, '- role: pod', f'- role: pod\n        api_server: http://127.0.0.1:{fake.port}', 1)
    text = swap(text, 'http_listen_port: 3101', 'http_listen_port: 0\n  grpc_listen_port: 0', 1)
    (work / 'promtail.yaml').write_text(text)


def start(work, name, cmd):
    env = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'NODE_NAME': NODE, 'HOSTNAME': NODE, 'GOMAXPROCS': '2'}
    return subprocess.Popen(['nice', '-n', '19', *cmd], cwd='/', env=env,
                            stdout=open(work / f'{name}.out', 'ab'), stderr=subprocess.STDOUT)


def start_alloy(args, work):
    with socket.socket() as s:   # Alloy does not take port 0
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    return start(work, 'alloy', [args.alloy, 'run', str(work / 'config.alloy'), f'--storage.path={work}/alloy-data',
                                 f'--server.http.listen-addr=127.0.0.1:{port}', '--server.http.enable-pprof=false',
                                 '--server.http.disable-support-bundle', '--disable-reporting'])


def start_promtail(args, work):
    return start(work, 'promtail', [args.promtail, f'-config.file={work}/promtail.yaml'])


def stop(p):
    p.send_signal(signal.SIGTERM)
    p.wait(40)


def settle(fake, names, quiet=6, limit=60):
    """Wait until every agent has pushed something and none has pushed for `quiet` seconds."""
    last, since, end = None, time.time(), time.time() + limit
    while time.time() < end:
        now = {n: len(fake.pushed[n]) for n in names}
        if now != last:
            last, since = now, time.time()
        if all(now.values()) and time.time() - since > quiet:
            return
        time.sleep(0.3)
    raise SystemExit(f'agents did not settle: {last}')


def plain(entries):
    """Undo the comparison phase's label names, so both agents can be held side by side."""
    out = []
    for labels, ts, line, meta in entries:
        d = dict(labels)
        if d.get('agent') == 'alloy':
            d.pop('agent')
            assert all(k.startswith('alloy_') for k in d), d
            d = {k[len('alloy_'):]: v for k, v in d.items()}
        out.append((tuple(sorted(d.items())), ts, line, meta))
    return out


def take_over(args, work, check):
    """Alloy's first start on a node where Promtail has been running: it must go on from
    Promtail's read positions and not send the older lines again."""
    work.mkdir()
    fake, logs = Fake(), Logs(work / 'pods')
    old = pod('old-1', 'apps', {'app': 'old'})
    fake.pods['old-1'] = old
    file = logs.path(old, 'app')
    logs.write(file, *[('stdout', 'F', f'before {i}') for i in range(500)])
    promtail_config(work, fake, args.promtail_config)
    alloy_config(work, fake, work / 'promtail-positions.yaml')
    procs = [start_promtail(args, work)]
    try:
        settle(fake, ['promtail'], quiet=2)
        # Promtail notes a position every 10 s and writes the file every 10 s, so it can be
        # 20 s behind. Wait for the final one.
        end = time.time() + 45
        saved = work / 'promtail-positions.yaml'
        while not saved.exists() or f': "{file.stat().st_size}"' not in saved.read_text():
            assert time.time() < end, 'Promtail did not save its position'
            time.sleep(0.5)
        procs.append(start_alloy(args, work))
        time.sleep(5)
        new = pod('new-1', 'apps', {'app': 'new'})
        logs.write(logs.path(new, 'app'), ('stdout', 'F', 'new pod, first line'))
        fake.event('ADDED', new)
        logs.write(file, *[('stdout', 'F', f'after {i}') for i in range(20)])
        settle(fake, ['promtail', 'alloy'], quiet=14, limit=90)
    finally:
        for p in procs:
            stop(p)
    lines = [l for _, _, l, _ in fake.pushed['alloy']]
    check(not [l for l in lines if l.startswith('before')], "take-over: nothing Promtail had read is sent again")
    check(sorted(lines) == sorted([f'after {i}' for i in range(20)] + ['new pod, first line']),
          'take-over: every later line is sent, and a new pod from its first line')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--alloy', required=True)
    ap.add_argument('--promtail')
    ap.add_argument('--promtail-config')
    ap.add_argument('--work')
    args = ap.parse_args()
    base = Path(tempfile.mkdtemp(prefix='log-agent-', dir=args.work))
    procs, failed, done = [], [], False

    def check(ok, what):
        print(('ok    ' if ok else 'FAIL  ') + what)
        if not ok:
            failed.append(what)

    try:
        fake, logs = Fake(), Logs(base / 'pods')
        pods = fixtures(logs)
        for p in pods.values():
            fake.pods[p['metadata']['name']] = p
        alloy_config(base, fake, base / 'promtail-positions.yaml')
        names = ['alloy']
        if args.promtail:
            names = ['promtail', 'alloy']
            promtail_config(base, fake, args.promtail_config)

        # 1. Both agents from nothing, on the same files. Alloy's legacy file does not exist yet.
        procs = [start_alloy(args, base)] + ([start_promtail(args, base)] if args.promtail else [])
        settle(fake, names)
        # 2. While they run: appended lines, a rotation, a new pod, a pod that goes away.
        web = logs.path(pods['plain'], 'app')
        logs.write(web, *[('stdout', 'F', f'live {i}') for i in range(50)], ('stdout', 'F', 'last line before the rotation'))
        web.rename(web.with_name('0.log.20260101-000000'))
        logs.write(web, ('stdout', 'F', 'first line after the rotation'))
        late = pod('late-1', 'apps', {'app': 'late'})
        logs.write(logs.path(late, 'app'), ('stdout', 'F', 'first line of a new pod'))
        fake.event('ADDED', late)
        settle(fake, names, quiet=14, limit=90)
        logs.write(logs.path(late, 'app'), ('stdout', 'F', 'last line of the new pod'))
        settle(fake, names)
        fake.event('DELETED', late)
        # 3. Stop both, log on, start both again: read positions must hold.
        for p in procs:
            stop(p)
        logs.write(web, ('stdout', 'F', 'written while the agents were down'))
        procs = [start_alloy(args, base)] + ([start_promtail(args, base)] if args.promtail else [])
        settle(fake, names, quiet=14, limit=90)
        for p in procs:
            stop(p)
        procs = []

        got = {n: plain(fake.pushed[n]) for n in names}
        a = got['alloy']
        lines = collections.Counter(l for _, _, l, _ in a)
        check(set(fake.selectors) == {f'spec.nodeName={NODE}'}, 'discovery asks the API only for the pods of its own node')
        check(not any('other node' in l for l in lines), 'no line of another node')
        check({k for ls, _, _, _ in a for k, _ in ls} == LABELS, f'label names are {sorted(LABELS)}')
        check(all(not m for _, _, _, m in a), 'no structured metadata added by the agent')
        leaks = [l for ls, _, l, _ in a if dict(ls)['namespace'] == 'network' and (SECRET in l or '0123456789abcdef0123' in l)]
        check(not leaks, f'no invented credential in the traefik stream ({len(MASKED)} masked shapes)')
        check(sum('REDACTED' in l for ls, _, l, _ in a if dict(ls)['namespace'] == 'network') == len(MASKED),
              'each masked shape shows REDACTED once per line')
        check(all(lines[access(*x)] == 1 for x in UNMASKED), 'lines without a credential are unchanged')
        check(lines['part one, part two, the end'] == 1 and lines['A' * 16384 + 'B' * 16384 + 'C' * 100] == 1
              and lines['err one err two'] == 1 and lines['out one out two'] == 1, 'partial lines are joined per stream')
        for l in ('last line before the rotation', 'first line after the rotation', 'first line of a new pod',
                  'last line of the new pod', 'written while the agents were down', 'init container line'):
            check(lines[l] == 1, f'exactly once: {l}')
        check(max(collections.Counter((ls, ts, l) for ls, ts, l, _ in a).values()) == 1, 'nothing sent twice')
        if args.promtail:
            # A line that is not CRI has no timestamp of its own; the agent stamps it.
            def key(e):
                return (e[0], None if e[2] == 'not a CRI line at all' else e[1], e[2], e[3])
            pa, pp = collections.Counter(map(key, a)), collections.Counter(map(key, got['promtail']))
            print(f'      entries: alloy {sum(pa.values())}, promtail {sum(pp.values())}; '
                  f'streams: alloy {len({k[0] for k in pa})}, promtail {len({k[0] for k in pp})}')
            check({k[0] for k in pa} == {k[0] for k in pp}, 'same streams (label sets) as Promtail')
            diff = list((pa - pp).items()) + list((pp - pa).items())
            check(not diff, 'same entries as Promtail: labels, timestamps, lines')
            for (ls, ts, l, _), n in diff[:10]:
                side = 'alloy' if pa[(ls, ts, l, _)] > pp[(ls, ts, l, _)] else 'promtail'
                print(f'        only {side} x{n}: {dict(ls)["pod"]} {ts} {l[:100]!r}')
            if 'legacy_positions_file' in (base / 'config.alloy').read_text():
                take_over(args, base / 'take-over', check)
        done = not failed
    finally:
        for p in procs:
            p.kill()
        if done:
            shutil.rmtree(base)
        else:
            print(f'kept {base} for a look')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
