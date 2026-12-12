// Incoming stock: what's been ordered but hasn't arrived yet.
//
// Each inventory item can carry `onOrder` (amount in the item's unit; dye
// powder is always grams, like its quantity) and an optional `onOrderDate`
// (expected arrival, YYYY-MM-DD). The order lists subtract it so they stop
// asking for things already bought; "Received" moves it into the quantity.

import { DYE_LOW_STOCK_GRAMS, isLowStock, toGrams } from './lowStock';

/** Amount on order (0 when nothing is). */
export const onOrderQty = (item: any): number => Math.max(0, parseFloat(String(item?.onOrder)) || 0);

/** Expected arrival date (YYYY-MM-DD) or ''. */
export const onOrderDate = (item: any): string => (onOrderQty(item) > 0 && item?.onOrderDate ? String(item.onOrderDate).slice(0, 10) : '');

const round = (n: number, d = 2) => Number(n.toFixed(d));

/** Add `qty` to what's on order; a new date replaces the old one, a blank date keeps it. */
export function addOnOrder<T extends Record<string, any>>(item: T, qty: number, date?: string): T {
    if (!(qty > 0)) return item;
    return { ...item, onOrder: round(onOrderQty(item) + qty), onOrderDate: date || onOrderDate(item) || null };
}

/** Clear what's on order without receiving it (order cancelled). */
export function clearOnOrder<T extends Record<string, any>>(item: T): T {
    return { ...item, onOrder: null, onOrderDate: null };
}

/** Add `received` to the quantity on hand, and take it off what's on order. */
export function receiveInto<T extends Record<string, any>>(item: T, received: number): T {
    if (!(received > 0)) return item;
    const quantity = item.category === 'dye'
        ? round(toGrams(item.quantity, item.unit || 'g') + received, 1)
        : round((parseFloat(String(item.quantity)) || 0) + received);
    const left = Math.max(0, onOrderQty(item) - received);
    return {
        ...item,
        quantity,
        ...(item.category === 'dye' ? { unit: 'g' } : {}),
        onOrder: left > 1e-9 ? round(left) : null,
        onOrderDate: left > 1e-9 ? onOrderDate(item) || null : null,
    };
}

/** Everything on order has arrived. */
export const receiveAll = <T extends Record<string, any>>(item: T): T => receiveInto(item, onOrderQty(item));

/** Low on the shelf, and what's on order won't bring it back above the line. */
export function needsOrder(item: any): boolean {
    if (!isLowStock(item)) return false;
    const coming = onOrderQty(item);
    if (!coming) return true;
    if (item.category === 'dye') return toGrams(item.quantity, item.unit || 'g') + coming < DYE_LOW_STOCK_GRAMS;
    return (parseFloat(String(item.quantity)) || 0) + coming <= (parseFloat(String(item.lowStockThreshold)) || 0);
}

const SHORT = { month: 'short', day: 'numeric' } as const;

/** "arrives Dec 18", "due Dec 2 (late)", or '' with no date. */
export function arrivalLabel(date: string, today: string): string {
    if (!date) return '';
    const d = new Date(date + 'T12:00:00').toLocaleDateString('en-US', SHORT);
    return date < today ? `due ${d} (late)` : `arrives ${d}`;
}

/** Earliest of several arrival dates ('' when none). */
export const earliestDate = (dates: string[]): string => dates.filter(Boolean).sort()[0] || '';

/**
 * Split each batch's shortfall into the part an order already covers and the
 * part still missing, using up what's on order in batch order.
 */
export function coverWithOrders<S extends { qty: number }>(
    perBatch: S[][],
    keyOf: (s: S) => string,
    onOrder: Map<string, number>
): (S & { ordered: number })[][] {
    const left = new Map(onOrder);
    return perBatch.map((shorts) => shorts.map((s) => {
        const k = keyOf(s);
        const have = left.get(k) || 0;
        const ordered = Math.min(have, s.qty);
        left.set(k, have - ordered);
        return { ...s, ordered };
    }));
}
