// TANIMI OLAN AMA DURUMU OLMAYAN TETİK: SONSUZA DEK GÖRÜNMEZ.
//
// `scheduleWorkflow` bir tetiği kaydederken TEK bir soru soruyordu: "`sched:def:<id>` var mı?".
// Varsa hiçbir şey yapmıyordu — kaydın DİĞER YARISINA, `sched:state:<id>`'ye hiç bakmadan. İkisi
// birlikte yazıldığı için bu, doğduğu gün doğru bir kısayoldu. Ama durum kaydı SONRADAN kaybolabilir
// (yanlış kapsamlı bir purge, bir saklama süpürmesi, elle temizlik), ve o an tetik şu hale gelir:
//
//   • `pollScheduler` onu atlar — `!state` dalı, sessizce (index.ts, def/state okuması).
//   • `listTriggers` onu listeye bile koymaz — "tutarsız/kısmi kayıt" diye atlar, yani Studio'da YOK.
//   • Uygulama her açılışta `scheduleWorkflow`'u yeniden çağırır, o da "def zaten var" deyip döner.
//
// Üçü birlikte: tetik ne çalışır, ne görünür, ne de onarılır. Canlıda yaşandı; teşhis, bir işin neden
// yapılmadığının fark edilmesiyle başladı, çünkü şikâyet edecek bir kayıt yoktu.
//
// ONARIM, ve neden `scheduleWorkflow`: burası spec'in ELDE OLDUĞU tek yer. `at | every | cron` ve
// `firstRunAt` olmadan "bir sonraki koşum ne zaman" sorusunun cevabı yok. Uygulamalar bu çağrıyı
// zaten her açılışta yapıyor (idempotent kayıt sözü), yani onarımın tetikleyicisi de hazır.
//
// SESSİZ DEĞİL: onarım bir console.warn basar. Kendiliğinden düzelen ve kimseye söylemeyen bir sistem,
// aynı silmeyi her hafta yapan bir işlemi asla göstermez.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { InMemoryStorage, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mockRunner(): WorkflowRunner & { calls: { name: string; runId: string }[] } {
  const calls: { name: string; runId: string }[] = [];
  return {
    calls,
    async runWorkflow(name, _input, opts) {
      const runId = opts?.runId ?? 'x';
      calls.push({ name, runId });
      return { runId, output: 'ok' };
    },
  };
}

let warn: ReturnType<typeof vi.spyOn>;
const cleanups: Array<() => void> = [];
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); for (const c of cleanups.splice(0)) c(); });

// CHANGELOG: "A trigger is one row of `triggers` and each fire one row of `trigger_fires`; ... The `sched:def:`,
// `sched:state:` ... journal keys are no longer written or read." A trigger's state can no longer be lost apart from its
// definition: what is lost is the trigger's row. A SQLite file lets a test take that row out; an in-memory store has none.
function fileStore() {
  const dir = tmpDir('orphan'); const file = join(dir, 'store.db');
  const s = new SqliteStorage(file) as unknown as Storage;
  cleanups.push(() => { void (s as any).close?.(); removeNow(dir); });
  return { j: toJournal(s.runs) as any, file };
}
function loseTrigger(file: string, id: string) {
  const db = new DatabaseSync(file);
  try {
    expect((db.prepare('SELECT count(*) n FROM gnl_triggers WHERE trigger_id = ?').get(id) as any).n, 'the trigger row existed before it was lost').toBe(1);
    db.prepare('DELETE FROM gnl_trigger_fires WHERE trigger_id = ?').run(id);
    db.prepare('DELETE FROM gnl_triggers WHERE trigger_id = ?').run(id);
    expect((db.prepare('SELECT count(*) n FROM gnl_triggers WHERE trigger_id = ?').get(id) as any).n, 'the trigger row is gone').toBe(0);
  } finally { db.close(); }
}

