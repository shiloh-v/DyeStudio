import React from 'react';
import { toast } from './toast';

// File-picker `accept` for choosing photos from the library. Listing HEIC
// lets an iPhone hand over its photo as-is: with plain "image/*" iOS first
// converts every HEIC photo to JPEG (and fetches the full original from iCloud
// to do it), and that step can spin forever in the picker. Safari reads HEIC
// itself, and the photo is re-encoded as a small JPEG below anyway.
export const PHOTO_ACCEPT = 'image/*,image/heic,image/heif';

// Shrink an image file to fit in MAX×MAX and re-encode as JPEG so photos stay small.
// Phones are tight on memory (a camera photo is 12MP+), so the file is decoded
// straight from a blob URL — never copied into a huge base64 string first — and
// the canvas is emptied right after, so the browser can free it at once.
const MAX = 800;

export function compressImage(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        const done = () => { URL.revokeObjectURL(url); img.src = ''; };
        img.onerror = () => { done(); reject(new Error('Could not read image')); };
        img.onload = () => {
            let width = img.naturalWidth;
            let height = img.naturalHeight;
            if (width > height) {
                if (width > MAX) { height = Math.round((height * MAX) / width); width = MAX; }
            } else if (height > MAX) {
                width = Math.round((width * MAX) / height); height = MAX;
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) { done(); reject(new Error('Could not process image')); return; }
            ctx.drawImage(img, 0, 0, width, height);
            const data = canvas.toDataURL('image/jpeg', 0.7);
            canvas.width = 0;
            canvas.height = 0;
            done();
            resolve(data);
        };
        img.src = url;
    });
}

// Compress every image in a picked/dropped file list, one at a time (decoding
// several full-size phone photos at once can crash a phone's browser tab).
// Non-images are ignored; images that fail to load are skipped with a toast.
export async function readImageFiles(fileList: FileList | File[] | null): Promise<string[]> {
    const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp|gif)$/i.test(f.name));
    if (files.length === 0) return [];
    const dataUrls: string[] = [];
    for (const file of files) {
        try { dataUrls.push(await compressImage(file)); } catch { /* counted below */ }
    }
    const failed = files.length - dataUrls.length;
    if (failed > 0) toast(`${failed} photo${failed === 1 ? '' : 's'} couldn't be read and ${failed === 1 ? 'was' : 'were'} skipped`, 'error', 6000);
    return dataUrls;
}

type Photo = { id: number; data: string; label?: string; base?: string; size?: number };

// Append new photo data URLs to a form's photos, labeling each by its position.
export function appendPhotos<T extends { photos?: Photo[]; photo?: string }>(
    prev: T,
    dataUrls: string[],
    labelFor: (index: number) => string,
): T {
    const current = prev.photos || [];
    const base = Date.now();
    const added = dataUrls.map((data, i) => ({ id: base + i, data, label: labelFor(current.length + i) }));
    const photos = [...current, ...added];
    return { ...prev, photos, photo: photos[0]?.data || '' };
}

const hasFiles = (dt: DataTransfer | null) => Array.from(dt?.types || []).includes('Files');

// Drag-and-drop for a photo area. Spread `dropProps` on the drop target; `isDragging`
// is true while files hover over it. While `active` (the form is open), files dropped
// anywhere else are swallowed so the browser doesn't navigate away from unsaved work.
export function usePhotoDrop(active: boolean, onFiles: (files: FileList) => void) {
    const [isDragging, setIsDragging] = React.useState(false);
    const depth = React.useRef(0);

    React.useEffect(() => {
        if (!active) return;
        const block = (e: DragEvent) => { if (hasFiles(e.dataTransfer)) e.preventDefault(); };
        window.addEventListener('dragover', block);
        window.addEventListener('drop', block);
        return () => {
            window.removeEventListener('dragover', block);
            window.removeEventListener('drop', block);
        };
    }, [active]);

    const dropProps = {
        onDragEnter: (e: React.DragEvent) => {
            if (!hasFiles(e.dataTransfer)) return;
            e.preventDefault();
            depth.current += 1;
            setIsDragging(true);
        },
        onDragOver: (e: React.DragEvent) => {
            if (!hasFiles(e.dataTransfer)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
        },
        onDragLeave: (e: React.DragEvent) => {
            if (!hasFiles(e.dataTransfer)) return;
            depth.current = Math.max(0, depth.current - 1);
            if (depth.current === 0) setIsDragging(false);
        },
        onDrop: (e: React.DragEvent) => {
            if (!hasFiles(e.dataTransfer)) return;
            e.preventDefault();
            depth.current = 0;
            setIsDragging(false);
            onFiles(e.dataTransfer.files);
        },
    };

    return { isDragging, dropProps };
}

export function PhotoDropHint({ isDragging, onClick }: { isDragging: boolean; onClick: () => void }) {
    return React.createElement('div', {
        onClick,
        className: `hidden sm:flex mt-2 items-center justify-center border-2 border-dashed rounded-lg px-4 py-4 text-sm cursor-pointer transition-colors ${isDragging ? 'border-teal-500 text-teal-700 bg-teal-50' : 'border-gray-300 text-gray-500 hover:border-teal-400 hover:text-teal-600'}`,
    }, isDragging ? 'Drop photos to add them' : 'Or drag & drop photos here');
}

export const dropZoneClass = (isDragging: boolean) =>
    `rounded-lg transition-colors ${isDragging ? 'ring-2 ring-teal-500 ring-offset-2 bg-teal-50' : ''}`;
