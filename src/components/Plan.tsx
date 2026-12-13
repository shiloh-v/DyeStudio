import { useEffect, useMemo, useState } from 'react';
import { DateUtils } from '../lib/dates';
import { supabase } from '../lib/supabase';
import { toast } from '../lib/toast';
import { TONAL_PAN_GRAMS, TEXTURED_PAN_GRAMS, LAB_TESTS_PER_BATCH, RESERVED_STOCK_RACKS, MAX_TEXTURED_PANS_PER_BATCH, isTexturedColor, comboLabel, isSpecialtyBase, MICRO_GRAMS, STOCK_BIAS_LABEL, yarnOnOrder, yarnOrderLabel, type StockBias, type YarnOrderRow } from '../lib/demand';
import { promptDialog } from '../lib/dialog';
import { addOnOrder, arrivalLabel, coverWithOrders, onOrderQty } from '../lib/onOrder';
import { DYE_LOW_STOCK_GRAMS } from '../lib/lowStock';
import { type DyeOrderRow, type PlanDyeCheck } from '../lib/dyeUsage';
import { DEMAND_WINDOWS, demandPrefs, demandSummary, type PlanEdits } from '../lib/demandSummary';

const STOCK_BIASES: StockBias[] = ['demand', 'balanced', 'stock'];
const STOCK_BIAS_HELP: Record<StockBias, string> = {
    demand: 'Demand first: combos and top-ups follow sales only; missing yarn goes on the order.',
    balanced: 'Balanced: sales decide the colors and skeins they need; when choices are close, yarn you already have wins.',
    stock: 'Use my yarn: sales still decide the colors and skeins they need; everything else leans on yarn you have so you order less.',
};

