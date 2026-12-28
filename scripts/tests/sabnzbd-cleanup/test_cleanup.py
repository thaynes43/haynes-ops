"""Run the real SABnzbd cleanup scripts against a curl double; never call SABnzbd.

Each CronJob's script is cut from its YAML and run with `/bin/sh -c`, as its pod
runs it. A stub curl first on PATH records every URL and answers from canned
replies, so a delete is only ever a line in a log. Replies are built with
Python's json.dumps, the serializer SABnzbd 5.2.0 calls, and with compact
separators, the shape SABnzbd 5.1.3 sent through orjson.

SABNZBD_CLEANUP_SHELL picks another shell, for example
"/path/ld-musl-x86_64.so.1 /path/busybox sh". SABNZBD_CLEANUP_IN_IMAGE=1 runs
every case in the CronJob's own image with docker, offline, as uid 65534.
SABNZBD_CLEANUP_REQUIRE_YAML=1 fails unless PyYAML can cross-check the cut.

Both files ship DRY_RUN "1" (OP1540: listing only until a separate yes to
delete). A case runs with the shipped env unless it sets DRY_RUN itself; the
delete cases set DRY_RUN "0".
"""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
APP = 'kubernetes/main/apps/downloads/sabnzbd'
KEY = 'test-api-key'
IN_IMAGE = os.environ.get('SABNZBD_CLEANUP_IN_IMAGE') == '1'
SHELL = shlex.split(os.environ.get('SABNZBD_CLEANUP_SHELL', '/bin/sh'))
IMAGE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

# What each file must point at, so one instance's job can never guard or clean the other's.
INSTANCES = {
    'main': dict(file=f'{APP}/app/cleanup-cronjob.yaml', name='sabnzbd-scratch-cleanup',
                 secret='sabnzbd-secret',
                 base='http://sabnzbd.downloads.svc.cluster.local:8080/api',
                 folder='/data/cephfs-hdd/data/usenet/incomplete-k8s/sabnzbd-main'),
    'fast': dict(file=f'{APP}/fast/cleanup-cronjob.yaml', name='sabnzbd-fast-scratch-cleanup',
                 secret='sabnzbd-fast-secret',
                 base='http://sabnzbd-fast.downloads.svc.cluster.local:8080/api',
                 folder='/data/cephfs-hdd/data/usenet/incomplete-k8s/sabnzbd-fast'),
}

# The get_config replies of the failed 2026-12-27 jobs, copied from their pod logs.
LIVE_520 = {
    'main': '{"config": {"misc": {"download_dir": "/data/cephfs-hdd/data/usenet/incomplete-k8s/sabnzbd-main"}}}',
    'fast': '{"config": {"misc": {"download_dir": "/data/cephfs-hdd/data/usenet/incomplete-k8s/sabnzbd-fast"}}}',
}

STUB = r'''#!/bin/sh
# curl double: log the URL, answer from a canned reply, never touch a network.
log="$SAB_STUB_DIR/calls"
if [ "$#" -ne 2 ] || [ "$1" != "-fsS" ]; then
  printf 'BADARGS %s\n' "$*" >> "$log"
  exit 2
fi
printf '%s\n' "$2" >> "$log"
case "$2" in
  *"?mode=get_config&"*) key=get_config ;;
  *"?mode=history&name=delete&"*) key=purge ;;
  *"?mode=history&"*) key=history ;;
  *"?mode=fullstatus&"*) key=fullstatus ;;
  *"?mode=status&name=delete_all_orphan&"*) key=sweep ;;
  *) exit 3 ;;
esac
if [ -e "$SAB_STUB_DIR/$key.fail" ]; then
  echo "curl: (22) The requested URL returned error: 403" >&2
  exit 22
fi
cat "$SAB_STUB_DIR/$key.reply"
'''


def spaced(obj):
    return json.dumps(obj)


def compact(obj):
    return json.dumps(obj, separators=(',', ':'))


def config(path):
    return {'config': {'misc': {'download_dir': path}}}


HISTORY = {'history': {'total_size': '1.2 T', 'noofslots': 37, 'ppslots': 0,
                       'slots': [{'name': 'Some.Failed.Job', 'status': 'Failed'}],
                       'last_history_update': 9, 'version': '5.2.0'}}
FULLSTATUS = {'status': {'paused': False, 'folders': ['Orphan.One', 'Orphan Two'], 'servers': []}}
OK = {'status': True}


def unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
        return value[1:-1]
    return value


