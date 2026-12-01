import {
  canReceiveExecutions,
  computeComparison,
  createProductionExecution,
  type ExecutionApiResponse,
  executionPhotos,
  mapExecution,
  mapPlan,
  overlayExecutions,
  overlayPlans,
  type PlanApiResponse,
  type ProductionExecution,
  type ProductionPlan,
  updateProductionExecution,
} from "@/domain/production";
import { mutate } from "@/lib/mutate";
import type { OutboxEntry, OutboxKind } from "@/lib/outbox";

function plan(
  id: string,
  overrides: Partial<ProductionPlan> = {},
): ProductionPlan {
  return {
    id,
    crop: {
      id: "c1",
      name: "Milho",
      variety: "BR 106",
      unit: "KG",
      unitWeightKg: 1,
      expectedProductivity: 50,
    },
    harvest: { id: "h1", label: "Safra 2026", startDate: null, endDate: null },
    plantedArea: 2,
    expectedProductivity: 50,
    expectedYield: 100,
    updatedAt: null,
    plannedPlantingDate: "2026-03-01",
    createdAt: "2026-03-01",
    pending: null,
    ...overrides,
  };
}

function execution(
  id: string,
  overrides: Partial<ProductionExecution> = {},
): ProductionExecution {
  return {
    id,
    productionPlanId: "plan-1",
    actualYield: 30,
    actualYieldKg: overrides.actualYieldKg ?? overrides.actualYield ?? 30,
    harvestDate: "2026-08-01",
    status: null,
    latitude: null,
    longitude: null,
    locationAccuracy: null,
    locationRecordedAt: null,
    updatedAt: null,
    createdAt: "2026-08-01",
    pending: null,
    ...overrides,
  };
}

function entry(
  kind: OutboxKind,
  meta: OutboxEntry["meta"],
  snapshot?: unknown,
  id = `local-${kind}`,
): OutboxEntry {
  return {
    id,
    kind,
    method: "POST",
    path: "/irrelevante",
    label: kind,
    snapshot,
    createdAt: 0,
    attempts: 0,
    lastError: null,
    status: "pending",
    meta,
    invalidates: [],
  };
}

describe("overlayPlans", () => {
  it("mostra o plano criado offline no topo da lista", () => {
    const pending = plan("local-1", { pending: "create" });

    const result = overlayPlans(
      "prod-1",
      [plan("plan-1")],
      [entry("plan.create", { farmerId: "prod-1" }, pending, "local-1")],
    );

    expect(result.map((item) => item.id)).toEqual(["local-1", "plan-1"]);
    expect(result[0]?.pending).toBe("create");
  });

  it("substitui o plano editado offline pela versão da fila", () => {
    const edited = plan("plan-1", { plantedArea: 9, pending: "update" });

    const result = overlayPlans(
      "prod-1",
      [plan("plan-1")],
      [entry("plan.update", { farmerId: "prod-1", planId: "plan-1" }, edited)],
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.plantedArea).toBe(9);
    expect(result[0]?.pending).toBe("update");
  });

  it("remove da lista o plano excluído offline", () => {
    const result = overlayPlans(
      "prod-1",
      [plan("plan-1"), plan("plan-2")],
      [entry("plan.delete", { farmerId: "prod-1", planId: "plan-1" })],
    );

    expect(result.map((item) => item.id)).toEqual(["plan-2"]);
  });

  it("ignora a fila de outro agricultor", () => {
    const other = plan("local-9", { pending: "create" });

    const result = overlayPlans(
      "prod-1",
      [plan("plan-1")],
      [entry("plan.create", { farmerId: "prod-2" }, other, "local-9")],
    );

    expect(result.map((item) => item.id)).toEqual(["plan-1"]);
  });

  it("não altera a lista quando a fila está vazia", () => {
    const cached = [plan("plan-1"), plan("plan-2")];

    expect(overlayPlans("prod-1", cached, [])).toEqual(cached);
  });
});

