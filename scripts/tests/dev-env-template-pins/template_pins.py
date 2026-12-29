"""Refuse dev-env templates whose two agent image references do not match (OP733).

`image` and `rollout.newSessionsOnlyImage` must be the same reference. The operator
refuses the templates when they differ, and new sessions wait. When the second one is
missing, idle drain starts again and can move running sessions.

  python3 -I -B template_pins.py          check the real file, one line per problem
  python3 -I -B template_pins.py --test   offline tests

Needs yq v4, which the Ubuntu runner ships.
"""
import json
import re
import subprocess
import sys
import unittest
from fnmatch import fnmatchcase
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
TEMPLATES = 'kubernetes/main/apps/dev-env-system/templates/app/templates.yaml'
RENOVATE = '.renovate/customManagers.json5'
WORKFLOW = '.github/workflows/flux-local.yaml'
REFERENCE = re.compile(r'ghcr\.io/thaynes43/dev-env:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}')
FORM = 'ghcr.io/thaynes43/dev-env:X.Y.Z@sha256:<64 hex digits>'
# YAML drops comments, so this one line is read from the text.
DRAIN = re.compile(r'^# idle drain resumes on purpose: *\S', re.MULTILINE)
DRAIN_LINE = '# idle drain resumes on purpose: <reason>'


def unique(pairs):
    keys = [key for key, _ in pairs]
    repeated = sorted({key for key in keys if keys.count(key) > 1})
    if repeated:
        raise ValueError(f'the field {repeated[0]!r} is there twice: keep one')
    return dict(pairs)


def parse(text):
    result = subprocess.run(['yq', '-o=json', '-I=0', '.', '-'], input=text, capture_output=True, text=True)
    if result.returncode:
        raise ValueError(f'not valid YAML: {" ".join(result.stderr.split())}')
    documents = result.stdout.splitlines()
    data = json.loads(documents[0], object_pairs_hook=unique) if len(documents) == 1 else None
    if not isinstance(data, dict):
        raise ValueError('expected one YAML document with fields')
    return data


def problems(text):
    try:
        data = parse(text)
    except ValueError as err:
        return [str(err)]
    image, rollout = data.get('image'), data.get('rollout')
    held = isinstance(rollout, dict) and 'newSessionsOnlyImage' in rollout
    references = {'image': image}
    if held:
        references['rollout.newSessionsOnlyImage'] = rollout['newSessionsOnlyImage']
    found = [f'{name} is {value!r}: write it as {FORM}' for name, value in references.items()
             if not isinstance(value, str) or not REFERENCE.fullmatch(value)]
    drain = DRAIN.search(text)
    if held and rollout['newSessionsOnlyImage'] != image:
        found.append('image and rollout.newSessionsOnlyImage differ: set both to the same reference, '
                     'or the templates are invalid and new sessions wait')
    if not held and not drain:
        found.append('rollout.newSessionsOnlyImage is missing, so idle drain can move running sessions: '
                     f'set it to the same reference as image, or add the line "{DRAIN_LINE}"')
    if held and drain:
        found.append(f'rollout.newSessionsOnlyImage is set, so delete the old line "{DRAIN_LINE}": '
                     'it would excuse the next removal too')
    return found


OLD = f'ghcr.io/thaynes43/dev-env:2.119.1@sha256:{"a1" * 32}'
NEW = f'ghcr.io/thaynes43/dev-env:2.121.0@sha256:{"b2" * 32}'


def templates(image=OLD, held=OLD, comment=''):
    rollout = f'rollout:\n  newSessionsOnlyImage: {held}\n' if held is not None else ''
    return f'# Rollback image: {NEW}\n{comment}\nimage: {image}\n\n{rollout}sizes:\n  S: {{ cpu: "1" }}\n'


