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

/** Batches still moving through the pipeline (not yet stocked, not written off). */
export function activeBatches(batches: Batch[]): Batch[] {
    return (batches || []).filter((b) => !isStocked(b) && !isLoss(b));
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

// ---------- Outcomes: Studio Improv, Studio Seconds, Kept, Loss ----------

/**
 * Not every skein sells as the color it was dyed as. The call is made when the
 * skeins are dry / being labeled, and stamped on the batch as `outcome`:
 *   * 'improv'  — didn't turn out as planned (or was played with): sold under
 *                 the "Studio Improv" listings.
 *   * 'seconds' — visual oopsies, sold at a discount under "Studio Seconds".
 *   * 'kept'    — for the studio, not for sale (sample wall, reference,
 *                 giveaway…). Stays on the board while it's dried/labeled but
 *                 never counts as stock; its cost is tracked as kept, not lost.
 *                 Gradient and dye-square tray batches are kept automatically.
 *   * 'loss'    — can't be sold (too tangled…): written off. Leaves the board
 *                 and stock; its cost is tracked as a loss.
 * Improv and Seconds count as their own COLOR everywhere sales and stock are
 * matched (Demand, On hand, packing slips), not as the recipe. The recipe link
 * is kept so the card can still say what it was dyed as.
 */
export type BatchOutcome = 'improv' | 'seconds' | 'kept' | 'loss';

export const STUDIO_IMPROV = 'Studio Improv';
export const STUDIO_SECONDS = 'Studio Seconds';

export const OUTCOMES: Record<BatchOutcome, { label: string; emoji: string; suffix: string; help: string }> = {
    improv: { label: STUDIO_IMPROV, emoji: '🎲', suffix: 'SI', help: "Didn't turn out as planned, or just playing around" },
    seconds: { label: STUDIO_SECONDS, emoji: '🏷️', suffix: 'SS', help: 'Visual oopsies, sold at a discount' },
    kept: { label: 'Kept', emoji: '📌', suffix: 'K', help: 'For the studio, not for sale: sample wall, reference, giveaway…' },
    loss: { label: 'Loss', emoji: '🗑️', suffix: 'L', help: "Can't be sold (too tangled…) — written off" },
};

/** Colors that are sold and stocked but never dyed on purpose (never suggested). */
export const OUTCOME_COLORS = [STUDIO_IMPROV, STUDIO_SECONDS];

/**
 * Gradient and dye-square trays (made by the Queue with no recipe and a
 * "… Gradient" / "… Dye Square" name) are studio reference, never sold.
 */
export const isReferenceTray = (b: any): boolean =>
    !!b && !b.recipeId && /\s(Gradient|Dye Square)$/i.test(String(b.colorway || b.recipeName || '').trim());

const explicitOutcome = (b: any): BatchOutcome | null =>
    b?.outcome && b.outcome in OUTCOMES ? b.outcome : null;

/** The batch's outcome: the one set in the Pipeline, else 'kept' for gradient / dye-square trays. */
export const batchOutcome = (b: any): BatchOutcome | null =>
    explicitOutcome(b) || (isReferenceTray(b) ? 'kept' : null);
/** Kept automatically (a reference tray), not by a mark that can be undone. */
export const isAutoKept = (b: any): boolean => !explicitOutcome(b) && isReferenceTray(b);
export const isLoss = (b: any): boolean => batchOutcome(b) === 'loss';
export const isKept = (b: any): boolean => batchOutcome(b) === 'kept';
/** Never for sale: written off or kept for the studio. Not stock, not coming, not in sold-skein costs. */
export const isOffShelf = (b: any): boolean => isLoss(b) || isKept(b);

/** The color a batch is SOLD as: Studio Improv / Seconds when marked, else its recipe's current name. */
export function batchColorName(b: any, recipes: any[], sketches?: any[]): string {
    const o = batchOutcome(b);
    return o === 'improv' || o === 'seconds' ? OUTCOMES[o].label : currentColorName(b, recipes, sketches);
}

/** Which outcome color a Shopify listing / sale line name is sold as, if any. */
export function outcomeColorOfName(name: any): string | null {
    const t = String(name ?? '');
    if (/\bstudio\s+improv\b/i.test(t)) return STUDIO_IMPROV;
    if (/\bstudio\s+seconds?\b/i.test(t)) return STUDIO_SECONDS;
    return null;
}

type SplitBatch = Record<string, any>;

/** "B-007" → "B-007-SI" (then "-SI2", "-SI3"… if that's taken by an earlier split). */
function splitBatchId(batchId: string, suffix: string, taken: string[]): string {
    const used = new Set(taken);
    for (let n = 1; ; n++) {
        const id = `${batchId}-${suffix}${n === 1 ? '' : n}`;
        if (!used.has(id)) return id;
    }
}
const qtyOf = (y: any) => parseInt(String(y?.quantity ?? 0)) || 0;
export const skeinsOf = (b: SplitBatch) =>
    b.yarnDetails?.length ? b.yarnDetails.reduce((s: number, y: any) => s + qtyOf(y), 0) : parseInt(String(b.skeins)) || 0;

/**
 * Give some skeins of a batch an outcome. `qty[i]` is how many skeins of
 * `yarnDetails[i]` (for a batch without yarn details, `qty[0]` is a plain
 * skein count). All of them → the batch itself is marked; some → returns
 * [kept, split] with costs divided per skein. `extra` is stamped on the
 * marked batch (e.g. outcomeNote). Returns null when nothing is moved.
 */
export function splitOutcome(
    batch: SplitBatch, outcome: BatchOutcome, qty: number[], newId: number,
    takenBatchIds: string[] = [], extra: Record<string, any> = {},
): SplitBatch[] | null {
    const details: any[] = batch.yarnDetails?.length ? batch.yarnDetails : [];
    const total = skeinsOf(batch);
    const want = details.length
        ? details.map((y, i) => Math.max(0, Math.min(qtyOf(y), Math.round(qty[i] || 0))))
        : [Math.max(0, Math.min(total, Math.round(qty[0] || 0)))];
    const moved = want.reduce((s, n) => s + n, 0);
    const mark = { outcome, outcomeAt: new Date().toISOString(), ...extra };
    if (moved <= 0) return null;
    if (moved >= total) return [{ ...batch, ...mark }];

    // Per-skein costs when the batch has them; otherwise an even split.
    const cb: any = batch.costBreakdown || null;
    const per: any[] = Array.isArray(cb?.skeinDetails) ? cb.skeinDetails : [];
    const take = new Map<string, number>();
    details.forEach((y, i) => {
        const k = `${y.base}||${Number(y.hankSize) || 0}`;
        take.set(k, (take.get(k) || 0) + want[i]);
    });
    const keptPer: any[] = [];
    const splitPer: any[] = [];
    for (const d of per) {
        const k = `${d.base}||${Number(d.hankSize) || 0}`;
        const n = take.get(k) || 0;
        if (n > 0) { splitPer.push(d); take.set(k, n - 1); } else keptPer.push(d);
    }
    const sum = (a: any[]) => a.reduce((s, d) => s + (Number(d.cost) || 0), 0);
    const totalCost = Number(batch.totalCost) || 0;
    const exact = per.length === total && splitPer.length === moved;
    const splitCost = exact ? sum(splitPer) : (totalCost * moved) / total;
    const keptCost = totalCost - splitCost;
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
    const splitDetails = details.map((y, i) => ({ ...y, quantity: want[i] })).filter((y) => qtyOf(y) > 0);
    const kept = {
        ...batch,
        skeins: keptSkeins,
        ...(details.length ? { yarnDetails: keptDetails } : {}),
        ...(cb ? { costBreakdown: share(keptSkeins / total, keptCost, keptSkeins, keptPer) } : {}),
        ...(batch.totalCost != null ? { totalCost: round(keptCost), costPerSkein: round(keptCost / keptSkeins) } : {}),
    };
    const split = {
        ...batch,
        ...mark,
        id: newId,
        skeins: moved,
        ...(batch.batchId ? { batchId: splitBatchId(String(batch.batchId), OUTCOMES[outcome].suffix, takenBatchIds) } : {}),
        ...(details.length ? { yarnDetails: splitDetails } : {}),
        ...(cb ? { costBreakdown: share(moved / total, splitCost, moved, splitPer) } : {}),
        ...(batch.totalCost != null ? { totalCost: round(splitCost), costPerSkein: round(splitCost / moved) } : {}),
        // The split-off skeins start with no notes of their own.
        batchNotes: '',
        notesUsedAt: null,
    };
    return [kept, split];
}
