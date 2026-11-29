import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { PrismaService } from "../prisma/prisma.service";
import type { NotificationsService } from "../notifications/notifications.service";
import type { AdminOverviewService } from "../admin/overview.service";
import { aiContext, trackedAnthropic, usdToBrlRate } from "./ai-usage";
import {
  PUBLIC_AI_PREFIX,
  PublicAiBudget,
  publicAiDailyBudgetBrl,
  publicAiUnavailableMessage,
  sumByBrtDay,
} from "./public-ai-budget";
import { GoalsService } from "./goals.service";
import { OperationsService } from "./operations.service";
import { TaskQueueService } from "./task-queue.service";
import { OpsToolsService } from "./tools.service";
import { UsageService } from "./usage.service";

// Teto diário de gasto com IA nas páginas públicas (decisão do Diego,
// 29/11/2026: R$ 20/dia). Conta só o que um visitante consegue disparar sem
// pagar; agentes da operação, vendedores IA e assistente do admin ficam fora.

const withDb = Boolean(process.env.DATABASE_URL);
const at = (iso: string) => () => new Date(iso);

describe("Teto de IA das páginas públicas (regras)", () => {
  const previousCap = process.env.PUBLIC_AI_DAILY_BUDGET_BRL;
  afterEach(() => {
    if (previousCap === undefined) delete process.env.PUBLIC_AI_DAILY_BUDGET_BRL;
    else process.env.PUBLIC_AI_DAILY_BUDGET_BRL = previousCap;
  });

  test("teto padrão R$ 20 e configurável por variável", () => {
    delete process.env.PUBLIC_AI_DAILY_BUDGET_BRL;
    assert.equal(publicAiDailyBudgetBrl(), 20);
    process.env.PUBLIC_AI_DAILY_BUDGET_BRL = "35.5";
    assert.equal(publicAiDailyBudgetBrl(), 35.5);
    process.env.PUBLIC_AI_DAILY_BUDGET_BRL = "lixo";
    assert.equal(publicAiDailyBudgetBrl(), 20);
  });

  test("câmbio padrão conservador de R$ 6,00 e configurável", () => {
    const previous = process.env.AI_USD_BRL;
    try {
      delete process.env.AI_USD_BRL;
      assert.equal(usdToBrlRate(), 6);
      process.env.AI_USD_BRL = "5.2";
      assert.equal(usdToBrlRate(), 5.2);
    } finally {
      if (previous === undefined) delete process.env.AI_USD_BRL;
      else process.env.AI_USD_BRL = previous;
    }
  });

  test("soma por dia no horário de Brasília (23h59 fica no dia anterior, 00h00 no seguinte)", () => {
    const rows = [
      { createdAt: new Date("2026-11-29T02:59:59Z"), costBrl: 1.5 }, // 28/11 23:59 em Brasília
      { createdAt: new Date("2026-11-29T03:00:00Z"), costBrl: 2 }, // 29/11 00:00
      { createdAt: new Date("2026-11-29T20:00:00Z"), costBrl: 0.25 },
      { createdAt: new Date("2026-11-27T12:00:00Z"), costBrl: 4 },
    ];
    const days = sumByBrtDay(rows, 3, new Date("2026-11-29T15:00:00Z"));
    assert.deepEqual(days, [
      { day: "2026-11-27", brl: 4 },
      { day: "2026-11-28", brl: 1.5 },
      { day: "2026-11-29", brl: 2.25 },
    ]);
  });

  test("mensagem para o visitante não fala em orçamento e aponta o WhatsApp do site", () => {
    const web = publicAiUnavailableMessage();
    assert.match(web, /indisponível agora/);
    assert.match(web, /\(31\) 93618-7896/);
    assert.doesNotMatch(web, /orçamento|teto|gasto|limite/i);
    const whatsapp = publicAiUnavailableMessage("O assistente", "whatsapp");
    assert.doesNotMatch(whatsapp, /93618/);
    assert.match(whatsapp, /contato/);
  });
});

