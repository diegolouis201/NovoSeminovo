import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { runCostUsd, usdToBrlRate, type AiRunRecord } from "./ai-usage";
import { brtDayStart } from "./brt";
import { PUBLIC_AI_PREFIX, sumByBrtDay } from "./public-ai-budget";

export { brtDay, brtDayStart, brtHour } from "./brt";

// Teto diário de gasto com IA dos agentes da operação (aprovado: R$ 15/dia).
// Os usos que já existiam (chat, moderação, Arquiteto) têm limites próprios e
// não entram nessa conta, mas aparecem no custo do painel.
export function dailyBudgetBrl(): number {
  const value = Number(process.env.AGENT_DAILY_BUDGET_BRL);
  return Number.isFinite(value) && value >= 0 ? value : 15;
}

export const AGENT_FEATURE_PREFIX = "agente:";

@Injectable()
export class UsageService {
  constructor(private readonly prisma: PrismaService) {}

  async record(run: AiRunRecord): Promise<void> {
    const usd = runCostUsd(run);
    await this.prisma.agentRun.create({
      data: {
        feature: run.feature,
        taskId: run.taskId,
        model: run.model,
        inputTokens: run.usage.input,
        outputTokens: run.usage.output,
        cacheReadTokens: run.usage.cacheRead,
        cacheWriteTokens: run.usage.cacheWrite,
        costUsd: usd,
        costBrl: usd * usdToBrlRate(),
        durationMs: run.durationMs,
        error: run.error,
      },
    });
  }

  async agentSpentTodayBrl(now = new Date()): Promise<number> {
    const result = await this.prisma.agentRun.aggregate({
      where: { createdAt: { gte: brtDayStart(now) }, feature: { startsWith: AGENT_FEATURE_PREFIX } },
      _sum: { costBrl: true },
    });
    return Number(result._sum.costBrl ?? 0);
  }

  // Gasto estimado com IA das páginas públicas (usos "publico:...") entre start e end.
  async publicSpentBrl(start: Date, end: Date): Promise<number> {
    const result = await this.prisma.agentRun.aggregate({
      where: { createdAt: { gte: start, lt: end }, feature: { startsWith: PUBLIC_AI_PREFIX } },
      _sum: { costBrl: true },
    });
    return Number(result._sum.costBrl ?? 0);
  }

  // Gasto público dia a dia (Brasília) dos últimos `days` dias, hoje incluído.
  async publicSpendLastDays(days: number, now = new Date()): Promise<{ day: string; brl: number }[]> {
    const since = new Date(brtDayStart(now).getTime() - (days - 1) * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.agentRun.findMany({
      where: { createdAt: { gte: since }, feature: { startsWith: PUBLIC_AI_PREFIX } },
      select: { createdAt: true, costBrl: true },
    });
    return sumByBrtDay(rows.map((row) => ({ createdAt: row.createdAt, costBrl: Number(row.costBrl) })), days, now);
  }

  async taskSpentBrl(taskId: string): Promise<number> {
    const result = await this.prisma.agentRun.aggregate({ where: { taskId }, _sum: { costBrl: true } });
    return Number(result._sum.costBrl ?? 0);
  }

  // Agente só começa uma tarefa com IA se o gasto do dia ainda está abaixo do teto.
  async canSpend(now = new Date()): Promise<boolean> {
    return (await this.agentSpentTodayBrl(now)) < dailyBudgetBrl();
  }
}
