import React, { useState, useEffect } from 'react';
import { liveRecipe, currentColorName } from '../lib/recipeMatch';
import { DateUtils, byPlannedDate } from '../lib/dates';
import { confirmDialog } from '../lib/dialog';
import { toast } from '../lib/toast';
import { findYarnBaseItem as _findYarnBaseItem, findBallBand as _findBallBand, canonicalYarnRef } from '../lib/yarnMatch';
import { findDyeItem } from '../lib/dyeMatch';
import { findLabelItem, findChemicalByRole } from '../lib/roleMatch';
import { panAcidUsage, panCitricGrams, panUsesVinegar, chemSettings } from '../lib/chemicals';
import { panDisposablesCost, panDisposableCounts, panSkeinCount, findDisposableItem, DISPOSABLE_ROLES } from '../lib/disposables';
import { scaleIngredients, ScaledAmounts, needsSpeckleSplit } from '../lib/dyeScale';
import { dyeGramsForPan } from '../lib/dyeUsage';
import { PanPhotos, photosOf, MissingPhotos } from './PanPhotos';
import { missingPhotos, dyePhotosFirst } from '../lib/photoLabels';
import { panMainPhoto, panSource } from '../lib/panPhotos';
import { sessionHasBatches, isSessionFinished } from '../lib/batches';

// Notes box that types locally and saves after a short pause (and on blur), so
// a sentence is one save instead of one per keystroke.
function DraftTextarea({ value, onSave, ...rest }: { value: string; onSave: (text: string) => void } & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'>) {
    const [draft, setDraft] = useState(value);
    const [focused, setFocused] = useState(false);
    const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const latest = React.useRef({ draft, value, onSave });
    latest.current = { draft, value, onSave };

    // Pick up outside changes (or a failed save being undone) while not typing.
    useEffect(() => { if (!focused && !timer.current) setDraft(value); }, [value, focused]);

    const flush = () => {
        if (timer.current) { clearTimeout(timer.current); timer.current = null; }
        const { draft, value, onSave } = latest.current;
        if (draft !== value) onSave(draft);
    };
    // Save any pending text when switching pans / leaving the screen.
    useEffect(() => () => flush(), []);

    return (
        <textarea
            {...rest}
            value={draft}
            onFocus={() => setFocused(true)}
            onBlur={() => { setFocused(false); flush(); }}
            onChange={(e) => {
                setDraft(e.target.value);
                if (timer.current) clearTimeout(timer.current);
                timer.current = setTimeout(flush, 1000);
            }}
        />
    );
}