describe('scheduleWorkflow — yetim durum onarımı', () => {
  it('trigger lost (SQLite file) → registering again brings it back pending, and it fires', async () => {
    const { j, file } = fileStore();
    await scheduleWorkflow(j, { id: 't', name: 'wf', every: 1_000 });
    loseTrigger(file, 't');
    expect(await listTriggers(j)).toEqual([]); // one row: with it gone nothing of the trigger is left to list

    await scheduleWorkflow(j, { id: 't', name: 'wf', every: 1_000 });
    const listed = await listTriggers(j);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: 't', status: 'pending' });
    expect(listed[0]!.nextRunAt).toBeGreaterThan(Date.now()); // due by the store's clock (was a fixed 160_000)

    const runner = mockRunner();
    await sleep(1_200);
    expect((await pollScheduler(j, runner)).fired).toBe(1);
  });

  it('onarım SESSİZ DEĞİL', async () => {
    const { j, file } = fileStore();
    const at = Date.now() - 100;
    await scheduleWorkflow(j, { id: 't', name: 'wf', at });
    expect((await pollScheduler(j, mockRunner())).fired).toBe(1); // a fire was born: the repair has a counter to move
    loseTrigger(file, 't');
    await scheduleWorkflow(j, { id: 't', name: 'wf', at });
    expect((await listTriggers(j))[0]).toMatchObject({ id: 't', fireCount: 1 }); // the repair happened
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('orphaned trigger state repaired');
    expect(String(warn.mock.calls[0]![0])).toContain('t');
  });

  describe.each([['in-memory', () => new InMemoryStorage() as unknown as Storage], ['Sqlite', () => fileStore().j]] as const)('%s', (name, make) => {
    const open = () => { const x: any = make(); return x.runs ? toJournal(x.runs) as any : x; };

    it('def + state İKİSİ DE varsa hiçbir şey yazılmaz (bugünkü davranış aynen)', async () => {
      const j = open();
      await scheduleWorkflow(j, { id: 't', name: 'wf', every: 60_000 });
      const before = await listTriggers(j);
      expect(before).toHaveLength(1);

      // A different spec with `ifExists: 'keep'` (without it, a different spec is refused — see
      // trigger-validity-over-time.test.ts); the same spec again takes the same no-write path.
      const id = await scheduleWorkflow(j, { id: 't', name: 'wf', every: 999, ifExists: 'keep' });
      await scheduleWorkflow(j, { id: 't', name: 'wf', every: 60_000 });

      expect(id).toBe('t');
      expect(await listTriggers(j)).toEqual(before); // the row is as it was: definition and state unchanged
      expect(warn).not.toHaveBeenCalled();
    });

    it('yeni bir tetikte tek satır bile değişmez (onarım yolu yalnız yetimi görür)', async () => {
      const j = open();
      const at = Date.now() + 60_000;
      await scheduleWorkflow(j, { id: 'yeni', name: 'wf', at });
      expect(await listTriggers(j)).toMatchObject([{ id: 'yeni', nextRunAt: at, attempts: 0, fireCount: 0, status: 'pending' }]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('onarılan sayaç, ESKİ koşum id’lerinin üstüne oturmaz', async () => {
    // fireCount runId'nin bir parçası (`sched:<id>:<fireCount>`) ve durable koşum tam olarak bu id
    // üzerinden exactly-once. Sıfırdan başlayan bir onarım, ilk ateşlemede zaten TAMAMLANMIŞ bir
    // koşumu yeniden adresler: motor kayıttan cevabı döndürür, iş yapılmaz, sayaç ilerler. Tetik
    // "çalışıyor" görünür ve hiçbir şey olmaz — düzeltmek istediğimiz sessizliğin aynısı.
    const { j, file } = fileStore();
    await scheduleWorkflow(j, { id: 't', name: 'wf', every: 1_000 });
    const runner = mockRunner();
    await sleep(1_100);
    await pollScheduler(j, runner); // sched:t:0
    await sleep(1_000);
    await pollScheduler(j, runner); // sched:t:1
    expect(runner.calls.map((c) => c.runId)).toEqual(['sched:t:0', 'sched:t:1']);

    loseTrigger(file, 't');
    await scheduleWorkflow(j, { id: 't', name: 'wf', every: 1_000 });

    expect((await listTriggers(j))[0]).toMatchObject({ id: 't', fireCount: 2 }); // 0 ve 1 kullanıldı; sıra 2'de
    const runner2 = mockRunner();
    await sleep(1_100);
    await pollScheduler(j, runner2);
    expect(runner2.calls[0]!.runId).toBe('sched:t:2');
  });
});
