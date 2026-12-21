// S-4 helpers shared by the round-4 scheduler tests (test-only).
import { vi } from 'vitest';
import { createGnl, type Storage } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import type { WorkflowRunner } from '../src/index.js';

export const T0 = 1_800_000_000_000;
export const SLOT = 60_000;
export const FAKE = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as Array<'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date'> };

export function runnerOf(s: Storage, bodies: string[], opts: { fail?: boolean; wait?: Promise<void>; started?: () => void } = {}): WorkflowRunner {
  const g = createGnl({ storage: s, workflows: { wf: workflow<{ n?: number }>().then(step('charge', async (_i: unknown, ctx: any) => {
    bodies.push(String(ctx?.runId ?? '?')); opts.started?.(); if (opts.wait) await opts.wait;
    if (opts.fail) throw new Error('workflow body failed for real');
    return { ok: true };
  })) as any } } as any) as any;
  return { runWorkflow: (n: string, i: unknown, o: any) => g.runWorkflow(n, i, o) } as WorkflowRunner;
}
export function warnLines(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { lines.push(String(a[0])); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return lines;
}
