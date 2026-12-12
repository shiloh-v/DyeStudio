// Recipe photo types (Pan Photo, Dry Skeins, ...), editable in Settings.
// Order matters: it's the dropdown order on Recipes, and photos dropped in
// several at a time are labeled in this order. `remind` says when the app
// nags about a missing one: on Up Next (dye day) or on Pipeline cards (once
// skeins are dry and ready for labels). `perBase` types need one photo per
// yarn base (e.g. a Dry Skeins shot on each base the color is dyed on); each
// such photo records its base, and the reminder only fires for a base that
// has no photo yet. `colorType` limits a type to recipes of that color type
// (e.g. Speckled Photo only on speckled recipes): it's only offered, and only
// reminded, there. `perSize` (with perBase) needs one photo per base + skein
// size (e.g. a Labeled Skein shot of Luna DK 100g and Luna DK 20g); those
// photos also record their size in grams.

// dyeDay: Up Next. labeling: Pipeline, Ready for Labels. labeled: Pipeline, Labeled.
export type PhotoRemind = 'dyeDay' | 'labeling' | 'labeled';
export type PhotoLabel = {
    name: string; remind?: PhotoRemind | null; colorType?: string | null;
    perBase?: boolean; perSize?: boolean;
};

export const DEFAULT_PHOTO_LABELS: PhotoLabel[] = [
    { name: 'Pan Photo', remind: 'dyeDay' },
    { name: 'Dry Skeins', remind: 'labeling', perBase: true },
    { name: 'Final Product' },
    { name: 'Detail Shot', remind: 'labeling' },
    { name: 'Skein Close-up', remind: 'labeling' },
    { name: 'Work in Progress' },
    { name: 'Other' },
];

export function photoLabels(settings: any): PhotoLabel[] {
    const list = settings?.photoLabels;
    return Array.isArray(list) && list.length ? list : DEFAULT_PHOTO_LABELS;
}

const norm = (s: any) => String(s || '').trim().toLowerCase();

/** Does this photo type apply to a recipe of this color type? */
export const appliesTo = (l: PhotoLabel, colorType?: string | null): boolean =>
    !l.colorType || norm(l.colorType) === norm(colorType);

/** Photo type names for a recipe of this color type, in order. */
export const photoLabelNames = (settings: any, colorType?: string | null): string[] =>
    photoLabels(settings).filter(l => appliesTo(l, colorType)).map(l => l.name);

export const isPerBase = (settings: any, label: string | undefined): boolean =>
    !!label && photoLabels(settings).some(l => l.name === label && l.perBase);

/** Per base + size: the photo also records its skein size. */
export const isPerSize = (settings: any, label: string | undefined): boolean =>
    !!label && photoLabels(settings).some(l => l.name === label && l.perBase && l.perSize);

type Photo = { label?: string; base?: string; size?: number | string };
/** A yarn in a batch or pan: base name and skein size in grams. */
export type PhotoYarn = { base?: string; hankSize?: number | string };

/**
 * Photos still to take, as display strings ("Pan Photo", "Dry Skeins (Luna DK)",
 * "Labeled Skein (Luna DK 100g)"). `yarns` are the yarns in this batch/pan: a
 * per-base type is missing for each base with no photo of that type on it, a
 * per-size type for each base + size. Bases are compared after resolving old
 * supplier names through `canonical`.
 */
export function missingPhotos(
    photos: Photo[], settings: any, when: PhotoRemind,
    { yarns = [], canonical = b => b, colorType }: {
        yarns?: PhotoYarn[]; canonical?: (b: string) => string; colorType?: string | null;
    } = {},
): string[] {
    const baseKey = (b: any) => norm(canonical(String(b || '')));
    const grams = (g: any) => { const n = parseFloat(String(g)); return isNaN(n) ? '' : String(n); };
    const out: string[] = [];
    for (const l of photoLabels(settings)) {
        if (l.remind !== when || !appliesTo(l, colorType)) continue;
        const ofType = photos.filter(p => p.label === l.name);
        const withBase = yarns.filter(y => baseKey(y.base));
        if (!l.perBase || withBase.length === 0) {
            if (ofType.length === 0) out.push(l.name);
            continue;
        }
        const bySize = !!l.perSize;
        const key = (base: any, size: any) => baseKey(base) + (bySize ? '|' + grams(size) : '');
        const have = new Set(ofType.filter(p => baseKey(p.base)).map(p => key(p.base, p.size)));
        const seen = new Set<string>();
        for (const y of withBase) {
            const k = key(y.base, y.hankSize);
            if (seen.has(k)) continue;
            seen.add(k);
            const g = grams(y.hankSize);
            if (!have.has(k)) out.push(`${l.name} (${canonical(String(y.base))}${bySize && g ? ` ${g}g` : ''})`);
        }
    }
    return out;
}

// Which photo a Dye Recipes card opens on: a Dry Skeins shot, preferring these
// bases in order and, on each base, the full 100g skein; then any Dry Skeins
// photo (100g first), then the recipe's first photo.
export const COVER_PHOTO = { label: 'Dry Skeins', bases: ['Luna DK', 'Nova Fingering'], size: 100 };

export function coverPhotoIndex(photos: Photo[]): number {
    const dry = (p: Photo) => p.label === COVER_PHOTO.label;
    const full = (p: Photo) => parseFloat(String(p.size)) === COVER_PHOTO.size;
    const tests: ((p: Photo) => boolean)[] = [];
    for (const base of COVER_PHOTO.bases) {
        const onBase = (p: Photo) => dry(p) && norm(p.base) === norm(base);
        tests.push(p => onBase(p) && full(p), onBase);
    }
    tests.push(p => dry(p) && full(p), dry);
    for (const test of tests) {
        const i = photos.findIndex(test);
        if (i >= 0) return i;
    }
    return 0;
}

/**
 * Which photo stands for a pan/batch (dye screen, Dye Sessions and Pipeline
 * thumbnails): a Dry Skeins shot on a base + size in these yarns, then on a
 * base, then any Dry Skeins, then Final Product, then Pan Photo, then the first
 * photo. -1 if there are no photos.
 */
export function dyePhotoIndex(photos: Photo[], yarns: PhotoYarn[] = [], canonical: (b: string) => string = b => b): number {
    if (!photos.length) return -1;
    const key = (b: any) => norm(canonical(String(b || '')));
    const grams = (g: any) => { const n = parseFloat(String(g)); return isNaN(n) ? '' : String(n); };
    const wantBase = new Set(yarns.map(y => key(y.base)).filter(Boolean));
    const wantBaseSize = new Set(yarns.filter(y => key(y.base) && grams(y.hankSize)).map(y => key(y.base) + '|' + grams(y.hankSize)));
    const dry = (p: Photo) => p.label === 'Dry Skeins';
    const order: ((p: Photo) => boolean)[] = [
        p => dry(p) && wantBaseSize.has(key(p.base) + '|' + grams(p.size)),
        p => dry(p) && wantBase.has(key(p.base)),
        dry,
        p => p.label === 'Final Product',
        p => p.label === 'Pan Photo',
    ];
    for (const test of order) {
        const i = photos.findIndex(test);
        if (i >= 0) return i;
    }
    return 0;
}

/** Same photos with the dye-day pick (dyePhotoIndex) moved to the front; none dropped. */
export function dyePhotosFirst<T extends Photo>(photos: T[], yarns: PhotoYarn[] = [], canonical?: (b: string) => string): T[] {
    const i = dyePhotoIndex(photos, yarns, canonical);
    return i <= 0 ? photos : [photos[i], ...photos.slice(0, i), ...photos.slice(i + 1)];
}
