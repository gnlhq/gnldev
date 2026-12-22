// BATCH TASK-1/TASK-2 pins (arbiter: TASK-1 is the release precondition).
// TASK-1: a model-less batch item-run's suspend produces a ROW in GET /approvals (sentinel-fallback) —
//        closes the "listRuns says suspended but there's no row to click" violation.
// TASK-2: a batch:-prefixed resume does NOT fall through to resumeRun; the decision is written to the
//        journal via resolveApprovals (the single spent-slot-CAS source of truth), and the response
//        reports the RECORDED decision.
import { describe, it, expect } from 'vitest';
// Onay kaydı artık imzalı bir nesne; bu testler KARARI sabitliyor, kaydın ŞEKLİNİ değil.
import { InMemoryJournal, createBatch } from '@gnldev/durable';
import { answerOf } from './answers-of.js';
import { createStudioApi } from '../src/server.js';

const drive = (api: unknown) => api as (r: Request) => Promise<Response>;

/**
 * A batch item that suspends on a question, made by the batch itself (the model-less mini-runner): the batch repeats a
 * job an earlier batch did, so the item stops at its duplicate question (suspend-item). The question is the store's.
 */
async function seedBatchSuspend(journal: InMemoryJournal): Promise<string> {
  const batch = createBatch(journal, {
    tool: {
      description: 'payInvoice', sideEffect: true, recover: async () => ({ done: false as const }),
      semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, effectClass: 'transactional' as const,
      execute: async (args: unknown) => ({ paid: true, args }),
    } as never,
    toolName: 'payInvoice', itemKey: (i: unknown) => (i as { ref: string }).ref, resourceId: 'acct-1',
  });
  const l = [{ ref: 'F-1', amount: 100 }];
  await batch.run('earlier-1', l, { planToken: (await batch.preflight('earlier-1', l)).token });
  const r = await batch.run('aylik-1', l, { planToken: (await batch.preflight('aylik-1', l)).token });
  expect(r.summary.suspended, 'precondition: the repeated item stops at its question').toBe(1);
  return 'batch:aylik-1:F-1';
}

describe('TASK-1 — a model-less suspend shows up in the inbox', () => {
  it('a batch item suspend produces a GET /approvals row (with toolName + reason + args)', async () => {
    const journal = new InMemoryJournal();
    await seedBatchSuspend(journal);
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const res = await api(new Request('http://s/approvals'));
    const body = await res.json() as { items: Array<{ runId: string; toolCallId: string; toolName: string; reason?: string }> };
    const row = body.items.find((i) => i.runId === 'batch:aylik-1:F-1');
    expect(row).toBeDefined();
    expect(row!.toolCallId).toBe('item:F-1');
    expect(row!.toolName).toBe('payInvoice');
    expect(row!.reason).toContain('Duplicate');
  });
});

describe('TASK-2 — batch resume only writes the decision', () => {
  it('even WITHOUT a resume option, the batch: decision is recorded; spent-slot CAS processes from a single source; the response returns the recorded decision', async () => {
    const journal = new InMemoryJournal();
    const runId = await seedBatchSuspend(journal);
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal })); // no resume given — a normal run would 501 here
    const res = await api(new Request(`http://s/runs/${encodeURIComponent(runId)}/resume`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvals: { 'item:F-1': true } }),
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as { decided: Record<string, boolean> };
    expect(body.decided['item:F-1']).toBe(true);
    expect((await answerOf(journal, runId, 'item:F-1'))?.decision).toBe(true); // recorded as the store's answer

    // a repeated yes is the same decision again (the store answers `unchanged`); the 0.18 spent-slot case is the upgrade's, pinned in packages/durable/test/approval-record-signed.test.ts
    const res2 = await api(new Request(`http://s/runs/${encodeURIComponent(runId)}/resume`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvals: { 'item:F-1': true } }),
    }));
    expect((await res2.json() as { decided: Record<string, boolean> }).decided['item:F-1']).toBe(true);
    expect((await answerOf(journal, runId, 'item:F-1'))?.decision).toBe(true);
  });

  it('yazılan karar KİMİN olduğunu taşır, ve fikir hâlâ değiştirilebilir', async () => {
    // İki eksik, tek çağrıda: bu uç `resolveApprovals`'a hiçbir opsiyon geçmiyordu.
    //   (a) `actor` yok → ApprovalRecord imzasız yazılıyordu. Studio tam da "KİM cevapladı"nın
    //       yüzeyi; imzasız bir karar ne denetlenebilir ne de precision@suspend'de operatör
    //       tıkından ayrılabilir.
    //   (b) `hasRun` yok → fikir-değiştirme kuralı belirsizliği güvenli yöne yatırıp HER değişikliği
    //       yok sayıyordu. Yani gelen kutusu ikinci tıkı davet ediyor, tık hiçbir şey yapmıyordu —
    //       hem de kayıt hâlâ 'suspended' iken, yani iş HENÜZ YAPILMAMIŞKEN.
    const journal = new InMemoryJournal();
    const runId = await seedBatchSuspend(journal);
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const post = (decision: boolean) => api(new Request(`http://s/runs/${encodeURIComponent(runId)}/resume`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvals: { 'item:F-1': decision } }),
    }));

    await post(true);
    const rec = await answerOf(journal, runId, 'item:F-1');
    // Auth kurulmamış konsolda bu 'anon'dur ve öyle olması doğru: Studio'nun KENDİ (bilinmeyen)
    // kimliği, çağıranın beyanı değil (bkz. verifiedActorOf).
    expect(rec?.actor, 'karar imzasız yazıldı').toBe('anon');

    await post(false); // araç kaydı hâlâ 'suspended' — terminal değil, karar açık
    expect((await answerOf(journal, runId, 'item:F-1'))?.decision, 'ret sessizce yutuldu').toBe(false);
  });

  it('an unknown batch runId → 404 (no tool record)', async () => {
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: new InMemoryJournal() }));
    const res = await api(new Request('http://s/runs/batch%3Ayok%3AF-9/resume', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvals: { x: true } }),
    }));
    expect(res.status).toBe(404);
  });

  // PAKET #4 çivisi: `startsWith('batch:')` bir METİN yoklamasıdır ve türetilmiş kimlikler geldiğinde
  // "hangi metinler runId ayrıştırıyor" taraması buraya da uğradı. Davranış KORUNUYOR, ve korunduğu
  // burada sabitleniyor: türetilmiş bir koşum batch dalına DÜŞMEZ. Düşseydi cevap 200 + "karar
  // kaydedildi" olurdu ve operatör, hiçbir zaman koşmayacak bir işi onayladığını sanırdı.
  it('türetilmiş bir runId batch dalına düşmez — resume\'suz kurulumda 501 (batch\'in 200\'ü değil)', async () => {
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: new InMemoryJournal() }));
    for (const id of [`run1_${'a'.repeat(32)}`, `run1_${'a'.repeat(32)}#2`, `run1_${'a'.repeat(32)}#fork-1`]) {
      const res = await api(new Request(`http://s/runs/${encodeURIComponent(id)}/resume`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvals: { x: true } }),
      }));
      expect(res.status, id).toBe(501);
    }
  });
});
