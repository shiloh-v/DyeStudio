import React from 'react';
import { toast } from './toast';

// Shrink an image file to fit in MAX×MAX and re-encode as JPEG so photos stay small.
const MAX = 800;

export function compressImage(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onloadend = () => {
            const img = new Image();
            img.onerror = () => reject(new Error('Could not read image'));
            img.onload = () => {
                let width = img.width;
                let height = img.height;
                if (width > height) {
                    if (width > MAX) { height = Math.round((height * MAX) / width); width = MAX; }
                } else if (height > MAX) {
                    width = Math.round((width * MAX) / height); height = MAX;
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                canvas.getContext('2d').drawImage(img, 0, 0, width, height);
                resolve(canvas.toDataURL('image/jpeg', 0.7));
            };
            img.src = reader.result as string;
        };
        reader.readAsDataURL(file);
    });
}

// Compress every image in a picked/dropped file list. Non-images are ignored;
// images that fail to load are skipped with a toast.
export async function readImageFiles(fileList: FileList | File[] | null): Promise<string[]> {
    const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/'));
    if (files.length === 0) return [];
    const results = await Promise.allSettled(files.map(compressImage));
    const dataUrls = results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : []));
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