def load(instance):
    """Cut the script, env, image and names out of one CronJob file."""
    text = (ROOT / INSTANCES[instance]['file']).read_text()
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.strip() == '- -c' and lines[i - 1].strip() == '- /bin/sh' and lines[i + 1].strip() == '- |':
            start = i + 2
            break
    else:
        raise AssertionError('no "/bin/sh -c |" block')
    indent = len(lines[start]) - len(lines[start].lstrip(' '))
    body = []
    for line in lines[start:]:
        if line.strip() and len(line) - len(line.lstrip(' ')) < indent:
            break
        body.append(line[indent:])
    while body and not body[-1].strip():
        body.pop()
    script = '\n'.join(body) + '\n'
    env = {}
    for i, line in enumerate(lines[:-1]):
        name = re.fullmatch(r'\s*- name: (\S+)', line)
        value = re.fullmatch(r'\s*value: (.*)', lines[i + 1])
        if name and value:
            env[name.group(1)] = unquote(value.group(1))
    job = dict(
        text=text, script=script, env=env,
        image=re.search(r'^\s*image: (\S+)\s*$', text, re.M).group(1),
        name=re.search(r'^metadata:\n  name: (\S+)$', text, re.M).group(1),
        secret=re.search(r'secretKeyRef:\n\s*name: (\S+)\n\s*key: SABNZBD__API_KEY$', text, re.M).group(1),
        base=re.search(r'^base="([^"]+)"$', script, re.M).group(1),
    )
    try:
        import yaml  # cross-check of the cut above; CI requires it
    except ImportError:
        if os.environ.get('SABNZBD_CLEANUP_REQUIRE_YAML') == '1':
            raise
        return job
    container = yaml.safe_load(text)['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]
    assert container['command'][:2] == ['/bin/sh', '-c'] and container['command'][2] == script
    assert container['image'] == job['image']
    assert {e['name']: e['value'] for e in container['env'] if 'value' in e} == env
    return job


JOBS = {instance: load(instance) for instance in INSTANCES}


def urls(job):
    base = job['base']
    return dict(
        get_config=f'{base}?mode=get_config&section=misc&keyword=download_dir&apikey={KEY}&output=json',
        history=f'{base}?mode=history&failed_only=1&limit=1&apikey={KEY}&output=json',
        fullstatus=f'{base}?mode=fullstatus&skip_dashboard=1&apikey={KEY}&output=json',
        purge=f'{base}?mode=history&name=delete&value=failed&del_files=1&apikey={KEY}&output=json',
        sweep=f'{base}?mode=status&name=delete_all_orphan&apikey={KEY}&output=json',
    )


def run_job(job, replies, env=None, fail=()):
    """Run the job's script once with its shipped env and any overrides.

    replies: key -> body; env values of None are unset."""
    with tempfile.TemporaryDirectory() as d:
        d = Path(d)
        d.chmod(0o755)
        (d / 'bin').mkdir(mode=0o755)
        (d / 'bin' / 'curl').write_text(STUB)
        (d / 'bin' / 'curl').chmod(0o755)
        (d / 'calls').touch()
        (d / 'calls').chmod(0o666)
        for key, body in replies.items():
            (d / f'{key}.reply').write_text(body)
            (d / f'{key}.reply').chmod(0o644)
        for key in fail:
            (d / f'{key}.fail').touch(mode=0o644)
        values = dict(APIKEY=KEY, EXPECTED_DOWNLOAD_DIR=job['env']['EXPECTED_DOWNLOAD_DIR'],
                      DRY_RUN=job['env']['DRY_RUN'], SAB_STUB_DIR=str(d))
        values.update(env or {})
        values = {k: v for k, v in values.items() if v is not None}
        if IN_IMAGE:
            command = ['docker', 'run', '--rm', '--network', 'none', '--read-only',
                       '--user', '65534:65534', '--cap-drop', 'ALL',
                       '--security-opt', 'no-new-privileges', '--cpus', '0.25',
                       '--memory', '64m', '--memory-swap', '64m', '--pids-limit', '64', '-v', f'{d}:{d}',
                       '--entrypoint', '/bin/sh', '-e', f'PATH={d}/bin:{IMAGE_PATH}']
            for k, v in values.items():
                command += ['-e', f'{k}={v}']
            command += [job['image'], '-c', job['script']]
            environment = {k: os.environ[k] for k in ('PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG')
                           if k in os.environ}
        else:
            command = SHELL + ['-c', job['script']]
            environment = dict(values, PATH=f"{d}/bin:{os.environ['PATH']}")
        result = subprocess.run(command, env=environment, text=True, capture_output=True,
                                timeout=60 if IN_IMAGE else 10)
        return result, (d / 'calls').read_text().splitlines()


def refusals(path, other):
    """get_config replies the guard must refuse for an instance whose folder is path."""
    parent = path.rsplit('/', 1)[0]
    shapes = {
        'the other instance folder': config(other),
        'a suffix': config(path + '-old'),
        'a trailing slash': config(path + '/'),
        'a subfolder': config(path + '/sub'),
        'a prefix': config('/mnt' + path),
        'a leading space': config(' ' + path),
        'a trailing space': config(path + ' '),
        'the parent folder': config(parent),
        'the root folder': config('/'),
        'an empty value': config(''),
        'other case': config(path.upper()),
        'a list value': config([path]),
        'another key': {'config': {'misc': {'complete_dir': path}}},
        'another section': {'config': {'servers': {'download_dir': path}}},
        'a nested duplicate key': {'config': {'misc': {'download_dir': other, 'x': {'download_dir': path}}}},
        'an extra key': {'config': {'misc': {'download_dir': path, 'complete_dir': path}}},
        'an empty config': {'config': {}},
        'an error': {'status': False, 'error': 'API Key Incorrect'},
        'an error quoting the path': {'status': False, 'error': f'"download_dir": "{path}"'},
        'a list reply': [config(path)],
    }
    cases = {}
    for label, shape in shapes.items():
        cases[f'{label}, spaced'] = spaced(shape)
        cases[f'{label}, compact'] = compact(shape)
    cases.update({
        'an empty reply': '',
        'a plain-text reply': 'API Key Incorrect',
        'an HTML page': '<html><body>Access denied</body></html>',
        'mixed spacing': '{"config":{"misc":{"download_dir": "%s"}}}' % path,
        'indented JSON': json.dumps(config(path), indent=2),
        'the reply twice': spaced(config(path)) * 2,
        'another reply first': compact(config(other)) + compact(config(path)),
        'text before': 'x' + spaced(config(path)),
        'text after': spaced(config(path)) + ' x',
    })
    return cases


class StaticTests(unittest.TestCase):
    def test_each_file_points_at_its_own_instance(self):
        for instance, want in INSTANCES.items():
            with self.subTest(instance=instance):
                job = JOBS[instance]
                self.assertEqual(job['name'], want['name'])
                self.assertEqual(job['secret'], want['secret'])
                self.assertEqual(job['base'], want['base'])
                self.assertEqual(job['env']['EXPECTED_DOWNLOAD_DIR'], want['folder'])
                self.assertIn(f'create job {want["name"]}-dry \\\n', job['text'])
                self.assertIn(f'--from=cronjob/{want["name"]} --dry-run=client', job['text'])
                self.assertIn('kustomize.toolkit.fluxcd.io/substitute: disabled', job['text'])

    def test_both_scripts_are_identical_but_for_the_base_url(self):
        main, fast = JOBS['main'], JOBS['fast']
        self.assertEqual(main['script'].replace(main['base'], 'BASE'),
                         fast['script'].replace(fast['base'], 'BASE'))
        self.assertEqual(main['image'], fast['image'])


class ShippedTests(unittest.TestCase):
    """OP1540: both CronJobs ship listing only. The scheduled run must delete nothing
    and end Complete (exit 0) whenever both lists can be read, even an empty one."""

    def test_both_files_ship_dry_run_1(self):
        for job in JOBS.values():
            with self.subTest(job=job['name']):
                self.assertEqual(job['env']['DRY_RUN'], '1')
                self.assertIn('# Listing only: the nightly run deletes nothing until OP1540\n', job['text'])

    def test_scheduled_run_lists_and_completes(self):
        empty_history = {'history': {'total_size': '0 B', 'noofslots': 0, 'ppslots': 0, 'slots': [],
                                     'last_history_update': 1, 'version': '5.2.0'}}
        empty_status = {'status': {'paused': False, 'folders': [], 'servers': []}}
        for instance, job in JOBS.items():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            u = urls(job)
            cases = {
                'live 5.2.0 reply, lists with entries': (LIVE_520[instance], spaced(HISTORY), spaced(FULLSTATUS)),
                '5.1.3 compact, lists with entries': (compact(config(path)), compact(HISTORY), compact(FULLSTATUS)),
                'both lists empty, spaced': (spaced(config(path)), spaced(empty_history), spaced(empty_status)),
                'both lists empty, compact': (compact(config(path)), compact(empty_history), compact(empty_status)),
                'no orphans only': (spaced(config(path)), spaced(HISTORY), spaced(empty_status)),
                'no failed entries only': (spaced(config(path)), spaced(empty_history), spaced(FULLSTATUS)),
            }
            for label, (cfg, history, fullstatus) in cases.items():
                with self.subTest(instance=instance, case=label):
                    replies = dict(get_config=cfg, history=history, fullstatus=fullstatus,
                                   purge=spaced(OK), sweep=spaced(OK))
                    result, calls = run_job(job, replies)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(calls, [u['get_config'], u['history'], u['fullstatus']])
                    self.assertIn('DRY_RUN: nothing deleted.', result.stdout)
                    self.assertRegex(result.stdout, r'"noofslots": ?[0-9]+\n')
                    self.assertRegex(result.stdout, r'"folders": ?\[[^]]*\]\n')
                    self.assertEqual(result.stderr, '')

    def test_scheduled_run_refusal_deletes_nothing(self):
        for instance, job in JOBS.items():
            other = JOBS['fast' if instance == 'main' else 'main']['env']['EXPECTED_DOWNLOAD_DIR']
            with self.subTest(instance=instance):
                result, calls = run_job(job, dict(get_config=spaced(config(other)), purge=spaced(OK),
                                                  sweep=spaced(OK)))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [urls(job)['get_config']])


