import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { ListChecks, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useJobs, useCapabilities, api, errMessage , isScopeRefused } from '../api';
import { Spinner, EmptyState, ErrorBox, Badge, Btn, StatStrip, PageHeader, useStatusLabel , ScopeRefusedState } from '../components';
import { jobWordOf, kindOf, lookOf, type StateKind } from '../states';
import { toast } from '../ui';
import { Stagger, StaggerItem } from '../motion';
// i18n init side effect: so useTranslation still works if this view is rendered directly
// (without App) (see src/i18n/index.ts) — main.tsx already does this, this re-guarantees it here.
import '../i18n';

// Glyph per status (decorative, double-coded with the Badge text — doesn't rely on color+icon alone).
function StatusGlyph({ s }: { s: string }) {
  const { tone, glyph } = lookOf(s);
  const color = tone === 'success' ? 'text-success' : tone === 'destructive' || tone === 'uncertain' ? 'text-destructive' : 'text-muted-foreground';
  return <span aria-hidden className={color}>{glyph}</span>;
}

// One card per kind of state, so every job is counted by exactly one of them (`waiting` has no job: nothing in the
// queue waits for a person). A state this Studio does not know is counted under its own word.
const CARDS: Record<Exclude<StateKind, 'waiting' | 'pending'>, string> = {
  running: 'statRunning', completed: 'statCompleted', failed: 'statDeadLetter',
  uncertain: 'statInDoubt', canceled: 'statCancelled', replaced: 'statMoved',
};

// Queue/Jobs: live table of background jobs (@gnldev/queue listJobs). Refreshes every 3s.
export function Jobs() {
  const { t } = useTranslation('jobs');
  const statusLabel = useStatusLabel();
  const jobs = useJobs();
  const caps = useCapabilities();
  const qc = useQueryClient();
  // Panel-wide lock (same busy pattern as Agents/Organizations): while a retry is in flight, a second
  // click (on the same or another row) shouldn't race — retryJob is already one-shot (the server turns
  // a dead-letter job into a NEW job), but the button is still locked so back-to-back clicks don't open two separate new jobs.
  const [busyId, setBusyId] = useState<string | null>(null);
  const canRetry = !!caps.data?.queueManage;

  const retry = async (id: string) => {
    if (busyId != null) return;
    setBusyId(id);
    try {
      await api.retryJob(id);
      toast.success(t('retrySuccess', { id }));
      qc.invalidateQueries({ queryKey: ['jobs'] });
    } catch (e) {
      toast.error(t('retryError', { error: errMessage(e) }));
    } finally {
      setBusyId(null);
    }
  };

  if (jobs.isLoading) return <Spinner />;
  if (jobs.error) return <ErrorBox error={jobs.error} />;
  if (isScopeRefused(caps.data, 'queue')) return <ScopeRefusedState icon={ListChecks} what="queue" />;
  if (!jobs.data?.length) return <EmptyState icon={ListChecks} title={t('emptyTitle')} description={t('emptyDescription')} />;

  const kinds = jobs.data.map((j) => kindOf(j.status));
  const unknown = [...new Set(jobs.data.map((j) => j.status).filter((x) => kindOf(x) === undefined))];
  return (
    <div className="flex h-full flex-col">
    {/* PageHeader stays a shrink-0 sibling above StatStrip — the scroll cab below it is what shrinks. */}
    <div className="shrink-0">
      <PageHeader title={t('title')} description={t('description')} />
    </div>
    <StatStrip items={[
      { label: statusLabel(jobWordOf('pending')), value: String(kinds.filter((k) => k === 'pending').length) },
      ...Object.entries(CARDS).map(([kind, key]) => ({ label: t(key), value: String(kinds.filter((k) => k === kind).length) })),
      ...unknown.map((x) => ({ label: x, value: String(jobs.data!.filter((j) => j.status === x).length) })),
    ]} />
    <div className="min-h-0 flex-1 overflow-auto p-4">
      <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        {/* record-dot, not live-dot: standalone freshness note (not inside a Badge) — the list
            auto-refreshes every 3s, the pulse is decorative, status is also shown as text.
            .live-dot is reserved for the pulse inside Badge/StatusBadge (see index.css). */}
        <span className="record-dot record-dot--live" aria-hidden />
        {t('liveStatus', { count: jobs.data.length })}
      </div>
      <div className="overflow-x-auto rounded-md border border-border bg-background">
        <table className="w-full font-mono text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="py-1.5 pl-3 pr-3 font-medium">{t('colId')}</th>
              <th className="py-1.5 pr-3 font-medium">{t('colType')}</th>
              <th className="py-1.5 pr-3 font-medium">{t('colStatus')}</th>
              <th className="py-1.5 pr-3 font-medium">{t('colAttempts')}</th>
              {canRetry && <th className="py-1.5 pr-3 font-medium" />}
            </tr>
          </thead>
          {/* Queue rows appear as if being appended to the journal in order (journal-append feel). */}
          <Stagger as={motion.tbody}>
            {jobs.data.map((j) => (
              <StaggerItem as={motion.tr} key={j.id} className="border-b border-border/60 last:border-b-0">
                <td className="py-1.5 pl-3 pr-3 text-xs">
                  <span aria-hidden className="mr-1 text-brand">›</span>{j.id}
                </td>
                <td className="py-1.5 pr-3">{j.type}</td>
                <td className="py-1.5 pr-3">
                  <span className="inline-flex items-center gap-1.5">
                    <StatusGlyph s={j.status} />
                    <Badge tone={lookOf(j.status).tone}>{statusLabel(jobWordOf(j.status))}</Badge>
                  </span>
                  {/* No Retry for a job in doubt: its work may have happened, and a second run may repeat it. The
                      row says what a person has to find out first, and where the engine's own answer is. */}
                  {kindOf(j.status) === 'uncertain' && (
                    <div className="mt-0.5 max-w-xs truncate text-[11px] text-muted-foreground" title={t('inDoubtTitle')}>{t('inDoubtNote')}</div>
                  )}
                </td>
                <td className="py-1.5 pr-3">{j.attempts}</td>
                {canRetry && (
                  <td className="py-1.5 pr-3">
                    {/* Only failed (dead-letter) jobs can be retried — the server enforces the same
                        rule (double-run protection), the button is only for visibility. */}
                    {kindOf(j.status) === 'failed' && (
                      <Btn size="xs" variant="outline" disabled={busyId !== null} onClick={() => retry(j.id)}
                        title={t('retryTitle')}>
                        <RotateCcw size={11} /> {t('retryButton')}
                      </Btn>
                    )}
                  </td>
                )}
              </StaggerItem>
            ))}
          </Stagger>
        </table>
      </div>
    </div>
    </div>
  );
}
