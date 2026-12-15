import { useState, useEffect } from 'react';
import { currentColorName } from '../lib/recipeMatch';
import { DateUtils } from '../lib/dates';
import { useFormGuard } from '../lib/useFormGuard';
import { isStocked, isLoss, isKept, isAutoKept, batchOutcome, batchColorName, splitOutcome, skeinsOf, OUTCOMES, type BatchOutcome } from '../lib/batches';
import { confirmDialog, promptDialog } from '../lib/dialog';
import { toast } from '../lib/toast';
import { findYarnBaseItem as _findYarnBaseItem, findBallBand as _findBallBand, canonicalYarnRef } from '../lib/yarnMatch';
import { findLabelItem } from '../lib/roleMatch';
import { scaleIngredients, ScaledAmounts } from '../lib/dyeScale';
import { MissingPhotos, photosOf } from './PanPhotos';
import { missingPhotos, dyePhotoIndex } from '../lib/photoLabels';
import { openPackingSlip } from '../lib/packingSlip';
import { wallMinisInBatch, withWallSample } from '../lib/wallSamples';
import { supabase } from '../lib/supabase';

export function Pipeline({ batches, saveBatches, recipes, saveRecipes, inventory, saveInventory, settings }) {
    // Catalog-aware yarn matching so old supplier-name refs still resolve.
    const _yarnCatalog = settings?.yarnBases || [];
    const findYarnBaseItem = (inv, ref, hank?) => _findYarnBaseItem(inv, ref, hank, _yarnCatalog);
    const findBallBand = (inv, ref, hank?) => _findBallBand(inv, ref, hank, _yarnCatalog);
    const [showForm, setShowForm] = useState(false);
    // Packing slip: tick the batches going out, then print one slip for them.
    const [picking, setPicking] = useState(false);
    const [picked, setPicked] = useState<Set<any>>(new Set());
    const togglePicked = (id) => setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
    const stopPicking = () => { setPicking(false); setPicked(new Set()); };
    const pickedBatches = batches.filter((b) => picked.has(b.id));
    const pickedSkeins = pickedBatches.reduce((sum, b) => sum + (b.yarnDetails?.length
        ? b.yarnDetails.reduce((s, y) => s + (parseInt(y.quantity) || 0), 0)
        : parseInt(b.skeins) || 0), 0);
    const printSlip = () => {
        if (!openPackingSlip(pickedBatches, recipes, settings)) toast('Allow pop-ups to open the packing slip', 'error');
    };
    const [formData, setFormData] = useState({
        recipeId: '',
        customColorway: '',
        skeins: '',
        status: 'dyeing',
        startDate: new Date().toISOString().split('T')[0],
        notes: ''
    });

    const guard = useFormGuard();
    useEffect(() => { if (showForm) guard.markPristine(formData); }, [showForm]);

    const handleSubmit = (e) => {
        e.preventDefault();
        const recipe = recipes.find(r => r.id === parseInt(formData.recipeId));
        const newBatch = {
            ...formData,
            id: Date.now(),
            recipeName: recipe?.name || 'Custom',
            colorway: formData.customColorway || recipe?.name || 'Custom Colorway',
            lastMovedAt: new Date().toISOString(),
        };
        saveBatches([...batches, newBatch]);
        resetForm();
    };

    const resetForm = () => {
        setFormData({
            recipeId: '',
            customColorway: '',
            skeins: '',
            status: 'dyeing',
            startDate: new Date().toISOString().split('T')[0],
            notes: ''
        });
        setShowForm(false);
    };

    const closeForm = () => { if (guard.canClose(formData)) resetForm(); };

    // Take ball bands and labels out of inventory when a batch is labeled (or
    // stocked straight from Ready). Only once per batch: labelsUsedAt is
    // stamped when it happens, and older batches stocked before the Labeled
    // stage existed carry soldDate — neither is ever cleared, so moving a
    // batch back and forward again doesn't charge twice. Works on copies, so
    // state isn't changed before the save.
    const needsLabels = (b) => !b.soldDate && !b.labelsUsedAt && b.yarnDetails?.length > 0;
    const deductBandsAndLabels = (batchesToStock) => {
        const fresh = batchesToStock.filter(needsLabels);
        if (fresh.length === 0) return;
        const updatedInventory = inventory.map(item => ({ ...item }));
        let totalSkeins = 0;
        fresh.forEach(batch => {
            batch.yarnDetails.forEach(yarn => {
                const quantity = parseInt(yarn.quantity || 0) || 0;
                totalSkeins += quantity;
                // Ball band that matches this yarn base AND hank size
                const ballBand = findBallBand(updatedInventory, yarn.base, parseFloat(yarn.hankSize));
                if (ballBand) {
                    ballBand.quantity = Math.max(0, parseFloat(ballBand.quantity) - quantity);
                }
            });
        });
        const labelItem = findLabelItem(updatedInventory);
        if (labelItem && totalSkeins > 0) {
            labelItem.quantity = Math.max(0, parseFloat(labelItem.quantity) - totalSkeins);
        }
        saveInventory(updatedInventory);
    };

    // Notes check before the end of the flow: batch notes (observations from
    // dyeing/drying) have to be used — e.g. carried into the recipe — before a
    // batch is stocked. Batches already marked "Notes used" pass straight
    // through; the rest are listed and must be confirmed. Resolves false to
    // abort the stocking.
    const hasUnusedNotes = (b) => !!(b.batchNotes || '').trim() && !b.notesUsedAt;
    const confirmNotesUsed = async (batchesToStock) => {
        const pending = batchesToStock.filter(hasUnusedNotes);
        if (pending.length === 0) return true;
        const list = pending
            .map(b => `• ${batchColorName(b, recipes)}${b.batchId ? ` (${b.batchId})` : ''}:\n   ${b.batchNotes.trim()}`)
            .join('\n\n');
        return confirmDialog({
            title: 'Use the batch notes first',
            message: `${pending.length === 1 ? 'This batch has notes' : `${pending.length} batches have notes`} that haven't been marked used:\n\n${list}\n\nHave you used these notes (e.g. updated the recipe)?`,
            confirmText: 'Notes used — continue',
            cancelText: 'Not yet',
        });
    };
    // Stamp the notes check on a batch being stocked (it passed confirmNotesUsed).
    const withNotesUsed = (b, at) => hasUnusedNotes(b) ? { ...b, notesUsedAt: at } : b;

    const markNotesUsed = (id) => {
        const at = new Date().toISOString();
        saveBatches(batches.map(b => b.id === id ? { ...b, notesUsedAt: at } : b));
    };

    // Skeins that don't sell as their color: Studio Improv (didn't turn out /
    // playing around), Studio Seconds (visual oopsies, discounted) or a Loss
    // (too tangled — written off). Pick how many of each yarn; all of them
    // marks the batch, some of them splits those skeins into their own batch
    // so the rest still count as the recipe's color.
    const [outcomeFor, setOutcomeFor] = useState<any>(null);
    const [outcomeKind, setOutcomeKind] = useState<BatchOutcome>('improv');
    const [outcomeQty, setOutcomeQty] = useState<string[]>([]);
    const [outcomeNote, setOutcomeNote] = useState('');
    const outcomeLines = (b) => (b?.yarnDetails?.length
        ? b.yarnDetails.map(y => ({ label: `${y.base} ${y.hankSize}g`, max: parseInt(y.quantity) || 0 }))
        : [{ label: 'Skeins', max: parseInt(b?.skeins) || 0 }]);
    const openOutcome = (b) => {
        setOutcomeFor(b);
        // Still wet or in the pot → most likely a loss; dry → improv.
        setOutcomeKind(['dyeing', 'drying'].includes(b.status) ? 'loss' : 'improv');
        setOutcomeQty(outcomeLines(b).map(l => String(l.max)));
        setOutcomeNote('');
    };
    const saveOutcome = async () => {
        const b = outcomeFor;
        const qty = outcomeLines(b).map((l, i) => Math.max(0, Math.min(l.max, parseInt(outcomeQty[i]) || 0)));
        const note = outcomeNote.trim();
        const result = splitOutcome(b, outcomeKind, qty, Date.now(),
            batches.map(x => String(x.batchId || '')).filter(Boolean), note ? { outcomeNote: note } : {});
        if (!result) { toast('Pick at least one skein', 'error'); return; }
        if (!(await saveBatches(batches.flatMap(x => x.id === b.id ? result : [x])))) return;
        setOutcomeFor(null);
        const moved = qty.reduce((s, n) => s + n, 0);
        const what = outcomeKind === 'loss' ? 'written off as a loss'
            : outcomeKind === 'kept' ? 'kept for the studio'
            : `now ${OUTCOMES[outcomeKind].label}`;
        toast(`${moved} skein${moved === 1 ? '' : 's'} of ${currentColorName(b, recipes)} ${what}`
            + (result.length > 1 && result[1].batchId ? ` (${result[1].batchId})` : ''), 'success');
    };
    const clearOutcome = async (b) => {
        const o = batchOutcome(b);
        if (!o) return;
        const message = o === 'loss'
            ? `Put these ${skeinsOf(b)} skeins of ${currentColorName(b, recipes)} back on the board? They'll no longer count as a loss.`
            : o === 'kept'
            ? `Sell these skeins as ${currentColorName(b, recipes)} after all, instead of keeping them for the studio?`
            : `Sell these skeins as ${currentColorName(b, recipes)} again instead of ${OUTCOMES[o].label}?`;
        if (!(await confirmDialog({ message, confirmText: 'Undo' }))) return;
        saveBatches(batches.map(x => x.id === b.id ? { ...x, outcome: null, outcomeAt: null, outcomeNote: null } : x));
    };

    const updateStatus = async (id, newStatus, oldStatus) => {
        const batch = batches.find(b => b.id === id);

        if (newStatus === 'stocked' && batch && !(await confirmNotesUsed([batch]))) return;

        // Kept skeins (sample wall, gradients…) aren't for sale: put away, no price.
        if (newStatus === 'stocked' && batch && isKept(batch)) {
            const now = new Date().toISOString();
            if (!(await saveBatches(batches.map(b => b.id === id
                ? { ...withNotesUsed(b, now), status: 'stocked', soldDate: DateUtils.getTodayEST(), lastMovedAt: now }
                : b)))) return;
            toast(`${batchColorName(batch, recipes)} put away (kept for the studio)`, 'success');
            if (oldStatus === 'ready') deductBandsAndLabels([batch]);
            return;
        }

        // If stocking, prompt for the expected list price so we can keep projected
        // profit/margin (this is finished inventory, not a realized sale).
        if (newStatus === 'stocked' && batch) {
            // Calculate suggested price from typical yarn prices
            let suggestedPrice = 0;
            if (batch.yarnDetails && batch.yarnDetails.length > 0) {
                batch.yarnDetails.forEach(yarn => {
                    const yarnItem = findYarnBaseItem(inventory, yarn.base, yarn.hankSize);
                    if (yarnItem?.typicalPrice) {
                        suggestedPrice += parseFloat(yarnItem.typicalPrice) * parseInt(yarn.quantity || 0);
                    }
                });
            }
            
            const promptMessage = suggestedPrice > 0
                ? `Enter expected list price for "${batchColorName(batch, recipes)}" (${batch.skeins} skeins):\n\nSuggested price: $${suggestedPrice.toFixed(2)} (based on typical prices)`
                : `Enter expected list price for "${batchColorName(batch, recipes)}" (${batch.skeins} skeins):`;

            const salePrice = await promptDialog({ title: 'List price', message: promptMessage, defaultValue: suggestedPrice > 0 ? suggestedPrice.toFixed(2) : '', inputType: 'number', confirmText: 'Stock it' });
            if (salePrice === null) return; // User cancelled

            const price = parseFloat(salePrice);
            if (isNaN(price) || price < 0) {
                toast('Please enter a valid price', 'error');
                return;
            }
            
            const cost = batch.totalCost || 0;
            const profit = price - cost;
            const pricePerSkein = batch.skeins > 0 ? price / batch.skeins : 0;
            
            // Update batch with stock/pricing info
            const now = new Date().toISOString();
            const updatedBatch = {
                ...withNotesUsed(batch, now),
                status: 'stocked',
                salePrice: price,
                pricePerSkein: pricePerSkein,
                profit: profit,
                profitMargin: price > 0 ? ((profit / price) * 100) : 0,
                soldDate: DateUtils.getTodayEST(),
                lastMovedAt: now,
            };

            if (!(await saveBatches(batches.map(b => b.id === id ? updatedBatch : b)))) return;

            // Show projected profit summary
            toast(`Stocked! List $${price.toFixed(2)} · Cost $${cost.toFixed(2)} · Projected profit $${profit.toFixed(2)} (${updatedBatch.profitMargin.toFixed(1)}%)`, 'success');

            // Deduct ball bands and labels if they weren't already taken at Labeled
            if (oldStatus === 'ready') deductBandsAndLabels([batch]);
            return;
        }

        // Regular status update
        const now = new Date().toISOString();
        const labeling = newStatus === 'labeled' && batch && needsLabels(batch);
        const ok = await saveBatches(batches.map(b => b.id === id
            ? { ...b, status: newStatus, lastMovedAt: now, ...(labeling ? { labelsUsedAt: now } : {}) }
            : b));
        if (ok && labeling) deductBandsAndLabels([batch]);
    };

    const deleteBatch = async (id) => {
        if (await confirmDialog({ message: 'Delete this batch?', confirmText: 'Delete', danger: true })) {
            saveBatches(batches.filter(b => b.id !== id));
        }
    };

    const moveAllBatches = async (fromStatus, toStatus) => {
        const fromBatch = (b) => !isLoss(b) && (fromStatus === 'stocked' ? isStocked(b) : b.status === fromStatus);
        const batchesToMove = batches.filter(fromBatch);

        if (batchesToMove.length === 0) {
            toast('No batches to move', 'error');
            return;
        }
        
        const statusInfo = statusLabels[toStatus];
        
        // Special handling for moving to stocked (capture a list price for projections)
        if (toStatus === 'stocked') {
            if (!(await confirmNotesUsed(batchesToMove))) return;

            // Kept batches (sample wall, gradients…) are put away without a
            // price; only the rest share the combined list price.
            const soldDate = DateUtils.getTodayEST();
            const movedAt = new Date().toISOString();
            const putAway = (b) => ({ ...withNotesUsed(b, movedAt), status: 'stocked', soldDate, lastMovedAt: movedAt });
            const priced = batchesToMove.filter(b => !isKept(b));
            if (priced.length === 0) {
                if (!(await confirmDialog({ message: `Put away all ${batchesToMove.length} kept batches?`, confirmText: 'Put away' }))) return;
                if (!(await saveBatches(batches.map(b => fromBatch(b) ? putAway(b) : b)))) return;
                if (fromStatus === 'ready') deductBandsAndLabels(batchesToMove);
                toast(`${batchesToMove.length} kept batches put away`, 'success');
                return;
            }

            const totalBatches = priced.length;
            const totalSkeins = priced.reduce((sum, b) => sum + (b.skeins || 0), 0);
            const totalCost = priced.reduce((sum, b) => sum + (b.totalCost || 0), 0);
            const keptNote = priced.length < batchesToMove.length
                ? `\n\n${batchesToMove.length - priced.length} kept batch(es) will be put away without a price.`
                : '';
            
            // Calculate suggested price from typical prices
            let suggestedPrice = 0;
            priced.forEach(batch => {
                if (batch.yarnDetails && batch.yarnDetails.length > 0) {
                    batch.yarnDetails.forEach(yarn => {
                        const yarnItem = findYarnBaseItem(inventory, yarn.base, yarn.hankSize);
                        if (yarnItem?.typicalPrice) {
                            suggestedPrice += parseFloat(yarnItem.typicalPrice) * parseInt(yarn.quantity || 0);
                        }
                    });
                }
            });
            
            const confirmMsg = `Mark ${totalBatches} batches (${totalSkeins} total skeins) as STOCKED?\n\n` +
                `You can either:\n` +
                `1. Set ONE combined list price for all batches\n` +
                `2. Cancel and stock batches individually for different prices\n\n` +
                `Continue with combined list price?` + keptNote;

            if (!(await confirmDialog({ title: 'Stock all batches', message: confirmMsg, confirmText: 'Continue' }))) return;

            const promptMessage = suggestedPrice > 0
                ? `Enter TOTAL list price for all ${totalBatches} batches (${totalSkeins} skeins):\n\nSuggested: $${suggestedPrice.toFixed(2)}\nTotal Cost: $${totalCost.toFixed(2)}`
                : `Enter TOTAL list price for all ${totalBatches} batches (${totalSkeins} skeins):\n\nTotal Cost: $${totalCost.toFixed(2)}`;

            const salePrice = await promptDialog({ title: 'List price', message: promptMessage, defaultValue: suggestedPrice > 0 ? suggestedPrice.toFixed(2) : '', inputType: 'number', confirmText: 'Stock them' });
            if (salePrice === null) return;

            const price = parseFloat(salePrice);
            if (isNaN(price) || price < 0) {
                toast('Please enter a valid price', 'error');
                return;
            }
            
            const profit = price - totalCost;
            const profitMargin = price > 0 ? ((profit / price) * 100) : 0;
            const pricePerSkein = totalSkeins > 0 ? price / totalSkeins : 0;

            // Update all batches with proportional pricing
            const updatedBatches = batches.map(b => {
                if (!fromBatch(b)) return b;
                if (isKept(b)) return putAway(b);

                const batchSkeins = b.skeins || 0;
                const batchCost = b.totalCost || 0;
                const batchPrice = totalSkeins > 0 ? (batchSkeins / totalSkeins) * price : 0;
                const batchProfit = batchPrice - batchCost;
                const batchMargin = batchPrice > 0 ? ((batchProfit / batchPrice) * 100) : 0;

                return {
                    ...withNotesUsed(b, movedAt),
                    status: 'stocked',
                    salePrice: batchPrice,
                    pricePerSkein: pricePerSkein,
                    profit: batchProfit,
                    profitMargin: batchMargin,
                    soldDate: soldDate,
                    lastMovedAt: movedAt,
                };
            });
            
            if (!(await saveBatches(updatedBatches))) return;

            // Deduct ball bands and labels if they weren't already taken at Labeled
            if (fromStatus === 'ready') deductBandsAndLabels(batchesToMove);

            toast(`${totalBatches} batches stocked! List $${price.toFixed(2)} · Cost $${totalCost.toFixed(2)} · Projected profit $${profit.toFixed(2)} (${profitMargin.toFixed(1)}%)`, 'success');
            return;
        }
        
        // Regular move (non-stocked)
        if (!(await confirmDialog({ message: `Move all ${batchesToMove.length} batches from ${statusLabels[fromStatus].label} to ${statusInfo.label}?`, confirmText: 'Move all' }))) {
            return;
        }
        
        const movedAt = new Date().toISOString();
        const labeling = toStatus === 'labeled' ? batchesToMove.filter(needsLabels) : [];
        const labelIds = new Set(labeling.map(b => b.id));
        const updatedBatches = batches.map(b =>
            fromBatch(b)
                ? { ...b, status: toStatus, lastMovedAt: movedAt, ...(labelIds.has(b.id) ? { labelsUsedAt: movedAt } : {}) }
                : b
        );

        if (!(await saveBatches(updatedBatches))) return;
        if (labeling.length) deductBandsAndLabels(labeling);
        toast(`Moved ${batchesToMove.length} batches to ${statusInfo.label}`, 'success');
    };

    // The board shows the working stages. Stocked is the last stage too, but
    // finished stock lives in the archive under the board, out of the way.
    const boardStatuses = ['dyeing', 'drying', 'ready', 'labeled'];
    const statuses = [...boardStatuses, 'stocked'];
    const statusLabels = {
        dyeing: { label: 'Dyeing', color: 'yellow', emoji: '🎨' },
        drying: { label: 'Drying', color: 'blue', emoji: '💨' },
        ready: { label: 'Ready for Labels', color: 'green', emoji: '✓' },
        labeled: { label: 'Labeled', color: 'purple', emoji: '🏷️' },
        stocked: { label: 'Stocked', color: 'teal', emoji: '📦' }
    };

    // Sort newest on top: use lastMovedAt when present (stamped on creation +
    // every status change); fall back to startDate (set on creation) and
    // finally to id (Date.now()) so pre-feature batches still get a stable,
    // recency-ish order.
    const recency = (b) => {
        const t = b.lastMovedAt ? Date.parse(b.lastMovedAt) : NaN;
        if (!Number.isNaN(t)) return t;
        const d = b.startDate ? Date.parse(b.startDate) : NaN;
        if (!Number.isNaN(d)) return d;
        return Number(b.id) || 0;
    };
    // Batch number from the batch id ("B-007" -> 7) for tie-breaking.
    const batchNum = (b) => {
        const m = String(b.batchId || b.batch_id || '').match(/(\d+)/);
        return m ? parseInt(m[1], 10) : 0;
    };
    // Most recently moved on top; batches moved together (same timestamp)
    // then run in ascending batch-number order. Stocked also catches legacy
    // 'sold' batches (pre-migration).
    // Losses are written off: they leave the board (see the Losses list).
    const batchesIn = (status) => (status === 'stocked'
        ? batches.filter(b => isStocked(b) && !isLoss(b))
        : batches.filter(b => b.status === status && !isLoss(b))
    ).slice().sort((a, b) => recency(b) - recency(a) || batchNum(a) - batchNum(b));

    const [showArchive, setShowArchive] = useState(false);
    const [archiveQuery, setArchiveQuery] = useState('');
    const stocked = batchesIn('stocked');
    const archiveQ = archiveQuery.trim().toLowerCase();
    const archiveShown = archiveQ
        ? stocked.filter(b => `${batchColorName(b, recipes)} ${currentColorName(b, recipes)} ${b.batchId || ''}`.toLowerCase().includes(archiveQ))
        : stocked;

    // Off-shelf lists: Losses (written off) and Kept (studio use, incl.
    // gradient / dye-square trays). Skeins and cost, past 12 months + all time.
    const [openList, setOpenList] = useState<string | null>(null);
    const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
    const offShelfDate = (b) => String(b.outcomeAt || b.startDate || '').slice(0, 10);
    const offShelfTotals = (list) => ({
        skeins: list.reduce((s, b) => s + skeinsOf(b), 0),
        cost: list.reduce((s, b) => s + (Number(b.totalCost) || 0), 0),
    });
    const offShelf = (pred) => batches.filter(pred).slice().sort((a, b) => offShelfDate(b).localeCompare(offShelfDate(a)));
    const offShelfLists = [
        { key: 'kept', title: '📌 Kept for the studio', list: offShelf(isKept), undo: 'Not kept after all: sell these skeins as their color' },
        { key: 'loss', title: '🗑️ Losses', list: offShelf(isLoss), undo: 'Not a loss after all: put it back on the board' },
    ];

    const renderBatchCard = (batch, status) => {
        // Thumbnail: same pick as dye day (Dry Skeins on this batch's base + size,
        // then its base, any Dry Skeins, Final Product, Pan Photo); else the image
        // saved on the batch.
        const recipe = batch.recipeId ? recipes.find(r => r.id === parseInt(batch.recipeId)) : null;
        const recipePhotos = photosOf(recipe);
        const pick = dyePhotoIndex(
            recipePhotos,
            batch.yarnDetails || [],
            b => canonicalYarnRef(b, _yarnCatalog),
        );
        const recipeImageUrl = (pick >= 0 ? recipePhotos[pick].data : '') || batch.recipeImageUrl || recipe?.photo;
        
        return (
        <div key={batch.id} className={`p-3 rounded-lg border-2 status-${status} flex gap-3`}>
            {/* Recipe image */}
            {recipeImageUrl && (
                <img 
                    src={recipeImageUrl} 
                    alt={batch.colorway}
                    className="rounded object-cover flex-shrink-0"
                    style={{ width: '60px', height: '60px', minWidth: '60px', minHeight: '60px', maxWidth: '60px', maxHeight: '60px' }}
                    onError={(e) => (e.currentTarget as HTMLImageElement).style.display = 'none'}
                />
            )}
            
            {picking && (
                <input
                    type="checkbox"
                    checked={picked.has(batch.id)}
                    onChange={() => togglePicked(batch.id)}
                    className="mt-1 h-5 w-5 flex-shrink-0 accent-teal-600 cursor-pointer"
                    aria-label={`Add ${batchColorName(batch, recipes)} to the packing slip`}
                />
            )}
            <div className="flex-1">
                {batchOutcome(batch) ? (
                    <div className="mb-1">
                        <span className="font-medium text-sm">{OUTCOMES[batchOutcome(batch)!].emoji} {OUTCOMES[batchOutcome(batch)!].label}</span>
                        <div className="text-xs text-gray-500">dyed as {currentColorName(batch, recipes)}</div>
                        {batch.outcomeNote && <div className="text-xs text-gray-500 italic">{batch.outcomeNote}</div>}
                        {isAutoKept(batch) && <div className="text-xs text-gray-500 italic">Studio reference, not for sale</div>}
                    </div>
                ) : (
                    <div className="font-medium text-sm mb-1">{currentColorName(batch, recipes)}</div>
                )}
                {batch.batchId && (
                    <div className="text-xs text-gray-500 mb-1">ID: {batch.batchId}</div>
                )}
                
                {/* Skein details */}
                {batch.yarnDetails && batch.yarnDetails.length > 0 ? (
                    <div className="text-xs text-gray-600 mb-2">
                        {(() => {
                            const grouped = batch.yarnDetails.reduce((acc, yarn) => {
                                const key = `${yarn.base} ${yarn.hankSize}g`;
                                acc[key] = (acc[key] || 0) + parseInt(yarn.quantity || 1);
                                return acc;
                            }, {});
                            return Object.entries(grouped).map(([key, qty]) => `${qty}x ${key}`).join(', ');
                        })()} • {DateUtils.formatDate(batch.startDate)}
                    </div>
                ) : (
                    <div className="text-xs text-gray-600 mb-2">
                        {batch.skeins} skeins • {DateUtils.formatDate(batch.startDate)}
                    </div>
                )}
                
            {/* Photo reminders: skein shots once dry (Ready), labeled shots once labeled */}
            {(status === 'ready' || status === 'labeled') && batch.recipeId && (() => {
                const recipe = recipes.find(r => r.id === parseInt(batch.recipeId));
                if (!recipe) return null;
                const missing = missingPhotos(photosOf(recipe), settings, status === 'ready' ? 'labeling' : 'labeled', {
                    yarns: batch.yarnDetails || [], canonical: b => canonicalYarnRef(b, _yarnCatalog), colorType: recipe.colorType,
                });
                return <MissingPhotos missing={missing} compact />;
            })()}

            {/* Wall samples: twisted and not labeled yet, so set a mini aside for the
                sample wall on each base this color doesn't have one on, but only when
                this batch has a mini of that base to set aside. */}
            {status === 'ready' && batch.recipeId && saveRecipes && (() => {
                const recipe = recipes.find(r => r.id === parseInt(batch.recipeId));
                const missing = wallMinisInBatch(recipe, settings, batch.yarnDetails || []);
                if (!missing.length) return null;
                const markDone = async (base) => {
                    const { error } = await supabase.from('recipes').select('wallSamples').limit(1);
                    if (error) { toast('Run sql/recipes-wall-samples.sql in Supabase first, so wall samples are saved.', 'error', 9000); return; }
                    saveRecipes(recipes.map(r => r.id === recipe.id ? withWallSample(r, base, true, settings) : r));
                    toast(`${base} wall sample marked for ${recipe.name}.`, 'success');
                };
                return (
                    <div className="mb-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs">
                        <p className="font-medium text-amber-800">🧱 Before labeling, set aside for the wall:</p>
                        <div className="flex flex-wrap gap-1 mt-1">
                            {missing.map((b) => (
                                <button key={b} type="button" onClick={() => markDone(b)}
                                    className="rounded border border-amber-300 bg-white px-1.5 py-0.5 text-amber-800 hover:bg-amber-100"
                                    title={`Marks ${recipe.name} as having a ${b} mini on the wall`}>
                                    ✓ {b} mini
                                </button>
                            ))}
                        </div>
                    </div>
                );
            })()}

            {batch.notes && (
                <div className="text-xs text-gray-500 mb-2">📋 {batch.notes}</div>
            )}
            
            {batch.experimentNotes && (
                <div className="text-xs text-teal-600 mb-2 italic">
                    🧪 Experiment: {batch.experimentNotes}
                </div>
            )}
            
            {/* Editable Batch Notes */}
            <div className="mb-2">
                <button
                    onClick={async () => {
                        const currentNotes = batch.batchNotes || '';
                        const newNotes = await promptDialog({ title: 'Batch notes', message: 'Observations during dyeing/drying:', defaultValue: currentNotes });
                        if (newNotes !== null && newNotes !== currentNotes) {
                            // Edited notes haven't been used yet — reset the check.
                            saveBatches(batches.map(b =>
                                b.id === batch.id ? { ...b, batchNotes: newNotes, notesUsedAt: null } : b
                            ));
                        }
                    }}
                    className="text-xs px-2 py-1 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 text-blue-700"
                    title="Add/edit notes about this batch"
                >
                    {batch.batchNotes ? '📝 Edit Notes' : '📝 Add Notes'}
                </button>
                {hasUnusedNotes(batch) && !isStocked(batch) && (
                    <button
                        onClick={() => markNotesUsed(batch.id)}
                        className="text-xs px-2 py-1 ml-1 bg-amber-50 border border-amber-300 rounded hover:bg-amber-100 text-amber-800"
                        title="Mark these notes as used (e.g. carried into the recipe) — required before stocking"
                    >
                        ✓ Notes used
                    </button>
                )}
                {batch.batchNotes && batch.notesUsedAt && (
                    <span className="text-xs text-green-700 ml-2" title={`Marked used ${new Date(batch.notesUsedAt).toLocaleString()}`}>
                        ✓ Notes used
                    </span>
                )}
                {batch.batchNotes && (
                    <div className="text-xs text-blue-700 mt-1 pl-2 border-l-2 border-blue-300">
                        {batch.batchNotes}
                    </div>
                )}
            </div>

            {/* Dye amounts — so you can see what you used right here when
                adding notes, instead of hunting in the recipe. Computed from
                the batch's recipe/sketch + its yarn weight. Collapsed. */}
            {(() => {
                const recipe = batch.recipeId ? recipes.find(r => r.id === parseInt(batch.recipeId)) : null;
                const colorSketch = batch.colorSketch || null;
                if (!recipe && !colorSketch) return null;
                const weight = (batch.yarnDetails || []).reduce((s, y) => s + (parseFloat(y.hankSize) || 0) * (parseInt(y.quantity) || 0), 0);
                if (!(weight > 0) || scaleIngredients(recipe, weight, colorSketch).length === 0) return null;
                return (
                    <details className="mb-2 text-xs">
                        <summary className="cursor-pointer text-blue-800 font-medium select-none">
                            🧪 Dye amounts (at {weight}g)
                        </summary>
                        <div className="mt-2">
                            <ScaledAmounts recipe={recipe} colorSketch={colorSketch} weight={weight} />
                            <p className="text-[10px] text-gray-400 mt-1">Based on the current recipe/sketch.</p>
                        </div>
                    </details>
                );
            })()}

            {/* Cost breakdown — moved here from the Queue. Collapsed by default
                so it stays out of the way until you're pricing. */}
            {batch.costBreakdown && (
                <details className="mb-2 text-xs">
                    <summary className="cursor-pointer text-green-800 font-medium select-none">
                        💰 Cost: ${(batch.totalCost || 0).toFixed(2)}
                        {batch.costPerSkein ? ` ($${batch.costPerSkein.toFixed(2)}/skein)` : ''}
                    </summary>
                    <div className="mt-2 p-2 bg-green-50 border border-green-200 rounded space-y-1">
                        {([
                            ['Yarn', batch.costBreakdown.yarn],
                            ['Dye', batch.costBreakdown.dye],
                            ['Chemicals', batch.costBreakdown.chemicals],
                            ['Disposables', batch.costBreakdown.disposables],
                            ['Ball Bands', batch.costBreakdown.ballBands],
                            ['Labels', batch.costBreakdown.labels],
                        ] as [string, number | undefined][]).filter(([label, val]) => label !== 'Disposables' || val != null).map(([label, val]) => (
                            <div key={label} className="flex justify-between text-gray-700">
                                <span>{label}:</span>
                                <span className="font-medium">${(val || 0).toFixed(2)}</span>
                            </div>
                        ))}
                        <div className="flex justify-between border-t border-green-300 pt-1 mt-1 font-semibold text-green-900">
                            <span>Total ({batch.costBreakdown.skeins} skeins):</span>
                            <span>${(batch.costBreakdown.total || 0).toFixed(2)}</span>
                        </div>
                    </div>
                </details>
            )}

            {/* Didn't turn out: Studio Improv / Seconds (usually decided at
                labeling) or a Loss (can happen at any stage). */}
            <div className="mb-1">
                {isAutoKept(batch) ? null : batchOutcome(batch) ? (
                    <button
                        onClick={() => clearOutcome(batch)}
                        className="text-xs px-2 py-1 bg-white border border-gray-300 rounded hover:bg-gray-50 text-gray-600"
                        title={`Sell these skeins as ${currentColorName(batch, recipes)} again`}
                    >
                        ↩ Not {OUTCOMES[batchOutcome(batch)!].label}
                    </button>
                ) : (
                    <button
                        onClick={() => openOutcome(batch)}
                        className="text-xs px-2 py-1 bg-fuchsia-50 border border-fuchsia-200 rounded hover:bg-fuchsia-100 text-fuchsia-800"
                        title="Some or all of these skeins won't sell as this color: Studio Improv or Studio Seconds, kept for the studio (sample wall…), or written off as a loss"
                    >
                        🎲 Improv · Seconds · Kept · Loss
                    </button>
                )}
            </div>

            <div className="flex gap-1 mt-2">
                {statuses.map(s => {
                    if (s === status) return null;
                    const targetStatus = statusLabels[s];
                    return (
                        <button
                            key={s}
                            onClick={() => updateStatus(batch.id, s, batch.status)}
                            className="text-xs px-2 py-1 bg-white border border-gray-300 shadow-sm rounded hover:bg-gray-50"
                            title={`Move to ${targetStatus.label}`}
                        >
                            {targetStatus.emoji}
                        </button>
                    );
                })}
                <button
                    onClick={() => deleteBatch(batch.id)}
                    className="text-xs px-2 py-1 bg-white border border-gray-300 shadow-sm rounded hover:bg-red-50 ml-auto"
                    title="Delete batch"
                >
                    🗑️
                </button>
            </div>
            </div>
        </div>
        );
    };

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap justify-between items-center gap-3">
                <h2 className="text-2xl font-bold text-gray-900">Production Pipeline</h2>
                <div className="flex flex-wrap gap-2">
                {!picking && (
                    <button
                        onClick={() => setPicking(true)}
                        className="bg-white border border-teal-600 text-teal-700 px-4 py-2 rounded-lg hover:bg-teal-50 transition-colors font-medium whitespace-nowrap"
                        title="Pick the batches you're delivering and print a packing slip to send with the yarn"
                    >
                        📦 Packing slip
                    </button>
                )}
                <button
                    onClick={() => showForm ? closeForm() : setShowForm(true)}
                    className="bg-teal-600 text-white px-4 sm:px-6 py-2 rounded-lg hover:bg-teal-700 transition-colors font-medium whitespace-nowrap"
                >
                    {showForm ? '✕ Cancel' : '+ New Batch'}
                </button>
                </div>
            </div>

            {picking && (
                <div className="sticky top-2 z-30 flex flex-wrap items-center gap-3 p-3 rounded-lg border border-teal-300 bg-teal-50 card-shadow">
                    <div className="flex-1 min-w-[12rem] text-sm text-teal-900">
                        {picked.size
                            ? <><strong>{picked.size} batch{picked.size === 1 ? '' : 'es'}</strong> · {pickedSkeins} skein{pickedSkeins === 1 ? '' : 's'} on this slip</>
                            : 'Tick the batches going out in this delivery.'}
                    </div>
                    <button
                        onClick={printSlip}
                        disabled={picked.size === 0}
                        className="bg-teal-600 text-white px-4 py-2 rounded-lg hover:bg-teal-700 font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        Print slip
                    </button>
                    <button onClick={stopPicking} className="bg-white border border-gray-300 text-gray-700 px-4 py-2 rounded-lg hover:bg-gray-50 font-medium">
                        Done
                    </button>
                </div>
            )}

            {outcomeFor && (
                <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" onClick={() => setOutcomeFor(null)}>
                    <div className="bg-white rounded-lg card-shadow p-6 max-w-md w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
                        <h3 className="text-lg font-semibold mb-1">Not selling as this color?</h3>
                        <p className="text-sm text-gray-600 mb-3">
                            <strong>{currentColorName(outcomeFor, recipes)}</strong>{outcomeFor.batchId ? ` (${outcomeFor.batchId})` : ''}
                        </p>
                        <div className="space-y-2 mb-4" role="radiogroup">
                            {(Object.keys(OUTCOMES) as BatchOutcome[]).map(k => (
                                <label key={k} className={`flex gap-3 items-start p-2 rounded-lg border cursor-pointer ${outcomeKind === k ? 'border-fuchsia-400 bg-fuchsia-50' : 'border-gray-200 hover:bg-gray-50'}`}>
                                    <input type="radio" name="outcome" checked={outcomeKind === k} onChange={() => setOutcomeKind(k)} className="mt-1 accent-fuchsia-700" />
                                    <span>
                                        <span className="block text-sm font-medium">{OUTCOMES[k].emoji} {OUTCOMES[k].label}</span>
                                        <span className="block text-xs text-gray-500">{OUTCOMES[k].help}</span>
                                    </span>
                                </label>
                            ))}
                        </div>
                        <p className="text-sm text-gray-700 mb-2">How many skeins? The rest stay {currentColorName(outcomeFor, recipes)}.</p>
                        <div className="space-y-2 mb-4">
                            {outcomeLines(outcomeFor).map((l, i) => (
                                <label key={i} className="flex items-center justify-between gap-3 text-sm">
                                    <span className="text-gray-700">{l.label}</span>
                                    <span className="flex items-center gap-2">
                                        <input
                                            type="number"
                                            min={0}
                                            max={l.max}
                                            value={outcomeQty[i] ?? ''}
                                            onChange={(e) => setOutcomeQty(q => q.map((v, j) => j === i ? e.target.value : v))}
                                            className="w-20 px-2 py-1 border rounded focus:ring-2 focus:ring-teal-500 text-right"
                                        />
                                        <span className="text-gray-500 w-12">of {l.max}</span>
                                    </span>
                                </label>
                            ))}
                        </div>
                        <label className="block text-sm text-gray-700 mb-1">What happened? <span className="text-gray-400">(optional)</span></label>
                        <input
                            type="text"
                            value={outcomeNote}
                            onChange={(e) => setOutcomeNote(e.target.value)}
                            placeholder={outcomeKind === 'loss' ? 'e.g. too tangled' : outcomeKind === 'kept' ? 'e.g. sample wall' : outcomeKind === 'seconds' ? 'e.g. dye spots' : 'e.g. colors muddied'}
                            className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-teal-500 mb-4"
                        />
                        <div className="flex justify-end gap-2">
                            <button onClick={() => setOutcomeFor(null)} className="px-4 py-2 rounded-lg text-gray-700 hover:bg-gray-100">Cancel</button>
                            <button onClick={saveOutcome} className={`${outcomeKind === 'loss' ? 'bg-red-600 hover:bg-red-700' : 'bg-fuchsia-700 hover:bg-fuchsia-800'} text-white px-4 py-2 rounded-lg font-medium`}>
                                {outcomeKind === 'loss' ? 'Write off' : outcomeKind === 'kept' ? 'Keep for the studio' : `Mark as ${OUTCOMES[outcomeKind].label}`}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Form */}
            {showForm && (
                <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" onClick={closeForm}>
                <div className="bg-white rounded-lg card-shadow p-6 max-w-3xl w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
                    <div className="flex justify-between items-center mb-4">
                        <h3 className="text-xl font-semibold">Start New Batch</h3>
                        <button type="button" onClick={closeForm} className="text-gray-400 hover:text-gray-600 text-2xl leading-none bg-transparent">✕</button>
                    </div>
                    <form onSubmit={handleSubmit} className="space-y-4">
                        <div className="grid md:grid-cols-2 gap-4">
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Recipe *</label>
                                <select
                                    required
                                    value={formData.recipeId}
                                    onChange={(e) => setFormData({ ...formData, recipeId: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                >
                                    <option value="">Select a recipe...</option>
                                    {Object.entries(
                                        [...recipes]
                                            .sort((a, b) => a.name.localeCompare(b.name))
                                            .reduce<Record<string, any[]>>((acc, r) => {
                                                const type = r.colorType || 'other';
                                                (acc[type] = acc[type] || []).push(r);
                                                return acc;
                                            }, {})
                                    )
                                        .sort(([a], [b]) => a.localeCompare(b))
                                        .flatMap(([type, group]) => [
                                            <option key={`hdr-${type}`} disabled value="" className="font-bold bg-gray-100 text-gray-700">
                                                ── {type.toUpperCase()} ──
                                            </option>,
                                            ...group.map(r => (
                                                <option key={r.id} value={r.id}>{r.name}</option>
                                            )),
                                        ])}
                                </select>
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Custom Colorway Name</label>
                                <input
                                    type="text"
                                    value={formData.customColorway}
                                    onChange={(e) => setFormData({ ...formData, customColorway: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                    placeholder="Override colorway name (optional)"
                                />
                            </div>
                        </div>

                        <div className="grid md:grid-cols-3 gap-4">
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Number of Skeins *</label>
                                <input
                                    type="number"
                                    required
                                    value={formData.skeins}
                                    onChange={(e) => setFormData({ ...formData, skeins: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Initial Status</label>
                                <select
                                    value={formData.status}
                                    onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                >
                                    {statuses.filter(s => s !== 'stocked').map(status => (
                                        <option key={status} value={status} className="capitalize">
                                            {statusLabels[status].label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Start Date</label>
                                <input
                                    type="date"
                                    value={formData.startDate}
                                    onChange={(e) => setFormData({ ...formData, startDate: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                />
                            </div>
                        </div>

                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">Notes</label>
                            <textarea
                                value={formData.notes}
                                onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                                rows={2}
                                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                placeholder="Any special notes about this batch..."
                            />
                        </div>

                        <div className="flex gap-3 pt-4">
                            <button
                                type="submit"
                                className="bg-teal-600 text-white px-4 sm:px-6 py-2 rounded-lg hover:bg-teal-700 transition-colors font-medium whitespace-nowrap"
                            >
                                Start Batch
                            </button>
                            <button
                                type="button"
                                onClick={closeForm}
                                className="bg-gray-200 text-gray-700 px-6 py-2 rounded-lg hover:bg-gray-300 transition-colors font-medium"
                            >
                                Cancel
                            </button>
                        </div>
                    </form>
                </div>
                </div>
            )}

            {/* Pipeline View */}
            <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-4">
                {boardStatuses.map(status => {
                    const batchesInStatus = batchesIn(status);
                    const statusInfo = statusLabels[status];
                    
                    return (
                        <div key={status} className="bg-white rounded-lg card-shadow border border-gray-200 p-4">
                            <div className="flex items-center justify-between mb-2">
                                <h3 className="font-semibold text-gray-900">
                                    {statusInfo.emoji} {statusInfo.label}
                                </h3>
                                <span className="bg-gray-100 text-gray-700 px-2 py-1 rounded-full text-sm font-medium">
                                    {batchesInStatus.length}
                                </span>
                            </div>
                            
                            {picking && batchesInStatus.length > 0 && (() => {
                                const allIn = batchesInStatus.every((b) => picked.has(b.id));
                                return (
                                    <button
                                        onClick={() => setPicked((cur) => {
                                            const n = new Set(cur);
                                            batchesInStatus.forEach((b) => (allIn ? n.delete(b.id) : n.add(b.id)));
                                            return n;
                                        })}
                                        className="mb-2 w-full text-xs px-2 py-1 border border-teal-300 rounded bg-teal-50 text-teal-800 hover:bg-teal-100"
                                    >
                                        {allIn ? 'Untick all here' : 'Tick all here'}
                                    </button>
                                );
                            })()}

                            {/* Move All button */}
                            {batchesInStatus.length > 0 && (
                                <div className="mb-3">
                                    <select
                                        onChange={(e) => {
                                            if (e.target.value) {
                                                moveAllBatches(status, e.target.value);
                                                e.target.value = ''; // Reset
                                            }
                                        }}
                                        className="w-full text-xs px-2 py-1 border rounded bg-white hover:bg-gray-50"
                                    >
                                        <option value="">Move all to...</option>
                                        {statuses.filter(s => s !== status).map(s => (
                                            <option key={s} value={s}>
                                                {statusLabels[s].emoji} {statusLabels[s].label}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            )}
                            
                            <div className="space-y-3">
                                {batchesInStatus.map(batch => renderBatchCard(batch, status))}

                                {batchesInStatus.length === 0 && (
                                    <div className="text-center py-8 text-gray-300 text-sm">
                                        No batches
                                    </div>
                                )}
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* Stocked archive — finished stock, off the board */}
            {stocked.length > 0 && (
                <div className="bg-white rounded-lg card-shadow border border-gray-200">
                    <button
                        onClick={() => setShowArchive(v => !v)}
                        className="w-full flex items-center justify-between p-4 text-left bg-transparent"
                        aria-expanded={showArchive}
                    >
                        <span className="font-semibold text-gray-900">
                            {showArchive ? '▾' : '▸'} 📦 Stocked archive
                            <span className="ml-2 text-sm font-normal text-gray-500">finished batches on the shelf</span>
                        </span>
                        <span className="bg-gray-100 text-gray-700 px-2 py-1 rounded-full text-sm font-medium">{stocked.length}</span>
                    </button>
                    {showArchive && (
                        <div className="px-4 pb-4 space-y-3">
                            <input
                                type="search"
                                value={archiveQuery}
                                onChange={(e) => setArchiveQuery(e.target.value)}
                                placeholder="Search color or batch ID…"
                                className="w-full sm:w-72 px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-teal-500"
                            />
                            <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-3">
                                {archiveShown.map(batch => renderBatchCard(batch, 'stocked'))}
                            </div>
                            {archiveShown.length === 0 && (
                                <div className="text-center py-4 text-gray-400 text-sm">No stocked batches match.</div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Kept + Losses — skeins that won't be sold, and what they cost */}
            {offShelfLists.filter(L => L.list.length > 0).map(L => {
                const open = openList === L.key;
                const year = offShelfTotals(L.list.filter(b => offShelfDate(b) >= yearAgo));
                const all = offShelfTotals(L.list);
                return (
                    <div key={L.key} className="bg-white rounded-lg card-shadow border border-gray-200">
                        <button
                            onClick={() => setOpenList(open ? null : L.key)}
                            className="w-full flex flex-wrap items-center justify-between gap-2 p-4 text-left bg-transparent"
                            aria-expanded={open}
                        >
                            <span className="font-semibold text-gray-900">
                                {open ? '▾' : '▸'} {L.title}
                                <span className="ml-2 text-sm font-normal text-gray-500">
                                    past 12 months: {year.skeins} skein{year.skeins === 1 ? '' : 's'} · ${year.cost.toFixed(2)}
                                </span>
                            </span>
                            <span className="bg-gray-100 text-gray-700 px-2 py-1 rounded-full text-sm font-medium">{L.list.length}</span>
                        </button>
                        {open && (
                            <div className="px-4 pb-4 overflow-x-auto">
                                <table className="w-full text-sm">
                                    <thead>
                                        <tr className="text-left text-xs text-gray-500 border-b">
                                            <th className="py-2 pr-3 font-medium">Date</th>
                                            <th className="py-2 pr-3 font-medium">Color</th>
                                            <th className="py-2 pr-3 font-medium">Why</th>
                                            <th className="py-2 pr-3 font-medium text-right">Skeins</th>
                                            <th className="py-2 pr-3 font-medium text-right">Cost</th>
                                            <th className="py-2"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {L.list.map(b => (
                                            <tr key={b.id} className="border-b border-gray-100">
                                                <td className="py-2 pr-3 whitespace-nowrap text-gray-600">{offShelfDate(b) ? DateUtils.formatDate(offShelfDate(b)) : '—'}</td>
                                                <td className="py-2 pr-3">{currentColorName(b, recipes)}{b.batchId ? <span className="text-xs text-gray-400 ml-1">{b.batchId}</span> : null}</td>
                                                <td className="py-2 pr-3 text-gray-600">{b.outcomeNote || (isAutoKept(b) ? 'Studio reference' : '')}</td>
                                                <td className="py-2 pr-3 text-right tabular-nums">{skeinsOf(b)}</td>
                                                <td className="py-2 pr-3 text-right tabular-nums">${(Number(b.totalCost) || 0).toFixed(2)}</td>
                                                <td className="py-2 text-right">
                                                    {!isAutoKept(b) && (
                                                        <button onClick={() => clearOutcome(b)} className="text-xs text-gray-500 hover:underline" title={L.undo}>Undo</button>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                    <tfoot>
                                        <tr className="font-medium">
                                            <td className="pt-2 pr-3" colSpan={3}>All time</td>
                                            <td className="pt-2 pr-3 text-right tabular-nums">{all.skeins}</td>
                                            <td className="pt-2 pr-3 text-right tabular-nums">${all.cost.toFixed(2)}</td>
                                            <td></td>
                                        </tr>
                                    </tfoot>
                                </table>
                            </div>
                        )}
                    </div>
                );
            })}

            {batches.length === 0 && (
                <div className="text-center py-12 text-gray-400">
                    <p className="text-xl mb-2">🔄</p>
                    <p>No batches in production yet. Start your first batch!</p>
                </div>
            )}
        </div>
    );
}

// Sales Component
