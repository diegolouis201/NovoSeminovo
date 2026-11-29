import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Prisma, type PropertyType } from "@novoseminovo/db";
import {
  VEHICLE_BODY_TYPE_OPTIONS,
  VEHICLE_CONDITION_OPTIONS,
  allowedAssetTypes,
  listingTier,
  PARTNER_LISTING_TIER,
  type StartBoostResult,
  assetTypeNotAllowedMessage,
  VEHICLE_FEATURE_OPTIONS,
  formatBRL,
  type CreateListingInput,
  type CreateReviewInput,
  type FinancingSimulationResult,
  type ListingDetail,
  type ListingSummary,
  type MyListingSummary,
  type Photo,
  type PriceSuggestion,
  type Role,
  type UpdateListingStatusInput,
  type Priority,
  type PropertyPriority,
  type PropertyProfileInput,
  type PropertyRecommendation,
  type VehicleProfileInput,
  type VehicleRecommendation,
  type Acquisition,
  MAX_LISTING_RESUBMITS,
  type ListingModerationInfo,
  type ResubmitListingInput,
} from "@novoseminovo/shared-types";
import { vehicleBrandVariants } from "@novoseminovo/shared-types";
import { leadOrigin } from "../common/acquisition";
import { PrismaService } from "../prisma/prisma.service";
import type { MetaEventContext } from "../meta/meta-conversions";
import { MetaConversionsService } from "../meta/meta-conversions.service";
import { listingEvents } from "../common/listing-events";
import { assertNotImportedYet } from "./import-origin";
import { NotificationsService } from "../notifications/notifications.service";
import { VehiclesService } from "../vehicles/vehicles.service";
import { FipeService } from "../vehicles/fipe.service";
import { assertNoContactInfo, contactInfoMessage, findContactInfo } from "../common/contact-filter";
import { GeocodingService } from "./geocoding.service";
import { PaymentsService } from "../payments/payments.service";
import { blurRegions, previewForVision } from "../common/plate-blur";
import { getPhotoStorage, readPhotoBytes } from "../common/storage";
import {
  LISTING_STATUSES_COUNTED_IN_PLAN_QUOTA,
  listingLimitFor,
  listingLimitMessage,
} from "../partners/partners.service";
import { AiService } from "./ai.service";
import {
  DEFAULT_RATE,
  buildListingFilterWhere,
  listingInclude,
  mimeTypeFromUrl,
  priceAmortization,
  principalFromInstallment,
  toListingDetail,
  toListingSummary,
  toMyListingSummary,
  type ListingWithDetails,
  widthsOf,
} from "./listings.mapper";
import { AffiliatesService } from "../affiliates/affiliates.service";
import { sanitizeUpload } from "../common/image-safety";
import { removePhotoWithVariants, savePhotoWithVariants } from "../common/photo-variants";
import { initialReviewStatus, visibleReviewWhere } from "../reviews/review-moderation.service";

// Não existe campo de "tipo de carroceria" (SUV/hatch/sedã) no schema (ver
// comentário em popularBrands acima) — esses atributos de VehicleDetails são
// o proxy mais próximo que já temos pra cada prioridade de perfil, usados
// tanto pra ordenar o fallback sem IA quanto, via candidateInfo, pro
// AiService.recommendVehicle levar isso em conta na escolha.
function vehicleProfileScore(listing: ListingWithDetails, budgetRangeMax: number, priority: Priority): number {
  const priceScore = Math.abs(Number(listing.price) - budgetRangeMax);
  const details = listing.vehicleDetails;
  if (!details) return priceScore;

  const ECONOMY_FUEL = new Set(["flex", "ethanol", "hybrid", "electric"]);
  let bonus = 0;
  if (priority === "economy" && ECONOMY_FUEL.has(details.fuelType)) bonus -= 3000;
  if (priority === "space" && (details.doors ?? 0) >= 4) bonus -= 3000;
  if (priority === "comfort" && details.transmission === "automatic") bonus -= 3000;
  if (priority === "reliability") bonus -= Math.max(0, 5000 - details.mileage * 0.02);

  return priceScore + bonus;
}

// Mesma ideia de vehicleProfileScore acima, pra imóvel. Sem campo de
// distância/trânsito no schema, "location" não tem proxy melhor que preço —
// cai de volta pro mesmo critério de proximidade do teto do orçamento.
function propertyProfileScore(listing: ListingWithDetails, budgetRangeMax: number, priority: PropertyPriority): number {
  const price = Number(listing.price);
  if (priority === "price") return price;

  const priceScore = Math.abs(price - budgetRangeMax);
  const details = listing.propertyDetails;
  if (!details) return priceScore;

  let bonus = 0;
  if (priority === "space") bonus -= Number(details.areaM2) * 10;
  if (priority === "condo_amenities" && details.condoFee) bonus -= 3000;
  if (priority === "low_maintenance") {
    if (details.propertyType === "apartment") bonus -= 2000;
    if (details.condoFee) bonus += Number(details.condoFee) * 2;
  }

  return priceScore + bonus;
}

export type ListingSearchQuery = {
  assetType?: string;
  q?: string;
  state?: string;
  city?: string;
  priceMin?: string;
  priceMax?: string;
  yearMin?: string;
  yearMax?: string;
  bedroomsMin?: string;
  brand?: string;
  model?: string;
  transmission?: string;
  fuelType?: string;
  mileageMax?: string;
  propertyType?: string;
  purpose?: string;
  neighborhood?: string;
  limit?: string;
  // Área do mapa: "oeste,sul,leste,norte" (graus). Só imóveis com coordenada.
  bbox?: string;
  features?: string | string[];
  conditions?: string | string[];
  noAuction?: string;
  bodyType?: string;
};

// Query vinda da URL: o Express transforma "?a[x]=1" em objeto e "?a=1&a=2"
// em lista. Campo de texto só aceita texto (até 200 caracteres); features e
// conditions aceitam lista. O resto é descartado em vez de virar erro 500.
const LIST_FIELDS = new Set(["features", "conditions"]);
export function normalizeSearchQuery(raw: Record<string, unknown>): ListingSearchQuery {
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (typeof value === "string") query[key] = value.slice(0, 200);
    else if (LIST_FIELDS.has(key) && Array.isArray(value) && value.every((item) => typeof item === "string")) {
      query[key] = (value as string[]).slice(0, 30).map((item) => item.slice(0, 60));
    }
  }
  return query as ListingSearchQuery;
}

function toNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// Status de anúncio que já foi público e saiu do ar (ver getDetail: 410).
const LISTING_GONE_STATUSES: string[] = ["sold", "paused", "expired"];

// Query string é texto livre — nunca confiar que "transmission=qualquercoisa"
// bate com o enum do Prisma. Valor fora da lista vira "sem filtro" em vez de
// estourar erro 500 no banco.
export const MAX_LISTING_PHOTOS = 20;

const TRANSMISSION_VALUES = new Set(["manual", "automatic"]);
const FUEL_TYPE_VALUES = new Set(["flex", "gasoline", "ethanol", "diesel", "electric", "hybrid"]);
const PROPERTY_TYPE_VALUES = new Set(["house", "apartment", "land", "commercial", "penthouse", "farm", "warehouse", "condo_house", "studio", "store", "garage"]);

function toEnum<T extends string>(value: string | undefined, allowed: Set<T>): T | undefined {
  return value && allowed.has(value as T) ? (value as T) : undefined;
}

