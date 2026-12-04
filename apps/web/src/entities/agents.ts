// Кто какой агент и как подписан: показ «код + роль» вместо кошачьих имён. Имена в agents/*/persona.yaml не меняются.
interface Identity {
  code: string;
  role: string;
}
const KNOWN: Record<string, Identity> = {
  lead: { code: '01', role: 'LEAD' },
  dev: { code: '02', role: 'DEV' },
  design: { code: '03', role: 'DSGN' },
  sec: { code: '04', role: 'SEC' },
  life: { code: '05', role: 'LIFE' },
  legal: { code: '06', role: 'LEGAL' },
  acc: { code: '07', role: 'ACC' },
  tutor: { code: '08', role: 'TUTOR' },
};
// Старые экраны передают имя кота (catId) — переводим в агента.
const CAT_AGENT: Record<string, string> = { felix: 'lead', kevin: 'dev', markiza: 'design', barsik: 'sec', sweden: 'life', dave: 'legal', bob: 'acc' };
const hash = (s: string) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);

/** Id агента для CSS (data-agent → --tint): старые имена котов → роль. */
export const agentId = (agent: string) => CAT_AGENT[agent] ?? agent;

export function identity(agent: string): Identity {
  const id = CAT_AGENT[agent] ?? agent;
  const known = KNOWN[id];
  if (known) return known;
  // Новый агент: код из хэша, роль — сам id.
  return { code: String(10 + (hash(id) % 90)), role: id.toUpperCase().slice(0, 6) };
}

/** «02 · DEV» — подпись агента везде, где раньше было имя кота. */
const NAMES: Record<string, string> = { DSGN: 'Design', SEC: 'Security', ACC: 'Money' };
export const agentLabel = (agent: string) => {
  const i = identity(agent);
  return NAMES[i.role] ?? i.role.charAt(0) + i.role.slice(1).toLowerCase();
};
