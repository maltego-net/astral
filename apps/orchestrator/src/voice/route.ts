// Маршрутизатор голоса (6.1), детерминированный: кому или куда текст. Он только предлагает цель для превью —
// ничего не исполняет: класс A, одобрения и отправка людям голосом не делаются никогда.
import { parseMoneyLine } from '@kityz/core';
import { quickAdd } from '../quickadd.ts';

export type VoiceTarget = 'todo' | 'event' | 'money' | 'chat' | 'message';
export interface VoiceRoute {
  target: VoiceTarget;
  /** Для chat: чей чат (по умолчанию Life). */
  agent?: string;
  /** Текст для цели: у обращения к агенту имя вырезано. */
  text: string;
  /** message — пока заглушка: «Messages aren't set up yet». */
  note?: string;
}

/** Имена и как их слышит whisper (ru/de/en). */
export const AGENT_ALIASES: Record<string, string[]> = {
  // роль — основное имя (Astral); прежние имена оставлены, чтобы старая привычка тоже работала
  lead: ['lead', 'лид', 'felix', 'феликс'],
  dev: ['dev', 'дев', 'kevin', 'кевин'],
  design: ['design', 'дизайн', 'markiza', 'маркиза', 'stuart', 'стюарт'],
  sec: ['sec', 'сек', 'barsik', 'барсик'],
  life: ['life', 'лайф', 'sweden', 'свиден', 'свидэн', 'суиден'],
  legal: ['legal', 'лигал', 'dave', 'дэйв', 'дейв', 'дэйва'],
  acc: ['acc', 'акк', 'bob', 'боб'],
  tutor: ['tutor', 'тьютор', 'тютор', 'тутор', 'тьютер'],
};
const SEND = /^(отправь|напиши|передай|скажи|send|text|message|tell|schreib|schicke?|sende|sag)\s+(\S+)/iu;
const KIN = /^(маме|папе|брату|сестре|жене|мужу|бабушке|дедушке|mom|mum|dad|mama|papa|bruder|schwester|mutter|vater)$/iu;
// \b в JS не видит кириллицу — граница слова через «дальше не буква»
const W = '(?![\\p{L}\\p{N}])';
const QUESTION = new RegExp(`^(что|когда|сколько|где|какой|какая|какие|какое|кто|почему|зачем|есть ли|what|when|how|where|who|why|which|do i|am i|is there|are there|was|wann|wie|wo|wer|warum|welche[rsn]?|habe ich|gibt es)${W}`, 'iu');
/** Действия, которые голос не делает: уходят Life как текст, решение — кнопками. */
const CLASS_A = new RegExp(`^(одобри|разреши|отклони|удали|запушь|смерджи|approve|allow|deny|reject|delete|push|merge|deploy|genehmige|lösche|bezahl|заплати|pay)${W}`, 'iu');
const MEETING = new RegExp(`(?<![\\p{L}])(встреча|встречу|созвон|termin|meeting|call with)${W}`, 'iu');

export function voiceRoute(input: string, o: { agents: string[]; now: number; tz: string; moneyTags?: readonly string[] }): VoiceRoute {
  const text = input.trim();
  // 1. обращение к агенту: «Dev, глянь тесты»
  for (const id of o.agents) {
    for (const name of AGENT_ALIASES[id] ?? []) {
      const m = new RegExp(`^${name}[,:!.]?\\s+`, 'iu').exec(text);
      if (m) return { target: 'chat', agent: id, text: text.slice(m[0].length).replace(/^\p{Ll}/u, (c) => c.toUpperCase()) };
    }
  }
  // 2. отправка человеку — до 6.2 только заглушка
  const send = SEND.exec(text);
  if (send && (/^\p{Lu}/u.test(send[2]!) || KIN.test(send[2]!))) return { target: 'message', text, note: "Messages aren't set up yet — send it to Life instead" };
  // класс A и одобрения голосом не делаются — Life получит текст
  if (CLASS_A.test(text)) return { target: 'chat', agent: 'life', text };
  // 3. вопрос — Life
  if (text.endsWith('?') || QUESTION.test(text)) return { target: 'chat', agent: 'life', text };
  // 4. трата
  if (parseMoneyLine(text, o.moneyTags ?? [])) return { target: 'money', text };
  // 5. событие: диапазон времени или «встреча»
  const ev = quickAdd(text, o.now, o.tz, [], 'event');
  if ((ev.end && ev.due?.time) || (MEETING.test(text) && ev.due)) return { target: 'event', text };
  // 6–7. todo: с датой и напоминанием — разберёт быстрый ввод, без даты — в inbox
  return { target: 'todo', text };
}
