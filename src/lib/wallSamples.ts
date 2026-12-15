// Wall samples: one mini of every colorway on each "wall" base (default Nova
// Fingering + Luna DK) hangs on the studio sample wall. A recipe records the
// bases it already has a wall mini on (recipe.wallSamples); the bases are set
// in Settings (settings.wallSampleBases). The pull list adds a mini to the pan
// for every base still missing one, and Pipeline's Ready for Labels cards
// remind you to set it aside for the wall before labeling.

import { canonicalYarnRef } from './yarnMatch';

export const DEFAULT_WALL_BASES = ['Nova Fingering', 'Luna DK'];
const MINI_G = 20;

const norm = (s: any) => String(s || '').trim().toLowerCase();

/** Bases that get a wall mini, in order. An empty list turns the feature off. */
export function wallSampleBases(settings: any): string[] {
    const list = settings?.wallSampleBases;
    return Array.isArray(list) ? list.filter(Boolean) : DEFAULT_WALL_BASES;
}

/**
 * Mini size for a base: 20g, or the base's smallest catalog size of at least
 * 20g if it has no 20g size. (Smaller sizes, like 10g micros, aren't minis.)
 */
export function wallMiniGrams(base: string, settings: any): number {
    const entry = (settings?.yarnBases || []).find((b: any) => norm(b?.myName) === norm(base));
    const sizes = (entry?.sizes || []).map((s: any) => parseFloat(s?.amount)).filter((n: number) => n >= MINI_G);
    return sizes.includes(MINI_G) || !sizes.length ? MINI_G : Math.min(...sizes);
}

/** Does this recipe already have a wall mini on this base? */
export function hasWallSample(recipe: any, base: string, settings?: any): boolean {
    const catalog = settings?.yarnBases || [];
    const key = norm(canonicalYarnRef(base, catalog));
    return (Array.isArray(recipe?.wallSamples) ? recipe.wallSamples : [])
        .some((b: any) => norm(canonicalYarnRef(b, catalog)) === key);
}

/** Wall bases this recipe has no mini on yet. Retired recipes never need one. */
export function missingWallSamples(recipe: any, settings: any): string[] {
    if (!recipe || recipe.retired) return [];
    return wallSampleBases(settings).filter(b => !hasWallSample(recipe, b, settings));
}

/** The recipe with this base's wall mini marked as there (on) or not (off). */
export function withWallSample(recipe: any, base: string, on: boolean, settings?: any): any {
    const catalog = settings?.yarnBases || [];
    const key = norm(canonicalYarnRef(base, catalog));
    const rest = (Array.isArray(recipe?.wallSamples) ? recipe.wallSamples : [])
        .filter((b: any) => norm(canonicalYarnRef(b, catalog)) !== key);
    return { ...recipe, wallSamples: on ? [...rest, base] : rest };
}

/**
 * Wall bases this recipe is missing that this batch has a mini of (base + mini
 * size), so one can be set aside before labeling. Old supplier base names in
 * the batch resolve through the catalog.
 */
export function wallMinisInBatch(
    recipe: any, settings: any, yarns: { base?: string; hankSize?: any; quantity?: any }[] = [],
): string[] {
    const catalog = settings?.yarnBases || [];
    return missingWallSamples(recipe, settings).filter((b) => {
        const key = norm(canonicalYarnRef(b, catalog));
        const mini = wallMiniGrams(b, settings);
        return yarns.some((y) => norm(canonicalYarnRef(y?.base, catalog)) === key
            && parseFloat(String(y?.hankSize)) === mini
            && (y?.quantity == null || y.quantity === '' || parseInt(String(y.quantity)) > 0));
    });
}