describe("overlayExecutions", () => {
  it("inclui o apontamento registrado offline", () => {
    const pending = execution("local-1", {
      pending: "create",
      actualYield: 12,
    });

    const result = overlayExecutions(
      "plan-1",
      [execution("exec-1")],
      [entry("execution.create", { planId: "plan-1" }, pending, "local-1")],
    );

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.id)).toContain("local-1");
  });

  it("substitui o apontamento editado offline", () => {
    const edited = execution("exec-1", { actualYield: 55, pending: "update" });

    const result = overlayExecutions(
      "plan-1",
      [execution("exec-1")],
      [
        entry(
          "execution.update",
          { planId: "plan-1", executionId: "exec-1" },
          edited,
        ),
      ],
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.actualYield).toBe(55);
  });

  it("remove o apontamento excluído offline", () => {
    const result = overlayExecutions(
      "plan-1",
      [execution("exec-1"), execution("exec-2")],
      [
        entry("execution.delete", {
          planId: "plan-1",
          executionId: "exec-1",
        }),
      ],
    );

    expect(result.map((item) => item.id)).toEqual(["exec-2"]);
  });

  it("ordena da colheita mais recente para a mais antiga", () => {
    const result = overlayExecutions(
      "plan-1",
      [
        execution("antigo", { harvestDate: "2026-06-01" }),
        execution("recente", { harvestDate: "2026-09-01" }),
        execution("meio", { harvestDate: "2026-07-15" }),
      ],
      [],
    );

    expect(result.map((item) => item.id)).toEqual([
      "recente",
      "meio",
      "antigo",
    ]);
  });

  it("ignora a fila de outro plano", () => {
    const other = execution("local-9", { productionPlanId: "plan-2" });

    const result = overlayExecutions(
      "plan-1",
      [execution("exec-1")],
      [entry("execution.create", { planId: "plan-2" }, other, "local-9")],
    );

    expect(result.map((item) => item.id)).toEqual(["exec-1"]);
  });
});

describe("computeComparison", () => {
  /**
   * O `GET /comparison` do backend só conhece o que já chegou ao servidor.
   * Com apontamento na fila, o número certo é o que inclui a fila — é ele que
   * o agricultor acabou de registrar.
   */
  it("soma os apontamentos e calcula o percentual realizado", () => {
    const result = computeComparison(plan("plan-1", { expectedYield: 200 }), [
      execution("a", { actualYield: 60 }),
      execution("b", { actualYield: 40 }),
    ]);

    expect(result.totalActualYield).toBe(100);
    expect(result.expectedYield).toBe(200);
    expect(result.difference).toBe(-100);
    expect(result.percentageRealized).toBe(50);
  });

  it("aponta diferença positiva quando a colheita supera o previsto", () => {
    const result = computeComparison(plan("plan-1", { expectedYield: 100 }), [
      execution("a", { actualYield: 130 }),
    ]);

    expect(result.difference).toBe(30);
    expect(result.percentageRealized).toBe(130);
  });

  it("trata plano sem apontamento como zero realizado", () => {
    const result = computeComparison(
      plan("plan-1", { expectedYield: 100 }),
      [],
    );

    expect(result.totalActualYield).toBe(0);
    expect(result.percentageRealized).toBe(0);
    expect(result.difference).toBe(-100);
  });

  it("soma em kg, não na unidade da cultura", () => {
    // 2 sacas de 60 kg contra uma meta de 100 kg.
    const result = computeComparison(plan("plan-1", { expectedYield: 100 }), [
      execution("a", { actualYield: 2, actualYieldKg: 120 }),
    ]);

    expect(result.totalActualYield).toBe(120);
    expect(result.difference).toBe(20);
  });

  it("deixa de fora a colheita recusada pelo técnico, como o servidor", () => {
    const result = computeComparison(plan("plan-1", { expectedYield: 100 }), [
      execution("a", { actualYield: 40, status: "VALIDATED" }),
      execution("b", { actualYield: 25, status: "REJECTED" }),
      execution("c", { actualYield: 10, status: "PENDING" }),
    ]);

    expect(result.totalActualYield).toBe(50);
  });

  it("não divide por zero quando o previsto é zero", () => {
    const result = computeComparison(plan("plan-1", { expectedYield: 0 }), [
      execution("a", { actualYield: 10 }),
    ]);

    expect(result.percentageRealized).toBe(0);
    expect(Number.isFinite(result.percentageRealized)).toBe(true);
  });
});

