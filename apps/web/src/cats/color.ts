// Цвет глаз кота агента — для свечения карточки работающего агента (палитра пакета спрайтов).
import { manifest } from '@kityz/sprites';
import paletteRaw from '../../../../packages/sprites/palette.json?raw';

const palette = JSON.parse(paletteRaw) as { cats: Record<string, { colors: Record<string, string> }> };
export const catColor = (agent: string) => {
  const cat = Object.entries(manifest.cats).find(([, c]) => c.agent === agent)?.[0];
  return (cat && palette.cats[cat]?.colors.E) || '#9a9ba4';
};
