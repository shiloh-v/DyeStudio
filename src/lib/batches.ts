import { currentColorName } from './recipeMatch';
import type { Batch } from '../types';

/**
 * The terminal pipeline stage. A batch here is FINISHED STOCK — dyed, labeled,
 * and sitting in inventory ready to sell. It is NOT a realized sale: actual
 * sales/revenue will come from the Shopify integration later.
 *
 * Back-compat: batches created before the Sold→Stocked rename still carry the
 * legacy status 'sold'. We treat both as "stocked" everywhere so the app is
 * correct whether or not the one-time data migration has run. New code only
 * ever writes 'stocked'.
 */
export const STOCKED_STATUS = 'stocked';
export const LEGACY_STOCKED_STATUS = 'sold';

export function isStocked(batch: { status?: string } | null | undefined): boolean {
    return batch?.status === STOCKED_STATUS || batch?.status === LEGACY_STOCKED_STATUS;
}

/** Batches that are finished stock (incl. legacy 'sold'). */
export function stockedBatches(batches: Batch[]): Batch[] {
    return (batches || []).filter(isStocked);
}

/** Batches still moving through the pipeline (not yet stocked). */
export function activeBatches(batches: Batch[]): Batch[] {
    return (batches || []).filter((b) => !isStocked(b));
}

/**
 * True when a dye session already has batches in the Pipeline, i.e. it was
 * finished. Older batches predate `sourceSessionId`, so also match the
 * "...session: <name>" note every finished batch carries.
 *
 * Use this alongside `session.archived`: the flag lives on the session row and
 * can be wiped by a save from another tab/device holding a stale copy, but the
 * batches are proof the session was finished — so it must never be finished
 * (batches created, inventory deducted) a second time.
 */
export function sessionHasBatches(
    session: { id?: any; name?: string } | null | undefined,
    batches: Array<{ sourceSessionId?: any; notes?: string }>,
): boolean {
    if (!session) return false;
    return (batches || []).some((b) =>
        (b.sourceSessionId != null && String(b.sourceSessionId) === String(session.id))
        || (!!session.name && (b.notes || '').endsWith(`session: ${session.name}`)));
}

/** A session is done if it's flagged archived OR its batches already exist. */
export function isSessionFinished(
    session: { id?: any; name?: string; archived?: boolean | null } | null | undefined,
    batches: Array<{ sourceSessionId?: any; notes?: string }>,
): boolean {
    return !!session && (!!session.archived || sessionHasBatches(session, batches));
}

// ---------- Studio Improv ----------

/**
 * Skeins that didn't turn out as planned (or were played with) are sold under
 * the "Studio Improv" listings instead of their recipe's color. The call is
 * made at labeling: the batch gets `studioImprov: true`, and from then on it
 * counts as the "Studio Improv" color everywhere sales and stock are matched
 * (Demand, On hand, packing slips), not as the recipe it was dyed from. The
 * recipe link is kept so the card can still say what it was dyed as.
 */
export const STUDIO_IMPROV = 'Studio Improv';

export const isStudioImprov = (b: { studioImprov?: any } | null | undefined): boolean => !!b?.studioImprov;

/** The color a batch is SOLD as: Studio Improv when flagged, else its recipe's current name. */
export function batchColorName(b: any, recipes: any[], sketches?: any[]): string {
    return isStudioImprov(b) ? STUDIO_IMPROV : currentColorName(b, recipes, sketches);
}

/** Shopify listing / sale line names sold as Studio Improv. */
export const isStudioImprovName = (name: any): boolean => /\bstudio\s+improv\b/i.test(String(name ?? ''));

type SplitBatch = Record<string, any>;

/** "B-007" → "B-007-SI" (then "-SI2", "-SI3"… if that's taken by an earlier split). */
function improvBatchId(batchId: string, taken: string[]): string {
    const used = new Set(taken);
    for (let n = 1; ; n++) {
        const id = `${batchId}-SI${n === 1 ? '' : n}`;
        if (!used.has(id)) return id;
    }
}
const qtyOf = (y: any) => parseInt(String(y?.quantity ?? 0)) || 0;
const skeinsOf = (b: SplitBatch) =>
    b.yarnDetails?.length ? b.yarnDetails.reduce((s: number, y: any) => s + qtyOf(y), 0) : parseInt(String(b.skeins)) || 0;