describe("canReceiveExecutions", () => {
  it("recusa plano que ainda não foi aceito pela API", () => {
    // Sem id real não há como vincular o apontamento no backend.
    expect(canReceiveExecutions(plan("local-abc"))).toBe(false);
  });

  it("aceita plano já sincronizado", () => {
    expect(
      canReceiveExecutions(plan("d290f1ee-6c54-4b01-90e6-d701748f0851")),
    ).toBe(true);
  });
});

// A fila é o caminho que o apontamento percorre quando não há rede — é nela que
// o payload aparece como será despachado depois.
jest.mock("@/lib/mutate", () => ({
  mutate: jest.fn(),
}));

jest.mock("@/lib/net", () => ({
  getConnectivity: () => ({
    isConnected: false,
    isInternetReachable: false,
    type: "none",
  }),
  isProbablyOnline: () => false,
}));

const mutateMock = mutate as jest.MockedFunction<typeof mutate>;

/** O item que a fila recebeu na última chamada. */
function itemEnfileirado() {
  const chamada = mutateMock.mock.calls[0];
  if (!chamada) throw new Error("mutate não foi chamado");
  return chamada[0].queue;
}

/** O corpo que seria enviado à API, como a fila o congelou. */
function corpoEnfileirado(): Record<string, unknown> {
  return itemEnfileirado().body as Record<string, unknown>;
}

/** O que a tela mostra enquanto o item não sincroniza. */
function snapshotEnfileirado(): ProductionExecution {
  return itemEnfileirado().snapshot as ProductionExecution;
}