const money = (n: number) => `$${(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What to dye next and what yarn to order, from Shopify demand. */
export function Plan({ sales, batches, recipes, kits, settings, inventory, dyeSessions, saveDyeSessions, saveInventory, saveSettings = undefined, gradients = [], colorSketches = [], setActiveTab }) {
    const today = DateUtils.getTodayEST();
    // Sales window + weeks of stock (shared with the Sales tab via prefs).
    const [windowIdx, setWindowIdx] = useState<number>(() => demandPrefs.windowIdx());
    const [targetWeeks, setTargetWeeks] = useState<number>(() => demandPrefs.targetWeeks());
    useEffect(() => { demandPrefs.set('demand_window', windowIdx); }, [windowIdx]);
    useEffect(() => { demandPrefs.set('demand_target_weeks', targetWeeks); }, [targetWeeks]);
    // Floor for every color × default-base size, sales or not (0 = off).
    const [comboMin, setComboMin] = useState<number>(() => demandPrefs.comboMin());
    useEffect(() => { demandPrefs.set('demand_combo_min', comboMin); }, [comboMin]);
    // Edits to the auto-built restock plan (shared with Today/Inventory via prefs).
    const [edits, setEdits] = useState<PlanEdits>(() => demandPrefs.planEdits());
    useEffect(() => { demandPrefs.set('demand_plan_edits', edits); }, [edits]);
    const [addPick, setAddPick] = useState('');
    // Yarn-to-order horizon (months of dyeing, batches per month; null = history).
    const [yarnMonths, setYarnMonths] = useState<number>(() => demandPrefs.yarnMonths());
    const [pace, setPace] = useState<number | null>(() => demandPrefs.batchesPerMonth());
    useEffect(() => { demandPrefs.set('demand_yarn_months', yarnMonths); }, [yarnMonths]);
    useEffect(() => { demandPrefs.set('demand_batches_per_month', pace); }, [pace]);

    const D = useMemo(
        () => demandSummary({ sales, batches, recipes, kits, settings, inventory, dyeSessions, gradients, colorSketches, planEdits: edits, yarnMonths, batchesPerMonth: pace, windowIdx, targetWeeks, comboMin, today }),
        [sales, batches, recipes, kits, settings, inventory, dyeSessions, gradients, colorSketches, edits, yarnMonths, pace, windowIdx, targetWeeks, comboMin, today]
    );
    const { supply, suggestions, yarnOrder, toBuy, yarnOrderCost } = D;
    const snapshot = settings?.shopifyInventory || null;
    const win = D.win;

    // ---------- Dye next → draft session ----------

    const plan = D.plan;
    const dyeNeeds = D.dyeNeeds;
    const dyeCheck = dyeNeeds.batches;
    const planPans = plan.batches.flat().filter((p) => p.type === 'pan' || p.type === 'colorLab');
    const planColorways = [...new Set(planPans.map((p) => p.colorway))];
    // Each batch's yarn / dye shortfall, split into what's already on order and what's still missing.
    const yarnCover = useMemo(
        () => coverWithOrders((plan.yarnShort || []) as { base: string; hankSize: number; qty: number }[][], (s) => `${s.base}||${s.hankSize}`, yarnOnOrder(inventory || [], D.ctx)),
        [plan, inventory, D.ctx]
    );
    const dyeCover = useMemo(() => {
        const coming = new Map<string, number>();
        (inventory || []).forEach((i: any) => {
            const k = String(i.name || '').toLowerCase();
            if (i.category === 'dye' && onOrderQty(i)) coming.set(k, (coming.get(k) || 0) + onOrderQty(i));
        });
        return coverWithOrders(dyeCheck.map((c) => c.short.map((d) => ({ ...d, qty: d.grams }))), (s) => s.name.toLowerCase(), coming);
    }, [dyeCheck, inventory]);

    // "Mark ordered": put what the order list suggests on order in Inventory.
    const markOrdered = async (lines: { itemId: string | number | undefined; qty: number }[], what: string) => {
        const add = new Map<string, number>();
        lines.forEach((l) => { if (l.itemId != null && l.qty > 0) add.set(String(l.itemId), (add.get(String(l.itemId)) || 0) + l.qty); });
        if (!add.size || !saveInventory) return;
        const date = await promptDialog({
            title: `Mark ${what} ordered`,
            message: 'Expected arrival (optional). The order lists stop asking for it; tap ✓ Received in Inventory when it comes.',
            inputType: 'date',
            confirmText: 'Mark ordered',
        });
        if (date == null) return;
        const ok = await saveInventory((inventory || []).map((i: any) => (add.has(String(i.id)) ? addOnOrder(i, add.get(String(i.id))!, date || undefined) : i)));
        if (ok === false) { toast('Could not save. Nothing was marked ordered.', 'error'); return; }
        toast(`Marked ${what} ordered`, 'success');
    };
    // Bases the plan uses (Yarn Bases' "Specialty base" flag, the same switch).
    const yarnBases: any[] = (settings?.yarnBases || []).filter((b: any) => b?.myName);
    // Sizes per base too (size.noPlan); micros are only for gradient trays.
    const planBases = yarnBases.map((b: any) => ({
        name: String(b.myName),
        on: !isSpecialtyBase(b.myName, yarnBases),
        sizes: (b.sizes || []).map((z: any) => Number(z.amount)).filter((h: number) => h > MICRO_GRAMS)
            .map((h: number) => ({ grams: h, on: !(b.sizes || []).find((z: any) => Number(z.amount) === h)?.noPlan })),
    }));
    const plannedCount = planBases.filter((b) => b.on).reduce((t, b) => t + b.sizes.filter((z) => z.on).length, 0);
    const toggleBase = async (name: string, grams?: number) => {
        if (!saveSettings) return;
        const base = planBases.find((b) => b.name === name);
        if (!base) return;
        const turningOff = grams == null ? base.on : base.on && !!base.sizes.find((z) => z.grams === grams)?.on;
        const losing = grams == null ? base.sizes.filter((z) => z.on).length : 1;
        if (turningOff && plannedCount - losing <= 0) { toast('Keep at least one base and size in the plan.', 'info'); return; }
        await saveSettings({
            ...settings,
            yarnBases: (settings?.yarnBases || []).map((b: any) => {
                if (b?.myName !== name) return b;
                if (grams == null) return { ...b, specialty: !!turningOff };
                const sizes = (b.sizes || []).map((z: any) => (Number(z.amount) === grams ? { ...z, noPlan: !!turningOff } : z));
                // Turning a size on for a base that's off turns the base on too.
                return { ...b, sizes, ...(!base.on ? { specialty: false } : {}) };
            }),
        });
    };
    const removeColorway = (c: string) => setEdits((e) => ({ ...e, removed: [...new Set([...e.removed, c])], added: e.added.filter((x) => x !== c) }));
    const addColorway = (c: string) => c && setEdits((e) => ({ ...e, added: [...new Set([...e.added, c])], removed: e.removed.filter((x) => x !== c) }));
    const labIds = edits.labTests || [];
    const addLabTest = (id: string) => id && setEdits((e) => ({ ...e, labTests: [...new Set([...(e.labTests || []), id])] }));
    const removeLabTest = (id: string) => setEdits((e) => ({ ...e, labTests: (e.labTests || []).filter((x) => x !== id) }));
    // Nothing running low: plan a batch anyway, starting with untested Color Lab sketches.
    const planAnyway = () => setEdits((e) => ({
        ...e,
        forceBatch: true,
        labTests: (e.labTests || []).length ? e.labTests : D.labCandidates.filter((c) => !c.tested).slice(0, LAB_TESTS_PER_BATCH).map((c) => String(c.sketch.id)),
    }));
    const edited = edits.removed.length > 0 || edits.added.length > 0 || labIds.length > 0 || !!edits.forceBatch;
    const resetPlan = () => {
        const fresh = { removed: [], added: [], fill: edits.fill, labTests: [], forceBatch: false, stockBias: edits.stockBias };
        // Save now: drafting navigates away before the effect would persist it.
        demandPrefs.set('demand_plan_edits', fresh);
        setEdits(fresh);
    };

    // Draft plan batches as Dye Sessions: all of them, or one (`only` = its index).
    const [saving, setSaving] = useState(false);
    const createDraftSessions = async (only?: number) => {
        const picked = only == null ? plan.batches : plan.batches.slice(only, only + 1);
        if (!picked.length || saving) return;
        const nums = (dyeSessions || [])
            .map((s) => s.sessionId || s.session_id)
            .filter((id) => id && String(id).startsWith('DS-'))
            .map((id) => parseInt(String(id).substring(3)))
            .filter((n) => !isNaN(n));
        let next = (nums.length ? Math.max(...nums) : 0) + 1;
        const label = new Date(today + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const notes = `Drafted from Plan (${win.label} of Shopify sales, ${targetWeeks}-week target).` +
            (plan.topUps ? ` Pans topped up to ${TONAL_PAN_GRAMS}g (tonal) / ${TEXTURED_PAN_GRAMS}g (variegated/speckled) in each color's sales mix (see pan notes).` : '') +
            (plan.extras.length ? ` Batch filled with next best sellers: ${plan.extras.join(', ')}.` : '') +
            (plan.labTests.length ? ` Color Lab tests: ${plan.labTests.join(', ')}.` : '');
        const parts = picked.length;
        // Studio naming: "YYYY Session N", continuing the year's numbering
        // (counts both "YYYY Session N" and older "YYYY Batch N" names).
        const year = today.slice(0, 4);
        let sessionNo = Math.max(0, ...(dyeSessions || []).map((s) => {
            const m = String(s.name || '').match(/^(\d{4})\s+(?:Session|Batch)\s+(\d+)/i);
            return m && m[1] === year ? parseInt(m[2]) : 0;
        }));
        const created = picked.map((load, i) => {
            const tray = load.find((p) => p.type === 'gradientTray');
            return {
                id: Date.now() + i,
                sessionId: `DS-${String(next++).padStart(3, '0')}`,
                name: `${year} Session ${++sessionNo}`,
                date: '', // no date until you set one (so a draft is never mistaken for scheduled)
                needsReview: true, // until you confirm it in Dye Sessions
                pans: load,
                notes: `${load.some((p) => p.type === 'colorLab') ? 'Test & restock' : 'Restock'}${parts > 1 ? ` (${i + 1} of ${parts})` : ''} drafted ${label}. ` + notes + (tray ? ` Gradient tray: ${tray.gradientDye}.` : ''),
            };
        });
        // The "needs review" flag needs its DB column (sql/dye-sessions-needs-review.sql).
        const { error: reviewColErr } = await supabase.from('dye_sessions').select('needsReview').limit(1);
        if (reviewColErr) toast('Heads up: run sql/dye-sessions-needs-review.sql in Supabase so drafts keep their "Needs review" flag.', 'info', 9000);
        setSaving(true);
        const ok = await saveDyeSessions([...(dyeSessions || []), ...created]);
        setSaving(false);
        if (!ok) return; // the save already said what failed; keep the plan as it was
        if (only == null) {
            resetPlan();
            toast(`${parts} draft batch${parts === 1 ? '' : 'es'} created with no date yet. Review and date ${parts === 1 ? 'it' : 'them'} in Dye Sessions.`, 'success', 7000);
            setActiveTab('sessions');
            return;
        }
        // One batch: stay here for the rest. Its colors now count as scheduled,
        // so the plan rebuilds without them; drop its added colors and Color
        // Lab tests from the edits so they aren't planned a second time.
        const load = picked[0];
        const names = new Set(load.map((p: any) => p.colorway).filter(Boolean));
        const labs = new Set(load.filter((p: any) => p.type === 'colorLab').map((p: any) => String(p.colorSketchId)));
        const nextEdits = {
            ...edits,
            added: edits.added.filter((c) => !names.has(c)),
            labTests: (edits.labTests || []).filter((id) => !labs.has(String(id))),
            forceBatch: false,
        };
        demandPrefs.set('demand_plan_edits', nextEdits);
        setEdits(nextEdits);
        toast(`${created[0].name} added to Dye Sessions as a draft with no date yet. The plan below is rebuilt without it.`, 'success', 7000);
    };

    // Which section shows (tiles at the top).
    const [section, setSectionState] = useState<string>(() => { try { return localStorage.getItem('plan_section') || 'batches'; } catch { return 'batches'; } });
    const setSection = (v: string) => { setSectionState(v); try { localStorage.setItem('plan_section', v); } catch { /* ignore */ } };
    const lowUrgent = suggestions.filter((s) => s.weeksLeft < 2).length;
    const dyeToBuy = (dyeNeeds.order || []).filter((r) => r.toOrder > 0).length;
    const shortRacks = plan.batches.filter((b) => {
        const g = b.filter((p) => p.type === 'pan' || p.type === 'colorLab').length;
        return Math.ceil(g / 2) + (b.some((p) => p.type === 'gradientTray') ? 1 : 0) < 9;
    }).length;
    const sections = [
        { id: 'batches', icon: '📋', label: 'Batches', value: plan.batches.length ? `${plan.batches.length} ready` : 'None', sub: shortRacks ? `${shortRacks} not full` : plan.batches.length ? 'all full' : '', warn: shortRacks > 0 },
        { id: 'low', icon: '🧪', label: 'Running low', value: `${new Set(suggestions.map((s) => s.colorway)).size} colors`, sub: lowUrgent ? `${lowUrgent} under 2 weeks` : '', warn: lowUrgent > 0 },
        { id: 'yarn', icon: '🧶', label: 'Yarn to order', value: toBuy.length ? `${toBuy.length} item${toBuy.length === 1 ? '' : 's'}` : 'Covered ✓', sub: toBuy.length && yarnOrderCost > 0 ? `≈ ${money(yarnOrderCost)}` : '' },
        { id: 'dye', icon: '🎨', label: 'Dye to order', value: dyeToBuy ? `${dyeToBuy} dye${dyeToBuy === 1 ? '' : 's'}` : 'Covered ✓', sub: '' },
    ];

    if (!D.lines.length) {
        return (
            <div className="space-y-6">
                <h2 className="text-2xl font-bold text-gray-900">Plan</h2>
                <button onClick={() => setActiveTab('demand')} className="w-full text-left bg-white rounded-lg card-shadow p-6 hover:bg-gray-50">
                    <p className="text-gray-700">Planning works from your Shopify sales. Import your orders on <strong>Shop → Sales</strong> to see what to dye next and what yarn to order. →</p>
                </button>
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <div>
                <h2 className="text-2xl font-bold text-gray-900">Plan</h2>
                <p className="text-sm text-gray-600 mt-1">What to dye next and what to buy, from your Shopify sales.</p>
                <p className="text-xs text-gray-500 mt-1">
                    Sales through {DateUtils.formatDate(D.lastDate)}
                    {' · '}{supply.source === 'shopify'
                        ? <>stock levels from {DateUtils.formatDate(String(snapshot.importedAt).slice(0, 10))}</>
                        : <>stock <strong>estimated</strong></>}
                    {' · '}<button onClick={() => setActiveTab('demand')} className="text-teal-700 underline">update in Shop → Sales</button>
                </p>
            </div>

            {/* One section at a time: tap a tile. */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {sections.map((t) => (
                    <button key={t.id} type="button" onClick={() => setSection(t.id)} aria-pressed={section === t.id}
                        className={`text-left rounded-lg border p-3 ${section === t.id ? 'border-teal-600 bg-teal-50 ring-1 ring-teal-600' : 'border-gray-200 bg-white hover:bg-gray-50'}`}>
                        <div className="text-xs text-gray-500">{t.icon} {t.label}</div>
                        <div className="text-lg font-semibold text-gray-900 leading-tight">{t.value}</div>
                        {t.sub && <div className={`text-xs ${t.warn ? 'text-red-600 font-medium' : 'text-gray-500'}`}>{t.sub}</div>}
                    </button>
                ))}
            </div>

            <PlanSettings edits={edits} setEdits={setEdits} planBases={planBases} toggleBase={saveSettings ? toggleBase : undefined}
                windowIdx={windowIdx} setWindowIdx={setWindowIdx} targetWeeks={targetWeeks} setTargetWeeks={setTargetWeeks}
                comboMin={comboMin} setComboMin={setComboMin} winLabel={win.label} />

                    {/* Running low */}
                    {section === 'low' && <div className="bg-white rounded-lg card-shadow p-6">
                        <h3 className="text-lg font-semibold mb-1">🧪 Running low</h3>
                        <p className="text-sm text-gray-600 mb-1">
                            Colors and sizes that will sell out within <strong>{targetWeeks} weeks</strong> at your pace over the last {win.label.toLowerCase()}{comboMin > 0 && <>, or have fewer than <strong>{comboMin}</strong> in stock</>}. <strong>Dye</strong> = skeins to dye to get back to that. The batches are built from this list.
                        </p>
                        <p className="text-xs text-gray-500 mb-4">
                            <strong>Weeks left</strong> = (on hand + coming) ÷ sold per week. <strong>Sold out</strong> colors use their 12-month pace, since a sold-out color can't show recent sales.{' '}
                            {supply.source === 'shopify'
                                ? <>On-hand counts from your Shopify stock levels ({DateUtils.formatDateTime(snapshot.importedAt)}).</>
                                : <>On-hand is <strong>estimated</strong> from Stocked batches minus sales. Use <em>Update stock levels</em> for exact counts.</>}
                        </p>
                        {D.specialtyLow.length > 0 && (
                            <p className="text-xs text-gray-500 mb-3">
                                Also low on <strong>bases or sizes you don't plan with</strong> (not dyed automatically; these colors are planned on the bases and sizes that are on):{' '}
                                {D.specialtyLow.map((s) => `${s.colorway} · ${comboLabel(s.base!, s.hankSize!)}${s.soldOut ? ' (sold out)' : ''}`).join('; ')}.
                            </p>
                        )}
                        {suggestions.length === 0 ? (
                            <p className="text-sm text-gray-600">Nothing is running low at this target. 🎉</p>
                        ) : (
                            <>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-sm">
                                        <thead>
                                            <tr className="text-left text-gray-500 border-b">
                                                <th className="py-2 pr-2 sm:pr-4">Colorway · base</th>
                                                <th className="hidden sm:table-cell py-2 pr-2 sm:pr-4 text-right">Sold / wk</th>
                                                <th className="py-2 pr-2 sm:pr-4 text-right">On hand</th>
                                                <th className="hidden sm:table-cell py-2 pr-2 sm:pr-4 text-right" title="In the Pipeline (dyeing/drying/ready) or in a planned dye session">Coming</th>
                                                <th className="py-2 pr-2 sm:pr-4 text-right whitespace-nowrap">Weeks left</th>
                                                <th className="py-2 text-right">Dye</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {suggestions.slice(0, 30).map((s) => {
                                                const urgent = s.weeksLeft < 2;
                                                return (
                                                    <tr key={s.key} className="border-b border-gray-100">
                                                        <td className="py-2 pr-2 sm:pr-4">
                                                            <span className="font-medium text-gray-900">{s.colorway}</span> <span className="text-gray-500">· {comboLabel(s.base!, s.hankSize!)}</span>
                                                            {s.belowMin && (
                                                                <span className="ml-2 text-xs bg-gray-100 text-gray-600 rounded px-1.5 py-0.5 whitespace-nowrap"
                                                                    title={`No sales need: added to keep at least ${s.belowMin} of this base/size.`}>
                                                                    Min {s.belowMin}
                                                                </span>
                                                            )}
                                                            {s.soldOut && (
                                                                <span className="ml-2 text-xs bg-red-50 text-red-700 rounded px-1.5 py-0.5 whitespace-nowrap"
                                                                    title={`No stock left. Sold ${s.yearUnits} in the past 12 months${s.lastSale ? `, last on ${DateUtils.formatDate(s.lastSale)}` : ''} — recent sales are low because it's sold out, so this uses the 12-month pace.`}>
                                                                    Sold out{s.lastSale ? ` since ${DateUtils.formatDate(s.lastSale)}` : ''} · {s.yearUnits}/yr
                                                                </span>
                                                            )}
                                                        </td>
                                                        <td className="hidden sm:table-cell py-2 pr-2 sm:pr-4 text-right tabular-nums">{s.perWeek.toFixed(1)}</td>
                                                        <td className="py-2 pr-2 sm:pr-4 text-right tabular-nums">{s.onHand}{supply.source === 'estimate' && <span className="text-gray-400"> est.</span>}</td>
                                                        <td className="hidden sm:table-cell py-2 pr-2 sm:pr-4 text-right tabular-nums">{s.coming || '—'}</td>
                                                        <td className={`py-2 pr-2 sm:pr-4 text-right tabular-nums ${urgent ? 'text-red-600 font-semibold' : ''}`}>
                                                            {urgent ? '⚠ ' : ''}{Number.isFinite(s.weeksLeft) ? s.weeksLeft.toFixed(1) : '—'}
                                                        </td>
                                                        <td className={`py-2 text-right tabular-nums ${edits.removed.includes(s.colorway!) ? 'text-gray-400 line-through' : ''}`} title={edits.removed.includes(s.colorway!) ? 'Removed from the plan' : undefined}>{s.suggest}</td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                                {suggestions.length > 30 && (
                                    <p className="text-xs text-gray-500 mt-2">+ {suggestions.length - 30} more (all of them feed the batch plan).</p>
                                )}
                            </>
                        )}
                    </div>}

                    {/* Batches */}
                    {section === 'batches' && <PlanPreview
                        plan={plan}
                        dyeCheck={dyeCheck}
                        yarnCover={yarnCover}
                        dyeCover={dyeCover}
                        planColorways={planColorways}
                        edits={edits}
                        setEdits={setEdits}
                        edited={edited}
                        resetPlan={resetPlan}
                        removeColorway={removeColorway}
                        addColorway={addColorway}
                        addPick={addPick}
                        setAddPick={setAddPick}
                        recipes={recipes}
                        onCreate={createDraftSessions}
                        saving={saving}
                        labCandidates={D.labCandidates}
                        labIds={labIds}
                        addLabTest={addLabTest}
                        removeLabTest={removeLabTest}
                        planAnyway={planAnyway}
                        vendorOf={(b: string) => String(yarnBases.find((x: any) => x.myName === b)?.supplierName || '').trim() || undefined}
                    />}

                    {/* Yarn to order */}
                    {section === 'yarn' && <YarnToOrder rows={yarnOrder} toBuy={toBuy} total={yarnOrderCost} horizon={D.horizon} yarnMonths={yarnMonths} setYarnMonths={setYarnMonths} pace={pace} setPace={setPace} today={today} onMarkOrdered={saveInventory ? markOrdered : undefined} />}

                    {/* Dye to order */}
                    {section === 'dye' && (plan.batches.length > 0
                        ? <DyeToOrder rows={dyeNeeds.order} checks={dyeCheck} today={today} onMarkOrdered={saveInventory ? markOrdered : undefined} />
                        : <div className="bg-white rounded-lg card-shadow p-6 text-sm text-gray-600">No batches planned, so no dye needed.</div>)}
        </div>
    );
}

const grams = (n: number) => `${Math.abs(n) < 10 ? Number(n.toFixed(1)) : Math.round(n)} g`;

/** Dye powder the batch plan needs, against what's on the shelf after planned sessions. */
type MarkOrdered = (lines: { itemId: string | number | undefined; qty: number }[], what: string) => void;

const OZ_G = 28.3495;
/** Grams a dye order row buys: whole jars when a jar size is set. */
const dyeOrderGrams = (r: DyeOrderRow) => (r.jars && r.jarOz ? Number((r.jars * r.jarOz * OZ_G).toFixed(1)) : r.toOrder);

/** "📦 12 on order · arrives Dec 18" badge. */
function OnOrderNote({ amount, date, today }: { amount: string; date: string; today: string }) {
    return <span className="ml-2 text-xs bg-blue-50 text-blue-800 rounded px-1.5 py-0.5 whitespace-nowrap" title="Ordered, not here yet (set in Inventory). Counted so it isn't ordered twice.">📦 {amount} on order{date ? ` · ${arrivalLabel(date, today)}` : ''}</span>;
}

function DyeToOrder({ rows, checks, today, onMarkOrdered }: { rows: DyeOrderRow[]; checks: PlanDyeCheck[]; today: string; onMarkOrdered?: MarkOrdered }) {
    const [showCovered, setShowCovered] = useState(false);
    const toBuy = rows.filter((r) => r.toOrder > 0);
    const covered = rows.filter((r) => r.toOrder === 0);
    const untracked = [...new Set(checks.flatMap((c) => c.untracked))].sort();
    const unknown = [...new Set(checks.flatMap((c) => c.unknown))];
    const bySupplier = new Map<string, DyeOrderRow[]>();
    toBuy.forEach((r) => {
        const k = r.supplier || 'Supplier not set';
        if (!bySupplier.has(k)) bySupplier.set(k, []);
        bySupplier.get(k)!.push(r);
    });
    const amount = (r: DyeOrderRow) => r.jars ? `${r.jars} × ${Number(r.jarOz!.toFixed(2))} oz` : `${r.toOrder} g`;
    const total = toBuy.reduce((t, r) => t + (r.price || 0), 0);
    const unpriced = toBuy.filter((r) => r.price == null).length;
    const copy = async () => {
        const text = [...bySupplier.entries()].map(([sup, rs]) => `${sup}\n` + rs.map((r) => `  ${amount(r)} ${r.name}${r.price != null ? ` — ${money(r.price)}` : ''}`).join('\n')).join('\n\n');
        try { await navigator.clipboard.writeText(text); toast('Dye order copied', 'success'); } catch { toast('Could not copy', 'error'); }
    };
    const head = (
        <thead><tr className="text-left text-gray-500 border-b">
            <th className="py-2 pr-4">Dye</th>
            <th className="py-2 pr-4 text-right" title="Powder the batches in this plan use">This plan</th>
            <th className="py-2 pr-4 text-right" title="Powder in Inventory after your planned Dye Sessions take theirs">On hand</th>
            <th className="py-2 pr-4 text-right" title={`Enough for the plan, plus back up to the ${DYE_LOW_STOCK_GRAMS} g low-stock line, in jars of the size you last bought`}>To order</th>
            <th className="py-2 text-right" title="From the jar price in Inventory, or its cost per gram">Price</th>
            {onMarkOrdered && <th className="py-2 pl-3"></th>}
        </tr></thead>
    );
    const Row = ({ r }: { r: DyeOrderRow }) => (
        <tr className="border-b border-gray-100">
            <td className="py-2 pr-4">
                {r.name}
                {r.short > 0 && <span className="ml-2 text-xs bg-amber-50 text-amber-800 rounded px-1.5 py-0.5 whitespace-nowrap" title="The plan uses more than you have">short {grams(r.short)}</span>}
                {r.onOrder > 0 && <OnOrderNote amount={grams(r.onOrder)} date={r.arrives} today={today} />}
            </td>
            <td className="py-2 pr-4 text-right tabular-nums">{grams(r.needed)}</td>
            <td className="py-2 pr-4 text-right tabular-nums">{grams(Math.max(0, r.available))}</td>
            <td className="py-2 pr-4 text-right tabular-nums font-semibold" title={r.jars ? `${r.toOrder} g needed` : undefined}>{r.toOrder ? amount(r) : r.onOrder > 0 ? <span className="text-blue-800 font-normal">on order</span> : '✓'}</td>
            <td className="py-2 text-right tabular-nums">{r.toOrder ? (r.price != null ? money(r.price) : '—') : ''}</td>
            {onMarkOrdered && <td className="py-2 pl-3 text-right">
                {r.toOrder > 0 && <button onClick={() => onMarkOrdered([{ itemId: r.itemId, qty: dyeOrderGrams(r) }], r.name)} className="text-xs text-teal-700 hover:underline whitespace-nowrap" title={`Put ${amount(r)} on order in Inventory`}>Mark ordered</button>}
            </td>}
        </tr>
    );
    return (
        <div className="bg-white rounded-lg card-shadow p-6">
            <div className="flex flex-wrap justify-between items-center gap-3 mb-1">
                <h3 className="text-lg font-semibold">🎨 Dye to order</h3>
                {toBuy.length > 0 && <button onClick={copy} className="text-sm text-teal-700 border border-teal-200 px-2 py-1 rounded hover:bg-teal-50">📋 Copy list</button>}
            </div>
            <p className="text-sm text-gray-500 mb-4">
                Dye powder for the batches above, from their recipes, after your planned Dye Sessions take theirs. Orders cover any shortfall plus enough to stay at or above {DYE_LOW_STOCK_GRAMS} g, minus what's already on order, rounded up to the jar size you last bought (set in Inventory).
            </p>
            {rows.length === 0 ? <p className="text-sm text-gray-600">No dye in Inventory is used by the batches above.</p> : (
                <>
                    {toBuy.length === 0 ? <p className="text-sm text-gray-600 mb-2">You have enough dye powder for everything above. 🎉</p> : (
                        [...bySupplier.entries()].map(([sup, rs]) => (
                            <div key={sup} className="mb-4">
                                <div className="flex justify-between items-center gap-2 mb-1">
                                    <span className="text-sm font-semibold text-gray-700">{sup}</span>
                                    {onMarkOrdered && rs.length > 1 && <button onClick={() => onMarkOrdered(rs.map((r) => ({ itemId: r.itemId, qty: dyeOrderGrams(r) })), `${sup} dyes`)} className="text-xs text-teal-700 border border-teal-200 px-2 py-0.5 rounded hover:bg-teal-50">Mark all ordered</button>}
                                </div>
                                <div className="overflow-x-auto"><table className="w-full text-sm">{head}<tbody>{rs.map((r) => <Row key={r.name} r={r} />)}</tbody></table></div>
                            </div>
                        ))
                    )}
                    {toBuy.length > 0 && (
                        <div className="text-right text-sm text-gray-700">
                            Estimated total: <strong>{money(total)}</strong> <span className="text-gray-500">(before shipping{unpriced ? `; ${unpriced} dye${unpriced === 1 ? ' has' : 's have'} no price in Inventory` : ''})</span>
                        </div>
                    )}
                    {covered.length > 0 && (
                        <div className="mt-3">
                            <button onClick={() => setShowCovered(!showCovered)} className="text-sm text-teal-700 hover:underline">
                                {showCovered ? 'Hide' : 'Show'} {covered.length} dye{covered.length === 1 ? '' : 's'} already covered (on hand or on order)
                            </button>
                            {showCovered && <div className="overflow-x-auto mt-2"><table className="w-full text-sm">{head}<tbody>{covered.map((r) => <Row key={r.name} r={r} />)}</tbody></table></div>}
                        </div>
                    )}
                </>
            )}
            {(untracked.length > 0 || unknown.length > 0) && (
                <div className="mt-4 text-sm text-gray-600 space-y-1">
                    {untracked.length > 0 && <p><strong>Not in Inventory</strong> (can't be checked): {untracked.join(', ')}</p>}
                    {unknown.length > 0 && <p><strong>No recipe dyes</strong> (not counted): {unknown.join(', ')}</p>}
                </div>
            )}
        </div>
    );
}

/** Undyed yarn to buy, rounded to supplier packs, grouped by supplier. */
function YarnToOrder({ rows, toBuy, total, horizon, yarnMonths, setYarnMonths, pace, setPace, today, onMarkOrdered }: {
    rows: YarnOrderRow[]; toBuy: YarnOrderRow[]; total: number; horizon: any; yarnMonths: number; setYarnMonths: (n: number) => void;
    pace: number | null; setPace: (n: number | null) => void; today: string; onMarkOrdered?: MarkOrdered;
}) {
    const [showCovered, setShowCovered] = useState(false);
    const covered = rows.filter((r) => r.short === 0);
    const bySupplier = new Map<string, typeof toBuy>();
    toBuy.forEach((r) => {
        const k = r.supplier || 'Supplier not set';
        if (!bySupplier.has(k)) bySupplier.set(k, []);
        bySupplier.get(k)!.push(r);
    });
    const label = (r: YarnOrderRow) => yarnOrderLabel(r);
    const orderLine = (r: YarnOrderRow) => ({ itemId: r.itemId, qty: r.packs * r.packSize });
    const copy = async () => {
        const text = [...bySupplier.entries()].map(([sup, rs]) =>
            `${sup}\n` + rs.map((r) => `  ${r.packs} × ${label(r)}${r.packSize > 1 ? ` (${r.packSize}-pack)` : ''}${r.sku ? ` — SKU ${r.sku}` : ''}${r.packPrice != null ? ` — ${money(r.cost)}` : ''}`).join('\n')
        ).join('\n\n');
        try { await navigator.clipboard.writeText(text); toast('Order list copied.', 'success'); }
        catch { toast('Could not copy — select the list and copy it manually.', 'error'); }
    };
    const Row = ({ r }: { r: YarnOrderRow }) => (
        <tr className="border-b border-gray-100">
            <td className="py-2 pr-4"><span className="font-medium text-gray-900">{label(r)}</span>{r.sku && <span className="text-xs text-gray-500"> · SKU {r.sku}</span>}{r.vendorName && r.vendorName !== r.base && <div className="text-xs text-gray-500">your {r.base}</div>}</td>
            <td className="py-2 pr-4 text-right tabular-nums">{r.forDyeNext || '—'}</td>
            <td className="hidden sm:table-cell py-2 pr-4 text-right tabular-nums">{r.forPlanned || '—'}</td>
            <td className="hidden sm:table-cell py-2 pr-4 text-right tabular-nums">{r.forProjected || '—'}</td>
            <td className="hidden sm:table-cell py-2 pr-4 text-right tabular-nums">{r.keep || '—'}</td>
            <td className="py-2 pr-4 text-right tabular-nums">
                {r.have}
                {r.onOrder > 0 && <div className="text-xs text-blue-800 whitespace-nowrap" title="Ordered, not here yet (set in Inventory)">+{r.onOrder} on order{r.arrives ? ` · ${arrivalLabel(r.arrives, today)}` : ''}</div>}
            </td>
            <td className="py-2 pr-4 text-right tabular-nums font-semibold">{r.short ? `${r.packs} × ${r.packSize}` : r.onOrder > 0 ? <span className="text-blue-800 font-normal">on order</span> : '✓'}</td>
            <td className="py-2 text-right tabular-nums">{r.short && r.packPrice != null ? money(r.cost) : r.short ? '—' : ''}</td>
            {onMarkOrdered && <td className="py-2 pl-3 text-right">
                {r.short > 0 && (r.itemId != null
                    ? <button onClick={() => onMarkOrdered([orderLine(r)], label(r))} className="text-xs text-teal-700 hover:underline whitespace-nowrap" title={`Put ${r.packs * r.packSize} skeins on order in Inventory`}>Mark ordered</button>
                    : <span className="text-xs text-gray-400" title="Add this base + size in Inventory first">not in Inventory</span>)}
            </td>}
        </tr>
    );
    const head = (
        <thead>
            <tr className="text-left text-gray-500 border-b">
                <th className="py-2 pr-4">Base · size</th>
                <th className="py-2 pr-4 text-right" title="Skeins the batches in this plan need (pans + gradient trays)">This plan</th>
                <th className="hidden sm:table-cell py-2 pr-4 text-right" title="Skeins your already-planned dye sessions need">Sessions</th>
                <th className="hidden sm:table-cell py-2 pr-4 text-right" title="Typical batches projected for the rest of the stock-up period, in your overall sales mix">Projected</th>
                <th className="hidden sm:table-cell py-2 pr-4 text-right" title="Low-stock minimum set on the Inventory item">Keep</th>
                <th className="py-2 pr-4 text-right" title="Undyed skeins in Inventory (and on order)">Have</th>
                <th className="py-2 pr-4 text-right">Order (packs)</th>
                <th className="py-2 text-right">Cost</th>
                {onMarkOrdered && <th className="py-2 pl-3"></th>}
            </tr>
        </thead>
    );
    return (
        <div className="bg-white rounded-lg card-shadow p-6">
            <div className="flex flex-wrap justify-between items-center gap-3 mb-1">
                <h3 className="text-lg font-semibold">🧶 Yarn to order</h3>
                {toBuy.length > 0 && <button onClick={copy} className="text-sm bg-white text-teal-700 border border-teal-200 px-3 py-1.5 rounded-lg hover:bg-teal-50 font-medium">📋 Copy order list</button>}
            </div>
            <div className="text-sm text-gray-600 mb-2 flex flex-wrap items-center gap-2">
                Stock up for
                <input type="number" min={0} max={12} step={0.5} value={yarnMonths}
                    onChange={(e) => setYarnMonths(Math.max(0, Math.min(12, parseFloat(e.target.value) || 0)))}
                    className="w-16 border border-gray-300 rounded px-2 py-1" aria-label="Months of dyeing to stock up for" />
                months of dyeing at
                <input type="number" min={0.5} max={8} step={0.1} value={pace ?? horizon.historyPace}
                    onChange={(e) => setPace(Math.max(0.5, Math.min(8, parseFloat(e.target.value) || 1)))}
                    className="w-16 border border-gray-300 rounded px-2 py-1" aria-label="Batches per month" />
                batches/month
                {pace == null
                    ? <span className="text-xs text-gray-500">(from your history)</span>
                    : <button onClick={() => setPace(null)} className="text-xs text-teal-700 hover:underline">use history ({horizon.historyPace})</button>}
            </div>
            <p className="text-sm text-gray-500 mb-4">
                {horizon.horizonBatches} batch{horizon.horizonBatches === 1 ? '' : 'es'}: {horizon.upcomingSessions} already planned in Dye Sessions + {horizon.planBatches} from Batches
                {horizon.projectedBatches > 0 && <> + <strong>{horizon.projectedBatches} projected</strong> (typical batches in your overall sales mix)</>}.
                {horizon.planBeyond > 0 && <> The plan's last {horizon.planBeyond} batch{horizon.planBeyond === 1 ? ' is' : 'es are'} past this window and not in the order yet.</>}
                {' '}Plus each item's low-stock minimum, minus what's in Inventory and already on order, rounded up to the pack sizes in Yarn Bases.
            </p>
            {rows.length === 0 ? <p className="text-sm text-gray-600">Nothing planned, so no yarn needed.</p> : (
                <>
                    {toBuy.length === 0 ? <p className="text-sm text-gray-600 mb-2">You have enough undyed yarn for everything above. 🎉</p> : (
                        [...bySupplier.entries()].map(([sup, rs]) => (
                            <div key={sup} className="mb-4">
                                <div className="flex justify-between items-center gap-2 mb-1">
                                    <span className="text-sm font-semibold text-gray-700">{sup}</span>
                                    {onMarkOrdered && rs.filter((r) => r.itemId != null).length > 1 && <button onClick={() => onMarkOrdered(rs.map(orderLine), `${sup} yarn`)} className="text-xs text-teal-700 border border-teal-200 px-2 py-0.5 rounded hover:bg-teal-50">Mark all ordered</button>}
                                </div>
                                <div className="overflow-x-auto"><table className="w-full text-sm">{head}<tbody>{rs.map((r) => <Row key={r.base + r.hankSize} r={r} />)}</tbody></table></div>
                            </div>
                        ))
                    )}
                    {toBuy.length > 0 && <div className="text-right text-sm text-gray-700">Estimated total: <strong>{money(total)}</strong> <span className="text-gray-500">(before shipping)</span></div>}
                    {covered.length > 0 && (
                        <div className="mt-3">
                            <button onClick={() => setShowCovered(!showCovered)} className="text-sm text-teal-700 hover:underline">
                                {showCovered ? 'Hide' : 'Show'} {covered.length} base{covered.length === 1 ? '' : 's'} already covered (on hand or on order)
                            </button>
                            {showCovered && <div className="overflow-x-auto mt-2"><table className="w-full text-sm">{head}<tbody>{covered.map((r) => <Row key={r.base + r.hankSize} r={r} />)}</tbody></table></div>}
                        </div>
                    )}
                </>
            )}
        </div>
    );
}

/** Everything that steers the plan, in one collapsible panel. */
function PlanSettings({ edits, setEdits, planBases, toggleBase, windowIdx, setWindowIdx, targetWeeks, setTargetWeeks, comboMin, setComboMin, winLabel }) {
    const on = planBases.filter((b) => b.on);
    const summary = [
        `last ${winLabel.toLowerCase()} of sales`,
        `keep ${targetWeeks} weeks`,
        comboMin > 0 ? `at least ${comboMin} of every combo` : '',
        STOCK_BIAS_LABEL[edits.stockBias || 'balanced'],
        edits.fill ? 'fill pans' : 'pans not topped up',
        on.length ? `plan with ${on.map((b) => b.name).join(', ')}` : '',
    ].filter(Boolean).join(' · ');
    return (
        <details className="bg-white rounded-lg card-shadow p-4">
            <summary className="cursor-pointer text-sm">
                <span className="font-semibold text-gray-800">⚙️ Settings</span>
                <span className="text-gray-500"> · {summary}</span>
            </summary>
            <div className="mt-4 space-y-4 text-sm text-gray-600">
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                    <label className="flex items-center gap-2">
                        Based on the last
                        <select value={windowIdx} onChange={(e) => setWindowIdx(Number(e.target.value))} className="border border-gray-300 rounded-lg px-2 py-1">
                            {DEMAND_WINDOWS.map((w, i) => <option key={w.label} value={i}>{w.label.toLowerCase()}</option>)}
                        </select>
                        of sales
                    </label>
                    <label className="flex items-center gap-2" title="A color/size counts as running low when it would sell out within this many weeks at its recent pace.">
                        Keep
                        <input type="number" min={1} max={52} value={targetWeeks}
                            onChange={(e) => setTargetWeeks(Math.max(1, Math.min(52, parseInt(e.target.value) || 1)))}
                            className="w-16 border border-gray-300 rounded px-2 py-1" />
                        weeks of stock
                    </label>
                    <label className="flex items-center gap-2" title="Every active color on every base/size you plan with (no micros), even ones that don't sell. A size with its own minimum in Yarn Bases uses that instead. 0 = off.">
                        and at least
                        <input type="number" min={0} max={20} value={comboMin}
                            onChange={(e) => setComboMin(Math.max(0, Math.min(20, parseInt(e.target.value) || 0)))}
                            className="w-16 border border-gray-300 rounded px-2 py-1" />
                        of every combo
                    </label>
                </div>
                <div className="flex flex-wrap items-center gap-4">
                    <div className="text-sm text-gray-600 flex items-center gap-2" title="How much your undyed yarn on hand steers the plan. Demand always decides which colors get dyed and the skeins they need; this sways the rest: each batch's second yarn combo, the top-up skeins that fill pans, and which best sellers take spare racks.">
                        <span>Plan for</span>
                        <div className="inline-flex rounded-md border border-gray-300 overflow-hidden" role="group" aria-label="Demand vs yarn on hand">
                            {STOCK_BIASES.map((b) => {
                                const on = (edits.stockBias || 'balanced') === b;
                                return (
                                    <button key={b} type="button" aria-pressed={on}
                                        onClick={() => setEdits((x) => ({ ...x, stockBias: b }))}
                                        className={`px-2.5 py-1 text-xs border-l first:border-l-0 border-gray-300 ${on ? 'bg-teal-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}>
                                        {STOCK_BIAS_LABEL[b]}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <label className="text-sm text-gray-600 flex items-center gap-2" title="Top each pan up to full (400g tonal, 300g variegated/speckled) in the bases/sizes that colorway sells in, and fill a short last batch with your next best sellers.">
                        <input type="checkbox" checked={edits.fill} onChange={(e) => setEdits((x) => ({ ...x, fill: e.target.checked }))} />
                        Fill pans
                    </label>
                </div>
                <div>
            <p className="text-xs text-gray-500 mb-2">{STOCK_BIAS_HELP[edits.stockBias || 'balanced']}</p>
            {planBases.length > 0 && (
                <div className="mb-3 text-sm" title="Only these bases and sizes are dyed automatically: pan fill, sales mixes, yarn to order. Sales on the others still count; those colors are planned on what's on. Same switches as in Yarn Bases.">
                    <div className="text-gray-600 mb-1">Plan with <span className="text-xs text-gray-400">(tap a base or a size to switch it on or off)</span></div>
                    <div className="flex flex-wrap gap-x-4 gap-y-2">
                        {planBases.map((b) => (
                            <div key={b.name} className="flex flex-wrap items-center gap-1">
                                <button type="button" aria-pressed={b.on} disabled={!toggleBase}
                                    onClick={() => toggleBase?.(b.name)}
                                    className={`px-2.5 py-1 text-xs rounded-full border ${b.on ? 'bg-teal-600 border-teal-600 text-white' : 'bg-white border-gray-300 text-gray-500 line-through'} disabled:opacity-60`}>
                                    {b.on ? '✓ ' : ''}{b.name}
                                </button>
                                {b.sizes.map((z) => {
                                    const on = b.on && z.on;
                                    return (
                                        <button key={z.grams} type="button" aria-pressed={on} disabled={!toggleBase}
                                            aria-label={`${b.name} ${z.grams}g`}
                                            onClick={() => toggleBase?.(b.name, z.grams)}
                                            className={`px-2 py-1 text-xs rounded-full border ${on ? 'bg-teal-50 border-teal-300 text-teal-800' : 'bg-white border-gray-200 text-gray-400 line-through'} disabled:opacity-60`}>
                                            {z.grams}g
                                        </button>
                                    );
                                })}
                            </div>
                        ))}
                    </div>
                </div>
            )}
                </div>
            </div>
        </details>
    );
}

/** The auto-built batch plan: batches → colorway pairs (+ gradient tray), editable before drafting. */
function PlanPreview({ plan, dyeCheck, yarnCover, dyeCover, planColorways, edits, setEdits, edited, resetPlan, removeColorway, addColorway, addPick, setAddPick, recipes, onCreate, saving, labCandidates, labIds, addLabTest, removeLabTest, planAnyway, vendorOf = (_b: string): string | undefined => undefined }) {
    const [labPick, setLabPick] = useState('');
    const sumYarns = (pans: any[]) => {
        const m = new Map<string, number>();
        pans.forEach((p) => (p.yarns || []).forEach((y) => m.set(`${y.base} ${y.hankSize}g`, (m.get(`${y.base} ${y.hankSize}g`) || 0) + y.quantity)));
        return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n}× ${k}`).join(' · ');
    };
    // Top-up skeins are listed in each pan's notes as "+N× Base Size".
    const extraCount = (pans: any[]): number => pans.reduce((t: number, p: any) => {
        const found: string[] = String(p.notes || '').match(/\+(\d+)×/g) || [];
        return t + found.reduce((n: number, m: string) => n + parseInt(m.slice(1)), 0);
    }, 0);
    const options = [...recipes].filter((r) => !r.retired).map((r) => r.name).filter((n) => n && !planColorways.includes(n)).sort((a, b) => a.localeCompare(b));
    return (
        <div className="bg-white rounded-lg card-shadow p-6">
            <div className="flex flex-wrap justify-between items-center gap-3 mb-1">
                <h3 className="text-lg font-semibold">📋 Batches</h3>
            </div>
            <p className="text-sm text-gray-600 mb-2">Ready-to-dye batches built from <strong>Running low</strong>: 9 oven racks each, every color as a pair of pans. Remove or add colors, then add batches to Dye Sessions (everything stays editable there).</p>
            <details className="mb-4 text-sm text-gray-500">
                <summary className="cursor-pointer text-teal-700">How batches are built</summary>
                <p className="mt-2">
                Built automatically from Running low: each colorway as a pair of pans (2 × 400g tonal, 2 × 300g variegated/speckled), 9 racks per batch, at most 2 yarn combos (base + size, e.g. Nova Fingering 20g + Luna DK 50g) per batch (picked so the racks can fill: a combo your colors already have plenty of can't take their top-up pairs), plus a gradient tray while dyes still need one. Each size is dyed up to its restock range (minis 5–12, 50g 6–10, 100g 4–8 in stock, counting what's on hand and coming); a pair goes up to 2 skeins over only when nothing else fills it, and its pans say so. Every rack gets filled: batches that fit together are merged, free racks take top-up pairs (within the range first, then up to 2 over), and if a batch's combos can't fill all 9 racks it switches to bases/sizes that can, moving colors that don't fit to a batch of their own. Untested Color Lab sketches can fill racks too (before anything goes over the range), at most 2 per batch. A lab pair goes on any Nova Fingering size plus any Luna DK size the batch dyes (both bases in the pair; 10× 20g + 8× 50g when it's Nova Fingering 20g + Luna DK 50g). Nothing is ever planned past 2 skeins over a size's range (e.g. 10 for 100g); if that leaves a rack empty, the batch says so. Best sellers lead; {RESERVED_STOCK_RACKS} racks per batch go to colors that are only below your stock minimums, emptiest first, so every color gets stocked in turn. Batches your undyed yarn already covers come first. Pans are listed in dye order: speckled, then variegated, then tonal, each lightest to darkest. Remove or add colorways, then create the drafts. Everything stays editable in Dye Sessions.
                </p>
            </details>
            {plan.batches.length === 0 ? (
                <div className="text-sm text-gray-600 bg-gray-50 rounded-lg p-4">
                    <p>Nothing is running low right now. 🎉 A good time to test Color Lab sketches.</p>
                    <button onClick={planAnyway} className="mt-3 bg-teal-600 text-white px-4 py-2 rounded-lg hover:bg-teal-700 font-medium">
                        🧪 Plan a batch anyway
                    </button>
                    <p className="text-xs text-gray-500 mt-2">Starts with 2 untested Color Lab sketches (each 2 pans mixing Nova Fingering and Luna DK), fills the rest with the colorways that have the fewest weeks of stock, plus the gradient tray.</p>
                    {edited && <button onClick={resetPlan} className="mt-2 text-teal-700 hover:underline">Reset plan</button>}
                </div>
            ) : (
                <div className="space-y-4">
                    {plan.batches.map((batch, bi) => {
                        const groups: any[][] = [];
                        batch.filter((p) => p.type === 'pan' || p.type === 'colorLab').forEach((p) => {
                            const g = groups[groups.length - 1];
                            if (g && g[0].colorway === p.colorway) g.push(p); else groups.push([p]);
                        });
                        const tray = batch.find((p) => p.type === 'gradientTray');
                        const racks = Math.ceil(groups.reduce((t, g) => t + g.length, 0) / 2) + (tray ? 1 : 0);
                        // Limits per batch: Color Lab tests, and variegated/speckled pans (lab pairs included).
                        const labCount = groups.filter((g) => g[0].type === 'colorLab').length;
                        const texturedPans = groups.flat().filter((p) => isTexturedColor(p.type === 'colorLab' ? p.colorSketch : p.recipe)).length;
                        const combos = [...new Set(groups.flat().flatMap((p) => (p.yarns || []).map((y: any) => `${y.base} ${y.hankSize}g`)))];
                        return (
                            <div key={bi} className="border border-gray-200 rounded-lg">
                                <div className="flex flex-wrap justify-between items-center gap-2 px-3 sm:px-4 py-2 bg-gray-50 rounded-t-lg text-sm">
                                    <span>
                                        <span className="font-semibold text-gray-800">Batch {bi + 1}{combos.length > 0 && <span className="font-normal text-gray-500"> · {combos.join(' + ')}</span>}</span>
                                        {(() => {
                                            const ys = yarnCover?.[bi] || [];
                                            if (!ys.length) return <span className="ml-2 text-xs bg-green-50 text-green-700 rounded px-1.5 py-0.5 whitespace-nowrap" title="Your undyed yarn in Inventory covers this batch (after what planned sessions use).">✓ yarn on hand</span>;
                                            const missing = ys.filter((y) => y.qty - y.ordered > 0);
                                            const ordered = ys.filter((y) => y.ordered > 0);
                                            return (<>
                                                {missing.length > 0 && <span className="ml-2 text-xs bg-amber-50 text-amber-800 rounded px-1.5 py-0.5" title="Not enough undyed yarn in Inventory yet (after planned sessions and earlier batches). See Yarn to order.">Need {missing.map((y) => `${y.qty - y.ordered}× ${yarnOrderLabel({ ...y, vendorName: vendorOf(y.base) })}`).join(', ')}</span>}
                                                {ordered.length > 0 && <span className="ml-2 text-xs bg-blue-50 text-blue-800 rounded px-1.5 py-0.5" title="Not here yet, but on order in Inventory. Dye this batch once it arrives.">📦 Waiting on {ordered.map((y) => `${y.ordered}× ${yarnOrderLabel({ ...y, vendorName: vendorOf(y.base) })}`).join(', ')} (on order)</span>}
                                            </>);
                                        })()}
                                        {(() => {
                                            const dc = dyeCheck?.[bi];
                                            if (!dc) return null;
                                            const g = (n: number) => `${n < 10 ? n.toFixed(1).replace(/\.0$/, '') : Math.ceil(n)} g`;
                                            return (<>
                                                {dc.short.length === 0
                                                    ? <span className="ml-2 text-xs bg-green-50 text-green-700 rounded px-1.5 py-0.5 whitespace-nowrap" title="Dye powder in Inventory covers this batch (after what planned sessions and earlier batches use).">✓ dye on hand</span>
                                                    : (() => {
                                                        const ds = dyeCover?.[bi] || [];
                                                        const missing = ds.filter((d) => d.qty - d.ordered > 1e-6);
                                                        const ordered = ds.filter((d) => d.ordered > 0);
                                                        return (<>
                                                            {missing.length > 0 && <span className="ml-2 text-xs bg-amber-50 text-amber-800 rounded px-1.5 py-0.5" title="Not enough dye powder in Inventory (after planned sessions and earlier batches).">Need dye: {missing.map((d) => `${g(d.qty - d.ordered)} ${d.name}`).join(', ')}</span>}
                                                            {ordered.length > 0 && <span className="ml-2 text-xs bg-blue-50 text-blue-800 rounded px-1.5 py-0.5" title="Not here yet, but on order in Inventory. Dye this batch once it arrives.">📦 Waiting on dye: {ordered.map((d) => `${g(d.ordered)} ${d.name}`).join(', ')} (on order)</span>}
                                                        </>);
                                                    })()}
                                                {dc.untracked.length > 0 && <span className="ml-2 text-xs bg-gray-100 text-gray-700 rounded px-1.5 py-0.5" title="These dyes aren't in Inventory, so they can't be checked.">Not in Inventory: {dc.untracked.join(', ')}</span>}
                                                {dc.unknown.length > 0 && <span className="ml-2 text-xs bg-gray-100 text-gray-700 rounded px-1.5 py-0.5" title="No recipe dyes for these colors, so their dye can't be counted.">Dye unknown: {dc.unknown.join(', ')}</span>}
                                            </>);
                                        })()}
                                    </span>
                                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                        <span className="text-gray-500">{racks} of 9 racks</span>
                                        <span className="text-xs text-gray-500 whitespace-nowrap" title={`At most ${LAB_TESTS_PER_BATCH} Color Lab tests per batch`}>🎨 {labCount}/{LAB_TESTS_PER_BATCH} labs</span>
                                        <span className={`text-xs whitespace-nowrap ${texturedPans >= MAX_TEXTURED_PANS_PER_BATCH ? 'text-amber-700 font-medium' : 'text-gray-500'}`} title={`At most ${MAX_TEXTURED_PANS_PER_BATCH} variegated/speckled pans per batch, Color Lab pairs included; the rest are tonal`}>✨ {texturedPans}/{MAX_TEXTURED_PANS_PER_BATCH} textured pans</span>
                                        <button disabled={saving} onClick={() => onCreate(bi)}
                                            className="text-teal-700 border border-teal-200 bg-white px-2 py-0.5 rounded hover:bg-teal-50 font-medium disabled:opacity-40"
                                            title="Add just this batch to Dye Sessions as an undated draft">
                                            + Add to Dye Sessions
                                        </button>
                                    </span>
                                </div>
                                {racks < 9 && (
                                    <div className="px-3 sm:px-4 py-2 text-sm bg-amber-50 text-amber-900 border-b border-amber-200">
                                        ⚠️ {9 - racks} rack{9 - racks === 1 ? '' : 's'} empty: on every base/size you plan with, the other colors are already at the top of their restock range, so a full pair would put them more than 2 skeins over (e.g. past 10 for 100g).
                                        {' '}Turn on more bases or sizes in <strong>Plan with</strong>, or wait for sales to make room.
                                    </div>
                                )}
                                <ul className="list-none m-0 p-0 divide-y divide-gray-100">
                                    {groups.map((g) => {
                                        const extra = extraCount(g);
                                        const fromBestSellers = plan.extras.includes(g[0].colorway);
                                        const manual = plan.manual.includes(g[0].colorway);
                                        const lab = g[0].type === 'colorLab';
                                        return (
                                            <li key={g[0].colorway} className="px-4 py-2 text-sm flex gap-3 items-start">
                                                <div className="flex-1 min-w-0">
                                                    <div className="font-medium text-gray-900">
                                                        {g[0].colorway} <span className="text-gray-500 font-normal">· {g.length} pans</span>
                                                        {fromBestSellers && <span className="ml-2 text-xs bg-teal-50 text-teal-700 rounded px-1.5 py-0.5">fills the batch</span>}
                                                        {manual && <span className="ml-2 text-xs bg-blue-50 text-blue-700 rounded px-1.5 py-0.5">added</span>}
                                                        {plan.repeats?.[bi]?.includes(g[0].colorway) && <span className="ml-2 text-xs bg-purple-50 text-purple-700 rounded px-1.5 py-0.5" title="This color's other batch doesn't dye this base/size, so it gets a second pair here.">2nd pair</span>}
                                                        {lab && <span className="ml-2 text-xs bg-amber-50 text-amber-800 rounded px-1.5 py-0.5">🎨 Color Lab test</span>}
                                                        {lab && plan.filledLabs?.includes(g[0].colorway) && <span className="ml-2 text-xs bg-teal-50 text-teal-700 rounded px-1.5 py-0.5" title="Added to fill a rack nothing else could">fills the batch</span>}
                                                    </div>
                                                    <div className="text-gray-600 break-words">{sumYarns(g)}</div>
                                                    {extra > 0 && !fromBestSellers && !manual && !lab && <div className="text-xs text-gray-500">incl. {extra} extra skein{extra === 1 ? '' : 's'} to fill the pans</div>}
                                                </div>
                                                <button onClick={() => lab && labIds.includes(String(g[0].colorSketchId)) ? removeLabTest(String(g[0].colorSketchId)) : removeColorway(g[0].colorway)} className="text-gray-400 hover:text-red-600 px-1" aria-label={`Remove ${g[0].colorway} from the plan`} title="Remove from plan">✕</button>
                                            </li>
                                        );
                                    })}
                                    {tray && (
                                        <li className="px-4 py-2 text-sm">
                                            <span className="font-medium text-gray-900">🌈 Gradient tray · {tray.gradientDye}</span>
                                            <span className="text-gray-600"> · 10× {tray.gradientYarnBase} {tray.gradientHankSize}g</span>
                                        </li>
                                    )}
                                </ul>
                            </div>
                        );
                    })}
                </div>
            )}
            <div className="flex flex-wrap items-center gap-3 mt-4">
                <select value={addPick} onChange={(e) => setAddPick(e.target.value)} className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm max-w-[16rem]">
                    <option value="">Add a colorway…</option>
                    {options.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
                <button disabled={!addPick} onClick={() => { addColorway(addPick); setAddPick(''); }} className="text-sm bg-white text-teal-700 border border-teal-200 px-3 py-1.5 rounded-lg hover:bg-teal-50 font-medium disabled:opacity-40">+ Add</button>
                <select value={labPick} onChange={(e) => setLabPick(e.target.value)} className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm max-w-[16rem]">
                    <option value="">Add a Color Lab test (max 2 per batch)…</option>
                    {labCandidates.filter((c) => !labIds.includes(String(c.sketch.id))).map((c) => (
                        <option key={c.sketch.id} value={String(c.sketch.id)}>{c.name}{c.tested ? ' (tested before)' : ''}</option>
                    ))}
                </select>
                <button disabled={!labPick} onClick={() => { addLabTest(labPick); setLabPick(''); }} className="text-sm bg-white text-amber-800 border border-amber-200 px-3 py-1.5 rounded-lg hover:bg-amber-50 font-medium disabled:opacity-40">+ Test</button>
                {edited && <button onClick={resetPlan} className="text-sm text-gray-500 hover:underline">Reset plan</button>}
                <button disabled={!plan.batches.length || saving} onClick={() => onCreate()}
                    className="ml-auto bg-teal-600 text-white px-4 py-2 rounded-lg hover:bg-teal-700 font-medium disabled:opacity-40">
                    Create {plan.batches.length || ''} draft batch{plan.batches.length === 1 ? '' : 'es'}
                </button>
            </div>
            <div className="mt-6 space-y-4">
            {plan.blocked?.length > 0 && (
                <div className="mb-4 border border-amber-200 bg-amber-50 rounded-lg p-4 text-sm">
                    <div className="font-semibold text-amber-900 mb-1">⏸ Waiting for sales — stock is near the top of the range</div>
                    <p className="text-amber-900 mb-2">
                        These colors can't fill a full pair (with at most 2 yarn combos) without going past the top of a size's restock range. They come back on their own as their stock sells and makes room.
                    </p>
                    <div className="flex flex-wrap gap-2">
                        {plan.blocked.map((c) => (
                            <span key={c} className="bg-white border border-amber-200 rounded px-2 py-1 text-amber-900">{c}</span>
                        ))}
                    </div>
                </div>
            )}
            {plan.unplanned?.length > 0 && (
                <div className="mb-4 border border-amber-200 bg-amber-50 rounded-lg p-4 text-sm">
                    <div className="font-semibold text-amber-900 mb-1">⚠️ Not planned — nothing to fill the pans with</div>
                    <p className="text-amber-900 mb-2">
                        {edits.fill
                            ? "These colors have no sales mix or catalog sizes on a default base to fill a pair with, so they weren't given pans. Add their yarn by hand in Dye Sessions after creating the drafts."
                            : 'With "Fill pans" off, these colors have no sized demand to put in a pair. Turn fill on, or add their yarn by hand in Dye Sessions.'}
                    </p>
                    <div className="flex flex-wrap gap-2">
                        {plan.unplanned.map((c) => (
                            <span key={c} className="inline-flex items-center gap-1 bg-white border border-amber-200 rounded px-2 py-1 text-amber-900">
                                {c}
                                <button type="button" onClick={() => removeColorway(c)} className="ml-1 px-1.5 text-amber-700 hover:text-amber-900" aria-label={`Remove ${c} from the plan`}>✕</button>
                            </span>
                        ))}
                    </div>
                </div>
            )}
            {plan.adjust.length > 0 && (
                <div className="mb-4 border border-amber-200 bg-amber-50 rounded-lg p-4 text-sm">
                    <div className="font-semibold text-amber-900 mb-1">⏭ Already in an upcoming session</div>
                    <p className="text-amber-900 mb-2">These colors and sizes are already being dyed in a session you planned, so they're not in the batches above. Once that session is dyed, plan more of them if they still sell (not in the yarn order yet).</p>
                    <ul className="list-none m-0 p-0 space-y-1">
                        {(Object.entries(plan.adjust.reduce((m: Record<string, any[]>, a) => {
                            const k = `${a.sessionName}|${a.date}`;
                            (m[k] ||= []).push(a);
                            return m;
                        }, {} as Record<string, any[]>)) as [string, any[]][]).map(([k, items]) => (
                            <li key={k}>
                                <span className="font-medium text-amber-900">After {items[0].sessionName}{items[0].date ? ` (${DateUtils.formatDate(items[0].date)})` : ''}:</span>{' '}
                                <span className="text-amber-900">{items.map((a) => `${a.colorway} · ${a.qty}× ${a.base} ${a.hankSize}g${a.soldOut ? ' (sold out)' : ''}`).join('; ')}</span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            </div>
        </div>
    );
}
