// Меню «⋯» — одно на всё приложение: dialog в верхнем слое. Прокрутка и стеклянные карточки его не обрезают и не
// делают прозрачным, Esc и нажатие мимо закрывают; на телефоне это лист снизу (CSS .sess-menu).
import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';

const WIDTH = 220;

/** Где открыть: под кнопкой (в нижней половине экрана — над ней), правым краем по кнопке, а у левого края — левым. */
export function menuAt(button: HTMLElement): CSSProperties {
  const r = button.getBoundingClientRect();
  const above = r.bottom > innerHeight / 2;
  const left = r.right - WIDTH >= 8 ? r.right - WIDTH : r.left;
  return { [above ? '--bottom' : '--top']: `${above ? innerHeight - r.top + 4 : r.bottom + 4}px`, '--left': `${Math.max(8, Math.min(left, innerWidth - WIDTH - 8))}px` } as CSSProperties;
}

export function RowMenu({ at, label, onClose, children }: { at: CSSProperties; label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="sess-menu" style={at} aria-label={label} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()}>
      <div className="menu" role="menu">
        {children}
      </div>
    </dialog>
  );
}
