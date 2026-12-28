// A WORKFLOW'S SIDE-EFFECT STEP IN DOUBT, asked where people look: the approvals inbox (every run) and the workflow's page (the
// run on the canvas). Its body threw or was cut off, so nobody knows whether the effect happened; the engine never runs it
// again unasked. The two answers are the ones `gnl pending` gives for an agent's call: it happened, with what the step returned
// (the next step reads it), or it did not.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Check, X } from 'lucide-react';
import { api, errMessage, type StepInDoubt } from './api';
import { Badge, Btn, StatusBadge } from './components';
import { currentLocale } from './i18n/locale';
import { toast, ConfirmDialog } from './ui';

export function StepsInDoubt({ items, canAnswer, showRun = true, onAnswered }: { items: readonly StepInDoubt[]; canAnswer: boolean; showRun?: boolean; onAnswered?: () => void }) {
  const { t } = useTranslation('workflows');
  if (!items.length) return null;
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{t('doubtIntro')}</p>
      {items.map((it) => <StepRow key={it.idempotencyKey} item={it} canAnswer={canAnswer} showRun={showRun} onAnswered={onAnswered} />)}
    </div>
  );
}

function StepRow({ item, canAnswer, showRun, onAnswered }: { item: StepInDoubt; canAnswer: boolean; showRun: boolean; onAnswered?: () => void }) {
  const { t } = useTranslation('workflows');
  const qc = useQueryClient();
  const [output, setOutput] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const answer = async (body: { happened: true; output: unknown } | { happened: false; confirmed: true }) => {
    setBusy(true); setErr(null);
    try {
      await api.answerStepInDoubt({ runId: item.runId, stepKey: item.stepKey, ...body });
      // The answer is recorded; a run that failed stays failed until somebody starts it again.
      toast.success(item.runStatus === 'failed' ? t('doubtRecordedFailed') : t('doubtRecorded'));
      setOutput(null);
      for (const key of ['steps-in-doubt', 'wf-runs-registry', 'wf-runs', 'runs']) void qc.invalidateQueries({ queryKey: [key] });
      onAnswered?.();
    } catch (e) { setErr(errMessage(e)); } finally { setBusy(false); }
  };
  const record = () => {
    if (!output?.trim()) { setErr(t('doubtOutputNeeded')); return; }
    let value: unknown;
    try { value = JSON.parse(output); } catch { setErr(t('doubtOutputNotJson')); return; }
    void answer({ happened: true, output: value });
  };

  return (
    <div className="rounded-md border border-warning/40 bg-warning/5 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-semibold">{item.workflow ? `${item.workflow} · ` : ''}{item.step}</span>
        {showRun && <span className="break-all font-mono text-xs text-muted-foreground">{item.runId}</span>}
        <StatusBadge status={item.runStatus} />
        <Badge tone="uncertain">{t('doubtBadge')}</Badge>
        <span className="text-[10px] text-muted-foreground">{new Date(item.since).toLocaleString(currentLocale())}</span>
        {canAnswer && (
          <div className="ml-auto flex gap-1.5">
            <Btn variant="ok" size="xs" busy={busy} onClick={() => { setErr(null); setOutput((o) => (o === null ? '' : null)); }}><Check size={13} /> {t('doubtHappened')}</Btn>
            <Btn variant="deny" size="xs" busy={busy} onClick={() => setConfirm(true)}><X size={13} /> {t('doubtNotHappened')}</Btn>
          </div>
        )}
      </div>
      {item.message && <div className="mt-1.5 text-xs text-muted-foreground">{item.message}</div>}
      <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{t('doubtKey', { key: item.idempotencyKey })}</div>
      {output !== null && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 text-xs text-muted-foreground">
            {t('doubtOutputLabel')}
            <textarea value={output} onChange={(e) => setOutput(e.target.value)} rows={2} placeholder="null" className="mt-1 w-full rounded-md border border-input bg-background px-2 py-1 font-mono text-xs outline-none" />
          </label>
          <Btn size="xs" busy={busy} onClick={record}>{t('doubtRecord')}</Btn>
        </div>
      )}
      {err && <div className="mt-1.5 text-xs text-destructive">{err}</div>}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t('doubtConfirmTitle', { step: item.step })}
        description={t('doubtConfirmDescription')}
        confirmLabel={t('doubtNotHappened')}
        destructive
        onConfirm={() => { void answer({ happened: false, confirmed: true }); }}
      />
    </div>
  );
}
