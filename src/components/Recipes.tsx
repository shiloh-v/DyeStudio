import React, { useState, useRef, useEffect, useMemo } from 'react';
import { readImageFiles, appendPhotos, PHOTO_ACCEPT, usePhotoDrop, PhotoDropHint, dropZoneClass } from '../lib/photoDrop';
import { useFormGuard } from '../lib/useFormGuard';
import { confirmDialog } from '../lib/dialog';
import { unitList } from '../lib/units';
import { recipeDyeCost } from '../lib/dyeCost';
import type { Recipe } from '../types';
import { demandSummary } from '../lib/demandSummary';
import { byColorway, comboLabel, type Suggestion } from '../lib/demand';
import { aliasesAfterRename } from '../lib/recipeMatch';
import { supabase } from '../lib/supabase';
import { toast } from '../lib/toast';
import { RecipeHistory } from './RecipeHistory';
import { photoLabelNames, isPerBase, isPerSize, coverPhotoIndex } from '../lib/photoLabels';
import { sizeLabel } from '../lib/sizes';
import { wallSampleBases, hasWallSample, missingWallSamples, withWallSample } from '../lib/wallSamples';

export function Recipes({ recipes, saveRecipes, settings, inventory, sales = [], batches = [], kits = [], dyeSessions = [], gradients = [] }) {
    // Shopify sales per colorway (window set on Plan / Sales) for card badges + sorting.
    const demand = useMemo(() => {
        const D = demandSummary({ sales, batches, recipes, kits, settings, inventory, dyeSessions, gradients });
        if (!D.lines.length) return null;
        const recent = byColorway(D.inWindow);
        const rank = new Map(recent.map((a, i) => [a.colorway, i + 1]));
        const recentUnits = new Map(recent.map((a) => [a.colorway, a.units]));
        const allTime = new Map(byColorway(D.units).map((a) => [a.colorway, a.units]));
        // Dye-next rows per colorway, one per base + size (already most urgent first).
        const low = new Map<string, Suggestion[]>();
        D.suggestions.forEach((s) => low.set(s.colorway!, [...(low.get(s.colorway!) || []), s]));
        return { label: D.win.label.toLowerCase(), rank, recentUnits, allTime, low };
    }, [sales, batches, recipes, kits, settings, inventory, dyeSessions, gradients]);
    const [showForm, setShowForm] = useState(false);
    const [editingId, setEditingId] = useState(null);
    const [searchTerm, setSearchTerm] = useState('');
    const [filterColorType, setFilterColorType] = useState('all');
    const [missingWallOnly, setMissingWallOnly] = useState(false);
    const wallBases = wallSampleBases(settings);
    const [sortBy, setSortBy] = useState('name');
    const fileInputRef = React.useRef(null);
    const cameraInputRef = React.useRef(null);
    const [formData, setFormData] = useState<Partial<Recipe>>({
        recipeId: '',
        name: '',
        yarnWeight: '',
        colorType: 'tonal',
        ingredients: [{ name: '', amount: '', unit: 'ml' }],
        // Variegated specific fields
        colorSolutions: [{ 
            name: '', 
            dyes: [{ name: '', amount: '', unit: 'g' }], 
            targetMl: '' 
        }],
        totalMl: '2400',
        stockSolutionPercent: '1',
        instructions: '',
        photos: [],
        notes: '',
        created: new Date().toISOString()
    });

    // Photo types come from Settings → Recipe Photo Types.
    // Types limited to another color type (e.g. speckled-only) are left out.
    const PHOTO_LABELS = photoLabelNames(settings, formData.colorType);
    // Bases for per-base photos (e.g. Dry Skeins on each base), by your own names.
    const PHOTO_BASES = (settings?.yarnBases || []).map(b => b.myName).filter(Boolean).sort();
    // Skein sizes (grams) for per base + size photos: that base's sizes in Yarn
    // Bases, plus your Size Mappings.
    const photoSizes = (base?: string): number[] => {
        const entry = (settings?.yarnBases || []).find(b => b.myName === base);
        const fromBase = entry && (entry.weightUnit || 'g') === 'g' ? (entry.sizes || []).map(z => parseFloat(z.amount)) : [];
        const mapped = (settings?.sizeMappings || []).map(m => parseFloat(m.grams));
        return [...new Set([...fromBase, ...mapped].filter(g => g > 0))].sort((a, b) => b - a);
    };

    // Get list of dyes from inventory
    const availableDyes = inventory
        .filter(item => item.category === 'dye')
        .map(item => item.name)
        .sort();

    // Generate next Recipe ID based on colorType
    const generateRecipeId = (colorType) => {
        const prefix = colorType === 'tonal' ? 'R-T' : colorType === 'variegated' ? 'R-V' : 'R-S';
        const existingIds = recipes
            .filter(r => r.recipeId?.startsWith(prefix))
            .map(r => {
                const num = r.recipeId?.substring(prefix.length);
                return num ? parseInt(num) : 0;
            })
            .filter(n => !isNaN(n));
        
        const nextNum = existingIds.length > 0 ? Math.max(...existingIds) + 1 : 1;
        return `${prefix}${String(nextNum).padStart(3, '0')}`;
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        // "Also called" text → aliases; a rename adds the old name automatically
        // so Shopify sales, stock and kits under the old name keep matching.
        const { _aliasText, ...data } = formData as any;
        const typed = String(_aliasText ?? (data.aliases || []).join(', ')).split(',').map((a) => a.trim()).filter(Boolean);
        const old = editingId ? recipes.find(r => r.id === editingId) : null;
        const record = { ...data, aliases: aliasesAfterRename(old?.name, data.name, typed), retired: !!data.retired };
        if ((record.aliases.length || record.retired) && !(await recipeColumnsReady())) {
            toast('Heads up: run sql/recipes-aliases-retired.sql in Supabase so old names and "Retired" are saved.', 'info', 9000);
        }
        if (old && old.name !== data.name && old.name) {
            toast(`Renamed — "${old.name}" is kept as an old name, so past Shopify sales and kits still match.`, 'success', 6000);
        }
        if (editingId) {
            saveRecipes(recipes.map(r => r.id === editingId ? { ...record, id: editingId } : r));
        } else {
            // Generate recipeId for new recipe
            const recipeId = generateRecipeId(formData.colorType);
            saveRecipes([...recipes, { ...record, recipeId, id: Date.now() }]);
        }
        resetForm();
    };

    // Mark a color's wall mini on a base as hung (or take it off). The column
    // comes from sql/recipes-wall-samples.sql.
    const toggleWallSample = async (recipe, base) => {
        const on = !hasWallSample(recipe, base, settings);
        const { error } = await supabase.from('recipes').select('wallSamples').limit(1);
        if (error) {
            toast('Run sql/recipes-wall-samples.sql in Supabase first, so wall samples are saved.', 'error', 9000);
            return;
        }
        saveRecipes(recipes.map(r => r.id === recipe.id ? withWallSample(r, base, on, settings) : r));
    };

    // The aliases/retired columns come from sql/recipes-aliases-retired.sql.
    const recipeColumnsReady = async () => {
        const { error } = await supabase.from('recipes').select('aliases,retired').limit(1);
        return !error;
    };

    const guard = useFormGuard();
    useEffect(() => { if (showForm) guard.markPristine(formData); }, [showForm]);

    const resetForm = () => {
        setFormData({
            recipeId: '',
            name: '',
            yarnWeight: '',
            colorType: 'tonal',
            ingredients: [{ name: '', amount: '', unit: 'ml' }],
            colorSolutions: [{ 
                name: '', 
                dyes: [{ name: '', amount: '', unit: 'g' }], 
                targetMl: '' 
            }],
            totalMl: '2400',
            stockSolutionPercent: '1',
            instructions: '',
            photo: '',
            photos: [],
            notes: '',
            created: new Date().toISOString()
        });
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }
        setShowForm(false);
        setEditingId(null);
    };

    const closeForm = () => { if (guard.canClose(formData)) resetForm(); };

    const editRecipe = (recipe) => {
        // Deep copy: the form edits ingredient/solution rows in place, and a
        // shallow copy would change the saved recipe too (visible after Cancel,
        // and written by the next unrelated save).
        let recipeData = structuredClone(recipe);
        // Convert legacy single photo to photos array
        if (!recipeData.photos || !Array.isArray(recipeData.photos)) {
            recipeData.photos = [];
            if (recipeData.photo) {
                recipeData.photos = [{ id: Date.now(), data: recipeData.photo, label: 'Photo' }];
            }
        }
        setFormData(recipeData);
        setEditingId(recipe.id);
        setShowForm(true);
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }
    };

    const deleteRecipe = async (id) => {
        if (await confirmDialog({ message: 'Delete this recipe?', confirmText: 'Delete', danger: true })) {
            saveRecipes(recipes.filter(r => r.id !== id));
        }
    };

    const addIngredient = () => {
        setFormData({
            ...formData,
            ingredients: [...formData.ingredients, { name: '', amount: '', unit: 'ml' }]
        });
    };

    const updateIngredient = (index, field, value) => {
        const newIngredients = [...formData.ingredients];
        newIngredients[index][field] = value;
        setFormData({ ...formData, ingredients: newIngredients });
    };

    const removeIngredient = (index) => {
        setFormData({
            ...formData,
            ingredients: formData.ingredients.filter((_, i) => i !== index)
        });
    };

    const addPhotoFiles = async (files: FileList | null) => {
        const dataUrls = await readImageFiles(files);
        if (dataUrls.length === 0) return;
        setFormData(prev => {
            const labels = photoLabelNames(settings, prev.colorType);
            return appendPhotos(prev, dataUrls, i => labels[i] || 'Photo');
        });
    };

    const handlePhotoUpload = (e) => {
        addPhotoFiles(e.target.files);
        // Reset whichever input fired so the same file/photo can be re-selected
        e.target.value = '';
    };

    const { isDragging: isDraggingPhoto, dropProps: photoDropProps } = usePhotoDrop(showForm, addPhotoFiles);

    const removePhoto = (photoId) => {
        const updatedPhotos = (formData.photos || []).filter(p => p.id !== photoId);
        setFormData({ ...formData, photos: updatedPhotos, photo: updatedPhotos.length > 0 ? updatedPhotos[0].data : '' });
    };

    const updatePhotoLabel = (photoId, newLabel) => {
        const updatedPhotos = (formData.photos || []).map(p => 
            p.id === photoId ? { ...p, label: newLabel } : p
        );
        setFormData({ ...formData, photos: updatedPhotos });
    };

    const updatePhotoBase = (photoId, base) => {
        const updatedPhotos = (formData.photos || []).map(p =>
            p.id === photoId ? { ...p, base: base || undefined } : p
        );
        setFormData({ ...formData, photos: updatedPhotos });
    };

    const updatePhotoSize = (photoId, size) => {
        const updatedPhotos = (formData.photos || []).map(p =>
            p.id === photoId ? { ...p, size: size ? parseFloat(size) : undefined } : p
        );
        setFormData({ ...formData, photos: updatedPhotos });
    };

    const movePhoto = (index, direction) => {
        const photos = [...(formData.photos || [])];
        const newIndex = index + direction;
        if (newIndex < 0 || newIndex >= photos.length) return;
        [photos[index], photos[newIndex]] = [photos[newIndex], photos[index]];
        setFormData({ ...formData, photos, photo: photos.length > 0 ? photos[0].data : '' });
    };

    const filteredRecipes = recipes
        .filter(r => r.name.toLowerCase().includes(searchTerm.toLowerCase()))
        .filter(r => filterColorType === 'all' || r.colorType === filterColorType)
        .filter(r => !missingWallOnly || missingWallSamples(r, settings).length > 0)
        .sort((a, b) => {
            if (sortBy === 'name') {
                return a.name.localeCompare(b.name);
            } else if (sortBy === 'colorType') {
                return a.colorType.localeCompare(b.colorType);
            } else if (sortBy === 'sales' && demand) {
                return Number(!!a.retired) - Number(!!b.retired)
                    || (demand.recentUnits.get(b.name) || 0) - (demand.recentUnits.get(a.name) || 0)
                    || (demand.allTime.get(b.name) || 0) - (demand.allTime.get(a.name) || 0)
                    || a.name.localeCompare(b.name);
            }
            return 0;
        });

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap justify-between items-center gap-3">
                <div>
                    <h2 className="text-2xl font-bold text-gray-900">Dye Recipes</h2>
                    <p className="text-sm text-gray-600 mt-1">{recipes.length} recipe{recipes.length !== 1 ? 's' : ''} total</p>
                </div>
                <button
                    onClick={() => showForm ? closeForm() : setShowForm(true)}
                    className="bg-teal-600 text-white px-4 sm:px-6 py-2 rounded-lg hover:bg-teal-700 transition-colors font-medium whitespace-nowrap"
                >
                    {showForm ? '✕ Cancel' : '+ New Recipe'}
                </button>
            </div>

            {/* Search */}
            <input
                type="text"
                placeholder="🔍 Search recipes..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full px-4 py-3 border rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-transparent"
            />

            {/* Filter and Sort */}
            <div className="grid md:grid-cols-2 gap-4">
                <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Filter by Color Type</label>
                    <select
                        value={filterColorType}
                        onChange={(e) => setFilterColorType(e.target.value)}
                        className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                    >
                        <option value="all">All Color Types</option>
                        {[...(settings.colorTypes || ['tonal', 'variegated', 'speckled'])]
                            .sort((a, b) => a.localeCompare(b))
                            .map(type => (
                            <option key={type} value={type} className="capitalize">{type}</option>
                        ))}
                    </select>
                </div>
                <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Sort by</label>
                    <select
                        value={sortBy}
                        onChange={(e) => setSortBy(e.target.value)}
                        className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                    >
                        <option value="name">Colorway Name</option>
                        <option value="colorType">Color Type</option>
                        {demand && <option value="sales">Best selling (Shopify)</option>}
                    </select>
                </div>
            </div>
            {wallBases.length > 0 && (() => {
                const missing = recipes.filter(r => missingWallSamples(r, settings).length > 0).length;
                return (
                    <label className="flex items-center gap-2 text-sm text-gray-700 -mt-2">
                        <input type="checkbox" checked={missingWallOnly} onChange={(e) => setMissingWallOnly(e.target.checked)} />
                        Only colors missing a wall sample ({missing})
                    </label>
                );
            })()}

            {/* Form */}
            {showForm && (
                <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" onClick={closeForm}>
                <div className="bg-white rounded-lg card-shadow p-6 max-w-3xl w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
                    <div className="flex justify-between items-center mb-4">
                        <h3 className="text-xl font-semibold">{editingId ? 'Edit Recipe' : 'New Recipe'}</h3>
                        <button type="button" onClick={closeForm} className="text-gray-400 hover:text-gray-600 text-2xl leading-none bg-transparent">✕</button>
                    </div>
                    <form onSubmit={handleSubmit} className="space-y-4">
                        <div className="grid md:grid-cols-2 gap-4">
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Colorway Name *</label>
                                <input
                                    type="text"
                                    required
                                    value={formData.name}
                                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                    placeholder="e.g., Deep Ocean Blue"
                                />
                                <label className="block text-xs font-medium text-gray-600 mt-2 mb-1">Also called (old names)</label>
                                <input
                                    type="text"
                                    value={(formData as any)._aliasText ?? (formData.aliases || []).join(', ')}
                                    onChange={(e) => setFormData({ ...formData, _aliasText: e.target.value } as any)}
                                    className="w-full px-3 py-1.5 border rounded-lg text-sm focus:ring-2 focus:ring-teal-500"
                                    placeholder="Added automatically when you rename"
                                />
                                <label className="flex items-center gap-2 text-sm text-gray-700 mt-2">
                                    <input type="checkbox" checked={!!formData.retired} onChange={(e) => setFormData({ ...formData, retired: e.target.checked })} />
                                    Retired <span className="text-xs text-gray-500">(keeps sales history; never planned)</span>
                                </label>
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Yarn Weight (grams) *</label>
                                <input
                                    type="number"
                                    step="0.1"
                                    required
                                    value={formData.yarnWeight}
                                    onChange={(e) => setFormData({ ...formData, yarnWeight: e.target.value })}
                                    className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                    placeholder="e.g., 100"
                                />
                            </div>
                        </div>

                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">Color Type *</label>
                            <select
                                required
                                value={formData.colorType}
                                onChange={(e) => setFormData({ ...formData, colorType: e.target.value })}
                                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                            >
                                {[...(settings.colorTypes || ['tonal', 'variegated', 'speckled'])]
                                    .sort((a, b) => a.localeCompare(b))
                                    .map(type => (
                                    <option key={type} value={type} className="capitalize">{type}</option>
                                ))}
                            </select>
                        </div>

                        {/* Tonal/Speckled Ingredients */}
                        {formData.colorType !== 'variegated' && (
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-2">Ingredients</label>
                                {formData.ingredients.map((ing, idx) => (
                                    <div key={idx} className="flex gap-2 mb-2">
                                        <div className="flex-1">
                                            <input
                                                type="text"
                                                placeholder="Dye/ingredient name"
                                                value={ing.name}
                                                onChange={(e) => updateIngredient(idx, 'name', e.target.value)}
                                                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                                list={`dye-list-${idx}`}
                                            />
                                            <datalist id={`dye-list-${idx}`}>
                                                {availableDyes.map((dye, i) => (
                                                    <option key={i} value={dye} />
                                                ))}
                                            </datalist>
                                        </div>
                                        <input
                                            type="number"
                                            step="0.01"
                                            placeholder="Amount"
                                            value={ing.amount}
                                            onChange={(e) => updateIngredient(idx, 'amount', e.target.value)}
                                            className="w-24 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                        />
                                        <select
                                            value={ing.unit}
                                            onChange={(e) => updateIngredient(idx, 'unit', e.target.value)}
                                            className="w-20 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                        >
                                            {unitList().map((u) => <option key={u} value={u}>{u}</option>)}
                                        </select>
                                        <button
                                            type="button"
                                            onClick={() => removeIngredient(idx)}
                                            className="text-red-600 hover:text-red-800 px-2"
                                        >
                                            ✕
                                        </button>
                                    </div>
                                ))}
                                <button
                                    type="button"
                                    onClick={addIngredient}
                                    className="text-teal-600 hover:text-teal-700 text-sm font-medium"
                                >
                                    + Add Ingredient
                                </button>
                            </div>
                        )}

                        {/* Variegated Color Solutions */}
                        {formData.colorType === 'variegated' && (
                            <div className="space-y-4">
                                <div className="grid md:grid-cols-2 gap-4 bg-teal-50 p-4 rounded-lg">
                                    <div>
                                        <label className="block text-sm font-medium text-gray-700 mb-1">Total ml Needed</label>
                                        <input
                                            type="number"
                                            value={formData.totalMl}
                                            onChange={(e) => setFormData({ ...formData, totalMl: e.target.value })}
                                            className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                            placeholder="2400"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-sm font-medium text-gray-700 mb-1">Stock Solution %</label>
                                        <input
                                            type="number"
                                            step="0.1"
                                            value={formData.stockSolutionPercent}
                                            onChange={(e) => setFormData({ ...formData, stockSolutionPercent: e.target.value })}
                                            className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                            placeholder="1"
                                        />
                                        <p className="text-xs text-gray-500 mt-1">1g powder per 100ml water</p>
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 mb-2">Color Solutions</label>
                                    {formData.colorSolutions.map((solution, sIdx) => (
                                        <div key={sIdx} className="border-2 border-teal-200 rounded-lg p-4 mb-4">
                                            <div className="flex justify-between items-center mb-3">
                                                <h4 className="font-medium text-gray-900">Solution {sIdx + 1}</h4>
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        const newSolutions = formData.colorSolutions.filter((_, i) => i !== sIdx);
                                                        setFormData({ ...formData, colorSolutions: newSolutions });
                                                    }}
                                                    className="text-red-600 hover:text-red-800"
                                                >
                                                    Remove Solution
                                                </button>
                                            </div>
                                            
                                            <div className="grid md:grid-cols-2 gap-3 mb-3">
                                                <div>
                                                    <label className="block text-xs font-medium text-gray-700 mb-1">Solution Name</label>
                                                    <input
                                                        type="text"
                                                        placeholder="e.g., Purple Mix"
                                                        value={solution.name}
                                                        onChange={(e) => {
                                                            const newSolutions = [...formData.colorSolutions];
                                                            newSolutions[sIdx].name = e.target.value;
                                                            setFormData({ ...formData, colorSolutions: newSolutions });
                                                        }}
                                                        className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                                    />
                                                </div>
                                                <div>
                                                    <label className="block text-xs font-medium text-gray-700 mb-1">Target ml</label>
                                                    <input
                                                        type="number"
                                                        placeholder="800"
                                                        value={solution.targetMl}
                                                        onChange={(e) => {
                                                            const newSolutions = [...formData.colorSolutions];
                                                            newSolutions[sIdx].targetMl = e.target.value;
                                                            setFormData({ ...formData, colorSolutions: newSolutions });
                                                        }}
                                                        className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                                    />
                                                </div>
                                            </div>

                                            <label className="block text-xs font-medium text-gray-700 mb-1">Dye Ingredients</label>
                                            {solution.dyes.map((dye, dIdx) => (
                                                <div key={dIdx} className="flex gap-2 mb-2">
                                                    <div className="flex-1">
                                                        <input
                                                            type="text"
                                                            placeholder="Dye name"
                                                            value={dye.name}
                                                            onChange={(e) => {
                                                                const newSolutions = [...formData.colorSolutions];
                                                                newSolutions[sIdx].dyes[dIdx].name = e.target.value;
                                                                setFormData({ ...formData, colorSolutions: newSolutions });
                                                            }}
                                                            className="w-full px-2 py-1 border rounded focus:ring-2 focus:ring-teal-500 text-sm"
                                                            list={`var-dye-list-${sIdx}-${dIdx}`}
                                                        />
                                                        <datalist id={`var-dye-list-${sIdx}-${dIdx}`}>
                                                            {availableDyes.map((d, i) => (
                                                                <option key={i} value={d} />
                                                            ))}
                                                        </datalist>
                                                    </div>
                                                    <input
                                                        type="number"
                                                        step="0.01"
                                                        placeholder="Amount"
                                                        value={dye.amount}
                                                        onChange={(e) => {
                                                            const newSolutions = [...formData.colorSolutions];
                                                            newSolutions[sIdx].dyes[dIdx].amount = e.target.value;
                                                            setFormData({ ...formData, colorSolutions: newSolutions });
                                                        }}
                                                        className="w-20 px-2 py-1 border rounded focus:ring-2 focus:ring-teal-500 text-sm"
                                                    />
                                                    <select
                                                        value={dye.unit}
                                                        onChange={(e) => {
                                                            const newSolutions = [...formData.colorSolutions];
                                                            newSolutions[sIdx].dyes[dIdx].unit = e.target.value;
                                                            setFormData({ ...formData, colorSolutions: newSolutions });
                                                        }}
                                                        className="w-16 px-2 py-1 border rounded focus:ring-2 focus:ring-teal-500 text-sm"
                                                    >
                                                        {unitList().map((u) => <option key={u} value={u}>{u}</option>)}
                                                    </select>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            const newSolutions = [...formData.colorSolutions];
                                                            newSolutions[sIdx].dyes = newSolutions[sIdx].dyes.filter((_, i) => i !== dIdx);
                                                            setFormData({ ...formData, colorSolutions: newSolutions });
                                                        }}
                                                        className="text-red-600 hover:text-red-800 px-1 text-sm"
                                                    >
                                                        ✕
                                                    </button>
                                                </div>
                                            ))}
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const newSolutions = [...formData.colorSolutions];
                                                    newSolutions[sIdx].dyes.push({ name: '', amount: '', unit: 'g' });
                                                    setFormData({ ...formData, colorSolutions: newSolutions });
                                                }}
                                                className="text-teal-600 hover:text-teal-700 text-xs font-medium"
                                            >
                                                + Add Dye
                                            </button>
                                        </div>
                                    ))}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setFormData({
                                                ...formData,
                                                colorSolutions: [
                                                    ...formData.colorSolutions,
                                                    { name: '', dyes: [{ name: '', amount: '', unit: 'g' }], targetMl: '' }
                                                ]
                                            });
                                        }}
                                        className="text-teal-600 hover:text-teal-700 text-sm font-medium"
                                    >
                                        + Add Color Solution
                                    </button>
                                </div>
                            </div>
                        )}

                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">Instructions</label>
                            <textarea
                                value={formData.instructions}
                                onChange={(e) => setFormData({ ...formData, instructions: e.target.value })}
                                rows={4}
                                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                placeholder="Step-by-step dyeing process..."
                            />
                        </div>

                        <div
                            {...photoDropProps}
                            className={dropZoneClass(isDraggingPhoto)}
                        >
                            <label className="block text-sm font-medium text-gray-700 mb-1">
                                Photos {formData.photos?.length > 0 && <span className="text-teal-600">({formData.photos.length})</span>}
                            </label>
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    onClick={() => cameraInputRef.current?.click()}
                                    className="flex-1 bg-teal-600 text-white px-4 py-2 rounded-lg hover:bg-teal-700 transition-colors font-medium"
                                >
                                    📷 Take Photo
                                </button>
                                <button
                                    type="button"
                                    onClick={() => fileInputRef.current?.click()}
                                    className="flex-1 bg-gray-200 text-gray-700 px-4 py-2 rounded-lg hover:bg-gray-300 transition-colors font-medium"
                                >
                                    🖼️ Choose File
                                </button>
                            </div>
                            <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" onChange={handlePhotoUpload} className="hidden" />
                            <input ref={fileInputRef} type="file" accept={PHOTO_ACCEPT} multiple onChange={handlePhotoUpload} className="hidden" />
                            <PhotoDropHint isDragging={isDraggingPhoto} onClick={() => fileInputRef.current?.click()} />
                            <p className="text-xs text-gray-500 mt-1">Add multiple photos — pan shots, dry skeins, finished product, etc.</p>
                            
                            {formData.photos && formData.photos.length > 0 && (
                                <div className="mt-3 space-y-2">
                                    {formData.photos.map((photo, index) => (
                                        <div key={photo.id} className="flex items-center gap-2 bg-gray-50 rounded-lg p-2 border">
                                            <img src={photo.data} alt={photo.label} className="rounded" style={{width: '60px', height: '60px', objectFit: 'cover', flexShrink: 0}} />
                                            <div className="flex-1 min-w-0">
                                                <select
                                                    value={photo.label}
                                                    onChange={(e) => updatePhotoLabel(photo.id, e.target.value)}
                                                    className="w-full text-sm px-2 py-1 border rounded focus:ring-1 focus:ring-teal-500"
                                                >
                                                    {/* Keep a label that was since renamed/removed in Settings selectable. */}
                                                    {(PHOTO_LABELS.includes(photo.label) || !photo.label ? PHOTO_LABELS : [...PHOTO_LABELS, photo.label]).map(label => (
                                                        <option key={label} value={label}>{label}</option>
                                                    ))}
                                                </select>
                                                {isPerBase(settings, photo.label) && (
                                                    <select
                                                        value={photo.base || ''}
                                                        onChange={(e) => updatePhotoBase(photo.id, e.target.value)}
                                                        aria-label="Yarn base in this photo"
                                                        className={`w-full text-sm px-2 py-1 mt-1 border rounded focus:ring-1 focus:ring-teal-500 ${photo.base ? '' : 'border-amber-400 bg-amber-50'}`}
                                                    >
                                                        <option value="">Which base?</option>
                                                        {(photo.base && !PHOTO_BASES.includes(photo.base) ? [...PHOTO_BASES, photo.base] : PHOTO_BASES).map(b => (
                                                            <option key={b} value={b}>{b}</option>
                                                        ))}
                                                    </select>
                                                )}
                                                {isPerSize(settings, photo.label) && (() => {
                                                    const sizes = photoSizes(photo.base);
                                                    const opts = photo.size && !sizes.includes(Number(photo.size)) ? [...sizes, Number(photo.size)] : sizes;
                                                    return (
                                                        <select
                                                            value={photo.size ?? ''}
                                                            onChange={(e) => updatePhotoSize(photo.id, e.target.value)}
                                                            aria-label="Skein size in this photo"
                                                            className={`w-full text-sm px-2 py-1 mt-1 border rounded focus:ring-1 focus:ring-teal-500 ${photo.size ? '' : 'border-amber-400 bg-amber-50'}`}
                                                        >
                                                            <option value="">Which size?</option>
                                                            {opts.map(g => <option key={g} value={g}>{sizeLabel(g, settings)}</option>)}
                                                        </select>
                                                    );
                                                })()}
                                                <p className="text-xs text-gray-400 mt-1">#{index + 1} of {formData.photos.length}</p>
                                            </div>
                                            <div className="flex flex-col gap-1 flex-shrink-0">
                                                <button
                                                    type="button"
                                                    onClick={() => movePhoto(index, -1)}
                                                    disabled={index === 0}
                                                    className={`text-xs px-1.5 py-0.5 rounded ${index === 0 ? 'text-gray-300' : 'text-teal-600 hover:bg-teal-50'}`}
                                                >
                                                    ▲
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => movePhoto(index, 1)}
                                                    disabled={index === formData.photos.length - 1}
                                                    className={`text-xs px-1.5 py-0.5 rounded ${index === formData.photos.length - 1 ? 'text-gray-300' : 'text-teal-600 hover:bg-teal-50'}`}
                                                >
                                                    ▼
                                                </button>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => removePhoto(photo.id)}
                                                className="text-red-500 hover:text-red-700 text-sm flex-shrink-0 px-1"
                                                title="Remove photo"
                                            >
                                                ✕
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">Notes</label>
                            <textarea
                                value={formData.notes}
                                onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                                rows={3}
                                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-teal-500"
                                placeholder="Any tips, variations, or notes about this colorway..."
                            />
                        </div>

                        {(() => {
                            const dc = recipeDyeCost(formData, inventory);
                            return dc > 0 ? (
                                <div className="bg-green-50 border border-green-200 text-green-800 text-sm rounded-lg px-4 py-2">
                                    💲 Estimated dye cost: <strong>~${dc.toFixed(2)}</strong>
                                    {formData.yarnWeight ? ` to make ${formData.yarnWeight}g` : ''} (from your inventory dye prices)
                                </div>
                            ) : null;
                        })()}

                        <div className="flex gap-3 pt-4">
                            <button
                                type="submit"
                                className="bg-teal-600 text-white px-4 sm:px-6 py-2 rounded-lg hover:bg-teal-700 transition-colors font-medium whitespace-nowrap"
                            >
                                {editingId ? 'Update Recipe' : 'Save Recipe'}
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

            {/* Recipe List */}
            <div className="grid md:grid-cols-3 lg:grid-cols-4 gap-4">
                {filteredRecipes.map(recipe => (
                    <RecipeCard key={recipe.id} recipe={recipe} inventory={inventory} demand={demand} onEdit={editRecipe} onDelete={deleteRecipe} wallBases={wallBases} settings={settings} onToggleWall={toggleWallSample} />
                ))}
            </div>

            {filteredRecipes.length === 0 && (
                <div className="text-center py-12 text-gray-400">
                    <p className="text-xl mb-2">📝</p>
                    <p>No recipes yet. Create your first dye recipe!</p>
                </div>
            )}
        </div>
    );
}

// One recipe card. Its own component so each card's expand/photo state is a
// real hook keyed by recipe id (hooks inside .map() crash when the list changes).
function RecipeCard({ recipe, inventory, demand, onEdit, onDelete, wallBases = [], settings, onToggleWall }) {
    const [expanded, setExpanded] = useState(false);
    const [showHistory, setShowHistory] = useState(false);
    // Build photos array from legacy or new format
    const photos = recipe.photos && recipe.photos.length > 0 
        ? recipe.photos 
        : recipe.photo 
            ? [{ id: 1, data: recipe.photo, label: 'Photo' }]
            : [];
    // Opens on the cover photo (Dry Skeins on Luna DK, then Nova Fingering);
    // ◀ ▶ still step through every photo.
    const [photoIndex, setPhotoIndex] = useState(() => coverPhotoIndex(photos));
    const currentIdx = Math.min(photoIndex, photos.length - 1);
    const dyeCost = recipeDyeCost(recipe, inventory);

    return (
    <div className="bg-white rounded-lg card-shadow p-4">
        <div className="flex justify-between items-start mb-3">
            <div className="flex-1 min-w-0">
                {recipe.recipeId && (
                    <p className="text-xs font-semibold text-teal-600 mb-1">{recipe.recipeId}</p>
                )}
                <h3 className="text-lg font-semibold text-gray-900">
                    {recipe.name}
                    {recipe.retired && <span className="ml-2 align-middle text-xs bg-gray-100 text-gray-600 rounded px-1.5 py-0.5 font-medium">Retired</span>}
                </h3>
                {recipe.aliases?.length > 0 && <p className="text-xs text-gray-500">formerly {recipe.aliases.join(', ')}</p>}
                {demand && (demand.allTime.get(recipe.name) || 0) > 0 && (
                    <div className="flex gap-2 items-center mt-1 flex-wrap text-xs">
                        <span className="bg-teal-50 text-teal-700 rounded px-1.5 py-0.5 font-medium" title={`Shopify sales: ${demand.recentUnits.get(recipe.name) || 0} skeins in the last ${demand.label}, ${demand.allTime.get(recipe.name)} all time`}>
                            🛍️ {demand.rank.has(recipe.name) ? `#${demand.rank.get(recipe.name)} · ` : ''}{demand.recentUnits.get(recipe.name) || 0} sold · {demand.label}
                        </span>
                    </div>
                )}
                <div className="flex gap-2 items-center mt-1 flex-wrap">
                    <p className="text-xs text-teal-600 font-medium">{recipe.yarnWeight}g</p>
                    <span className="text-gray-400">•</span>
                    <p className="text-xs text-gray-600 capitalize">{recipe.colorType}</p>
                    {dyeCost > 0 && (
                        <>
                            <span className="text-gray-400">•</span>
                            <p className="text-xs text-green-700 font-medium" title={`Estimated dye cost to make this recipe at ${recipe.yarnWeight}g`}>
                                ~${dyeCost.toFixed(2)} dye
                            </p>
                        </>
                    )}
                </div>
            </div>
            <div className="flex gap-1 flex-shrink-0">
                <button
                    onClick={() => onEdit(recipe)}
                    className="text-blue-600 hover:bg-blue-50 px-2 py-1 rounded text-sm"
                >
                    ✏️
                </button>
                <button
                    onClick={() => onDelete(recipe.id)}
                    className="text-red-600 hover:bg-red-50 px-2 py-1 rounded text-sm"
                >
                    🗑️
                </button>
            </div>
        </div>
        {/* Wall samples: a mini of this color on each wall base. Tap to mark it hung. */}
        {wallBases.length > 0 && !recipe.retired && (
            <div className="-mt-1 mb-3 flex flex-wrap items-center gap-1 text-xs">
                <span className="text-gray-500">🧱 Wall:</span>
                {wallBases.map((b) => {
                    const has = hasWallSample(recipe, b, settings);
                    return (
                        <button key={b} type="button" onClick={() => onToggleWall(recipe, b)}
                            title={has ? `${b} mini is on the wall. Tap if it isn't.` : `No ${b} mini on the wall yet. Tap once it's hung.`}
                            className={`rounded px-1.5 py-0.5 font-medium border ${has
                                ? 'bg-teal-50 text-teal-700 border-teal-200'
                                : 'bg-white text-amber-700 border-amber-300 border-dashed'}`}>
                            {has ? '✓' : '○'} {b}
                        </button>
                    );
                })}
            </div>
        )}
        {demand?.low.has(recipe.name) && (() => {
            const rows = demand.low.get(recipe.name)!;
            const shown = rows.slice(0, 3);
            const status = (s: Suggestion) => s.soldOut ? 'sold out'
                : Number.isFinite(s.weeksLeft) ? `${s.weeksLeft.toFixed(1)} wk`
                : s.belowMin ? `under min ${s.belowMin}` : 'low';
            const tone = (s: Suggestion) => s.soldOut || s.weeksLeft < 2 ? 'text-red-600'
                : Number.isFinite(s.weeksLeft) ? 'text-amber-700' : 'text-gray-600';
            const tip = (s: Suggestion) => `${comboLabel(s.base!, s.hankSize!)}: ${s.onHand} on hand${s.coming ? `, ${s.coming} coming` : ''}`
                + `${s.perWeek > 0 ? `, ${s.perWeek.toFixed(1)} sold/wk` : ''} → dye ${s.suggest} (Dye → Plan)`;
            return (
                <div className="-mt-1 mb-3 rounded bg-amber-50 border border-amber-200 px-2 py-1 text-xs" title={rows.map(tip).join('\n')}>
                    <p className="font-medium text-gray-700">🧪 Dye soon</p>
                    {shown.map((s) => (
                        <div key={s.key} className="flex justify-between gap-2">
                            <span className="text-gray-700 truncate min-w-0">{comboLabel(s.base!, s.hankSize!)}</span>
                            <span className={`font-medium whitespace-nowrap tabular-nums ${tone(s)}`}>{status(s)}</span>
                        </div>
                    ))}
                    {rows.length > shown.length && <p className="text-gray-500">+{rows.length - shown.length} more on Dye → Plan</p>}
                </div>
            );
        })()}

        {/* Photo Gallery */}
        {photos.length > 0 && (
            <div className="mb-3">
                {/* Whole photo at its own shape (vertical phone shots or horizontal), never cropped */}
                <div className="relative">
                    <img 
                        src={photos[currentIdx].data} 
                        alt={photos[currentIdx].label || recipe.name} 
                        className="block mx-auto rounded-lg max-w-full" style={{maxHeight: '340px'}}
                    />
                    {photos.length > 1 && (
                        <React.Fragment>
                            <button
                                onClick={(e) => { e.stopPropagation(); setPhotoIndex(currentIdx > 0 ? currentIdx - 1 : photos.length - 1); }}
                                className="absolute left-1 top-1/2 -translate-y-1/2 bg-black bg-opacity-50 text-white rounded-full w-6 h-6 flex items-center justify-center text-xs hover:bg-opacity-70"
                            >◀</button>
                            <button
                                onClick={(e) => { e.stopPropagation(); setPhotoIndex(currentIdx < photos.length - 1 ? currentIdx + 1 : 0); }}
                                className="absolute right-1 top-1/2 -translate-y-1/2 bg-black bg-opacity-50 text-white rounded-full w-6 h-6 flex items-center justify-center text-xs hover:bg-opacity-70"
                            >▶</button>
                        </React.Fragment>
                    )}
                </div>
                <div className="flex items-center justify-center gap-1 mt-1.5">
                    {photos.length > 1 && photos.map((p, i) => (
                        <button
                            key={p.id || i}
                            onClick={() => setPhotoIndex(i)}
                            className={`w-1.5 h-1.5 rounded-full transition-colors ${i === currentIdx ? 'bg-teal-600' : 'bg-gray-300 hover:bg-gray-400'}`}
                        />
                    ))}
                </div>
                {photos[currentIdx].label && photos[currentIdx].label !== 'Photo' && (
                    <p className="text-xs text-center text-gray-500 mt-0.5">
                        {photos[currentIdx].label}{photos[currentIdx].base ? ` · ${photos[currentIdx].base}` : ''}{photos[currentIdx].size ? ` ${photos[currentIdx].size}g` : ''}
                    </p>
                )}
            </div>
        )}

        {/* Collapsible Ingredients & Instructions */}
        <button
            onClick={() => setExpanded(!expanded)}
            className="w-full text-left text-sm text-teal-600 hover:text-teal-700 font-medium mt-2 mb-2"
        >
            {expanded ? '▼' : '▶'} {expanded ? 'Hide' : 'Show'} Details
        </button>

        {expanded && (
            <div className="space-y-3 text-xs">
                {recipe.colorType === 'variegated' && recipe.colorSolutions ? (
                    <div>
                        <h4 className="font-medium text-gray-700 mb-1">Color Solutions:</h4>
                        {recipe.colorSolutions.map((solution, idx) => (
                            <div key={idx} className="mb-2 pl-2 border-l-2 border-teal-300">
                                <div className="font-medium text-teal-700">{solution.name || `Solution ${idx + 1}`}</div>
                                <div className="text-gray-600">Target: {solution.targetMl}ml</div>
                                <ul className="space-y-1 mt-1">
                                    {solution.dyes.map((dye, dIdx) => (
                                        <li key={dIdx} className="text-gray-600">
                                            {dye.name}: {dye.amount}{dye.unit}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        ))}
                        {recipe.totalMl && <div className="text-gray-600 mt-2">Total: {recipe.totalMl}ml</div>}
                    </div>
                ) : recipe.ingredients && (
                    <div>
                        <h4 className="font-medium text-gray-700 mb-1">Ingredients:</h4>
                        <ul className="space-y-1">
                            {recipe.ingredients.map((ing, idx) => (
                                <li key={idx} className="text-gray-600">
                                    {ing.name}: {ing.amount}{ing.unit}
                                </li>
                            ))}
                        </ul>
                    </div>
                )}

                {recipe.instructions && (
                    <div>
                        <h4 className="font-medium text-gray-700 mb-1">Instructions:</h4>
                        <p className="text-gray-600 whitespace-pre-line">{recipe.instructions}</p>
                    </div>
                )}

                {recipe.notes && (
                    <div>
                        <h4 className="font-medium text-gray-700 mb-1">Notes:</h4>
                        <p className="text-gray-600">{recipe.notes}</p>
                    </div>
                )}
            </div>
        )}

        <button
            onClick={() => setShowHistory(!showHistory)}
            className="w-full text-left text-sm text-teal-600 hover:text-teal-700 font-medium mt-2 mb-2"
        >
            {showHistory ? '▼' : '▶'} 🕘 History
        </button>
        {showHistory && <div className="text-xs"><RecipeHistory recipeId={recipe.id} /></div>}

        <p className="text-xs text-gray-400 pt-2">
            Created: {new Date(recipe.created).toLocaleDateString()}
        </p>
    </div>
    );
}

// Kits Component
// Color Lab Component - Phase 1 (Enhanced)
