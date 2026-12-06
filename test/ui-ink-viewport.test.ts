import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const { inkInsets } = createRequire(import.meta.url)('../scripts/fixtures/ink.cjs');

it.each([1, 1.25, 1.5, 2])('measures centered and deliberately shifted glyphs at scale %s', async scale => {
  const box = { x: 47.3, y: 31.7, width: 30, height: 30, border: 1, round: true,
    viewportWidth: 301, viewportHeight: 201 };
  const width = Math.round(box.viewportWidth * scale), height = Math.round(box.viewportHeight * scale);
  const sx = width / box.viewportWidth, sy = height / box.viewportHeight;
  const render = async (shift: number) => {
    const bitmap = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const px = (x + 0.5) / sx, py = (y + 0.5) / sy;
      const ink = Math.abs(px - (box.x + box.width / 2 + shift)) <= 5 &&
        Math.abs(py - (box.y + box.height / 2)) <= 4;
      const i = (y * width + x) * 4;
      bitmap[i] = bitmap[i + 1] = bitmap[i + 2] = ink ? 230 : 20;
      bitmap[i + 3] = 255;
    }
    const capturePage = vi.fn(async () => ({ getSize: () => ({ width, height }), toBitmap: () => bitmap }));
    const js = vi.fn(async (code: string) => code.includes('viewportWidth') ? box : undefined);
    const measured = await inkInsets({ webContents: { capturePage } }, js, 'fixture');
    expect(capturePage).toHaveBeenCalledWith(undefined, { stayHidden: true });
    return measured;
  };
  const centered = await render(0);
  expect(Math.abs(centered.left - centered.right)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(centered.top - centered.bottom)).toBeLessThanOrEqual(1.5);
  const shifted = await render(3);
  expect(Math.abs(shifted.left - shifted.right)).toBeGreaterThan(1.5);
  expect(shifted.left).toBeGreaterThan(shifted.right);
});
