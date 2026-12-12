import { useMemo, useState } from 'react';
import { toast } from '../lib/toast';
import type { InventoryItem } from '../types';
import { toGrams } from '../lib/lowStock';
import { addOnOrder, onOrderQty, receiveInto } from '../lib/onOrder';
import { DateUtils } from '../lib/dates';


// Yarn first (what shipments usually are), then everything else.
const CATEGORY_ORDER = ['yarn base', 'dye', 'ball band', 'chemical', 'tool', 'other'];

type Line = { key: number; itemId: string; qty: string };
let lineKey = 0;
const blank = (): Line => ({ key: ++lineKey, itemId: '', qty: '' });

// Current amount and display unit. Dyes are always shown in grams, like the table.
function current(item: InventoryItem) {
    if (item.category === 'dye') return { amount: Number(toGrams(item.quantity, item.unit || 'g').toFixed(1)), unit: 'g' };
    return { amount: parseFloat(String(item.quantity)) || 0, unit: item.unit || '' };
}

const OZ_G = 28.3495;
const fmt = (n: number) => Number(n.toFixed(2));

/**
 * mode 'receive': log a delivery. Pick existing items and how many arrived;
 * each amount is ADDED to what's on hand and taken off what's on order.
 * mode 'order': log an order you placed. Each amount is added to what's on
 * order (with one expected arrival date), so order lists stop asking for it.
 */
