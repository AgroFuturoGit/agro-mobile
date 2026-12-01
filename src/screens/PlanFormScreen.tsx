import { useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";

import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import {
  Button,
  Dialog,
  HelperText,
  Portal,
  RadioButton,
  Text,
  TextInput,
} from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DateField } from "@/components/DateField";
import { useSync } from "@/contexts/SyncContext";
import {
  type Crop,
  cropLabel,
  fetchCrops,
  fetchHarvests,
  type Harvest,
} from "@/domain/catalog";
import {
  createProductionPlan,
  expectedYieldOf,
  updateProductionPlan,
} from "@/domain/production";
import { useCachedQuery } from "@/hooks/use-cached-query";
import { ApiError, parseFieldErrors } from "@/lib/api";
import { CacheKeys } from "@/lib/cache";
import {
  formatDate,
  formatNumber,
  parseDateInput,
  parseDecimal,
} from "@/lib/format";
import type { RootStackParamList } from "@/navigation/types";
import { brand, spacing } from "@/theme";

type Props = NativeStackScreenProps<RootStackParamList, "PlanForm">;

export function PlanFormScreen({ route, navigation }: Props) {
  // Os formulários abrem em tela cheia, sem cabeçalho: sem a margem do
  // sistema o título fica colado no relógio (MOB-24).
  const insets = useSafeAreaInsets();
  const { farmerId, plan } = route.params;
  const { online } = useSync();
  const isEditing = plan !== undefined;

  // Na edição a API não aceita trocar cultura/safra, então nem baixa as
  // listas — o plano já traz o que precisa ser exibido.
  const cropsQuery = useCachedQuery<Crop[]>(
    isEditing ? null : CacheKeys.crops,
    fetchCrops,
  );
  const harvestsQuery = useCachedQuery<Harvest[]>(
    isEditing ? null : CacheKeys.harvests,
    fetchHarvests,
  );

  const [cropId, setCropId] = useState<string | null>(plan?.crop?.id ?? null);
  const [harvestId, setHarvestId] = useState<string | null>(
    plan?.harvest?.id ?? null,
  );
  const [plantedArea, setPlantedArea] = useState(
    plan ? String(plan.plantedArea).replace(".", ",") : "",
  );
  const [plantingDate, setPlantingDate] = useState(
    plan?.plannedPlantingDate ? formatDate(plan.plannedPlantingDate) : "",
  );

  const [picker, setPicker] = useState<"crop" | "harvest" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});

  const crops = cropsQuery.data ?? [];
  const harvests = harvestsQuery.data ?? [];

  const selectedCrop =
    plan?.crop ?? crops.find((item) => item.id === cropId) ?? null;
  const selectedHarvest =
    plan?.harvest ?? harvests.find((item) => item.id === harvestId) ?? null;

  // A produtividade não se digita, como no web: na criação o backend copia a
  // da cultura, e depois ela fica congelada no plano. A meta só acompanha a área.
  const productivity = isEditing
    ? plan.expectedProductivity
    : (selectedCrop?.expectedProductivity ?? null);
  // Sem produtividade o backend recusa o plano com 400 (BR-004).
  const cropWithoutProductivity =
    !isEditing && selectedCrop !== null && !(productivity && productivity > 0);

  // Prévia da meta, para o agricultor ver o que o plano vai esperar dele.
  const previewArea = parseDecimal(plantedArea);
  const previewProductivity = productivity;
  const previewGoal =
    previewArea !== null && previewArea > 0 && previewProductivity
      ? expectedYieldOf(previewArea, previewProductivity)
      : null;

  async function handleSubmit() {
    const parsedArea = parseDecimal(plantedArea);
    const parsedDate = plantingDate.trim()
      ? parseDateInput(plantingDate)
      : null;

    const nextErrors: Record<string, string | undefined> = {};
    if (!isEditing && !cropId) nextErrors.cropId = "Escolha a cultura";
    if (!isEditing && !harvestId) nextErrors.harvestId = "Escolha a safra";
    if (parsedArea === null || parsedArea <= 0) {
      nextErrors.plantedArea = "Informe a área plantada em hectares";
    }
    if (cropWithoutProductivity) {
      nextErrors.cropId =
        "Esta cultura não tem produtividade cadastrada. Complete o cadastro dela no sistema web antes de criar o plano.";
    }
    if (plantingDate.trim() && !parsedDate) {
      nextErrors.plannedPlantingDate = "Use o formato dd/mm/aaaa";
    }

    if (Object.values(nextErrors).some(Boolean)) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setSubmitting(true);

    try {
      if (isEditing) {
        await updateProductionPlan(plan, farmerId, {
          plantedArea: parsedArea as number,
          expectedProductivity: plan.expectedProductivity,
          plannedPlantingDate: parsedDate,
        });
      } else {
        await createProductionPlan(
          farmerId,
          {
            cropId: cropId as string,
            harvestId: harvestId as string,
            plantedArea: parsedArea as number,
            plannedPlantingDate: parsedDate,
          },
          {
            crop: selectedCrop
              ? {
                  id: selectedCrop.id,
                  name: selectedCrop.name,
                  variety: selectedCrop.variety,
                  unit: selectedCrop.unit,
                  unitWeightKg: selectedCrop.unitWeightKg,
                  expectedProductivity: selectedCrop.expectedProductivity,
                }
              : null,
            harvest: selectedHarvest
              ? {
                  id: selectedHarvest.id,
                  label: selectedHarvest.label,
                  startDate: selectedHarvest.startDate,
                  endDate: selectedHarvest.endDate,
                }
              : null,
          },
        );
      }

      navigation.goBack();
    } catch (error) {
      if (error instanceof ApiError) {
        const fields = parseFieldErrors(error.payload);
        setErrors({
          ...fields,
          form: Object.keys(fields).length === 0 ? error.message : undefined,
        });
      } else {
        setErrors({ form: "Não foi possível salvar o plano." });
      }
      setSubmitting(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            paddingTop: spacing.xl + insets.top,
            paddingBottom: spacing.xl + insets.bottom,
          },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <Text variant="titleMedium" style={styles.bold}>
          {isEditing ? "Editar plano" : "Novo plano de produção"}
        </Text>

        {!online ? (
          <View style={styles.notice}>
            <Text variant="bodySmall" style={styles.muted}>
              Sem sinal: o plano fica salvo no aparelho. Só será possível
              registrar colheitas nele depois de sincronizar.
            </Text>
          </View>
        ) : null}

        {errors.form ? (
          <View style={styles.errorBox}>
            <Text variant="bodySmall" style={styles.errorText}>
              {errors.form}
            </Text>
          </View>
        ) : null}

        <View>
          {/* O campo inteiro abre a lista: `onPressIn` num TextInput não
              editável não dispara no Android (MOB-25). */}
          <Pressable
            onPress={!isEditing ? () => setPicker("crop") : undefined}
            disabled={isEditing || submitting}
            accessibilityRole="button"
            accessibilityLabel="Escolher a cultura"
          >
            <View pointerEvents="none">
              <TextInput
                label="Cultura"
                value={selectedCrop ? cropLabel(selectedCrop) : ""}
                mode="outlined"
                editable={false}
                placeholder="Escolha a cultura"
                right={
                  !isEditing ? (
                    <TextInput.Icon icon="chevron-down" />
                  ) : undefined
                }
                error={Boolean(errors.cropId)}
                disabled={submitting}
              />
            </View>
          </Pressable>
          {isEditing ? (
            <HelperText type="info" visible>
              Cultura e safra não mudam depois que o plano é criado.
            </HelperText>
          ) : errors.cropId ? (
            <HelperText type="error" visible>
              {errors.cropId}
            </HelperText>
          ) : null}
        </View>

        {!isEditing || plan?.harvest ? (
          <View>
            <Pressable
              onPress={!isEditing ? () => setPicker("harvest") : undefined}
              disabled={isEditing || submitting}
              accessibilityRole="button"
              accessibilityLabel="Escolher a safra"
            >
              <View pointerEvents="none">
                <TextInput
                  label="Safra"
                  value={selectedHarvest?.label ?? ""}
                  mode="outlined"
                  editable={false}
                  placeholder="Escolha a safra"
                  right={
                    !isEditing ? (
                      <TextInput.Icon icon="chevron-down" />
                    ) : undefined
                  }
                  error={Boolean(errors.harvestId)}
                  disabled={submitting}
                />
              </View>
            </Pressable>
            {errors.harvestId ? (
              <HelperText type="error" visible>
                {errors.harvestId}
              </HelperText>
            ) : null}
          </View>
        ) : null}

        <View>
          <TextInput
            label="Área plantada (ha)"
            value={plantedArea}
            onChangeText={setPlantedArea}
            mode="outlined"
            keyboardType="decimal-pad"
            placeholder="0,00"
            error={Boolean(errors.plantedArea)}
            disabled={submitting}
          />
          {errors.plantedArea ? (
            <HelperText type="error" visible>
              {errors.plantedArea}
            </HelperText>
          ) : null}
        </View>

        <View style={styles.goalBox}>
          <Text variant="labelMedium" style={styles.muted}>
            Meta de produção
          </Text>
          {previewGoal !== null ? (
            <>
              <Text variant="titleMedium" style={styles.goalValue}>
                {formatNumber(previewGoal)} kg
              </Text>
              <Text variant="bodySmall" style={styles.muted}>
                {formatNumber(previewArea ?? 0)} ha ×{" "}
                {formatNumber(previewProductivity ?? 0)} kg/ha
                {isEditing
                  ? " (produtividade definida na criação do plano)"
                  : " (produtividade da cultura)"}
              </Text>
            </>
          ) : (
            <Text variant="bodySmall" style={styles.muted}>
              {cropWithoutProductivity
                ? "Esta cultura não tem produtividade cadastrada no sistema web."
                : "Calculada pela área plantada × produtividade da cultura."}
            </Text>
          )}
        </View>

        <View>
          <DateField
            label="Plantio previsto (opcional)"
            value={plantingDate}
            onChangeText={setPlantingDate}
            error={Boolean(errors.plannedPlantingDate)}
            disabled={submitting}
          />
          {errors.plannedPlantingDate ? (
            <HelperText type="error" visible>
              {errors.plannedPlantingDate}
            </HelperText>
          ) : null}
        </View>

        <View style={styles.actions}>
          <Button
            mode="text"
            onPress={navigation.goBack}
            disabled={submitting}
            style={styles.flex}
          >
            Cancelar
          </Button>
          <Button
            mode="contained"
            onPress={handleSubmit}
            loading={submitting}
            disabled={submitting}
            style={styles.flex}
          >
            Salvar
          </Button>
        </View>
      </ScrollView>

      <Portal>
        <Dialog visible={picker !== null} onDismiss={() => setPicker(null)}>
          <Dialog.Title>
            {picker === "crop" ? "Escolha a cultura" : "Escolha a safra"}
          </Dialog.Title>
          <Dialog.ScrollArea style={styles.dialogArea}>
            <ScrollView>
              {picker === "crop" ? (
                <RadioButton.Group
                  value={cropId ?? ""}
                  onValueChange={(value) => {
                    setCropId(value);
                    setPicker(null);
                  }}
                >
                  {crops.map((crop) => (
                    <RadioButton.Item
                      key={crop.id}
                      label={cropLabel(crop)}
                      value={crop.id}
                    />
                  ))}
                  {crops.length === 0 ? (
                    <Text variant="bodySmall" style={styles.dialogEmpty}>
                      Nenhuma cultura disponível. Conecte-se à internet uma vez
                      para baixar a lista.
                    </Text>
                  ) : null}
                </RadioButton.Group>
              ) : (
                <RadioButton.Group
                  value={harvestId ?? ""}
                  onValueChange={(value) => {
                    setHarvestId(value);
                    setPicker(null);
                  }}
                >
                  {harvests.map((harvest) => (
                    <RadioButton.Item
                      key={harvest.id}
                      label={harvest.label}
                      value={harvest.id}
                    />
                  ))}
                  {harvests.length === 0 ? (
                    <Text variant="bodySmall" style={styles.dialogEmpty}>
                      Nenhuma safra disponível. Conecte-se à internet uma vez
                      para baixar a lista.
                    </Text>
                  ) : null}
                </RadioButton.Group>
              )}
            </ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button onPress={() => setPicker(null)}>Fechar</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: brand.surface },
  content: { padding: spacing.xl, gap: spacing.sm },
  bold: { fontWeight: "600", marginBottom: spacing.sm },
  muted: { color: brand.muted },
  notice: {
    backgroundColor: "#F1F5F9",
    padding: spacing.md,
    borderRadius: 10,
    marginBottom: spacing.sm,
  },
  errorBox: {
    backgroundColor: brand.dangerLight,
    padding: spacing.md,
    borderRadius: 10,
    marginBottom: spacing.sm,
  },
  errorText: { color: brand.danger },
  goalBox: {
    backgroundColor: brand.primaryLight,
    padding: spacing.md,
    borderRadius: 10,
    gap: 2,
    marginTop: spacing.xs,
  },
  goalValue: { fontWeight: "700", color: brand.primary },
  actions: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.lg },
  flex: { flex: 1 },
  dialogArea: { paddingHorizontal: 0, maxHeight: 360 },
  dialogEmpty: { color: brand.muted, padding: spacing.lg },
});
