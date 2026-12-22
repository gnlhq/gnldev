// İŞ AKIŞI KOŞUMLARI ARTIK SAHİPLİ DOĞABİLİR.
//
// Görünür sonucu şuydu: `POST /workflows/runs/:id/cancel` sahiplik kapısını ÇAĞIRIYOR, ama kapı
// sahibi `<runId>:input`'tan okuyor ve iş akışı oraya hiç yazmıyordu (`<runId>:wf:_input` ayrı bir
// anahtar). Yani kontrol her zaman sessizce geçiyordu. Çağrılan ama hiçbir zaman iş görmeyen bir
// kapı, olmayan kapıdan daha kötüdür: okuyan onu bir koruma sanar.
//
// Kimlik `:input`'a yazılıyor, iş akışının kendi `:wf:_input`'una değil — çünkü sahiplik kapısı,
// `listRuns({resourceId})` süzgeci ve `purgeResource` üçü de O anahtarı okuyor. Başka bir yere
// koymak üç yüzeyi birden yeniden yazmak olurdu.
//
// THE EXEMPTION STAYS: org-level work with no subject is real. With no subject declared the record
// is still written, naming no owner — no invented owner, and no missing record for a gate to misread. Muafiyetin yanlış olduğu tek yer, iş akışının bir AJANIN
// İÇİNDEN doğduğu hâl: o, belli bir kullanıcının koşumundan çıkıyor.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, nestedAgentRunId } from '../src/journal.js';
import { createGnl, sealRequestContext } from '../src/registry.js';
import { mintCallId } from '../src/call-identity.js';
import { runOwnerOf } from '../src/run-identity.js';
import { createMockModel, finalTextResult, toolCallResult, countToolResults } from './mock.js';

const wf = { build: () => [{ id: 's1' }], run: async () => ({ ok: true }) };

/** The run's owner record as the store reads it (PL135: it was `<runId>:input`; now the `runs` row, rebuilt field by field). */
const recordOf = async <T extends object>(journal: InMemoryJournal, runId: string): Promise<T | undefined> => {
  const o = await runOwnerOf(journal, runId);
  return o.state === 'owned' ? (o.record as T | undefined) : undefined;
};

describe('iş akışı kimliği', () => {
  it('beyan edilen özne :input a yazılır — sahiplik kapısı artık bir şey bulur', async () => {
    const journal = new InMemoryJournal();
    const gnl = createGnl({ journal, workflows: { w: wf } } as never);
    await gnl.runWorkflow!('w', {}, { runId: 'wf-1', resourceId: 'u-ayse', actor: 'u-ayse' } as never);
    const input = await recordOf<{ resourceId?: string; actor?: string; workflow?: string }>(journal, 'wf-1');
    expect(input?.resourceId).toBe('u-ayse');
    expect(input?.actor).toBe('u-ayse');
    expect(input?.workflow).toBe('w'); // hangi iş akışı — kayıt kendini tanıtsın
  });

  it('MÜHÜRLÜ kimlik beyanı ezer', async () => {
    const journal = new InMemoryJournal();
    const gnl = createGnl({ journal, workflows: { w: wf } } as never);
    await gnl.runWorkflow!('w', {}, {
      runId: 'wf-2', resourceId: 'gövdeden', context: sealRequestContext({}, { resourceId: 'u-dogrulanmis' }),
    } as never);
    expect((await recordOf<{ resourceId?: string }>(journal, 'wf-2'))?.resourceId).toBe('u-dogrulanmis');
  });

  it('with no subject, the record is written and names no owner — no invented owner, and no gap', async () => {
    // It used to write nothing here, and "no record" read as "not started yet" at every write gate:
    // an end user approved a staff member's suspended workflow and, first write wins, became its owner.
    const journal = new InMemoryJournal();
    const gnl = createGnl({ journal, workflows: { w: wf } } as never);
    await gnl.runWorkflow!('w', {}, { runId: 'wf-3' } as never);
    const input = await recordOf<{ resourceId?: string; actor?: string; workflow?: string }>(journal, 'wf-3');
    expect(input).toBeDefined();
    expect(input?.workflow).toBe('w');
    expect(input?.resourceId).toBeUndefined();
    expect(input?.actor).toBeUndefined();
  });

  it('AJAN İÇİNDEN doğan iş akışı ebeveynin sahibini devralır', async () => {
    // Muafiyetin yanlış olduğu tek yer burası: bu iş akışı bir org görevi değil, bir kullanıcının
    // koşumunun devamı. Sahipsiz doğması, o kullanıcının silme talebinde bulunamaması demekti.
    const journal = new InMemoryJournal();
    const tcid = 'call-wf';
    const gnl = createGnl({
      journal,
      workflows: { w: wf },
      agents: {
        ana: {
          model: createMockModel(async ({ prompt }: any) =>
            countToolResults(prompt) === 0 ? toolCallResult('workflow_w', tcid, { input: {} }) : finalTextResult('bitti')),
          workflows: ['w'],
        },
      },
    } as never);
    await gnl.run('ana', { runId: 'wf-4', prompt: 'çalıştır', context: sealRequestContext({}, { resourceId: 'u-mehmet' }) } as never);
    // the nested run is named by the GNL id of the call (what the model boundary minted), not the provider's
    const child = nestedAgentRunId('wf-4', mintCallId(tcid, 'wf-4', 0, 0), 'wf');
    expect((await recordOf<{ resourceId?: string }>(journal, child))?.resourceId).toBe('u-mehmet');
  });
});
