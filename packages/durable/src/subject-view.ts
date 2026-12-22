/**
 * Subject scoping, built ONCE next to `withOrg`/`withOrgStorage`, so every door (REST, chat, AG-UI,
 * MCP) that hands an end user a journal or a memory hands them the same view.
 *
 * The rule the per-route gates spelled out 29 times, and missed on the routes nobody opened: an end
 * user reaches a run or a thread only when its recorded owner IS that user. Written as a view rather
 * than a check, so a route that forgets to ask still gets nothing foreign — the reader it holds cannot
 * produce it.
 *
 * OWNERLESS IS FAIL-CLOSED. A run whose store row names no end user, or a thread whose store cannot
 * say who owns it (`getThreadResource` absent), belongs to nobody the view can prove is this user, so
 * it is not this user's. That is the difference from the gates, which pass on an unknown owner — and
 * the reason an operator-started run was readable by any end user who guessed its id.
 *
 * A KEY IS READ THROUGH ITS RUN. `get` answers only for a key under a run this user owns — and a run
 * id may contain ':', so one key can sit under several. Every run it could belong to must be this
 * user's, and there must be at least one; a key under no run (registry rows aside) is nobody's. The
 * other readings are exploitable: "the longest prefix wins" lets a user name a run `<victim>:wf` and
 * claim the victim's `:wf:` steps. Under "all of them", naming a run after someone's prefix can block
 * a read and can never make one.
 *
 * THE ROOT IS NOT A PARTITION. Organization rows live physically in the root under `org:<id>:`. An
 * end user served from the root (no organization bound) must see the root's own rows and no
 * organization's; `root: true` hides every id carrying the organization prefix.
 *
 * Staff never get this view: operators work across their scope by design.
 */
import type { Journal, JournalReader, RunSummary } from './journal.js';
import type { Memory } from './memory.js';
import { userIdOf, type SubjectViewBrand } from './run-identity.js';
import { storeRunOwnerOf } from './store-run-view.js';
import { StoreValueError } from './store/errors.js';
import { threadOwnerOf } from './thread-owner.js';
import { isOrganizationKey } from './organization.js';
import { refuseUnknownNames } from '@gnldev/options';
import { SUBJECT_JOURNAL_NAMES, SUBJECT_MEMORY_NAMES } from './option-names.js';
import { hidingView } from './journal-view.js';
import { linkMarkOf, linkPersonView } from './bundled-store.js';

export interface SubjectViewOptions {
  /** The wrapped store is the unscoped root, which physically holds every organization's rows. */
  root?: boolean;
}

export interface SubjectMemoryOptions extends SubjectViewOptions {
  /**
   * The RAW journal that holds the threads' owner records. A thread is this user's when
   * `threadOwnerOf(journal, memory, threadId)` says so — the same question, with the same arguments,
   * that the engine's gate and the erasure ask. Required: a view that asked the memory instead
   * (`getThreadResource`) disagreed with the gate about exactly the threads that matter.
   */
  journal: Journal;
}

/** A forwarding view (the memory's): overrides win, everything else is the target's own, bound to the target. */
function view<T extends object>(target: T, overrides: Record<PropertyKey, unknown>): T {
  return new Proxy(target, {
    get(t, prop) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop];
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
    has: (t, prop) => (Object.prototype.hasOwnProperty.call(overrides, prop) ? overrides[prop] !== undefined : Reflect.has(t, prop)),
  });
}

