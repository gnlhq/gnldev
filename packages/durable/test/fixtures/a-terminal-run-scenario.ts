// The scripted scenario behind the terminal-run tests (ruling K-1 T4): ONE order paid by card, the card
// throws (a side-effecting tool whose record matters), the model then pays by bank. Shared by the capture
// script (which runs it on 0.18) and by the tests (which re-enter what 0.18 left). The model is scripted;
// nothing here is a real provider.
//   step 1: payCard  (its first execution throws "card network refused"; a second would charge the card)
//   step 2: payBank (+ `ship`, a call that needs a person's confirmation, when `stop: 'suspend'`)
//   step 3: the final text, naming what the model saw for payCard
import { existsSync, writeFileSync } from 'node:fs';

export interface TerminalCfg {
  /** Step 2 also calls `ship` (confirm: true): the run stops waiting on that approval. */
  stop?: 'suspend';
  /** The model throws at step 2 / step 3 the FIRST time it is asked (an outage). */
  outageAt2?: boolean;
  outageAt3?: boolean;
  /** Capture only: SIGKILL inside step 3's model call, once (the marker file records that it happened). */
  killMarker?: string;
}

export const PROMPT = 'pay for A-1';
export const MAX_STEPS = 6;

export interface Counts { payCard: number; card: number; bank: number; ship: number; models: number }

export function terminalScenario(D: any, z: any, cfg: TerminalCfg = {}) {
  const c: Counts = { payCard: 0, card: 0, bank: 0, ship: 0, models: 0 };
  const outage = { at2: false, at3: false };
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
  const fin = (u: string) => ({ unified: u, raw: u });
  const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1' }) });
  const gen = async ({ prompt }: any) => {
    c.models++;
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    const seen = JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output])));
    if (results.length === 0) return { content: [call('call-card', 'payCard')], finishReason: fin('tool-calls'), usage, warnings: [] };
    if (results.length === 1) {
      if (cfg.outageAt2 && !outage.at2) { outage.at2 = true; throw new Error('model outage at step 2'); }
      return { content: cfg.stop === 'suspend' ? [call('call-bank', 'payBank'), call('call-ship', 'ship')] : [call('call-bank', 'payBank')], finishReason: fin('tool-calls'), usage, warnings: [] };
    }
    if (cfg.killMarker && !existsSync(cfg.killMarker)) { writeFileSync(cfg.killMarker, 'killed'); process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    if (cfg.outageAt3 && !outage.at3) { outage.at3 = true; throw new Error('model outage at step 3'); }
    return { content: [{ type: 'text', text: `final; saw ${seen}` }], finishReason: fin('stop'), usage, warnings: [] };
  };
  const model: any = { specificationVersion: 'v3', provider: 'scripted', modelId: 'terminal-run', supportedUrls: {}, doGenerate: gen, doStream: async () => { throw new Error('no stream'); } };
  const mk = (description: string, execute: () => Promise<unknown>, opts: object) => D.gnlTool({ description, inputSchema: z.object({ order: z.string() }), execute }, opts);
  const payCard = mk('Pay by card.', async () => { c.payCard++; if (c.payCard === 1) throw new Error('card network refused'); c.card++; return { paid: 'card' }; }, { sideEffect: true });
  const payBank = mk('Pay by bank.', async () => { c.bank++; return { paid: 'bank' }; }, { sideEffect: true });
  const ship = mk('Ship.', async () => { c.ship++; return { shipped: true }; }, { sideEffect: true, confirm: true });
  return { model, tools: { payCard, payBank, ship } as Record<string, any>, counts: c };
}
