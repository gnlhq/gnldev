// The stand-ins of the three `mongo-schema` tests (memory, scheduler, system) record the whole documents the domains write and check
// every field against the collection's `$jsonSchema`, with no server. An upsert reaches them as an UPDATE PIPELINE; this works out, as a
// server would, the document a NEW key gets from it: the old shape (`[{ $set }]`) and the first-wins one (`[{ $replaceWith: { $cond:
// [BEING_MADE, { $mergeObjects: ['$$ROOT', made] }, '$$ROOT'] } }, { $set: { fence … } }]`). The expressions the store's helpers use are
// evaluated on a document that is being made (it has no `_id`, no fields): `$$NOW` a Date, `$literal`, `$add` of a time and a number a Date,
// `$ifNull`, `$cond`, `$eq` of `$type`, `$mergeObjects`, a field path, `$$ROOT`, `$$REMOVE`. An expression it does not know FAILS, so the check
// is never thinner than the pipeline is (nothing is skipped silently).
const REMOVE = Symbol('REMOVE');
type Doc = Record<string, unknown>;

const isBson = (v: unknown): boolean => v !== null && typeof v === 'object' && '_bsontype' in (v as object);

function evaluate(e: unknown, root: Doc): unknown {
  if (e === '$$NOW') return new Date();
  if (e === '$$ROOT') return { ...root };
  if (e === '$$REMOVE') return REMOVE;
  if (typeof e === 'string') return e.startsWith('$') ? root[e.slice(1)] : e;
  if (e === null || typeof e !== 'object' || e instanceof Date || isBson(e) || Array.isArray(e)) return e;
  const o = e as Doc;
  const keys = Object.keys(o);
  if (keys.length === 1 && keys[0]!.startsWith('$')) {
    const op = keys[0]!;
    const a = o[op];
    switch (op) {
      case '$literal': return a;
      case '$ifNull': { const [x, y] = a as unknown[]; const v = evaluate(x, root); return v === undefined || v === null ? evaluate(y, root) : v; }
      case '$cond': { const [c, t, f] = a as unknown[]; return evaluate(c, root) === true ? evaluate(t, root) : evaluate(f, root); }
      case '$eq': { const [x, y] = a as unknown[]; return evaluate(x, root) === evaluate(y, root); }
      case '$type': return evaluate(a, root) === undefined ? 'missing' : 'present';
      case '$add': {
        const [x, y] = (a as unknown[]).map((v) => evaluate(v, root));
        if (x instanceof Date) return new Date(x.getTime() + Number(y));
        return Number(x) + Number(y);
      }
      case '$mergeObjects': return Object.assign({}, ...(a as unknown[]).map((v) => evaluate(v, root)));
      default: throw new Error(`mongo-upsert-document: the stand-in does not know the expression ${op}; teach it here rather than skip the check`);
    }
  }
  // A plain object of expressions (the `made` fields): each value evaluated.
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, evaluate(v, root)]));
}

/** The document an upsert's pipeline makes of a key that is absent (undefined: the update is not a pipeline). */
export function newDocumentOf(update: unknown): Doc | undefined {
  if (!Array.isArray(update)) return undefined;
  let doc: Doc = {};
  for (const stage of update as Doc[]) {
    if ('$set' in stage || '$addFields' in stage) {
      const set = (stage.$set ?? stage.$addFields) as Doc;
      const next: Doc = { ...doc };
      for (const [k, v] of Object.entries(set)) { const r = evaluate(v, doc); if (r === REMOVE || r === undefined) delete next[k]; else next[k] = r; }
      doc = next;
    } else if ('$replaceWith' in stage) {
      const r = evaluate(stage.$replaceWith, doc);
      if (r === null || typeof r !== 'object') throw new Error('mongo-upsert-document: $replaceWith did not make a document');
      doc = { ...(r as Doc) };
    } else {
      throw new Error(`mongo-upsert-document: the stand-in does not know the stage ${Object.keys(stage).join(',')}`);
    }
  }
  return doc;
}

/** The whole documents a `bulkWrite`'s operations make: an upsert through a pipeline, or an insert; a counter's `$inc` is not one. */
export function bulkDocumentsOf(ops: unknown[]): Doc[] {
  const out: Doc[] = [];
  for (const op of ops as Array<{ updateOne?: { update: unknown; upsert?: boolean }; insertOne?: { document: Doc } }>) {
    if (op.updateOne && op.updateOne.upsert && Array.isArray(op.updateOne.update)) out.push(newDocumentOf(op.updateOne.update)!);
    else if (op.insertOne) out.push(op.insertOne.document);
    else if (!op.updateOne) throw new Error('mongo-upsert-document: the stand-in does not know this bulk operation');
  }
  return out;
}
