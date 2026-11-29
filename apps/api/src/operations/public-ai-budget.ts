import { Logger } from "@nestjs/common";
import { addAiCostListener, aiContext } from "./ai-usage";
import { brtDay, brtDayStart } from "./brt";

// Teto diário de gasto com IA nas páginas públicas (decisão do Diego,
// 29/11/2026: R$ 20 por dia). Vale só para o que um visitante (anônimo ou
// com conta comum: comprador, anunciante, loja) consegue disparar sem pagar
// pela chamada: assistente do site e do WhatsApp, assistente da loja, carro e
// imóvel ideal, vitrine, rascunho/importação de anúncio, CRLV, organizar
// fotos e Arquiteto (texto e imagem). Agentes da operação, vendedores IA e o
// assistente do admin ficam fora (têm teto próprio ou são da equipe), assim
// como os usos de segurança — moderação automática e borrar placa — que
// nunca param (runAsSecurityAi em ai-usage.ts, etiqueta "seguranca:...").
//
// Como funciona: cada chamada pública roda dentro de publicAiBudget.run(),
// que marca a chamada como "publico:<uso>" (o custo vai para agent_runs com
// esse nome) e só deixa passar se o gasto estimado do dia (horário de
// Brasília) mais as reservas das chamadas em andamento estiver abaixo do teto.
// Batido o teto, quem chamou recebe o caminho sem IA (onBlocked). Reabre à
// meia-noite de Brasília.
//
// Concorrência: a checagem e a reserva acontecem juntas, sem espera no meio
// (a API roda num processo só). Cada chamada reserva uma estimativa
// conservadora (RESERVE_BRL) até terminar; o estouro possível é a diferença
// entre o custo real e a reserva das chamadas que já estavam em andamento —
// na prática, no máximo uma chamada passa do teto.

export const PUBLIC_AI_PREFIX = "publico:";

export function isPublicAiFeature(feature: string): boolean {
  return feature.startsWith(PUBLIC_AI_PREFIX);
}

export function publicAiDailyBudgetBrl(): number {
  const raw = process.env.PUBLIC_AI_DAILY_BUDGET_BRL;
  const value = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 20;
}

// Reserva por chamada (R$), até o custo real chegar. Conversa com ferramentas
// (várias rodadas) e visão com várias fotos custam mais que uma resposta só.
const RESERVE_BRL: Record<string, number> = {
  "assistente-comprador": 0.6,
  "assistente-loja": 0.6,
  arquiteto: 1.5,
  "organizar-fotos": 1,
};
const DEFAULT_RESERVE_BRL = 0.3;

const DEFAULT_HUMAN_WHATSAPP = "5531936187896";

function whatsappLabel(): string {
  const digits = (process.env.AGENT_HUMAN_WHATSAPP ?? DEFAULT_HUMAN_WHATSAPP).replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
  const match = digits.match(/^(\d{2})(\d{4,5})(\d{4})$/);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : digits;
}

// O que o visitante lê quando a IA pública está parada. Nunca fala em teto,
// gasto ou orçamento: só que está indisponível e por onde falar com a gente.
export function publicAiUnavailableMessage(what = "O assistente", channel: "web" | "whatsapp" = "web", extra = ""): string {
  const contact =
    channel === "whatsapp"
      ? "Tente de novo mais tarde ou fale com a gente pela página de contato: novoseminovo.com.br/contato."
      : `Fale com a gente pelo WhatsApp ${whatsappLabel()}.`;
  return `${what} está indisponível agora.${extra ? ` ${extra}` : ""} ${contact}`;
}

export type PublicAiNotice = { level: 80 | 100; spentBrl: number; capBrl: number; day: string };

