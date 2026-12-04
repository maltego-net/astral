// manifest.json, проверенный схемой при загрузке: сломанный контракт падает сразу, а не в отрисовке.
import raw from '../manifest.json' with { type: 'json' };
import { ManifestV2, type Manifest } from './contract.ts';

export const manifest: Manifest = ManifestV2.parse(raw);