class TemplatePinsTests(unittest.TestCase):
    def refused(self, text, *phrases):
        found = problems(text)
        self.assertEqual(len(found), len(phrases), found)
        for line, phrase in zip(found, phrases):
            self.assertIn(phrase, line)
            self.assertNotIn('\n', line)

    def test_the_real_file_passes(self):
        self.assertEqual(problems((REPO / TEMPLATES).read_text()), [])

    def test_equal_references_pass_in_any_yaml_spelling(self):
        self.assertEqual(problems(templates()), [])
        self.assertEqual(problems(templates(image=f'"{OLD}"', held=f"'{OLD}' # same")), [])

    def test_any_difference_is_refused(self):
        tag, digest = OLD.replace('2.119.1', '2.119.2'), OLD[:-1] + '2'
        for name, texts in {
            'only image moved': templates(image=NEW),
            'only the guard moved': templates(held=NEW),
            'tag': templates(held=tag),
            'last digest digit': templates(held=digest),
        }.items():
            with self.subTest(name):
                self.refused(texts, 'differ: set both')

    def test_other_forms_are_refused_even_when_equal(self):
        digest = OLD.partition('@')[2]
        for bad in (
            'ghcr.io/thaynes43/dev-env:2.119.1',
            f'ghcr.io/thaynes43/dev-env@{digest}',
            f'ghcr.io/thaynes43/dev-env:latest@{digest}',
            f'ghcr.io/thaynes43/dev-env:v2.119.1@{digest}',
            f'ghcr.io/thaynes43/dev-env:2.119@{digest}',
            f'ghcr.io/someone/dev-env:2.119.1@{digest}',
            OLD[:-1], OLD + '0', OLD.upper(), f'"{OLD} "', f'"{OLD}\\n"', '""', 'null', '7', '[]',
        ):
            with self.subTest(bad):
                self.refused(templates(bad, bad), 'image is', 'rollout.newSessionsOnlyImage is')
        self.refused(templates(held='""'), 'rollout.newSessionsOnlyImage is', 'differ')
        self.refused(templates().replace('\nimage:', '\nimages:'), 'image is None', 'differ')

    def test_a_missing_guard_is_refused_without_the_drain_line(self):
        for name, text in {
            'no rollout': templates(held=None),
            'commented out': templates().replace('  newSessionsOnlyImage', '#  newSessionsOnlyImage'),
            'empty rollout': templates(held=None) + 'rollout: {}\n',
            'other field': templates().replace('newSessionsOnlyImage', 'newSessionsOnly'),
            'wrong level': templates(held=None) + f'newSessionsOnlyImage: {OLD}\n',
            'no reason': templates(held=None, comment='# idle drain resumes on purpose:  '),
            'only quoted in prose': templates(held=None, comment=f'# Or write "{DRAIN_LINE}".'),
        }.items():
            with self.subTest(name):
                self.refused(text, 'missing, so idle drain can move running sessions')

    def test_the_drain_line_allows_the_removal_only(self):
        line = '# idle drain resumes on purpose: all sessions may move to 2.121.0'
        self.assertEqual(problems(templates(held=None, comment=line)), [])
        self.refused(templates(image='x', held=None, comment=line), 'image is')
        self.refused(templates(held=NEW, comment=line), 'differ', 'delete the old line')
        self.refused(templates(comment=line), 'delete the old line')

    def test_unreadable_files_are_refused(self):
        self.refused(templates() + f'image: {NEW}\n', "'image' is there twice")
        self.refused(templates() + '---\nimage: x\n', 'expected one YAML document')
        self.refused('image: [\n', 'not valid YAML')
        for text in ('', '# only a comment\n', '[]\n'):
            self.refused(text, 'expected one YAML document')

    def test_the_renovate_rule_names_both_lines(self):
        rule = next(line for line in (REPO / RENOVATE).read_text().splitlines()
                    if 'newSessionsOnlyImage' in line and '(?<currentDigest>' in line)
        pattern = re.compile(rule.strip().strip("',").replace('\\\\', '\\').replace('(?<', '(?P<'))
        # The fixture's rollback comment holds an image too, and must keep it.
        self.assertEqual([match[0].strip() for match in pattern.finditer(templates())],
                         [f'image: {OLD}', f'newSessionsOnlyImage: {OLD}'])
        real = (REPO / TEMPLATES).read_text()
        data = parse(real)
        pins = [data['image'], (data.get('rollout') or {}).get('newSessionsOnlyImage')]
        self.assertEqual([match[0].partition(': ')[2] for match in pattern.finditer(real)], list(filter(None, pins)))

    def test_the_required_check_runs_this_guard(self):
        jobs = parse((REPO / WORKFLOW).read_text())['jobs']
        key = 'dev-env-template-pins'
        step = next(step for step in jobs['filter']['steps'] if step.get('id') == f'{key}-files')
        for path in (TEMPLATES, RENOVATE, WORKFLOW, str(Path(__file__).resolve().relative_to(REPO))):
            self.assertTrue(any(fnmatchcase(path, glob) for glob in step['with']['patterns'].split()), path)
        self.assertEqual(jobs['filter']['outputs'][f'{key}-files'],
                         f'${{{{ steps.{key}-files.outputs.changed_files }}}}')
        self.assertEqual(jobs[key]['if'], f"${{{{ needs.filter.outputs.{key}-files != '[]' }}}}")
        self.assertIn(key, jobs['success']['needs'])


def main():
    path = REPO / TEMPLATES
    found = problems(path.read_text()) if path.is_file() else ['the file is gone: update this guard with the move']
    for line in found:
        print(f'::error file={TEMPLATES}::{line}')
    if not found:
        print(f'{TEMPLATES}: the agent image references are valid')
    return 1 if found else 0


if __name__ == '__main__':
    if sys.argv[1:] == ['--test']:
        unittest.main(argv=sys.argv[:1])
    sys.exit(main())
