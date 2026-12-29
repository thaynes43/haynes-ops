// Test-only clock for the night-lane selftests (story 752). Loaded with
// `node --import scripts/upgrade-agent/test-fake-clock.mjs …` it pins Date.now() to
// FAKE_NOW (an ISO time). Live mode and the hand run's --merge refuse UPGRADE_NIGHT_NOW,
// so the selftests that exercise them pin the clock this way, from outside the shipped
// code. Nothing in the CronJob loads this file.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const t = Date.parse(process.env.FAKE_NOW || '');
let now = t;
if (Number.isFinite(t)) Date.now = () => now;

// OP556: a tick that runs past an edge of the night. FAKE_NOW_THEN is JSON, [text, time]: once a
// command line that contains the text starts, Date.now() reads that time.
const then = JSON.parse(process.env.FAKE_NOW_THEN || 'null');
if (then) {
  const { spawnSync } = cp;
  cp.spawnSync = (cmd, argv, o) => { if ([cmd, ...argv].join(' ').includes(then[0])) now = Date.parse(then[1]); return spawnSync(cmd, argv, o); };
  syncBuiltinESMExports();
}

// OP1544: slow reads without waiting. FAKE_SLOW_READS is JSON, [[text, ms], …]: a command
// line or URL that contains the text needs that many milliseconds. performance.now() then
// stands still except for these reads. A read whose time limit covers its need runs as usual
// and moves the clock by the need. One that needs more is not run: it moves the clock by its
// limit and answers as a killed read does. Each is one `fake-slow-read {…}` line on stderr.
const slow = JSON.parse(process.env.FAKE_SLOW_READS || 'null');
if (slow) {
  let at = 0;
  Object.defineProperty(performance, 'now', { value: () => at });
  const need = what => slow.find(([text]) => what.includes(text))?.[1];
  const killed = (what, ms, limit) => {
    const from = at;
    at += Math.min(ms, limit);
    console.error(`fake-slow-read ${JSON.stringify({ what, limit, from, to: at })}`);
    return ms > limit;
  };
  const { spawnSync } = cp;
  cp.spawnSync = (cmd, argv, o = {}) => {
    const what = [cmd, ...argv].join(' '), ms = need(what);
    return ms !== undefined && killed(what, ms, o.timeout ?? Infinity) ? { status: null, signal: 'SIGKILL', stdout: '', stderr: '' } : spawnSync(cmd, argv, o);
  };
  syncBuiltinESMExports();
  const { fetch } = globalThis, { timeout } = AbortSignal, limits = new WeakMap();
  AbortSignal.timeout = ms => { const s = timeout.call(AbortSignal, ms); limits.set(s, ms); return s; };
  globalThis.fetch = async (url, o = {}) => {
    const ms = need(String(url));
    if (ms !== undefined && killed(String(url), ms, limits.get(o.signal) ?? Infinity)) throw new DOMException('fake slow read', 'TimeoutError');
    return fetch(url, o);
  };
}
