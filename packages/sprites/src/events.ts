// AgentEvent → состояние кота. Тип требует строку для каждого события core: новое событие без маппинга не скомпилируется.
import type { AgentEventType } from '@kityz/core';
import { manifest } from './manifest.ts';

export const EVENT_STATE: Record<AgentEventType, string> = manifest.events;
export const eventState = (type: AgentEventType): string => EVENT_STATE[type];