describe("payload do apontamento", () => {
  beforeEach(() => {
    mutateMock.mockClear();
    mutateMock.mockResolvedValue({ synced: false, data: null, entry: null });
  });

  describe("na criação", () => {
    it("leva as coordenadas, a precisão e o instante da leitura", async () => {
      await createProductionExecution("plan-1", {
        actualYield: 30,
        actualYieldKg: 30,
        harvestDate: "2026-09-17",
        latitude: -9.7521,
        longitude: -36.6612,
        locationAccuracy: 8,
        locationRecordedAt: "2026-09-17T12:00:00.000Z",
      });

      expect(corpoEnfileirado()).toMatchObject({
        quantity: 30,
        latitude: -9.7521,
        longitude: -36.6612,
        locationAccuracy: 8,
        locationRecordedAt: "2026-09-17T12:00:00.000Z",
      });
    });

    it("é aceito sem dados geográficos, com os campos nulos", async () => {
      await createProductionExecution("plan-1", {
        actualYield: 30,
        actualYieldKg: 30,
        harvestDate: "2026-09-17",
        latitude: null,
        longitude: null,
      });

      const corpo = corpoEnfileirado();
      expect(corpo.quantity).toBe(30);
      expect(corpo.latitude).toBeNull();
      expect(corpo.longitude).toBeNull();
    });

    /**
     * O backend trocou `actualYield`/`harvestDate` por `quantity`, `quantityKg`
     * e `harvestedAt`; com os nomes antigos a colheita volta 400 e, offline,
     * vira item recusado na fila.
     */
    it("usa os nomes do contrato atual da API, e não os antigos", async () => {
      await createProductionExecution("plan-1", {
        actualYield: 2,
        actualYieldKg: 120,
        harvestDate: "2026-09-17",
      });

      const corpo = corpoEnfileirado();
      expect(corpo).toMatchObject({
        quantity: 2,
        quantityKg: 120,
        harvestedAt: "2026-09-17",
      });
      expect(corpo).not.toHaveProperty("actualYield");
      expect(corpo).not.toHaveProperty("actualYieldKg");
      expect(corpo).not.toHaveProperty("harvestDate");
    });

    it("arredonda o peso em kg para as duas casas que a API aceita", async () => {
      await createProductionExecution("plan-1", {
        actualYield: 1.3333,
        actualYieldKg: 1.3333 * 60,
        harvestDate: "2026-09-17",
      });

      expect(corpoEnfileirado().quantityKg).toBe(80);
    });

    it("guarda a posição no snapshot, que é o que a tela mostra até sincronizar", async () => {
      await createProductionExecution("plan-1", {
        actualYield: 30,
        actualYieldKg: 30,
        harvestDate: "2026-09-17",
        latitude: -9.7521,
        longitude: -36.6612,
        locationAccuracy: 8,
      });

      const snapshot = snapshotEnfileirado();
      expect(snapshot.latitude).toBe(-9.7521);
      expect(snapshot.locationAccuracy).toBe(8);
    });
  });

  describe("na edição", () => {
    const existente = execution("exec-1", {
      latitude: -9.7521,
      longitude: -36.6612,
      locationAccuracy: 8,
      locationRecordedAt: "2026-09-10T09:00:00.000Z",
    });

    it("preserva no snapshot a posição gravada quando a edição não traz outra", async () => {
      await updateProductionExecution(existente, {
        actualYield: 45,
        actualYieldKg: 45,
        harvestDate: "2026-09-17",
      });

      const snapshot = snapshotEnfileirado();
      expect(snapshot.latitude).toBe(-9.7521);
      expect(snapshot.locationAccuracy).toBe(8);
      expect(snapshot.actualYield).toBe(45);
    });

    it("substitui a leitura inteira quando a edição traz posição nova", async () => {
      await updateProductionExecution(existente, {
        actualYield: 45,
        actualYieldKg: 45,
        harvestDate: "2026-09-17",
        latitude: -9.8,
        longitude: -36.7,
        locationAccuracy: 5,
        locationRecordedAt: "2026-09-17T14:00:00.000Z",
      });

      const snapshot = snapshotEnfileirado();
      expect(snapshot.latitude).toBe(-9.8);
      expect(snapshot.locationAccuracy).toBe(5);
      expect(snapshot.locationRecordedAt).toBe("2026-09-17T14:00:00.000Z");
    });

    it("manda a edição no contrato atual, com a versão para detectar conflito", async () => {
      await updateProductionExecution(
        { ...existente, updatedAt: "2026-09-10T09:00:00" },
        { actualYield: 45, actualYieldKg: 45, harvestDate: "2026-09-17" },
      );

      expect(corpoEnfileirado()).toMatchObject({
        quantity: 45,
        quantityKg: 45,
        harvestedAt: "2026-09-17",
        baseUpdatedAt: "2026-09-10T09:00:00",
      });
      expect(corpoEnfileirado()).not.toHaveProperty("actualYield");
    });

    it("apaga a posição inteira quando a edição pede clearLocation", async () => {
      await updateProductionExecution(existente, {
        actualYield: 45,
        actualYieldKg: 45,
        harvestDate: "2026-09-17",
        clearLocation: true,
      });

      const snapshot = snapshotEnfileirado();
      expect(snapshot.latitude).toBeNull();
      expect(snapshot.longitude).toBeNull();
      expect(snapshot.locationAccuracy).toBeNull();
      expect(snapshot.locationRecordedAt).toBeNull();
    });
  });
});

