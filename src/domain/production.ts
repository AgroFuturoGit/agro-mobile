import { cropMeasures, type MeasurementUnit } from "@/domain/catalog";
import { apiRequest } from "@/lib/api";
import type { Attachment } from "@/lib/attachments";
import { CacheKeys, readCache, writeCache } from "@/lib/cache";
import { formatDate, formatNumber } from "@/lib/format";
import { mutate, type MutationResult } from "@/lib/mutate";
import {
  createLocalId,
  enqueue,
  isLocalId,
  type OutboxEntry,
} from "@/lib/outbox";

// ----- Tipos de domínio -----

export type PendingState = "create" | "update" | null;

export type PlanCrop = {
  id: string;
  name: string;
  variety: string;
  unit: MeasurementUnit | null;
  unitWeightKg: number;
  expectedProductivity: number | null;
};

export type PlanHarvest = {
  id: string;
  label: string;
  startDate: string | null;
  endDate: string | null;
};

export type ProductionPlan = {
  id: string;
  crop: PlanCrop | null;
  harvest: PlanHarvest | null;
  plantedArea: number;
  /** Produtividade em kg/ha, copiada da cultura quando o plano nasce. */
  expectedProductivity: number;
  /** Meta do plano em kg: área × produtividade. Derivada, o backend não a grava. */
  expectedYield: number;
  plannedPlantingDate: string | null;
  createdAt: string | null;
  /**
   * Versão do registro no servidor. É o que uma edição envia de volta como
   * `baseUpdatedAt` para que o servidor detecte alteração concorrente.
   */
  updatedAt: string | null;
  /** Preenchido só quando o registro ainda não foi aceito pela API. */
  pending: PendingState;
};

export type ExecutionStatus = "PENDING" | "VALIDATED" | "REJECTED";

export type ProductionExecution = {
  id: string;
  productionPlanId: string;
  /** Quantidade na unidade da cultura (kg, sacas, caixas…). */
  actualYield: number;
  /** A mesma quantidade em kg — é o que entra no previsto × realizado. */
  actualYieldKg: number;
  harvestDate: string | null;
  /** Revisão do técnico no web. Nulo enquanto o registro só existe no aparelho. */
  status: ExecutionStatus | null;
  /**
   * Onde o apontamento foi feito. Ausente quando o GPS não respondeu, estava
   * desligado ou teve a permissão negada — nada disso impede o registro.
   */
  latitude: number | null;
  longitude: number | null;
  /** Raio de erro da leitura, em metros. */
  locationAccuracy: number | null;
  /** Quando o GPS obteve a posição — não quando o apontamento foi salvo. */
  locationRecordedAt: string | null;
  createdAt: string | null;
  /** Ver `ProductionPlan.updatedAt`. */
  updatedAt: string | null;
  pending: PendingState;
};

export type ProductionComparison = {
  productionPlanId: string;
  expectedYield: number;
  totalActualYield: number;
  difference: number;
  percentageRealized: number;
};

// ----- Payloads -----

// O backend não recebe a meta na criação: ele copia a produtividade da cultura
// para o plano. Só a edição pode ajustá-la.
export type ProductionPlanCreatePayload = {
  harvestId: string;
  cropId: string;
  plantedArea: number;
  plannedPlantingDate?: string | null;
};

export type ProductionPlanUpdatePayload = {
  plantedArea: number;
  expectedProductivity: number;
  plannedPlantingDate?: string | null;
};

export type ProductionExecutionWritePayload = {
  actualYield: number;
  actualYieldKg: number;
  harvestDate: string;
  /**
   * Capturadas no momento em que o usuário salvou. Vão no corpo da requisição
   * e, por isso, ficam congeladas no item da fila: quando o despacho acontecer,
   * horas depois, a posição enviada continua sendo a do trabalho em campo — e
   * não a de onde o sinal de internet voltou.
   */
  latitude?: number | null;
  longitude?: number | null;
  locationAccuracy?: number | null;
  locationRecordedAt?: string | null;
  /** Apaga a posição gravada. Nulo significa "não mexer", então remover exige sinal próprio. */
  clearLocation?: boolean;
};

// ----- Respostas da API -----
//
// `plantedArea`, `expectedProductivity` etc. são BigDecimal no backend e podem
// chegar como string — o `num()` normaliza (mesma decisão do front web).

