// K-7b B64 child process: one step of "ask, answer, resend" in its own Node process on a SQLite file.
// env: FILE, RUN_ID, STEP (start|answer|resend), STRICT (1|0), ASKED (the question's id, for answer/resend), BODY (grown|other).
// Prints one JSON line: { outcome, asked?, warnings, booked }.
import { toJournal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { runDurable } from '../../src/run.js';
import { captureWarnings } from '../k7b2/capture.js';
import { ANSWER, answerRig } from './answer-defs.js';

const { FILE, RUN_ID, STEP, STRICT, ASKED, BODY } = process.env as Record<string, string>;
const s = new SqliteStorage(FILE); const j = toJournal(s.runs);
const { model, tools, st } = answerRig();
const strict = STRICT === '1' ? { strictInput: true } : {};
const body = BODY === 'other' ? [{ role: 'user', content: 'K7B10 something else entirely' }] : [...ANSWER.grown];
const w = captureWarnings();
let line: Record<string, unknown>;
try {
  const r: any = STEP === 'start'
    ? await runDurable({ journal: j, model: model(), tools, runId: RUN_ID, messages: [...ANSWER.first], ...strict } as never)
    : await runDurable({ journal: j, model: model(), tools, runId: RUN_ID, messages: body, approvals: { [ASKED]: true }, ...strict } as never);
  line = { outcome: r.text ?? '', asked: r.interrupts?.[0]?.toolCallId };
} catch (e) {
  line = { outcome: `ERR ${(e as Error)?.name}` };
}
line.warnings = w.about(RUN_ID).length; line.booked = st.booked;
w.restore(); await s.close();
process.stdout.write(`${JSON.stringify(line)}\n`);
process.exit(0);