export function ReceiveShipment({ inventory, saveInventory, onClose, mode = 'receive' }: {
    inventory: any[]; saveInventory: (next: any[]) => any; onClose: () => void; mode?: 'receive' | 'order';
}) {
    const ordering = mode === 'order';
    const [lines, setLines] = useState<Line[]>([blank()]);
    const [saving, setSaving] = useState(false);
    const [arrives, setArrives] = useState('');
    // Receiving: everything still on order, to fill the form in one tap.
    const onOrderItems = useMemo(() => (inventory as InventoryItem[]).filter((i) => onOrderQty(i) > 0), [inventory]);
    const fillFromOrders = () => setLines(onOrderItems.map((i) => ({ key: ++lineKey, itemId: String(i.id), qty: String(fmt(onOrderQty(i))) })));

    const groups = useMemo(() => {
        const byCat = new Map<string, InventoryItem[]>();
        for (const i of inventory as InventoryItem[]) {
            const cat = i.category || 'other';
            if (!byCat.has(cat)) byCat.set(cat, []);
            byCat.get(cat)!.push(i);
        }
        const rank = (c: string) => { const r = CATEGORY_ORDER.indexOf(c); return r < 0 ? CATEGORY_ORDER.length : r; };
        return [...byCat.entries()]
            .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
            .map(([cat, items]) => [cat, [...items].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))] as const);
    }, [inventory]);

    const byId = useMemo(() => new Map((inventory as InventoryItem[]).map((i) => [String(i.id), i])), [inventory]);

    // Total being added per item (the same item can appear on several lines).
    const adds = useMemo(() => {
        const m = new Map<string, number>();
        for (const l of lines) {
            const n = parseFloat(l.qty);
            if (!l.itemId || !(n > 0)) continue;
            m.set(l.itemId, (m.get(l.itemId) || 0) + n);
        }
        return m;
    }, [lines]);

    const update = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
    const remove = (key: number) => setLines((ls) => (ls.length > 1 ? ls.filter((l) => l.key !== key) : [blank()]));

    const save = async () => {
        if (adds.size === 0) return;
        setSaving(true);
        // Receive: added to what's on hand, taken off what's on order. Order: added to what's on order.
        const next = (inventory as InventoryItem[]).map((i) => {
            const add = adds.get(String(i.id));
            if (!add) return i;
            return ordering ? addOnOrder(i, add, arrives || undefined) : receiveInto(i, add);
        });
        const ok = await saveInventory(next);
        setSaving(false);
        const n = `${adds.size} item${adds.size === 1 ? '' : 's'}`;
        if (ok === false) {
            toast(ordering ? 'Could not save the order. Nothing was logged. Try again.' : 'Could not save the shipment — nothing was added. Try again.', 'error', 6000);
            return;
        }
        toast(ordering ? `Order logged: ${n} on order` : `Shipment added to ${n}`, 'success');
        onClose();
    };

    return (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" onClick={onClose}>
            <div className="bg-white rounded-lg card-shadow max-w-2xl w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
                <div className="sticky top-0 bg-white border-b px-6 py-4 flex justify-between items-center">
                    <h3 className="text-xl font-semibold">{ordering ? '📝 Log an order' : '📦 Receive shipment'}</h3>
                    <button onClick={onClose} className="text-gray-500 hover:text-gray-700 text-2xl bg-transparent">✕</button>
                </div>
                <div className="p-4 sm:p-6 space-y-4">
                    <p className="text-sm text-gray-600">
                        {ordering
                            ? <>Pick each item you ordered and how many (dye powder in grams). It's put <strong>on order</strong>, so the order lists stop asking for it. When the box comes, use 📦 Receive shipment.</>
                            : <>Pick each item that arrived and how many. The amount is <strong>added</strong> to what you already have, and taken off what's on order.</>}
                        {' '}New yarn bases or sizes need to be created with + Add Item first.
                    </p>

                    {ordering && (
                        <label className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                            Expected arrival
                            <input type="date" value={arrives} min={DateUtils.getTodayEST()} onChange={(e) => setArrives(e.target.value)} className="px-2 py-1.5 border rounded-lg" />
                            <span className="text-xs text-gray-500">(optional)</span>
                        </label>
                    )}
                    {!ordering && onOrderItems.length > 0 && (
                        <button type="button" onClick={fillFromOrders} className="text-sm text-teal-700 border border-teal-200 px-3 py-1.5 rounded-lg hover:bg-teal-50">
                            📦 Fill in everything on order ({onOrderItems.length} item{onOrderItems.length === 1 ? '' : 's'})
                        </button>
                    )}

                    <div className="space-y-3">
                        {lines.map((l) => {
                            const item = l.itemId ? byId.get(l.itemId) : undefined;
                            const cur = item ? current(item) : null;
                            const total = item ? adds.get(l.itemId) || 0 : 0;
                            const coming = item ? onOrderQty(item) : 0;
                            const jarOz = item?.category === 'dye' ? parseFloat(String(item.purchaseOunces)) : NaN;
                            return (
                                <div key={l.key} className="border rounded-lg p-3 space-y-2">
                                    <div className="flex gap-2 items-center">
                                        <select
                                            value={l.itemId}
                                            onChange={(e) => update(l.key, { itemId: e.target.value })}
                                            className="flex-1 min-w-0 px-2 py-2 border rounded-lg"
                                        >
                                            <option value="">Choose an item…</option>
                                            {groups.map(([cat, items]) => (
                                                <optgroup key={cat} label={cat}>
                                                    {items.map((i) => (
                                                        <option key={i.id} value={String(i.id)}>{i.name || '(unnamed)'}</option>
                                                    ))}
                                                </optgroup>
                                            ))}
                                        </select>
                                        <input
                                            type="number"
                                            min="0"
                                            step="any"
                                            inputMode="decimal"
                                            value={l.qty}
                                            onChange={(e) => update(l.key, { qty: e.target.value })}
                                            placeholder="+ qty"
                                            className="w-24 px-2 py-2 border rounded-lg text-center"
                                        />
                                        <button type="button" onClick={() => remove(l.key)} className="text-gray-400 hover:text-red-600 bg-transparent px-1" title="Remove line">✕</button>
                                    </div>
                                    {cur && (
                                        <p className="text-xs text-gray-600">
                                            {ordering ? (<>
                                                On hand {cur.amount} {cur.unit} · on order {fmt(coming)} {cur.unit}
                                                {total > 0 && <> → <strong className="text-teal-700">{fmt(coming + total)} {cur.unit}</strong></>}
                                            </>) : (<>
                                                {coming > 0 && <>📦 {fmt(coming)} {cur.unit} on order · </>}
                                                On hand {cur.amount} {cur.unit}
                                                {total > 0 && <> → <strong className="text-teal-700">{fmt(cur.amount + total)} {cur.unit}</strong></>}
                                            </>)}
                                            {jarOz > 0 && <span className="text-gray-500"> · 1 jar ({fmt(jarOz)} oz) = {fmt(jarOz * OZ_G)} g</span>}
                                        </p>
                                    )}
                                </div>
                            );
                        })}
                    </div>

                    <button type="button" onClick={() => setLines((ls) => [...ls, blank()])} className="text-teal-700 hover:text-teal-900 bg-transparent font-medium text-sm">
                        + Another item
                    </button>

                    <div className="flex gap-3 pt-2 border-t">
                        <button
                            type="button"
                            onClick={save}
                            disabled={adds.size === 0 || saving}
                            className="flex-1 bg-teal-600 text-white px-4 py-2 rounded-lg hover:bg-teal-700 font-medium disabled:opacity-50"
                        >
                            {saving ? 'Saving…'
                                : ordering ? (adds.size === 0 ? 'Put on order' : `Put ${adds.size} item${adds.size === 1 ? '' : 's'} on order`)
                                : adds.size === 0 ? 'Add to inventory' : `Add to ${adds.size} item${adds.size === 1 ? '' : 's'}`}
                        </button>
                        <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg bg-gray-200 text-gray-700 hover:bg-gray-300">Cancel</button>
                    </div>
                </div>
            </div>
        </div>
    );
}
