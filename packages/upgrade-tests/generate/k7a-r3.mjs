// K-7a round R3 (k7a-kararlar.md "Round R3", R-C1..R-C10): what both sides of the 0.18 → current upgrade build and ask.
// The generator writes it with the published 0.18.0 (generate/0.18.0-r3.mjs → fixtures/0.18.0, through the 0.18.0 child
// generate/run-0.18.0-r3.mjs); the tests (test/from-0.18.0, test/mixed-0.18.0) open those fixtures with the current code and
// ask the same ids. Everything here is passed the modules it uses (`d` = a durable library, `S` = a scheduler library,
// `stop` = the `ai` package's `stepCountIs(4)`), so the same text runs against either version.

export const VERSION = '0.18.0';
/** 2026-11-09T12:00:00Z, the day 0.18.0 was released: the generator's fixed clock starts here. */
export const T_0180 = Date.UTC(2026, 10, 9, 12, 0, 0);
const HOUR = 3_600_000;

// ── R-C1 world ────────────────────────────────────────────────────────────────────────────────────────
// A scope is '' (the root) or an organization id; an organization's keys are `org:<id>:<key>` at the root.
/** Born and then swept by 0.18 (`sweepRuns({ tombstones: true })`, root and every organization). */
export const SWEPT = [
  // the third verification's 34 ids (k7a-dogrulama-3.md, finding 1)
  ['', 'a'], ['', 'a:b'], ['', 'a:b:c'], ['', 'a:bb'],
  ['', 'x'], ['', 'x:cfg:1'], ['', 'y'], ['', 'y:fire:1'], ['', 'z'], ['', 'z:lease:9'],
  ['', 'w'], ['', 'w:comp:2'], ['', 'v'], ['', 'v:sugg:1'], ['', 'u'], ['', 'u:task-spec:1'],
  ['', 'p:output:7'], ['', 'q'], ['', 'q:swept'], ['', 'r:input'], ['', 's:lock'], ['', 'ev:1'], ['', 'tool:abc'], ['', 'invoice:outcome'],
  ['', 'L'], ['', 'F'], ['', 'S'], ['', 'e'],
  ['acme', 'a'], ['acme', 'a:b'], ['acme', 'x'], ['acme', 'x:cfg:1'], ['comp', 'k'], ['net', 'k'],
  // the engine's composed ids (workflow-as-tool child, network step), the chat adapter's shape, three deep, more organizations
  ['', 'wf:p1:c1'], ['', 'net:p1:s1'], ['', 'a1'], ['', 'a1:m1'], ['', 'd1'], ['', 'd1:m1'], ['', 'd1:m1:s1'], ['', 'n:comp:2'],
  ['cfg', 'k'], ['lease', 'k'],
];
/** Born by 0.18 AFTER its sweep: live (waiting on a question, prompt 'ASK') or finished ('go'). */
export const AFTER = [
  ['', 'L:m1', 'ASK'], ['', 'F:m1', 'go'], ['', 'S:cfg:m', 'ASK'], ['', 'live1', 'ASK'], ['', 'live1:m1', 'go'],
  ['acme', 'L', 'ASK'], ['acme', 'L:m1', 'go'],
  ['', 'q:swept2', 'go'], ['', 'q:sweptlog', 'go'], // start with `q:swept`, `q` swept (the SIGKILL finding's world)
  ['', 'a1:m2', 'go'],
];
/** Never born: asked only. */
export const FRESH = [['', 'n'], ['', 'fresh1'], ['', 'x:cfg'], ['', 'a:b:c:d'], ['', 'q:swept:x'], ['', 'k'], ['', 'wf:p1:c2'], ['acme', 'fresh2']];
export const ORGS = ['acme', 'comp', 'net', 'cfg', 'lease'];
export const PROBES = [...SWEPT.map(([s, id]) => [s, id, 'go']), ...AFTER, ...FRESH.map(([s, id]) => [s, id, 'go'])];

// ── R-C9: a run 0.18's own sweep left half-swept ─────────────────────────────────────────────────────
/** Born by 0.18; its sweep is SIGKILLed at the first write after which one of them is half-swept (no input, a record left, no tombstone). */
export const HALF = ['d1', 'd1:m1', 'd1:m1:s1', 'a1', 'a1:m1', 'e1'];
export const HALF_PROBES = [...HALF.map((id) => ['', id, 'go']), ['', 'h-fresh', 'go']];