const VEHICLE_BODY_TYPE_VALUES = new Set<string>(VEHICLE_BODY_TYPE_OPTIONS.map((option) => option.value));
const VEHICLE_FEATURE_VALUES = new Set<string>(VEHICLE_FEATURE_OPTIONS.map((option) => option.value));
const VEHICLE_CONDITION_VALUES = new Set<string>(VEHICLE_CONDITION_OPTIONS.map((option) => option.value));

// "?conditions=a,b" ou "?conditions=a&conditions=b" — valor desconhecido é ignorado.
function toList(value: string | string[] | undefined, allowed: Set<string>): string[] | undefined {
  if (!value) return undefined;
  const items = (Array.isArray(value) ? value : [value]).flatMap((item) => item.split(",")).map((item) => item.trim());
  const valid = [...new Set(items.filter((item) => allowed.has(item)))];
  return valid.length ? valid : undefined;
}

@Injectable()
export class ListingsService {
  private readonly logger = new Logger(ListingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly vehicles: VehiclesService,
    private readonly fipe: FipeService,
    private readonly ai: AiService,
    private readonly payments: PaymentsService,
    private readonly geocoding: GeocodingService,
    private readonly affiliates: AffiliatesService,
    @Optional() private readonly meta?: MetaConversionsService,
  ) {}

  // ---------- Planos por anúncio (pessoa física) ----------

