import { apiRequest } from "@/lib/api";

/**
 * Cadastros de apoio (culturas e safras) usados para montar um plano de
 * produção. São listas pequenas e estáveis — ficam em cache para que dê para
 * criar plano sem sinal.
 */

/** Unidades em que o backend aceita a quantidade colhida (`MeasurementUnit`). */
export type MeasurementUnit = "KG" | "TON" | "SACK" | "BOX";

export type Crop = {
  id: string;
  name: string;
  variety: string;
  isPriority: boolean;
  /** Unidade em que a colheita desta cultura é informada. */
  unit: MeasurementUnit | null;
  /** Quantos kg pesa uma unidade — 1 para KG, 60 para uma saca de 60 kg. */
  unitWeightKg: number;
  /** Produtividade de referência, em kg/ha. O plano copia este valor ao nascer. */
  expectedProductivity: number | null;
};

export type Harvest = {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
};

type CropApiResponse = {
  id: string;
  name: string;
  variety: string;
  isPriority: boolean;
  unit?: MeasurementUnit | null;
  unitWeightKg?: number | string | null;
  expectedProductivity?: number | string | null;
};

type HarvestApiResponse = {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
};

export function fetchCrops(): Promise<Crop[]> {
  return apiRequest<CropApiResponse[]>("/crops", { method: "GET" }).then(
    (list) =>
      list.map((raw) => ({
        id: raw.id,
        name: raw.name,
        variety: raw.variety,
        isPriority: raw.isPriority,
        ...cropMeasures(raw),
      })),
  );
}

export function fetchHarvests(): Promise<Harvest[]> {
  return apiRequest<HarvestApiResponse[]>("/harvests", { method: "GET" }).then(
    (list) =>
      list.map((raw) => ({
        id: raw.id,
        label: raw.label,
        startDate: raw.startDate,
        endDate: raw.endDate,
      })),
  );
}

/**
 * Unidade, peso da unidade e produtividade, vindos como BigDecimal (número ou
 * string). Peso ausente vale 1: sem ele não há como converter para kg, e tratar
 * a quantidade como kg é o único palpite que não infla o realizado.
 */
export function cropMeasures(raw: {
  unit?: MeasurementUnit | null;
  unitWeightKg?: number | string | null;
  expectedProductivity?: number | string | null;
}): Pick<Crop, "unit" | "unitWeightKg" | "expectedProductivity"> {
  const weight = Number(raw.unitWeightKg);
  const productivity = Number(raw.expectedProductivity);
  return {
    unit: raw.unit ?? null,
    unitWeightKg: Number.isFinite(weight) && weight > 0 ? weight : 1,
    expectedProductivity:
      raw.expectedProductivity != null && Number.isFinite(productivity)
        ? productivity
        : null,
  };
}

/** Rótulo curto da unidade, para colar ao lado de um número. */
export function unitLabel(unit: MeasurementUnit | null | undefined): string {
  switch (unit) {
    case "TON":
      return "t";
    case "SACK":
      return "sacas";
    case "BOX":
      return "caixas";
    default:
      return "kg";
  }
}

/** Aceita tanto `Crop` quanto a cultura embutida num plano (`PlanCrop`). */
export function cropLabel(crop: { name: string; variety: string }): string {
  return crop.variety ? `${crop.name} — ${crop.variety}` : crop.name;
}