describe("Teto de IA das páginas públicas (bloqueio)", () => {
  let budget: PublicAiBudget;
  let notices: { level: number; spentBrl: number; capBrl: number; day: string }[];
  const previousCap = process.env.PUBLIC_AI_DAILY_BUDGET_BRL;

  beforeEach(() => {
    delete process.env.PUBLIC_AI_DAILY_BUDGET_BRL;
    budget = new PublicAiBudget();
    notices = [];
  });
  afterEach(() => {
    if (previousCap === undefined) delete process.env.PUBLIC_AI_DAILY_BUDGET_BRL;
    else process.env.PUBLIC_AI_DAILY_BUDGET_BRL = previousCap;
  });

  const hooks = (spent: (start: Date, end: Date) => number | Promise<number>, now: () => Date) => ({
    loadSpent: async (start: Date, end: Date) => spent(start, end),
    notify: async (notice: { level: number; spentBrl: number; capBrl: number; day: string }) => void notices.push(notice),
    now,
  });

  test("abaixo do teto: chama a IA marcada como uso público", async () => {
    budget.configure(hooks(() => 3, at("2026-11-29T15:00:00Z")));
    let feature: string | undefined;
    const result = await budget.run("carro-ideal", async () => ((feature = aiContext.getStore()?.feature), "com IA"), () => "sem IA");
    assert.equal(result, "com IA");
    assert.equal(feature, `${PUBLIC_AI_PREFIX}carro-ideal`);
  });

  test("gasto do dia chegou a R$ 20: não chama a IA e devolve o resultado sem IA", async () => {
    budget.configure(hooks(() => 20, at("2026-11-29T15:00:00Z")));
    let called = 0;
    const result = await budget.run("vitrine", async () => (called++, "com IA"), () => "ordem padrão");
    assert.equal(result, "ordem padrão");
    assert.equal(called, 0);
    assert.equal(budget.snapshot().blocked, true);
  });

  test("o gasto registrado durante o dia fecha a porta na hora", async () => {
    budget.configure(hooks(() => 0, at("2026-11-29T15:00:00Z")));
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "com IA");
    budget.noteSpend(`${PUBLIC_AI_PREFIX}assistente-comprador`, 19.99, new Date("2026-11-29T15:00:00Z"));
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "com IA");
    budget.noteSpend(`${PUBLIC_AI_PREFIX}assistente-comprador`, 0.02, new Date("2026-11-29T15:00:00Z"));
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "sem IA");
  });

  test("teto configurado em 0 desliga a IA pública", async () => {
    process.env.PUBLIC_AI_DAILY_BUDGET_BRL = "0";
    budget.configure(hooks(() => 0, at("2026-11-29T15:00:00Z")));
    let called = 0;
    assert.equal(await budget.run("vitrine", async () => (called++, "x"), () => "sem IA"), "sem IA");
    assert.equal(called, 0);
  });

  test("chamadas internas não contam nem bloqueiam", async () => {
    budget.configure(hooks(() => 0, at("2026-11-29T15:00:00Z")));
    budget.noteSpend("agente:diretor", 500, new Date("2026-11-29T15:00:00Z"));
    budget.noteSpend("agente:vendedor:nina", 500, new Date("2026-11-29T15:00:00Z"));
    budget.noteSpend("assistentes", 500, new Date("2026-11-29T15:00:00Z"));
    assert.equal(budget.snapshot().spentBrl, 0);
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "com IA");
  });

  test("vira o dia à meia-noite de Brasília: lê o gasto do dia novo e reabre", async () => {
    let now = new Date("2026-11-30T02:59:00Z"); // 29/11 23:59 em Brasília
    const windows: string[] = [];
    budget.configure(
      hooks(
        (start, end) => {
          windows.push(`${start.toISOString()}→${end.toISOString()}`);
          return start.toISOString() === "2026-11-29T03:00:00.000Z" ? 25 : 0;
        },
        () => now,
      ),
    );
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "sem IA");
    now = new Date("2026-11-30T03:00:00Z"); // 30/11 00:00
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "com IA");
    assert.deepEqual(windows, ["2026-11-29T03:00:00.000Z→2026-11-30T03:00:00.000Z", "2026-11-30T03:00:00.000Z→2026-12-01T03:00:00.000Z"]);
  });

  test("gasto de ontem que chega depois da meia-noite não entra no dia novo", async () => {
    budget.configure(hooks(() => 0, at("2026-11-30T03:10:00Z")));
    await budget.run("vitrine", async () => "x", () => "y");
    budget.noteSpend(`${PUBLIC_AI_PREFIX}vitrine`, 30, new Date("2026-11-30T02:59:00Z"));
    assert.equal(budget.snapshot().spentBrl, 0);
  });

  test("chamadas ao mesmo tempo: no máximo uma passa do teto (reserva por chamada)", async () => {
    process.env.PUBLIC_AI_DAILY_BUDGET_BRL = "1";
    budget.configure(hooks(() => 0, at("2026-11-29T15:00:00Z")));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let admitted = 0;
    const runs = Array.from({ length: 6 }, () =>
      budget.run("assistente-comprador", async () => {
        admitted++;
        await gate;
        return "com IA";
      }, () => "sem IA"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const results = await Promise.all(runs);
    // Reserva de R$ 0,60 por mensagem do assistente: a 1ª fica abaixo do
    // teto, a 2ª é a única que passa, as outras esperam o dia seguinte.
    assert.equal(admitted, 2);
    assert.equal(results.filter((r) => r === "sem IA").length, 4);
    assert.equal(budget.snapshot().reservedBrl, 0);
  });

  test("banco fora do ar ao ler o gasto: não arrisca, fica sem IA e tenta de novo depois", async () => {
    let fail = true;
    budget.configure(hooks(() => {
      if (fail) throw new Error("banco fora");
      return 0;
    }, at("2026-11-29T15:00:00Z")));
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "sem IA");
    fail = false;
    assert.equal(await budget.run("vitrine", async () => "com IA", () => "sem IA"), "com IA");
  });

  test("erro da IA não prende a reserva", async () => {
    budget.configure(hooks(() => 0, at("2026-11-29T15:00:00Z")));
    await assert.rejects(budget.run("vitrine", async () => { throw new Error("falhou"); }, () => "sem IA"));
    assert.equal(budget.snapshot().reservedBrl, 0);
  });

  test("aviso de 80% e de 100% uma vez só por dia, e de novo no dia seguinte", async () => {
    let now = new Date("2026-11-29T15:00:00Z");
    budget.configure(hooks(() => 0, () => now));
    await budget.run("vitrine", async () => "x", () => "y");
    budget.noteSpend(`${PUBLIC_AI_PREFIX}vitrine`, 15.5, now);
    assert.equal(notices.length, 0);
    budget.noteSpend(`${PUBLIC_AI_PREFIX}vitrine`, 0.5, now);
    budget.noteSpend(`${PUBLIC_AI_PREFIX}vitrine`, 1, now);
    await budget.run("vitrine", async () => "x", () => "y");
    assert.deepEqual(notices.map((n) => n.level), [80]);
    assert.equal(notices[0]!.capBrl, 20);
    assert.equal(notices[0]!.day, "2026-11-29");
    budget.noteSpend(`${PUBLIC_AI_PREFIX}vitrine`, 4, now);
    await budget.run("vitrine", async () => "x", () => "y");
    await budget.run("vitrine", async () => "x", () => "y");
    assert.deepEqual(notices.map((n) => n.level), [80, 100]);
    assert.equal(notices[1]!.spentBrl, 21);

    now = new Date("2026-11-30T15:00:00Z");
    await budget.run("vitrine", async () => "x", () => "y");
    budget.noteSpend(`${PUBLIC_AI_PREFIX}vitrine`, 25, now);
    assert.deepEqual(notices.map((n) => `${n.day}:${n.level}`), ["2026-11-29:80", "2026-11-29:100", "2026-11-30:100"]);
  });

  test("custo de cada chamada pública vem dos tokens da resposta da API (cliente registrado)", async () => {
    const fake: Server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } }));
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const previous = { url: process.env.ANTHROPIC_BASE_URL, rate: process.env.AI_USD_BRL };
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    process.env.AI_USD_BRL = "6";
    const { publicAiBudget } = await import("./public-ai-budget");
    publicAiBudget.reset();
    publicAiBudget.configure({ loadSpent: async () => 0, notify: async () => undefined, now: () => new Date() });
    try {
      const client = trackedAnthropic("teste", "chave-falsa");
      const ask = () => client.messages.create({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [{ role: "user", content: "oi" }] });
      await publicAiBudget.run("vitrine", ask, () => undefined);
      // Interna: não entra na conta do público.
      await aiContext.run({ feature: "agente:diretor" }, ask);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // 1 M de entrada × US$ 2 + 100 mil de saída × US$ 10/M = US$ 3 → R$ 18.
      assert.equal(Number(publicAiBudget.snapshot().spentBrl.toFixed(4)), 18);
    } finally {
      publicAiBudget.configure(undefined);
      publicAiBudget.reset();
      fake.close();
      if (previous.url === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previous.url;
      if (previous.rate === undefined) delete process.env.AI_USD_BRL;
      else process.env.AI_USD_BRL = previous.rate;
    }
  });
});