  // "Turbinar" (no cadastro ou depois): cria a compra pendente e devolve o
  // checkout do Stripe; sem Stripe configurado, aplica na hora (simulação,
  // igual às assinaturas).
  async startBoost(listingId: string, userId: string, tierId: string): Promise<StartBoostResult> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId }, include: { owner: { select: { email: true } } } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== userId) throw new ForbiddenException("Você só pode turbinar os seus próprios anúncios.");
    if (listing.partnerId) throw new BadRequestException("Anúncio de loja já tem os benefícios do plano mensal da loja.");
    if (listing.status === "sold" || listing.status === "rejected") throw new BadRequestException("Este anúncio não pode mais ser turbinado.");
    const tier = listingTier(tierId);
    if (tier.price <= 0) throw new BadRequestException("Escolha Flex, Turbo ou Nitro.");
    if (tier.rank <= listingTier(listing.planTier).rank) throw new BadRequestException(`O anúncio já está no plano ${listingTier(listing.planTier).name} ou superior.`);

    const purchase = await this.prisma.listingBoostPurchase.create({
      data: { listingId, userId, tier: tier.id, amount: tier.price },
    });
    if (!this.payments.isEnabled()) {
      await this.applyBoost(purchase.id);
      return { applied: true };
    }
    const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";
    const { url, sessionId } = await this.payments.createListingBoostCheckout({
      purchaseId: purchase.id,
      listingId,
      tierName: tier.name,
      amount: tier.price,
      email: listing.owner.email,
      successUrl: `${webOrigin}/anuncio/${listingId}?pagamento=ok&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${webOrigin}/anuncio/${listingId}?pagamento=cancelado`,
    });
    await this.prisma.listingBoostPurchase.update({ where: { id: purchase.id }, data: { stripeSessionId: sessionId } });
    return { url, applied: false };
  }

  // Plano de anúncio estornado no Stripe: deixa de contar como receita, a
  // comissão do afiliado cai e o anúncio volta ao maior plano que continua
  // pago (ou ao Grátis). Estorno parcial só fica no log.
  async refundBoost(purchaseId: string, fullRefund: boolean): Promise<void> {
    const purchase = await this.prisma.listingBoostPurchase.findUnique({ where: { id: purchaseId }, include: { listing: true } });
    if (!purchase || purchase.status !== "paid") return;
    if (!fullRefund) {
      this.logger.warn(`Estorno parcial no plano de anúncio ${purchaseId} — receita e plano mantidos; confira no Stripe.`);
      return;
    }
    await this.prisma.listingBoostPurchase.update({ where: { id: purchaseId }, data: { status: "refunded", refundedAt: new Date() } });
    await this.affiliates.cancelCommission(`boost:${purchaseId}`);
    if (purchase.listing.planTier === purchase.tier) {
      const stillPaid = await this.prisma.listingBoostPurchase.findMany({ where: { listingId: purchase.listingId, status: "paid" }, select: { tier: true } });
      const best = stillPaid.map((row) => listingTier(row.tier)).sort((a, b) => b.rank - a.rank)[0] ?? listingTier("free");
      await this.prisma.listing.update({ where: { id: purchase.listingId }, data: { planTier: best.id, tierRank: best.rank } });
    }
    this.logger.log(`Plano de anúncio ${purchaseId} estornado`);
  }

  async confirmBoost(listingId: string, userId: string, sessionId: string): Promise<{ tier: string }> {
    const purchaseId = await this.payments.confirmListingBoostSession(sessionId);
    const purchase = purchaseId ? await this.prisma.listingBoostPurchase.findUnique({ where: { id: purchaseId } }) : null;
    if (!purchase || purchase.listingId !== listingId || purchase.userId !== userId) {
      throw new BadRequestException("Pagamento não encontrado ou ainda não confirmado pelo Stripe.");
    }
    await this.applyBoost(purchase.id);
    return { tier: purchase.tier };
  }

  // Admin (/admin/assinaturas): planos de anúncio pagos por pessoa física.
  async listBoostPurchases() {
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const [recent, month] = await Promise.all([
      this.prisma.listingBoostPurchase.findMany({
        where: { status: "paid" },
        include: { listing: { select: { title: true } } },
        orderBy: { paidAt: "desc" },
        take: 30,
      }),
      this.prisma.listingBoostPurchase.aggregate({
        where: { status: "paid", paidAt: { gte: monthStart } },
        _sum: { amount: true },
        _count: true,
      }),
    ]);
    return {
      monthTotal: Number(month._sum.amount ?? 0),
      monthCount: month._count,
      recent: recent.map((purchase) => ({
        id: purchase.id,
        listingId: purchase.listingId,
        listingTitle: purchase.listing.title,
        tier: listingTier(purchase.tier).name,
        amount: Number(purchase.amount),
        paidAt: (purchase.paidAt ?? purchase.createdAt).toISOString(),
      })),
    };
  }

  // Idempotente: o retorno do checkout e o webhook podem chegar os dois.
  // Nunca rebaixa (comprou Turbo depois de Nitro? fica Nitro).
  async applyBoost(purchaseId: string): Promise<void> {
    const purchase = await this.prisma.listingBoostPurchase.findUnique({ where: { id: purchaseId }, include: { listing: true } });
    if (!purchase || purchase.status === "paid") return;
    const tier = listingTier(purchase.tier);
    await this.prisma.$transaction([
      this.prisma.listingBoostPurchase.update({ where: { id: purchaseId }, data: { status: "paid", paidAt: new Date() } }),
      ...(tier.rank > listingTier(purchase.listing.planTier).rank
        ? [this.prisma.listing.update({ where: { id: purchase.listingId }, data: { planTier: tier.id, tierRank: tier.rank } })]
        : []),
    ]);
    // Comissão de afiliado só sobre pagamento de verdade (sem Stripe a compra
    // é simulada e não tem stripeSessionId).
    if (purchase.stripeSessionId) {
      await this.affiliates.recordListingPlan(purchaseId).catch((error: Error) => this.logger.warn(`Comissão de afiliado não registrada (${purchaseId}): ${error.message}`));
    }
    // Anúncio pago não espera a fila: a moderação automática analisa na hora.
    listingEvents.emit("pagamento-confirmado", purchase.listingId);
  }

  async search(rawQuery: ListingSearchQuery): Promise<ListingSummary[]> {
    const query = normalizeSearchQuery(rawQuery);
    const assetType = query.assetType === "vehicle" || query.assetType === "property" ? query.assetType : undefined;
    const where: Prisma.ListingWhereInput = {
      status: "active",
      ...buildListingFilterWhere(assetType, {
        q: query.q,
        state: query.state,
        city: query.city,
        priceMin: toNumber(query.priceMin),
        priceMax: toNumber(query.priceMax),
        yearMin: toNumber(query.yearMin),
        yearMax: toNumber(query.yearMax),
        bedroomsMin: toNumber(query.bedroomsMin),
        brand: query.brand,
        model: query.model,
        transmission: toEnum(query.transmission, TRANSMISSION_VALUES),
        fuelType: toEnum(query.fuelType, FUEL_TYPE_VALUES),
        mileageMax: toNumber(query.mileageMax),
        propertyType: toEnum(query.propertyType, PROPERTY_TYPE_VALUES),
        purpose: query.purpose,
        neighborhood: query.neighborhood,
        features: toList(query.features, VEHICLE_FEATURE_VALUES),
        conditions: toList(query.conditions, VEHICLE_CONDITION_VALUES),
        noAuction: query.noAuction === "1" || query.noAuction === "true",
        bodyType: toEnum(query.bodyType, VEHICLE_BODY_TYPE_VALUES),
      }),
    };

    const box = query.bbox?.split(",").map(Number);
    if (box?.length === 4 && box.every(Number.isFinite)) {
      const [west, south, east, north] = box as [number, number, number, number];
      where.latitude = { gte: south, lte: north };
      where.longitude = { gte: west, lte: east };
    }

    const listings = await this.prisma.listing.findMany({
      where,
      include: listingInclude,
      // Destaque pago (crédito da loja) primeiro, depois o plano do anúncio
      // (Nitro → Turbo → Flex/loja → Grátis), depois os mais novos.
      orderBy: [{ highlightedUntil: { sort: "desc", nulls: "last" } }, { tierRank: "desc" }, { publishedAt: "desc" }],
      take: Math.min(Math.max(toNumber(query.limit) ?? 60, 1), 60),
    });

    return listings.map(toListingSummary);
  }

  // "Categorias rápidas" na home — marcas com pelo menos um anúncio ativo,
  // ordenadas pelas mais anunciadas. Sem campo de carroceria no schema
  // (SUV/Hatch/Sedã etc., como a Webmotors usa) pra oferecer algo parecido,
  // marca é o recorte mais próximo que já temos de verdade no banco.
  // Tudo que o Google pode indexar: anúncios ativos e vitrines de lojas com
  // anúncio ativo. Só ids/datas — público de propósito (as páginas também são).
  async sitemapEntries(): Promise<{
    listings: { id: string; updatedAt: string }[];
    storefronts: { slug: string; updatedAt?: string }[];
  }> {
    const [listings, partners, lastChange] = await Promise.all([
      this.prisma.listing.findMany({
        where: { status: "active" },
        select: { id: true, updatedAt: true },
        orderBy: { updatedAt: "desc" },
        take: 45000,
      }),
      this.prisma.partner.findMany({
        where: { listings: { some: { status: "active" } } },
        select: { id: true, slug: true },
      }),
      // Data da vitrine = alteração mais recente entre os anúncios ativos dela.
      this.prisma.listing.groupBy({
        by: ["partnerId"],
        where: { status: "active", partnerId: { not: null } },
        _max: { updatedAt: true },
      }),
    ]);
    const lastByPartner = new Map(lastChange.map((row) => [row.partnerId, row._max.updatedAt]));
    return {
      listings: listings.map((listing) => ({ id: listing.id, updatedAt: listing.updatedAt.toISOString() })),
      storefronts: partners.map((partner) => {
        const updatedAt = lastByPartner.get(partner.id);
        return { slug: partner.slug, ...(updatedAt ? { updatedAt: updatedAt.toISOString() } : {}) };
      }),
    };
  }

  // Marcas e modelos que já aparecem em anúncio (filtro da busca; ver
  // search-catalog.ts, que junta com a FIPE).
  async listingBrandNames(): Promise<string[]> {
    const brands = await this.prisma.vehicleBrand.findMany({ where: { details: { some: {} } }, select: { name: true } });
    return brands.map((brand) => brand.name);
  }

  async listingModelNames(brand: string): Promise<string[]> {
    const models = await this.prisma.vehicleModel.findMany({
      where: {
        details: { some: {} },
        brand: { OR: vehicleBrandVariants(brand).map((name) => ({ name: { equals: name, mode: "insensitive" as const } })) },
      },
      select: { name: true },
    });
    return models.map((model) => model.name);
  }

  async popularBrands(limit = 8): Promise<string[]> {
    const brands = await this.prisma.vehicleBrand.findMany({
      where: { details: { some: { listing: { status: "active" } } } },
      orderBy: { details: { _count: "desc" } },
      take: limit,
      select: { name: true },
    });
    return brands.map((brand) => brand.name);
  }

  // "IA" aqui é estatística simples, de propósito: média de anúncios ativos
  // parecidos já na própria base, sem depender de nenhuma chave de API.
  // Menos de 3 anúncios parecidos = amostra pequena demais pra significar
  // algo, devolve undefined (o site esconde a sugestão nesse caso).
  async suggestPrice(query: {
    assetType?: string;
    brand?: string;
    model?: string;
    propertyType?: string;
    city?: string;
  }): Promise<PriceSuggestion | undefined> {
    const assetType = query.assetType === "vehicle" ? "vehicle" : query.assetType === "property" ? "property" : undefined;
    if (!assetType) return undefined;

    const where: Prisma.ListingWhereInput = { status: "active", type: assetType };
    if (assetType === "vehicle") {
      if (!query.brand || !query.model) return undefined;
      where.vehicleDetails = {
        brand: { name: { equals: query.brand, mode: "insensitive" } },
        model: { name: { equals: query.model, mode: "insensitive" } },
      };
    } else {
      const propertyType = toEnum(query.propertyType, PROPERTY_TYPE_VALUES);
      if (!propertyType || !query.city) return undefined;
      where.propertyDetails = { propertyType: propertyType as PropertyType };
      where.city = { equals: query.city, mode: "insensitive" };
    }

    const matches = await this.prisma.listing.findMany({ where, select: { price: true }, take: 200 });
    if (matches.length < 3) return undefined;

    const prices = matches.map((m) => Number(m.price)).sort((a, b) => a - b);
    const mid = Math.floor(prices.length / 2);
    const median = prices.length % 2 === 0 ? (prices[mid - 1]! + prices[mid]!) / 2 : prices[mid]!;

    return { suggestedPrice: Math.round(median), sampleSize: prices.length };
  }

  // Botão "qual carro é ideal pra mim?". A faixa de orçamento (regra prática
  // de 10-15% da renda comprometida com o carro, nunca mais que metade do que
  // sobra depois dos gastos fixos) é calculada aqui, sem depender de IA —
  // só a escolha entre os candidatos elegíveis e o resumo consultivo usam
  // AiService, e tudo funciona em modo degradado (sem IA) se a chave não
  // estiver configurada, igual suggestPrice acima.
  async recommendVehicle(profile: VehicleProfileInput): Promise<VehicleRecommendation> {
    const rate = DEFAULT_RATE.vehicle.monthly;
    const disposableIncome = profile.monthlyIncome - profile.monthlyFixedExpenses;
    const ruleOfThumbMax = profile.monthlyIncome * 0.15;
    const safeMonthlyCarBudget = Math.max(0, Math.min(ruleOfThumbMax, disposableIncome * 0.5));
    // Do orçamento mensal com o carro, uma parte vira parcela e o resto cobre
    // seguro + combustível (não dá pra comprometer 100% com a parcela).
    const installmentBudget = safeMonthlyCarBudget * 0.7;
    const principal = principalFromInstallment(installmentBudget, rate, profile.installments);
    const budgetRangeMax = Math.round(principal + profile.availableDownPayment);
    const budgetRangeMin = Math.round(Math.max(0, budgetRangeMax * 0.6));

    const cityFilter = profile.preferredCity ? { city: { equals: profile.preferredCity, mode: "insensitive" as const } } : {};

    let candidates = await this.prisma.listing.findMany({
      where: {
        status: "active",
        type: "vehicle",
        price: { gte: budgetRangeMin * 0.7, lte: Math.max(budgetRangeMax * 1.15, 1) },
        ...cityFilter,
      },
      include: listingInclude,
      orderBy: { price: "asc" },
      take: 25,
    });

    // Faixa calculada pode não ter nenhum anúncio ativo (catálogo pequeno,
    // ou perfil muito apertado) — em vez de devolver vazio, alarga primeiro
    // soltando o preço (mantém a cidade, que foi escolha explícita da
    // pessoa) e, se ainda assim não achar nada, solta tudo.
    const withinBudget = candidates.length > 0;
    if (!withinBudget) {
      candidates = await this.prisma.listing.findMany({
        where: { status: "active", type: "vehicle", ...cityFilter },
        include: listingInclude,
        orderBy: { price: "asc" },
        take: 25,
      });
    }
    if (candidates.length === 0) {
      candidates = await this.prisma.listing.findMany({
        where: { status: "active", type: "vehicle" },
        include: listingInclude,
        orderBy: { price: "asc" },
        take: 25,
      });
    }

    if (this.ai.isEnabled() && candidates.length > 0) {
      const candidateInfo = candidates
        .filter((c) => c.vehicleDetails)
        .map((c) => ({
          id: c.id,
          title: c.title,
          price: Number(c.price),
          year: c.vehicleDetails!.yearModel,
          mileage: c.vehicleDetails!.mileage,
          fuelType: c.vehicleDetails!.fuelType,
          transmission: c.vehicleDetails!.transmission,
          doors: c.vehicleDetails!.doors ?? undefined,
          city: c.city,
        }));
      const summaries = new Map(candidates.map((c) => [c.id, toListingSummary(c)]));
      const advice = await this.ai.recommendVehicle(
        profile,
        { min: budgetRangeMin, max: budgetRangeMax },
        candidateInfo,
        withinBudget,
      );
      // null = IA das páginas públicas parada por hoje: segue para o resultado sem IA abaixo.
      if (advice) {
        return {
          budgetRangeMin,
          budgetRangeMax,
          summary: advice.summary,
          recommendations: advice.recommendedListingIds.map((id) => summaries.get(id)).filter((s): s is ListingSummary => Boolean(s)),
        };
      }
    }

    // Sem IA configurada (ou sem nenhum anúncio no catálogo): devolve só a
    // faixa de orçamento calculada + os anúncios mais alinhados ao perfil
    // (preço mais próximo do teto + atributo relevante pra prioridade
    // escolhida), sem o resumo consultivo — nunca quebra por falta de
    // ANTHROPIC_API_KEY.
    const fallbackRecommendations = candidates
      .slice()
      .sort((a, b) => vehicleProfileScore(a, budgetRangeMax, profile.priority) - vehicleProfileScore(b, budgetRangeMax, profile.priority))
      .slice(0, 5)
      .map(toListingSummary);

    return {
      budgetRangeMin,
      budgetRangeMax,
      summary:
        fallbackRecommendations.length === 0
          ? `Com base na sua renda e gastos, o ideal é um carro entre ${formatBRL(budgetRangeMin)} e ${formatBRL(budgetRangeMax)} — não encontramos nenhum anúncio ativo no catálogo agora.`
          : withinBudget
            ? `Com base na sua renda e gastos, o ideal é um carro entre ${formatBRL(budgetRangeMin)} e ${formatBRL(budgetRangeMax)}, considerando ${profile.installments}x de financiamento.`
            : `Com base na sua renda e gastos, o ideal seria um carro entre ${formatBRL(budgetRangeMin)} e ${formatBRL(budgetRangeMax)} — não há anúncios ativos exatamente nessa faixa agora, então mostramos as opções mais próximas do catálogo.`,
      recommendations: fallbackRecommendations,
    };
  }

  // Mesma ideia de recommendVehicle acima, pra imóvel — regra prática
  // diferente (bancos brasileiros costumam limitar a parcela do
  // financiamento imobiliário a ~30% da renda bruta, não os 10-15% do
  // carro) e filtra só imóveis à venda (não faz sentido recomendar aluguel
  // pra quem está calculando financiamento).
  async recommendProperty(profile: PropertyProfileInput): Promise<PropertyRecommendation> {
    const rate = DEFAULT_RATE.property.monthly;
    const disposableIncome = profile.monthlyIncome - profile.monthlyFixedExpenses;
    const ruleOfThumbMax = profile.monthlyIncome * 0.3;
    const safeMonthlyHousingBudget = Math.max(0, Math.min(ruleOfThumbMax, disposableIncome * 0.6));
    // Do orçamento mensal com o imóvel, uma parte vira parcela e o resto
    // cobre condomínio + IPTU.
    const installmentBudget = safeMonthlyHousingBudget * 0.75;
    const principal = principalFromInstallment(installmentBudget, rate, profile.installments);
    const budgetRangeMax = Math.round(principal + profile.availableDownPayment);
    const budgetRangeMin = Math.round(Math.max(0, budgetRangeMax * 0.6));

    const cityFilter = profile.preferredCity ? { city: { equals: profile.preferredCity, mode: "insensitive" as const } } : {};
    const neighborhoodFilter = profile.preferredNeighborhood
      ? { neighborhood: { equals: profile.preferredNeighborhood, mode: "insensitive" as const } }
      : {};
    const bedroomsFilter = profile.minBedrooms !== undefined ? { bedrooms: { gte: profile.minBedrooms } } : {};

    let candidates = await this.prisma.listing.findMany({
      where: {
        status: "active",
        type: "property",
        price: { gte: budgetRangeMin * 0.7, lte: Math.max(budgetRangeMax * 1.15, 1) },
        ...cityFilter,
        ...neighborhoodFilter,
        propertyDetails: { purpose: "sale", ...bedroomsFilter },
      },
      include: listingInclude,
      orderBy: { price: "asc" },
      take: 25,
    });

    // Igual a recommendVehicle, mas em mais estágios: bairro é uma escolha
    // bem mais estreita que cidade, então alarga soltando nessa ordem —
    // preço (calculado pelo sistema) primeiro, depois bairro (mais estreito),
    // depois cidade, e só por último os quartos mínimos — até achar algo ou
    // sobrar só "à venda".
    const withinBudget = candidates.length > 0;
    if (!withinBudget) {
      candidates = await this.prisma.listing.findMany({
        where: { status: "active", type: "property", ...cityFilter, ...neighborhoodFilter, propertyDetails: { purpose: "sale", ...bedroomsFilter } },
        include: listingInclude,
        orderBy: { price: "asc" },
        take: 25,
      });
    }
    if (candidates.length === 0) {
      candidates = await this.prisma.listing.findMany({
        where: { status: "active", type: "property", ...cityFilter, propertyDetails: { purpose: "sale", ...bedroomsFilter } },
        include: listingInclude,
        orderBy: { price: "asc" },
        take: 25,
      });
    }
    if (candidates.length === 0) {
      candidates = await this.prisma.listing.findMany({
        where: { status: "active", type: "property", propertyDetails: { purpose: "sale", ...bedroomsFilter } },
        include: listingInclude,
        orderBy: { price: "asc" },
        take: 25,
      });
    }
    if (candidates.length === 0) {
      candidates = await this.prisma.listing.findMany({
        where: { status: "active", type: "property", propertyDetails: { purpose: "sale" } },
        include: listingInclude,
        orderBy: { price: "asc" },
        take: 25,
      });
    }

    if (this.ai.isEnabled() && candidates.length > 0) {
      const candidateInfo = candidates
        .filter((c) => c.propertyDetails)
        .map((c) => ({
          id: c.id,
          title: c.title,
          price: Number(c.price),
          propertyType: c.propertyDetails!.propertyType,
          areaM2: Number(c.propertyDetails!.areaM2),
          bedrooms: c.propertyDetails!.bedrooms ?? undefined,
          city: c.city,
          neighborhood: c.neighborhood ?? undefined,
        }));
      const summaries = new Map(candidates.map((c) => [c.id, toListingSummary(c)]));
      const advice = await this.ai.recommendProperty(
        profile,
        { min: budgetRangeMin, max: budgetRangeMax },
        candidateInfo,
        withinBudget,
      );
      // null = IA das páginas públicas parada por hoje: segue para o resultado sem IA abaixo.
      if (advice) {
        return {
          budgetRangeMin,
          budgetRangeMax,
          summary: advice.summary,
          recommendations: advice.recommendedListingIds.map((id) => summaries.get(id)).filter((s): s is ListingSummary => Boolean(s)),
        };
      }
    }

    const fallbackRecommendations = candidates
      .slice()
      .sort((a, b) => propertyProfileScore(a, budgetRangeMax, profile.priority) - propertyProfileScore(b, budgetRangeMax, profile.priority))
      .slice(0, 5)
      .map(toListingSummary);

    return {
      budgetRangeMin,
      budgetRangeMax,
      summary:
        fallbackRecommendations.length === 0
          ? `Com base na sua renda e gastos, o ideal é um imóvel entre ${formatBRL(budgetRangeMin)} e ${formatBRL(budgetRangeMax)} — não encontramos nenhum anúncio à venda no catálogo agora.`
          : withinBudget
            ? `Com base na sua renda e gastos, o ideal é um imóvel entre ${formatBRL(budgetRangeMin)} e ${formatBRL(budgetRangeMax)}, considerando ${profile.installments}x de financiamento.`
            : `Com base na sua renda e gastos, o ideal seria um imóvel entre ${formatBRL(budgetRangeMin)} e ${formatBRL(budgetRangeMax)} — não há anúncios ativos exatamente nessa faixa agora, então mostramos as opções mais próximas do catálogo.`,
      recommendations: fallbackRecommendations,
    };
  }

  async getDetail(id: string, viewer?: { id: string; role: Role }) {
    const listing = await this.prisma.listing.findUnique({
      where: { id },
      include: listingInclude,
    });
    if (!listing) throw new NotFoundException(`Anúncio ${id} não encontrado`);

    // Antes de aprovado (ou depois de recusado/vendido/expirado), só o dono e
    // um admin podem ver — pra qualquer outra pessoa, isso não existe. 404 em
    // vez de 403 pra não confirmar que o id é válido.
    const isOwner = viewer?.id === listing.ownerUserId;
    const isAdmin = viewer?.role === "admin";
    if (listing.status !== "active" && !isOwner && !isAdmin) {
      // Já foi público e saiu do ar (vendido, pausado, expirado): 410 com só
      // a categoria e a cidade — o site manda para a busca equivalente em vez
      // de um 404 (auditoria de SEO, 21/11/2026). Rascunho, em análise e
      // recusado nunca foram públicos: continuam 404.
      if (LISTING_GONE_STATUSES.includes(listing.status)) {
        throw new GoneException({
          statusCode: 410,
          message: "Este anúncio saiu do ar.",
          status: listing.status,
          assetType: listing.type,
          state: listing.state,
          city: listing.city,
        });
      }
      throw new NotFoundException(`Anúncio ${id} não encontrado`);
    }

    if (listing.status === "active") {
      await this.prisma.listing.update({ where: { id }, data: { viewsCount: { increment: 1 } } });
    }

    const reviewStatus = await this.getReviewStatus(listing.id, listing.ownerUserId, viewer?.id);
    return toListingDetail(listing, reviewStatus, isOwner || isAdmin, Boolean(viewer), await this.sellerStats(listing.partnerId, listing.ownerUserId));
  }

  // Nota, avaliações e anúncios no ar do anunciante (cartão do formulário de contato).
  private async sellerStats(partnerId: string | null, ownerUserId: string) {
    const [reviews, activeListings] = await Promise.all([
      this.prisma.review.aggregate({
        where: { ...(partnerId ? { reviewedPartnerId: partnerId } : { reviewedUserId: ownerUserId }), ...visibleReviewWhere },
        _avg: { rating: true },
        _count: true,
      }),
      this.prisma.listing.count({ where: { status: "active", ...(partnerId ? { partnerId } : { ownerUserId, partnerId: null }) } }),
    ]);
    return {
      rating: reviews._count > 0 && reviews._avg.rating != null ? Math.round(reviews._avg.rating * 10) / 10 : undefined,
      reviewCount: reviews._count,
      activeListings,
    };
  }

  // "can_review" exige ter conversado sobre o anúncio — sem isso, qualquer
  // visitante logado poderia avaliar sem nunca ter interagido com o
  // vendedor/loja. Dono do próprio anúncio e visitante anônimo nunca avaliam.
  private async getReviewStatus(
    listingId: string,
    ownerUserId: string,
    viewerId: string | undefined,
  ): Promise<ListingDetail["reviewStatus"]> {
    if (!viewerId || viewerId === ownerUserId) return "not_eligible";

    const hasConversation = await this.prisma.conversation.findFirst({
      where: { listingId, buyerId: viewerId },
    });
    if (!hasConversation) return "not_eligible";

    const existingReview = await this.prisma.review.findFirst({
      where: { listingId, reviewerId: viewerId },
    });
    return existingReview ? "already_reviewed" : "can_review";
  }

  async createReview(listingId: string, reviewerId: string, input: CreateReviewInput): Promise<void> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId === reviewerId) {
      throw new BadRequestException("Você não pode avaliar o seu próprio anúncio.");
    }

    const hasConversation = await this.prisma.conversation.findFirst({
      where: { listingId, buyerId: reviewerId },
    });
    if (!hasConversation) {
      throw new ForbiddenException("Você precisa ter conversado sobre este anúncio pra avaliar.");
    }

    const existingReview = await this.prisma.review.findFirst({ where: { listingId, reviewerId } });
    if (existingReview) throw new ConflictException("Você já avaliou este anúncio.");

    // Moderação: nota sem texto entra direto; texto com contato é recusado;
    // o resto espera a IA ou o admin (ver reviews/review-moderation.service).
    const moderation = initialReviewStatus(input.comment);
    await this.prisma.review.create({
      data: {
        reviewerId,
        listingId,
        rating: input.rating,
        comment: input.comment,
        reviewedUserId: listing.partnerId ? undefined : listing.ownerUserId,
        reviewedPartnerId: listing.partnerId ?? undefined,
        status: moderation.status,
        moderationNote: moderation.note,
        moderatedAt: moderation.status === "pending" ? undefined : new Date(),
      },
    });
    if (moderation.status === "pending") listingEvents.emit("avaliacao-nova");
    if (moderation.status !== "approved") return;

    const recipientId = listing.partnerId
      ? (await this.prisma.partner.findUnique({ where: { id: listing.partnerId } }))?.ownerUserId
      : listing.ownerUserId;
    if (recipientId) {
      await this.notifications.notify(recipientId, "new_review", {
        listingId: listing.id,
        listingTitle: listing.title,
        rating: input.rating,
      });
    }
  }

  async simulateFinancing(
    listingId: string,
    input: { assetPrice: number; downPaymentPct: number; installments: number },
  ): Promise<FinancingSimulationResult> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);

    const rateInfo = DEFAULT_RATE[listing.type];
    const downPayment = input.assetPrice * input.downPaymentPct;
    const installmentValue = priceAmortization(
      input.assetPrice - downPayment,
      rateInfo.monthly,
      input.installments,
    );

    const result: FinancingSimulationResult = {
      downPaymentLabel: `${formatBRL(downPayment)} (${Math.round(input.downPaymentPct * 100)}%)`,
      installmentLabel: `${input.installments}x de ${formatBRL(installmentValue)}`,
      rateLabel: rateInfo.label,
    };

    await this.prisma.financingSimulation.create({
      data: {
        listingId,
        simType: listing.type === "vehicle" ? "vehicle_cdc" : "real_estate_financing",
        downPayment,
        installments: input.installments,
        estimatedRate: rateInfo.monthly * 100,
        result: result as unknown as Prisma.InputJsonValue,
      },
    });

    return result;
  }

  // Clique em "Chamar no WhatsApp" na página do anúncio. Sem corpo/estado —
  // só registra o lead pro funil do parceiro. Exige login (o número do
  // vendedor nem chega a quem não entrou), então todo lead tem comprador.
  // Anúncio de vendedor individual não gera lead (Lead exige partnerId),
  // igual ao chat em ConversationsService.startConversation.
  async registerWhatsappClick(listingId: string, buyerId: string, acquisition?: Acquisition, metaContext?: MetaEventContext): Promise<{ leadCreated: boolean }> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (!listing.partnerId) return { leadCreated: false };

    const existing = await this.prisma.lead.findFirst({
      where: { listingId, partnerId: listing.partnerId, source: "whatsapp", buyerId },
    });
    if (existing) return { leadCreated: false };

    await this.prisma.lead.create({
      data: { partnerId: listing.partnerId, listingId, buyerId, source: "whatsapp", status: "new", ...(await leadOrigin(this.prisma, buyerId, acquisition)) },
    });
    void this.meta?.track("Lead", metaContext, { userId: buyerId }, listing.type === "property" ? "imovel" : "veiculo");
    return { leadCreated: true };
  }

  // Denúncia de anúncio. Sem dedupe por enquanto: se a mesma pessoa denunciar
  // duas vezes, vira duas linhas na fila do admin (menos código, e o admin já
  // vê o autor/anúncio repetidos de cara).
  async createReport(listingId: string, reporterId: string, reason: string): Promise<void> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId === reporterId) {
      throw new BadRequestException("Você não pode denunciar o seu próprio anúncio.");
    }

    await this.prisma.report.create({
      data: { listingId, reporterId, reason, status: "open" },
    });
  }

  async listMine(ownerUserId: string): Promise<MyListingSummary[]> {
    const listings = await this.prisma.listing.findMany({
      where: { ownerUserId },
      include: listingInclude,
      orderBy: { createdAt: "desc" },
    });
    return listings.map(toMyListingSummary);
  }


  // Dados de VehicleDetails/PropertyDetails pro create do anúncio — comum a
  // "Anunciar" (create, abaixo) e à importação do CRM (IntegrationsService).
  // Resolvido antes do create: precisamos do brandId/modelId já definidos
  // (como string, não como { connect }) pra procurar/criar o Vehicle com a
  // mesma placa — ver VehiclesService.resolveForListing.
  async prepareDetails(
    ownerUserId: string,
    input: CreateListingInput,
  ): Promise<{
    detailsData: Pick<Prisma.ListingCreateInput, "vehicleDetails" | "propertyDetails">;
    linkedVehicleId?: string;
  }> {
    let vehicleBrandModel: Awaited<ReturnType<typeof this.vehicles.resolveBrandAndModel>> | undefined;
    let linkedVehicleId: string | undefined;
    let fipeMatch: { fipeCode: string; price: number } | undefined;
    if (input.assetType === "vehicle") {
      vehicleBrandModel = await this.vehicles.resolveBrandAndModel(input.brand, input.model);
      // Best-effort — nunca atrasa nem derruba a criação do anúncio se a
      // FIPE estiver fora do ar ou não reconhecer marca/modelo (ver FipeService).
      fipeMatch = input.fipeModelCode
        ? await this.fipe.priceForVersion(input.brand, input.fipeModelCode, input.yearModel)
        : await this.fipe.lookupPrice(input.brand, input.model, input.yearModel);
      if (input.plate) {
        linkedVehicleId = await this.vehicles.resolveForListing({
          plate: input.plate,
          ownerUserId,
          brandId: vehicleBrandModel.brand.connect.id,
          modelId: vehicleBrandModel.model.connect.id,
          yearManufacture: input.yearManufacture,
          yearModel: input.yearModel,
          color: input.color,
        });
      }
    }

    const detailsData: Pick<Prisma.ListingCreateInput, "vehicleDetails" | "propertyDetails"> =
      input.assetType === "vehicle"
        ? {
            vehicleDetails: {
              create: {
                ...vehicleBrandModel!,
                version: input.version,
                yearManufacture: input.yearManufacture,
                yearModel: input.yearModel,
                mileage: input.mileage,
                transmission: input.transmission,
                fuelType: input.fuelType,
                color: input.color,
                doors: input.doors,
                bodyType: input.bodyType,
                steering: input.steering,
                engine: input.engine?.trim() || undefined,
                features: [...new Set(input.features ?? [])],
                conditions: [...new Set(input.conditions ?? [])],
                condition: "used",
                fipeCode: fipeMatch?.fipeCode,
                fipePrice: fipeMatch?.price,
                ...(linkedVehicleId ? { vehicle: { connect: { id: linkedVehicleId } } } : {}),
              },
            },
          }
        : {
            propertyDetails: {
              create: {
                propertyType: input.propertyType,
                purpose: input.purpose,
                bedrooms: input.bedrooms,
                suites: input.suites,
                bathrooms: input.bathrooms,
                parkingSpots: input.parkingSpots,
                floor: input.floor,
                areaM2: input.areaM2,
                totalAreaM2: input.totalAreaM2,
                condoFee: input.condoFee,
                iptu: input.iptu,
                features: input.features ?? [],
                streetAddress: input.streetAddress,
              },
            },
          };
    return { detailsData, linkedVehicleId };
  }

  async create(ownerUserId: string, input: CreateListingInput): Promise<MyListingSummary> {
    const { assetType, title, description, price, city, state, neighborhood } = input;

    for (const [field, text] of [["no título", title], ["na descrição", description]] as const) {
      const kind = findContactInfo(text);
      if (kind) throw new BadRequestException(contactInfoMessage(kind, field));
    }

    // Quem tem uma loja/imobiliária cadastrada (dono ou membro da equipe,
    // ver PartnerMember) anuncia sempre em nome dela — é isso que liga o
    // anúncio ao painel do parceiro (estoque, leads, vitrine).
    const partner = await this.prisma.partner.findFirst({
      where: { OR: [{ ownerUserId }, { members: { some: { userId: ownerUserId } } }] },
    });

    // Pessoa física: uma conta por pessoa — sem CPF no cadastro (contas
    // antigas, ou login social), não publica até informar em Meus dados.
    if (!partner) {
      const owner = await this.prisma.user.findUnique({ where: { id: ownerUserId }, select: { cpf: true } });
      if (!owner?.cpf) {
        throw new BadRequestException("Para anunciar como pessoa física, informe seu CPF em Minha conta → Meus dados (é uma conta por pessoa).");
      }
    }

    if (partner && !allowedAssetTypes(partner.type).includes(assetType)) {
      throw new ForbiddenException(assetTypeNotAllowedMessage(partner.type));
    }

    // Limite do plano ou, sem plano, o grátis de loja de veículos e
    // imobiliária (ver listingLimitFor). Pessoa física não tem limite.
    if (partner) {
      const limit = await listingLimitFor(this.prisma, partner);
      if (limit) {
        const currentCount = await this.prisma.listing.count({
          where: { partnerId: partner.id, status: { in: [...LISTING_STATUSES_COUNTED_IN_PLAN_QUOTA] } },
        });
        if (currentCount >= limit.max) throw new ConflictException(listingLimitMessage(limit));
      }
    }

    // Veio de "Importar anúncio": confere de novo (alguém pode ter publicado
    // o mesmo anúncio enquanto esta pessoa revisava).
    const importKey = await assertNotImportedYet(this.prisma, ownerUserId, input.importUrl);

    const { detailsData, linkedVehicleId } = await this.prepareDetails(ownerUserId, input);

    const listing = await this.prisma.listing.create({
      data: {
        type: assetType,
        ownerUserId,
        partnerId: partner?.id,
        title,
        description,
        price,
        city,
        state,
        neighborhood,
        // Vai para a fila do painel do admin — só fica visível na busca
        // depois de aprovado (ver AdminModule), quando publishedAt é definido.
        status: "pending_review",
        tierRank: partner ? PARTNER_LISTING_TIER.rank : 0,
        videoUrl: input.videoUrl?.trim() || undefined,
        financingEnabled: input.financingEnabled ?? true,
        showPhone: input.showPhone ?? true,
        importSource: importKey?.source,
        importSourceId: importKey?.id,
        importUrl: importKey ? input.importUrl : undefined,
        ...detailsData,
      },
      include: listingInclude,
    });

    if (linkedVehicleId) {
      await this.vehicles.logListingPublished(linkedVehicleId, ownerUserId, listing.title);
    }
    if (listing.type === "property") this.geocoding.kick();

    return toMyListingSummary(listing);
  }

  // ---------- Anúncio recusado: corrigir e reenviar ----------

  private async ownedListing(listingId: string, ownerUserId: string) {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    return listing;
  }

  async moderationInfo(listingId: string, ownerUserId: string): Promise<ListingModerationInfo> {
    const listing = await this.ownedListing(listingId, ownerUserId);
    const last = await this.prisma.moderationLog.findFirst({
      where: { listingId, action: { in: ["rejected", "suspended"] } },
      orderBy: { createdAt: "desc" },
      select: { reason: true },
    });
    const resubmitsLeft = Math.max(0, MAX_LISTING_RESUBMITS - listing.resubmitCount);
    return {
      status: listing.status,
      reason: listing.status === "rejected" ? last?.reason ?? undefined : undefined,
      resubmitsLeft,
      canResubmit: listing.status === "rejected" && resubmitsLeft > 0,
    };
  }

  async resubmit(listingId: string, ownerUserId: string, input: ResubmitListingInput): Promise<void> {
    const listing = await this.ownedListing(listingId, ownerUserId);
    if (listing.status !== "rejected") throw new ConflictException("Só um anúncio recusado pode ser corrigido e reenviado.");
    if (listing.resubmitCount >= MAX_LISTING_RESUBMITS) {
      throw new ConflictException(`Este anúncio já foi reenviado ${MAX_LISTING_RESUBMITS} vezes (limite de 3 reenvios). Fale com o suporte.`);
    }
    for (const [field, text] of [["no título", input.title], ["na descrição", input.description]] as const) {
      const kind = findContactInfo(text);
      if (kind) throw new BadRequestException(contactInfoMessage(kind, field));
    }
    const photos = await this.prisma.photo.count({ where: { listingId } });
    if (photos === 0) throw new BadRequestException("Inclua pelo menos uma foto antes de reenviar.");
    await this.prisma.listing.update({
      where: { id: listingId },
      data: {
        title: input.title,
        description: input.description,
        price: input.price,
        status: "pending_review",
        resubmitCount: { increment: 1 },
        autoReviewedAt: null,
        autoReviewNote: null,
      },
    });
    listingEvents.emit("anuncio-reenviado", listingId);
  }

  async updateStatus(
    listingId: string,
    ownerUserId: string,
    input: UpdateListingStatusInput,
  ): Promise<MyListingSummary> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) {
      throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    }

    // O dono só sai de ativo/pausado por aqui — nunca de pending_review/
    // rejected/expired (isso é moderação, ver AdminModule.moderateListing) e
    // nunca de "sold" (é terminal: uma vez vendido, o anúncio não volta a
    // ativo/pausado — quem quiser vender de novo cria um anúncio novo).
    const validTransition =
      (listing.status === "active" && (input.status === "paused" || input.status === "sold")) ||
      (listing.status === "paused" && (input.status === "active" || input.status === "sold"));
    if (!validTransition) {
      throw new ConflictException(
        "Este anúncio precisa estar ativo ou pausado pra isso — anúncios em análise ou recusados só mudam de status pela moderação, e um anúncio vendido não volta atrás.",
      );
    }

    // Reativar conta contra o limite de anúncios no ar — senão os pausados
    // por cancelamento/troca de plano (ver pauseListingsOverLimit) voltavam
    // todos com um clique.
    if (listing.status === "paused" && input.status === "active" && listing.partnerId) {
      const partner = await this.prisma.partner.findUnique({ where: { id: listing.partnerId } });
      const limit = partner ? await listingLimitFor(this.prisma, partner) : undefined;
      if (limit) {
        const live = await this.prisma.listing.count({
          where: { partnerId: listing.partnerId, status: { in: ["active", "pending_review"] } },
        });
        if (live >= limit.max) throw new ConflictException(listingLimitMessage(limit));
      }
    }

    // Anúncio de loja que sai do ar libera o destaque (volta à posição base).
    const releaseHighlight = listing.partnerId && input.status !== "active" ? { tierRank: PARTNER_LISTING_TIER.rank } : {};
    const updated = await this.prisma.listing.update({
      where: { id: listingId },
      data:
        input.status === "sold"
          ? {
              status: input.status,
              soldAt: new Date(),
              soldPrice: input.soldPrice ?? listing.price,
              ...(input.costPrice !== undefined ? { costPrice: input.costPrice } : {}),
              ...releaseHighlight,
            }
          : { status: input.status, pausedByPlan: false, ...releaseHighlight },
      include: listingInclude,
    });
    return toMyListingSummary(updated);
  }

  async addPhotos(
    listingId: string,
    ownerUserId: string,
    files: Express.Multer.File[],
  ): Promise<Photo[]> {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      include: { photos: true },
    });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) {
      throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    }

    if (listing.photos.length + files.length > MAX_LISTING_PHOTOS) {
      throw new BadRequestException(`O anúncio pode ter até ${MAX_LISTING_PHOTOS} fotos.`);
    }
    const startPosition = listing.photos.length;
    const alreadyHasCover = listing.photos.some((photo) => photo.isCover);

    const storage = getPhotoStorage();
    // Antivírus, tipo real e foto redesenhada do zero antes de qualquer outro
    // processamento (ver common/image-safety.ts).
    const safe = await Promise.all(files.map((file) => sanitizeUpload(file)));
    const prepared = listing.type === "vehicle" ? await Promise.all(safe.map((file) => this.blurPlates(file as Express.Multer.File))) : safe;
    // Cópias menores em WebP (320 a 1600 px) feitas da foto já tratada, para
    // o celular baixar o tamanho certo (ver common/photo-variants.ts).
    const saved = await Promise.all(prepared.map((file) => savePhotoWithVariants(storage, file)));

    await this.prisma.photo.createMany({
      data: saved.map(({ url, widths }, index) => ({
        listingId,
        url,
        variantWidths: widths,
        position: startPosition + index,
        isCover: !alreadyHasCover && index === 0,
      })),
    });
    // Foto nova num anúncio em análise: a moderação automática olha de novo
    // (ex.: tinha ficado pra revisão humana por estar sem fotos).
    if (listing.status === "pending_review" && listing.autoReviewedAt) {
      await this.prisma.listing.update({ where: { id: listingId }, data: { autoReviewedAt: null, autoReviewNote: null } });
    }

    const photos = await this.prisma.photo.findMany({
      where: { listingId },
      orderBy: [{ isCover: "desc" }, { position: "asc" }],
    });
    return photos.map((photo) => ({ id: photo.id, url: photo.url, widths: widthsOf(photo) }));
  }

  // Foto de carro: a IA localiza a placa e ela é borrada antes de salvar
  // (estilo Webmotors). Best-effort — sem IA configurada, com
  // PLATE_BLUR_DISABLED=1 ou se algo falhar, a foto sobe como veio.
  private async blurPlates<T extends { buffer: Buffer; mimetype: string }>(file: T): Promise<T> {
    if (process.env.PLATE_BLUR_DISABLED === "1" || !this.ai.isEnabled()) return file;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return file;
    try {
      const preview = await previewForVision(file.buffer);
      const boxes = await this.ai.findLicensePlates(preview.buffer, preview.mimeType);
      if (boxes.length === 0) return file;
      return { ...file, buffer: await blurRegions(file.buffer, boxes) };
    } catch (error) {
      this.logger.warn(`Não foi possível borrar a placa da foto: ${error}`);
      return file;
    }
  }

  async removePhoto(listingId: string, ownerUserId: string, photoId: string): Promise<void> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) {
      throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    }

    const photo = await this.prisma.photo.findUnique({ where: { id: photoId } });
    if (!photo || photo.listingId !== listingId) {
      throw new NotFoundException(`Foto ${photoId} não encontrada`);
    }

    await this.prisma.photo.delete({ where: { id: photoId } });
    // PhotoStorage.remove nunca lança (ver common/storage.ts) — um arquivo
    // que já sumiu do backend não deve impedir a remoção do registro.
    await removePhotoWithVariants(getPhotoStorage(), photo.url, photo.variantWidths);

    if (photo.isCover) {
      const next = await this.prisma.photo.findFirst({ where: { listingId }, orderBy: { position: "asc" } });
      if (next) await this.prisma.photo.update({ where: { id: next.id }, data: { isCover: true } });
    }
  }

  // Disparado pela página de fotos logo depois do upload, se a IA estiver
  // habilitada (ver addPhotos acima). Lê de volta os arquivos já salvos
  // (PhotoStorage.read) e manda pro AiService classificar/ordenar/legendar.
  // Sem ANTHROPIC_API_KEY, devolve as fotos como estão, sem quebrar o
  // upload — a pessoa sempre pode reordenar/legendar na mão depois.
  async classifyPhotos(listingId: string, ownerUserId: string): Promise<Photo[]> {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      include: { photos: { orderBy: { position: "asc" } } },
    });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) {
      throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    }
    if (!this.ai.isEnabled() || listing.photos.length === 0) {
      return listing.photos.map((p) => ({ id: p.id, url: p.url, caption: p.caption ?? undefined, widths: widthsOf(p) }));
    }

    const photosForAi = await Promise.all(
      listing.photos.map(async (photo) => ({
        id: photo.id,
        buffer: await readPhotoBytes(photo.url),
        mimeType: mimeTypeFromUrl(photo.url),
      })),
    );

    const suggestion =
      listing.type === "vehicle"
        ? await this.ai.classifyVehiclePhotos(photosForAi)
        : await this.ai.classifyPropertyPhotos(photosForAi);
    // IA das páginas públicas parada por hoje: fotos como estão.
    if (!suggestion) return listing.photos.map((p) => ({ id: p.id, url: p.url, caption: p.caption ?? undefined, widths: widthsOf(p) }));
    const { photos: classified, coverPhotoId } = suggestion;

    // Fotos que a IA não devolveu (ex.: resposta parcial) ficam no fim, na
    // ordem em que já estavam — nunca somem da galeria por causa disso.
    const classifiedIds = new Set(classified.map((c) => c.photoId));
    const orderedIds = [
      ...classified.sort((a, b) => a.order - b.order).map((c) => c.photoId),
      ...listing.photos.filter((p) => !classifiedIds.has(p.id)).map((p) => p.id),
    ];
    const captionByPhotoId = new Map(classified.map((c) => [c.photoId, c.caption]));

    await this.prisma.$transaction(
      orderedIds.map((photoId, index) =>
        this.prisma.photo.update({
          where: { id: photoId },
          data: {
            position: index,
            isCover: coverPhotoId ? photoId === coverPhotoId : index === 0,
            ...(captionByPhotoId.has(photoId) ? { caption: captionByPhotoId.get(photoId) } : {}),
          },
        }),
      ),
    );

    const updated = await this.prisma.photo.findMany({ where: { listingId }, orderBy: { position: "asc" } });
    return updated.map((p) => ({ id: p.id, url: p.url, caption: p.caption ?? undefined, widths: widthsOf(p) }));
  }

  // Reordenação manual na galeria (arrastar/soltar, escolher capa) — a
  // sugestão da IA acima nunca é a palavra final, só o ponto de partida.
  async reorderPhotos(
    listingId: string,
    ownerUserId: string,
    order: string[],
    coverPhotoId: string | undefined,
  ): Promise<Photo[]> {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      include: { photos: true },
    });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) {
      throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    }

    const existingIds = new Set(listing.photos.map((p) => p.id));
    if (order.length !== existingIds.size || !order.every((id) => existingIds.has(id))) {
      throw new BadRequestException("A lista de ordenação precisa conter exatamente as fotos deste anúncio.");
    }
    if (coverPhotoId && !existingIds.has(coverPhotoId)) {
      throw new BadRequestException("A foto escolhida como capa não pertence a este anúncio.");
    }

    await this.prisma.$transaction(
      order.map((photoId, index) =>
        this.prisma.photo.update({
          where: { id: photoId },
          data: {
            position: index,
            ...(coverPhotoId ? { isCover: photoId === coverPhotoId } : {}),
          },
        }),
      ),
    );

    const updated = await this.prisma.photo.findMany({ where: { listingId }, orderBy: { position: "asc" } });
    return updated.map((p) => ({ id: p.id, url: p.url, caption: p.caption ?? undefined, widths: widthsOf(p) }));
  }

  async updatePhotoCaption(listingId: string, ownerUserId: string, photoId: string, caption: string): Promise<void> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Anúncio ${listingId} não encontrado`);
    if (listing.ownerUserId !== ownerUserId) {
      throw new ForbiddenException("Você só pode editar os seus próprios anúncios.");
    }

    const photo = await this.prisma.photo.findUnique({ where: { id: photoId } });
    if (!photo || photo.listingId !== listingId) {
      throw new NotFoundException(`Foto ${photoId} não encontrada`);
    }

    assertNoContactInfo(caption, "na legenda da foto");
    await this.prisma.photo.update({ where: { id: photoId }, data: { caption } });
  }
}