/**
 * Split some skeins of a batch off as Studio Improv. `improvQty[i]` is how many
 * skeins of `yarnDetails[i]` go to improv (for a batch without yarn details,
 * `improvQty[0]` is a plain skein count). All of them → the batch itself is
 * flagged; some → returns [kept, improv] with costs divided per skein.
 * Returns null when nothing is moved.
 */
export function splitStudioImprov(batch: SplitBatch, improvQty: number[], newId: number, takenBatchIds: string[] = []): SplitBatch[] | null {
    const details: any[] = batch.yarnDetails?.length ? batch.yarnDetails : [];
    const total = skeinsOf(batch);
    const want = details.length
        ? details.map((y, i) => Math.max(0, Math.min(qtyOf(y), Math.round(improvQty[i] || 0))))
        : [Math.max(0, Math.min(total, Math.round(improvQty[0] || 0)))];
    const moved = want.reduce((s, n) => s + n, 0);
    if (moved <= 0) return null;
    if (moved >= total) return [{ ...batch, studioImprov: true }];

    // Per-skein costs when the batch has them; otherwise an even split.
    const cb: any = batch.costBreakdown || null;
    const per: any[] = Array.isArray(cb?.skeinDetails) ? cb.skeinDetails : [];
    const take = new Map<string, number>();
    details.forEach((y, i) => {
        const k = `${y.base}||${Number(y.hankSize) || 0}`;
        take.set(k, (take.get(k) || 0) + want[i]);
    });
    const keptPer: any[] = [];
    const improvPer: any[] = [];
    for (const d of per) {
        const k = `${d.base}||${Number(d.hankSize) || 0}`;
        const n = take.get(k) || 0;
        if (n > 0) { improvPer.push(d); take.set(k, n - 1); } else keptPer.push(d);
    }
    const sum = (a: any[]) => a.reduce((s, d) => s + (Number(d.cost) || 0), 0);
    const totalCost = Number(batch.totalCost) || 0;
    const exact = per.length === total && improvPer.length === moved;
    const improvCost = exact ? sum(improvPer) : (totalCost * moved) / total;
    const keptCost = totalCost - improvCost;
    const share = (skeinFrac: number, cost: number, skeins: number, skeinDetails: any[]) => {
        if (!cb) return undefined;
        // Parts (yarn, dye…) follow the cost share so they still add up to the total.
        const frac = totalCost > 0 ? cost / totalCost : skeinFrac;
        const out: any = {};
        for (const [k, v] of Object.entries(cb)) out[k] = typeof v === 'number' ? v * frac : v;
        return { ...out, total: cost, perSkein: skeins ? cost / skeins : 0, skeins, skeinDetails: exact ? skeinDetails : cb.skeinDetails && [] };
    };
    const round = (n: number) => Math.round(n * 100) / 100;

    const keptSkeins = total - moved;
    const keptDetails = details.map((y, i) => ({ ...y, quantity: qtyOf(y) - want[i] })).filter((y) => qtyOf(y) > 0);
    const improvDetails = details.map((y, i) => ({ ...y, quantity: want[i] })).filter((y) => qtyOf(y) > 0);
    const kept = {
        ...batch,
        skeins: keptSkeins,
        ...(details.length ? { yarnDetails: keptDetails } : {}),
        ...(cb ? { costBreakdown: share(keptSkeins / total, keptCost, keptSkeins, keptPer) } : {}),
        ...(batch.totalCost != null ? { totalCost: round(keptCost), costPerSkein: round(keptCost / keptSkeins) } : {}),
    };
    const improv = {
        ...batch,
        id: newId,
        studioImprov: true,
        skeins: moved,
        ...(batch.batchId ? { batchId: improvBatchId(String(batch.batchId), takenBatchIds) } : {}),
        ...(details.length ? { yarnDetails: improvDetails } : {}),
        ...(cb ? { costBreakdown: share(moved / total, improvCost, moved, improvPer) } : {}),
        ...(batch.totalCost != null ? { totalCost: round(improvCost), costPerSkein: round(improvCost / moved) } : {}),
        // The split-off skeins start with no notes of their own.
        batchNotes: '',
        notesUsedAt: null,
    };
    return [kept, improv];
}