export function UpNext({ dyeSessions, saveDyeSessions, batches, saveBatches, inventory, saveInventory, recipes, settings, colorSketches, saveColorSketches }) {
    // Catalog-aware yarn matching so old supplier-name refs still resolve.
    const _yarnCatalog = settings?.yarnBases || [];
    const findYarnBaseItem = (inv, ref, hank?) => _findYarnBaseItem(inv, ref, hank, _yarnCatalog);
    const findBallBand = (inv, ref, hank?) => _findBallBand(inv, ref, hank, _yarnCatalog);
    const [selectedSessionId, setSelectedSessionId] = useState(() => localStorage.getItem('queue_session') || '');
    // Position in the session's list of steps (see `steps` below).
    const [stepPos, setStepPos] = useState(() => Number(localStorage.getItem('queue_step')) || 0);
    // Pan indices marked "dyed" this session (fills the progress dots).
    const [completedPans, setCompletedPans] = useState(() => new Set<number>());
    // Speckled pans whose base bath is done (pan index → when), waiting on speckles.
    const [baseDone, setBaseDone] = useState<Record<number, string>>({});
    // In-flight lock so a double-tap on "Finish" can't deduct/create twice.
    const [finishing, setFinishing] = useState(false);

    // Unique yarn bases and their available hank sizes from inventory.
    // (Used by the ad-hoc pan editor; previously referenced but never defined,
    // which threw a ReferenceError when that UI opened. Mirrors DyeSessions.)
    const yarnBases = inventory
        .filter(item => item.category === 'yarn base')
        .reduce((acc, item) => {
            if (!acc[item.name]) {
                acc[item.name] = [];
            }
            if (item.hankSize && !acc[item.name].includes(item.hankSize)) {
                acc[item.name].push(item.hankSize);
            }
            return acc;
        }, {});

    const getAvailableHankSizes = (baseName) => {
        return [...(yarnBases[baseName] || [])].sort((a, b) => parseFloat(a) - parseFloat(b));
    };

    // A finished session whose batches never reached Pipeline (e.g. the batch
    // save failed). Older batches predate sourceSessionId, so also match the
    // "...session: <name>" note every finished batch carries.
    const isMissingBatches = (s) => !!s.archived && batches.length > 0 && !sessionHasBatches(s, batches);

    // Unfinished sessions with pans, plus any finished session that's missing
    // its Pipeline batches (so it can be sent). A finished session leaves the
    // Queue — and the Active Session dropdown — right away; its notes are
    // edited on its batches in Pipeline.
    const upcomingSessions = dyeSessions
        .filter(s => (!isSessionFinished(s, batches) || isMissingBatches(s)) && s.pans.length > 0)
        .sort(byPlannedDate);

    // Restore the saved session if it's still active; otherwise auto-select the
    // first one (or clear if none). Keeps the Queue on the same session when you
    // navigate away and come back.
    React.useEffect(() => {
        const stillActive = upcomingSessions.some(s => s.id.toString() === selectedSessionId);
        if (!stillActive) {
            if (upcomingSessions.length > 0) {
                setSelectedSessionId(upcomingSessions[0].id.toString());
                setStepPos(0);
            } else if (selectedSessionId) {
                setSelectedSessionId('');
            }
        }
    }, [upcomingSessions.length, selectedSessionId]);

    const selectedSession = dyeSessions.find(s => s.id === parseInt(selectedSessionId));
    // A finished (archived) session is shown read-only for review + note-taking.
    // Batches existing counts as finished even if the archived flag got wiped.
    const isFinished = isSessionFinished(selectedSession, batches);
    const needsPipeline = !!selectedSession && isMissingBatches(selectedSession);

    // --- Same-color grouping ---------------------------------------------------
    // You dye two pans of the same color together, so consecutive pans that share
    // a color collapse into one "step": plain pans by recipe + colorway, Color Lab
    // pans by their sketch. Trays and ad-hoc pans always stand alone (null key).
    // Prefixed keys keep the two types from ever grouping with each other.
    const recipeFor = (pan) => pan?.recipeId
        ? recipes.find(r => r.id === parseInt(pan.recipeId))
        : (pan?.recipe || null);
    const groupKeyFor = (pan) => {
        if (!pan) return null;
        if (pan.type === 'pan') return `pan|${pan.recipeId || ''}|${(pan.colorway || '').trim().toLowerCase()}`;
        if (pan.type === 'colorLab') return `cl|${pan.colorSketchId || pan.colorSketch?.colorId || (pan.colorway || '').trim().toLowerCase()}`;
        return null;
    };
    const panGroups = (() => {
        const pans = selectedSession?.pans || [];
        const groups: { indices: number[]; key: string | null }[] = [];
        let i = 0;
        while (i < pans.length) {
            const key = groupKeyFor(pans[i]);
            const indices = [i];
            let j = i + 1;
            while (key !== null && j < pans.length && groupKeyFor(pans[j]) === key) {
                indices.push(j);
                j++;
            }
            groups.push({ indices, key });
            i = j;
        }
        // Speckled colors with a base bath AND speckle powder take two steps:
        // A (base) stays in its place — speckled pans are dyed first — and
        // B (speckles) moves to the very end, after everything else has gone in,
        // since the base has to sit and be drained before the powder goes on.
        type Step = { indices: number[]; key: string | null; phase: 'all' | 'base' | 'speckle' };
        const steps: Step[] = [];
        const speckleSteps: Step[] = [];
        groups.forEach(g => {
            const p = pans[g.indices[0]];
            const split = (p?.type === 'pan' || p?.type === 'colorLab')
                && needsSpeckleSplit(recipeFor(p), p.type === 'colorLab' ? p.colorSketch : null);
            if (split) {
                steps.push({ ...g, phase: 'base' });
                speckleSteps.push({ ...g, phase: 'speckle' });
            } else steps.push({ ...g, phase: 'all' });
        });
        return [...steps, ...speckleSteps];
    })();
    const currentGroupPos = Math.min(stepPos, Math.max(0, panGroups.length - 1));
    const currentGroup = panGroups[currentGroupPos];
    const currentPanIndex = currentGroup ? currentGroup.indices[0] : 0;
    const currentPan = selectedSession?.pans[currentPanIndex];
    const phase = currentGroup?.phase || 'all';
    const groupIsDone = (g) => !!g && g.indices.every(i =>
        completedPans.has(i) || (g.phase === 'base' && !!baseDone[i]));
    // Derived view of the current step's pans (used by the regular-pan card so a
    // same-color group shows combined weight + each pan's yarns).
    const groupIndices = currentGroup ? currentGroup.indices : (currentPan ? [currentPanIndex] : []);
    const groupPans = groupIndices.map(i => selectedSession?.pans[i]).filter(Boolean);
    const isMultiPan = groupPans.length > 1;
    // Each pan is dyed separately (side by side), so dye amounts are PER PAN —
    // never summed. uniformWeight is set when every pan in the step shares a
    // weight (the common case → show one amount labelled "for each pan"); when
    // weights differ it's null and we show per-pan amounts.
    const groupWeights = groupPans.map(p => parseFloat(p?.totalWeight) || 0);
    const uniformWeight = groupWeights.length > 0 && groupWeights.every(w => w === groupWeights[0]) ? groupWeights[0] : null;

    // Display helpers used by the "Coming Up Next" preview (every pan type).
    const panTitle = (pan) =>
        pan.type === 'gradientTray' ? `🎨 ${pan.gradientDye} Gradient`
        : pan.type === 'dyeSquareTray' ? `🔲 ${pan.squareColorA} × ${pan.squareColorB} Dye Square`
        : pan.type === 'adHoc' ? `🎲 ${pan.adHocLabel || 'Ad Hoc Experiment'}`
        : (currentColorName(pan, recipes, colorSketches) || 'Pan');
    const panYarns = (pan) => {
        if (pan.type === 'gradientTray') return [{ base: pan.gradientYarnBase, hankSize: pan.gradientHankSize, quantity: 10 }];
        if (pan.type === 'dyeSquareTray') return [{ base: pan.gradientYarnBase, hankSize: pan.gradientHankSize, quantity: 25 }];
        return pan.yarns || [];
    };
    const yarnSummary = (pan) =>
        panYarns(pan).filter(y => y.base).map(y => `${y.quantity}× ${y.base} (${y.hankSize}g)`).join(', ');
    const panWeight = (pan) => {
        if (pan.type === 'gradientTray') return (parseFloat(pan.gradientHankSize) || 0) * 10;
        if (pan.type === 'dyeSquareTray') return (parseFloat(pan.gradientHankSize) || 0) * 25;
        return pan.totalWeight || (pan.yarns || []).reduce((s, y) => s + (parseFloat(y.hankSize) || 0) * (parseInt(y.quantity) || 0), 0);
    };
    // Thumbnail for a pan: the recipe/sketch photo if there is one, else a color
    // swatch derived from its dye (trays), else '' → caller shows an emoji tile.
    const panPhoto = (pan) => panMainPhoto(pan, recipes, colorSketches, b => canonicalYarnRef(b, _yarnCatalog));
    const panSwatch = (pan) => {
        if (!pan) return '';
        if (pan.type === 'gradientTray') return findDyeItem(inventory, pan.gradientDye)?.color || '';
        if (pan.type === 'dyeSquareTray') return findDyeItem(inventory, pan.squareColorA)?.color || '';
        return '';
    };
    const panEmoji = (pan) =>
        pan?.type === 'gradientTray' ? '🎨'
        : pan?.type === 'dyeSquareTray' ? '🔲'
        : pan?.type === 'adHoc' ? '🎲'
        : '🎨';

    // Read the dye-day note for a step. Live sessions store it on the pan; a
    // finished session reads it back from the batch it created.
    const noteValueFor = (indices) => {
        if (isFinished) {
            const b = batches.find(b =>
                b.sourceSessionId === selectedSession?.id && indices.includes(b.sourcePanIndex));
            return b?.batchNotes || '';
        }
        return selectedSession?.pans[indices[0]]?.experimentNotes || '';
    };

    // Write the dye-day note for every pan in a step. Live → onto the pans (and
    // the linked color sketch, so it survives); finished → onto the batches.
    const updatePanNotes = (indices, text) => {
        const idxSet = new Set(indices);
        if (isFinished) {
            saveBatches(batches.map(b =>
                (b.sourceSessionId === selectedSession?.id && idxSet.has(b.sourcePanIndex))
                    ? { ...b, batchNotes: text } : b));
            return;
        }
        const sketchIds = new Set(
            indices.map(i => selectedSession?.pans[i]?.colorSketchId).filter(Boolean));
        saveDyeSessions(dyeSessions.map(s =>
            s.id === selectedSession?.id
                ? { ...s, pans: s.pans.map((p, i) => idxSet.has(i) ? { ...p, experimentNotes: text } : p) }
                : s));
        if (sketchIds.size > 0) {
            saveColorSketches(colorSketches.map(sketch =>
                sketchIds.has(sketch.id) ? { ...sketch, experimentNotes: text } : sketch));
        }
    };

    // Prominent, always-visible notes box. Placed right under the action buttons
    // for every pan type so you actually see (and use) it on dye day.
    const notesBox = (indices) => (
        <div className="bg-amber-50 border-2 border-amber-300 rounded-lg p-3 mt-4">
            <h4 className="font-semibold text-amber-900 mb-2 flex flex-wrap items-baseline gap-x-2">
                <span>📝 Dye-Day Notes{indices.length > 1 ? ' (both pans)' : ''}</span>
                <span className="text-xs font-normal text-amber-700">
                    {isFinished ? 'Saved to this batch in Pipeline.' : 'Goes to the batch in Pipeline when you finish.'}
                </span>
            </h4>
            <DraftTextarea
                key={`${selectedSessionId}:${indices.join(',')}`}
                value={noteValueFor(indices)}
                onSave={(text) => updatePanNotes(indices, text)}
                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-amber-500 resize-y bg-white"
                rows={2}
                placeholder="Anything you changed or noticed — dye tweaks, technique, results vs. expected, what to do differently next time."
            />
        </div>
    );

    // Persist the Queue position so it survives navigating away/back.
    useEffect(() => { localStorage.setItem('queue_session', selectedSessionId); }, [selectedSessionId]);
    useEffect(() => { localStorage.setItem('queue_step', String(stepPos)); }, [stepPos]);
    // Clamp a stale step (e.g. a saved position beyond a now-shorter session).
    useEffect(() => {
        if (selectedSession && stepPos >= panGroups.length) setStepPos(0);
    }, [selectedSessionId, selectedSession, stepPos, panGroups.length]);

    // Load which pans are marked dyed for this session (persisted per session).
    useEffect(() => {
        try {
            setCompletedPans(new Set(JSON.parse(localStorage.getItem('queue_done_' + selectedSessionId) || '[]')));
        } catch { setCompletedPans(new Set()); }
        try {
            setBaseDone(JSON.parse(localStorage.getItem('queue_base_' + selectedSessionId) || '{}') || {});
        } catch { setBaseDone({}); }
    }, [selectedSessionId]);

    const saveCompleted = (set) =>
        localStorage.setItem('queue_done_' + selectedSessionId, JSON.stringify([...set]));
    const saveBaseDone = (map) => {
        setBaseDone(map);
        localStorage.setItem('queue_base_' + selectedSessionId, JSON.stringify(map));
    };

    // Mark every pan in the current step dyed (fills its dot) and advance.
    // A speckled step A only records the base as done; the pan counts as dyed
    // once its speckles (step B) are on.
    const completeGroup = () => {
        const indices = currentGroup?.indices || [currentPanIndex];
        if (phase === 'base') {
            const now = new Date().toISOString();
            const next = { ...baseDone };
            indices.forEach(i => { if (!next[i]) next[i] = now; });
            saveBaseDone(next);
        } else {
            const next = new Set(completedPans);
            indices.forEach(i => next.add(i));
            setCompletedPans(next);
            saveCompleted(next);
        }
        if (currentGroupPos < panGroups.length - 1) setStepPos(currentGroupPos + 1);
    };

    // Undo "dyed" for the whole current step (no navigation). Undoing a base
    // also undoes its speckles.
    const unmarkGroup = () => {
        const indices = currentGroup?.indices || [currentPanIndex];
        if (phase === 'base') {
            const nextBase = { ...baseDone };
            indices.forEach(i => { delete nextBase[i]; });
            saveBaseDone(nextBase);
        }
        const next = new Set(completedPans);
        indices.forEach(i => next.delete(i));
        setCompletedPans(next);
        saveCompleted(next);
    };

    const goToPreviousGroup = () => {
        if (currentGroupPos > 0) setStepPos(currentGroupPos - 1);
    };
    const goToNextGroup = () => {
        if (currentGroupPos < panGroups.length - 1) setStepPos(currentGroupPos + 1);
    };

    // Label for a step's dot / heading: "3" for one pan, "3-4" for a group;
    // speckled steps add A (base) / B (speckles).
    const groupLabel = (g) => (g.indices.length > 1
        ? `${g.indices[0] + 1}-${g.indices[g.indices.length - 1] + 1}`
        : `${g.indices[0] + 1}`) + (g.phase === 'base' ? 'A' : g.phase === 'speckle' ? 'B' : '');
    // "9:42 AM (3h 10m ago)" for when a speckled base went in.
    const baseDoneAt = (indices) => {
        const t = indices.map(i => baseDone[i]).filter(Boolean).sort()[0];
        if (!t) return '';
        const mins = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 60000));
        const ago = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
        return `${new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} (${ago} ago)`;
    };

    // Shared step navigation (Back / Skip / Mark Dyed + jump dots + unmark),
    // used by every pan type. Steps over groups, not individual pans. A finished
    // session is read-only, so it shows the jump dots only.
    const panNav = () => (
        <>
            {!isFinished && (
                <div className="flex gap-2 w-full">
                    <button
                        onClick={goToPreviousGroup}
                        disabled={currentGroupPos === 0}
                        className="px-5 py-3 rounded-lg font-semibold text-lg shadow-md transition-colors bg-gray-200 text-gray-700 hover:bg-gray-300 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        ← Back
                    </button>
                    <button
                        onClick={goToNextGroup}
                        disabled={currentGroupPos >= panGroups.length - 1}
                        title="Skip for now — come back via the step numbers below"
                        className="px-5 py-3 rounded-lg font-semibold text-lg shadow-md transition-colors bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        Skip ⏭
                    </button>
                    <button
                        onClick={completeGroup}
                        className="flex-1 px-6 py-3 rounded-lg font-semibold text-lg shadow-md transition-colors bg-teal-600 text-white hover:bg-teal-700"
                    >
                        {groupIsDone(currentGroup)
                            ? 'Next →'
                            : phase === 'base' ? '✓ Base Done — Speckle Later'
                            : phase === 'speckle' ? '✓ Speckles Done'
                            : (currentGroup?.indices.length > 1 ? '✓ Mark Both Dyed' : '✓ Mark Dyed')}
                    </button>
                </div>
            )}
            <div className="flex gap-1.5 overflow-x-auto mt-3 px-1 py-2">
                {panGroups.map((g, gi) => (
                    <button
                        key={gi}
                        onClick={() => setStepPos(gi)}
                        title={`${g.indices.length > 1 ? 'Pans' : 'Pan'} ${groupLabel(g)}${g.phase === 'base' ? ' — base' : g.phase === 'speckle' ? ' — speckles' : ''}${groupIsDone(g) ? ' — done' : ''}`}
                        className={`flex-shrink-0 min-w-9 h-9 px-2 rounded-full text-sm font-semibold transition-colors ${
                            groupIsDone(g)
                                ? 'bg-teal-600 text-white'
                                : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                        } ${gi === currentGroupPos ? 'ring-2 ring-teal-400' : ''}`}
                    >
                        {groupLabel(g)}
                    </button>
                ))}
            </div>
            {!isFinished && groupIsDone(currentGroup) && (
                <button
                    onClick={unmarkGroup}
                    className="mt-2 text-sm text-gray-500 hover:text-gray-700 underline bg-transparent"
                >
                    ↩ Unmark {phase === 'base' ? 'base' : phase === 'speckle' ? 'speckles' : (currentGroup?.indices.length > 1 ? 'these pans' : 'this pan')} as {phase === 'all' ? 'dyed' : 'done'}
                </button>
            )}
        </>
    );
    
    // Get fresh recipe data if pan has a recipe OR color sketch
    const currentRecipe = recipeFor(currentPan);
    
    // Get color sketch if this is a Color Lab pan
    const currentColorSketch = currentPan?.type === 'colorLab' && currentPan?.colorSketch 
        ? currentPan.colorSketch 
        : null;

    // Helper: Convert any cost to cost per gram
    const getCostPerGram = (item) => {
        if (!item || !item.cost) return 0;
        const cost = parseFloat(item.cost);
        const unit = item.unit || 'g';

        // Dyes always store cost as cost-per-GRAM (purchase price ÷ ounces ÷
        // 28.35), independent of the on-hand quantity unit — so don't divide.
        if (item.category === 'dye') return cost;

        // Conversion factors to grams
        const conversions = {
            'g': 1,
            'oz': 28.3495,
            'lb': 453.592,
            'kg': 1000,
            'ml': 1,  // Assume 1ml = 1g for liquids
            'L': 1000,
            'tsp': 5,  // Approximate
            'tbsp': 15  // Approximate
        };
        
        const factor = conversions[unit] || 1;
        return cost / factor;
    };

    // Calculate costs for a pan - returns both total and per-skein breakdown
    const calculatePanCosts = (pan, recipe) => {
        // Safety check
        if (!settings) {
            return {
                yarn: 0, dye: 0, chemicals: 0, disposables: 0, ballBands: 0, labels: 0,
                total: 0, perSkein: 0, skeins: 0, skeinDetails: []
            };
        }
        
        let costs = {
            yarn: 0,
            dye: 0,
            chemicals: 0,
            disposables: 0,
            ballBands: 0,
            labels: 0,
            total: 0,
            perSkein: 0,
            skeins: 0,
            skeinDetails: [] // Array of { base, hankSize, cost } for each individual skein
        };

        // Acid cost (unpadded): this pan's share of the oven's citric solution,
        // or vinegar for Stellina bases.
        if (panUsesVinegar(pan, inventory)) {
            const vinegar = findChemicalByRole(inventory, settings, 'vinegar');
            if (vinegar) {
                const s = chemSettings(settings);
                const ml = s.vinegarPerPanMl * (pan.deepShade ? s.deepShadeMultiplier : 1);
                costs.chemicals = getCostPerGram(vinegar) * ml;
            }
        } else {
            const citricAcid = findChemicalByRole(inventory, settings, 'citric');
            if (citricAcid) costs.chemicals = getCostPerGram(citricAcid) * panCitricGrams(pan, settings);
        }

        if (pan.type === 'gradientTray') {
            // Gradient tray costs - all skeins are identical
            costs.skeins = 10;
            
            const yarnItem = findYarnBaseItem(inventory, pan.gradientYarnBase, pan.gradientHankSize);

            const totalGramsYarn = parseFloat(pan.gradientHankSize) * 10;

            // Dye cost
            const dye = findDyeItem(inventory, pan.gradientDye);
            if (dye) {
                const totalDepth = pan.depths.reduce((sum, d) => sum + d, 0);
                const dyeNeeded = (totalGramsYarn * totalDepth) / 100;
                const costPerGram = getCostPerGram(dye);
                costs.dye = dyeNeeded * costPerGram;
            }

            // Ball band - match both yarn base AND hank size
            const ballBand = findBallBand(inventory, pan.gradientYarnBase, pan.gradientHankSize);
            
            // Label - check both 'other' and 'ball band' categories
            const labelItem = findLabelItem(inventory);
            
            // Calculate per-skein cost (all skeins identical)
            const yarnCost = yarnItem?.cost ? parseFloat(yarnItem.cost) : 0;
            const dyeCostPerSkein = costs.dye / 10;
            const chemicalCostPerSkein = costs.chemicals / 10;
            const ballBandCost = ballBand?.cost ? parseFloat(ballBand.cost) : 0;
            const labelCost = labelItem?.cost ? parseFloat(labelItem.cost) : 0;
            
            const costPerSkein = yarnCost + dyeCostPerSkein + chemicalCostPerSkein + ballBandCost + labelCost;
            
            // All 10 skeins have same cost
            for (let i = 0; i < 10; i++) {
                costs.skeinDetails.push({
                    base: pan.gradientYarnBase,
                    hankSize: pan.gradientHankSize,
                    cost: costPerSkein
                });
            }
            
            costs.yarn = yarnCost * 10;
            costs.ballBands = ballBandCost * 10;
            costs.labels = labelCost * 10;

        } else if (pan.type === 'dyeSquareTray') {
            // Dye square tray costs - 25 skeins
            costs.skeins = 25;
            
            const yarnItem = findYarnBaseItem(inventory, pan.gradientYarnBase, pan.gradientHankSize);

            // Dye costs for both colors
            const amounts = [1.25, 2.5, 5, 7.5, 10];
            const dyeA = findDyeItem(inventory, pan.squareColorA);
            const dyeB = findDyeItem(inventory, pan.squareColorB);
            const totalML_each = amounts.reduce((s, a) => s + a, 0) * 5; // each color used 5 times per amount
            if (dyeA) {
                const costPerGram = getCostPerGram(dyeA);
                costs.dye += totalML_each * costPerGram * 0.01; // approximate
            }
            if (dyeB) {
                const costPerGram = getCostPerGram(dyeB);
                costs.dye += totalML_each * costPerGram * 0.01;
            }

            // Ball band
            const ballBand = findBallBand(inventory, pan.gradientYarnBase, pan.gradientHankSize);
            
            const labelItem = findLabelItem(inventory);
            
            const yarnCost = yarnItem?.cost ? parseFloat(yarnItem.cost) : 0;
            const dyeCostPerSkein = costs.dye / 25;
            const chemicalCostPerSkein = costs.chemicals / 25;
            const ballBandCost = ballBand?.cost ? parseFloat(ballBand.cost) : 0;
            const labelCost = labelItem?.cost ? parseFloat(labelItem.cost) : 0;
            
            const costPerSkein = yarnCost + dyeCostPerSkein + chemicalCostPerSkein + ballBandCost + labelCost;
            
            for (let i = 0; i < 25; i++) {
                costs.skeinDetails.push({
                    base: pan.gradientYarnBase,
                    hankSize: pan.gradientHankSize,
                    cost: costPerSkein
                });
            }
            
            costs.yarn = yarnCost * 25;
            costs.ballBands = ballBandCost * 25;
            costs.labels = labelCost * 25;

        } else {
            // Regular pan - calculate based on weight ratios
            const totalWeight = pan.totalWeight || pan.yarns.reduce((sum, y) => 
                sum + (parseFloat(y.hankSize) || 0) * (parseInt(y.quantity) || 0), 0
            );
            
            costs.skeins = pan.yarns.reduce((sum, y) => sum + parseInt(y.quantity || 0), 0);
            
            // Dye costs from the recipe OR — for Color Lab pans — the color sketch.
            const colorSketch = pan.type === 'colorLab' ? pan.colorSketch : null;
            const dyeSource = recipe || colorSketch;
            if (dyeSource) {
                const scaledIngredients = scaleIngredients(recipe, totalWeight, colorSketch);
                const isVariegated = recipe ? recipe.colorType === 'variegated' : colorSketch?.type === 'variegated';

                if (isVariegated) {
                    // Each solution/section contains the dyes that went into making it.
                    scaledIngredients.forEach(solution => {
                        (solution.dyes || []).forEach(dye => {
                            const amount = parseFloat(dye.scaledAmount || 0);
                            const gramsOfDye = (dye.unit || 'g') === 'ml' ? amount / 100 : amount;
                            const dyeItem = findDyeItem(inventory, dye.name);
                            if (dyeItem) costs.dye += gramsOfDye * getCostPerGram(dyeItem);
                        });
                    });
                } else {
                    // Tonal/Speckled: ingredients have units (ml, g, tsp, tbsp).
                    scaledIngredients.forEach(ing => {
                        const item = findDyeItem(inventory, ing.name);
                        if (item) {
                            const amount = parseFloat(ing.scaledAmount || 0);
                            const unit = ing.unit || 'g';
                            let gramsOfDye = amount;
                            if (unit === 'ml') gramsOfDye = amount / 100;
                            else if (unit === 'tsp') gramsOfDye = amount * 5;
                            else if (unit === 'tbsp') gramsOfDye = amount * 15;
                            costs.dye += gramsOfDye * getCostPerGram(item);
                        }
                    });
                }
            }
            
            // Calculate cost for each individual skein based on weight ratio
            pan.yarns.forEach(yarnGroup => {
                const yarnItem = findYarnBaseItem(inventory, yarnGroup.base, yarnGroup.hankSize);

                // Ball band - match both yarn base AND hank size
                const ballBand = findBallBand(inventory, yarnGroup.base, yarnGroup.hankSize);
                
                const labelItem = findLabelItem(inventory);
                
                const hankSize = parseFloat(yarnGroup.hankSize);
                const quantity = parseInt(yarnGroup.quantity);
                const weightRatio = hankSize / totalWeight; // This skein's proportion of total dye/chemicals
                
                const yarnCost = yarnItem?.cost ? parseFloat(yarnItem.cost) : 0;
                const dyeCostPerSkein = costs.dye * weightRatio;
                const chemicalCostPerSkein = costs.chemicals * weightRatio;
                const ballBandCost = ballBand?.cost ? parseFloat(ballBand.cost) : 0;
                const labelCost = labelItem?.cost ? parseFloat(labelItem.cost) : 0;
                
                const costPerSkein = yarnCost + dyeCostPerSkein + chemicalCostPerSkein + ballBandCost + labelCost;
                
                // Add each individual skein
                for (let i = 0; i < quantity; i++) {
                    costs.skeinDetails.push({
                        base: yarnGroup.base,
                        hankSize: yarnGroup.hankSize,
                        cost: costPerSkein
                    });
                }
                
                costs.yarn += yarnCost * quantity;
                costs.ballBands += ballBandCost * quantity;
                costs.labels += labelCost * quantity;
            });
        }

        // Disposables (gradient-tray lids, a zip tie per skein), spread evenly
        // over the pan's skeins.
        costs.disposables = panDisposablesCost(pan, costs.skeins, settings, inventory);
        if (costs.skeinDetails.length) {
            const per = costs.disposables / costs.skeinDetails.length;
            costs.skeinDetails.forEach(d => { d.cost += per; });
        }

        costs.total = costs.yarn + costs.dye + costs.chemicals + costs.disposables + costs.ballBands + costs.labels;
        costs.perSkein = costs.skeins > 0 ? costs.total / costs.skeins : 0;

        return costs;
    };

    // One Pipeline batch per pan of a session (costs + yarn details included).
    const buildSessionBatches = (session) => {
        // Get next batch ID number
        const getNextBatchId = () => {
            const existingBatchIds = batches
                .map(b => b.batchId || b.batch_id)
                .filter(id => id && id.startsWith('B-'))
                .map(id => parseInt(id.substring(2)))
                .filter(n => !isNaN(n));
            
            const maxNum = existingBatchIds.length > 0 ? Math.max(...existingBatchIds) : 0;
            return maxNum + 1;
        };

        let nextBatchNum = getNextBatchId();

        // Create batches for each pan with yarn details and costs
        const movedAt = new Date().toISOString();
        return session.pans.map((pan, idx) => {
            const recipe = liveRecipe(pan, recipes); // live recipe wins over the copy embedded in the pan
            const costs = calculatePanCosts(pan, recipe);
            const batchId = `B-${String(nextBatchNum + idx).padStart(3, '0')}`;

            if (pan.type === 'gradientTray') {
                return {
                    id: Date.now() + idx,
                    batchId: batchId,
                    recipeId: '',
                    recipeName: `${pan.gradientDye} Gradient`,
                    colorway: `${pan.gradientDye} Gradient`,
                    customColorway: `${pan.gradientDye} Gradient`,
                    skeins: 10,
                    status: 'dyeing',
                    startDate: session.date || DateUtils.getTodayEST(),
                    notes: `Gradient tray from session: ${session.name}`,
                    yarnDetails: [{ base: pan.gradientYarnBase, hankSize: pan.gradientHankSize, quantity: 10 }],
                    costBreakdown: costs,
                    totalCost: costs.total,
                    costPerSkein: costs.perSkein,
                    lastMovedAt: movedAt,
                    sourceSessionId: session.id,
                    sourcePanIndex: idx,
                };
            } else if (pan.type === 'dyeSquareTray') {
                return {
                    id: Date.now() + idx,
                    batchId: batchId,
                    recipeId: '',
                    recipeName: `${pan.squareColorA} × ${pan.squareColorB} Dye Square`,
                    colorway: `${pan.squareColorA} × ${pan.squareColorB} Dye Square`,
                    customColorway: `${pan.squareColorA} × ${pan.squareColorB} Dye Square`,
                    skeins: 25,
                    status: 'dyeing',
                    startDate: session.date || DateUtils.getTodayEST(),
                    notes: `Dye square tray from session: ${session.name}`,
                    yarnDetails: [{ base: pan.gradientYarnBase, hankSize: pan.gradientHankSize, quantity: 25 }],
                    costBreakdown: costs,
                    totalCost: costs.total,
                    costPerSkein: costs.perSkein,
                    lastMovedAt: movedAt,
                    sourceSessionId: session.id,
                    sourcePanIndex: idx,
                };
            } else if (pan.type === 'adHoc') {
                const adHocName = pan.adHocLabel || 'Ad Hoc Experiment';
                const adHocYarns = pan.yarns || [];
                return {
                    id: Date.now() + idx,
                    batchId: batchId,
                    recipeId: '',
                    recipeName: adHocName,
                    colorway: adHocName,
                    customColorway: adHocName,
                    skeins: adHocYarns.reduce((sum, y) => sum + parseInt(y.quantity || 0), 0),
                    status: 'dyeing',
                    startDate: session.date || DateUtils.getTodayEST(),
                    notes: `Ad hoc pan from session: ${session.name}`,
                    experimentNotes: pan.experimentNotes || '',
                    batchNotes: '',
                    yarnDetails: adHocYarns,
                    isAdHoc: true,
                    costBreakdown: costs,
                    totalCost: costs.total,
                    costPerSkein: costs.perSkein,
                    lastMovedAt: movedAt,
                    sourceSessionId: session.id,
                    sourcePanIndex: idx,
                };
            } else {
                return {
                    id: Date.now() + idx,
                    batchId: batchId,
                    recipeId: pan.recipeId || '',
                    recipeName: recipe?.name || currentColorName(pan, recipes, colorSketches),
                    colorway: currentColorName(pan, recipes, colorSketches),
                    customColorway: currentColorName(pan, recipes, colorSketches),
                    skeins: pan.yarns.reduce((sum, y) => sum + parseInt(y.quantity || 0), 0),
                    status: 'dyeing',
                    startDate: session.date || DateUtils.getTodayEST(),
                    notes: `From session: ${session.name}`,
                    experimentNotes: pan.experimentNotes || '', // Preserve experiment notes from Up Next
                    batchNotes: '', // For notes added during pipeline stages
                    yarnDetails: pan.yarns,
                    colorSketch: pan.colorSketch || null, // Preserve Color Lab data
                    costBreakdown: costs,
                    totalCost: costs.total,
                    costPerSkein: costs.perSkein,
                    lastMovedAt: movedAt,
                    sourceSessionId: session.id,
                    sourcePanIndex: idx,
                };
            }
        });
    };

    // Recovery for a finished session with no batches: create them without
    // touching inventory (that was already deducted when it was finished).
    const sendToPipeline = async () => {
        if (!selectedSession || !needsPipeline || finishing) return;
        if (!(await confirmDialog({
            title: 'Send to Pipeline',
            message: `Create ${selectedSession.pans.length} batches in Pipeline (Dyeing) for "${selectedSession.name}"?\n\nInventory is NOT deducted again.`,
            confirmText: 'Send',
        }))) return;
        setFinishing(true);
        const ok = await saveBatches([...batches, ...buildSessionBatches(selectedSession)]);
        setFinishing(false);
        if (ok) toast(`Added ${selectedSession.pans.length} batches to Pipeline.`, 'success');
        else toast('Could not save the batches to Pipeline. Please try again.', 'error');
    };

    const finishSession = async () => {
        if (!selectedSession) return;
        // Never finish twice: that would duplicate the Pipeline batches and
        // deduct yarn, dye and acid again.
        if (isSessionFinished(selectedSession, batches)) { toast('This session is already finished — its batches are in Pipeline.', 'error'); return; }
        if (finishing) return;

        // Only pans marked dyed count. A skipped pan (never marked — e.g. a
        // gradient tray you didn't get to) gets no Pipeline batch, deducts
        // nothing, and is dropped from the finished session so the planner
        // plans it again (and doesn't think that gradient was done).
        const dyedPans = selectedSession.pans.filter((_, i) => completedPans.has(i));
        const skippedPans = selectedSession.pans.filter((_, i) => !completedPans.has(i));
        if (dyedPans.length === 0) {
            toast('No pans are marked dyed yet. Mark the pans you dyed, then finish.', 'error');
            return;
        }
        const panLabel = (p) => p.type === 'gradientTray' ? `Gradient tray · ${p.gradientDye}`
            : p.type === 'dyeSquareTray' ? `Dye square tray · ${p.squareColorA} × ${p.squareColorB}`
            : p.type === 'adHoc' ? (p.adHocLabel || 'Ad hoc pan')
            : currentColorName(p, recipes, colorSketches);
        const skippedNote = skippedPans.length
            ? `\n\nSkipped — not marked dyed, so left out of Pipeline and inventory and dropped from this session:\n${skippedPans.map(p => `- ${panLabel(p)}`).join('\n')}`
            : '';

        const confirmMessage = `Finish session "${selectedSession.name}"?\n\nThis will:\n- Create batches in Pipeline for the ${dyedPans.length} dyed pan(s)\n- Deduct yarn, dye, acid, lids and zip ties for those pans\n- Remove this session from Dye Sessions${skippedNote}`;

        if (!(await confirmDialog({ title: 'Finish session', message: confirmMessage, confirmText: 'Finish' }))) return;

        setFinishing(true);

        const doneSession = { ...selectedSession, pans: dyedPans };
        const newBatches = buildSessionBatches(doneSession);
        if (!(await saveBatches([...batches, ...newBatches]))) {
            setFinishing(false);
            toast('Could not save the new batches to Pipeline, so nothing was deducted or archived. Please try again.', 'error');
            return;
        }

        // ---- Deduct consumed inventory: yarn + dye + acid ----
        const UNIT_G = { g: 1, oz: 28.3495, lb: 453.592, kg: 1000, ml: 1, L: 1000, tsp: 5, tbsp: 15 };
        const ML_PER = { ml: 1, L: 1000, oz: 29.5735, tsp: 5, tbsp: 15, g: 1 };

        const updatedInventory = inventory.map(item => ({ ...item })); // copies: edited below before saving
        let citricGrams = 0, vinegarMl = 0;
        const disposablesUsed = { lid: 0, zipTie: 0 };

        doneSession.pans.forEach(pan => {
            // --- Yarn ---
            if (pan.type === 'gradientTray') {
                const it = findYarnBaseItem(updatedInventory, pan.gradientYarnBase, pan.gradientHankSize);
                if (it) it.quantity = Math.max(0, parseFloat(it.quantity) - 10);
            } else if (pan.type === 'dyeSquareTray') {
                const it = findYarnBaseItem(updatedInventory, pan.gradientYarnBase, pan.gradientHankSize);
                if (it) it.quantity = Math.max(0, parseFloat(it.quantity) - 25);
            } else {
                (pan.yarns || []).forEach(y => {
                    const it = findYarnBaseItem(updatedInventory, y.base, y.hankSize);
                    if (it) it.quantity = Math.max(0, parseFloat(it.quantity) - (parseInt(y.quantity) || 0));
                });
            }

            // --- Dye powder (recipe grams; dyes are stocked in grams) ---
            const recipe = liveRecipe(pan, recipes); // live recipe wins over the copy embedded in the pan
            Object.entries(dyeGramsForPan(pan, recipe)).forEach(([nameLc, grams]) => {
                const dyeItem = findDyeItem(updatedInventory, nameLc);
                if (dyeItem) {
                    const curG = (parseFloat(dyeItem.quantity) || 0) * (UNIT_G[dyeItem.unit || 'g'] || 1);
                    dyeItem.quantity = Math.max(0, Number((curG - (grams as number)).toFixed(2)));
                    dyeItem.unit = 'g';
                }
            });

            // --- Acid (citric or vinegar, with deep-shade + padding) ---
            const acid = panAcidUsage(pan, settings, updatedInventory);
            if (acid.type === 'citric') citricGrams += acid.grams;
            else vinegarMl += acid.ml;

            // --- Disposables (lids, zip ties) ---
            const used = panDisposableCounts(pan, panSkeinCount(pan), settings);
            DISPOSABLE_ROLES.forEach(role => { disposablesUsed[role] += used[role]; });
        });

        // Deduct lids and zip ties (counted in units).
        DISPOSABLE_ROLES.forEach(role => {
            if (disposablesUsed[role] <= 0) return;
            const item = findDisposableItem(updatedInventory, settings, role);
            if (item) item.quantity = Math.max(0, (parseFloat(item.quantity) || 0) - disposablesUsed[role]);
        });

        // Deduct citric acid, keeping its own unit.
        if (citricGrams > 0) {
            const citric = findChemicalByRole(updatedInventory, settings, 'citric');
            if (citric) {
                const per = UNIT_G[citric.unit || 'g'] || 1;
                const curG = (parseFloat(citric.quantity) || 0) * per;
                citric.quantity = Math.max(0, Number(((curG - citricGrams) / per).toFixed(3)));
            }
        }
        // Deduct vinegar if it's tracked as a chemical.
        if (vinegarMl > 0) {
            const vinegar = findChemicalByRole(updatedInventory, settings, 'vinegar');
            if (vinegar) {
                const per = ML_PER[vinegar.unit || 'ml'] || 1;
                const curMl = (parseFloat(vinegar.quantity) || 0) * per;
                vinegar.quantity = Math.max(0, Number(((curMl - vinegarMl) / per).toFixed(3)));
            }
        }

        saveInventory(updatedInventory);

        // Archive session (don't delete it)
        const updatedSessions = dyeSessions.map(s =>
            // Undated drafts get the day they were finished as their date.
            // Skipped pans are dropped (noted in the session notes).
            s.id === selectedSession.id ? {
                ...s,
                archived: true,
                date: s.date || DateUtils.getTodayEST(),
                pans: dyedPans,
                notes: skippedPans.length
                    ? [s.notes, `Skipped (not dyed): ${skippedPans.map(panLabel).join(', ')}.`].filter(Boolean).join(' ')
                    : s.notes,
            } : s
        );
        saveDyeSessions(updatedSessions);

        // The finished session drops out of the Queue; the effect above moves on
        // to the next session.
        localStorage.removeItem('queue_done_' + selectedSession.id);
        localStorage.removeItem('queue_base_' + selectedSession.id);
        setStepPos(0);
        setFinishing(false);

        toast('Session finished! Batches added to Pipeline; yarn, dye, acid and disposables deducted. Add any more notes on its batches in Pipeline.', 'success');
    };

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap justify-between items-center gap-3">
                <h2 className="text-2xl font-bold text-gray-900">Queue - Current Dye Session</h2>
            </div>

            {upcomingSessions.length === 0 ? (
                <div className="bg-white rounded-lg card-shadow p-12 text-center">
                    <p className="text-xl text-gray-400 mb-4">📅</p>
                    <p className="text-gray-600 mb-2">No upcoming dye sessions planned</p>
                    <p className="text-sm text-gray-500">Go to Dye Sessions to plan your next session!</p>
                </div>
            ) : (
                <>
                    {/* Session Selector and Finish Button */}
                    <div className="bg-white rounded-lg card-shadow p-4">
                        <div className="flex flex-col sm:flex-row gap-3 sm:gap-4 sm:items-end">
                            <div className="flex-1 min-w-0">
                                <label className="block text-sm font-medium text-gray-700 mb-2">Active Session</label>
                                <select
                                    value={selectedSessionId}
                                    onChange={(e) => {
                                        setSelectedSessionId(e.target.value);
                                        setStepPos(0);
                                    }}
                                    className="w-full px-4 py-3 border rounded-lg focus:ring-2 focus:ring-teal-500 text-lg font-medium"
                                >
                                    {upcomingSessions.map(session => (
                                        <option key={session.id} value={session.id}>
                                            {session.archived ? '✓ ' : ''}{session.name} - {session.date ? DateUtils.formatDate(session.date) : 'no date yet'} ({session.pans.length} pans){session.needsReview && !session.archived ? ' — needs review' : ''}{session.archived ? ' — finished' : ''}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {needsPipeline ? (
                                <button
                                    onClick={sendToPipeline}
                                    disabled={finishing}
                                    className="bg-blue-600 text-white px-6 py-3 rounded-lg hover:bg-blue-700 font-medium whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    {finishing ? 'Sending…' : '📤 Send to Pipeline'}
                                </button>
                            ) : isFinished ? (
                                <div className="px-6 py-3 rounded-lg bg-teal-50 border-2 border-teal-300 text-teal-800 font-medium whitespace-nowrap">
                                    ✓ Finished
                                </div>
                            ) : (
                                <button
                                    onClick={finishSession}
                                    disabled={finishing}
                                    className="bg-blue-600 text-white px-6 py-3 rounded-lg hover:bg-blue-700 font-medium whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    {finishing ? 'Finishing…' : '🏁 Finish Session'}
                                </button>
                            )}
                        </div>
                        {needsPipeline ? (
                            <p className="text-sm text-amber-700 mt-2">
                                This session was finished but its batches never made it to Pipeline. Send them now — inventory won't be deducted again.
                            </p>
                        ) : isFinished && (
                            <p className="text-sm text-gray-500 mt-2">
                                This session is finished. Notes you add below save straight to its batches in Pipeline.
                            </p>
                        )}
                    </div>

                    {selectedSession && currentPan && (
                        <>
                            {/* Progress Bar */}
                            <div className="bg-white rounded-lg card-shadow p-4">
                                <div className="flex justify-between items-center mb-2">
                                    <span className="text-sm font-medium text-gray-700">
                                        Step {currentGroupPos + 1} of {panGroups.length}
                                        {currentGroup && currentGroup.indices.length > 1
                                            ? ` · Pans ${groupLabel(currentGroup)}`
                                            : ` · Pan ${currentPanIndex + 1}`}
                                    </span>
                                    <span className="text-sm text-gray-500">
                                        {completedPans.size} of {selectedSession.pans.length} pans dyed ({Math.round((completedPans.size / selectedSession.pans.length) * 100)}%)
                                    </span>
                                </div>
                                <div className="w-full bg-gray-200 rounded-full h-3">
                                    <div
                                        className="bg-teal-600 h-3 rounded-full transition-all"
                                        style={{ width: `${(completedPans.size / selectedSession.pans.length) * 100}%` }}
                                    />
                                </div>
                            </div>

                            {/* Current Pan/Tray Details */}
                            <div className="queue-pan-card bg-gradient-to-br from-teal-50 to-blue-50 rounded-lg card-shadow p-6 border-2 border-teal-300">
                                {currentPan.type === 'gradientTray' ? (
                                    // Gradient Tray Display — all 10 cups with their dye amounts on
                                    // one screen, buttons and notes right under (no scrolling on dye day).
                                    (() => {
                                        const dyeColor = findDyeItem(inventory, currentPan.gradientDye)?.color || '#0d9488';
                                        const hank = parseFloat(currentPan.gradientHankSize) || 0;
                                        const depths = (currentPan.depths || []).map(d => parseFloat(d) || 0);
                                        const maxDepth = Math.max(...depths, 0) || 1;
                                        // 1% stock solution: (hank g × depth%) ÷ 100 g of powder = hank × depth ml.
                                        const mlFor = (d) => hank * d;
                                        const fmt = (n) => String(Math.round(n * 100) / 100);
                                        const totalMl = depths.reduce((s, d) => s + mlFor(d), 0);
                                        // Hex alpha so each cup's swatch deepens with its depth.
                                        const alpha = (d) => Math.round(255 * Math.max(0.1, Math.sqrt(d / maxDepth))).toString(16).padStart(2, '0');
                                        return (
                                            <>
                                                <div className="mb-3">
                                                    <h3 className="text-2xl font-bold text-gray-900 leading-tight">
                                                        🎨 Gradient Tray - {currentPan.gradientDye}
                                                    </h3>
                                                    <p className="text-teal-700 font-medium">
                                                        Tray #{currentPanIndex + 1} • {depths.length} cups • {depths.length}× {currentPan.gradientYarnBase} ({currentPan.gradientHankSize}g each)
                                                    </p>
                                                </div>

                                                <div className="bg-white rounded-lg p-3">
                                                    <div className="flex flex-wrap justify-between items-baseline gap-x-3 mb-2">
                                                        <h4 className="font-semibold text-gray-900">Dye per cup <span className="text-sm font-normal text-gray-500">(ml of 1% stock, one {currentPan.gradientHankSize}g skein each)</span></h4>
                                                        <span className="text-sm text-gray-600">Total: <span className="font-semibold text-blue-700">{fmt(totalMl)}ml</span></span>
                                                    </div>
                                                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                                                        {depths.map((d, i) => (
                                                            <div key={i} className="rounded-lg border border-gray-200 overflow-hidden">
                                                                <div className="h-6" style={{ background: `${dyeColor}${alpha(d)}` }} />
                                                                <div className="px-2 py-1.5 text-center">
                                                                    <div className="text-xs text-gray-500">Cup {i + 1} · {String(Math.round(d * 10000) / 10000)}%</div>
                                                                    <div className="text-xl font-bold text-blue-700 leading-tight">{fmt(mlFor(d))}ml</div>
                                                                </div>
                                                            </div>
                                                        ))}
                                                    </div>
                                                </div>

                                                <div className="mt-4">
                                                    {panNav()}
                                                </div>
                                                {notesBox([currentPanIndex])}
                                            </>
                                        );
                                    })()
                                ) : currentPan.type === 'dyeSquareTray' ? (
                                    // Dye Square Tray Display
                                    <>
                                        <div className="mb-4">
                                            <div className="flex gap-4 items-start">
                                                <div 
                                                    className="w-32 h-32 rounded-lg border-2 flex items-center justify-center flex-shrink-0"
                                                    style={{
                                                        background: `linear-gradient(135deg, ${(() => {
                                                            const dye = findDyeItem(inventory, currentPan.squareColorA);
                                                            return dye?.color || '#3b82f6';
                                                        })()}80, ${(() => {
                                                            const dye = findDyeItem(inventory, currentPan.squareColorB);
                                                            return dye?.color || '#ef4444';
                                                        })()}80)`
                                                    }}
                                                >
                                                    <span className="text-5xl">🔲</span>
                                                </div>
                                                <div className="flex-1">
                                                    <h3 className="text-2xl font-bold text-gray-900 mb-1">
                                                        🔲 Dye Square - {currentPan.squareColorA} × {currentPan.squareColorB}
                                                    </h3>
                                                    <p className="text-teal-700 font-medium mb-2">
                                                        Tray #{currentPanIndex + 1} • 25 squares • {currentPan.gradientYarnBase} ({currentPan.gradientHankSize}g)
                                                    </p>
                                                    <p className="text-sm text-gray-600">
                                                        Each color at: 1.25, 2.5, 5, 7.5, 10 mL
                                                    </p>
                                                </div>
                                            </div>
                                        </div>

                                        {panNav()}
                                        {notesBox([currentPanIndex])}
                                    </>
                                ) : currentPan.type === 'adHoc' ? (
                                    // Ad Hoc Pan Display - editable everything
                                    (() => {
                                        const updateAdHocPan = (changes) => {
                                            const updatedSessions = dyeSessions.map(session => {
                                                if (session.id === selectedSession.id) {
                                                    return {
                                                        ...session,
                                                        pans: session.pans.map((pan, idx) =>
                                                            idx === currentPanIndex
                                                                ? { ...pan, ...changes }
                                                                : pan
                                                        )
                                                    };
                                                }
                                                return session;
                                            });
                                            saveDyeSessions(updatedSessions);
                                        };
                                        const adHocYarns = currentPan.yarns || [];
                                        return (
                                            <>
                                                <div className="mb-4">
                                                    <div className="flex gap-4 items-start">
                                                        <div className="w-32 h-32 rounded-lg border-2 border-amber-400 bg-amber-100 flex items-center justify-center flex-shrink-0">
                                                            <span className="text-5xl">🎲</span>
                                                        </div>
                                                        <div className="flex-1">
                                                            <h3 className="text-2xl font-bold text-gray-900 mb-1">
                                                                🎲 {currentPan.adHocLabel || 'Ad Hoc Experiment'}
                                                            </h3>
                                                            <p className="text-amber-700 font-medium mb-2">
                                                                Pan #{currentPanIndex + 1} • Vibe dye mode
                                                            </p>
                                                        </div>
                                                    </div>
                                                </div>

                                                {/* Editable Working Label */}
                                                <div className="bg-white border-2 border-amber-200 rounded-lg p-4 mb-4">
                                                    <label className="block text-sm font-semibold text-gray-900 mb-2">Working Label / Colorway Name</label>
                                                    <input
                                                        type="text"
                                                        value={currentPan.adHocLabel || ''}
                                                        onChange={(e) => updateAdHocPan({ adHocLabel: e.target.value })}
                                                        className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-amber-500"
                                                        placeholder="Name this experiment..."
                                                    />
                                                </div>

                                                {/* Editable Yarns Used */}
                                                <div className="bg-white border-2 border-amber-200 rounded-lg p-4 mb-4">
                                                    <div className="flex justify-between items-center mb-2">
                                                        <label className="text-sm font-semibold text-gray-900">Yarns Used</label>
                                                        <button
                                                            type="button"
                                                            onClick={() => updateAdHocPan({
                                                                yarns: [...adHocYarns, { base: '', hankSize: '', quantity: 1 }]
                                                            })}
                                                            className="text-xs text-amber-700 hover:text-amber-900 font-medium"
                                                        >
                                                            + Add Yarn
                                                        </button>
                                                    </div>
                                                    {adHocYarns.length === 0 ? (
                                                        <p className="text-sm text-gray-500 italic">No yarns logged yet. Add what you actually used so inventory deducts correctly.</p>
                                                    ) : (
                                                        <div className="space-y-2">
                                                            {adHocYarns.map((yarn, idx) => (
                                                                <div key={idx} className="flex gap-2 items-center">
                                                                    <select
                                                                        value={yarn.base || ''}
                                                                        onChange={(e) => {
                                                                            const newYarns = [...adHocYarns];
                                                                            newYarns[idx] = { ...newYarns[idx], base: e.target.value, hankSize: '' };
                                                                            updateAdHocPan({ yarns: newYarns });
                                                                        }}
                                                                        className="flex-1 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-amber-500 bg-white"
                                                                    >
                                                                        <option value="">Yarn base...</option>
                                                                        {Object.keys(yarnBases).sort((a, b) => a.localeCompare(b)).map(baseName => (
                                                                            <option key={baseName} value={baseName}>{baseName}</option>
                                                                        ))}
                                                                    </select>
                                                                    <select
                                                                        value={yarn.hankSize || ''}
                                                                        onChange={(e) => {
                                                                            const newYarns = [...adHocYarns];
                                                                            newYarns[idx] = { ...newYarns[idx], hankSize: e.target.value };
                                                                            updateAdHocPan({ yarns: newYarns });
                                                                        }}
                                                                        disabled={!yarn.base}
                                                                        className="w-32 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-amber-500 bg-white disabled:bg-gray-100"
                                                                    >
                                                                        <option value="">Size...</option>
                                                                        {yarn.base && getAvailableHankSizes(yarn.base).map(size => (
                                                                            <option key={size} value={size}>{size}g</option>
                                                                        ))}
                                                                    </select>
                                                                    <input
                                                                        type="number"
                                                                        min="1"
                                                                        value={yarn.quantity || 1}
                                                                        onChange={(e) => {
                                                                            const newYarns = [...adHocYarns];
                                                                            newYarns[idx] = { ...newYarns[idx], quantity: e.target.value };
                                                                            updateAdHocPan({ yarns: newYarns });
                                                                        }}
                                                                        className="w-16 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-amber-500"
                                                                        placeholder="Qty"
                                                                    />
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => {
                                                                            const newYarns = adHocYarns.filter((_, i) => i !== idx);
                                                                            updateAdHocPan({ yarns: newYarns });
                                                                        }}
                                                                        className="px-3 py-2 text-red-600 hover:bg-red-50 rounded-lg"
                                                                    >
                                                                        ✕
                                                                    </button>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>

                                                {panNav()}
                                                {notesBox([currentPanIndex])}
                                            </>
                                        );
                                    })()
                                ) : (
                                    // Regular Pan Display
                                    <>
                                {phase !== 'all' && (
                                    <div className={`mb-4 rounded-lg px-4 py-3 border-2 ${phase === 'base' ? 'bg-blue-50 border-blue-300 text-blue-900' : 'bg-fuchsia-50 border-fuchsia-300 text-fuchsia-900'}`}>
                                        {phase === 'base' ? (
                                            <>
                                                <div className="font-bold text-lg">Step A · Base bath</div>
                                                <div className="text-sm">Dye the base and let it drain. The speckle powder is step {groupLabel(panGroups.find(g => g.phase === 'speckle' && g.indices[0] === currentGroup.indices[0]) || currentGroup).replace(/A$/, 'B')}, at the end of the queue.</div>
                                            </>
                                        ) : (
                                            <>
                                                <div className="font-bold text-lg">Step B · Speckles</div>
                                                <div className="text-sm">
                                                    {baseDoneAt(currentGroup.indices)
                                                        ? <>Base went in at {baseDoneAt(currentGroup.indices)}. Add the dry powder to the drained yarn.</>
                                                        : <>Base not marked done yet (step {groupLabel(currentGroup).replace(/B$/, 'A')}). Add the dry powder to the drained yarn.</>}
                                                </div>
                                            </>
                                        )}
                                    </div>
                                )}
                                {/* Dye-day layout: on a tablet the photos + yarns sit beside the
                                    scaled dye amounts, with the big buttons and notes right under
                                    them, so one screen holds everything (no scrolling with wet gloves).
                                    On a phone the two columns stack. */}
                                <div className="mb-3">
                                    <h3 className="text-2xl font-bold text-gray-900 leading-tight">
                                        {phase === 'speckle' ? '✨' : '🎨'} {currentColorName(currentPan, recipes, colorSketches)}
                                    </h3>
                                    <p className="text-teal-700 font-medium">
                                        {isMultiPan
                                            ? `Pans ${groupLabel(currentGroup)} — same color, side by side • ${groupPans.map(p => `${p.totalWeight}g`).join(' + ')}`
                                            : `Pan #${currentPanIndex + 1} • ${currentPan.totalWeight}g total`}
                                        {currentRecipe?.colorType && (
                                            <span className="text-sm text-gray-700 font-normal"> · <span className="capitalize">{currentRecipe.colorType}</span></span>
                                        )}
                                    </p>
                                </div>

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
                                    {/* Left: photos + what goes in the pan(s) */}
                                    <div className="min-w-0">
                                        {/* Every photo, starting with the dye-day pick (Dry Skeins on this pan's base + size, ...) */}
                                        <PanPhotos
                                            compact
                                            photos={dyePhotosFirst(
                                                photosOf(panSource(currentPan, recipes, colorSketches)),
                                                [...(currentPan.yarns || []), ...(currentPan.kitYarns || [])],
                                                b => canonicalYarnRef(b, _yarnCatalog),
                                            )}
                                            alt={currentColorName(currentPan, recipes, colorSketches)}
                                        />
                                        {/* Only recipes have labeled photos (Color Lab sketches have one) */}
                                        {currentPan.type !== 'colorLab' && currentPan.recipeId && currentRecipe && (
                                            <MissingPhotos missing={missingPhotos(
                                                photosOf(currentRecipe), settings, 'dyeDay', {
                                                    yarns: currentPan.yarns || [],
                                                    canonical: b => canonicalYarnRef(b, _yarnCatalog),
                                                    colorType: currentRecipe.colorType,
                                                },
                                            )} />
                                        )}

                                        {/* Yarns in Pan(s) */}
                                        <div className="bg-white rounded-lg p-3">
                                            <h4 className="font-semibold text-gray-900 mb-2">{isMultiPan ? 'Yarns in These Pans' : 'Yarns in This Pan'}</h4>
                                            <div className="space-y-2">
                                                {groupPans.map((p, gi) => (
                                                    <div key={gi}>
                                                        {isMultiPan && (
                                                            <div className="text-sm font-semibold text-gray-600 mb-1">
                                                                Pan #{groupIndices[gi] + 1} • {p.totalWeight}g
                                                            </div>
                                                        )}
                                                        <div className="space-y-1">
                                                            {(p.yarns || []).map((yarn, idx) => (
                                                                <div key={idx} className="flex justify-between items-center gap-2 px-3 py-2 bg-teal-50 rounded border-l-4 border-teal-500">
                                                                    <span className="font-medium">
                                                                        {yarn.quantity}x {yarn.base} ({yarn.hankSize}g)
                                                                    </span>
                                                                    <span className="text-teal-700 font-semibold whitespace-nowrap">
                                                                        {yarn.quantity * parseFloat(yarn.hankSize)}g
                                                                    </span>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    </div>

                                    {/* Right: the scaled dye amounts — the thing you read most while dyeing */}
                                    <div className="min-w-0">
                                        {(currentRecipe || currentColorSketch) ? (
                                            <div className="bg-white rounded-lg p-3">
                                                <h4 className="font-semibold text-gray-900 mb-2">
                                                    {currentColorSketch
                                                        ? <>🧪 Color Lab: {currentColorSketch.colorId}{currentColorSketch.customName ? ' - ' + currentColorSketch.customName : ''}</>
                                                        : <>Recipe: {currentRecipe.name}</>}
                                                    {phase === 'base' && <span className="text-blue-700"> — base dyes only</span>}
                                                    {phase === 'speckle' && <span className="text-fuchsia-700"> — speckle powder only</span>}
                                                </h4>
                                                {!isMultiPan ? (
                                                    <>
                                                        <p className="text-sm text-gray-500 mb-2">
                                                            Scaled from {currentColorSketch ? currentColorSketch.yarnWeight : currentRecipe.yarnWeight}g to {currentPan.totalWeight}g
                                                        </p>
                                                        <ScaledAmounts recipe={currentRecipe} colorSketch={currentColorSketch} weight={currentPan.totalWeight} part={phase === 'all' ? null : phase} />
                                                    </>
                                                ) : uniformWeight != null ? (
                                                    <>
                                                        <p className="text-sm text-amber-700 font-medium mb-2">
                                                            ⚠️ Mix this for EACH pan separately — {groupPans.length} pans, {uniformWeight}g each.
                                                        </p>
                                                        <ScaledAmounts recipe={currentRecipe} colorSketch={currentColorSketch} weight={uniformWeight} part={phase === 'all' ? null : phase} />
                                                    </>
                                                ) : (
                                                    <div className="space-y-3">
                                                        <p className="text-sm text-amber-700 font-medium">
                                                            ⚠️ Dye each pan separately — amounts differ by weight:
                                                        </p>
                                                        {groupPans.map((p, gi) => (
                                                            <div key={gi}>
                                                                <div className="font-semibold text-gray-700 mb-1">
                                                                    Pan #{groupIndices[gi] + 1} — {p.totalWeight}g
                                                                </div>
                                                                <ScaledAmounts recipe={currentRecipe} colorSketch={currentColorSketch} weight={parseFloat(p.totalWeight) || 0} part={phase === 'all' ? null : phase} />
                                                            </div>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        ) : (
                                            <div className="bg-yellow-50 border-l-4 border-yellow-500 p-4 rounded">
                                                <p className="text-yellow-800">
                                                    ⚠️ No recipe linked to this pan. Ingredients need to be calculated manually.
                                                </p>
                                            </div>
                                        )}
                                    </div>
                                </div>

                                <div className="mt-4">
                                    {panNav()}
                                </div>

                                {notesBox(groupIndices)}

                                {/* Instructions */}
                                {currentRecipe?.instructions && (
                                    <div className="bg-white rounded-lg p-4 mt-4 mb-4">
                                        <h4 className="font-semibold text-gray-900 mb-2">Instructions:</h4>
                                        <p className="text-gray-700 whitespace-pre-line">{currentRecipe.instructions}</p>
                                    </div>
                                )}

                                </>
                                )}

                            </div>

                            {/* Upcoming Steps Preview — color, weight and yarns for each */}
                            {!isFinished && currentGroupPos < panGroups.length - 1 && (
                                <div className="bg-white rounded-lg card-shadow p-4">
                                    <h4 className="font-semibold text-gray-700 mb-3">Coming Up Next:</h4>
                                    <div className="space-y-2">
                                        {panGroups.slice(currentGroupPos + 1, currentGroupPos + 4).map((g, gi) => {
                                            const gp = g.indices.map(i => selectedSession.pans[i]);
                                            const wt = gp.reduce((s, p) => s + panWeight(p), 0);
                                            const photo = panPhoto(gp[0]);
                                            const swatch = panSwatch(gp[0]);
                                            return (
                                                <div key={gi} className="p-3 bg-gray-50 rounded border flex gap-3">
                                                    {photo ? (
                                                        <img
                                                            src={photo}
                                                            alt={panTitle(gp[0])}
                                                            className="w-12 h-12 rounded object-cover border border-gray-200 flex-shrink-0"
                                                            onError={(e) => (e.currentTarget as HTMLImageElement).style.display = 'none'}
                                                        />
                                                    ) : (
                                                        <div
                                                            className="w-12 h-12 rounded border border-gray-200 flex-shrink-0 flex items-center justify-center text-xl"
                                                            style={swatch ? { background: swatch } : undefined}
                                                        >
                                                            {!swatch && panEmoji(gp[0])}
                                                        </div>
                                                    )}
                                                    <div className="flex-1 min-w-0">
                                                        <div className="flex justify-between items-start gap-2">
                                                            <span className="font-medium text-gray-900">
                                                                {g.indices.length > 1 ? `Pans ${groupLabel(g)}` : `Pan #${groupLabel(g)}`}: {g.phase === 'speckle' ? '✨ ' : ''}{panTitle(gp[0])}{g.phase === 'base' ? ' — base' : g.phase === 'speckle' ? ' — speckles' : ''}
                                                            </span>
                                                            <span className="text-sm text-gray-500 whitespace-nowrap">{wt}g</span>
                                                        </div>
                                                        {gp.map((p, pi) => {
                                                            const summary = yarnSummary(p);
                                                            return summary ? (
                                                                <div key={pi} className="text-xs text-gray-600 mt-1">
                                                                    {g.indices.length > 1 ? `Pan #${g.indices[pi] + 1}: ` : ''}{summary}
                                                                </div>
                                                            ) : null;
                                                        })}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            )}
                        </>
                    )}
                </>
            )}
        </div>
    );
}

// Inventory Component
