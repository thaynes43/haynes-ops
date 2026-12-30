#!/usr/bin/env node
// Drift test (OP1601): night.verify.gatus_endpoints in upgrade-rules.json against every Gatus
// definition in git.
//
// The night verifier may not read the apps' ConfigMaps, so it takes the endpoint names from
// the ConfigMap's own name (<APP>-gatus-ep) or, where the app declares something else, from
// that map. This test renders the repository the way Flux does and compares both ways: a
// definition without the entry it needs, an entry with other names, an endpoint switched on or
// off, one that only asks DNS and is not in `other`, one name used by two apps, an entry whose
// definition is gone. It asks the verifier's own gatusEndpoints, so it checks what a tick would
// read, and it prints the entry to write. Whether an HTTP check asks for another system's state
// it cannot tell: that a person writes into `other`, as "another-system".
//
// `flux build --recursive --dry-run` starts at the Kustomization cluster-apps: it resolves
// ${APP}, the shared components, patches and folders without a kustomization.yaml (traefik's
// ingress routes). About 5 s; no cluster access.
//
// Usage: node scripts/upgrade-agent/gatus-map-selftest.mjs
// Requires: node 24, flux, yq (mikefarah, v4).
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RES = join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources');
const L = await import(join(RES, 'lane-classify.mjs'));
const V = await import(join(RES, 'night-verify.mjs'));
const rules = L.loadRules(join(RES, 'upgrade-rules.json'));
const map = rules.night.verify.gatus_endpoints;