/** Ids only their composer may begin (`wf:`, `net:` — run-id-grammar `begin: 'composer'`): asked as the engine asks them. */
export const composed = (id) => /^(wf|net):/.test(id);
export const tag = (scope, id) => `${scope}/${id}`;
/** The exact key 0.18's gate reads for an id (registry.ts:2101 on main), as the ROOT lists it. */
export const plainTombstoneKey = (scope, id) => `${scope ? `org:${scope}:` : ''}${id}:swept`;

/** A run's own records under `id:` as the root lists them, without those of the other ids given that extend it. */
export function ownKeys(keys, id, others) {
  return keys.filter((k) => k.startsWith(`${id}:`) && !others.some((o) => o !== id && o.startsWith(`${id}:`) && k.startsWith(`${o}:`)));
}
/** Half-swept: no `:input`, no 0.18 tombstone, and some record of its own left. */
export function halfSwept(keys, ids) {
  return ids.filter((id) => { const own = ownKeys(keys, id, ids); return own.length > 0 && !own.includes(`${id}:input`) && !own.includes(`${id}:swept`); });
}

// ── the agent both sides run ─────────────────────────────────────────────────────────────────────────
const usage = { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 5, text: 5 } };
const fin = (r) => ({ unified: r, raw: r });
const toolsSeen = (p) => (p ?? []).filter((x) => x.role === 'tool').length;
/** v4 mock: one tool call (`book` when the prompt says ASK — a question, a live run; else `charge`, the side effect), then text. */
export const model = () => ({
  specificationVersion: 'v4', provider: 'mock', modelId: 'mock', supportedUrls: {},
  doGenerate: async ({ prompt }) => (toolsSeen(prompt)
    ? { content: [{ type: 'text', text: 'done' }], finishReason: fin('stop'), usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: 'c-0', toolName: JSON.stringify(prompt).includes('ASK') ? 'book' : 'charge', input: '{}' }], finishReason: fin('tool-calls'), usage, warnings: [] }),
});

/** An agent rig over a durable library: `call` births/continues one id and says what happened and how many side effects ran. */
export function rig(d, stop) {
  const effects = {};
  const toolsFor = (t) => {
    const hit = async () => { effects[t] = (effects[t] ?? 0) + 1; return { ok: 1 }; };
    return {
      charge: { description: 'c', sideEffect: true, recover: async () => ({ done: false }), execute: hit },
      book: { description: 'b', confirm: true, sideEffect: false, execute: hit },
    };
  };
  async function call(root, scope, id, prompt = 'go', extra = {}) {
    const t = tag(scope, id); const before = effects[t] ?? 0;
    const outcome = await d.runDurable({
      journal: scope ? d.withOrg(root, scope) : root, runId: id, model: model(), tools: toolsFor(t), prompt, stopWhen: stop,
      ...(composed(id) ? d.composerMark(id) : {}), ...extra,
    }).then((o) => (o?.interrupts?.length ? 'asked' : 'ran'), (e) => e?.name ?? String(e));
    return { outcome, effects: (effects[t] ?? 0) - before };
  }
  return { effects, call };
}

/** The R-C1 world, written by the library given (the generator: 0.18). Returns the ids it could not be born with. */
export async function writeWorld(d, stop, root) {
  const { call } = rig(d, stop);
  const notBorn = [];
  for (const [s, id] of SWEPT) { const r = await call(root, s, id); if (r.outcome !== 'ran') notBorn.push(`${tag(s, id)}=${r.outcome}`); }
  const now = Date.now() + HOUR;
  await d.sweepRuns(root, { olderThanMs: 1, now, tombstones: true });
  for (const org of ORGS) await d.sweepRuns(d.withOrg(root, org), { olderThanMs: 1, now, tombstones: true });
  for (const [s, id, p] of AFTER) { const r = await call(root, s, id, p); if (r.outcome !== 'ran' && r.outcome !== 'asked') notBorn.push(`${tag(s, id)}=${r.outcome}`); }
  return { notBorn };
}

/** Asks every probe with the library's gate; on 0.18 with `tombstonePolicy: 'reject'` (0.18's own refusal). */
export async function probe(d, stop, root, probes, extra = {}) {
  const { call } = rig(d, stop);
  const answers = {};
  for (const [s, id, p] of probes) {
    const exactKey = (await root.get(plainTombstoneKey(s, id))) !== undefined; // read BEFORE the call
    answers[tag(s, id)] = { ...(await call(root, s, id, p, extra)), exactKey };
  }
  return answers;
}

