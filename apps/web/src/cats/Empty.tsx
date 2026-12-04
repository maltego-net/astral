// Пустой экран: вместо голой строки — сущность агента этого экрана в покое и одна фраза.
import type { ReactNode } from 'react';
import { Entity } from '../entities/Entity.tsx';

export function Empty({ agent, children }: { agent: string; clip?: string; children: ReactNode }) {
  return (
    <div className="empty-state">
      <Entity agent={agent} state="idle" size={72} />
      <p className="muted">{children}</p>
    </div>
  );
}
