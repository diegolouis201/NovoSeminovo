import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { AutoModerationService } from "./auto-moderation.service";
import { ReviewModerationService } from "../reviews/review-moderation.service";
import { publicAiBudget } from "../operations/public-ai-budget";

// Moderação automática de anúncio e avaliação: a IA analisa o que um
// visitante publicou (sem pagar pela análise), então entra no teto diário de
// IA pública. Batido o teto, nada é decidido: o item continua na fila (para a
// próxima rodada, no dia seguinte, ou para o admin moderar à mão).

const fakeClient = () => {
  const calls: unknown[] = [];
  return { calls, client: { messages: { create: async (call: unknown) => (calls.push(call), { content: [] }) } } };
};

describe("Teto de IA pública batido: moderação automática espera", () => {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = "chave-falsa-de-teste";
    publicAiBudget.reset();
    publicAiBudget.configure({ loadSpent: async () => 20, notify: async () => undefined, now: () => new Date() });
  });
  afterEach(() => {
    publicAiBudget.configure(undefined);
    publicAiBudget.reset();
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  });

  test("anúncio: não chama a IA, não marca como analisado nem aprova/recusa", async () => {
    const updates: unknown[] = [];
    const decisions: unknown[] = [];
    const listing = { id: "l1", type: "vehicle", title: "Gol", description: "Carro", price: 1, city: "BH", state: "MG", owner: null, partner: null, vehicleDetails: null, propertyDetails: null, photos: [{ id: "f1", url: "/uploads/x.jpg" }] };
    const prisma = { listing: { update: async (arg: unknown) => void updates.push(arg), findMany: async () => [listing] } };
    const service = new AutoModerationService(prisma as never, { applyModeration: async (...args: unknown[]) => void decisions.push(args) } as never);
    const fake = fakeClient();
    (service as unknown as { client: unknown }).client = fake.client;
    await service.sweep();
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(updates, []);
    assert.deepEqual(decisions, []);
  });

  test("avaliação: não chama a IA e continua pendente", async () => {
    const updates: unknown[] = [];
    const prisma = { review: { findMany: async () => [{ id: "r1", rating: 5, comment: "Ótimo atendimento" }], update: async (arg: unknown) => void updates.push(arg) } };
    const service = new ReviewModerationService(prisma as never);
    const fake = fakeClient();
    (service as unknown as { client: unknown }).client = fake.client;
    await service.moderatePending();
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(updates, []);
  });
});
