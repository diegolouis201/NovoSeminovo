import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ServiceUnavailableException } from "@nestjs/common";
import type { AgentConversation } from "@novoseminovo/db";
import { AgentsService } from "./agents.service";
import { ArchitectService } from "../architect/architect.service";
import { publicAiBudget } from "../operations/public-ai-budget";

// Teto diário de IA das páginas públicas: assistente do comprador (site e
// WhatsApp), da loja e Arquiteto param sem chamar o modelo; o assistente do
// admin é uso interno e continua funcionando.

function fakeClient() {
  const calls: unknown[] = [];
  return {
    calls,
    client: { messages: { create: async (call: unknown) => (calls.push(call), { content: [{ type: "text", text: "Olá!" }], stop_reason: "end_turn" }) } },
  };
}

function agentsWith(client: unknown, user?: { name: string; role: string; status: string; phone: null }) {
  const prisma = {
    user: { findUnique: async () => user ?? null },
    partner: { findFirst: async () => ({ id: "p1", legalName: "Loja", type: "dealership", slug: "loja" }) },
    agentConversation: { update: async () => ({}) },
  };
  const service = new AgentsService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  (service as unknown as { client: unknown }).client = client;
  return service;
}

const conversation = (kind: string, channel = "web", userId: string | null = null) =>
  ({ id: `c-${kind}`, kind, channel, userId, externalId: channel === "whatsapp" ? "5531999990000" : null, messages: [], turnCount: 0 }) as unknown as AgentConversation;

describe("Teto de IA pública batido: assistentes", () => {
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

  test("comprador no site: aviso amigável com o WhatsApp, modelo não é chamado", async () => {
    const fake = fakeClient();
    const error = await agentsWith(fake.client).respond(conversation("buyer"), "Quero um carro").catch((e: unknown) => e);
    assert.ok(error instanceof ServiceUnavailableException);
    assert.match(error.message, /O assistente está indisponível agora\. Fale com a gente pelo WhatsApp \(31\) 93618-7896/);
    assert.doesNotMatch(error.message, /orçamento|teto|gasto/i);
    assert.equal(fake.calls.length, 0);
  });

  test("comprador no WhatsApp: aviso sem mandar falar no próprio WhatsApp", async () => {
    const fake = fakeClient();
    const error = await agentsWith(fake.client).respond(conversation("buyer", "whatsapp"), "Oi").catch((e: unknown) => e);
    assert.ok(error instanceof ServiceUnavailableException);
    assert.doesNotMatch(error.message, /93618/);
    assert.equal(fake.calls.length, 0);
  });

  test("assistente da loja (conta comum do site) também para", async () => {
    const fake = fakeClient();
    const service = agentsWith(fake.client, { name: "Lojista", role: "partner", status: "active", phone: null });
    await assert.rejects(service.respond(conversation("partner", "web", "u1"), "Resumo"), ServiceUnavailableException);
    assert.equal(fake.calls.length, 0);
  });

  test("assistente do admin é interno: continua respondendo com o teto batido", async () => {
    const fake = fakeClient();
    const service = agentsWith(fake.client, { name: "Diego", role: "admin", status: "active", phone: null });
    const reply = await service.respond(conversation("admin", "web", "u-admin"), "Resumo do dia");
    assert.equal(reply.reply, "Olá!");
    assert.equal(fake.calls.length, 1);
  });

  test("Arquiteto: aviso amigável, modelo não é chamado", async () => {
    const fake = fakeClient();
    const prisma = {
      architectSession: { findUnique: async () => ({ id: "s1", userId: "u1", messages: [], listing: { photos: [], propertyDetails: null }, images: [] }) },
      architectImage: { count: async () => 0 },
    };
    const architect = new ArchitectService(prisma as never, { isEnabled: () => false } as never);
    (architect as unknown as { client: unknown }).client = fake.client;
    const error = await architect.sendMessage("u1", "s1", { text: "Quero reformar a sala" } as never).catch((e: unknown) => e);
    assert.ok(error instanceof ServiceUnavailableException);
    assert.match(error.message, /indisponível agora/);
    assert.equal(fake.calls.length, 0);
  });
});
