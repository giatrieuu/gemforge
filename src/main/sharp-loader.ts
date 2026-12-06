import type sharp from 'sharp';

type SharpFn = typeof sharp;

let sharpPromise: Promise<SharpFn> | null = null;

/** Lazily loads `sharp` (and libvips) on first image operation instead of blocking main-process startup. */
export function getSharp(): Promise<SharpFn> {
  sharpPromise ??= import('sharp')
    .then(mod => ((mod as { default?: SharpFn }).default ?? (mod as unknown as SharpFn)))
    .catch(err => {
      sharpPromise = null;
      throw err;
    });
  return sharpPromise;
}
