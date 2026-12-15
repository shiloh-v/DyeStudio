// Demand analytics — turns imported Shopify sale lines into "what sells, what's
// running low, what to dye next".
//
// Every sale line is resolved to (colorway, yarn base, skein size) — a "combo".
// Resolution order: a manual mapping saved in Settings (settings.shopifyMap,
// keyed by the normalized line name) wins field by field, then auto-matching:
//   * colorway = the longest recipe (or kit) name found in the line name
//   * base     = a Yarn Bases catalog myName/supplierName in the text, else a
//                yarn-weight word that only one base has ("DK" → Luna DK)
//   * size     = "50g" / "Mini" / "Half skein"… else the base's largest size
// Mappings are applied at read time, so fixing one re-labels all history.

import type { Batch, Kit, Recipe, Settings, YarnBase } from '../types';
import { canonicalYarnRef, matchesYarnBase } from './yarnMatch';
import { isStocked, isSessionFinished, isOffShelf, batchOutcome, outcomeColorOfName, OUTCOMES, STUDIO_IMPROV } from './batches';
import { isCountable, isOwnBrand, lineRevenue, type SaleLine, type InventorySnapshot } from './shopify';
import { findRecipeByName, recipeNameList, isRetired } from './recipeMatch';
import { sortPansInDyeOrder } from './darkness';
import { earliestDate, onOrderDate, onOrderQty } from './onOrder';

export interface ShopifyMapping {
    // 'improv' / 'seconds' = sold as the Studio Improv / Studio Seconds color
    // (for listings whose name doesn't say so; ones that do match automatically).
    kind?: 'colorway' | 'kit' | 'mixed' | 'oneoff' | 'ignore' | 'improv' | 'seconds';
    recipeId?: number;
    recipeIds?: number[]; // 'mixed': colorways the sales are spread across (none = base only)
    kitId?: number;
    base?: string;
    hankSize?: number;
}

export interface Resolved {
    kind: 'colorway' | 'kit' | 'mixed' | 'oneoff' | 'ignore' | 'unknown';
    recipeId?: number;
    colorway?: string;
    colorways?: { recipeId: number; name: string }[]; // 'mixed' only
    kitId?: number;
    kitName?: string;
    base?: string;
    hankSize?: number;
    sizeAssumed?: boolean;
    manual?: boolean;
}

export interface DemandContext {
    recipes: Recipe[];
    kits: Kit[];
    catalog: YarnBase[];
    sizeMappings: { grams: number; name: string }[];
    map: Record<string, ShopifyMapping>;
}

export function makeContext(recipes: Recipe[], kits: Kit[], settings: Settings | any): DemandContext {
    return {
        recipes: recipes || [],
        kits: kits || [],
        catalog: settings?.yarnBases || [],
        sizeMappings: settings?.sizeMappings || [],
        map: settings?.shopifyMap || {},
    };
}

