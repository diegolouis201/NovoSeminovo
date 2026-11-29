import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

// Imagem do Arquiteto (Google Gemini): o custo entra no gasto com IA e, como
// o Arquiteto é uso das páginas públicas, no teto diário de IA pública.

describe("Custo das imagens do Gemini", () => {
  let fake: Server;
  const previous = { url: process.env.GEMINI_API_URL, key: process.env.GEMINI_API_KEY, rate: process.env.AI_USD_BRL };

  before(async () => {
    fake = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from("img").toString("base64") } }] } }] }));
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    process.env.GEMINI_API_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    process.env.GEMINI_API_KEY = "chave-falsa";
    process.env.AI_USD_BRL = "6";
  });

  after(() => {
    fake.close();
    for (const [name, value] of [["GEMINI_API_URL", previous.url], ["GEMINI_API_KEY", previous.key], ["AI_USD_BRL", previous.rate]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("imagem gerada dentro do Arquiteto conta no gasto público do dia", async () => {
    const { GeminiImageService, GEMINI_IMAGE_USD } = await import("./gemini-image.service");
    const { publicAiBudget } = await import("../operations/public-ai-budget");
    const { setAiUsageSink } = await import("../operations/ai-usage");
    const recorded: { feature: string; costUsd?: number }[] = [];
    setAiUsageSink(async (run) => void recorded.push(run));
    publicAiBudget.reset();
    publicAiBudget.configure({ loadSpent: async () => 0, notify: async () => undefined });
    try {
      const gemini = new GeminiImageService();
      await publicAiBudget.run("arquiteto", () => gemini.renovate(Buffer.from("foto"), "image/jpeg", "pintar de branco"), () => null);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0]!.feature, "publico:arquiteto");
      assert.equal(recorded[0]!.costUsd, GEMINI_IMAGE_USD);
      assert.equal(Number(publicAiBudget.snapshot().spentBrl.toFixed(4)), Number((GEMINI_IMAGE_USD * 6).toFixed(4)));
    } finally {
      setAiUsageSink(undefined);
      publicAiBudget.configure(undefined);
      publicAiBudget.reset();
    }
  });
});
