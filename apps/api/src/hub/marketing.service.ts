import { BadRequestException, Injectable, Logger, NotFoundException, Optional, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import {
  MARKETING_VIDEO_TOO_BIG,
  marketingVideoTooBig,
  MktBoostRulesSchema,
  MktBoostSchema,
  MktProspectImportSchema,
  MktStrategyInputSchema,
  MktBudgetInputSchema,
  MktContentInputSchema,
  MktMediaInputSchema,
  MktPublishedInputSchema,
  MktReviseInputSchema,
  type MktContentInput,
} from "@novoseminovo/shared-types";
import type { Prisma } from "@novoseminovo/db";
import { campaignKey } from "@novoseminovo/shared-types";
import type { z } from "zod";
import { assertNoMalware, safeSharp, sanitizeUpload } from "../common/image-safety";
import { getPhotoStorage } from "../common/storage";
import { windsorEnabled, windsorRows } from "../operations/windsor";
import { PrismaService } from "../prisma/prisma.service";
import { type ContagemCampanha, type LinhaGasto, atribuirConversoes, calendarioMes, custoPorCadastro, proximoStatus, publicacaoAutomatica, resumoGastos } from "./marketing-regras";
import { MetaError, facebookEnabled, instagramEnabled, mencionarPaginaFacebook, metricasInstagram, paginaFacebookValida, perfilInstagramValido, publicarFacebook, publicarInstagram } from "./meta-graph";
import { NotificationsService } from "../notifications/notifications.service";

// Marketing do Hub: o Claude do Marketing envia os conteúdos (chave do
// marketing), o Diego aprova ou pede ajuste no Hub, e o Hub publica sozinho
// no Instagram e no Facebook na hora marcada. Nada publica sem aprovação.

type Links = Record<string, string>;
const ehNosso = (url: string) => url.startsWith("/uploads/") || Boolean(process.env.S3_PUBLIC_URL_BASE && url.startsWith(process.env.S3_PUBLIC_URL_BASE));
const publica = (url: string) => (url.startsWith("http") ? url : `${(process.env.PUBLIC_API_URL ?? "").replace(/\/$/, "")}${url}`);
const legendaCompleta = (c: { legenda: string; hashtags: string[] }) => [c.legenda, c.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")].filter(Boolean).join("\n\n");
const CONECTORES: Record<string, string> = { meta_ads: "facebook", google_ads: "google_ads", tiktok_ads: "tiktok" };

// Cria um conteúdo "em aprovação" (o Diego aprova no Hub). Mesmo origemId não
// entra duas vezes, nem com duas chamadas ao mesmo tempo (índice único).
// Fora da classe para o post automático de boas-vindas usar sem depender do
// módulo do Hub (que tem o publicador).
export async function criarConteudo(prisma: PrismaService, raw: MktContentInput, origem: "claude" | "hub", autor: string): Promise<{ id: string; repetido?: boolean }> {
  const i = MktContentInputSchema.parse(raw);
  if (i.origemId) {
    const ja = await prisma.mktContent.findUnique({ where: { origemId: i.origemId }, select: { id: true } });
    if (ja) return { id: ja.id, repetido: true };
  }
  let c: { id: string };
  try {
    c = await prisma.mktContent.create({
      data: {
        tipo: i.tipo,
        redes: i.redes,
        titulo: i.titulo,
        legenda: i.legenda,
        hashtags: i.hashtags,
        midias: i.midias,
        dataPlanejada: i.dataPlanejada ? new Date(i.dataPlanejada) : null,
        campanha: (i.campanha as Prisma.InputJsonValue) ?? undefined,
        observacao: i.observacao,
        ordemId: i.ordemId,
        detalhes: (i.detalhes as Prisma.InputJsonValue) ?? undefined,
        impulso: (i.impulso as Prisma.InputJsonValue) ?? undefined,
        origemId: i.origemId,
        origem,
        status: "em_aprovacao",
      },
      select: { id: true },
    });
  } catch (e) {
    if (i.origemId && (e as { code?: string }).code === "P2002") {
      const ja = await prisma.mktContent.findUnique({ where: { origemId: i.origemId }, select: { id: true } });
      if (ja) return { id: ja.id, repetido: true };
    }
    throw e;
  }
  await prisma.mktHistory.create({ data: { contentId: c.id, acao: "enviado", autor } });
  return c;
}

@Injectable()
export class MarketingHubService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketingHubService.name);
  private timer?: NodeJS.Timeout;
  private rodando = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notificacoes?: NotificationsService,
  ) {}

  // Publicador: a cada 2 minutos olha o que foi aprovado e chegou a hora.
  onModuleInit() {
    if (process.env.MKT_PUBLISHER_DISABLED || process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => {
      if (this.rodando) return;
      this.rodando = true;
      this.publicarPendentes(new Date())
        .catch((e: Error) => this.logger.error(`Publicador: ${e.message}`))
        .finally(() => (this.rodando = false));
    }, 120_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // Imagem enviada pelo Claude ou pelo Hub: passa pela checagem de sempre
  // (tipo pelos bytes, tamanho, antivírus) e é salva em JPEG, que é o que o
  // Instagram aceita.
  async salvarMidia(raw: z.input<typeof MktMediaInputSchema>): Promise<string> {
    const i = MktMediaInputSchema.parse(raw);
    const buffer = Buffer.from(i.base64.replace(/^data:[^,]*,/, ""), "base64");
    if (!buffer.length || buffer.length > 8_000_000) throw new BadRequestException("A imagem precisa ter até 8 MB.");
    const limpa = await sanitizeUpload({ buffer, mimetype: "application/octet-stream", originalname: i.nome }).catch(() => {
      throw new BadRequestException("Este arquivo não é uma imagem JPEG, PNG ou WebP válida.");
    });
    const jpeg = limpa.mimetype === "image/jpeg" ? limpa.buffer : await safeSharp(limpa.buffer).flatten({ background: "#ffffff" }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    return getPhotoStorage().save(jpeg, `${i.nome.replace(/\.[^.]*$/, "")}.jpg`, "image/jpeg");
  }

  private async historico(contentId: string, acao: string, autor: string, texto?: string) {
    await this.prisma.mktHistory.create({ data: { contentId, acao, autor, texto: texto?.slice(0, 2000) } });
  }

  async criar(raw: MktContentInput, origem: "claude" | "hub", autor: string): Promise<{ id: string; repetido?: boolean }> {
    return criarConteudo(this.prisma, raw, origem, autor);
  }

  private async carregar(id: string) {
    const c = await this.prisma.mktContent.findUnique({ where: { id } });
    if (!c) throw new NotFoundException("Conteúdo não encontrado.");
    return c;
  }

  private async mudar(id: string, acao: Parameters<typeof proximoStatus>[1], data: Prisma.MktContentUpdateInput = {}) {
    const c = await this.carregar(id);
    const para = proximoStatus(c.status, acao);
    if (!para) throw new BadRequestException(`Este conteúdo não pode ${{ aprovar: "ser aprovado", ajuste: "receber pedido de ajuste", revisar: "ser revisado", cancelar: "ser cancelado" }[acao as string] ?? "mudar"} agora (está "${c.status}").`);
    const { count } = await this.prisma.mktContent.updateMany({ where: { id, status: c.status }, data: { ...(data as Prisma.MktContentUpdateManyMutationInput), status: para } });
    if (!count) throw new BadRequestException("O conteúdo mudou enquanto você salvava. Atualize a página.");
    return { antes: c, para };
  }

  async aprovar(id: string, i: { publicarEm?: string }, userId: string) {
    const c = await this.carregar(id);
    const quando = i.publicarEm ? new Date(i.publicarEm) : c.dataPlanejada;
    if (!quando && proximoStatus(c.status, "aprovar")) throw new BadRequestException("Escolha a data e a hora de publicar.");
    await this.mudar(id, "aprovar", { dataPlanejada: quando, aprovadoPorId: userId, aprovadoEm: new Date(), erro: null });
    await this.historico(id, "aprovado", userId, quando ? `Publicar em ${quando.toISOString()}` : undefined);
  }

  async pedirAjuste(id: string, feedback: string, userId: string) {
    const texto = feedback.trim().slice(0, 2000);
    if (!texto) throw new BadRequestException("Escreva o que precisa ajustar.");
    await this.mudar(id, "ajuste", { feedback: texto });
    await this.historico(id, "ajuste", userId, texto);
  }

  // Nova versão depois do ajuste (ou correção antes da aprovação).
  async revisar(id: string, raw: z.input<typeof MktReviseInputSchema>, autor: string) {
    const i = MktReviseInputSchema.parse(raw);
    const c = await this.carregar(id);
    await this.mudar(id, "revisar", {
      revisao: c.revisao + 1,
      ...(i.tipo ? { tipo: i.tipo } : {}),
      ...(i.redes ? { redes: i.redes } : {}),
      ...(i.titulo ? { titulo: i.titulo } : {}),
      ...(i.legenda !== undefined ? { legenda: i.legenda } : {}),
      ...(i.hashtags ? { hashtags: i.hashtags } : {}),
      ...(i.midias ? { midias: i.midias } : {}),
      ...(i.dataPlanejada ? { dataPlanejada: new Date(i.dataPlanejada) } : {}),
      ...(i.campanha ? { campanha: i.campanha as Prisma.InputJsonValue } : {}),
      ...(i.observacao !== undefined ? { observacao: i.observacao } : {}),
      ...(i.detalhes ? { detalhes: i.detalhes as Prisma.InputJsonValue } : {}),
      ...(i.impulso ? { impulso: i.impulso as Prisma.InputJsonValue } : {}),
    });
    await this.historico(id, "revisado", autor, i.resposta);
  }

  async cancelar(id: string, userId: string, motivo?: string) {
    await this.mudar(id, "cancelar");
    await this.historico(id, "cancelado", userId, motivo?.trim() || undefined);
  }

  // Excluir de vez: só conteúdo cancelado (não foi nem vai ao ar). O
  // histórico sai junto (cascade); a mídia enviada fica no armazenamento.
  async excluir(id: string) {
    const { count } = await this.prisma.mktContent.deleteMany({ where: { id, status: "cancelado" } });
    if (count === 1) return;
    await this.carregar(id);
    throw new BadRequestException("Só dá para excluir conteúdo cancelado. Cancele antes, se for o caso.");
  }

  // Rede sem publicação automática (TikTok, YouTube, e-mail...): marca o link.
  async marcarPublicado(id: string, raw: z.input<typeof MktPublishedInputSchema>, userId: string) {
    const i = MktPublishedInputSchema.parse(raw);
    const c = await this.carregar(id);
    if (!c.redes.includes(i.rede)) throw new BadRequestException("Esta rede não faz parte do conteúdo.");
    if (!["aprovado", "erro", "publicado"].includes(c.status)) throw new BadRequestException("Aprove o conteúdo antes de marcar como publicado.");
    const links: Links = { ...((c.links as Links) ?? {}), [i.rede]: i.link };
    const tudo = c.redes.every((r) => links[r]);
    await this.prisma.mktContent.update({ where: { id }, data: { links, ...(tudo ? { status: "publicado", publicadoEm: c.publicadoEm ?? new Date() } : {}) } });
    await this.historico(id, "publicado", userId, `${i.rede}: ${i.link}`);
  }

  // Publica o que foi aprovado e chegou a hora, só no Instagram e no Facebook
  // (o resto fica para publicar à mão). Cada rede publicada guarda o link e
  // não é publicada de novo.
  async publicarPendentes(agora: Date) {
    const devidos = await this.prisma.mktContent.findMany({ where: { status: "aprovado", dataPlanejada: { lte: agora } }, take: 20, orderBy: { dataPlanejada: "asc" } });
    let publicados = 0;
    for (const c of devidos) {
      const links: Links = { ...((c.links as Links) ?? {}) };
      const nossas = c.midias.every(ehNosso);
      const auto = nossas ? publicacaoAutomatica(c).automatico : [];
      const pendentes = auto.filter((r) => !links[r]).filter((r) => (r === "instagram" ? instagramEnabled() : facebookEnabled()));
      if (!pendentes.length) {
        if (c.redes.every((r) => links[r])) await this.prisma.mktContent.update({ where: { id: c.id }, data: { status: "publicado", publicadoEm: c.publicadoEm ?? agora } });
        continue;
      }
      const { count } = await this.prisma.mktContent.updateMany({ where: { id: c.id, status: "aprovado" }, data: { status: "publicando" } });
      if (!count) continue;
      const imagens = c.midias.map(publica);
      const legenda = legendaCompleta(c);
      const extra: Prisma.MktContentUpdateInput = {};
      // Marcação da empresa (post de boas-vindas): perfil guardado nos detalhes.
      const detalhes = (c.detalhes as Record<string, unknown> | null) ?? {};
      const marcarIg = perfilInstagramValido(detalhes.marcar_instagram) ? detalhes.marcar_instagram : undefined;
      const marcarFb = paginaFacebookValida(detalhes.marcar_facebook) ? detalhes.marcar_facebook : undefined;
      const marcacoesFalhas: { rede: "instagram" | "facebook"; perfil: string; motivo: string }[] = [];
      try {
        for (const rede of pendentes) {
          if (rede === "instagram") {
            const r = await publicarInstagram(imagens, legenda, undefined, { marcar: marcarIg });
            links.instagram = r.link ?? `https://www.instagram.com/`;
            extra.igMediaId = r.mediaId;
            if (marcarIg && r.marcacaoErro) marcacoesFalhas.push({ rede, perfil: `@${marcarIg}`, motivo: r.marcacaoErro });
          } else {
            const r = await publicarFacebook(imagens, legenda);
            links.facebook = r.link;
            extra.fbPostId = r.postId;
            if (marcarFb) {
              await mencionarPaginaFacebook(r.postId, legenda, marcarFb).catch((e: Error) =>
                marcacoesFalhas.push({ rede: "facebook", perfil: `facebook.com/${marcarFb}`, motivo: e instanceof MetaError ? e.message : "falha inesperada" }),
              );
            }
          }
          await this.historico(c.id, "publicado", "Hub", `${rede}: ${links[rede]}`);
        }
        for (const f of marcacoesFalhas) await this.avisarMarcacao(c, f, links[f.rede]);
        const tudo = c.redes.every((r) => links[r]);
        await this.prisma.mktContent.update({ where: { id: c.id }, data: { ...extra, links, status: tudo ? "publicado" : "aprovado", publicadoEm: c.publicadoEm ?? agora, erro: null } });
        publicados++;
      } catch (e) {
        const msg = e instanceof MetaError ? e.message : "Falha inesperada ao publicar.";
        await this.prisma.mktContent.update({ where: { id: c.id }, data: { ...extra, links, status: "erro", erro: msg.slice(0, 500) } });
        await this.historico(c.id, "erro", "Hub", msg);
      }
    }
    return { publicados };
  }

  // Marcação automática não deu certo: o post está no ar; o Diego marca a
  // empresa pelo app. Registra no histórico e avisa os donos (notificação +
  // e-mail, o mesmo aviso de operação dos outros alertas).
  private async avisarMarcacao(c: { id: string; titulo: string }, f: { rede: "instagram" | "facebook"; perfil: string; motivo: string }, link: string | undefined) {
    const nomeRede = f.rede === "instagram" ? "Instagram" : "Facebook";
    const motivo = f.motivo.slice(0, 300);
    await this.historico(c.id, "marcacao", "Hub", `Marcação automática no ${nomeRede} não funcionou (${motivo}). Marcar ${f.perfil} pelo app.`);
    const titulo = `Marque a empresa no ${nomeRede}: ${c.titulo}`.slice(0, 200);
    const corpo = `O post "${c.titulo}" foi publicado${link ? ` (${link})` : ""}, mas a marcação automática de ${f.perfil} não funcionou (${motivo}). Abra o post pelo app do ${nomeRede} e marque ${f.perfil}.`;
    const donos = await this.prisma.user.findMany({ where: { status: "active", OR: [{ role: "admin" }, { hubMember: { profile: "dono", active: true } }] }, select: { id: true }, take: 10 });
    for (const d of donos) await this.notificacoes?.notify(d.id, "ops_alert", { title: titulo, body: corpo, source: "marketing" }).catch(() => undefined);
  }

  async atualizarMetricas(id: string) {
    const c = await this.carregar(id);
    if (!c.igMediaId) throw new BadRequestException("Só posts publicados pelo Hub no Instagram têm métricas automáticas.");
    const metricas = await metricasInstagram(c.igMediaId).catch((e: Error) => {
      throw new BadRequestException(e.message);
    });
    await this.prisma.mktContent.update({ where: { id }, data: { metricas, metricasEm: new Date() } });
    return metricas;
  }

  // Aprova de uma vez o que está aguardando e já tem data e hora (ex.: posts
  // importados que o Diego já tinha aprovado no CRM de Conteúdo antigo).
  async aprovarTodos(userId: string) {
    const fila = await this.prisma.mktContent.findMany({ where: { status: "em_aprovacao" }, select: { id: true, dataPlanejada: true } });
    let aprovados = 0;
    for (const c of fila.filter((x) => x.dataPlanejada)) {
      const { count } = await this.prisma.mktContent.updateMany({ where: { id: c.id, status: "em_aprovacao" }, data: { status: "aprovado", aprovadoPorId: userId, aprovadoEm: new Date(), erro: null } });
      if (count) {
        aprovados++;
        await this.historico(c.id, "aprovado", userId, `Aprovado em lote · publicar em ${c.dataPlanejada!.toISOString()}`);
      }
    }
    return { aprovados, semData: fila.filter((x) => !x.dataPlanejada).length };
  }

  // Vídeo (reels): só MP4 de verdade, conferido pelos bytes ("ftyp"), com
  // antivírus. Publicação de vídeo é à mão (o Hub guarda e mostra).
  async salvarVideo(buffer: Buffer, nome: string): Promise<string> {
    if (buffer.length < 12 || buffer.toString("ascii", 4, 8) !== "ftyp") throw new BadRequestException("Envie um vídeo MP4.");
    if (marketingVideoTooBig(buffer.length)) throw new BadRequestException(MARKETING_VIDEO_TOO_BIG);
    await assertNoMalware(buffer);
    return getPhotoStorage().save(buffer, `${nome.replace(/\.[^.]*$/, "").slice(0, 80)}.mp4`, "video/mp4");
  }

  async impulsos() {
    const rows = await this.prisma.mktContent.findMany({ where: {}, orderBy: { dataPlanejada: "asc" }, take: 500 });
    return rows.filter((c) => c.impulso).map((c) => this.vista(c));
  }

  async aprovarImpulso(id: string, userId: string) {
    const c = await this.carregar(id);
    const imp = c.impulso as z.infer<typeof MktBoostSchema> | null;
    if (!imp || imp.status !== "proposto") throw new BadRequestException("Este impulsionamento não está aguardando aprovação.");
    await this.prisma.mktContent.update({ where: { id }, data: { impulso: { ...imp, status: "aprovado", aprovadoEm: new Date().toISOString() } as Prisma.InputJsonValue } });
    await this.historico(id, "impulso", userId, `Impulsionamento aprovado: R$ ${imp.orcamentoDia ?? "?"}/dia por ${imp.dias ?? "?"} dias`);
  }

  async estrategias() {
    const rows = await this.prisma.mktStrategy.findMany({ orderBy: { plataforma: "asc" } });
    return rows.map((r) => ({ plataforma: r.plataforma, ...(r.dados as z.infer<typeof MktStrategyInputSchema>), atualizadoEm: r.updatedAt.toISOString() }));
  }

  async salvarEstrategia(plataforma: string, raw: z.input<typeof MktStrategyInputSchema>) {
    if (!/^[a-z_]{2,20}$/.test(plataforma)) throw new BadRequestException("Plataforma inválida.");
    const dados = MktStrategyInputSchema.parse(raw) as Prisma.InputJsonValue;
    await this.prisma.mktStrategy.upsert({ where: { plataforma }, create: { plataforma, dados }, update: { dados } });
  }

  async impulsoRegras(): Promise<z.infer<typeof MktBoostRulesSchema>> {
    const r = await this.prisma.mktSetting.findUnique({ where: { chave: "impulso" } });
    return (r?.valor as z.infer<typeof MktBoostRulesSchema>) ?? {};
  }

  async salvarImpulsoRegras(raw: z.input<typeof MktBoostRulesSchema>) {
    const valor = MktBoostRulesSchema.parse(raw) as Prisma.InputJsonValue;
    await this.prisma.mktSetting.upsert({ where: { chave: "impulso" }, create: { chave: "impulso", valor }, update: { valor } });
  }

  // Lista de prospecção (lojas e imobiliárias, dados públicos do Google Maps)
  // → cards "A abordar" no funil do CRM. A mesma empresa não entra duas vezes.
  async importarProspeccao(raw: z.input<typeof MktProspectImportSchema>) {
    const lista = MktProspectImportSchema.parse(raw);
    let criados = 0;
    let repetidos = 0;
    for (const e of lista) {
      const externalId = `prospeccao:${e.id}`;
      if (await this.prisma.salesProspect.findUnique({ where: { externalId }, select: { id: true } })) {
        repetidos++;
        continue;
      }
      const phone = (e.telefone ?? "").replace(/\D/g, "");
      const email = e.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email) ? e.email.toLowerCase() : undefined;
      const card = await this.prisma.salesProspect.create({
        data: {
          name: e.empresa,
          segment: /imobili|corretor|constru/i.test(e.tipo) ? "property" : "vehicle",
          city: e.cidade,
          state: e.uf && e.uf.length === 2 ? e.uf.toUpperCase() : undefined,
          phone: phone.length >= 10 && phone.length <= 13 ? phone : undefined,
          email,
          source: "prospeccao",
          externalId,
        },
        select: { id: true },
      });
      const extra = [e.site ? `Site: ${e.site}` : "", e.endereco ? `Endereço: ${e.endereco}` : "", e.nota ? `Google: nota ${e.nota} (${e.avaliacoes ?? 0} avaliações)` : ""].filter(Boolean).join("\n");
      await this.prisma.salesNote.create({ data: { prospectId: card.id, kind: "note", body: `Importado da lista de prospecção (${e.tipo}, dados públicos do Google Maps).${extra ? `\n${extra}` : ""}`.slice(0, 2000) } });
      criados++;
    }
    return { criados, repetidos };
  }

  // ----------------------------------------------------------- Consultas

  private vista(c: Awaited<ReturnType<MarketingHubService["carregar"]>>) {
    const auto = c.midias.every(ehNosso) ? publicacaoAutomatica(c) : { automatico: [], manual: c.redes };
    return {
      id: c.id,
      tipo: c.tipo,
      redes: c.redes,
      titulo: c.titulo,
      legenda: c.legenda,
      hashtags: c.hashtags,
      midias: c.midias,
      dataPlanejada: c.dataPlanejada?.toISOString(),
      status: c.status,
      feedback: c.feedback ?? undefined,
      revisao: c.revisao,
      campanha: (c.campanha as Record<string, unknown> | null) ?? undefined,
      origem: c.origem,
      observacao: c.observacao ?? undefined,
      links: (c.links as Links) ?? {},
      erro: c.erro ?? undefined,
      metricas: (c.metricas as Record<string, number> | null) ?? undefined,
      detalhes: (c.detalhes as Record<string, string> | null) ?? undefined,
      impulso: (c.impulso as z.infer<typeof MktBoostSchema> | null) ?? undefined,
      publicadoEm: c.publicadoEm?.toISOString(),
      automatico: auto.automatico,
      manual: auto.manual,
      criadoEm: c.createdAt.toISOString(),
    };
  }

  async listar(f: { status?: string; mes?: string; rede?: string } = {}) {
    const rows = await this.prisma.mktContent.findMany({
      where: {
        ...(f.status ? { status: f.status } : {}),
        ...(f.rede ? { redes: { has: f.rede } } : {}),
        ...(f.mes ? { OR: [{ dataPlanejada: { gte: new Date(`${f.mes}-01T03:00:00Z`), lt: new Date(new Date(`${f.mes}-01T03:00:00Z`).setUTCMonth(new Date(`${f.mes}-01T03:00:00Z`).getUTCMonth() + 1)) } }, { dataPlanejada: null }] } : {}),
      },
      orderBy: [{ dataPlanejada: "asc" }, { createdAt: "desc" }],
      take: 500,
    });
    return rows.map((c) => this.vista(c));
  }

  async detalhe(id: string) {
    const c = await this.prisma.mktContent.findUnique({ where: { id }, include: { historico: { orderBy: { createdAt: "asc" } } } });
    if (!c) throw new NotFoundException("Conteúdo não encontrado.");
    return { ...this.vista(c), historico: c.historico.map((h) => ({ acao: h.acao, texto: h.texto ?? undefined, autor: h.autor, em: h.createdAt.toISOString() })) };
  }

  async calendario(mes: string) {
    return calendarioMes(mes, await this.listar({ mes }));
  }

  async orcamentos(mes: string): Promise<Record<string, number>> {
    const rows = await this.prisma.mktBudget.findMany({ where: { month: mes } });
    return Object.fromEntries(rows.map((r) => [r.plataforma, Number(r.valor)]));
  }

  async salvarOrcamento(raw: z.input<typeof MktBudgetInputSchema>) {
    const i = MktBudgetInputSchema.parse(raw);
    await this.prisma.mktBudget.upsert({ where: { month_plataforma: { month: i.mes, plataforma: i.plataforma } }, create: { month: i.mes, plataforma: i.plataforma, valor: i.valor }, update: { valor: i.valor } });
  }

  // Gastos com anúncios do mês (Meta, Google e TikTok pelo Windsor.ai), contra
  // o orçamento e com o custo por cadastro e por assinatura (CRM).
  async gastos(mes: string, hoje: string) {
    const preset = mes === hoje.slice(0, 7) ? "this_month" : mes === new Date(new Date(`${hoje.slice(0, 7)}-15T00:00:00Z`).setUTCMonth(new Date(`${hoje.slice(0, 7)}-15T00:00:00Z`).getUTCMonth() - 1)).toISOString().slice(0, 7) ? "last_month" : null;
    const orc = await this.orcamentos(mes);
    const linhas: LinhaGasto[] = [];
    const conexoes: Record<string, "ok" | "sem_dados" | "nao_conectado"> = {};
    if (preset && windsorEnabled()) {
      for (const [plataforma, conector] of Object.entries(CONECTORES)) {
        try {
          const rows = await windsorRows(conector, ["date", "campaign", "spend", "clicks", "impressions"], preset);
          for (const r of rows) linhas.push({ plataforma, campanha: String(r.campaign ?? "Sem nome"), data: String(r.date ?? ""), gasto: Number(r.spend ?? 0), cliques: Number(r.clicks ?? 0), impressoes: Number(r.impressions ?? 0), conversoes: 0 });
          conexoes[plataforma] = rows.length ? "ok" : "sem_dados";
        } catch {
          conexoes[plataforma] = "nao_conectado";
        }
      }
    }
    const inicio = new Date(`${mes}-01T03:00:00Z`);
    const fim = new Date(new Date(inicio).setUTCMonth(inicio.getUTCMonth() + 1));
    const resumo = atribuirConversoes(resumoGastos(linhas, orc), await this.contagensPorCampanha(inicio, fim));
    const [cadastros, assinaturas] = await Promise.all([
      this.prisma.partner.count({ where: { createdAt: { gte: inicio, lt: fim } } }),
      this.prisma.subscriptionPayment.groupBy({ by: ["partnerId"], having: { paidAt: { _min: { gte: inicio, lt: fim } } } }).then((r) => r.length),
    ]);
    return { mes, windsor: windsorEnabled(), periodoDisponivel: Boolean(preset), conexoes, orcamentos: orc, ...resumo, cadastros, assinaturas, custo: custoPorCadastro(resumo.total.gasto, { cadastros, assinaturas }) };
  }

  // Leads e cadastros do mês por utm_campaign (chave de campaignKey):
  // leads de campanha (formulário /para-lojas/comecar), empresas cadastradas
  // (origem do dono; sem ela, a do card de campanha) e leads de compradores
  // (contato de anúncio pelo site, pedido de financiamento e formulário de
  // Lead Ads da Meta). Card B2B vindo do formulário da Meta já é "campanha".
  private async contagensPorCampanha(inicio: Date, fim: Date): Promise<Record<string, ContagemCampanha>> {
    const createdAt = { gte: inicio, lt: fim };
    const [prospects, partners, leads, financing, contacts] = await Promise.all([
      this.prisma.salesProspect.groupBy({ by: ["acqCampaign"], where: { source: "campanha", createdAt, acqCampaign: { not: null } }, _count: { _all: true } }),
      this.prisma.partner.findMany({ where: { createdAt }, select: { owner: { select: { acqCampaign: true } }, salesProspect: { select: { acqCampaign: true } } }, take: 5000 }),
      this.prisma.lead.groupBy({ by: ["acqCampaign"], where: { createdAt, source: { in: ["chat", "whatsapp", "form"] }, acqCampaign: { not: null } }, _count: { _all: true } }),
      this.prisma.financingLead.groupBy({ by: ["acqCampaign"], where: { createdAt, acqCampaign: { not: null } }, _count: { _all: true } }),
      // Comprador que preencheu o formulário de Lead Ads da Meta.
      this.prisma.marketingContact.groupBy({ by: ["acqCampaign"], where: { createdAt, acqCampaign: { not: null } }, _count: { _all: true } }),
    ]);
    const out: Record<string, ContagemCampanha> = {};
    const add = (campanha: string | null | undefined, campo: keyof ContagemCampanha, n: number) => {
      const k = campaignKey(campanha);
      if (!k) return;
      out[k] ??= { leadsCampanha: 0, cadastros: 0, leadsCompradores: 0 };
      out[k][campo] += n;
    };
    for (const r of prospects) add(r.acqCampaign, "leadsCampanha", r._count._all);
    for (const p of partners) add(p.owner.acqCampaign ?? p.salesProspect?.acqCampaign, "cadastros", 1);
    for (const r of leads) add(r.acqCampaign, "leadsCompradores", r._count._all);
    for (const r of financing) add(r.acqCampaign, "leadsCompradores", r._count._all);
    for (const r of contacts) add(r.acqCampaign, "leadsCompradores", r._count._all);
    return out;
  }

  // Análises: Instagram orgânico (Windsor), visitas do site por origem
  // (Google Analytics) e os posts publicados pelo Hub com métricas.
  async analises() {
    const out: {
      windsor: boolean;
      instagram?: { data: string; tipo: string; legenda: string; curtidas: number; comentarios: number; alcance: number; link?: string }[];
      origens?: { fonte: string; meio: string; sessoes: number; usuarios: number }[];
      erros: string[];
    } = { windsor: windsorEnabled(), erros: [] };
    if (windsorEnabled()) {
      try {
        const rows = await windsorRows("instagram", ["date", "media_type", "media_caption", "media_like_count", "media_comments_count", "media_reach", "media_permalink"], "last_30d");
        out.instagram = rows
          .map((r) => ({ data: String(r.date ?? ""), tipo: String(r.media_type ?? ""), legenda: String(r.media_caption ?? "").slice(0, 140), curtidas: Number(r.media_like_count ?? 0), comentarios: Number(r.media_comments_count ?? 0), alcance: Number(r.media_reach ?? 0), link: typeof r.media_permalink === "string" ? r.media_permalink : undefined }))
          .sort((a, b) => b.alcance - a.alcance || b.curtidas - a.curtidas)
          .slice(0, 20);
      } catch {
        out.erros.push("Instagram (Windsor) não respondeu.");
      }
      try {
        const rows = await windsorRows("googleanalytics4", ["source", "medium", "sessions", "totalusers"], "last_30d");
        const soma = new Map<string, { fonte: string; meio: string; sessoes: number; usuarios: number }>();
        for (const r of rows) {
          const k = `${r.source}|${r.medium}`;
          const x = soma.get(k) ?? { fonte: String(r.source ?? ""), meio: String(r.medium ?? ""), sessoes: 0, usuarios: 0 };
          x.sessoes += Number(r.sessions ?? 0);
          x.usuarios += Number(r.totalusers ?? 0);
          soma.set(k, x);
        }
        out.origens = [...soma.values()].sort((a, b) => b.sessoes - a.sessoes).slice(0, 15);
      } catch {
        out.erros.push("Google Analytics (Windsor) não respondeu.");
      }
    }
    const publicados = (await this.prisma.mktContent.findMany({ where: { status: "publicado" }, orderBy: { publicadoEm: "desc" }, take: 30 })).map((c) => this.vista(c));
    return { ...out, publicados };
  }

  async resumo(hoje: string) {
    const [aguardando, aprovados, ajustes, erros] = await Promise.all([
      this.prisma.mktContent.count({ where: { status: "em_aprovacao" } }),
      this.prisma.mktContent.count({ where: { status: "aprovado" } }),
      this.prisma.mktContent.count({ where: { status: "ajuste" } }),
      this.prisma.mktContent.count({ where: { status: "erro" } }),
    ]);
    const semana = new Date(new Date(`${hoje}T03:00:00Z`).getTime() + 7 * 86_400_000);
    const proximos = (await this.prisma.mktContent.findMany({ where: { status: { in: ["aprovado", "em_aprovacao"] }, dataPlanejada: { gte: new Date(`${hoje}T03:00:00Z`), lt: semana } }, orderBy: { dataPlanejada: "asc" } })).map((c) => this.vista(c));
    return { aguardando, aprovados, ajustes, erros, proximos, instagram: instagramEnabled(), facebook: facebookEnabled() };
  }
}