class GuardTests(unittest.TestCase):
    def assert_deleted(self, job, result, calls):
        u = urls(job)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, [u['get_config'], u['purge'], u['sweep']])

    def assert_refused(self, job, result, calls):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(calls, [urls(job)['get_config']])

    def test_compact_and_spaced_replies_delete_exactly_twice(self):
        for instance, job in JOBS.items():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            replies = {'5.1.3 compact': compact(config(path)), '5.2.0 spaced': spaced(config(path)),
                       '5.2.0 live log': LIVE_520[instance]}
            for label, reply in replies.items():
                with self.subTest(instance=instance, reply=label):
                    result, calls = run_job(job, dict(get_config=reply, purge=spaced(OK), sweep=spaced(OK)),
                                            env=dict(DRY_RUN='0'))
                    self.assert_deleted(job, result, calls)
                    self.assertIn(reply + '\n', result.stdout)
                    self.assertIn('sweep orphaned incomplete folders:', result.stdout)

    def test_any_other_reply_deletes_nothing(self):
        for instance, job in JOBS.items():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            other = JOBS['fast' if instance == 'main' else 'main']['env']['EXPECTED_DOWNLOAD_DIR']
            for label, reply in refusals(path, other).items():
                with self.subTest(instance=instance, reply=label):
                    result, calls = run_job(job, dict(get_config=reply), env=dict(DRY_RUN='0'))
                    self.assert_refused(job, result, calls)
                    self.assertIn('deleting nothing', result.stderr)

    def test_dry_run_checks_the_folder_first(self):
        for instance, job in JOBS.items():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            other = JOBS['fast' if instance == 'main' else 'main']['env']['EXPECTED_DOWNLOAD_DIR']
            for reply in (spaced(config(other)), compact(config(path + '/sub')), ''):
                with self.subTest(instance=instance, reply=reply):
                    result, calls = run_job(job, dict(get_config=reply, history=spaced(HISTORY),
                                                      fullstatus=spaced(FULLSTATUS)),
                                            env=dict(DRY_RUN='1'))
                    self.assert_refused(job, result, calls)

    def test_failed_config_call_deletes_nothing(self):
        for job in JOBS.values():
            with self.subTest(job=job['name']):
                result, calls = run_job(job, {}, env=dict(DRY_RUN='0'), fail=('get_config',))
                self.assert_refused(job, result, calls)
                self.assertIn('curl: (22)', result.stderr)

    def test_expected_folder_must_be_a_plain_absolute_path(self):
        # Each reply is what SAB would send if download_dir were set that way, so only
        # the up-front check stands between these values and a delete.
        for job in JOBS.values():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            parent = path.rsplit('/', 1)[0]
            cases = [(v, v or '') for v in (
                '', 'relative/folder', '/', None, parent + '/*', path[:-1] + '?',
                parent + '/sabnzbd-[a-z]*', path + '"', path + ' x', parent + '//sabnzbd-main',
                path + '/', path + '/.', path + '/..', parent + '/./x', parent + '/../x')]
            # A JSON escape written into the expected value would match another folder.
            cases += [(path + '\\\\', path + '\\'), (path + '\\u00e9', path + '\u00e9'),
                      (path + '\u00e9', path + '\u00e9')]
            for expected, configured in cases:
                with self.subTest(job=job['name'], expected=expected):
                    replies = dict(get_config=spaced(config(configured)), purge=spaced(OK), sweep=spaced(OK))
                    result, calls = run_job(job, replies, env=dict(EXPECTED_DOWNLOAD_DIR=expected, DRY_RUN='0'))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(calls, [])
                    self.assertIn('EXPECTED_DOWNLOAD_DIR', result.stderr)

    def test_failed_purge_stops_before_the_sweep(self):
        for job in JOBS.values():
            with self.subTest(job=job['name']):
                path = job['env']['EXPECTED_DOWNLOAD_DIR']
                result, calls = run_job(job, dict(get_config=spaced(config(path))), env=dict(DRY_RUN='0'), fail=('purge',))
                u = urls(job)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [u['get_config'], u['purge']])
                self.assertIn('curl: (22)', result.stderr)


