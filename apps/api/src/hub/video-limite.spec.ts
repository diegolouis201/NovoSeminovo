import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { Controller, Module, Post, UploadedFile, UseInterceptors } from "@nestjs/common";
import { APP_FILTER, NestFactory } from "@nestjs/core";
import { MARKETING_VIDEO_MAX_BYTES, MARKETING_VIDEO_TOO_BIG, marketingVideoTooBig } from "@novoseminovo/shared-types";
import { UploadErrorFilter } from "../common/upload-errors";
import { marketingVideoInterceptor } from "./marketing.controller";
import { MarketingHubService } from "./marketing.service";

// Vídeo do marketing (Hub e feed do Claude): até 95 MB (decisão do Diego,
// 29/11/2026). O Cloudflare grátis corta envio acima de 100 MB com um erro
// genérico; com 95 MB a pessoa recebe antes a nossa mensagem pedindo para
// comprimir o vídeo.

@Controller("video")
class VideoController {
  @Post()
  @UseInterceptors(marketingVideoInterceptor)
  upload(@UploadedFile() file?: Express.Multer.File) {
    return { size: file?.size ?? 0 };
  }
}

@Module({ controllers: [VideoController], providers: [{ provide: APP_FILTER, useClass: UploadErrorFilter }] })
class VideoModule {}

describe("Limite do vídeo do marketing: 95 MB", async () => {
  const app = await NestFactory.create(VideoModule, { logger: false });
  await app.listen(0);
  const base = await app.getUrl();
  after(() => app.close());

  const send = (bytes: number) => {
    const form = new FormData();
    form.append("video", new Blob([Buffer.alloc(bytes, 1)], { type: "video/mp4" }), "reel.mp4");
    return fetch(`${base}/video`, { method: "POST", body: form });
  };

  test("limite é 95 MB e a mensagem pede para comprimir", () => {
    assert.equal(MARKETING_VIDEO_MAX_BYTES, 95_000_000);
    assert.match(MARKETING_VIDEO_TOO_BIG, /95 MB/);
    assert.match(MARKETING_VIDEO_TOO_BIG, /[Cc]omprima/);
    assert.equal(marketingVideoTooBig(95_000_000), false);
    assert.equal(marketingVideoTooBig(95_000_001), true);
  });

  test("vídeo de exatamente 95 MB passa", async () => {
    const res = await send(MARKETING_VIDEO_MAX_BYTES);
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { size: MARKETING_VIDEO_MAX_BYTES });
  });

  test("acima de 95 MB: 413 com a mensagem em português (não 'File too large')", async () => {
    const res = await send(MARKETING_VIDEO_MAX_BYTES + 1);
    assert.equal(res.status, 413);
    const body = (await res.json()) as { statusCode: number; message: string };
    assert.equal(body.statusCode, 413);
    assert.equal(body.message, MARKETING_VIDEO_TOO_BIG);
  });

  test("o serviço também recusa acima de 95 MB (400 com a mesma mensagem)", async () => {
    const mkt = new MarketingHubService({} as never);
    const big = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(MARKETING_VIDEO_MAX_BYTES)]);
    await assert.rejects(mkt.salvarVideo(big, "reel.mp4"), (e: { status?: number; message?: string }) => e.status === 400 && e.message === MARKETING_VIDEO_TOO_BIG);
  });
});
