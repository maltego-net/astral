// Чистая обработка пикселей листа (без DOM): перекраска ошейника и halo. Загрузку в ImageBitmap делает веб.
export type Rgb = readonly [number, number, number];

export const hexRgb = (hex: string): Rgb => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Копия RGBA, где непрозрачные пиксели цвета `from` стали `to` (ошейник keyColor → цвет движка). */
export function recolor(data: Uint8ClampedArray | Uint8Array, from: Rgb, to: Rgb): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  for (let i = 0; i < out.length; i += 4)
    if (out[i + 3] && out[i] === from[0] && out[i + 1] === from[1] && out[i + 2] === from[2]) (out[i] = to[0]), (out[i + 1] = to[1]), (out[i + 2] = to[2]);
  return out;
}

/** Маска halo: 1 там, где пиксель прозрачен, а кто-то из 8 соседей — нет (дилатация альфы на 1 px). */
export function haloMask(data: Uint8ClampedArray | Uint8Array, w: number, h: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  const solid = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && data[(y * w + x) * 4 + 3]! > 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (solid(x, y)) continue;
      for (let dy = -1; dy <= 1 && !mask[y * w + x]; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && solid(x + dx, y + dy)) mask[y * w + x] = 1;
    }
  return mask;
}

/** RGBA-картинка halo заданного цвета по маске. */
export function haloImage(data: Uint8ClampedArray | Uint8Array, w: number, h: number, color: Rgb, alpha = 255): Uint8ClampedArray {
  const mask = haloMask(data, w, h);
  const out = new Uint8ClampedArray(w * h * 4);
  mask.forEach((m, i) => m && out.set([color[0], color[1], color[2], alpha], i * 4));
  return out;
}