class DryRunTests(unittest.TestCase):
    def test_dry_run_lists_both_spacings_and_deletes_nothing(self):
        for job in JOBS.values():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            u = urls(job)
            for label, dump in (('compact', compact), ('spaced', spaced)):
                for dry_run in ('1', 'yes', ''):
                    with self.subTest(job=job['name'], spacing=label, dry_run=dry_run):
                        replies = dict(get_config=dump(config(path)), history=dump(HISTORY),
                                       fullstatus=dump(FULLSTATUS))
                        result, calls = run_job(job, replies, env=dict(DRY_RUN=dry_run))
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(calls, [u['get_config'], u['history'], u['fullstatus']])
                        self.assertIn(dump({'noofslots': 37})[1:-1] + '\n', result.stdout)
                        self.assertIn(dump({'folders': FULLSTATUS['status']['folders']})[1:-1] + '\n',
                                      result.stdout)

    def test_dry_run_with_no_orphans(self):
        for job in JOBS.values():
            with self.subTest(job=job['name']):
                path = job['env']['EXPECTED_DOWNLOAD_DIR']
                replies = dict(get_config=spaced(config(path)), history=spaced(HISTORY),
                               fullstatus=spaced({'status': {'folders': []}}))
                result, calls = run_job(job, replies, env=dict(DRY_RUN='1'))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('"folders": []\n', result.stdout)
                self.assertEqual(len(calls), 3)

    def test_unreadable_list_fails_after_trying_both(self):
        for job in JOBS.values():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            u = urls(job)
            cases = {
                'no noofslots': (spaced({'history': False}), spaced(FULLSTATUS), 'Orphan Two'),
                'no folders': (spaced(HISTORY), spaced({'status': {'paused': False}}), '"noofslots": 37'),
            }
            for label, (history, fullstatus, shown) in cases.items():
                with self.subTest(job=job['name'], case=label):
                    replies = dict(get_config=spaced(config(path)), history=history, fullstatus=fullstatus)
                    result, calls = run_job(job, replies, env=dict(DRY_RUN='1'))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(calls, [u['get_config'], u['history'], u['fullstatus']])
                    self.assertIn(shown, result.stdout)
                    self.assertIn('could not be read', result.stderr)

    def test_failed_list_call_deletes_nothing(self):
        for job in JOBS.values():
            path = job['env']['EXPECTED_DOWNLOAD_DIR']
            for key in ('history', 'fullstatus'):
                with self.subTest(job=job['name'], fail=key):
                    replies = dict(get_config=spaced(config(path)), history=spaced(HISTORY),
                                   fullstatus=spaced(FULLSTATUS))
                    result, calls = run_job(job, replies, env=dict(DRY_RUN='1'), fail=(key,))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(calls[0], urls(job)['get_config'])
                    self.assertFalse([c for c in calls if 'delete' in c], calls)
                    self.assertIn('curl: (22)', result.stderr)

    def test_missing_dry_run_variable_deletes_nothing(self):
        for job in JOBS.values():
            with self.subTest(job=job['name']):
                path = job['env']['EXPECTED_DOWNLOAD_DIR']
                result, calls = run_job(job, dict(get_config=spaced(config(path))), env=dict(DRY_RUN=None))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [urls(job)['get_config']])
                self.assertIn('DRY_RUN', result.stderr)


def setUpModule():
    if IN_IMAGE:
        image = JOBS['main']['image']
        subprocess.run(['docker', 'pull', '-q', image], check=True, timeout=300,
                       stdout=subprocess.DEVNULL)
        digest = subprocess.run(['docker', 'image', 'inspect', '--format', '{{index .RepoDigests 0}}', image],
                                check=True, text=True, capture_output=True, timeout=30).stdout.strip()
        print(f'running every case in {digest}', flush=True)


if __name__ == '__main__':
    unittest.main()
