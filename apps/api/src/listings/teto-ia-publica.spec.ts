import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ServiceUnavailableException } from "@nestjs/common";
import { AiService } from "./ai.service";
import { publicAiBudget } from "../operations/public-ai-budget";
import { aiContext } from "../operations/ai-usage";

// Teto diário de IA das páginas públicas (R$ 20/dia): batido o teto, cada
// recurso do anúncio usa o caminho sem IA e o modelo nunca é chamado.

function fakeClient(reply: () => unknown = () => ({ content: [] })) {
  const calls: unknown[] = [];
  return { calls, client: { messages: { create: async (call: unknown) => (calls.push(call), reply()) } } };
}

function serviceWith(client: unknown): AiService {
  const service = new AiService();
  (service as unknown as { client: unknown }).client = client;
  return service;
}

const photo = { id: "p1", buffer: Buffer.from("x"), mimeType: "image/jpeg" };
const profile = { monthlyIncome: 8000, monthlyFixedExpenses: 3000, availableDownPayment: 10000, installments: 48, mainUse: "city", priority: "economy" } as never;

describe("Teto de IA pública batido: recursos do anúncio sem chamar a IA", () => {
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

  test("vitrine da loja: ordem padrão (3 primeiros), sem IA", async () => {
    const fake = fakeClient();
    const highlights = await serviceWith(fake.client).curateStorefrontHighlights("Loja", [
      { id: "a", title: "A", priceLabel: "R$ 1" },
      { id: "b", title: "B", priceLabel: "R$ 2" },
      { id: "c", title: "C", priceLabel: "R$ 3" },
      { id: "d", title: "D", priceLabel: "R$ 4" },
    ]);
    assert.deepEqual(highlights.map((h) => h.listingId), ["a", "b", "c"]);
    assert.equal(fake.calls.length, 0);
  });

  test("carro e imóvel ideal: devolve null para o serviço montar a recomendação sem IA", async () => {
    const fake = fakeClient();
    const service = serviceWith(fake.client);
    assert.equal(await service.recommendVehicle(profile, { min: 1, max: 2 }, []), null);
    assert.equal(await service.recommendProperty(profile, { min: 1, max: 2 }, []), null);
    assert.equal(fake.calls.length, 0);
  });

  test("organizar fotos: null (fotos ficam como estão), sem IA", async () => {
    const fake = fakeClient();
    const service = serviceWith(fake.client);
    assert.equal(await service.classifyVehiclePhotos([photo]), null);
    assert.equal(await service.classifyPropertyPhotos([photo]), null);
    assert.equal(fake.calls.length, 0);
  });

  test("borrar placa fica FORA do teto (decisão do Diego): a IA é chamada mesmo com o teto batido", async () => {
    const fake = fakeClient(() => ({ content: [{ type: "tool_use", name: "localizar_placas", input: { plates: [{ x: 1, y: 2, width: 3, height: 4 }] } }] }));
    let feature: string | undefined;
    const client = { messages: { create: async (call: unknown) => ((feature = aiContext.getStore()?.feature), fake.client.messages.create(call)) } };
    const boxes = await serviceWith(client).findLicensePlates(photo.buffer, photo.mimeType);
    assert.deepEqual(boxes, [{ x: 1, y: 2, width: 3, height: 4 }]);
    assert.equal(fake.calls.length, 1);
    // Custo registrado com etiqueta própria, que não entra na soma do teto público.
    assert.equal(feature, "seguranca:placa");
  });

  for (const [name, call] of [
    ["rascunho do anúncio", (s: AiService) => s.generateDraft("vehicle", "Gol 2015")],
    ["leitura do CRLV", (s: AiService) => s.extractCrlvData(Buffer.from("x"), "image/jpeg")],
    ["importar anúncio de outro site", (s: AiService) => s.extractListingFromPage({ url: "https://x.com/a", host: "x.com", text: "t", images: [] } as never)],
  ] as const) {
    test(`${name}: mensagem amigável (preencher à mão), sem falar em orçamento`, async () => {
      const fake = fakeClient();
      const error = await call(serviceWith(fake.client)).then(
        () => assert.fail("deveria recusar"),
        (e: unknown) => e,
      );
      assert.ok(error instanceof ServiceUnavailableException);
      assert.match(error.message, /indisponível agora/);
      assert.doesNotMatch(error.message, /orçamento|teto|gasto|limite/i);
      assert.equal(fake.calls.length, 0);
    });
  }

  test("abaixo do teto a IA volta a ser chamada", async () => {
    publicAiBudget.reset();
    publicAiBudget.configure({ loadSpent: async () => 1, notify: async () => undefined, now: () => new Date() });
    const fake = fakeClient(() => ({ content: [{ type: "tool_use", name: "gerar_anuncio", input: { title: "Gol", description: "Carro" } }] }));
    const draft = await serviceWith(fake.client).generateDraft("vehicle", "Gol 2015");
    assert.equal(draft.title, "Gol");
    assert.equal(fake.calls.length, 1);
  });
});
