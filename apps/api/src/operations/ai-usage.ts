import { AsyncLocalStorage } from "node:async_hooks";
import Anthropic from "@anthropic-ai/sdk";

// Preço por milhão de tokens (US$). Fonte: tabela de preços da Anthropic
// (platform.claude.com, conferida em 29/11/2026 pela referência oficial da
// API: Sonnet 5.5 US$ 2/10, cache lido US$ 0,10; Opus 5.5 US$ 4/20, cache lido
// US$ 0,20; Haiku 5.5 US$ 0,10/0,50). Gravação em cache custa 1,25× a entrada.
// Modelo fora da tabela usa o preço do Opus (o mais caro em uso aqui), pra
// nunca subestimar o gasto. É uma ESTIMATIVA: a fatura da Anthropic é em
// dólar e a cotação real varia.
const PRICES_USD_PER_MTOK: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
const FALLBACK_PRICE = PRICES_USD_PER_MTOK["claude-opus-5-5"]!;

// Cotação usada pra converter o custo em R$ (os tetos diários são em reais).
// Ajustável por AI_USD_BRL no .env; o painel mostra qual valor está em uso.
// Padrão conservador de R$ 6,00 (acima da cotação de nov/2026), pra a
// estimativa errar para mais, nunca para menos.
export function usdToBrlRate(): number {
  const rate = Number(process.env.AI_USD_BRL);
  return Number.isFinite(rate) && rate > 0 ? rate : 6;
}

export type AiUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export function costUsd(model: string, usage: AiUsage): number {
  const price = PRICES_USD_PER_MTOK[model] ?? FALLBACK_PRICE;
  return (
    (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.input * 1.25) /
    1_000_000
  );
}

// Quem está chamando o modelo agora. Os agentes da operação rodam dentro de
// aiContext.run({ feature: "agente:comercial", taskId }) e cada chamada fica
// ligada à tarefa; o resto usa o nome do cliente (ex.: "assistentes").
export type AiCallContext = { feature: string; taskId?: string };

// Usos de segurança do site (moderação automática, borrar placa): disparados
// pelo que o visitante publica, mas FORA do teto de IA pública (decisão do
// Diego, 29/11/2026) — nunca são bloqueados; o custo fica registrado com
// este prefixo e aparece no painel da operação.
export const SECURITY_AI_PREFIX = "seguranca:";
export function runAsSecurityAi<T>(use: string, call: () => Promise<T>): Promise<T> {
  return aiContext.run({ feature: `${SECURITY_AI_PREFIX}${use}` }, call);
}
export const aiContext = new AsyncLocalStorage<AiCallContext>();

// costUsd: preço fechado por chamada (ex.: imagem do Gemini), em vez de tokens × tabela.
export type AiRunRecord = AiCallContext & { model: string; usage: AiUsage; durationMs: number; error?: string; costUsd?: number };
type Sink = (record: AiRunRecord) => Promise<void>;
let sink: Sink | undefined;

// O OperationsModule liga o destino (tabela agent_runs) quando a API sobe.
export function setAiUsageSink(next: Sink | undefined): void {
  sink = next;
}

export function runCostUsd(record: Pick<AiRunRecord, "model" | "usage" | "costUsd">): number {
  return record.costUsd ?? costUsd(record.model, record.usage);
}

// Quem precisa saber do custo na hora em que a resposta chega (o teto de IA
// das páginas públicas), antes mesmo de gravar no banco.
type CostListener = (feature: string, brl: number, at: Date) => void;
const costListeners = new Set<CostListener>();
export function addAiCostListener(listener: CostListener): void {
  costListeners.add(listener);
}

// Registra uma chamada de IA: avisa os ouvintes e grava (agent_runs).
export function recordAiRun(record: AiRunRecord): Promise<void> | undefined {
  const brl = runCostUsd(record) * usdToBrlRate();
  const at = new Date();
  for (const listener of costListeners) {
    try {
      listener(record.feature, brl, at);
    } catch {
      // Ouvinte com problema nunca impede o registro.
    }
  }
  return sink?.(record);
}

type UsageBody = {
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
};

function isMessagesCall(input: unknown): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url?: string })?.url;
  return Boolean(url && /\/v1\/messages(\?|$)/.test(url));
}

// Cliente da Anthropic que registra tokens e custo de cada resposta, sem mudar
// nada do jeito de chamar: lê a cópia do corpo da resposta depois que ela
// chega. Falha ao registrar nunca derruba a chamada.
export function trackedAnthropic(feature: string, apiKey?: string): Anthropic {
  const tracking = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const started = Date.now();
    const response = await fetch(input, init);
    if (isMessagesCall(input)) {
      const context = aiContext.getStore() ?? { feature };
      void response
        .clone()
        .json()
        .then((body: UsageBody) => {
          if (!body?.usage || !body.model) return;
          return recordAiRun({
            ...context,
            model: body.model,
            durationMs: Date.now() - started,
            usage: {
              input: body.usage.input_tokens ?? 0,
              output: body.usage.output_tokens ?? 0,
              cacheRead: body.usage.cache_read_input_tokens ?? 0,
              cacheWrite: body.usage.cache_creation_input_tokens ?? 0,
            },
          });
        })
        .catch(() => undefined);
    }
    return response;
  };
  return new Anthropic({ apiKey, fetch: tracking as typeof fetch });
}
