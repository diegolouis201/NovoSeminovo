import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { AutoModerationService } from "./auto-moderation.service";
import { ReviewModerationService } from "../reviews/review-moderation.service";
import { publicAiBudget } from "../operations/public-ai-budget";
import { aiContext } from "../operations/ai-usage";

// Moderação automática de anúncio e avaliação: é segurança do site, então
// fica FORA do teto diário de IA pública (decisão do Diego, 29/11/2026). Com
// o teto batido ela continua rodando; o custo é registrado como
// "seguranca:..." (aparece no painel, não soma no teto).

const fakeClient = (input: Record<string, unknown>) => {
  const calls: unknown[] = [];
  const features: (string | undefined)[] = [];
  return {
    calls,
    features,
    client: {
      messages: {
        create: async (call: unknown) => {
          calls.push(call);
          features.push(aiContext.getStore()?.feature);
          return { content: [{ type: "tool_use", id: "t1", name: "registrar_decisao", input }], stop_reason: "tool_use" };
        },
      },
    },
  };
};

describe("Teto de IA pública batido: moderação automática continua", () => {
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

  test("anúncio: a IA analisa e a decisão é aplicada, com etiqueta de segurança", async () => {
    const decisions: unknown[] = [];
    const listing = { id: "l1", type: "vehicle", title: "Gol", description: "Carro", price: 1, city: "BH", state: "MG", owner: null, partner: null, vehicleDetails: null, propertyDetails: null, photos: [{ id: "f1", url: "/uploads/x.jpg" }] };
    const prisma = { listing: { update: async () => undefined, findMany: async () => [listing] } };
    const service = new AutoModerationService(prisma as never, { applyModeration: async (...args: unknown[]) => void decisions.push(args) } as never);
    const fake = fakeClient({ decisao: "aprovar" });
    // decide() de verdade lê as fotos do disco; aqui só chama o modelo falso.
    (service as unknown as { decide: (l: unknown) => Promise<unknown> }).decide = async () => {
      await fake.client.messages.create({});
      return { decision: "approve" };
    };
    await service.sweep();
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.features, ["seguranca:moderacao-anuncio"]);
    assert.deepEqual(decisions, [["l1", "approve", undefined]]);
  });

  test("avaliação: a IA modera e a avaliação sai da fila, com etiqueta de segurança", async () => {
    const updates: { data: { status?: string } }[] = [];
    const prisma = { review: { findMany: async () => [{ id: "r1", rating: 5, comment: "Ótimo atendimento" }], update: async (arg: { data: { status?: string } }) => void updates.push(arg), findUnique: async () => null } };
    const service = new ReviewModerationService(prisma as never);
    const fake = fakeClient({ decisao: "aprovar" });
    (service as unknown as { client: unknown }).client = fake.client;
    await service.moderatePending();
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.features, ["seguranca:moderacao-avaliacao"]);
    assert.equal(updates[0]?.data.status, "approved");
  });
});
