// Секреты в тексте (раздел 11): как у gitleaks, только самое частое. findSecret — отказ (память агента), redactSecrets — замена (шаги в пилюле).
const SECRET_PATTERNS: [string, RegExp][] = [
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['API key (sk-…)', /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['password or secret', /(?<![\p{L}\p{N}])(password|passwd|pwd|secret|token|api[_-]?key|пароль)\s*[:=]\s*\S{6,}/iu],
];

/** Что похоже на секрет в тексте; null — чисто. */
export function findSecret(text: string): string | null {
  return SECRET_PATTERNS.find(([, re]) => re.test(text))?.[0] ?? null;
}

/** Тот же текст, но секреты заменены на [redacted]. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((t, [, re]) => t.replace(new RegExp(re.source, `${re.flags.replace('g', '')}g`), '[redacted]'), text);
}