// ── R-C4: the scheduler ──────────────────────────────────────────────────────────────────────────────
export const T_SCHED = 1_800_000_000_000;
export const TICK_FIRES = 6;
export const SCHED_NEIGHBOURS_SWEPT = ['tick:6:cfg', 'tick:8:fire'];
export const SCHED_NEIGHBOURS_KEPT = ['tick:7'];
/** A fire of trigger `tick` itself (root `sched:tick:<n>`, in organization acme `sched:~o~acme::tick:<n>`), not a neighbour's. */
export const isTickFire = (runId) => /^sched:(~o~acme::)?tick:\d+$/.test(runId);

/**
 * THE SCHEDULER'S CLOCK. 0.18 judged a trigger due on the `now` its caller passed, so the script steps a fixed planned time
 * (`T_SCHED + ...`). The current code judges it due on the store's clock (CHANGELOG: "A trigger is due by the store's clock";
 * the poll's `now` only reaches `budgetGuard`), which a test cannot set: with `storeClock` the planned times are shifted onto
 * the real clock (`first` is now), and each poll waits until its planned time has come on it. The fire ids are the trigger's
 * counter (`sched:<id>:<n>`), not its times, so both versions fire the same ids on the same grid.
 */
function clockOf(storeClock, first) {
  if (!storeClock) return { now: (t) => t, poll: async (t) => t };
  const shift = Date.now() - first;
  return {
    now: (t) => t + shift,
    poll: async (t) => {
      const due = t + shift + 25; // a little past the slot, so the store's clock has reached it too
      const wait = due - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      return t + shift;
    },
  };
}

function countingRunner(d, stop, root) {
  const order = [];
  const runOne = (journal, runId, extra = {}) => {
    const tools = { charge: { description: 'c', sideEffect: true, recover: async () => ({ done: false }), execute: async () => { order.push(runId); return { ok: 1 }; } } };
    return d.runDurable({ journal, runId, model: model(), tools, prompt: 'fire', stopWhen: stop, ...extra });
  };
  const runnerIn = (orgId) => ({ runWorkflow: async (_n, _i, o) => { await runOne(orgId ? d.withOrg(root, orgId) : root, o.runId, o.caller ? { caller: o.caller } : {}); return { output: 'ok' }; } });
  return { order, runner: runnerIn(), runnerForOrg: (orgId) => runnerIn(orgId), runOne };
}

/** C4a world (0.18): `tick` in organization acme fires TICK_FIRES times, its definition and state are lost, neighbour schedules fire,
 *  everything is swept with 0.18 plain tombstones, and kept neighbours fire after the sweep. */
export async function schedWorld(d, S, stop, root) {
  const { runner, runnerForOrg, order } = countingRunner(d, stop, root);
  const poll = (t) => S.pollScheduler(root, runner, t, { runnerForOrg });
  await S.scheduleWorkflow(root, { id: 'tick', name: 'wf', every: 1000, orgId: 'acme' }, T_SCHED - 10);
  for (let k = 1; k <= TICK_FIRES; k++) await poll(T_SCHED + k * 1000);
  // tick's definition and state are lost (no neighbour schedule exists yet: the prefix delete takes only tick's rows)
  for (const k of await root.listKeys('sched:')) if (/^sched:(state|def):~o~acme::tick$/.test(k)) await root.deletePrefix(k);
  for (const n of SCHED_NEIGHBOURS_SWEPT) await S.scheduleWorkflow(root, { id: n, name: 'wf', at: T_SCHED + 20_000, orgId: 'acme' }, T_SCHED + 19_000);
  await poll(T_SCHED + 20_001);
  const now = Date.now() + 24 * HOUR;
  await d.sweepRuns(root, { olderThanMs: 1, now, tombstones: true });
  await d.sweepRuns(d.withOrg(root, 'acme'), { olderThanMs: 1, now, tombstones: true });
  for (const n of SCHED_NEIGHBOURS_KEPT) await S.scheduleWorkflow(root, { id: n, name: 'wf', at: T_SCHED + 30_000, orgId: 'acme' }, T_SCHED + 29_000);
  await poll(T_SCHED + 30_001);
  return { build: order.slice() };
}

