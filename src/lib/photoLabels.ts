// Recipe photo types (Pan Photo, Dry Skeins, ...), editable in Settings.
// Order matters: it's the dropdown order on Recipes, and photos dropped in
// several at a time are labeled in this order. `remind` says when the app
// nags about a missing one: on Up Next (dye day) or on Pipeline cards (once
// skeins are dry and ready for labels). `perBase` types need one photo per
// yarn base (e.g. a Dry Skeins shot on each base the color is dyed on); each
// such photo records its base, and the reminder only fires for a base that
// has no photo yet. `colorType` limits a type to recipes of that color type
// (e.g. Speckled Photo only on speckled recipes): it's only offered, and only
// reminded, there.

export type PhotoRemind = 'dyeDay' | 'labeling';
export type PhotoLabel = { name: string; remind?: PhotoRemind | null; perBase?: boolean; colorType?: string | null };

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

type Photo = { label?: string; base?: string };

/**
 * Photos still to take, as display strings ("Pan Photo", "Dry Skeins (Luna DK)").
 * `bases` are the yarn bases in this batch/pan; a per-base type is missing for
 * each base with no photo of that type on it. Bases are compared after
 * resolving old supplier names through `canonical`.
 */
export function missingPhotos(
    photos: Photo[], settings: any, when: PhotoRemind,
    { bases = [], canonical = b => b, colorType }: {
        bases?: string[]; canonical?: (b: string) => string; colorType?: string | null;
    } = {},
): string[] {
    const key = (b: any) => canonical(String(b || '')).trim().toLowerCase();
    const out: string[] = [];
    for (const l of photoLabels(settings)) {
        if (l.remind !== when || !appliesTo(l, colorType)) continue;
        const ofType = photos.filter(p => p.label === l.name);
        if (!l.perBase || bases.length === 0) {
            if (ofType.length === 0) out.push(l.name);
            continue;
        }
        const have = new Set(ofType.map(p => key(p.base)).filter(Boolean));
        const seen = new Set<string>();
        for (const b of bases) {
            const k = key(b);
            if (!k || seen.has(k)) continue;
            seen.add(k);
            if (!have.has(k)) out.push(`${l.name} (${canonical(b)})`);
        }
    }
    return out;
}

// Which photo a Dye Recipes card opens on: a Dry Skeins shot, preferring these
// bases in order, then any Dry Skeins photo, then the recipe's first photo.
export const COVER_PHOTO = { label: 'Dry Skeins', bases: ['Luna DK', 'Nova Fingering'] };

export function coverPhotoIndex(photos: Photo[]): number {
    const dry = (p: Photo) => p.label === COVER_PHOTO.label;
    for (const base of COVER_PHOTO.bases) {
        const i = photos.findIndex(p => dry(p) && norm(p.base) === norm(base));
        if (i >= 0) return i;
    }
    const i = photos.findIndex(dry);
    return i >= 0 ? i : 0;
}

/**
 * Which photo stands for a pan on dye day (queue and session thumbnails): a Dry
 * Skeins shot on a base this pan is dyeing, then any Dry Skeins, then Final
 * Product, then Pan Photo, then the first photo. -1 if there are no photos.
 */
export function dyePhotoIndex(photos: Photo[], bases: string[] = [], canonical: (b: string) => string = b => b): number {
    if (!photos.length) return -1;
    const key = (b: any) => norm(canonical(String(b || '')));
    const want = new Set(bases.map(key).filter(Boolean));
    const order: ((p: Photo) => boolean)[] = [
        p => p.label === 'Dry Skeins' && want.has(key(p.base)),
        p => p.label === 'Dry Skeins',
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
export function dyePhotosFirst<T extends Photo>(photos: T[], bases: string[] = [], canonical?: (b: string) => string): T[] {
    const i = dyePhotoIndex(photos, bases, canonical);
    return i <= 0 ? photos : [photos[i], ...photos.slice(0, i), ...photos.slice(i + 1)];
}
