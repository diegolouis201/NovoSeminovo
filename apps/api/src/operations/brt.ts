// Brasil sem horário de verão desde 2019: o dia de Brasília (America/Sao_Paulo) é UTC−3.
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000;

export function brtDay(date = new Date()): string {
  return new Date(date.getTime() - BRT_OFFSET_MS).toISOString().slice(0, 10);
}

export function brtDayStart(date = new Date()): Date {
  return new Date(Date.parse(`${brtDay(date)}T00:00:00Z`) + BRT_OFFSET_MS);
}

export function brtHour(date = new Date()): number {
  return new Date(date.getTime() - BRT_OFFSET_MS).getUTCHours();
}