describe("Teto de IA das páginas públicas (banco local)", { skip: !withDb && "sem DATABASE_URL" }, () => {
  const prisma = new PrismaService();
  const notifications = {
    notify: async (userId: string, type: string, payload: Record<string, unknown>) => {
      await prisma.notification.create({ data: { userId, type, payload: payload as object } });
    },
  } as unknown as NotificationsService;
  const overview = { overview: async () => ({ listings: {}, revenue: { months: [] }, engagement: {}, users: {}, origins: [], ai: {} }) } as unknown as AdminOverviewService;
  const queue = new TaskQueueService(prisma);
  const goals = new GoalsService(prisma, overview);
  const tools = new OpsToolsService(prisma, notifications, overview, queue, goals);
  const usage = new UsageService(prisma);
  const operations = new OperationsService(prisma, notifications, overview, queue, tools, usage, goals);
  const tag = `teto-publico-${Date.now()}`;
  // Dia de teste no passado: as chamadas "de hoje" de outros testes rodando
  // ao mesmo tempo não mexem nestas somas, e estas linhas não entram nas
  // contas "de hoje em diante" deles (ex.: teto dos agentes).
  const day = "2020-03-10";
  const dayStart = new Date("2020-03-10T03:00:00Z");
  let adminId = "";

  before(async () => {
    await prisma.$connect();
    adminId = (await prisma.user.create({ data: { name: "Admin teto", email: `${tag}@teste.local`, role: "admin" } })).id;
    const run = (feature: string, costBrl: number, iso: string) => ({
      feature: `${feature}`,
      model: "claude-sonnet-5-5",
      inputTokens: 1,
      outputTokens: 1,
      costUsd: costBrl / 6,
      costBrl,
      createdAt: new Date(iso),
      taskId: tag,
    });
    await prisma.agentRun.createMany({
      data: [
        run("publico:vitrine", 1.25, "2020-03-10T03:00:00Z"),
        run("publico:assistente-comprador", 2.5, "2020-03-11T02:59:59Z"),
        run("publico:carro-ideal", 9, "2020-03-10T02:59:59Z"), // 09/03 em Brasília
        run("agente:diretor", 100, "2020-03-10T12:00:00Z"),
        run("assistentes", 100, "2020-03-10T12:00:00Z"),
      ],
    });
  });

  after(async () => {
    await prisma.agentRun.deleteMany({ where: { taskId: tag } });
    await prisma.notification.deleteMany({ where: { type: "ops_alert", payload: { path: ["source"], equals: "ia-publica" }, createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } } });
    await prisma.notification.deleteMany({ where: { userId: adminId } });
    await prisma.user.deleteMany({ where: { id: adminId } });
    await prisma.$disconnect();
  });

  test("gasto do dia soma só as chamadas públicas, no dia de Brasília", async () => {
    const end = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    assert.equal(await usage.publicSpentBrl(dayStart, end), 3.75);
  });

  test("últimos 7 dias, dia a dia", async () => {
    const days = await usage.publicSpendLastDays(7, new Date("2020-03-10T20:00:00Z"));
    assert.equal(days.length, 7);
    assert.deepEqual(days.slice(-2), [
      { day: "2020-03-09", brl: 9 },
      { day: day, brl: 3.75 },
    ]);
  });

  test("aviso vai para o admin uma vez por dia e nível, mesmo depois de a API reiniciar", async () => {
    const notice = { level: 80 as const, spentBrl: 16.2, capBrl: 20, day };
    await operations.alertPublicAi(notice);
    await operations.alertPublicAi(notice); // "reinício": memória vazia, confere no banco
    await operations.alertPublicAi({ ...notice, level: 100, spentBrl: 20.1 });
    const mine = await prisma.notification.findMany({ where: { userId: adminId, type: "ops_alert" }, orderBy: { createdAt: "asc" } });
    assert.equal(mine.length, 2);
    const [first, second] = mine.map((n) => n.payload as { title: string; body: string; key: string });
    assert.equal(first!.key, `ia-publica:${day}:80`);
    assert.match(first!.body, /R\$ 16,20 de R\$ 20,00/);
    assert.equal(second!.key, `ia-publica:${day}:100`);
    assert.match(second!.title, /parou/);
  });

  test("painel da operação mostra o gasto público de hoje, os 7 dias e o teto", async () => {
    const summary = await operations.summary();
    assert.equal(summary.publicAi.dailyBrl, 20);
    assert.equal(summary.publicAi.last7Days.length, 7);
    assert.equal(typeof summary.publicAi.todayBrl, "number");
    assert.equal(summary.publicAi.estimate, true);
  });
});