type CropApiShape = {
  id: string;
  name: string;
  variety: string;
  unit?: MeasurementUnit | null;
  unitWeightKg?: number | string | null;
  expectedProductivity?: number | string | null;
};

export type PlanApiResponse = {
  id: string;
  crop: CropApiShape | null;
  harvest: {
    id: string;
    label: string;
    startDate: string | null;
    endDate: string | null;
  } | null;
  plantedArea: number | string;
  expectedProductivity?: number | string | null;
  /** Só em respostas antigas, de antes de a meta virar área × produtividade. */
  expectedYield?: number | string | null;
  plannedPlantingDate: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

// Os nomes antigos (`actualYield`, `harvestDate`) ficam como alternativa para
// ler o que estiver em cache de antes da mudança do backend.
export type ExecutionApiResponse = {
  id: string;
  productionPlanId: string;
  quantity?: number | string | null;
  quantityKg?: number | string | null;
  harvestedAt?: string | null;
  status?: ExecutionStatus | null;
  actualYield?: number | string;
  harvestDate?: string | null;
  latitude: number | string | null;
  longitude: number | string | null;
  locationAccuracy: number | string | null;
  locationRecordedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

type ComparisonApiResponse = {
  productionPlanId: string;
  expectedYield: number | string;
  totalActualYield: number | string;
  difference: number | string;
  percentageRealized: number | string;
};

/**
 * Como `num`, mas preserva a ausência. Zero é uma coordenada válida (o meridiano
 * de Greenwich, a linha do equador), então cair para 0 inventaria uma posição.
 */
function optionalNum(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function num(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapCrop(raw: CropApiShape | null): PlanCrop | null {
  if (!raw) return null;
  return {
    id: raw.id,
    name: raw.name,
    variety: raw.variety,
    ...cropMeasures(raw),
  };
}

/** Meta em kg. Zero quando falta a produtividade — melhor que inventar uma. */
export function expectedYieldOf(
  plantedArea: number,
  expectedProductivity: number,
): number {
  return plantedArea * expectedProductivity;
}

export function mapPlan(raw: PlanApiResponse): ProductionPlan {
  const crop = mapCrop(raw.crop);
  const plantedArea = num(raw.plantedArea);
  const expectedProductivity = num(
    raw.expectedProductivity ?? crop?.expectedProductivity,
  );
  return {
    id: raw.id,
    crop,
    harvest: raw.harvest
      ? {
          id: raw.harvest.id,
          label: raw.harvest.label,
          startDate: raw.harvest.startDate ?? null,
          endDate: raw.harvest.endDate ?? null,
        }
      : null,
    plantedArea,
    expectedProductivity,
    expectedYield:
      raw.expectedYield != null
        ? num(raw.expectedYield)
        : expectedYieldOf(plantedArea, expectedProductivity),
    plannedPlantingDate: raw.plannedPlantingDate ?? null,
    createdAt: raw.createdAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    pending: null,
  };
}

export function mapExecution(raw: ExecutionApiResponse): ProductionExecution {
  return {
    id: raw.id,
    productionPlanId: raw.productionPlanId,
    actualYield: num(raw.quantity ?? raw.actualYield),
    actualYieldKg: num(raw.quantityKg ?? raw.quantity ?? raw.actualYield),
    harvestDate: raw.harvestedAt ?? raw.harvestDate ?? null,
    status: raw.status ?? null,
    latitude: optionalNum(raw.latitude),
    longitude: optionalNum(raw.longitude),
    locationAccuracy: optionalNum(raw.locationAccuracy),
    locationRecordedAt: raw.locationRecordedAt ?? null,
    createdAt: raw.createdAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    pending: null,
  };
}

function mapComparison(raw: ComparisonApiResponse): ProductionComparison {
  return {
    productionPlanId: raw.productionPlanId,
    expectedYield: num(raw.expectedYield),
    totalActualYield: num(raw.totalActualYield),
    difference: num(raw.difference),
    percentageRealized: num(raw.percentageRealized),
  };
}

// ----- Leituras -----

export function fetchProductionPlans(
  farmerId: string,
): Promise<ProductionPlan[]> {
  return apiRequest<PlanApiResponse[]>(
    `/farmers/${farmerId}/production-plans`,
    { method: "GET" },
  ).then((list) => list.map(mapPlan));
}

export function fetchProductionPlan(planId: string): Promise<ProductionPlan> {
  return apiRequest<PlanApiResponse>(`/production-plans/${planId}`, {
    method: "GET",
  }).then(mapPlan);
}

export function fetchProductionExecutions(
  planId: string,
): Promise<ProductionExecution[]> {
  return apiRequest<ExecutionApiResponse[]>(
    `/production-plans/${planId}/executions`,
    { method: "GET" },
  ).then((list) => list.map(mapExecution));
}

export function fetchProductionComparison(
  planId: string,
): Promise<ProductionComparison> {
  return apiRequest<ComparisonApiResponse>(
    `/production-plans/${planId}/comparison`,
    { method: "GET" },
  ).then(mapComparison);
}

/**
 * Corpo no contrato atual do backend: `quantity` na unidade da cultura,
 * `quantityKg` para o previsto × realizado e `harvestedAt`. Mandar os nomes
 * antigos (`actualYield`, `harvestDate`) dá 400.
 */
function executionBody(payload: ProductionExecutionWritePayload) {
  const { actualYield, actualYieldKg, harvestDate, ...location } = payload;
  return {
    quantity: actualYield,
    quantityKg: Number(actualYieldKg.toFixed(2)),
    harvestedAt: harvestDate,
    ...location,
  };
}

// ----- Mutações (online agora, ou fila offline) -----

export function createProductionPlan(
  farmerId: string,
  payload: ProductionPlanCreatePayload,
  display: { crop: PlanCrop | null; harvest: PlanHarvest | null },
): Promise<MutationResult<ProductionPlan>> {
  const localId = createLocalId();

  const snapshot: ProductionPlan = {
    id: localId,
    crop: display.crop,
    harvest: display.harvest,
    plantedArea: payload.plantedArea,
    expectedProductivity: display.crop?.expectedProductivity ?? 0,
    expectedYield: expectedYieldOf(
      payload.plantedArea,
      display.crop?.expectedProductivity ?? 0,
    ),
    plannedPlantingDate: payload.plannedPlantingDate ?? null,
    createdAt: null,
    updatedAt: null,
    pending: "create",
  };

  return mutate<ProductionPlan>({
    request: () =>
      apiRequest<PlanApiResponse>(`/farmers/${farmerId}/production-plans`, {
        method: "POST",
        body: payload,
      }).then(mapPlan),
    queue: {
      id: localId,
      kind: "plan.create",
      method: "POST",
      path: `/farmers/${farmerId}/production-plans`,
      body: payload,
      label: `Novo plano — ${display.crop?.name ?? "cultura"} (${formatNumber(payload.plantedArea)} ha)`,
      snapshot,
      meta: { farmerId },
      invalidates: [CacheKeys.plans(farmerId)],
    },
  });
}

export function updateProductionPlan(
  plan: ProductionPlan,
  farmerId: string,
  payload: ProductionPlanUpdatePayload,
): Promise<MutationResult<ProductionPlan>> {
  const snapshot: ProductionPlan = {
    ...plan,
    plantedArea: payload.plantedArea,
    expectedProductivity: payload.expectedProductivity,
    expectedYield: expectedYieldOf(
      payload.plantedArea,
      payload.expectedProductivity,
    ),
    plannedPlantingDate: payload.plannedPlantingDate ?? null,
    pending: "update",
  };

  // A versão que o usuário tinha em mãos ao abrir o formulário. Vai no corpo
  // para o servidor arbitrar e fica no item da fila para que o despacho, que
  // pode acontecer horas depois, continue comparando contra ela.
  const body = { ...payload, baseUpdatedAt: plan.updatedAt };

  return mutate<ProductionPlan>({
    request: () =>
      apiRequest<PlanApiResponse>(`/production-plans/${plan.id}`, {
        method: "PUT",
        body,
      }).then(mapPlan),
    queue: {
      kind: "plan.update",
      method: "PUT",
      path: `/production-plans/${plan.id}`,
      body,
      baseUpdatedAt: plan.updatedAt,
      label: `Editar plano — ${plan.crop?.name ?? "cultura"}`,
      snapshot,
      meta: { farmerId, planId: plan.id },
      invalidates: [CacheKeys.plans(farmerId), CacheKeys.plan(plan.id)],
    },
  });
}

export function deleteProductionPlan(
  plan: ProductionPlan,
  farmerId: string,
): Promise<MutationResult<void>> {
  return mutate<void>({
    request: () =>
      apiRequest<void>(`/production-plans/${plan.id}`, { method: "DELETE" }),
    queue: {
      kind: "plan.delete",
      method: "DELETE",
      path: `/production-plans/${plan.id}`,
      label: `Excluir plano — ${plan.crop?.name ?? "cultura"}`,
      meta: { farmerId, planId: plan.id },
      invalidates: [CacheKeys.plans(farmerId), CacheKeys.plan(plan.id)],
    },
  });
}

export function createProductionExecution(
  planId: string,
  payload: ProductionExecutionWritePayload,
): Promise<MutationResult<ProductionExecution>> {
  const localId = createLocalId();

  const snapshot: ProductionExecution = {
    id: localId,
    productionPlanId: planId,
    actualYield: payload.actualYield,
    actualYieldKg: payload.actualYieldKg,
    harvestDate: payload.harvestDate,
    status: null,
    latitude: payload.latitude ?? null,
    longitude: payload.longitude ?? null,
    locationAccuracy: payload.locationAccuracy ?? null,
    locationRecordedAt: payload.locationRecordedAt ?? null,
    createdAt: null,
    updatedAt: null,
    pending: "create",
  };

  return mutate<ProductionExecution>({
    request: () =>
      apiRequest<ExecutionApiResponse>(
        `/production-plans/${planId}/executions`,
        { method: "POST", body: executionBody(payload) },
      ).then(mapExecution),
    queue: {
      id: localId,
      kind: "execution.create",
      method: "POST",
      path: `/production-plans/${planId}/executions`,
      body: executionBody(payload),
      label: `Colheita de ${formatDate(payload.harvestDate)} — ${formatNumber(payload.actualYieldKg)} kg`,
      snapshot,
      meta: { planId },
      invalidates: [CacheKeys.executions(planId), CacheKeys.comparison(planId)],
    },
  });
}

export function updateProductionExecution(
  execution: ProductionExecution,
  payload: ProductionExecutionWritePayload,
): Promise<MutationResult<ProductionExecution>> {
  const planId = execution.productionPlanId;

  const snapshot: ProductionExecution = {
    ...execution,
    actualYield: payload.actualYield,
    actualYieldKg: payload.actualYieldKg,
    harvestDate: payload.harvestDate,
    // Espelha a regra do backend: apagar é explícito, recapturar substitui a
    // leitura inteira, e não mandar nada preserva o que já estava lá.
    latitude: payload.clearLocation
      ? null
      : (payload.latitude ?? execution.latitude),
    longitude: payload.clearLocation
      ? null
      : (payload.longitude ?? execution.longitude),
    locationAccuracy: payload.clearLocation
      ? null
      : (payload.locationAccuracy ?? execution.locationAccuracy),
    locationRecordedAt: payload.clearLocation
      ? null
      : (payload.locationRecordedAt ?? execution.locationRecordedAt),
    pending: "update",
  };

  const body = {
    ...executionBody(payload),
    baseUpdatedAt: execution.updatedAt,
  };

  return mutate<ProductionExecution>({
    request: () =>
      apiRequest<ExecutionApiResponse>(
        `/production-executions/${execution.id}`,
        { method: "PUT", body },
      ).then(mapExecution),
    queue: {
      kind: "execution.update",
      method: "PUT",
      path: `/production-executions/${execution.id}`,
      body,
      baseUpdatedAt: execution.updatedAt,
      label: `Editar colheita de ${formatDate(payload.harvestDate)} — ${formatNumber(payload.actualYieldKg)} kg`,
      snapshot,
      meta: { planId, executionId: execution.id },
      invalidates: [CacheKeys.executions(planId), CacheKeys.comparison(planId)],
    },
  });
}

export function deleteProductionExecution(
  execution: ProductionExecution,
): Promise<MutationResult<void>> {
  const planId = execution.productionPlanId;

  return mutate<void>({
    request: () =>
      apiRequest<void>(`/production-executions/${execution.id}`, {
        method: "DELETE",
      }),
    queue: {
      kind: "execution.delete",
      method: "DELETE",
      path: `/production-executions/${execution.id}`,
      label: `Excluir colheita de ${formatDate(execution.harvestDate)} — ${formatNumber(execution.actualYieldKg)} kg`,
      meta: { planId, executionId: execution.id },
      invalidates: [CacheKeys.executions(planId), CacheKeys.comparison(planId)],
    },
  });
}

/**
 * Sempre pela fila, mesmo com rede: o upload depende de o apontamento já
 * existir no servidor, e criado offline o id dele ainda é provisório. No mesmo
 * recurso da fila, a foto só sobe depois dele e com o id já trocado — e o
 * retentar com espera crescente vem junto.
 */
export async function enqueueExecutionAttachments(
  executionId: string,
  planId: string,
  harvestDate: string,
  attachments: Attachment[],
): Promise<void> {
  for (const attachment of attachments) {
    await enqueue({
      kind: "attachment.upload",
      method: "POST",
      path: `/production-executions/${executionId}/attachments?clientId=${attachment.clientId}`,
      label: `Foto da colheita de ${formatDate(harvestDate)}`,
      upload: attachment,
      meta: { planId, executionId },
      invalidates: [
        CacheKeys.executions(planId),
        CacheKeys.attachments(executionId),
      ],
    });
  }
}

// ----- Fotos de uma colheita -----

/** Anexo já aceito pelo servidor. A imagem é baixada à parte, com o token. */
export type ServerAttachment = {
  id: string;
  executionId: string;
  clientId: string | null;
  /** Caminho relativo à API, já com os dois ids. */
  url: string;
  createdAt: string | null;
};

type AttachmentApiResponse = {
  id: string;
  productionExecutionId: string;
  clientId: string | null;
  url: string;
  createdAt: string | null;
};

export function fetchExecutionAttachments(
  executionId: string,
): Promise<ServerAttachment[]> {
  return apiRequest<AttachmentApiResponse[]>(
    `/production-executions/${executionId}/attachments`,
    { method: "GET" },
  ).then((list) =>
    list.map((raw) => ({
      id: raw.id,
      executionId: raw.productionExecutionId,
      clientId: raw.clientId ?? null,
      url:
        raw.url ??
        `/production-executions/${raw.productionExecutionId}/attachments/${raw.id}`,
      createdAt: raw.createdAt ?? null,
    })),
  );
}

/**
 * Uma foto como a tela mostra: ou já está no servidor, ou ainda está na fila
 * e, portanto, no próprio aparelho.
 */
export type ExecutionPhoto = {
  key: string;
  server: ServerAttachment | null;
  /** Arquivo local de uma foto que ainda não subiu. */
  localUri: string | null;
};

/**
 * Junta o que o servidor já tem com o que ainda está na fila. Sem isso a foto
 * tirada sem sinal só apareceria depois de sincronizar — justamente quando o
 * agricultor mais precisa confirmar que ela foi guardada.
 */
export function executionPhotos(
  executionId: string,
  server: ServerAttachment[],
  entries: OutboxEntry[],
): ExecutionPhoto[] {
  // O servidor devolve o `clientId` do envio: uma foto que subiu enquanto o
  // item ainda não saiu da fila não pode aparecer duas vezes.
  const sentClientIds = new Set(
    server.map((item) => item.clientId).filter(Boolean),
  );

  const pending: ExecutionPhoto[] = entries
    .filter(
      (entry) =>
        entry.kind === "attachment.upload" &&
        entry.meta.executionId === executionId &&
        entry.upload &&
        !sentClientIds.has(entry.upload.clientId),
    )
    .map((entry) => ({
      key: `local:${entry.upload!.clientId}`,
      server: null,
      localUri: entry.upload!.uri,
    }));

  const sent: ExecutionPhoto[] = server.map((item) => ({
    key: `server:${item.id}`,
    server: item,
    localUri: null,
  }));

  return [...sent, ...pending];
}

// ----- Sobreposição do que está na fila -----
//
// O cache guarda o que a API devolveu; a fila guarda o que o usuário fez
// desde então. As telas precisam ver os dois juntos, senão um apontamento
// registrado no campo "some" até o celular achar sinal.

export function overlayPlans(
  farmerId: string,
  cached: ProductionPlan[],
  entries: OutboxEntry[],
): ProductionPlan[] {
  // `plan.update`/`plan.delete` também gravam `farmerId` em `meta`, então
  // um filtro só cobre criação, edição e exclusão.
  const pending = entries.filter((entry) => entry.meta.farmerId === farmerId);

  let result = [...cached];

  for (const entry of pending) {
    if (entry.kind === "plan.create" && entry.snapshot) {
      result = [entry.snapshot as ProductionPlan, ...result];
      continue;
    }

    if (entry.kind === "plan.update" && entry.snapshot) {
      const updated = entry.snapshot as ProductionPlan;
      result = result.map((plan) => (plan.id === updated.id ? updated : plan));
      continue;
    }

    if (entry.kind === "plan.delete") {
      result = result.filter((plan) => plan.id !== entry.meta.planId);
    }
  }

  return result;
}

export function overlayExecutions(
  planId: string,
  cached: ProductionExecution[],
  entries: OutboxEntry[],
): ProductionExecution[] {
  const pending = entries.filter((entry) => entry.meta.planId === planId);
  let result = [...cached];

  for (const entry of pending) {
    if (entry.kind === "execution.create" && entry.snapshot) {
      result = [...result, entry.snapshot as ProductionExecution];
      continue;
    }

    if (entry.kind === "execution.update" && entry.snapshot) {
      const updated = entry.snapshot as ProductionExecution;
      result = result.map((item) => (item.id === updated.id ? updated : item));
      continue;
    }

    if (entry.kind === "execution.delete") {
      result = result.filter((item) => item.id !== entry.meta.executionId);
    }
  }

  return result.sort((a, b) =>
    (b.harvestDate ?? "").localeCompare(a.harvestDate ?? ""),
  );
}

/**
 * Recalcula previsto x realizado localmente.
 *
 * `GET /comparison` só conhece o que já chegou ao servidor. Offline (ou com
 * apontamentos na fila) o número certo é o que inclui a fila — é ele que o
 * agricultor acabou de registrar.
 */
export function computeComparison(
  plan: ProductionPlan,
  executions: ProductionExecution[],
): ProductionComparison {
  // Em kg, como a meta. Colheita rejeitada pelo técnico não conta, igual ao
  // `/comparison` do servidor.
  const totalActualYield = executions
    .filter((execution) => execution.status !== "REJECTED")
    .reduce((total, execution) => total + execution.actualYieldKg, 0);

  const expectedYield = plan.expectedYield;
  const difference = totalActualYield - expectedYield;
  const percentageRealized =
    expectedYield > 0 ? (totalActualYield / expectedYield) * 100 : 0;

  return {
    productionPlanId: plan.id,
    expectedYield,
    totalActualYield,
    difference,
    percentageRealized,
  };
}

/** Plano ainda não aceito pela API não tem id real — não aceita filho. */
export function canReceiveExecutions(plan: ProductionPlan): boolean {
  return !isLocalId(plan.id);
}

// ----- Reconciliação de conflito -----

/**
 * Grava localmente a versão que o servidor devolveu junto de um 409.
 *
 * Registrado na fila por `setConflictReconciler` no boot: a fila detecta o
 * conflito, mas quem sabe interpretar o corpo de um plano ou de um apontamento
 * é o domínio. A tela é avisada pela invalidação que o próprio despacho dispara.
 */
export async function reconcileProductionConflict(
  entry: OutboxEntry,
  serverVersion: unknown,
): Promise<void> {
  if (entry.kind.startsWith("plan.")) {
    const plan = mapPlan(serverVersion as PlanApiResponse);
    await writeCache(CacheKeys.plan(plan.id), plan);
    return;
  }

  if (entry.kind.startsWith("execution.")) {
    const execution = mapExecution(serverVersion as ExecutionApiResponse);
    const key = CacheKeys.executions(execution.productionPlanId);

    // A tela lê a lista de apontamentos, não o apontamento isolado: trocar o
    // item dentro da lista é o que faz a correção aparecer.
    const cached = await readCache<ProductionExecution[]>(key);
    if (!cached) return;

    const atualizada = cached.data.map((item) =>
      item.id === execution.id ? execution : item,
    );
    await writeCache(key, atualizada);
  }
}
