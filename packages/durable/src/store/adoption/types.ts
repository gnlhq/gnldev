// The adoption domain's typed input and result (design §7e "Adopting the root's rows into an organization", `gnl
// adopt-org`; PL27, AD2, AD5–AD8, AD10). One operation: the root scope's rows of the moved tables become the rows of
// ONE organization (`org_id` '' → :o, no id changes), in ONE transaction, refused whole on a twin the organization
// holds. Called on the RAW STORE (the root's rows are read and the organization's written): a port bound to an
// organization, to the root or to a person is refused.

/** "adopt the root into an organization" (today `Storage.adoptIntoOrg`, `contract/storage.ts`). */
export interface AdoptRootInput {
  /** The store itself (absent) or its raw port. */
  readonly via?: unknown;
  /** The organization that receives the root's rows; never `''`. */
  readonly orgId: string;
  /** The same checks, the same twin reads and the same counts; nothing is written and no transaction is opened. */
  readonly dryRun?: boolean;
  /** No `organizations` row is required: the first-use insert makes it (today's `allowUnregistered`). */
  readonly allowUnregistered?: boolean;
  /** A root run in flight does not refuse the adoption (today's `allowInFlight`: its worker is known to be gone). */
  readonly allowInFlight?: boolean;
}

export interface AdoptRootResult {
  readonly orgId: string;
  readonly dryRun: boolean;
  /** Rows that left the root, by today's buckets (`runs`, `memory`, `vectors`, `cache`, `meta`); a bucket with none is absent. */
  readonly moved: Record<string, number>;
  /** The same rows by table. */
  readonly byTable: Record<string, number>;
  /** Rows of the moved tables that already belonged to an organization (any), left alone. */
  readonly alreadyScoped: number;
}

/** The adoption domain's operations (`store.adoption`). */
export interface AdoptionOps {
  /** The root's rows of the moved tables into `orgId`, in one transaction (a dry run: no write). */
  adoptRoot(i: AdoptRootInput): Promise<AdoptRootResult>;
}
