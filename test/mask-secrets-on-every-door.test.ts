// WHAT THE ONE MASK HIDES, AND WHAT IT MUST LEAVE READABLE. `maskSecrets` is the single mask every text of an error goes through
// before it leaves (a door, a log, an answer's error). Every secret below is made up. First the function, table-driven: each shape
// that must lose its secret, then ordinary sentences that must come out exactly as they went in, then masking twice and a hostile
// text of 0.6 MB. Then each door that tells an error, once, with a secret in the host's own error.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createGnl, InMemoryStorage, BasicMemory, maskSecrets } from '../packages/durable/dist/index.js';
import { createRestApi } from '../packages/server/src/index.js';
import { createStudioApi, createStudioRunner } from '../packages/studio/src/index.js';
import { createChatRoute } from '../packages/chat-adapter/src/index.js';
import { createAguiRoute } from '../packages/agui/src/index.js';
import { scriptedModel, type Turn } from '../packages/durable/test/scripted-model.js';

beforeAll(() => { for (const k of ['warn', 'error', 'log'] as const) vi.spyOn(console, k).mockImplementation(() => {}); });
afterAll(() => { vi.restoreAllMocks(); });

// Every value below is made up; four are built at run time so a published file holds no text shaped like a real key.
/** [the text, the part of it that must not survive] */
const HIDE: Array<[string, string]> = [

['Incorrect API key provided: sk-live-SECRET1234.','SECRET1234'],['Incorrect API key sk-live-SECRET','SECRET'],['bad key gsk_SECRETabc123def','SECRET'],['key AIzaSySECRETabcdefghijklmnopq123 not valid','SECRET'],[`${'ghp'}_SECRETabcdefghijkl0123 expired`,'SECRET'],['github_pat_SECRET11AAAA_bbbb','SECRET'],[`${'xoxb'}-SECRET-123456789`,'SECRET'],[`${'AKIA'}SECRETKEY1234567 denied`,'SECRET'],
['Authorization: Bearer SECRETabc.def-123','SECRET'],['authorization: Basic U0VDUkVUOnB3','U0VDUkVU'],['jwt eyJhbGciOiJIUzI1NiJ9.SECRETpayload1.SECRETsig rejected','SECRET'],
['connect postgres://app:SECRET@localhost:5432/x failed','SECRET'],['mongodb+srv://u:p@SECRET@localhost/db down','SECRET'],['redis://:SECRET@cache:6379 refused','SECRET'],['clone https://SECRETtoken99@git.example/x','SECRET'],['GET https://h/v1/models?key=SECRET&alt=json 400','SECRET'],['https://b/x?X-Amz-Signature=SECRET&y=1','SECRET'],
['db password=SECRET refused','SECRET'],['host=h Password=SECRET;Database=x','SECRET'],['{"password":"SECRET two words","user":"u"}','SECRET'],['body {\\"api_key\\":\\"SECRET99\\"}','SECRET'],['OPENAI_API_KEY=SECRET77 is wrong','SECRET'],['AWS_SECRET_ACCESS_KEY=SECRET/77+a','T/77'],["x-api-key: 'SECRET77'",'SECRET'],['client_secret = SECRET77','SECRET'],['password: "SECRETcut','SECRET'],['access_token: SECRET77','SECRET'],['Invalid API key abcSECRET12345 given','SECRET'],[`-----${'BEGIN'} RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY----- bad`,'SECRET'],

];
/** Sentences that only look like secrets. */
const KEEP: string[] = [
'password: must be at least 8 characters','Invalid token: expected string','Unexpected token \'<\', "<!DOCTYPE" is not valid JSON','max_tokens: 4096 is too large','inputTokens: 12, outputTokens: 3','Missing Bearer authentication in header','Basic authentication required','GET http://localhost:4873/@scope/pkg 404','You exceeded your current quota, see https://platform.example/docs/errors?x=1','model gpt-5-mini-2026-01-01 not found','connect ECONNREFUSED 127.0.0.1:5432',"run 'run1_9f8e7d6c5b4a39281706' is already running","idempotency key 'order-2026-000123' was used",'https://user@example.com/path','mail a@b.co: bounced',"the claim on r:model:0 is no longer this attempt's",'task-1234567890abc failed','secret santa: yes'
];