export function withSubjectJournal<J extends Journal & Partial<JournalReader>>(journal: J, subject: string, opts: SubjectViewOptions = {}): J & SubjectViewBrand {
  refuseUnknownNames('withSubjectJournal', opts, SUBJECT_JOURNAL_NAMES);
  if (!subject) throw new Error('@gnldev/durable: withSubjectJournal needs a non-empty subject');
  const foreignKey = (key: string) => opts.root === true && isOrganizationKey(key);
  // ONE owner lookup per run for the view's lifetime (a view is built per request): the key rule
  // below asks about every ':'-prefix of every key. The owner is the STORE's (`storeRunOwnerOf`,
  // store-run-view.ts — the same `runs` row `runOwnerOf` gives every gate); the journal no longer holds
  // a run's `:input`. A store that cannot answer is 'error' (fail closed); a prefix no run can be named
  // (the store refuses it as an id) is no run.
  const owners = new Map<string, Promise<{ owner: string | undefined } | undefined | 'error'>>();
  const inputOf = (runId: string) => {
    let p = owners.get(runId);
    if (!p) {
      p = storeRunOwnerOf(journal, runId).then(
        (o) => (o.state === 'missing' ? undefined : o.state === 'unreadable' ? ('error' as const) : { owner: userIdOf(o.owner) }),
        (e) => (e instanceof StoreValueError ? undefined : ('error' as const)),
      );
      owners.set(runId, p);
    }
    return p;
  };
  const ownerOf = async (runId: string): Promise<string | undefined> => {
    const v = await inputOf(runId);
    return v === 'error' ? undefined : v?.owner;
  };
  const mine = async (runId: string) => !foreignKey(runId) && (await ownerOf(runId)) === subject;
  // Every run `key` could belong to: each ':'-bounded prefix the store holds a run row for. (A workflow run's status is
  // its run's row on the store, read through this view's person port, B8: no `wfrun:` key is written.)
  const keyIsMine = async (key: string): Promise<boolean> => {
    if (foreignKey(key)) return false;
    const base = key;
    let claimed = false;
    for (let i = base.indexOf(':'); i > 0; i = base.indexOf(':', i + 1)) {
      const runId = base.slice(0, i);
      const input = await inputOf(runId);
      if (input === 'error') return false;
      if (input === undefined) continue;
      if (input.owner !== subject) return false;
      claimed = true;
    }
    return claimed;
  };
  // A listing's summary does not carry its owner (the journal no longer holds `:input`): each listed run
  // is kept only when the store says it is this user's.
  const visible = async (runs: RunSummary[]) => {
    const out: RunSummary[] = [];
    for (const r of runs) if (await mine(r.runId)) out.push(r);
    return out;
  };
  // Every read by key follows `keyIsMine` (journal-view.ts); the reads by run are answered here.
  const out = hidingView(journal, {
    hides: async (key) => !(await keyIsMine(key)),
    hidesPrefix: foreignKey,
    // The brand: decisions (run-identity.ts, cancelWorkflowRun) refuse a view at runtime too. The link's own
    // property is the source's (a Proxy must report it as its target does); the port is the view's own (below).
    marks: { __gnlSubjectView: true, ...linkMarkOf(journal) },
    runs: {
      readRun: journal.readRun ? async (runId: string) => ((await mine(runId)) ? journal.readRun!(runId) : []) : undefined,
      readRunStats: journal.readRunStats
        ? async (runId: string) => ((await mine(runId)) ? journal.readRunStats!(runId) : { entries: 0, bytes: 0 })
        : undefined,
      listRuns: journal.listRuns ? async () => visible(await journal.listRuns!()) : undefined,
      listRunsPaged: journal.listRunsPaged
        ? async (q?: Parameters<NonNullable<JournalReader['listRunsPaged']>>[0]) => {
            const page = await journal.listRunsPaged!({ ...q, resourceId: subject });
            return { ...page, items: await visible(page.items) };
          }
        : undefined,
      // A count across every owner is exactly what this view withholds — and so is a feed of every
      // owner's changed runs, or every owner's quiet runs.
      countRunsByStatus: undefined,
      countRuns: undefined,
      listRunsChangedSince: undefined,
    },
  }) as J & SubjectViewBrand;
  // The store's reads through this view are the PERSON view's (`personView`): only this subject's runs, so a run
  // of another person reads as absent, never as a refusal for want of a port.
  linkPersonView(out, journal, subject, { root: opts.root === true });
  return out;
}

export function withSubjectMemory<M extends Memory>(memory: M, subject: string, opts: SubjectMemoryOptions): M {
  refuseUnknownNames('withSubjectMemory', opts, SUBJECT_MEMORY_NAMES);
  if (!subject) throw new Error('@gnldev/durable: withSubjectMemory needs a non-empty subject');
  if (!opts?.journal) throw new Error('@gnldev/durable: withSubjectMemory needs the raw journal that holds the thread owner records (`{ journal }`)');
  const foreign = (threadId: string) => opts.root === true && isOrganizationKey(threadId);
  // ONE question for reading, listing, the engine's gate and erasure: `threadOwnerOf` (thread-owner.ts).
  // Unreadable is not this user's (a view fails closed; the gate, which writes, propagates instead).
  const mine = async (threadId: string): Promise<boolean> => {
    if (foreign(threadId)) return false;
    try { return (await threadOwnerOf(opts.journal, memory, threadId)).owner === subject; } catch { return false; }
  };
  // The memory's listing proposes, the owner record decides: a thread is listed only when it can be read.
  const own = async () => {
    const rows = memory.listThreads ? await memory.listThreads({ resourceId: subject }) : [];
    const out: typeof rows = [];
    for (const r of rows) if (await mine(String((r as { id?: unknown })?.id ?? ''))) out.push(r);
    return out;
  };
  return view(memory, {
    getMessages: async (threadId: string, o?: Parameters<Memory['getMessages']>[1]) =>
      ((await mine(threadId)) ? memory.getMessages(threadId, o?.resourceId !== undefined ? { ...o, resourceId: subject } : o) : []),
    getWorkingMemory: memory.getWorkingMemory
      ? async (threadId: string) => ((await mine(threadId)) ? memory.getWorkingMemory!(threadId) : undefined)
      : undefined,
    // The paged reader too (`Memory.getMessagesPage`): another person's thread reads as empty, as `getMessages` does.
    getMessagesPage: memory.getMessagesPage
      ? async (threadId: string, o?: Parameters<NonNullable<Memory['getMessagesPage']>>[1]) => ((await mine(threadId)) ? memory.getMessagesPage!(threadId, o) : { items: [] })
      : undefined,
    listThreads: async () => own(),
    listAllThreads: async () => own(),
  });
}
