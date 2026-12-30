#!/usr/bin/env node
// Drift test (OP1601): night.verify.gatus_endpoints in upgrade-rules.json against every Gatus
// definition in git.
//
// The night verifier may not read the apps' ConfigMaps, so it takes the endpoint names from
// the ConfigMap's own name (<APP>-gatus-ep) or, where the app declares something else, from
// that map. This test renders the repository the way Flux does and compares both ways: a
// definition without the entry it needs, an entry with other names, an endpoint switched on or
// off, an entry whose definition is gone. It asks the verifier's own gatusEndpoints, so it
// checks what a tick would read, and it prints the entry to write.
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

// [{ key: '<namespace>/<ConfigMap>', endpoints: [{ name, enabled }] | null when malformed }]
const rendered = run('flux', ['build', 'kustomization', 'cluster-apps', '-n', 'flux-system', '--path', './kubernetes/main/apps', '--kustomization-file', './kubernetes/main/flux/apps.yaml',
  '--dry-run', '--in-memory-build', '--recursive', '--local-sources', 'GitRepository/flux-system/haynes-ops=./']);
const definitions = JSON.parse(run('yq', ['ea', '-o=json', '-I=0',
  '[select(.kind == "ConfigMap" and .metadata.labels."gatus.io/enabled" == "true") | {"key": .metadata.namespace + "/" + .metadata.name, "endpoints": (.data."config.yaml" | from_yaml | .endpoints)}]'], rendered))
  .map(({ key, endpoints }) => ({ key, endpoints: Array.isArray(endpoints) && endpoints.length && endpoints.every(e => typeof e?.name === 'string') ? endpoints.map(e => ({ name: e.name, enabled: e.enabled !== false })) : null }));

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function driftOf(defs, declared) {
  const out = [], byNs = new Map(), nsOf = new Map();
  const invalid = V.gatusMapWhy(declared);
  if (invalid) return [`the map is invalid: ${invalid}`];
  for (const { key, endpoints } of defs) {
    const [ns, name] = key.split('/');
    if (!endpoints) { out.push(`${key}: its config.yaml has no list of named endpoints`); continue; }
    const names = [...new Set(endpoints.map(e => e.name))], on = new Set(endpoints.filter(e => e.enabled).map(e => e.name)), off = names.filter(n => !on.has(n));
    for (const n of names) { if (nsOf.has(n) && nsOf.get(n) !== ns) out.push(`${key}: endpoint ${n} is declared in ${nsOf.get(n)} too; the verifier cannot tell the two apart`); nsOf.set(n, ns); }
    if (!name.endsWith('-gatus-ep')) continue;
    const read = V.gatusEndpoints({ own: ['x/x'] }, { items: [{ metadata: { namespace: 'x', name: 'x' }, status: { inventory: { entries: [{ id: `${ns}_${name}__ConfigMap` }] } } }] }, { declared });
    byNs.set(ns, [...(byNs.get(ns) || []), ...read.names, ...read.off]);
    if (read.unread.length || !same(read.names, [...on].sort()) || !same(read.off, [...off].sort())) {
      const entry = same(names, [name.slice(0, -'-gatus-ep'.length)]) && !off.length ? 'remove its entry' : `write "${key}": ${JSON.stringify({ names, ...(off.length ? { off } : {}) })}`;
      out.push(`${key} declares ${names.map(n => `${n}${off.includes(n) ? ' (off)' : ''}`).join(', ')}, the verifier would read ${[...read.names, ...read.off.map(n => `${n} (off)`)].join(', ')}: ${entry}`);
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
const drift = driftOf(definitions, map);
ok(!drift.length, `the map is what git declares (${HINT})`, drift.join('\n     '));

// the test finds each kind of drift, on a set of its own: a real drift is one failure above
const at = (key, ...names) => ({ key, endpoints: names.map(n => ({ name: n.replace('!', ''), enabled: !n.startsWith('!') })) });
const PLAIN = 'media/plain-gatus-ep', WEB = 'home/web-gatus-ep', OFF = 'ai/quiet-gatus-ep';
const clean = () => ({ defs: [at(PLAIN, 'plain'), at('media/plain-gatus-ep-external', 'plain'), at(WEB, 'web-shell', 'web-api'), at(OFF, '!quiet')], map: { [WEB]: { names: ['web-shell', 'web-api'] }, [OFF]: { names: ['quiet'], off: ['quiet'] } } });
ok(!driftOf(clean().defs, clean().map).length, 'no drift on a matching set', JSON.stringify(driftOf(clean().defs, clean().map)));
for (const [what, change, key, says] of [
  ['a missing entry', c => { delete c.map[WEB]; }, WEB, `write "${WEB}": {"names":["web-shell","web-api"]}`],
  ['other names in the entry', c => { c.map[WEB].names[0] = 'web'; }, WEB, 'write'],
  ['a name the entry does not have', c => { c.defs[2] = at(WEB, 'web-shell', 'web-api', 'web-new'); }, WEB, 'web-new'],
  ['an endpoint added in an app without an entry', c => { c.defs[0] = at(PLAIN, 'plain', 'plain-web'); }, PLAIN, '{"names":["plain","plain-web"]}'],
  ['an endpoint switched off in an app without an entry', c => { c.defs[0] = at(PLAIN, '!plain'); }, PLAIN, '{"names":["plain"],"off":["plain"]}'],
  ['an endpoint switched on again', c => { c.defs[3] = at(OFF, 'quiet'); }, OFF, 'remove its entry'],
  ['an entry without its off', c => { delete c.map[OFF].off; }, OFF, '"off":["quiet"]'],
  ['an entry whose definition is gone', c => { c.defs.pop(); }, OFF, 'no such definition'],
  ['a malformed definition', c => { c.defs[2].endpoints = null; }, WEB, 'no list of named endpoints'],
  ['a definition under another ConfigMap name', c => { c.defs.push(at('media/plain-gatus', 'plain-api')); }, 'media/plain-gatus', 'must end in -gatus-ep'],
  ['one endpoint name in two namespaces', c => { c.defs.push(at('office/plain-gatus-ep', 'plain')); }, 'office/plain-gatus-ep', 'declared in media too'],
  ['an invalid map', c => { c.map[WEB].names = []; }, WEB, 'the map is invalid'],
]) {
  const c = clean(); change(c);
  const found = driftOf(c.defs, c.map);
  ok(found.length === 1 && found[0].includes(key) && found[0].includes(says), `the test finds ${what}`, JSON.stringify(found));
}

// every file that declares one starts this test's workflow
const entry = rules.check_map.entries.find(e => e.id === 'gatus-map-test');
const files = readdirSync(join(ROOT, 'kubernetes'), { recursive: true }).filter(f => f.endsWith('.yaml')).map(f => `kubernetes/${f}`)
  .filter(f => /^ {4}gatus\.io\/enabled:|^\s+name: \S+-gatus-ep"?\s*$/m.test(readFileSync(join(ROOT, f), 'utf8')));
const missed = files.filter(f => !entry?.paths.some(g => L.matchGlob(f, g)));
ok(files.length > 10 && !missed.length, 'the workflow runs for every file that declares a Gatus check', missed.join(', '));

console.log(`${definitions.length} Gatus definitions, ${Object.keys(map).length} map entries, ${files.length} files`);
console.log(`${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