let fails = 0, passes = 0;
const ok = (cond, name, detail = '') => { if (cond) passes++; else { fails++; console.log(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`); } };
// Never prints the output: the render holds every manifest of the cluster.
const run = (cmd, argv, input = '') => {
  const r = spawnSync(cmd, argv, { cwd: ROOT, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120e3 });
  if (r.status !== 0) { console.log(`FAIL ${cmd} ${argv.slice(0, 2).join(' ')}: ${String(r.stderr || r.error || '').slice(0, 500)}`); process.exit(1); }
  return r.stdout;
};

// [{ key: '<namespace>/<ConfigMap>', labelled, endpoints: [{ name, enabled, dns }] | null when malformed }]
// Gatus loads a ConfigMap by its label, the verifier finds it by its name: either makes it one.
const rendered = run('flux', ['build', 'kustomization', 'cluster-apps', '-n', 'flux-system', '--path', './kubernetes/main/apps', '--kustomization-file', './kubernetes/main/flux/apps.yaml',
  '--dry-run', '--in-memory-build', '--recursive', '--local-sources', 'GitRepository/flux-system/haynes-ops=./']);
const definitions = JSON.parse(run('yq', ['ea', '-o=json', '-I=0',
  '[select(.kind == "ConfigMap" and (.metadata.labels."gatus.io/enabled" == "true" or (.metadata.name | test("-gatus-ep$")))) | {"key": .metadata.namespace + "/" + .metadata.name, "labelled": .metadata.labels."gatus.io/enabled" == "true", "endpoints": (.data."config.yaml" | from_yaml | .endpoints)}]'], rendered))
  .map(({ key, labelled, endpoints }) => ({ key, labelled, endpoints: Array.isArray(endpoints) && endpoints.length && endpoints.every(e => typeof e?.name === 'string') ? endpoints.map(e => ({ name: e.name, enabled: e.enabled !== false, dns: !!e.dns })) : null }));

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function driftOf(defs, declared) {
  const out = [], byNs = new Map(), owner = new Map();
  // <APP>-gatus-ep and <APP>-gatus-ep-external are one app's
  const appOf = key => key.replace(/-gatus-ep(-.*)?$/, '');
  const invalid = V.gatusMapWhy(declared);
  if (invalid) return [`the map is invalid: ${invalid}`];
  for (const { key, labelled, endpoints } of defs) {
    const [ns, name] = key.split('/');
    if (!labelled) out.push(`${key}: without the label gatus.io/enabled: "true" Gatus does not load it, and the verifier waits for its series`);
    if (!endpoints) { out.push(`${key}: its config.yaml has no list of named endpoints`); continue; }
    const names = [...new Set(endpoints.map(e => e.name))], on = new Set(endpoints.filter(e => e.enabled).map(e => e.name)), off = names.filter(n => !on.has(n));
    for (const n of names) { if (!owner.has(n)) owner.set(n, key); else if (appOf(owner.get(n)) !== appOf(key)) out.push(`${key}: endpoint ${n} is declared in ${owner.get(n)} too; the verifier cannot tell the two apart`); }
    // the map has one reason per name: with a DNS check and a real one under the same name the
    // real one would be named as no proof
    const ofApp = defs.filter(d => appOf(d.key) === appOf(key)), all = ofApp.flatMap(d => d.endpoints || []);
    const mixed = [...new Set(all.map(e => e.name))].filter(n => new Set(all.filter(e => e.name === n).map(e => !!e.dns)).size > 1);
    if (mixed.length) {
      if (ofApp[0].key === key) out.push(`${key}: endpoint ${mixed.join(', ')} only asks DNS in one place and more in another; give the two different names`);
      byNs.set(ns, [...(byNs.get(ns) || []), ...mixed]); // named here, not again as unread below
      continue;
    }
    if (!name.endsWith('-gatus-ep')) continue;
    const read = V.gatusEndpoints({ own: ['x/x'] }, { items: [{ metadata: { namespace: 'x', name: 'x' }, status: { inventory: { entries: [{ id: `${ns}_${name}__ConfigMap` }] } } }] }, { declared });
    byNs.set(ns, [...(byNs.get(ns) || []), ...read.names, ...read.off]);
    // the reason dns comes from git; another-system is kept as a person wrote it
    const other = Object.fromEntries(names.map(n => [n, endpoints.some(e => e.name === n && e.dns) ? 'dns' : read.other[n] === 'another-system' ? 'another-system' : null]).filter(([, why]) => why));
    const sorted = o => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
    if (read.unread.length || !same(read.names, [...on].sort()) || !same(read.off, [...off].sort()) || !same(sorted(read.other), sorted(other))) {
      const entry = same(names, [name.slice(0, -'-gatus-ep'.length)]) && !off.length && !Object.keys(other).length ? 'remove its entry' : `write "${key}": ${JSON.stringify({ names, ...(off.length ? { off } : {}), ...(Object.keys(other).length ? { other } : {}) })}`;
      const said = (l, o, w) => l.map(n => `${n}${o.includes(n) ? ' (off)' : ''}${w[n] ? ` (${w[n]})` : ''}`).join(', ');
      out.push(`${key} declares ${said(names, off, other)}, the verifier would read ${said([...read.names, ...read.off], read.off, read.other)}: ${entry}`);
    }
  }
  // the verifier finds a definition by the ending -gatus-ep; another ConfigMap name is fine
  // only when a definition of its namespace covers its endpoints (sigoalumni's external one)
  for (const { key, endpoints } of defs) if (endpoints && !key.endsWith('-gatus-ep')) {
    const lost = endpoints.map(e => e.name).filter(n => !(byNs.get(key.split('/')[0]) || []).includes(n));
    if (lost.length) out.push(`${key}: no check reads ${lost.join(', ')}; the ConfigMap's name must end in -gatus-ep`);
  }
  for (const key of Object.keys(declared)) if (!defs.some(d => d.key === key)) out.push(`${key} is in the map, but git has no such definition: remove its entry`);
  return out;
}

const HINT = 'night.verify.gatus_endpoints in kubernetes/main/apps/upgrade-agent/shepherd/app/resources/upgrade-rules.json';
// 61 on 2026-12-30: an empty or partial render must not pass as "no drift"
const MIN_DEFINITIONS = 50;
ok(definitions.length >= MIN_DEFINITIONS, `at least ${MIN_DEFINITIONS} definitions were compared`, `found ${definitions.length}`);
const drift = driftOf(definitions, map);
ok(!drift.length, `the map is what git declares (${HINT})`, drift.join('\n     '));

// the test finds each kind of drift, on a set of its own: a real drift is one failure above
// (!name: switched off; ?name: asks only DNS)
const at = (key, ...names) => ({ key, labelled: true, endpoints: names.map(n => ({ name: n.replace(/^[!?]/, ''), enabled: !n.startsWith('!'), dns: n.startsWith('?') })) });
const PLAIN = 'media/plain-gatus-ep', WEB = 'home/web-gatus-ep', OFF = 'ai/quiet-gatus-ep', DNS = 'net/dash-gatus-ep';
const clean = () => ({ defs: [at(PLAIN, 'plain'), at('media/plain-gatus-ep-external', 'plain'), at(WEB, 'web-shell', 'web-api'), at(OFF, '!quiet'), at(DNS, '?dash')],
  map: { [WEB]: { names: ['web-shell', 'web-api'], other: { 'web-api': 'another-system' } }, [OFF]: { names: ['quiet'], off: ['quiet'] }, [DNS]: { names: ['dash'], other: { dash: 'dns' } } } });
ok(!driftOf(clean().defs, clean().map).length, 'no drift on a matching set', JSON.stringify(driftOf(clean().defs, clean().map)));
for (const [what, change, key, says] of [
  ['a missing entry', c => { delete c.map[WEB]; }, WEB, `write "${WEB}": {"names":["web-shell","web-api"]}`],
  ['a DNS question without its entry', c => { delete c.map[DNS]; }, DNS, '{"names":["dash"],"other":{"dash":"dns"}}'],
  ['a DNS question with another reason', c => { c.map[DNS].other.dash = 'another-system'; }, DNS, '"other":{"dash":"dns"}}'],
  ['a check that no longer only asks DNS', c => { c.defs[4] = at(DNS, 'dash'); }, DNS, 'remove its entry'],
  ['a check that now only asks DNS', c => { c.defs[0] = at(PLAIN, '?plain'); c.defs[1] = at(`${PLAIN}-external`, '?plain'); }, PLAIN, '{"names":["plain"],"other":{"plain":"dns"}}'],
  ['a DNS and a real check under one name', c => { c.defs[4].endpoints.push({ name: 'dash', enabled: true, dns: false }); }, DNS, 'give the two different names'],
  ['the same in the app\'s external definition', c => { c.defs.push(at(`${DNS}-external`, 'dash')); }, DNS, 'give the two different names'],
  ['other names in the entry', c => { c.map[WEB].names[0] = 'web'; }, WEB, 'write'],
  ['a name the entry does not have', c => { c.defs[2] = at(WEB, 'web-shell', 'web-api', 'web-new'); }, WEB, '{"names":["web-shell","web-api","web-new"],"other":{"web-api":"another-system"}}'],
  ['an endpoint added in an app without an entry', c => { c.defs[0] = at(PLAIN, 'plain', 'plain-web'); }, PLAIN, '{"names":["plain","plain-web"]}'],
  ['an endpoint switched off in an app without an entry', c => { c.defs[0] = at(PLAIN, '!plain'); }, PLAIN, '{"names":["plain"],"off":["plain"]}'],
  ['an endpoint switched on again', c => { c.defs[3] = at(OFF, 'quiet'); }, OFF, 'remove its entry'],
  ['an entry without its off', c => { delete c.map[OFF].off; }, OFF, '"off":["quiet"]'],
  ['an entry whose definition is gone', c => { c.defs.pop(); }, DNS, 'no such definition'],
  ['a malformed definition', c => { c.defs[2].endpoints = null; }, WEB, 'no list of named endpoints'],
  ['a definition under another ConfigMap name', c => { c.defs.push(at('media/plain-gatus', 'plain-api')); }, 'media/plain-gatus', 'must end in -gatus-ep'],
  ['one endpoint name in two namespaces', c => { c.defs.push(at('office/plain-gatus-ep', 'plain')); }, 'office/plain-gatus-ep', 'declared in media/plain-gatus-ep too'],
  ['one endpoint name in two apps of one namespace', c => { c.defs.push(at('media/site-gatus-ep', 'plain', 'site')); c.map['media/site-gatus-ep'] = { names: ['plain', 'site'] }; }, 'media/site-gatus-ep', 'declared in media/plain-gatus-ep too'],
  ['a definition without the label', c => { c.defs[0].labelled = false; }, PLAIN, 'Gatus does not load it'],
  ['an invalid map', c => { c.map[WEB].names = []; }, WEB, 'the map is invalid'],
]) {
  const c = clean(); change(c);
  const found = driftOf(c.defs, c.map);
  ok(found.length === 1 && found[0].includes(key) && found[0].includes(says), `the test finds ${what}`, JSON.stringify(found));
}

// every file that declares one starts this test's workflow
const entry = rules.check_map.entries.find(e => e.id === 'gatus-map-test');
const on = JSON.parse(run('yq', ['-o=json', '.on', '.github/workflows/gatus-map-test.yml']));
ok(same(on.push?.branches, ['main']) && same(on.push?.paths, on.pull_request?.paths) && same(on.push?.paths, entry?.paths), 'the workflow runs on main for the same files as on a pull request', JSON.stringify(on.push));
const files = readdirSync(join(ROOT, 'kubernetes'), { recursive: true }).filter(f => f.endsWith('.yaml')).map(f => `kubernetes/${f}`)
  .filter(f => /^ {4}gatus\.io\/enabled:|^\s+name: \S+-gatus-ep"?\s*$/m.test(readFileSync(join(ROOT, f), 'utf8')));
const missed = files.filter(f => !entry?.paths.some(g => L.matchGlob(f, g)));
ok(files.length > 10 && !missed.length, 'the workflow runs for every file that declares a Gatus check', missed.join(', '));

console.log(`${definitions.length} Gatus definitions, ${Object.keys(map).length} map entries, ${files.length} files`);
console.log(`${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