export type PublicAiHooks = {
  // Gasto já registrado (agent_runs) entre start e end — chamado uma vez por dia.
  loadSpent: (start: Date, end: Date) => Promise<number>;
  // Aviso ao dono ao passar de 80% e ao bater 100% (uma vez por dia cada).
  notify: (notice: PublicAiNotice) => Promise<void>;
  now?: () => Date;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export class PublicAiBudget {
  private readonly logger = new Logger("PublicAiBudget");
  private hooks?: PublicAiHooks;
  private day = "";
  private spent = 0;
  private reserved = 0;
  private loading?: Promise<boolean>;
  private notified = new Set<number>();

  configure(hooks: PublicAiHooks | undefined): void {
    this.hooks = hooks;
    this.day = "";
  }

  // Só para testes: volta ao estado inicial.
  reset(): void {
    this.day = "";
    this.spent = 0;
    this.reserved = 0;
    this.loading = undefined;
    this.notified = new Set();
  }

  private now(): Date {
    return this.hooks?.now?.() ?? new Date();
  }

  snapshot(): { day: string; spentBrl: number; reservedBrl: number; capBrl: number; blocked: boolean } {
    const capBrl = publicAiDailyBudgetBrl();
    return { day: this.day, spentBrl: this.spent, reservedBrl: this.reserved, capBrl, blocked: capBrl <= 0 || this.spent + this.reserved >= capBrl };
  }

  // Garante que o gasto em memória é o do dia de hoje (Brasília). Devolve
  // false se não deu para ler o gasto do banco — aí não arrisca.
  private async sync(now: Date): Promise<boolean> {
    const day = brtDay(now);
    if (day !== this.day) {
      this.day = day;
      this.spent = 0;
      this.notified = new Set();
      const start = brtDayStart(now);
      const load = this.hooks?.loadSpent;
      this.loading = load
        ? load(start, new Date(start.getTime() + DAY_MS)).then(
            (value) => {
              if (this.day === day) this.spent += Number(value) || 0;
              return true;
            },
            (error: unknown) => {
              this.logger.warn(`Não consegui ler o gasto de IA pública de hoje: ${error}`);
              if (this.day === day) this.day = "";
              return false;
            },
          )
        : Promise.resolve(true);
    }
    return (await this.loading) ?? true;
  }

  async run<T>(use: string, call: () => Promise<T>, onBlocked: () => T | Promise<T>): Promise<T> {
    const feature = `${PUBLIC_AI_PREFIX}${use}`;
    const ok = await this.sync(this.now());
    const cap = publicAiDailyBudgetBrl();
    // Checagem e reserva sem nenhum await no meio: duas chamadas nunca veem a mesma folga.
    if (!ok || cap <= 0 || this.spent + this.reserved >= cap) {
      this.checkNotices();
      return onBlocked();
    }
    const reserve = RESERVE_BRL[use] ?? DEFAULT_RESERVE_BRL;
    this.reserved += reserve;
    try {
      return await aiContext.run({ feature }, call);
    } finally {
      this.reserved = Math.max(0, this.reserved - reserve);
    }
  }

  // Custo de uma chamada que acabou de voltar (tokens da resposta × preço).
  noteSpend(feature: string, brl: number, at: Date = this.now()): void {
    if (!isPublicAiFeature(feature) || !Number.isFinite(brl) || brl <= 0) return;
    if (!this.day || brtDay(at) !== this.day) return;
    this.spent += brl;
    this.checkNotices();
  }

  private checkNotices(): void {
    const cap = publicAiDailyBudgetBrl();
    if (cap <= 0 || !this.day || !this.hooks) return;
    const level = this.spent >= cap ? 100 : this.spent >= cap * 0.8 ? 80 : 0;
    if (!level || this.notified.has(level)) return;
    // Pulou direto para 100%: o aviso de 80% não sai mais hoje.
    this.notified.add(80);
    if (level === 100) this.notified.add(100);
    const notice: PublicAiNotice = { level, spentBrl: this.spent, capBrl: cap, day: this.day };
    void this.hooks.notify(notice).catch((error: unknown) => this.logger.warn(`Aviso do teto de IA pública falhou: ${error}`));
  }
}

export const publicAiBudget = new PublicAiBudget();

addAiCostListener((feature, brl, at) => publicAiBudget.noteSpend(feature, brl, at));

// Soma do gasto dia a dia (Brasília) dos últimos `days` dias até `now`.
export function sumByBrtDay(rows: { createdAt: Date; costBrl: number }[], days: number, now = new Date()): { day: string; brl: number }[] {
  const start = brtDayStart(now).getTime() - (days - 1) * DAY_MS;
  const result = Array.from({ length: days }, (_, index) => ({ day: brtDay(new Date(start + index * DAY_MS)), brl: 0 }));
  const byDay = new Map(result.map((entry) => [entry.day, entry]));
  for (const row of rows) {
    const entry = byDay.get(brtDay(row.createdAt));
    if (entry) entry.brl += Number(row.costBrl) || 0;
  }
  for (const entry of result) entry.brl = Math.round(entry.brl * 10_000) / 10_000;
  return result;
}
