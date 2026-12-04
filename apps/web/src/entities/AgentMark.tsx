// Знак агента: его фигура в маленьком квадрате с бледным оттенком агента (--tint, см. tokens.css) — списки, доска, Home.
import { Entity } from './Entity.tsx';
import { agentId } from './agents.ts';

export function AgentMark({ agent, size = 28 }: { agent: string; size?: number }) {
  return (
    <span className="agent-mark" data-agent={agentId(agent)} style={{ width: size + 8, height: size + 8 }} aria-hidden="true">
      <Entity agent={agent} size={size} />
    </span>
  );
}