/** Lower-case, quotes/punctuation → spaces, collapsed. Also the mapping key. */
export const normText = (s: any): string =>
    String(s ?? '')
        .toLowerCase()
        .replace(/[’'"“”()]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

const containsPhrase = (hay: string, needle: string) =>
    !!needle && ` ${hay} `.includes(` ${needle} `);

const SIZE_WORDS: [RegExp, number][] = [
    [/\bmicros?\b/, 10],
    [/\bminis?\b/, 20],
    [/\bhalf\b/, 50],
    [/\bfull\b/, 100],
];

/**
 * Names a recipe can be sold under: its full name plus any quoted nickname in
 * it — `WnF Muted Teal ("Fuzzy")` is listed in Shopify as "Fuzzy Mini".
 */
export function recipeNames(name: any): string[] {
    const out = [normText(name)];
    for (const m of String(name ?? '').matchAll(/["“”']([^"“”']{2,})["“”']/g)) out.push(normText(m[1]));
    return out.filter(Boolean);
}

/** Skein size in grams mentioned in text ("50g", "50s", "Mini", "Half skein"). */
export function sizeFromText(text: string, sizeMappings: { grams: number; name: string }[] = []): number | undefined {
    const t = normText(text);
    const g = t.match(/\b(\d{1,4})\s?(g|gr|gram|grams|s)\b/);
    if (g) return Number(g[1]);
    for (const m of sizeMappings) {
        if (m?.name && containsPhrase(t, normText(m.name))) return Number(m.grams);
    }
    for (const [re, grams] of SIZE_WORDS) if (re.test(t)) return grams;
    return undefined;
}

function largestSize(base?: YarnBase): number | undefined {
    const sizes = (base?.sizes || []).map((s) => Number(s.amount)).filter((n) => n > 0);
    return sizes.length ? Math.max(...sizes) : undefined;
}

function autoBase(text: string, catalog: YarnBase[]): YarnBase | undefined {
    const t = normText(text);
    let best: YarnBase | undefined;
    let bestLen = 0;
    for (const b of catalog) {
        for (const n of [b.myName, b.supplierName, ...(b.aliases || [])]) {
            const nn = normText(n);
            if (nn.length > bestLen && containsPhrase(t, nn)) { best = b; bestLen = nn.length; }
        }
    }
    if (best) return best;
    // A base family word ("nova", "luna"…) with no full-name match means a base
    // that isn't in the catalog yet (e.g. "Nova DK") — don't guess from weight.
    const families = new Set(catalog.map((b) => normText(b.myName).split(' ')[0]).filter(Boolean));
    if (t.split(' ').some((w) => families.has(w))) return undefined;
    // A weight word only one base has ("dk", "bulky", "worsted").
    const byWeight = catalog.filter((b) => b.weight && containsPhrase(t, normText(b.weight)));
    return byWeight.length === 1 ? byWeight[0] : undefined;
}

// Studio one-offs (Misfits, or any listing mapped as a one-off): one-of-a-kind
// skeins sold under a single listing per base. Real stock with real value,
// but never part of dye planning. Studio Improv and Studio Seconds aren't
// one-offs by default: they're colors (batches marked so in the Pipeline).
const ONE_OFF = /\bstudio\s+misfits?\b/i;
export const isOneOffName = (name: string) => ONE_OFF.test(name || '');

/** Resolve a Shopify line name (orders) or variant name (inventory). */
export function resolveName(name: string, ctx: DemandContext): Resolved {
    const key = normText(name);
    const m = ctx.map[key] || {};

    // Studio Improv and Studio Seconds are tracked as colors of their own (no
    // recipe): skeins marked so in the Pipeline are stocked under them, so
    // their sales count against them. A listing named that way matches even if
    // it was mapped to Ignore before; any other mapping (colorway, kit, base
    // only, one-off) still wins.
    const outcomeColor = m.kind === 'improv' ? STUDIO_IMPROV
        : m.kind === 'seconds' ? OUTCOMES.seconds.label
        : !m.kind || m.kind === 'ignore' ? outcomeColorOfName(name) : null;
    if (!outcomeColor && m.kind === 'ignore') return { kind: 'ignore', manual: true };
    if (m.kind === 'oneoff') return { kind: 'oneoff', manual: true };
    if (!m.kind && isOneOffName(name)) return { kind: 'oneoff' };

    let out: Resolved = { kind: 'unknown' };

    if (outcomeColor) {
        out = { kind: 'colorway', colorway: outcomeColor, ...(m.kind === 'improv' || m.kind === 'seconds' ? { manual: true } : {}) };
    } else if (m.kind === 'kit' && m.kitId != null) {
        const kit = ctx.kits.find((k) => Number(k.id) === Number(m.kitId));
        if (kit) out = { kind: 'kit', kitId: kit.id, kitName: kit.name, manual: true };
    } else if (m.kind === 'mixed') {
        // Mixed colors on one base: counts toward that base + size; spread
        // evenly across the chosen colorways, if any.
        const colorways = (m.recipeIds || [])
            .map((id) => ctx.recipes.find((x) => Number(x.id) === Number(id)))
            .filter((r): r is Recipe => !!r)
            .map((r) => ({ recipeId: r.id, name: r.name }));
        out = { kind: 'mixed', colorways, manual: true };
    } else if (m.kind === 'colorway' && m.recipeId != null) {
        const r = ctx.recipes.find((x) => Number(x.id) === Number(m.recipeId));
        if (r) out = { kind: 'colorway', recipeId: r.id, colorway: r.name, manual: true };
    }

    if (out.kind === 'unknown') {
        // Longest recipe or kit name contained in the text wins.
        let bestLen = 0;
        for (const r of ctx.recipes) {
            // Current name, old names (renames), and quoted nicknames of each.
            for (const n of recipeNameList(r).flatMap((x) => recipeNames(x))) {
                if (n.length > bestLen && containsPhrase(key, n)) {
                    bestLen = n.length;
                    out = { kind: 'colorway', recipeId: r.id, colorway: r.name };
                }
            }
        }
        for (const k of ctx.kits) {
            const n = normText(k.name);
            if (n.length >= bestLen && n.length > 0 && containsPhrase(key, n)) {
                bestLen = n.length;
                out = { kind: 'kit', kitId: k.id, kitName: k.name };
            }
        }
    }

    if (out.kind === 'colorway' || out.kind === 'mixed') {
        const baseEntry = m.base
            ? ctx.catalog.find((b) => b.myName === m.base) || ({ myName: m.base } as YarnBase)
            : autoBase(name, ctx.catalog);
        out.base = baseEntry?.myName;
        const size = m.hankSize ?? sizeFromText(name, ctx.sizeMappings);
        if (size) out.hankSize = Number(size);
        else if (baseEntry) {
            out.hankSize = largestSize(baseEntry);
            out.sizeAssumed = out.hankSize != null;
        }
        if (m.base || m.hankSize) out.manual = true;
    }
    return out;
}

/** Fully matched = we know colorway + base + size (or it's a kit / one-off / ignored). */
export function isResolved(r: Resolved): boolean {
    if (r.kind === 'ignore' || r.kind === 'kit' || r.kind === 'oneoff') return true;
    return (r.kind === 'colorway' || r.kind === 'mixed') && !!r.base && !!r.hankSize;
}

// ---------- Units (one skein-level demand entry) ----------

export interface Unit {
    colorway: string;  // '' for base-only sales (mixed colors, no colorway)
    recipeId?: number;
    base: string;      // '' when unknown
    hankSize: number;  // 0 when unknown
    qty: number;
    revenue: number;
    date: string;
    order: string;
    viaKit?: string;
}

export const comboKey = (colorway: string, base: string, hankSize: number) =>
    `${colorway}||${base}||${hankSize || 0}`;

export const comboLabel = (base: string, hankSize: number) =>
    base ? `${base}${hankSize ? ` ${hankSize}g` : ''}` : 'Base not matched';

/** Expand one sale line into skein-level units (kits explode into their colors). */
export function unitsForLine(line: SaleLine, ctx: DemandContext, resolveCache?: Map<string, Resolved>): Unit[] {
    // Import already drops other brands; this also guards rows saved before that.
    if (!isCountable(line) || !isOwnBrand(line.vendor, line.productTitle || line.lineName)) return [];
    let r = resolveCache?.get(line.lineName);
    if (!r) {
        r = resolveName(line.lineName, ctx);
        resolveCache?.set(line.lineName, r);
    }
    const revenue = lineRevenue(line);
    const qty = Number(line.quantity) || 0;
    const common = { date: line.orderDate, order: line.orderName };

    if (r.kind === 'colorway' && r.colorway) {
        return [{ ...common, colorway: r.colorway, recipeId: r.recipeId, base: r.base || '', hankSize: r.hankSize || 0, qty, revenue }];
    }
    if (r.kind === 'mixed') {
        const base = r.base || '', hankSize = r.hankSize || 0;
        const cws = r.colorways || [];
        if (!cws.length) return [{ ...common, colorway: '', base, hankSize, qty, revenue }];
        return cws.map((c) => ({ ...common, colorway: c.name, recipeId: c.recipeId, base, hankSize, qty: qty / cws.length, revenue: revenue / cws.length }));
    }
    if (r.kind === 'kit') {
        const kit = ctx.kits.find((k) => Number(k.id) === Number(r!.kitId));
        const colors = (kit?.colors || []).filter((c: any) => c?.colorwayName);
        const perKit = colors.reduce((s: number, c: any) => s + (Number(c.quantity) || 1), 0);
        if (!perKit) return [];
        return colors.map((c: any) => {
            const each = Number(c.quantity) || 1;
            const recipe = findRecipeByName(ctx.recipes, c.colorwayName);
            const baseRef = c.baseYarn || kit?.baseYarn || '';
            const base = canonicalYarnRef(baseRef, ctx.catalog);
            const entry = ctx.catalog.find((b) => b.myName === base);
            const hank = sizeFromText(baseRef, ctx.sizeMappings) || largestSize(entry) || 0;
            return {
                ...common,
                colorway: recipe?.name || c.colorwayName,
                recipeId: recipe?.id,
                base,
                hankSize: hank,
                qty: qty * each,
                revenue: (revenue * each) / perKit,
                viaKit: kit?.name,
            };
        });
    }
    return [];
}

// ---------- Analytics ----------

export interface Agg { key: string; label: string; colorway?: string; recipeId?: number; base?: string; hankSize?: number; units: number; revenue: number; orders: number; }

function aggregate(units: Unit[], keyFn: (u: Unit) => string, labelFn: (u: Unit) => string): Agg[] {
    const map = new Map<string, Agg & { _orders: Set<string> }>();
    for (const u of units) {
        const k = keyFn(u);
        let a = map.get(k);
        if (!a) {
            a = { key: k, label: labelFn(u), colorway: u.colorway, recipeId: u.recipeId, base: u.base, hankSize: u.hankSize, units: 0, revenue: 0, orders: 0, _orders: new Set() };
            map.set(k, a);
        }
        a.units += u.qty;
        a.revenue += u.revenue;
        a._orders.add(u.order);
    }
    return [...map.values()]
        // Split sales (mixed colors) can leave fractions; keep one decimal.
        .map(({ _orders, ...a }) => ({ ...a, units: Math.round(a.units * 10) / 10, orders: _orders.size }))
        .sort((x, y) => y.units - x.units || y.revenue - x.revenue);
}

export const daysAgo = (today: string, days: number) => {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() - days);
    return d.toISOString().slice(0, 10);
};

/** All units from all lines (resolved once). */
export function allUnits(sales: SaleLine[], ctx: DemandContext): Unit[] {
    const cache = new Map<string, Resolved>();
    return sales.flatMap((l) => unitsForLine(l, ctx, cache));
}

export function windowUnits(units: Unit[], today: string, days: number | null): Unit[] {
    if (!days) return units;
    const from = daysAgo(today, days);
    return units.filter((u) => u.date > from && u.date <= today);
}

// Base-only sales (no colorway) count toward bases but never toward a colorway or combo.
const withColorway = (units: Unit[]) => units.filter((u) => u.colorway);
export const byColorway = (units: Unit[]) => aggregate(withColorway(units), (u) => u.colorway, (u) => u.colorway);
export const byBase = (units: Unit[]) =>
    aggregate(units, (u) => (u.base ? `${u.base}||${u.hankSize}` : '?'), (u) => comboLabel(u.base, u.hankSize));
export const byCombo = (units: Unit[]) =>
    aggregate(withColorway(units), (u) => comboKey(u.colorway, u.base, u.hankSize), (u) => `${u.colorway} · ${comboLabel(u.base, u.hankSize)}`);

/** Last `n` months (YYYY-MM), oldest first, ending with the month of `today`. */
export function lastMonths(today: string, n: number): string[] {
    const [y, m] = today.split('-').map(Number);
    const out: string[] = [];
    for (let i = n - 1; i >= 0; i--) {
        const d = new Date(Date.UTC(y, m - 1 - i, 1));
        out.push(d.toISOString().slice(0, 7));
    }
    return out;
}

export function monthlyUnits(units: Unit[], months: string[], colorway?: string): number[] {
    const idx = new Map(months.map((m, i) => [m, i]));
    const out = months.map(() => 0);
    for (const u of units) {
        if (colorway && u.colorway !== colorway) continue;
        const i = idx.get(u.date.slice(0, 7));
        if (i != null) out[i] += u.qty;
    }
    return out;
}

// ---------- Supply (on hand + in progress) ----------

function batchColorway(b: Batch, recipes: Recipe[]): string {
    const o = batchOutcome(b);
    if (o === 'improv' || o === 'seconds') return OUTCOMES[o].label;
    const r = b.recipeId != null ? recipes.find((x) => String(x.id) === String(b.recipeId)) : undefined;
    return r?.name || b.recipeName || b.colorway || '';
}

/** Skeins per combo from batches matching `pred` (status filter). */
function batchSkeins(batches: Batch[], ctx: DemandContext, pred: (b: Batch) => boolean) {
    const out = new Map<string, { qty: number; firstDate: string }>();
    for (const b of batches || []) {
        if (!pred(b) || isOffShelf(b)) continue; // written-off / kept skeins are neither stock nor coming
        const cw = batchColorway(b, ctx.recipes);
        if (!cw) continue;
        const date = b.soldDate || b.startDate || '';
        for (const y of b.yarnDetails || []) {
            const base = canonicalYarnRef(y.base, ctx.catalog);
            const hank = Number(y.hankSize) || sizeFromText(String(y.base || ''), ctx.sizeMappings) || 0;
            const k = comboKey(cw, base, hank);
            const prev = out.get(k) || { qty: 0, firstDate: date };
            prev.qty += parseInt(String(y.quantity)) || 0;
            if (date && (!prev.firstDate || date < prev.firstDate)) prev.firstDate = date;
            out.set(k, prev);
        }
    }
    return out;
}

export interface Supply {
    onHand: Map<string, number>;
    coming: Map<string, number>;
    source: 'shopify' | 'estimate';
    listed?: Set<string>;   // combos with a live Shopify listing (from the stock upload)
}

/**
 * On hand: the Shopify inventory snapshot when one was uploaded; otherwise an
 * ESTIMATE = stocked skeins − skeins sold since that combo was first stocked.
 * Coming: skeins still in the pipeline (dyeing / drying / ready).
 */
export function computeSupply(
    batches: Batch[],
    units: Unit[],
    ctx: DemandContext,
    snapshot?: InventorySnapshot | null,
    planned?: Map<string, number>
): Supply {
    const coming = new Map<string, number>();
    batchSkeins(batches, ctx, (b) => !isStocked(b)).forEach((v, k) => coming.set(k, v.qty));
    // Skeins already planned in upcoming dye sessions are on their way too, so
    // a restock you've drafted stops being suggested again.
    planned?.forEach((q, k) => coming.set(k, (coming.get(k) || 0) + q));

    const onHand = new Map<string, number>();
    if (snapshot?.rows?.length) {
        const listed = new Set<string>();
        for (const row of snapshot.rows) {
            if (!isOwnBrand(row.vendor, row.name)) continue;
            const r = resolveName(row.name, ctx);
            if (r.kind !== 'colorway' || !r.colorway) continue; // kits are made from stock
            const k = comboKey(r.colorway, r.base || '', r.hankSize || 0);
            onHand.set(k, (onHand.get(k) || 0) + row.available);
            listed.add(k);
        }
        return { onHand, coming, source: 'shopify', listed };
    }

    const stocked = batchSkeins(batches, ctx, isStocked);
    const soldSince = new Map<string, number>();
    for (const u of units) {
        const k = comboKey(u.colorway, u.base, u.hankSize);
        const s = stocked.get(k);
        if (s && u.date >= s.firstDate) soldSince.set(k, (soldSince.get(k) || 0) + u.qty);
    }
    stocked.forEach((v, k) => onHand.set(k, Math.max(0, v.qty - (soldSince.get(k) || 0))));
    return { onHand, coming, source: 'estimate' };
}

// ---------- Planned (not yet dyed) sessions ----------

/**
 * Skeins in upcoming (non-archived) dye sessions. `byCombo` = colorway pans
 * (counted as supply on the way); `byBaseSize` = ALL undyed yarn those
 * sessions will use, incl. gradient (10) and dye-square (25) trays — mirrors
 * DyeSessions' calculatePanNeeds.
 */
export function plannedSkeins(sessions: any[], ctx: DemandContext) {
    const byCombo = new Map<string, number>();
    const byBaseSize = new Map<string, number>();
    const addBase = (base: any, hank: any, q: number) => {
        const b = canonicalYarnRef(base, ctx.catalog);
        const h = Number(hank) || sizeFromText(String(base || ''), ctx.sizeMappings) || 0;
        if (!b || !q) return;
        const k = `${b}||${h}`;
        byBaseSize.set(k, (byBaseSize.get(k) || 0) + q);
        return { b, h };
    };
    for (const s of sessions || []) {
        if (s?.archived) continue;
        for (const pan of s.pans || []) {
            if (pan.type === 'gradientTray') { addBase(pan.gradientYarnBase, pan.gradientHankSize, 10); continue; }
            if (pan.type === 'dyeSquareTray') { addBase(pan.gradientYarnBase, pan.gradientHankSize, 25); continue; }
            const recipe = pan.recipeId ? ctx.recipes.find((r) => String(r.id) === String(pan.recipeId)) : undefined;
            const colorway = recipe?.name || (pan.type === 'pan' ? pan.colorway : '');
            for (const y of pan.yarns || []) {
                const q = parseInt(String(y.quantity)) || 0;
                const r = addBase(y.base, y.hankSize, q);
                if (r && colorway) {
                    const k = comboKey(colorway, r.b, r.h);
                    byCombo.set(k, (byCombo.get(k) || 0) + q);
                }
            }
        }
    }
    return { byCombo, byBaseSize };
}

// ---------- Yarn to order ----------

export interface YarnOrderRow {
    base: string;
    hankSize: number;
    forDyeNext: number;   // skeins the restock plan needs (pans + gradient trays)
    forPlanned: number;   // skeins already-planned sessions need
    forProjected: number; // skeins for projected batches (rest of the stock-up horizon)
    keep: number;         // low-stock minimum to keep on the shelf
    have: number;         // undyed skeins in Inventory
    onOrder: number;      // skeins ordered, not here yet
    arrives: string;      // earliest expected arrival of those (YYYY-MM-DD or '')
    itemId?: string | number; // Inventory item "Mark ordered" adds to
    short: number;        // skeins to buy (after what's on order)
    supplier?: string;
    vendorName?: string;  // the supplier's name for the base (Yarn Bases), e.g. "W2D4 Merino DK SW"
    sku?: string;
    packSize: number;
    packPrice?: number;
    packs: number;
    cost: number;
}

/**
 * What undyed yarn to buy: (dye-next + planned sessions + keep-minimum) −
 * undyed skeins on hand, per base + size, rounded up to the supplier's pack.
 */
/** A yarn order line as the supplier lists it: their base name (else yours) + size. */
export const yarnOrderLabel = (r: { base: string; hankSize: number; vendorName?: string }) => `${r.vendorName || r.base} ${r.hankSize}g`;

export function yarnToOrder(
    suggestions: { base?: string; hankSize?: number; suggest: number }[],
    plannedByBaseSize: Map<string, number>,
    inventory: any[],
    ctx: DemandContext,
    projectedByBaseSize: Map<string, number> = new Map()
): YarnOrderRow[] {
    const need = new Map<string, { dye: number; planned: number; projected: number }>();
    const bump = (k: string, f: 'dye' | 'planned' | 'projected', q: number) => {
        const v = need.get(k) || { dye: 0, planned: 0, projected: 0 };
        v[f] += q; need.set(k, v);
    };
    for (const s of suggestions) if (s.base && s.hankSize) bump(`${s.base}||${s.hankSize}`, 'dye', s.suggest);
    plannedByBaseSize.forEach((q, k) => bump(k, 'planned', q));
    projectedByBaseSize.forEach((q, k) => bump(k, 'projected', q));

    const rows: YarnOrderRow[] = [];
    need.forEach((v, k) => {
        const [base, h] = k.split('||');
        const hankSize = Number(h) || 0;
        const items = (inventory || []).filter((i) =>
            i.category === 'yarn base' && matchesYarnBase(i, base, ctx.catalog) && Number(i.hankSize) === hankSize);
        const have = items.reduce((t, i) => t + (parseFloat(String(i.quantity)) || 0), 0);
        const onOrder = items.reduce((t, i) => t + onOrderQty(i), 0);
        const arrives = earliestDate(items.map(onOrderDate));
        const keep = Math.max(0, ...items.map((i) => parseFloat(String(i.lowStockThreshold)) || 0));
        const entry = ctx.catalog.find((b) => b.myName === base);
        const size = (entry?.sizes || []).find((z) => Number(z.amount) === hankSize);
        const packSize = Math.max(1, Number(size?.packSize) || 1);
        const packPrice = size?.packPrice !== '' && size?.packPrice != null ? Number(size.packPrice) : undefined;
        const short = Math.max(0, Math.ceil(v.dye + v.planned + v.projected + keep - have - onOrder - 1e-9));
        const packs = Math.ceil(short / packSize);
        rows.push({
            base, hankSize, forDyeNext: v.dye, forPlanned: v.planned, forProjected: v.projected, keep, have,
            onOrder, arrives, itemId: items[0]?.id, short,
            supplier: entry?.supplier, vendorName: String(entry?.supplierName || '').trim() || undefined, sku: size?.sku, packSize, packPrice, packs,
            cost: packPrice != null ? packs * packPrice : 0,
        });
    });
    return rows.sort((a, b) => b.short - a.short || a.base.localeCompare(b.base) || b.hankSize - a.hankSize);
}

// ---------- Dye-next ----------

export interface Suggestion extends Agg {
    perWeek: number;
    onHand: number;
    coming: number;
    weeksLeft: number;   // Infinity when nothing sells
    suggest: number;     // skeins to dye to reach the target cover
    soldOut?: boolean;   // no stock, but sold over the past year (recent sales hidden by the stockout)
    lastSale?: string;   // YYYY-MM-DD of the last sale (sold-out rows)
    yearUnits?: number;  // units sold in the past 12 months (sold-out rows)
    belowMin?: number;   // added only by the per-combo minimum (no sales need): that minimum
}

// A sold-out color/base needs at least this many sales in 12 months to count.
export const SOLD_OUT_MIN_YEAR_UNITS = 3;

/**
 * What to dye next: combos whose stock (on hand + Pipeline + planned) lasts
 * less than `targetWeeks` at the window's sales pace.
 *
 * Sold-out rescue: a combo with NO stock has no recent sales *because* it's
 * sold out, so the window pace understates demand. If it sold at least
 * SOLD_OUT_MIN_YEAR_UNITS in the past 12 months (and, when a Shopify stock
 * upload exists, is still listed there), use the 12-month pace instead and
 * flag it as sold out.
 */
export function dyeNext(
    windowAgg: Agg[],
    windowDays: number,
    supply: Supply,
    targetWeeks: number,
    yearAgg: Agg[] = [],
    lastSale: Map<string, string> = new Map()
): Suggestion[] {
    const weeks = Math.max(1, windowDays / 7);
    const byKey = new Map(windowAgg.map((a) => [a.key, a]));
    yearAgg.forEach((a) => { if (!byKey.has(a.key)) byKey.set(a.key, { ...a, units: 0, revenue: 0, orders: 0 }); });
    const year = new Map(yearAgg.map((a) => [a.key, a]));
    return [...byKey.values()]
        .filter((a) => a.colorway && a.base && a.hankSize)
        .map((a) => {
            const onHand = supply.onHand.get(a.key) || 0;
            const coming = supply.coming.get(a.key) || 0;
            const have = onHand + coming;
            let perWeek = a.units / weeks;
            let soldOut = false;
            const y = year.get(a.key);
            const listed = supply.source !== 'shopify' || !supply.listed || supply.listed.has(a.key);
            if (have <= 0 && listed && y && y.units >= SOLD_OUT_MIN_YEAR_UNITS && y.units / 52 > perWeek) {
                perWeek = y.units / 52;
                soldOut = true;
            }
            const weeksLeft = perWeek > 0 ? have / perWeek : Infinity;
            const suggest = Math.max(0, Math.ceil(perWeek * targetWeeks - have));
            return {
                ...a, perWeek, onHand, coming, weeksLeft, suggest,
                ...(soldOut ? { soldOut, yearUnits: y!.units, lastSale: lastSale.get(a.key) } : {}),
            };
        })
        .filter((s) => s.suggest > 0)
        .sort((x, y) => x.weeksLeft - y.weeksLeft || y.perWeek - x.perWeek);
}

/**
 * Stock-everything floor: every active colorway on every default-base size
 * (no specialty bases, no 10g micros) keeps at least a minimum of skeins (on
 * hand + coming), whether or not it sells. The minimum is the size's own
 * `minStock` (Yarn Bases) when set, else `defaultMin`. Raises existing dye-next rows to the floor
 * and adds rows for combos with no sales need; floor-only rows (nothing sold)
 * sort last, after everything sales says is running low.
 */
export function withComboMinimum(
    suggestions: Suggestion[],
    recipes: Recipe[],
    catalog: YarnBase[],
    supply: Supply,
    defaultMin: number
): Suggestion[] {
    const minOf = (z: { minStock?: any }) =>
        String(z.minStock ?? '').trim() === '' ? defaultMin : Math.max(0, Number(z.minStock) || 0);
    const combos = catalog
        .filter((b) => b.myName && !isSpecialtyBase(b.myName, catalog))
        .flatMap((b) => (b.sizes || [])
            .filter((z) => !(z as any).noPlan)
            .map((z) => ({ base: b.myName, hankSize: Number(z.amount), min: minOf(z) }))
            .filter((c) => c.hankSize > MICRO_GRAMS && c.min > 0));
    if (!combos.length) return suggestions;
    const byKey = new Map(suggestions.map((s) => [s.key, s]));
    const out: Suggestion[] = [];
    for (const r of recipes) {
        if (!r?.name || isRetired(r)) continue;
        for (const { base, hankSize, min } of combos) {
            const key = comboKey(r.name, base, hankSize);
            const onHand = supply.onHand.get(key) || 0;
            const coming = supply.coming.get(key) || 0;
            const short = min - onHand - coming;
            const s = byKey.get(key);
            if (s) {
                if (short > s.suggest) s.suggest = short;
                continue;
            }
            if (short <= 0) continue;
            out.push({
                key, label: `${r.name} · ${comboLabel(base, hankSize)}`, colorway: r.name, recipeId: Number(r.id), base, hankSize,
                units: 0, revenue: 0, orders: 0, perWeek: 0, onHand, coming, weeksLeft: Infinity, suggest: short, belowMin: min,
            });
        }
    }
    // Emptiest combos first among the floor-only rows.
    out.sort((x, y) => x.onHand + x.coming - (y.onHand + y.coming) || y.suggest - x.suggest);
    return [...suggestions, ...out];
}

// ---------- Real profit ----------

/**
 * Average cost per skein, learned from batch cost breakdowns: exact colorway +
 * base + size first, then base + size across all colorways, then the overall
 * average. Returns 0 when there are no costed batches at all.
 */
export function costLookup(batches: Batch[], ctx: DemandContext) {
    const combo = new Map<string, { sum: number; n: number }>();
    const baseSize = new Map<string, { sum: number; n: number }>();
    let all = { sum: 0, n: 0 };
    const add = (m: Map<string, { sum: number; n: number }>, k: string, c: number) => {
        const v = m.get(k) || { sum: 0, n: 0 };
        v.sum += c; v.n++; m.set(k, v);
    };
    for (const b of batches || []) {
        if (isOffShelf(b)) continue; // what sold skeins cost, not what was written off or kept
        const cw = batchColorway(b, ctx.recipes);
        const details = (b.costBreakdown as any)?.skeinDetails;
        if (Array.isArray(details) && details.length) {
            for (const d of details) {
                const c = Number(d.cost);
                if (!(c > 0)) continue;
                const base = canonicalYarnRef(d.base, ctx.catalog);
                const hank = Number(d.hankSize) || 0;
                add(combo, comboKey(cw, base, hank), c);
                add(baseSize, `${base}||${hank}`, c);
                all = { sum: all.sum + c, n: all.n + 1 };
            }
        } else if (Number(b.costPerSkein) > 0) {
            all = { sum: all.sum + Number(b.costPerSkein), n: all.n + 1 };
        }
    }
    const avg = (v?: { sum: number; n: number }) => (v && v.n ? v.sum / v.n : undefined);
    const overall = avg(all) || 0;
    return (u: Unit) =>
        avg(combo.get(comboKey(u.colorway, u.base, u.hankSize))) ??
        avg(baseSize.get(`${u.base}||${u.hankSize}`)) ??
        overall;
}

// ---------- Draft dye session from suggestions ----------

/**
 * Undyed yarn on hand per `${base}||${hankSize}` (canonical base names). With
 * `minusKeep`, each item's low-stock minimum is held back (what's spare).
 */
/** Undyed skeins on order, per base||size (same keys as undyedStock). */
export function yarnOnOrder(inventory: any[], ctx: DemandContext): Map<string, number> {
    const m = new Map<string, number>();
    for (const i of inventory || []) {
        const q = onOrderQty(i);
        if (i.category !== 'yarn base' || !q) continue;
        const k = `${canonicalYarnRef(i.myYarnName || i.name, ctx.catalog)}||${Number(i.hankSize) || 0}`;
        m.set(k, (m.get(k) || 0) + q);
    }
    return m;
}

export function undyedStock(inventory: any[], ctx: DemandContext, minusKeep = false): Map<string, number> {
    const m = new Map<string, number>();
    for (const i of inventory || []) {
        if (i.category !== 'yarn base') continue;
        const base = canonicalYarnRef(i.myYarnName || i.name, ctx.catalog);
        const k = `${base}||${Number(i.hankSize) || 0}`;
        const keep = minusKeep ? parseFloat(String(i.lowStockThreshold)) || 0 : 0;
        m.set(k, (m.get(k) || 0) + (parseFloat(String(i.quantity)) || 0) - keep);
    }
    return m;
}

/**
 * How a colorway sells, as base/size shares of skeins: the window if it sold
 * then, else all time, else the shop's overall mix.
 */
export function salesMix(colorway: string, inWindow: Unit[], all: Unit[]): { base: string; hankSize: number; share: number }[] {
    const tally = (us: Unit[], only?: string) => {
        const m = new Map<string, number>();
        for (const u of us) {
            if (!u.base || !(u.hankSize > MICRO_GRAMS) || (only && u.colorway !== only)) continue;
            const k = `${u.base}||${u.hankSize}`;
            m.set(k, (m.get(k) || 0) + u.qty);
        }
        return m;
    };
    let m = tally(inWindow, colorway);
    if (!m.size) m = tally(all, colorway);
    if (!m.size) m = tally(all);
    const tot = [...m.values()].reduce((t, n) => t + n, 0) || 1;
    return [...m.entries()]
        .map(([k, n]) => { const [base, h] = k.split('||'); return { base, hankSize: Number(h), share: n / tot }; })
        .sort((a, b) => b.share - a.share);
}

// ---------- Draft batches (studio process) ----------
//
// How a batch is dyed: 9 oven racks; a rack holds 2 pans or 1 tray. Every
// colorway is dyed as a PAIR of pans: 400g for tonal colors, 300g for
// variegated/speckled. While some dye colors don't have a gradient yet, each
// batch also gets one gradient tray (1 rack) → 8 colorways + 1 tray; after
// that, 9 colorways.
export const TONAL_PAN_GRAMS = 400;
export const TEXTURED_PAN_GRAMS = 300;
/** Grams per pan for a recipe / sketch / candidate (see TONAL_PAN_GRAMS). */
export const panGramsFor = (x: any) => (x?.textured === true || isTexturedColor(x) ? TEXTURED_PAN_GRAMS : TONAL_PAN_GRAMS);
// Micro skeins (10g) are only for gradient trays — never sold, never pan filler.
export const MICRO_GRAMS = 10;
export const MINI_GRAMS = 20;
/**
 * Restock range per color/base/size, in TOTAL dyed stock (on hand + coming):
 * when a size is dyed, the session brings that stock to at least `min` and
 * never past `max`.   minis 5–12 · 50s 6–10 · fulls 4–8
 * (Not a per-session count — see dyeBounds for what one session may dye.)
 */
export const SIZE_BOUNDS: Record<number, { min: number; max: number }> = {
    20: { min: 5, max: 12 },
    50: { min: 6, max: 10 },
    100: { min: 4, max: 8 },
};
/**
 * Skeins a pair may go past a size's restock max — only when the color can't
 * fill a full pair on the batch's combos otherwise (pan note says so).
 */
export const OVER_RANGE_SKEINS = 2;

export const sizeBounds = (h: number) => SIZE_BOUNDS[h] || { min: 1, max: 99 };
/**
 * Skeins one session may dye of a color/base/size, given `have` already dyed
 * (on hand + coming): enough to reach the size's minimum (at least 1), never
 * past its maximum. `max` 0 = already at the top of the range, dye none.
 * E.g. 3 minis on hand → dye 2–9.
 */
export function dyeBounds(h: number, have = 0, over = 0): { min: number; max: number } {
    const b = sizeBounds(h);
    const hv = Math.max(0, Math.floor(have || 0));
    const max = Math.max(0, b.max + over - hv);
    return { min: Math.min(max, Math.max(1, b.min - hv)), max };
}

/**
 * Specialty bases (Solis, Stardust, Nova DK) aren't planned automatically — not
 * as pan fill, in sales mixes or projected yarn. A base's `specialty` flag in
 * Yarn Bases wins; otherwise these names default to specialty.
 */
export const DEFAULT_SPECIALTY_BASES = ['Solis Fingering', 'Stardust Fingering', 'Nova DK'];
export function isSpecialtyBase(base: string, catalog: YarnBase[]): boolean {
    const entry = catalog.find((b) => normText(b.myName) === normText(base));
    if (entry && typeof (entry as any).specialty === 'boolean') return (entry as any).specialty;
    return DEFAULT_SPECIALTY_BASES.some((n) => normText(n) === normText(base));
}
/**
 * Whether the stock plan dyes this base/size automatically: the base isn't a
 * specialty base and the size isn't switched off (`noPlan`, Plan → "Plan
 * with"). Sales on one that isn't still count; the color is planned on the
 * ones that are.
 */
export function isPlannedCombo(base: string, hankSize: number, catalog: YarnBase[]): boolean {
    if (isSpecialtyBase(base, catalog)) return false;
    const entry = catalog.find((b) => normText(b.myName) === normText(base));
    const size = entry?.sizes?.find((z) => Number(z.amount) === Number(hankSize));
    return !(size as any)?.noPlan;
}
export const RACKS_PER_BATCH = 9;
export const GRADIENT_DEPTHS = [0.0625, 0.125, 0.25, 0.5, 0.75, 1, 1.5, 2.0, 2.5, 3.0];

/**
 * Dye colors that still need a gradient, in dye-number order: every dye in
 * Inventory minus those with a saved gradient (same rule as the Dye Sessions
 * gradient picker), a gradient batch in Pipeline, or a gradient tray in a
 * planned session. A finished session's tray only counts once its batch
 * exists — a tray that was skipped on dye day (or whose batch was deleted)
 * still needs its gradient.
 */
export function dyesNeedingGradient(inventory: any[], gradients: any[], sessions: any[], batches?: any[]): string[] {
    const done = new Set<string>();
    (gradients || []).forEach((g) => g?.dyeColor && done.add(normText(g.dyeColor)));
    const gradientBatch = new Set<string>();
    (batches || []).forEach((b) => {
        const m = String(b?.colorway || b?.recipeName || '').match(/^(.*) Gradient$/);
        if (m) gradientBatch.add(normText(m[1]));
    });
    gradientBatch.forEach((d) => done.add(d));
    (sessions || []).forEach((s) => {
        const finished = batches ? isSessionFinished(s, batches) : false;
        (s.pans || []).forEach((p: any) => {
            if (p.type !== 'gradientTray' || !p.gradientDye) return;
            const dye = normText(p.gradientDye);
            if (!finished || gradientBatch.has(dye)) done.add(dye);
        });
    });
    return (inventory || [])
        .filter((i) => i.category === 'dye' && i.name && !done.has(normText(i.name)))
        .map((i) => String(i.name))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** Yarn for gradient trays: whatever the most recent tray used (else Nova Fingering 10g). */
export function gradientTrayYarn(sessions: any[], ctx: DemandContext): { base: string; hankSize: number } {
    const trays = (sessions || [])
        .slice()
        .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
        .flatMap((s) => (s.pans || []).filter((p: any) => p.type === 'gradientTray' && p.gradientYarnBase));
    const last = trays[trays.length - 1];
    return last
        ? { base: canonicalYarnRef(last.gradientYarnBase, ctx.catalog), hankSize: Number(last.gradientHankSize) || 10 }
        : { base: 'Nova Fingering', hankSize: 10 };
}

export const LAB_TESTS_PER_BATCH = 2;
/** Most variegated/speckled pans in one batch (2 colorway pairs) — they take the longest to dye. */
export const MAX_TEXTURED_PANS_PER_BATCH = 4;
/** Variegated or speckled (colorway recipe colorType / Color Lab sketch type). */
export const isTexturedColor = (x: any) => /variegated|speckled/i.test(String(x?.colorType || x?.type || ''));
/**
 * Most yarn combos (base + size, e.g. Nova Fingering 20g) one batch uses —
 * fewer kinds of skein to pull, soak and weigh. Gradient-tray micros don't count.
 */
export const MAX_COMBOS_PER_BATCH = 2;
const comboOf = (base: string, hankSize: number) => `${base}||${hankSize}`;
/**
 * How much undyed yarn on hand steers the plan's flexible choices (which second
 * combo a batch dyes, top-up skeins, spare-rack colors). Demand always decides
 * which colors are dyed and the skeins they need.
 *   demand   — sales only (yarn on hand just orders the batches)
 *   balanced — prefer yarn on hand when the choices are close (default)
 *   stock    — use yarn on hand wherever demand leaves room
 */
export type StockBias = 'demand' | 'balanced' | 'stock';
export const STOCK_BIAS_WEIGHT: Record<StockBias, number> = { demand: 0, balanced: 1, stock: 3 };
export const STOCK_BIAS_LABEL: Record<StockBias, string> = { demand: 'Demand first', balanced: 'Balanced', stock: 'Use my yarn' };
/** Share of a full (tonal) pair the shelf holds of a combo, 0–1. */
const shelfPairShare = (shelf: Map<string, number> | undefined, k: string) => {
    const h = Number(k.split('||')[1]) || 0;
    return Math.max(0, Math.min(1, ((shelf?.get(k) || 0) * h) / (2 * TONAL_PAN_GRAMS)));
};

export const comboName = (k: string) => { const [b, h] = k.split('||'); return `${b} ${h}g`; };

/** One colorway as the batch planner sees it: combo → weight (sales need first, then its sales mix). */
export interface BatchCandidate {
    colorway: string; weights: Map<string, number>; needBased: boolean; textured?: boolean;
    restock?: boolean;   // only below the stock floor (no sales need) — takes the reserved racks
}
/**
 * Racks per batch kept for colors that are only below the stock floor (no
 * sales need), emptiest first, so every color gets stocked in turn while best
 * sellers take the rest. Unused reserved racks go back to sellers.
 */
export const RESERVED_STOCK_RACKS = 2;
export interface BatchSlot { combos: string[]; colorways: string[]; labs: string[]; tray: boolean; cap: number }

const topCombo = (c: BatchCandidate) => [...c.weights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
const coverage = (c: BatchCandidate, combos: string[]) => {
    const tot = [...c.weights.values()].reduce((t, v) => t + v, 0);
    return tot > 0 ? combos.reduce((t, k) => t + (c.weights.get(k) || 0), 0) / tot : 0;
};
// A color with sales need goes where its most-needed combo is dyed; one planned
// purely by mix can go wherever any of its combos is.
const fitsCombos = (c: BatchCandidate, combos: string[]) =>
    c.needBased ? combos.includes(topCombo(c)!) : coverage(c, combos) > 0;

export interface AssignOptions {
    texturedLabs?: Set<string>;                // Color Lab tests that are variegated/speckled
    allCombos?: string[];                     // every default-base combo (to complete a batch's pair)
    feasible?: (combos: string[], capacity?: number) => boolean; // can these combos alone fill a pair of `capacity`g pans?
    prior?: (combo: string) => number;        // shop-wide share (tie-break for a combo nobody here needs)
    canPair?: (combos: string[], need: string, qty: number, capacity?: number, colorway?: string, strict?: boolean) => boolean; // can `qty` of `need` make a full pair with these combos?
    bounds?: (colorway: string, combo: string) => { min: number; max: number }; // skeins this color may dye of a combo (dyeBounds)
    shelf?: Map<string, number>;              // spare undyed skeins per combo (base||size)
    shelfWeight?: number;                     // STOCK_BIAS_WEIGHT: how much yarn on hand sways the combo choice
    fillable?: (combos: string[]) => number;  // colors that could top up a free rack on these combos (full pair within their restock range)
    labOk?: (combos: string[]) => boolean;    // a Color Lab pair fits these combos (one Nova Fingering + one Luna DK size)
}
/**
 * What one rack the combos can fill (with a top-up pair) is worth when
 * choosing a batch's combos, next to an urgent color that joins (≈1): a combo
 * set the shop's stock leaves no room in would leave racks empty.
 */
export const FILLABLE_RACK_WEIGHT = 0.25;

/**
 * Decide which colorways go in which batch, at most MAX_COMBOS_PER_BATCH
 * combos each (and only sets that can fill a pair within SIZE_BOUNDS). Color
 * Lab tests (fixed to `labCombos`) open the first batches, LAB_TESTS_PER_BATCH
 * at a time. Otherwise each batch starts with the most urgent colorway left
 * and picks the second combo that lets the most of the next urgent colorways
 * join, then fills up in urgency order. `fillers` (next best sellers) only take
 * free racks in batches that already exist — or open one when there are none
 * and `forceBatch` — first those that sell in the batch's combos, then any
 * left, dyed on the batch's combos, so every batch ends up full. Batches get a gradient tray (1 rack) while `trays` lasts.
 * At most MAX_TEXTURED_PANS_PER_BATCH variegated/speckled pans per batch
 * (colorways and lab tests); more wait for a later batch.
 */
export function assignBatches(
    colorways: BatchCandidate[],
    fillers: BatchCandidate[],
    labs: string[],
    labCombos: string[],
    trays: number,
    forceBatch = false,
    o: AssignOptions = {}
): { slots: BatchSlot[]; noCombo: string[]; blocked: string[] } {
    const feasible = o.feasible || (() => true);
    const prior = o.prior || (() => 0);
    const shelfWeight = o.shelfWeight || 0;
    // Yarn left on the shelf as batches claim it. Mirrors how the pair gets
    // built: needs in this batch's combos, raised to the size's minimum, kept
    // in order while they fit the pair (2 × pan size); the rest of the pair is topped up in
    // the first kept combo (or split over the combos when nothing was needed).
    const shelf = new Map(o.shelf || []);
    const use = (k: string, grams: number) => {
        const h = Number(k.split('||')[1]) || 1;
        shelf.set(k, (shelf.get(k) || 0) - grams / h);
    };
    const claim = (combos: string[], got: BatchCandidate[]) => {
        for (const c of got) {
            let used = 0;
            const kept: string[] = [];
            c.weights.forEach((w, k) => {
                if (!combos.includes(k)) return;
                const h = Number(k.split('||')[1]) || 1;
                const qty = Math.floor(w / 1000 / h);
                if (qty <= 0) return;
                const b = o.bounds ? o.bounds(c.colorway, k) : sizeBounds(h);
                const g = Math.min(b.max, Math.max(b.min, qty)) * h;
                if (g <= 0) return;
                if (used + g > 2 * panGramsFor(c)) return;
                used += g; kept.push(k); use(k, g);
            });
            const rest = 2 * panGramsFor(c) - used;
            if (rest <= 0) continue;
            if (kept.length) use(kept[0], rest);
            else combos.forEach((k) => use(k, rest / combos.length));
        }
    };
    // A color that needs several base/sizes is placed by its most-needed one;
    // with yarn on hand counting, a size the shelf covers moves ahead of one
    // that has to be ordered (that one waits for a later batch).
    const top = (c: BatchCandidate) => {
        if (!shelfWeight || !c.needBased) return topCombo(c);
        let best: string | undefined, bestW = -1;
        c.weights.forEach((w, k) => {
            const sh = shelfPairShare(shelf, k);
            const eff = (w * (1 + shelfWeight * sh)) / (1 + shelfWeight * (1 - sh));
            if (eff > bestW) { bestW = eff; best = k; }
        });
        return best;
    };
    // …and only joins a batch whose combos can make a full pair around that
    // need, within what the color may dye of each (dyeBounds: its restock
    // range minus the dyed stock it already has).
    const fits = (c: BatchCandidate, combos: string[], strict = false) => {
        if (!c.needBased) return coverage(c, combos) > 0;
        // A stock-floor color takes whichever of its short sizes the batch
        // dyes (the rest wait for a later turn).
        // Only a size it's actually short on counts (not one it merely sells).
        if (c.restock) return [...c.weights.keys()].some((k) => {
            if (!combos.includes(k)) return false;
            const h = Number(k.split('||')[1]) || 1;
            const qty = Math.floor((c.weights.get(k) || 0) / 1000 / h);
            if (qty <= 0) return false;
            return !o.canPair || o.canPair(combos, k, qty, panGramsFor(c), c.colorway, strict);
        });
        const k = top(c)!;
        if (!combos.includes(k)) return false;
        const h = Number(k.split('||')[1]) || 1;
        return !o.canPair || o.canPair(combos, k, Math.floor((c.weights.get(k) || 0) / 1000 / h), panGramsFor(c), c.colorway, strict);
    };
    const shelfBonus = (add: string[], got: BatchCandidate[]) => shelfWeight * 0.5 * add.reduce((t, k) =>
        t + shelfPairShare(shelf, k) * Math.min(1, got.filter((c) => (c.weights.get(k) || 0) > 0).length / 2), 0);
    const slots: BatchSlot[] = [];
    const noCombo = colorways.filter((c) => !topCombo(c)).map((c) => c.colorway);
    const blocked: string[] = [];   // no combos make a full pair within its restock range
    let rest = colorways.filter((c) => topCombo(c));
    const labsLeft = [...labs];
    const open = (): BatchSlot => {
        const tray = slots.length < trays;
        const s: BatchSlot = { combos: [], colorways: [], labs: [], tray, cap: RACKS_PER_BATCH - (tray ? 1 : 0) };
        slots.push(s);
        return s;
    };
    const used = (s: BatchSlot) => s.colorways.length + s.labs.length;
    // Variegated/speckled pans already in a batch (2 per colorway or lab test).
    const texturedIn = new Map<BatchSlot, number>();
    const texturedPans = (s: BatchSlot) => (texturedIn.get(s) || 0) + 2 * s.labs.filter((l) => o.texturedLabs?.has(l)).length;
    // Fill a batch's free racks from `pool` (in urgency order), adding combos
    // up to MAX_COMBOS_PER_BATCH: whichever let the most of the pool join.
    // `anyCombo`: take colors that don't sell in the batch's combos too (they
    // get dyed on them), keeping the combos as they are.
    const fillSlot = (s: BatchSlot, pool: BatchCandidate[], anyCombo = false, must?: BatchCandidate, reserve?: { pool: BatchCandidate[]; n: number }) => {
        const room = s.cap - used(s);
        if (room <= 0) return [];
        const pick = (combos: string[]) => {
            const out: BatchCandidate[] = [];
            let textured = texturedPans(s);
            for (const c of pool) {
                if (out.length >= room) break;
                // Only the batch's lead may need skeins past its restock range;
                // others join only if they fit within it (else a later batch).
                // A Color Lab batch is locked to the lab recipe's combos, which
                // can't fill a tonal pair within the range, so it always may.
                if (!anyCombo && !fits(c, combos, c !== must && !s.labs.length)) continue;
                // A textured color past the batch's limit waits for a later batch.
                if (c.textured && textured + 2 > MAX_TEXTURED_PANS_PER_BATCH) continue;
                if (c.textured) textured += 2;
                out.push(c);
            }
            return out;
        };
        const extra = [...new Set([...pool.flatMap((c) => [...c.weights.keys()]), ...(o.allCombos || [])])].filter((k) => !s.combos.includes(k));
        const free = MAX_COMBOS_PER_BATCH - s.combos.length;
        const adds: string[][] = [[]];
        if (free >= 1 && !anyCombo) extra.forEach((k) => adds.push([k]));
        if (free >= 2 && !anyCombo) extra.forEach((x, i) => extra.slice(i + 1).forEach((y) => adds.push([x, y])));
        let best: { combos: string[]; got: BatchCandidate[]; score: number } | null = null;
        for (const add of adds) {
            const combos = [...s.combos, ...add];
            // A batch with Color Lab tests needs combos their pair fits on.
            if (s.labs.length && o.labOk && !o.labOk(combos)) continue;
            // A set that can't make a full pair on its own never wins (unless nothing can).
            const got = pick(combos);
            // The batch's opening color must make it in (else it never would).
            if (must && !got.includes(must)) continue;
            // Most of every batch is tonal (at most MAX_TEXTURED_PANS_PER_BATCH
            // textured pans), so the combos must always be able to fill a
            // 2×400g tonal pair — else the rest of the racks stay empty (e.g.
            // Nova Fingering 20g + Luna DK 50g tops out at 740g). Textured
            // colors also need their 2×300g pair to work.
            const ok = feasible(combos, TONAL_PAN_GRAMS) && (!got.some((c) => c.textured) || feasible(combos, TEXTURED_PAN_GRAMS));
            // Fewer combos win a tie; then the combo the shop sells more of.
            // A color that only fits by going over its restock range costs a
            // little, so combos that fit it within the range win a tie.
            const overOnly = anyCombo || !must || !got.includes(must) ? 0 : Number(!fits(must, combos, true));
            // Racks left after these colors that top-up pairs could still
            // fill on these combos (e.g. Nova Fingering 20g + 100g can't take
            // a color with 5 fulls in stock: its pair needs 6+ fulls).
            const left = Math.max(0, room - got.length);
            const fillUp = left && o.fillable ? Math.min(left, o.fillable(combos)) : 0;
            // The racks held for stock-floor colors (RESERVED_STOCK_RACKS)
            // only help if the combos dye a size those colors are short on.
            const reserved = reserve?.n ? Math.min(reserve.n, reserve.pool.filter((c) => fits(c, combos, true)).length) : 0;
            const score = (ok ? 1e6 : 0) + got.reduce((t, c) => t + coverage(c, combos), 0) - 0.6 * overOnly
                + FILLABLE_RACK_WEIGHT * fillUp + reserved
                + shelfBonus(add, got)
                + add.reduce((t, k) => t + prior(k), 0) * 1e-4 - add.length * 1e-6
                // Lab batches: the studio's own lab recipe wins a tie.
                + (s.labs.length && labCombos.length && labCombos.every((k) => combos.includes(k)) ? 1e-3 : 0);
            if (!best || score > best.score + 1e-9) best = { combos, got, score };
        }
        if (!best) return [];
        s.combos = best!.combos;
        s.colorways.push(...best!.got.map((c) => c.colorway));
        claim(s.combos, best!.got);
        texturedIn.set(s, (texturedIn.get(s) || 0) + 2 * best!.got.filter((c) => c.textured).length);
        return best!.got;
    };
    // Sales-driven colors lead; stock-floor colors get RESERVED_STOCK_RACKS
    // racks in each batch (emptiest first), then whole batches once sales are planned.
    let stockUp = rest.filter((c) => c.restock);
    rest = rest.filter((c) => !c.restock);
    // Place `pool` in the batch; `lead` (if any) must make it, else it's
    // reported (no combos can make a full pair for it — e.g. every size it
    // needs is near the top of its restock range) rather than looping.
    const place = (s: BatchSlot, pool: BatchCandidate[], lead?: BatchCandidate, reserve?: { pool: BatchCandidate[]; n: number }) => {
        const got = fillSlot(s, pool, false, lead, reserve);
        if (lead && !got.includes(lead)) { blocked.push(lead.colorway); return [...got, lead]; }
        return got;
    };
    while (rest.length || stockUp.length || labsLeft.length) {
        const s = open();
        const lead = rest[0] || stockUp[0];
        if (labsLeft.length) {
            s.labs = labsLeft.splice(0, LAB_TESTS_PER_BATCH);
            // Any Nova Fingering + Luna DK sizes (o.labOk), picked with the
            // batch's colors; else the lab recipe's own (labCombos).
            s.combos = o.labOk ? [] : [...labCombos];
        } else {
            // The most urgent colorway left always makes this batch.
            s.combos = [top(lead)!];
        }
        if (rest.length) {
            const hold = Math.min(RESERVED_STOCK_RACKS, stockUp.length);
            s.cap -= hold;
            const got = place(s, rest, s.labs.length ? undefined : rest[0], { pool: stockUp, n: hold });
            s.cap += hold;
            rest = rest.filter((c) => !got.includes(c));
        }
        if (stockUp.length) {
            if (!used(s) && !s.labs.length) s.combos = [top(stockUp[0])!];
            const got = place(s, stockUp, used(s) || s.labs.length ? undefined : stockUp[0]);
            stockUp = stockUp.filter((c) => !got.includes(c));
        }
        if (!used(s)) slots.pop();
    }
    // Two batches that could be one: e.g. two leads that each only make a
    // full pair by going a little over their range (only a batch's lead may)
    // open a batch each on the same combos. Merge them while the combos (at
    // most MAX_COMBOS_PER_BATCH, able to fill a tonal pair), racks, textured
    // pans and lab tests allow, so their free racks aren't spread thin.
    for (let i = 0; i < slots.length; i++) {
        for (let j = i + 1; j < slots.length; j++) {
            const a = slots[i], b = slots[j];
            const combos = [...new Set([...a.combos, ...b.combos])];
            if (combos.length > MAX_COMBOS_PER_BATCH || !feasible(combos, TONAL_PAN_GRAMS)) continue;
            if (a.labs.length + b.labs.length > LAB_TESTS_PER_BATCH) continue;
            if ((a.labs.length || b.labs.length) && (o.labOk ? !o.labOk(combos) : combos.length !== a.combos.length && combos.length !== b.combos.length)) continue;
            const cap = RACKS_PER_BATCH - (i < trays ? 1 : 0);
            if (used(a) + used(b) > cap) continue;
            if (texturedPans(a) + texturedPans(b) > MAX_TEXTURED_PANS_PER_BATCH) continue;
            const moved = colorways.filter((c) => b.colorways.includes(c.colorway));
            if (moved.some((c) => c.textured) && !feasible(combos, TEXTURED_PAN_GRAMS)) continue;
            if (combos.length > a.combos.length && moved.some((c) => !fits(c, combos))) continue;
            a.combos = combos;
            a.colorways.push(...b.colorways);
            a.labs.push(...b.labs);
            texturedIn.set(a, (texturedIn.get(a) || 0) + (texturedIn.get(b) || 0));
            slots.splice(j, 1);
            j--;
        }
    }
    // Trays go to the first batches again (merging may have freed one).
    slots.forEach((s, i) => { s.tray = i < trays; s.cap = RACKS_PER_BATCH - (s.tray ? 1 : 0); });
    if (!slots.length && forceBatch && fillers.length) open();
    let pool = fillers.filter((f) => topCombo(f));
    for (const s of slots) {
        const got = fillSlot(s, pool);
        pool = pool.filter((c) => !got.includes(c));
    }
    // Racks still free: fill them with the next best sellers anyway.
    for (const s of slots) {
        if (!s.combos.length) continue;
        const got = fillSlot(s, pool, true);
        pool = pool.filter((c) => !got.includes(c));
    }
    // A lab-only batch nothing chose combos for: the lab recipe's own.
    slots.forEach((s) => { if (s.labs.length && !s.combos.length) s.combos = [...labCombos]; });
    return { slots: slots.filter((s) => used(s) > 0), noCombo, blocked };
}

/** A gradient tray (1 rack) for the next dye still needing a gradient. */
function gradientTray(dye: string, trayYarn: { base: string; hankSize: number }, n: number) {
    return {
        id: Date.now() + n / 100 + 0.5,
        type: 'gradientTray',
        gradientDye: dye,
        gradientYarnBase: trayYarn.base,
        gradientHankSize: trayYarn.hankSize,
        depths: GRADIENT_DEPTHS,
    };
}

/** The colorway's mix used to fill its pans: default bases, no micros, top 4 (else the shop's mix). */
function fillMix(colorway: string, opts: RestockOptions, special: (b: string, h?: number) => boolean) {
    const clean = (m: { base: string; hankSize: number; share: number }[]) =>
        m.filter((x) => x.hankSize > MICRO_GRAMS && x.share > 0 && !special(x.base, x.hankSize));
    let mix = clean(opts.mix ? opts.mix(colorway) : []);
    if (!mix.length) mix = clean(opts.globalMix || []);
    return mix.slice(0, 4);
}

/** How strongly a colorway's restock leans on each combo (BatchCandidate). */
export function batchCandidate(
    colorway: string,
    items: { base: string; hankSize: number; qty: number }[],
    opts: RestockOptions
): BatchCandidate {
    const special = opts.isSpecialty || (() => false);
    const weights = new Map<string, number>();
    let needBased = false;
    for (const it of items) {
        if (!it.base || !it.hankSize || it.qty <= 0 || special(it.base, it.hankSize)) continue;
        needBased = true;
        const k = comboOf(it.base, it.hankSize);
        weights.set(k, (weights.get(k) || 0) + 1000 * it.qty * it.hankSize);
    }
    if (opts.fill || !needBased) for (const m of fillMix(colorway, opts, special)) {
        const k = comboOf(m.base, m.hankSize);
        weights.set(k, (weights.get(k) || 0) + m.share);
    }
    return { colorway, weights, needBased };
}

export interface RestockOptions {
    capacity?: number;                                   // grams per pan (default: panGramsFor the colorway's recipe)
    fill?: boolean;                                      // top pans up to capacity
    mix?: (colorway: string) => { base: string; hankSize: number; share: number }[]; // colorway's sales mix
    globalMix?: { base: string; hankSize: number; share: number }[];                  // shop-wide mix (tie-breaks)
    sizesFor?: (base: string) => number[];                                             // catalog sizes of a base
    stock?: Map<string, number>;                         // spare undyed skeins per base||size (top-ups use it up)
    stockWeight?: number;                                // STOCK_BIAS_WEIGHT: prefer top-ups from `stock`
    isSpecialty?: (base: string, hankSize?: number) => boolean; // bases (or base/sizes) never used automatically
    combos?: string[];                                   // only these base||size combos (the batch's two)
    have?: (colorway: string, combo: string) => number;  // dyed skeins on hand + coming (restock range, dyeBounds)
    noOver?: boolean;                                    // never past the restock range (no OVER_RANGE_SKEINS)
    over?: number;                                       // skeins a size may go past its max when it has to (default OVER_RANGE_SKEINS)
}

/**
 * Build pans for a restock: each colorway as a pair of pans (see above), its
 * skeins balanced across the pair. With `fill`, each pan's gap is topped up to
 * capacity with that colorway's best-selling base/sizes, using only spare
 * undyed stock — every real pan in the studio is full (400g tonal, 300g
 * variegated/speckled). Same-colorway
 * pans stay adjacent (the Queue groups them).
 */
export function buildRestockPans(
    picks: { colorway: string; recipeId?: number; base: string; hankSize: number; qty: number }[],
    recipes: Recipe[],
    opts: RestockOptions = {}
) {
    const special = opts.isSpecialty || (() => false);
    const pans: any[] = [];
    const unplanned: string[] = [];
    let topUps = 0;
    const byColor = new Map<string, typeof picks>();
    for (const p of picks) {
        if (!byColor.has(p.colorway)) byColor.set(p.colorway, []);
        byColor.get(p.colorway)!.push(p);
    }
    let seq = 0;
    byColor.forEach((items, colorway) => {
        const recipe = findRecipeByName(recipes, colorway) || recipes.find((r) => Number(r.id) === Number(items[0].recipeId));
        const capacity = opts.capacity || panGramsFor(recipe);
        // Skeins sales call for, per base/size — raised so the dyed stock
        // reaches the size's minimum, capped so it never passes its maximum
        // (SIZE_BOUNDS restock range, via dyeBounds).
        const boundsOf = (k: string, h: number) => dyeBounds(h, opts.have ? opts.have(colorway, k) : 0);
        const need = new Map<string, { base: string; hankSize: number; need: number }>();
        const otherCombo: string[] = [];
        for (const it of items) {
            if (!it.base || !it.hankSize || it.qty <= 0 || special(it.base, it.hankSize)) continue;
            if (opts.combos && !opts.combos.includes(comboOf(it.base, it.hankSize))) { otherCombo.push(`${it.base} ${it.hankSize}g`); continue; }
            const k = `${it.base}||${it.hankSize}`;
            const v = need.get(k) || { base: it.base, hankSize: it.hankSize, need: 0 };
            v.need += it.qty;
            need.set(k, v);
        }
        // One PAIR per color per batch: clamp each need to the pair, and if the
        // raised needs don't fit, keep the most urgent (picks arrive sorted by
        // urgency) and leave the rest for a later batch (still in Dye next).
        const pairGrams = 2 * capacity;
        const full: string[] = [];
        const overRange: string[] = [];
        need.forEach((v, k) => {
            const b = boundsOf(k, v.hankSize);
            if (b.max <= 0) { need.delete(k); full.push(`${v.base} ${v.hankSize}g`); return; }
            v.need = Math.min(b.max, Math.max(b.min, v.need), Math.floor(pairGrams / v.hankSize));
        });
        const deferred: string[] = [];
        let used = 0;
        for (const [k, v] of [...need.entries()]) {
            if (used + v.need * v.hankSize > pairGrams) { need.delete(k); deferred.push(`${v.base} ${v.hankSize}g`); continue; }
            used += v.need * v.hankSize;
        }
        const needGrams = used;

        let counts: Map<string, number> | null = null;
        let split: { key: string; base: string; hankSize: number; n: number }[][] | null = null;
        if (opts.fill) {
            // Candidates: what this color sells (default bases only), plus the
            // other catalog sizes of those bases — or, in a batch limited to
            // two combos, exactly those two. A color that only sells on a
            // specialty base is planned in the shop's overall default-base mix.
            const mix = fillMix(colorway, opts, special).filter((m) => !opts.combos || opts.combos.includes(comboOf(m.base, m.hankSize)));
            const cand = new Map<string, { key: string; base: string; hankSize: number; share: number; need: number; global: number; shelf: number; min: number; max: number; over: number }>();
            const globalShare = new Map((opts.globalMix || []).map((m) => [`${m.base}||${m.hankSize}`, m.share]));
            const add = (base: string, hankSize: number, share: number) => {
                const key = `${base}||${hankSize}`;
                if (!cand.has(key)) cand.set(key, { key, base, hankSize, share, need: need.get(key)?.need || 0, global: globalShare.get(key) || 0, shelf: opts.stock?.get(key) || 0, ...boundsOf(key, hankSize), over: dyeBounds(hankSize, opts.have ? opts.have(colorway, key) : 0, opts.over ?? OVER_RANGE_SKEINS).max });
            };
            need.forEach((v) => add(v.base, v.hankSize, 0));
            mix.forEach((m) => { const c = cand.get(`${m.base}||${m.hankSize}`); if (c) c.share = m.share; else add(m.base, m.hankSize, m.share); });
            if (opts.combos) {
                for (const k of opts.combos) { const [b, h] = k.split('||'); add(b, Number(h), 0); }
            } else {
                for (const b of new Set([...cand.values()].map((c) => c.base))) {
                    for (const h of opts.sizesFor ? opts.sizesFor(b) : []) if (h > MICRO_GRAMS) add(b, h, 0);
                }
            }
            const options = [...cand.values()];
            // Try with every kept need; if no combination fits, drop the least
            // urgent need and try again.
            // Within the restock range first (dropping the least urgent need
            // for a later batch if that's what it takes); only if no full pair
            // fits within the range at all, let sizes go up to
            // OVER_RANGE_SKEINS past their max (needs kept, then dropped).
            const attempt = (relax: boolean) => {
                let opts2 = relax ? options.map((o) => ({ ...o, max: o.over })) : options;
                const dropped: { key: string; label: string }[] = [];
                for (;;) {
                    const solved = solvePairCounts(opts2, 2, capacity, opts.stockWeight || 0);
                    if (solved) return { solved, dropped };
                    const needed = opts2.filter((o) => o.need > 0);
                    if (!needed.length) return null;
                    const drop = needed[needed.length - 1];
                    dropped.push({ key: drop.key, label: `${drop.base} ${drop.hankSize}g` });
                    opts2 = opts2.map((o) => (o.key === drop.key ? { ...o, need: 0 } : o));
                }
            };
            const got = attempt(false) || (opts.noOver ? null : attempt(true));
            if (got) {
                counts = got.solved.counts; split = got.solved.split;
                got.dropped.forEach((d) => { deferred.push(d.label); need.delete(d.key); });
                options.forEach((o) => { const c = counts!.get(o.key) || 0; if (c > o.max) overRange.push(`+${c - o.max}× ${o.base} ${o.hankSize}g`); });
            } else {
                options.filter((o) => o.need > 0).forEach((o) => { deferred.push(`${o.base} ${o.hankSize}g`); need.delete(o.key); });
            }
        }
        if (!split) {
            // No fill (or no combination fits the bounds): just the needed
            // skeins, balanced across a pair.
            const skeins = [...need.values()].flatMap((v) => Array.from({ length: v.need }, () => v)).sort((a, b) => b.hankSize - a.hankSize);
            const nPans = 2;
            const bins = Array.from({ length: nPans }, () => ({ grams: 0, list: new Map<string, { key: string; base: string; hankSize: number; n: number }>() }));
            for (const sk of skeins) {
                const bin = bins.filter((b) => b.grams + sk.hankSize <= capacity).sort((a, b) => a.grams - b.grams)[0] || bins.sort((a, b) => a.grams - b.grams)[0];
                const k = `${sk.base}||${sk.hankSize}`;
                const e = bin.list.get(k) || { key: k, base: sk.base, hankSize: sk.hankSize, n: 0 };
                e.n++; bin.list.set(k, e); bin.grams += sk.hankSize;
            }
            split = bins.map((b) => [...b.list.values()]);
            counts = new Map([...need.values()].map((v) => [`${v.base}||${v.hankSize}`, v.need]));
        }
        // Nothing to put in the pans (no sales mix / no sizes to fill with, or
        // fill is off for a color with no sized demand): don't emit an empty
        // pair that would still take a rack — report it instead.
        if (!split.some((pan) => pan.some((y) => y.n > 0))) {
            unplanned.push(colorway);
            return;
        }
        // Extra skeins beyond what sales called for (pan notes).
        const extraLeft = new Map<string, number>();
        counts!.forEach((c, k) => {
            const raw = items.filter((i) => `${i.base}||${i.hankSize}` === k).reduce((t, i) => t + i.qty, 0);
            const e = Math.max(0, c - raw);
            if (e > 0) extraLeft.set(k, e);
            topUps += e;
            // This pair's skeins come off the shelf for the batches after it.
            if (opts.stock) opts.stock.set(k, (opts.stock.get(k) || 0) - c);
        });
        for (const pan of split) {
            const yarns = pan.filter((y) => y.n > 0).map((y) => ({ base: y.base, hankSize: y.hankSize, quantity: y.n }));
            const extra: string[] = [];
            for (const y of yarns) {
                const k = `${y.base}||${y.hankSize}`;
                const e = Math.min(extraLeft.get(k) || 0, y.quantity);
                if (e > 0) { extra.push(`+${e}× ${y.base} ${y.hankSize}g`); extraLeft.set(k, (extraLeft.get(k) || 0) - e); }
            }
            pans.push({
                id: Date.now() + seq++ / 1000,
                type: 'pan',
                colorway,
                recipeId: recipe?.id || '',
                recipe: recipe || null,
                capacity,
                yarns,
                totalWeight: yarns.reduce((t, y) => t + y.hankSize * y.quantity, 0),
                notes: [
                    extra.length ? `Topped up to fill the pan (extra stock): ${extra.join(', ')}` : '',
                    deferred.length ? `Not this batch (one pair per color): ${deferred.join(', ')}` : '',
                    full.length ? `Not dyed (already at the top of the restock range): ${full.join(', ')}` : '',
                    overRange.length ? `Over the restock range to fill the pair: ${overRange.join(', ')}` : '',
                    otherCombo.length ? `Not this batch (only ${opts.combos!.map(comboName).join(' + ')} this batch): ${otherCombo.join(', ')}` : '',
                ].filter(Boolean).join(' · '),
            });
        }
    });
    return { pans, topUps, unplanned };
}

/**
 * Choose skein counts for one colorway's pans: every base/size either 0 or
 * within its bounds (`min`/`max` from dyeBounds; else SIZE_BOUNDS) — needs
 * already raised to the minimum are kept — totalling
 * exactly nPans × capacity, splittable into nPans exact pans, and as close as
 * possible to the color's sales mix (by grams; sizes it doesn't sell cost
 * extra, and fewer distinct base/sizes is slightly preferred).
 */
export function solvePairCounts(
    options: { key: string; base: string; hankSize: number; share: number; need: number; global?: number; shelf?: number; min?: number; max?: number }[],
    nPans: number,
    capacity: number,
    shelfWeight = 0
): { counts: Map<string, number>; split: { key: string; base: string; hankSize: number; n: number }[][] } | null {
    const total = nPans * capacity;
    const opts = [...options].sort((a, b) => b.need - a.need || b.share - a.share || b.hankSize - a.hankSize);
    const values = opts.map((o) => {
        const sb = sizeBounds(o.hankSize);
        const max = o.max ?? sb.max;
        const min = Math.max(1, o.min ?? sb.min);
        const out: number[] = [];
        if (max <= 0 || min > max) out.push(0);
        else if (o.need > 0) { for (let c = Math.min(max, Math.max(min, o.need)); c <= max; c++) out.push(c); }
        else { out.push(0); for (let c = min; c <= max; c++) out.push(c); }
        return out;
    });
    const suffixMax: number[] = [];
    for (let i = opts.length - 1; i >= 0; i--) suffixMax[i] = (suffixMax[i + 1] || 0) + Math.max(...values[i]) * opts[i].hankSize;
    const wsum = opts.reduce((t, o) => t + o.share * o.hankSize, 0);
    const target = opts.map((o) => (wsum > 0 ? (total * o.share * o.hankSize) / wsum : 0));
    let best: { score: number; counts: number[]; split: any } | null = null;
    const c: number[] = new Array(opts.length).fill(0);
    const dfs = (i: number, sum: number) => {
        if (sum > total) return;
        if (i === opts.length) {
            if (sum !== total) return;
            let score = 0;
            opts.forEach((o, k) => {
                score += Math.abs(c[k] * o.hankSize - target[k]);
                // Sizes this color doesn't sell cost extra — double if nobody
                // buys that base/size at all (e.g. Nova Fingering 50g).
                if (o.share === 0 && o.need === 0) score += (o.global ? 0.5 : 1) * c[k] * o.hankSize;
                if (c[k] > 0) score += 5;
                // Top-up skeins (beyond the need) the shelf can't cover have
                // to be ordered.
                if (shelfWeight > 0) score += shelfWeight * 0.5 * Math.max(0, c[k] - Math.max(o.need, o.shelf || 0)) * o.hankSize;
            });
            if (best && score >= best.score) return;
            const split = splitIntoPans(opts.map((o, k) => ({ key: o.key, base: o.base, hankSize: o.hankSize, n: c[k] })), nPans, capacity);
            if (split) best = { score, counts: [...c], split };
            return;
        }
        if (sum + suffixMax[i] < total) return;
        for (const v of values[i]) { c[i] = v; dfs(i + 1, sum + v * opts[i].hankSize); }
        c[i] = 0;
    };
    dfs(0, 0);
    if (!best) return null;
    const b = best as { score: number; counts: number[]; split: any };
    return { counts: new Map(opts.map((o, k) => [o.key, b.counts[k]])), split: b.split };
}

/** Split skeins into `nPans` pans of exactly `capacity` grams (whole combos per pan first). */
function splitIntoPans(
    items: { key: string; base: string; hankSize: number; n: number }[],
    nPans: number,
    capacity: number
): { key: string; base: string; hankSize: number; n: number }[][] | null {
    const live = items.filter((x) => x.n > 0);
    if (nPans === 1) return live.reduce((t, x) => t + x.n * x.hankSize, 0) === capacity ? [live] : null;
    const x: number[] = new Array(live.length).fill(0);
    let found: number[] | null = null;
    const dfs = (i: number, sum: number) => {
        if (found || sum > capacity) return;
        if (i === live.length) { if (sum === capacity) found = [...x]; return; }
        const n = live[i].n;
        const order = [n, 0, ...Array.from({ length: Math.max(0, n - 1) }, (_, j) => n - 1 - j).filter((v) => v > 0)];
        for (const v of order) { x[i] = v; dfs(i + 1, sum + v * live[i].hankSize); if (found) return; }
        x[i] = 0;
    };
    dfs(0, 0);
    if (!found) return null;
    const f = found as number[];
    const first = live.map((it, i) => ({ ...it, n: f[i] })).filter((it) => it.n > 0);
    const rest = splitIntoPans(live.map((it, i) => ({ ...it, n: it.n - f[i] })), nPans - 1, capacity);
    return rest ? [first, ...rest] : null;
}


// ---------- Restock plan (what the Demand tab previews and drafts) ----------

export interface RestockPlanInput {
    suggestions: Suggestion[];      // dye-next rows (all of them; no manual picking)
    removed?: Set<string>;          // colorways the user took out of the plan
    added?: string[];               // colorways the user put in (dyed purely by sales mix)
    fill: boolean;                  // top pans up to full + fill a short last batch
    recipes: Recipe[];
    inventory: any[];
    sessions: any[];
    gradients: any[];
    batches?: any[];                // Pipeline batches (a finished session's gradient tray counts only if its batch exists)
    ctx: DemandContext;
    plannedByBaseSize: Map<string, number>;
    inWindow: Unit[];
    units: Unit[];
    supply?: Supply;                // on hand + coming (Pipeline incl. Ready for Labels, planned sessions)
    windowDays?: number;
    labTests?: any[];               // Color Lab sketches to test (each as a pair of colorLab pans)
    labPool?: any[];                // untested Color Lab sketches that may fill racks nothing else can
    forceBatch?: boolean;           // plan a batch even if nothing is running low
    stockBias?: StockBias;          // how much yarn on hand steers the plan (default balanced)
}

/**
 * Build the whole restock plan: every dye-next colorway as pan pairs, batched
 * 9 racks at a time with a gradient tray while dyes still need one, the short
 * last batch topped up with the next best sellers.
 */
export function planRestock(input: RestockPlanInput) {
    const { recipes, ctx } = input;
    const removed = input.removed || new Set<string>();
    // A color + base/size already in an upcoming session: don't start a new
    // pair for that combo — it waits for a later batch. Its other base/sizes
    // still get planned in new batches.
    const upcoming = (input.sessions || [])
        .filter((s) => !s?.archived && (s.pans || []).length)
        // Dated sessions first (earliest), undated drafts last.
        .sort((a, b) => (a.date ? 0 : 1) - (b.date ? 0 : 1) || String(a.date || '').localeCompare(String(b.date || '')));
    const sessionFor = (c: string) => upcoming.find((s) => (s.pans || []).some((p: any) => {
        const r = p.recipeId ? recipes.find((x) => String(x.id) === String(p.recipeId)) : undefined;
        return (r?.name || p.colorway) === c;
    }));
    const sessionForCombo = (c: string, base: string, hankSize: number) => upcoming.find((s) => (s.pans || []).some((p: any) => {
        const r = p.recipeId ? recipes.find((x) => String(x.id) === String(p.recipeId)) : undefined;
        if ((r?.name || p.colorway) !== c) return false;
        return (p.yarns || []).some((y: any) =>
            canonicalYarnRef(y.base, ctx.catalog) === canonicalYarnRef(base, ctx.catalog)
            && (Number(y.hankSize) || sizeFromText(String(y.base || ''), ctx.sizeMappings) || 0) === hankSize);
    }));
    const adjust: { colorway: string; sessionName: string; date: string; base: string; hankSize: number; qty: number; soldOut?: boolean }[] = [];
    // Dyed skeins of a color/base/size on hand + coming (Pipeline, planned
    // sessions): the restock range (SIZE_BOUNDS) counts them, so a session
    // dyes only what brings the total into range (dyeBounds).
    const haveDyed = (colorway: string, combo: string) => {
        const [b, h] = combo.split('||');
        const k = comboKey(colorway, b, Number(h));
        return (input.supply?.onHand.get(k) || 0) + (input.supply?.coming.get(k) || 0);
    };
    const planHave = new Map<string, number>();
    const notePlanned = (pans: any[]) => pans.forEach((p: any) => (p.type === 'pan' ? p.yarns || [] : []).forEach((y: any) => {
        const k = comboKey(p.colorway, y.base, Number(y.hankSize));
        planHave.set(k, (planHave.get(k) || 0) + (Number(y.quantity) || 0));
    }));
    const boundsFor = (colorway: string, combo: string) => dyeBounds(Number(combo.split('||')[1]) || 0, haveDyed(colorway, combo));
    // Retired colors are never planned — under their current or any old name.
    const retired = (c: string) => isRetired(findRecipeByName(recipes, c));
    const chosen = input.suggestions
        .filter((s) => s.colorway && !removed.has(s.colorway) && !retired(s.colorway))
        .filter((s) => {
            // Specialty demand is planned on default bases; a color already
            // being dyed in a session covers that.
            if (!isPlannedCombo(s.base!, s.hankSize!, ctx.catalog)) return !sessionFor(s.colorway!);
            const sess = sessionForCombo(s.colorway!, s.base!, s.hankSize!);
            if (!sess) return true;
            // This combo is already in that session (one pair per color per
            // batch), so more of it waits for a later batch — within what the
            // restock range still allows (dyeBounds).
            const b = boundsFor(s.colorway!, comboOf(s.base!, s.hankSize!));
            if (b.max <= 0) return false;
            adjust.push({ colorway: s.colorway!, sessionName: sess.name, date: sess.date, base: s.base!, hankSize: s.hankSize!, qty: Math.min(b.max, Math.max(b.min, s.suggest)), soldOut: s.soldOut });
            return false;
        })
        // Demand on a specialty base still says "dye this color", but on the
        // default bases (qty 0 = planned purely by mix).
        .map((s) => !isPlannedCombo(s.base!, s.hankSize!, ctx.catalog)
            ? { colorway: s.colorway!, recipeId: s.recipeId, base: '', hankSize: 0, qty: 0 }
            : { colorway: s.colorway!, recipeId: s.recipeId, base: s.base!, hankSize: s.hankSize!, qty: s.suggest });
    const manual = (input.added || []).filter((c) => !removed.has(c) && !retired(c) && !chosen.some((x) => x.colorway === c));
    const asEmpty = (c: string) => ({ colorway: c, recipeId: findRecipeByName(recipes, c)?.id, base: '', hankSize: 0, qty: 0 });
    // Color Lab tests: a pair per sketch, on any Nova Fingering + Luna DK
    // sizes the batch dyes (labPairOn; LAB_TEST_PANS on 20g + 50g).
    const labByName = new Map<string, any>();
    for (const k of input.labTests || []) {
        const name = String(k.customName || k.colorId || 'Color Lab test');
        if (!chosen.some((c) => c.colorway === name) && !manual.includes(name)) labByName.set(name, k);
    }
    const labPans = [...labByName.entries()].flatMap(([name, sk]) => labTestPans(name, sk, ctx, input.units));
    const base = [...chosen, ...manual.map(asEmpty)];

    const gradientDyes = dyesNeedingGradient(input.inventory, input.gradients, input.sessions, input.batches);
    const trayYarn = gradientTrayYarn(input.sessions, ctx);
    // Undyed yarn on the shelf = Inventory − minimums − already-planned
    // sessions. Batches use it up in order (needs, then top-ups), so the
    // first batches lean on what you have and later ones show what to order.
    const stockWeight = STOCK_BIAS_WEIGHT[input.stockBias || 'balanced'] ?? 1;
    const shelfAtStart = undyedStock(input.inventory, ctx, true);
    input.plannedByBaseSize.forEach((q, k) => shelfAtStart.set(k, (shelfAtStart.get(k) || 0) - q));
    const restockOpts: RestockOptions = {
        fill: input.fill,
        mix: (cw) => salesMix(cw, input.inWindow, input.units),
        globalMix: salesMix('', input.inWindow, input.units),
        sizesFor: (b) => (ctx.catalog.find((x) => x.myName === b)?.sizes || []).filter((z: any) => !z.noPlan).map((z) => Number(z.amount)).filter((n) => n > 0),
        isSpecialty: (b, h) => (h ? !isPlannedCombo(b, h, ctx.catalog) : isSpecialtyBase(b, ctx.catalog)),
        stock: new Map(shelfAtStart),
        stockWeight,
        // Skeins earlier batches of this plan already dye count too, so a
        // later batch never pushes a color past the top of its range.
        have: (cw, combo) => haveDyed(cw, combo) + (planHave.get(comboKey(cw, ...combo.split('||') as [string, any])) || 0),
    };
    const itemsOf = (list: typeof base, c: string) => list.filter((x) => x.colorway === c);
    // Colors only below the stock floor (every dye-next row is a floor row —
    // no sales need): they share the reserved racks (RESERVED_STOCK_RACKS).
    const salesNeed = new Set(input.suggestions.filter((s) => !s.belowMin).map((s) => s.colorway));
    const floorOnly = (c: string) => !salesNeed.has(c) && !manual.includes(c) && input.suggestions.some((s) => s.colorway === c && s.belowMin);
    const candidates = (list: typeof base) =>
        [...new Set(list.map((c) => c.colorway))].map((c) => ({
            ...batchCandidate(c, itemsOf(list, c), restockOpts),
            textured: isTexturedColor(findRecipeByName(recipes, c)),
            restock: floorOnly(c),
        }));

    // Next best sellers to fill free racks (fill on): best sellers with the
    // FEWEST weeks of stock first — skeins on hand, in the Pipeline (incl.
    // Ready for Labels) or planned all count, so a color waiting on labels
    // goes to the back of the line. Skips colorways already in this plan or
    // in an upcoming session.
    let fillerNames: string[] = [];
    // Every active color, best sellers with the least stock first: tops up
    // racks still free once fillers run out (a color may then be in two batches).
    let rackFillNames: string[] = [];
    if (input.fill) {
        const taken = new Set([...base.map((c) => c.colorway), ...labByName.keys()]);
        for (const sess of input.sessions || []) {
            if (sess?.archived) continue;
            for (const p of sess.pans || []) {
                const r = p.recipeId ? recipes.find((x) => String(x.id) === String(p.recipeId)) : undefined;
                if (r?.name || p.colorway) taken.add(r?.name || p.colorway);
            }
        }
        const weeks = Math.max(1, (input.windowDays || 90) / 7);
        const sold = new Map(byColorway(input.inWindow).map((a) => [a.colorway!, a.units]));
        const have = new Map<string, number>();
        const addHave = (m?: Map<string, number>) => m?.forEach((q, k) => {
            const cw = k.split('||')[0];
            have.set(cw, (have.get(cw) || 0) + q);
        });
        addHave(input.supply?.onHand);
        addHave(input.supply?.coming);
        // With yarn on hand counting, a seller whose mix the shelf covers
        // moves up by up to 2 (balanced) or 6 (use my yarn) weeks of stock.
        const shelfFit = (c: string) => fillMix(c, restockOpts, restockOpts.isSpecialty!)
            .reduce((t, m) => t + m.share * shelfPairShare(shelfAtStart, comboOf(m.base, m.hankSize)), 0);
        const cover = (c: string) => {
            const perWeek = (sold.get(c) || 0) / weeks;
            const weeksLeft = perWeek > 0 ? (have.get(c) || 0) / perWeek : Infinity;
            return stockWeight > 0 && weeksLeft < Infinity ? weeksLeft - 2 * stockWeight * shelfFit(c) : weeksLeft;
        };
        const byCover = (a: string, b: string) => { const x = cover(a), y = cover(b); return x === y ? 0 : x - y; };
        const allTime = new Map(byColorway(input.units).map((a) => [a.colorway!, a.units]));
        const ok = (c: string) => c && !taken.has(c) && !removed.has(c) && recipes.some((r) => r.name === c) && !retired(c);
        fillerNames = [...new Set([...byColorway(input.inWindow), ...byColorway(input.units)].map((a) => a.colorway!))]
            .filter(ok)
            .sort((a, b) => byCover(a, b) || (sold.get(b) || 0) - (sold.get(a) || 0) || (allTime.get(b) || 0) - (allTime.get(a) || 0));
        // Once the sellers run out, any other active color (least stock first)
        // so the last batch still fills every rack.
        const sellers = new Set(fillerNames);
        fillerNames.push(...recipes.map((r) => r.name!)
            .filter((c) => ok(c) && !sellers.has(c))
            .sort((a, b) => (have.get(a) || 0) - (have.get(b) || 0) || a.localeCompare(b)));
        const active = (c: string) => c && !removed.has(c) && recipes.some((r) => r.name === c) && !retired(c);
        const sellerNames = [...new Set([...byColorway(input.inWindow), ...byColorway(input.units)].map((a) => a.colorway!))].filter(active)
            .sort((a, b) => byCover(a, b) || (sold.get(b) || 0) - (sold.get(a) || 0) || (allTime.get(b) || 0) - (allTime.get(a) || 0));
        const sellerSet = new Set(sellerNames);
        rackFillNames = [...sellerNames, ...recipes.map((r) => r.name!).filter((c) => active(c) && !sellerSet.has(c))
            .sort((a, b) => (have.get(a) || 0) - (have.get(b) || 0) || a.localeCompare(b))];
    }

    // Which colorways share a batch (≤ MAX_COMBOS_PER_BATCH combos each), then
    // each batch's pans built on just its combos, in dye order (speckled, variegated, tonal;
    // each light → dark).
    const labCombos = [...new Set(labPans.flatMap((p) => p.yarns.map((y: any) => comboOf(y.base, y.hankSize))))];
    const allCombos = ctx.catalog
        .filter((b) => b.myName && !isSpecialtyBase(b.myName, ctx.catalog))
        .flatMap((b) => restockOpts.sizesFor!(b.myName!).filter((h) => h > MICRO_GRAMS).map((h) => comboOf(b.myName!, h)));
    const feasibleCache = new Map<string, boolean>();
    const feasible = (combos: string[], capacity = TONAL_PAN_GRAMS) => {
        const key = [...combos].sort().join('|') + '@' + capacity;
        if (!feasibleCache.has(key)) {
            const opts = combos.map((k) => { const [b, h] = k.split('||'); return { key: k, base: b, hankSize: Number(h), share: 1, need: 0 }; });
            feasibleCache.set(key, !!solvePairCounts(opts, 2, capacity));
        }
        return feasibleCache.get(key)!;
    };
    const pairCache = new Map<string, boolean>();
    const canPair = (combos: string[], need: string, qty: number, capacity = TONAL_PAN_GRAMS, colorway = '', strict = false) => {
        const bds = combos.map((k) => (colorway ? boundsFor(colorway, k) : sizeBounds(Number(k.split('||')[1]))));
        const key = (strict ? 'S' : '') + [...combos].sort().join('|') + '#' + need + '#' + qty + '@' + capacity + '#' + combos.map((k, i) => `${k}:${bds[i].min}-${bds[i].max}`).sort().join(',');
        if (!pairCache.has(key)) {
            const opts = combos.map((k, i) => {
                const [b, h] = k.split('||');
                const bd = bds[i];
                return { key: k, base: b, hankSize: Number(h), share: 1, need: k === need ? Math.min(bd.max, Math.max(bd.min, qty)) : 0, min: bd.min, max: bd.max };
            });
            // Fits within the range, or else with up to OVER_RANGE_SKEINS more.
            pairCache.set(key, !!solvePairCounts(opts, 2, capacity) || (!strict && !!solvePairCounts(opts.map((x) => {
                const h = x.hankSize;
                const max = colorway ? dyeBounds(h, haveDyed(colorway, x.key), OVER_RANGE_SKEINS).max : sizeBounds(h).max + OVER_RANGE_SKEINS;
                return { ...x, max };
            }), 2, capacity)));
        }
        return pairCache.get(key)!;
    };
    const priorShare = new Map((restockOpts.globalMix || []).map((m) => [comboOf(m.base, m.hankSize), m.share]));
    // How many colors could top up a free rack on a combo set: a full pair
    // (2 × their pan size) within their restock range, given the dyed stock
    // they already have (no over-range skeins).
    const fillableCache = new Map<string, number>();
    const fillable = (combos: string[]) => {
        const key = [...combos].sort().join('|');
        if (!fillableCache.has(key)) {
            fillableCache.set(key, rackFillNames.filter((c) => {
                const opts = combos.map((k) => {
                    const [b, h] = k.split('||');
                    return { key: k, base: b, hankSize: Number(h), share: 1, need: 0, ...boundsFor(c, k) };
                });
                return !!solvePairCounts(opts, 2, panGramsFor(findRecipeByName(recipes, c)));
            }).length);
        }
        return fillableCache.get(key)!;
    };
    const { slots, noCombo, blocked } = assignBatches(
        candidates(base),
        candidates(fillerNames.map(asEmpty)),
        [...labByName.keys()],
        labCombos,
        gradientDyes.length,
        !!input.forceBatch,
        {
            allCombos, feasible, canPair, bounds: boundsFor, prior: (k) => priorShare.get(k) || 0,
            shelf: shelfAtStart, shelfWeight: stockWeight,
            fillable: input.fill ? fillable : undefined,
            labOk: labOkOn,
            texturedLabs: new Set([...labByName.entries()].filter(([, k]) => isTexturedColor(k)).map(([n]) => n)),
        }
    );
    const fillerSet = new Set(fillerNames);
    const pans: any[] = [];
    const unplanned: string[] = [...noCombo];
    const extras: string[] = [];
    let topUps = 0;
    const stamp = Date.now();
    let seq = 0;
    const dyes = [...gradientDyes];
    const built = slots.map((slot, bi) => {
        const list = slot.colorways.flatMap((c) => (fillerSet.has(c) ? [asEmpty(c)] : itemsOf(base, c)));
        const built = buildRestockPans(list, recipes, { ...restockOpts, combos: slot.combos });
        notePlanned(built.pans);
        topUps += built.topUps;
        built.unplanned.forEach((c) => { if (!fillerSet.has(c)) unplanned.push(c); });
        extras.push(...slot.colorways.filter((c) => fillerSet.has(c) && built.pans.some((p) => p.colorway === c)));
        const load = [
            ...built.pans.map((p) => ({ ...p, id: stamp + seq++ / 1000 })),
            // Lab pairs on this batch's combos (any Nova Fingering + Luna DK sizes).
            ...slot.labs.flatMap((n) => labTestPans(n, labByName.get(n), ctx, input.units, slot.combos)),
        ];
        pans.push(...load);
        return { slot, load: sortPansInDyeOrder(load, recipes, input.inventory), repeats: [] as string[] };
    }).filter((b) => b.load.length);
    // Racks still free: a second pair of a color already planned, for a
    // base/size it needs that none of its pans dye (urgency order). A batch
    // dyeing fewer than MAX_COMBOS_PER_BATCH combos may add the one that lets
    // the most in.
    const combosOf = (load: any[]) => [...new Set(load.flatMap((p: any) => (p.yarns || []).map((y: any) => comboOf(y.base, Number(y.hankSize)))))];
    const dyedBy = new Map<string, Set<string>>();
    built.forEach((b) => b.load.forEach((p: any) => {
        if (p.type !== 'pan') return;
        const m = dyedBy.get(p.colorway) || new Set<string>();
        (p.yarns || []).forEach((y: any) => m.add(comboOf(y.base, Number(y.hankSize))));
        dyedBy.set(p.colorway, m);
    }));
    const unmet = (c: string) => itemsOf(base, c)
        .filter((x) => x.qty > 0 && x.base && x.hankSize && !dyedBy.get(c)?.has(comboOf(x.base, x.hankSize)));
    const texturedName = (c: string) => isTexturedColor(findRecipeByName(recipes, c)) || isTexturedColor(labByName.get(c));
    const order = [...new Set(base.map((c) => c.colorway))];
    for (const b of built) {
        const inBatch = new Set(b.load.map((p: any) => p.colorway).filter(Boolean));
        const room = b.slot.cap - inBatch.size;
        if (room <= 0) continue;
        const have = combosOf(b.load);
        const eligible = (combos: string[]) => {
            const out: string[] = [];
            let textured = 2 * [...inBatch].filter(texturedName).length;
            for (const c of order) {
                if (out.length >= room) break;
                if (inBatch.has(c) || !dyedBy.has(c)) continue;
                if (!unmet(c).some((x) => combos.includes(comboOf(x.base, x.hankSize)))) continue;
                if (texturedName(c)) { if (textured + 2 > MAX_TEXTURED_PANS_PER_BATCH) continue; textured += 2; }
                out.push(c);
            }
            return out;
        };
        let best = { combos: have, got: eligible(have) };
        if (have.length < MAX_COMBOS_PER_BATCH) {
            for (const k of new Set(order.flatMap((c) => unmet(c).map((x) => comboOf(x.base, x.hankSize))))) {
                if (have.includes(k)) continue;
                const got = eligible([...have, k]);
                if (got.some((c) => texturedName(c)) && !feasible([...have, k], TEXTURED_PAN_GRAMS)) continue;
                if (!feasible([...have, k], TONAL_PAN_GRAMS)) continue; // the batch's other racks are tonal
                if (got.length > best.got.length) best = { combos: [...have, k], got };
            }
        }
        if (!best.got.length) continue;
        const add = buildRestockPans(best.got.flatMap((c) => unmet(c)), recipes, { ...restockOpts, combos: best.combos });
        notePlanned(add.pans);
        topUps += add.topUps;
        const extra = add.pans.map((p) => ({ ...p, id: stamp + seq++ / 1000 }));
        if (!extra.length) continue;
        extra.forEach((p: any) => {
            const m = dyedBy.get(p.colorway)!;
            (p.yarns || []).forEach((y: any) => m.add(comboOf(y.base, Number(y.hankSize))));
        });
        pans.push(...extra);
        b.repeats.push(...new Set(extra.map((p: any) => p.colorway)));
        b.load = sortPansInDyeOrder([...b.load, ...extra], recipes, input.inventory);
    }
    // Never leave a rack empty. Racks still free take top-up pairs of the
    // next colors in line (rackFillNames) on the batch's combos: within the
    // restock range first, then least over first. If the batch's combos can't
    // fill every rack that way, it switches to the combos (any one or two
    // base/sizes in Plan with) that can, keeping as many of its colors as
    // possible; colors that don't fit the new combos move to a new batch,
    // which fills the same way. Nothing ever goes past OVER_RANGE_SKEINS over
    // the range: if no combos can fill a rack within that, it stays empty
    // (the Plan page says so).
    const overLevels = (max: number) => {
        const out: { noOver: boolean; over?: number }[] = [{ noOver: true }];
        for (let over = OVER_RANGE_SKEINS; over <= max; over++) out.push({ noOver: false, over });
        return out;
    };
    const comboSets: string[][] = [];
    allCombos.forEach((x, i) => {
        comboSets.push([x]);
        allCombos.slice(i + 1).forEach((y) => comboSets.push([x, y]));
    });
    const pairOf = (p: any) => (p.yarns || []).map((y: any) => [comboKey(p.colorway, y.base, Number(y.hankSize)), Number(y.quantity) || 0] as [string, number]);
    const unnote = (ps: any[]) => ps.forEach((p: any) => (p.type === 'pan' ? pairOf(p) : []).forEach(([k, q]: [string, number]) => planHave.set(k, (planHave.get(k) || 0) - q)));
    const fillTrial = (colors: string[], fixed: any[] | null, labNames: string[], texturedLabs: number, combos: string[], cap: number, maxOver: number) => {
        const labCount = labNames.length;
        const stock = new Map(restockOpts.stock);
        const local = new Map<string, number>();
        const opts: RestockOptions = {
            ...restockOpts, stock, combos,
            have: (cw, k) => restockOpts.have!(cw, k) + (local.get(comboKey(cw, ...k.split('||') as [string, any])) || 0),
        };
        const note = (ps: any[]) => ps.forEach((p: any) => (p.type === 'pan' ? pairOf(p) : []).forEach(([k, q]: [string, number]) => local.set(k, (local.get(k) || 0) + q)));
        const out: any[] = [];
        const kept: string[] = [];
        const dropped: string[] = [];
        const fills: string[] = [];
        let textured = texturedLabs, room = cap - labCount, tops = 0, over = 0;
        // The batch's own lab tests, on these combos.
        if (!fixed) labNames.forEach((n) => out.push(...labTestPans(n, labByName.get(n) || labPool.find(([x]) => x === n)?.[1] || {}, ctx, input.units, combos)));
        if (fixed) {
            note(fixed);
            out.push(...fixed);
            kept.push(...new Set(fixed.map((p: any) => p.colorway)));
            room -= kept.length;
            textured += 2 * kept.filter(texturedName).length;
        } else {
            for (const c of colors) {
                if (room <= 0 || (texturedName(c) && textured + 2 > MAX_TEXTURED_PANS_PER_BATCH)) { dropped.push(c); continue; }
                const items = fillerSet.has(c) || !itemsOf(base, c).length ? [asEmpty(c)] : itemsOf(base, c);
                // A color dyed for what it needs goes where those sizes are dyed.
                const needs = items.filter((x) => x.qty > 0 && x.base && x.hankSize && isPlannedCombo(x.base, x.hankSize, ctx.catalog));
                if (needs.length && !needs.some((x) => combos.includes(comboOf(x.base, x.hankSize)))) { dropped.push(c); continue; }
                const add = buildRestockPans(items, recipes, opts);
                if (!add.pans.length) { dropped.push(c); continue; }
                note(add.pans); out.push(...add.pans); kept.push(c); tops += add.topUps; room--;
                if (texturedName(c)) textured += 2;
            }
        }
        // Sellers within their range first, then Color Lab tests (at most
        // LAB_TESTS_PER_BATCH a batch; their fixed combos must be the
        // batch's), then sellers up to OVER_RANGE_SKEINS over.
        const labs: string[] = [];
        const addLabs = () => {
            if (!labOkOn(combos)) return;
            for (const [name, sk] of labPool) {
                if (room <= 0 || labCount + labs.length >= LAB_TESTS_PER_BATCH) break;
                if (labsUsed.has(name)) continue;
                if (isTexturedColor(sk) && textured + 2 > MAX_TEXTURED_PANS_PER_BATCH) continue;
                out.push(...labTestPans(name, sk, ctx, input.units, combos));
                labs.push(name); room--;
                if (isTexturedColor(sk)) textured += 2;
            }
        };
        for (const lv of overLevels(maxOver)) for (const c of [...rackFillNames, ...(lv.noOver ? [LAB_MARK] : [])]) {
            if (room <= 0) break;
            if (c === LAB_MARK) { addLabs(); continue; }
            if (kept.includes(c) || fills.includes(c)) continue;
            if (texturedName(c) && textured + 2 > MAX_TEXTURED_PANS_PER_BATCH) continue;
            const add = buildRestockPans([asEmpty(c)], recipes, { ...opts, ...lv });
            if (!add.pans.length) continue;
            note(add.pans); out.push(...add.pans); fills.push(c); tops += add.topUps; room--;
            over += lv.over || 0;
            if (texturedName(c)) textured += 2;
        }
        return { combos, pans: out, kept, dropped, fills, labs, room, over, tops, stock, local, fixed: !!fixed };
    };
    const filledLabs: string[] = [];
    const droppedOnce = new Set<string>();
    // Untested Color Lab sketches (not already in the plan or taken out).
    const LAB_MARK = '\u0000lab';
    const labsUsed = new Set<string>([...labByName.keys()]);
    const labPool: [string, any][] = (input.fill ? input.labPool || [] : [])
        .map((k: any) => [String(k.customName || k.colorId || 'Color Lab test'), k] as [string, any])
        .filter(([n]) => !labsUsed.has(n) && !removed.has(n) && !base.some((c) => c.colorway === n));
    for (let bi = 0; bi < built.length && bi < 50; bi++) {
        const b = built[bi] as typeof built[number] & { pending?: string[] };
        const labLoad = b.load.filter((p: any) => p.type === 'colorLab');
        const panLoad = b.load.filter((p: any) => p.type === 'pan');
        const colors = b.pending || [...new Set(panLoad.map((p: any) => p.colorway))].sort((x, y) => {
            const ix = order.indexOf(x), iy = order.indexOf(y);
            return (ix < 0 ? 1e6 : ix) - (iy < 0 ? 1e6 : iy);
        });
        const cap = b.slot.cap;
        const labTextured = 2 * [...new Set(labLoad.map((p: any) => p.colorway))].filter(texturedName).length;
        if (!b.pending && cap - colors.length - new Set(labLoad.map((p: any) => p.colorway)).size <= 0) continue;
        unnote(panLoad);
        const current = combosOf(b.load);
        const labNames = [...new Set(labLoad.map((p: any) => String(p.colorway)))];
        const hasTextured = colors.some(texturedName);
        // Any set that can fill a tonal pair (and a textured one, if a
        // textured color is in) — or a lab pair, while there are sketches to
        // test. A batch with lab tests keeps to sets their pair fits on.
        const sets = comboSets.filter((k) => (labLoad.length ? labOkOn(k) : feasible(k, TONAL_PAN_GRAMS) || (labPool.length > 0 && labOkOn(k))) && (!hasTextured || feasible(k, TEXTURED_PAN_GRAMS)));
        let best: ReturnType<typeof fillTrial> | null = null;
        const score = (t: ReturnType<typeof fillTrial>) => (t.room <= 0 ? 1e9 : -1e6 * t.room) + 1e3 * t.kept.length - t.over - 0.1 * t.labs.length + (t.fixed ? 0.5 : 0);
        // Never past OVER_RANGE_SKEINS over a size's max (e.g. 100g: 10).
        for (const maxOver of [OVER_RANGE_SKEINS]) {
            if (current.length && !b.pending) {
                const t = fillTrial(colors, panLoad, labNames, labTextured, current, cap, maxOver);
                if (!best || score(t) > score(best)) best = t;
            }
            if (best && best.room <= 0 && best.fixed) break;
            for (const k of sets) {
                const t = fillTrial(colors, null, labNames, labTextured, k, cap, maxOver);
                if (!best || score(t) > score(best)) best = t;
            }
            if (best && best.room <= 0) break;
        }
        if (!best) { notePlanned(panLoad); continue; }
        // Commit the winner.
        restockOpts.stock!.clear();
        best.stock.forEach((q, k) => restockOpts.stock!.set(k, q));
        best.local.forEach((q, k) => planHave.set(k, (planHave.get(k) || 0) + q));
        const fresh = best.fixed ? best.pans.slice(panLoad.length) : best.pans;
        const withIds = fresh.map((p: any) => ({ ...p, id: stamp + seq++ / 1000 }));
        if (!best.fixed) {
            const gone = new Set([...panLoad, ...labLoad]);
            for (let i = pans.length - 1; i >= 0; i--) if (gone.has(pans[i])) pans.splice(i, 1);
        }
        pans.push(...withIds);
        topUps += best.tops;
        best.fills.forEach((c) => { if (!extras.includes(c)) extras.push(c); });
        best.labs.forEach((n) => { labsUsed.add(n); filledLabs.push(n); });
        b.slot.labs.push(...best.labs);
        b.slot.combos = best.combos;
        // (Lab tests are rebuilt in withIds when the combos changed.)
        b.load = sortPansInDyeOrder([...(best.fixed ? [...labLoad, ...panLoad] : []), ...withIds], recipes, input.inventory);
        delete b.pending;
        // Colors that don't fit the new combos get a batch of their own.
        const moved = best.dropped.filter((c) => !droppedOnce.has(c));
        best.dropped.filter((c) => droppedOnce.has(c)).forEach((c) => { if (!fillerSet.has(c)) unplanned.push(c); });
        if (moved.length) {
            moved.forEach((c) => droppedOnce.add(c));
            built.push({ slot: { combos: [], colorways: moved, labs: [], tray: false, cap: RACKS_PER_BATCH }, load: [], repeats: [], pending: moved } as any);
        }
    }
    for (let i = built.length - 1; i >= 0; i--) if (!built[i].load.length) built.splice(i, 1);
    // Dye what's on the shelf first: batches your undyed yarn already covers
    // (after what planned sessions use) go first, in urgency order; the rest
    // follow in urgency order. Each batch records what it's short of.
    const onShelf = undyedStock(input.inventory, ctx);
    input.plannedByBaseSize.forEach((q, k) => onShelf.set(k, (onShelf.get(k) || 0) - q));
    const yarnOf = (b: typeof built[number]) => {
        const m = new Map<string, number>();
        const add = (base: string, h: number, q: number) => { const k = `${base}||${h}`; m.set(k, (m.get(k) || 0) + q); };
        b.load.forEach((p: any) => (p.yarns || []).forEach((y: any) => add(y.base, Number(y.hankSize), Number(y.quantity) || 0)));
        if (b.slot.tray) add(trayYarn.base, trayYarn.hankSize, 10);
        return m;
    };
    const fits = (need: Map<string, number>) => [...need].every(([k, q]) => (onShelf.get(k) || 0) >= q);
    const ordered: typeof built = [];
    for (let rest = [...built]; rest.length;) {
        const i = rest.findIndex((b) => fits(yarnOf(b)));
        if (i < 0) { ordered.push(...rest); break; }
        const [b] = rest.splice(i, 1);
        yarnOf(b).forEach((q, k) => onShelf.set(k, (onShelf.get(k) || 0) - q));
        ordered.push(b);
    }
    // What each batch, in this order, still needs from Yarn to order.
    const shelf = undyedStock(input.inventory, ctx);
    input.plannedByBaseSize.forEach((q, k) => shelf.set(k, (shelf.get(k) || 0) - q));
    const yarnShort = ordered.map((b) => {
        const short: { base: string; hankSize: number; qty: number }[] = [];
        yarnOf(b).forEach((q, k) => {
            const have = Math.max(0, shelf.get(k) || 0);
            if (q > have) { const [base, h] = k.split('||'); short.push({ base, hankSize: Number(h), qty: q - have }); }
            shelf.set(k, have - Math.min(q, have));
        });
        return short;
    });
    // Gradient trays go last in the oven order, one per batch while dyes need one.
    const batches = ordered.map((b, bi) => (b.slot.tray && dyes.length ? [...b.load, gradientTray(dyes.shift()!, trayYarn, bi)] : b.load));
    const repeats = ordered.map((b) => b.repeats);
    return { pans, topUps, unplanned, blocked, batches, yarnShort, repeats, extras, manual, gradientDyes, labTests: [...labByName.keys(), ...filledLabs], filledLabs, adjust };
}


// ---------- Stock-up horizon ----------

/**
 * How often the studio dyes: batches per month from the average gap between
 * the last year's session dates (excluding planned/unfinished ones).
 * Falls back to 1.5/month with too little history.
 */
export function dyeCadence(sessions: any[], today: string): number {
    const since = daysAgo(today, 365);
    const dates = [...new Set((sessions || []).filter((s) => s?.archived && s.date && s.date >= since).map((s) => String(s.date).slice(0, 10)))].sort();
    if (dates.length < 3) return 1.5;
    const gaps: number[] = [];
    for (let i = 1; i < dates.length; i++) gaps.push((Date.parse(dates[i]) - Date.parse(dates[i - 1])) / 86400000);
    const avg = gaps.reduce((t, g) => t + g, 0) / gaps.length;
    return Math.round((30.4 / Math.max(1, avg)) * 10) / 10;
}

/**
 * Undyed yarn a typical future batch uses: its colorway pans (8 pairs with a
 * gradient tray, else 9) — 400g tonal, up to 4 textured at 300g — split by the shop's overall sales mix, plus the
 * tray's 10 micro skeins. Rounded up per base/size.
 */
export function projectedBatchYarn(count: number, withTrays: number, mix: { base: string; hankSize: number; share: number }[], trayYarn: { base: string; hankSize: number }) {
    const out = new Map<string, number>();
    if (count <= 0) return out;
    const sold = mix.filter((m) => m.hankSize > MICRO_GRAMS && m.share > 0);
    const avgGrams = sold.reduce((t, m) => t + m.share * m.hankSize, 0);
    for (let b = 0; b < count; b++) {
        const tray = b < withTrays;
        // Most pans are tonal (≤ MAX_TEXTURED_PANS_PER_BATCH are 300g textured).
        const pans = (tray ? RACKS_PER_BATCH - 1 : RACKS_PER_BATCH) * 2;
        const textured = Math.min(MAX_TEXTURED_PANS_PER_BATCH, pans);
        const grams = (pans - textured) * TONAL_PAN_GRAMS + textured * TEXTURED_PAN_GRAMS;
        if (avgGrams > 0) {
            const skeins = grams / avgGrams;
            for (const m of sold) {
                const k = `${m.base}||${m.hankSize}`;
                out.set(k, (out.get(k) || 0) + m.share * skeins);
            }
        }
        if (tray) {
            const k = `${trayYarn.base}||${trayYarn.hankSize}`;
            out.set(k, (out.get(k) || 0) + 10);
        }
    }
    out.forEach((v, k) => out.set(k, Math.ceil(v)));
    return out;
}

// ---------- Color Lab tests ----------

/**
 * Color Lab sketches worth testing, best first: not archived, not already a
 * recipe, never dyed in a session — then ones already tested (oldest first).
 */
export function labTestCandidates(sketches: any[], sessions: any[], recipes: Recipe[]) {
    const tested = new Set<string>();
    (sessions || []).forEach((s) => (s.pans || []).forEach((p: any) => p.type === 'colorLab' && p.colorSketchId && tested.add(String(p.colorSketchId))));
    const recipeNames = new Set(recipes.map((r) => normText(r.name)));
    return (sketches || [])
        .filter((k) => !k.archived && !recipeNames.has(normText(k.customName || k.colorId)))
        .map((k) => ({ sketch: k, name: String(k.customName || k.colorId || 'Color Lab test'), tested: tested.has(String(k.id)) }))
        .sort((a, b) => Number(a.tested) - Number(b.tested) || Number(a.sketch.id) - Number(b.sketch.id));
}


/**
 * The studio's Color Lab test pair on Nova Fingering 20g + Luna DK 50g. On
 * other sizes of the two bases, labPairOn builds the pair instead — always
 * both bases, so the test shows the color on Nova Fingering AND Luna DK.
 *   Pan 1: 10 × Nova Fingering 20g + 2 × Luna DK 50g
 *   Pan 2: 6 × Luna DK 50g
 */
export const LAB_TEST_PANS: { base: string; hankSize: number; quantity: number }[][] = [
    [{ base: 'Nova Fingering', hankSize: 20, quantity: 10 }, { base: 'Luna DK', hankSize: 50, quantity: 2 }],
    [{ base: 'Luna DK', hankSize: 50, quantity: 6 }],
];

/** The two bases every Color Lab test pair shows the color on. */
export const LAB_BASES = ['Nova Fingering', 'Luna DK'];
export const LAB_PAN_GRAMS = 300;

/**
 * A Color Lab test pair on a batch's combos: any Nova Fingering size plus any
 * Luna DK size (both bases in the pair), 2 × LAB_PAN_GRAMS. On Nova Fingering
 * 20g + Luna DK 50g it's the studio recipe (LAB_TEST_PANS). null when the
 * combos don't have one of each base or can't fill the pans exactly.
 */
export function labPairOn(combos: string[], catalog: YarnBase[] = []): { base: string; hankSize: number; quantity: number }[][] | null {
    const of = (name: string) => combos.filter((k) => normText(k.split('||')[0]) === normText(name));
    const nf = of(LAB_BASES[0]), ld = of(LAB_BASES[1]);
    if (nf.length !== 1 || ld.length !== 1) return null;
    const baseName = (b: string) => catalog.find((x) => normText(x.myName) === normText(b))?.myName || b;
    const [nb, nh] = nf[0].split('||'), [lb, lh] = ld[0].split('||');
    if (Number(nh) === 20 && Number(lh) === 50) return LAB_TEST_PANS.map((pan) => pan.map((y) => ({ ...y, base: baseName(y.base) })));
    const opts = [nf[0], ld[0]].map((k) => { const [b, h] = k.split('||'); return { key: k, base: b, hankSize: Number(h), share: 1, need: 1, min: 1, max: 99 }; });
    const solved = solvePairCounts(opts, 2, LAB_PAN_GRAMS);
    if (!solved) return null;
    void nb; void lb;
    return solved.split.map((pan) => pan.filter((y) => y.n > 0).map((y) => ({ base: y.base, hankSize: y.hankSize, quantity: y.n })));
}
export const labOkOn = (combos: string[]) => !!labPairOn(combos);

/** A Color Lab test pair for a sketch on `combos` (labPairOn; default the studio recipe, LAB_TEST_PANS). */
export function labTestPans(name: string, sketch: any, ctx: DemandContext, _units?: Unit[], combos?: string[]) {
    // Use the catalog's spelling of the base names when present.
    const baseName = (b: string) => ctx.catalog.find((x) => normText(x.myName) === normText(b))?.myName || b;
    const recipe = (combos && labPairOn(combos, ctx.catalog)) || LAB_TEST_PANS;
    return recipe.map((recipe, i) => {
        const yarns = recipe.map((y) => ({ ...y, base: baseName(y.base) }));
        return {
            id: Date.now() + Math.random(),
            type: 'colorLab',
            colorway: name,
            recipeId: '',
            recipe: null,
            colorSketchId: String(sketch.id),
            colorSketch: sketch,
            capacity: yarns.reduce((t, y) => t + y.hankSize * y.quantity, 0), // fixed recipe: 300g each
            yarns,
            totalWeight: yarns.reduce((t, y) => t + y.hankSize * y.quantity, 0),
            notes: `Color Lab test (pan ${i + 1} of 2)`,
        };
    });
}
