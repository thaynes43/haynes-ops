// Fake executables for the summary test. No network, shell or credential access.
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');

const cmd = basename(process.argv[1]);
const argv = process.argv.slice(2);
if (Object.keys(process.env).some(key => key === 'KUBECONFIG' || key.startsWith('KUBERNETES_'))
  || process.env.GH_TOKEN || existsSync(process.env.GH_TOKEN_FILE)) process.exit(99);

const world = JSON.parse(readFileSync(process.env.SUMMARY_TEST_WORLD, 'utf8'));
const manifest = cmd === 'kubectl' && ['apply', 'create'].includes(argv[0])
  ? JSON.parse(readFileSync(0, 'utf8')) : null;
appendFileSync(process.env.SUMMARY_TEST_CALLS, JSON.stringify({ cmd, argv, manifest }) + '\n');

function send(value) {
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
}

if (cmd === 'gh') {
  const [verb, route] = argv;
  if (verb === 'api' && route === 'repos/thaynes43/haynes-ops/issues/1' && argv.length === 2) {
    if (world.dashboard === null) {
      process.stderr.write('HTTP 403: dashboard response diagnostic fixture');
      process.exit(1);
    }
    if (typeof world.dashboard === 'string') {
      process.stdout.write(world.dashboard);
      process.exit(0);
    }
    send(world.dashboard);
  }
  if (verb === 'api' && route === 'repos/thaynes43/haynes-ops/contents/.renovate/holds.json5?ref=main') {
    send({ content: Buffer.from('{"packageRules":[]}').toString('base64') });
  }
  if (verb === 'api' && route.startsWith('search/issues?')) send({ total_count: 0, incomplete_results: false });
  if ((verb === 'pr' && route === 'list') || (verb === 'api' && route.startsWith('repos/thaynes43/haynes-ops/commits?'))) send([]);
}

if (cmd === 'kubectl') {
  if (manifest) send({ ...manifest, metadata: { ...manifest.metadata, resourceVersion: '9' } });
  if (argv[0] === 'get') {
    const field = argv.indexOf('--field-selector');
    const wantsState = field < 0 || argv[field + 1] === 'metadata.name=upgrade-lane-state';
    const state = { metadata: { name: 'upgrade-lane-state', resourceVersion: '8' }, data: {} };
    if (world.prior) state.data.morning = JSON.stringify(world.prior);
    send({ items: argv[1] === 'configmaps' && wantsState ? [state] : [] });
  }
}

process.exitCode = 97;
