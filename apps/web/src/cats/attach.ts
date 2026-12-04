// Дать файл агенту (шаг 4.3): кот ловит его и убегает, пока файл грузится в оркестратор; вернулся — готово или ошибка.
import type { DragEvent } from 'react';
import { giveFiles } from '../island/store.ts';
import { feed } from './catStore.ts';


export function toast(text: string) {
  const el = Object.assign(document.createElement('div'), { className: 'toast', textContent: text, role: 'status' });
  document.body.append(el);
  setTimeout(() => el.remove(), 3_500);
}

/** Перетаскивание файла на карточку агента (десктоп). */
export const dropTarget = (agent: string, _name?: string) => ({
  onDragEnter: (e: DragEvent) => e.dataTransfer.types.includes('Files') && feed(agent, { t: 'dragOver', on: true }),
  onDragOver: (e: DragEvent) => e.dataTransfer.types.includes('Files') && e.preventDefault(),
  onDragLeave: (e: DragEvent) => !e.currentTarget.contains(e.relatedTarget as Node) && feed(agent, { t: 'dragOver', on: false }),
  onDrop: (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const folders = [...e.dataTransfer.items].some((i) => i.webkitGetAsEntry?.()?.isDirectory);
    const r = e.currentTarget.getBoundingClientRect();
    // ловля, загрузка с прогрессом и composer — в острове (4.6); ничего не запускается до Send
    void giveFiles(agent, [...e.dataTransfer.files], e.clientX > r.left + r.width / 2 ? 1 : -1, folders);
  },
});