/** C4a continuation (both versions): tick is scheduled again and the scheduler polls `polls` times. */
export async function schedContinue(d, S, stop, root, polls, { storeClock = false } = {}) {
  const { runner, runnerForOrg, order } = countingRunner(d, stop, root);
  const at = clockOf(storeClock, T_SCHED + 40_000);
  await S.scheduleWorkflow(root, { id: 'tick', name: 'wf', every: 1000, orgId: 'acme' }, at.now(T_SCHED + 40_000));
  for (let k = 1; k <= polls; k++) await S.pollScheduler(root, runner, await at.poll(T_SCHED + 40_000 + k * 1000), { runnerForOrg });
  return { ran: order.slice(), statuses: (await S.listTriggers(root)).map((t) => `${t.id}=${t.status}`) };
}

/** C4b (both versions, from an EMPTY store): root trigger tick fires 0..2; retention sweeps them (0.18 with `tombstones: true`, the
 *  current code by default); tick's state is lost and repaired; neighbour fires `sched:tick:3:cfg:0`, `sched:tick:4:0` are born
 *  before tick's next fire; then `polls` polls. On the current code the repaired counter meets the tombstones (`fireCountPastSwept`). */
export async function schedScriptB(d, S, stop, root, { v018, polls, loseTickState = () => root.deletePrefix('sched:state:tick') }) {
  const { runner, order, runOne } = countingRunner(d, stop, root);
  const at = clockOf(!v018, T_SCHED - 10);
  const poll = async (t) => S.pollScheduler(root, runner, await at.poll(t));
  await S.scheduleWorkflow(root, { id: 'tick', name: 'wf', every: 1000 }, at.now(T_SCHED - 10));
  for (let k = 1; k <= 3; k++) await poll(T_SCHED + k * 1000);
  const build = order.slice();
  await d.sweepRuns(root, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR, ...(v018 ? { tombstones: true } : {}) });
  await loseTickState(); // tick's state is lost (0.18: its state key; the current code: the test's fault injection)
  await S.scheduleWorkflow(root, { id: 'tick', name: 'wf', every: 1000 }, at.now(T_SCHED + 10_000));
  const neighbours = [];
  for (const id of ['sched:tick:3:cfg:0', 'sched:tick:4:0']) neighbours.push(`${id}=${await runOne(root, id, d.composerMark(id)).then(() => 'ran', (e) => e?.name ?? String(e))}`);
  const before = order.length;
  for (let k = 1; k <= polls; k++) await poll(T_SCHED + 10_000 + k * 1000);
  return { build, neighbours, ran: order.slice(before), statuses: (await S.listTriggers(root)).map((t) => `${t.id}=${t.status}`) };
}

// ── R-C3: the cost template ──────────────────────────────────────────────────────────────────────────
/** 0.18 sweeps run `T`, then its neighbour `T:m0` is born and finishes: the rows the cost tests replicate. */
export async function writeCostTemplate(d, stop, root) {
  const { call } = rig(d, stop);
  await call(root, '', 'T');
  await d.sweepRuns(root, { olderThanMs: 1, now: Date.now() + HOUR, tombstones: true });
  await call(root, '', 'T:m0');
  return { keys: (await root.listKeys('T')).length };
}
/** The cost shapes, as rows to put: replicate the template's `T:swept` and `T:m0` rows under other ids. */
export function costRows(template, shape) {
  const tomb = template.find(([k]) => k === 'T:swept');
  const live = template.filter(([k]) => k.startsWith('T:m0:'));
  const rename = (v, from, to) => JSON.parse(JSON.stringify(v).split(`"${from}"`).join(`"${to}"`).split(`"${from}:`).join(`"${to}:`));
  const batches = [];
  for (let c = 0; c < shape.roots; c++) {
    const puts = [];
    if (shape.depth) {
      for (let k = 0; k < shape.depth; k++) {
        const id = `c${c}` + ':m'.repeat(k);
        if (k % 2 === 0) puts.push({ key: `${id}:swept`, value: tomb[1] });
        else for (const [key, v] of live) puts.push({ key: id + key.slice('T:m0'.length), value: rename(v, 'T:m0', id) });
      }
    } else {
      puts.push({ key: `c${c}:swept`, value: tomb[1] });
      for (let m = 0; m < (shape.nb ?? 0); m++) for (const [key, v] of live) puts.push({ key: `c${c}:m${m}` + key.slice('T:m0'.length), value: rename(v, 'T:m0', `c${c}:m${m}`) });
    }
    batches.push(puts);
  }
  return batches;
}