describe('the mask, as a function', () => {
  it.each(HIDE)('hides the secret of %j', (text, secret) => {
    const out = maskSecrets(text);
    expect(out).not.toContain(secret);
    expect(out.length).toBeGreaterThan(0);
  });
  it.each(KEEP)('leaves %j as it was', (text) => { expect(maskSecrets(text)).toBe(text); });
  it('masking a masked text changes nothing', () => {
    for (const [text] of HIDE) expect(maskSecrets(maskSecrets(text)), text).toBe(maskSecrets(text));
  });
  it('a hostile text of 0.6 MB is masked and returns', () => {
    const big = 'a'.repeat(200_000) + ' password password: '.repeat(5000) + 'key '.repeat(20000) + 'https://'.repeat(20000) + 'token="'.repeat(5000);
    expect(maskSecrets(big).length).toBeGreaterThan(0);
  });
});

// ── once on each door that tells an error ──────────────────────────────────────────────────────────
const OPEN = { allowOpenAccess: true, protectionsBanner: false } as never;
const SHAPES: Array<[string, string, string]> = [
  ['a connection string', 'connect postgres://app:SECRETDOOR@localhost:5432/x failed', 'SECRETDOOR'],
  ['a bearer header', 'Authorization: Bearer SECRETDOOR.abc-123 rejected', 'SECRETDOOR'],
  ['a key in a query', 'GET https://h/v1/models?key=SECRETDOOR&alt=json 400', 'SECRETDOOR'],
  ['a provider key', 'Incorrect API key provided: sk-live-SECRETDOOR.', 'SECRETDOOR'],
];
const world = (message: string): any => {
  const storage = new InMemoryStorage();
  return { storage, memory: new BasicMemory(storage.runs as never), agents: { a: { model: scriptedModel((): Turn => ({ fails: new Error(message) })), maxSteps: 6 } } };
};
const post = (path: string, body: unknown) => new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' }, body: JSON.stringify(body) });
const ask = (door: any, req: Request): Promise<Response> => (typeof door === 'function' ? door(req) : door.fetch(req));
const studio = (c: any) => createStudioApi({
  reader: c.storage.runs, gnl: createStudioRunner(createGnl(c), c, { toJsonSchema: () => ({}) } as never),
  auth: { authenticate: () => ({ kind: 'operator', roles: ['admin'], id: 'op' }), authorize: () => ({ allow: true }), capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }) },
} as never);
const chatBody = { id: 'c1', messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }] };
const DOORS: Array<[string, (c: any) => Promise<string>]> = [
  ['REST /run', async (c) => (await ask(createRestApi(c, OPEN), post('/agents/a/run', { runId: 'x', prompt: 'p' }))).text()],
  ['REST /stream', async (c) => (await ask(createRestApi(c, OPEN), post('/agents/a/stream', { runId: 'x', prompt: 'p' }))).text()],
  ['Studio /run', async (c) => (await ask(studio(c), post('/agents/a/run', { runId: 'x', prompt: 'p' }))).text()],
  ['AG-UI', async (c) => (await ask(createAguiRoute(c, OPEN), post('/agents/a/run', { runId: 'x', prompt: 'p' }))).text()],
  ['chat', async (c) => (await ask(createChatRoute(c, OPEN), post('/agents/a/chat', chatBody))).text()],
];
describe.each(SHAPES)('a host error that quotes %s', (_what, message, secret) => {
  it.each(DOORS)('%s does not tell the secret', async (_door, read) => {
    const told = await read(world(message));
    expect(told.length).toBeGreaterThan(0);
    expect(told).not.toContain(secret);
  });
});
