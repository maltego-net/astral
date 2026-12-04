// Вкладка Life: Tasks | Calendar | Notes | Brief — страницы одной вкладки (переключатель без зависимостей, чтобы чанки не тянули друг друга).
import { useEffect, useRef } from 'react';

export function LifeSwitch({ at }: { at: 'today' | 'calendar' | 'notes' | 'learn' | 'brief' | 'money' }) {
  const link = (key: typeof at, href: string, label: string) => (
    <a href={href} className={at === key ? 'on' : ''} aria-current={at === key ? 'page' : undefined}>
      {label}
    </a>
  );
  // на телефоне разделы не помещаются — выбранный прокручивается в середину полосы (только полоса, не экран)
  const strip = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = strip.current;
    const on = nav?.querySelector<HTMLElement>('.on');
    if (nav && on) nav.scrollLeft += on.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - on.offsetWidth) / 2;
  }, [at]);
  return (
    <nav ref={strip} className="segmented life-switch" aria-label="Life">
      {link('today', '#/reminders', 'Tasks')}
      {link('calendar', '#/calendar', 'Calendar')}
      {link('notes', '#/notes', 'Notes')}
      {link('learn', '#/learn', 'Learn')}
      {link('money', '#/money', 'Money')}
      {link('brief', '#/brief', 'Brief')}
    </nav>
  );
}