describe("leitura da API", () => {
  const planoDaApi: PlanApiResponse = {
    id: "p1",
    crop: {
      id: "c1",
      name: "Milho",
      variety: "",
      unit: "SACK",
      unitWeightKg: "60.0000",
      expectedProductivity: "70.0000",
    },
    harvest: null,
    plantedArea: "50.00",
    expectedProductivity: "70.0000",
    plannedPlantingDate: null,
    createdAt: null,
    updatedAt: null,
  };

  /**
   * O backend não grava mais a meta: devolve área e produtividade (kg/ha).
   * Ler `expectedYield` da resposta dava zero em todo plano novo.
   */
  it("calcula a meta do plano como área × produtividade", () => {
    const plano = mapPlan(planoDaApi);

    expect(plano.expectedProductivity).toBe(70);
    expect(plano.expectedYield).toBe(3500);
    expect(plano.crop).toMatchObject({ unit: "SACK", unitWeightKg: 60 });
  });

  it("cai na produtividade da cultura quando o plano não traz a sua", () => {
    const plano = mapPlan({ ...planoDaApi, expectedProductivity: null });

    expect(plano.expectedYield).toBe(3500);
  });

  it("lê a colheita no contrato atual", () => {
    const colheita = mapExecution({
      id: "e1",
      productionPlanId: "p1",
      quantity: "2.00",
      quantityKg: "120.00",
      harvestedAt: "2026-11-30",
      status: "PENDING",
      latitude: null,
      longitude: null,
      locationAccuracy: null,
      locationRecordedAt: null,
      createdAt: null,
      updatedAt: null,
    });

    expect(colheita).toMatchObject({
      actualYield: 2,
      actualYieldKg: 120,
      harvestDate: "2026-11-30",
      status: "PENDING",
    });
  });

  it("ainda lê a colheita guardada em cache no formato antigo", () => {
    const antiga = {
      id: "e1",
      productionPlanId: "p1",
      actualYield: 30,
      harvestDate: "2026-08-01",
      latitude: null,
      longitude: null,
      locationAccuracy: null,
      locationRecordedAt: null,
      createdAt: null,
      updatedAt: null,
    } as ExecutionApiResponse;

    expect(mapExecution(antiga)).toMatchObject({
      actualYield: 30,
      actualYieldKg: 30,
      harvestDate: "2026-08-01",
    });
  });
});

describe("executionPhotos", () => {
  function foto(clientId: string, executionId = "exec-1"): OutboxEntry {
    return {
      ...entry("attachment.upload", { planId: "plan-1", executionId }),
      id: `local-${clientId}`,
      upload: {
        clientId,
        uri: `file:///attachments/${clientId}.jpg`,
        filename: `${clientId}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: 1000,
        capturedAt: "2026-12-01T10:00:00.000Z",
      },
    };
  }

  function noServidor(id: string, clientId: string | null) {
    return {
      id,
      executionId: "exec-1",
      clientId,
      url: `/production-executions/exec-1/attachments/${id}`,
      createdAt: null,
    };
  }

  /**
   * A foto tirada sem sinal precisa aparecer antes de sincronizar: é quando o
   * agricultor mais quer confirmar que ela ficou guardada.
   */
  it("mostra a foto que ainda está na fila, pelo arquivo do aparelho", () => {
    const fotos = executionPhotos("exec-1", [], [foto("a")]);

    expect(fotos).toEqual([
      {
        key: "local:a",
        server: null,
        localUri: "file:///attachments/a.jpg",
      },
    ]);
  });

  it("junta as do servidor com as da fila", () => {
    const fotos = executionPhotos(
      "exec-1",
      [noServidor("s1", "x")],
      [foto("a")],
    );

    expect(fotos.map((item) => item.key)).toEqual(["server:s1", "local:a"]);
  });

  it("não conta duas vezes a foto que já subiu e ainda não saiu da fila", () => {
    const fotos = executionPhotos(
      "exec-1",
      [noServidor("s1", "a")],
      [foto("a")],
    );

    expect(fotos.map((item) => item.key)).toEqual(["server:s1"]);
  });

  it("ignora fotos de outras colheitas e itens que não são foto", () => {
    const fotos = executionPhotos(
      "exec-1",
      [],
      [
        foto("b", "exec-2"),
        entry("execution.update", { planId: "plan-1", executionId: "exec-1" }),
      ],
    );

    expect(fotos).toEqual([]);
  });
});
