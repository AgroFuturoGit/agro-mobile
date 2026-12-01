import { useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";

import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Button, HelperText, Text, TextInput } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DateField } from "@/components/DateField";
import { LocationMap } from "@/components/LocationMap";
import { PhotoCapture } from "@/components/PhotoCapture";
import { useSync } from "@/contexts/SyncContext";
import { unitLabel } from "@/domain/catalog";
import {
  createProductionExecution,
  enqueueExecutionAttachments,
  updateProductionExecution,
} from "@/domain/production";
import { ApiError, parseFieldErrors } from "@/lib/api";
import { type Attachment, discardAttachmentFile } from "@/lib/attachments";
import {
  formatDate,
  formatDateTime,
  parseDateInput,
  parseDecimal,
  toIsoDate,
} from "@/lib/format";
import {
  captureCoordinates,
  type Coordinates,
  describeLocationFailure,
  formatCoordinates,
  isLocationFromAnotherDay,
  LOCATION_TIMEOUT_BACKGROUND_MS,
  LOCATION_TIMEOUT_RECAPTURE_MS,
  LOCATION_TIMEOUT_SUBMIT_MS,
  type LocationResult,
  openInMaps,
} from "@/lib/location";
import type { RootStackParamList } from "@/navigation/types";
import { brand, spacing } from "@/theme";

type Props = NativeStackScreenProps<RootStackParamList, "ExecutionForm">;

export function ExecutionFormScreen({ route, navigation }: Props) {
  // Os formulários abrem em tela cheia, sem cabeçalho: sem a margem do
  // sistema o título fica colado no relógio (MOB-24).
  const insets = useSafeAreaInsets();
  const { plan, execution } = route.params;
  const { online } = useSync();
  const isEditing = execution !== undefined;

  // A quantidade é digitada na unidade da cultura e convertida para kg, que é
  // como o backend compara com a meta. Plano em cache antigo pode vir sem peso.
  const unidade = unitLabel(plan.crop?.unit);
  const pesoDaUnidadeKg = plan.crop?.unitWeightKg ?? 1;
  const dicaDaUnidade =
    plan.crop?.unit === "SACK"
      ? `Em sacas de ${pesoDaUnidadeKg.toLocaleString("pt-BR")} kg.`
      : plan.crop?.unit === "BOX"
        ? `Em caixas de ${pesoDaUnidadeKg.toLocaleString("pt-BR")} kg.`
        : plan.crop?.unit === "TON"
          ? "Em toneladas."
          : "Em quilos.";

  const [actualYield, setActualYield] = useState(
    execution ? String(execution.actualYield).replace(".", ",") : "",
  );
  const [harvestDate, setHarvestDate] = useState(
    formatDate(execution?.harvestDate ?? toIsoDate()),
  );
  const [submitting, setSubmitting] = useState(false);

  /**
   * A posição já gravada, ao editar. É o registro de onde a colheita foi
   * apontada: abrir a edição não pode trocá-la pela posição de agora.
   */
  const localizacaoSalva: LocationResult | null =
    execution && execution.latitude !== null && execution.longitude !== null
      ? {
          status: "ok",
          coordinates: {
            latitude: execution.latitude,
            longitude: execution.longitude,
            accuracy: execution.locationAccuracy,
            recordedAt: execution.locationRecordedAt ?? "",
          },
        }
      : null;

  /** `null` enquanto a primeira leitura do GPS não terminou. */
  const [location, setLocation] = useState<LocationResult | null>(
    localizacaoSalva,
  );
  /** O usuário descartou a posição — diferente de o GPS ter falhado. */
  const [locationRemoved, setLocationRemoved] = useState(false);
  const [recapturing, setRecapturing] = useState(false);
  /**
   * O usuário mexeu na localização nesta edição (recapturou). Sem isso, salvar
   * uma correção de quantidade enviaria a posição de novo e reescreveria a
   * original com o mesmo valor — e, pior, com o carimbo de agora.
   */
  const [locationRecaptured, setLocationRecaptured] = useState(false);
  const [errors, setErrors] = useState<{
    actualYield?: string;
    harvestDate?: string;
    form?: string;
  }>({});

  /**
   * Fotos desta sessão, ainda sem dono: já estão no disco, mas não foram
   * enfileiradas. Sair sem salvar precisa apagá-las.
   */
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const entregues = useRef(false);

  // A leitura começa ao abrir o formulário para que, ao salvar, a posição já
  // esteja pronta. Tendo posição gravada, nada é capturado — só "Atualizar"
  // a substitui.
  useEffect(() => {
    if (localizacaoSalva) return;

    let ativo = true;
    void captureCoordinates(LOCATION_TIMEOUT_BACKGROUND_MS).then(
      (resultado) => {
        if (ativo) setLocation(resultado);
      },
    );
    return () => {
      ativo = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A limpeza roda uma vez só, então não pode depender de `attachments` —
  // leria a lista vazia do primeiro render. O espelho é atualizado por efeito,
  // nunca durante o render.
  const attachmentsRef = useRef<Attachment[]>([]);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  /*
   * Desmontou sem ter entregue as fotos à fila: foi cancelamento, voltar pelo
   * cabeçalho ou gesto do sistema. Em qualquer um deles o apontamento não
   * existe, e os arquivos no disco não têm mais dono.
   */
  useEffect(() => {
    return () => {
      if (entregues.current) return;
      attachmentsRef.current.forEach((item) => discardAttachmentFile(item.uri));
    };
  }, []);

  function handleRemoveAttachment(alvo: Attachment) {
    discardAttachmentFile(alvo.uri);
    setAttachments((atuais) =>
      atuais.filter((item) => item.clientId !== alvo.clientId),
    );
  }

  /** A tela está mostrando a posição gravada, e não uma leitura desta sessão. */
  const mantendoPosicaoSalva =
    localizacaoSalva !== null && !locationRecaptured && !locationRemoved;

  async function handleRecapture() {
    setRecapturing(true);
    setLocationRemoved(false);
    const nova = await captureCoordinates(LOCATION_TIMEOUT_RECAPTURE_MS);
    setLocation(nova);
    // Só conta como recaptura se deu certo: um GPS que falhou não pode apagar a
    // posição que já estava gravada.
    if (nova.status === "ok") setLocationRecaptured(true);
    setRecapturing(false);
  }

  function handleRemoveLocation() {
    setLocationRemoved(true);
  }

  async function handleSubmit() {
    const parsedYield = parseDecimal(actualYield);
    const parsedDate = parseDateInput(harvestDate);

    const nextErrors: typeof errors = {};
    // Mesmas regras da API, para o erro aparecer aqui e não virar item
    // recusado na fila quando o registro for feito sem sinal.
    if (parsedYield === null) {
      nextErrors.actualYield = "Informe a quantidade colhida";
    } else if (parsedYield <= 0) {
      nextErrors.actualYield = "A quantidade precisa ser maior que zero";
    }
    if (!parsedDate) {
      nextErrors.harvestDate = "Use o formato dd/mm/aaaa";
    } else if (parsedDate > toIsoDate()) {
      nextErrors.harvestDate = "A data da colheita não pode ser futura";
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setSubmitting(true);

    // Editar um apontamento que já tem posição não mexe nela: só o botão
    // "Atualizar" substitui, e "Remover" apaga. Enviar os campos nulos deixa o
    // backend preservar o que está gravado.
    const manterPosicaoSalva =
      localizacaoSalva !== null && !locationRecaptured && !locationRemoved;

    // Quem removeu a posição não quer que ela volte por uma nova tentativa.
    const posicao =
      manterPosicaoSalva || locationRemoved
        ? null
        : location?.status === "ok"
          ? location
          : await captureCoordinates(LOCATION_TIMEOUT_SUBMIT_MS);

    if (posicao) setLocation(posicao);

    const coords = posicao?.status === "ok" ? posicao.coordinates : null;

    const payload = {
      actualYield: parsedYield as number,
      actualYieldKg: (parsedYield as number) * pesoDaUnidadeKg,
      harvestDate: parsedDate as string,
      latitude: coords?.latitude ?? null,
      longitude: coords?.longitude ?? null,
      locationAccuracy: coords?.accuracy ?? null,
      locationRecordedAt: coords?.recordedAt ?? null,
      // Só faz sentido ao editar: sinaliza a remoção deliberada de uma posição
      // que já estava gravada.
      clearLocation: isEditing && locationRemoved,
    };

    try {
      const result = isEditing
        ? await updateProductionExecution(execution, payload)
        : await createProductionExecution(plan.id, payload);

      // Criado offline, o apontamento ainda não tem id do servidor: o id do
      // item da fila é o provisório que a tela usa, e a própria fila o troca
      // pelo real quando o `create` for aceito.
      const executionId = isEditing
        ? execution.id
        : (result.data?.id ?? result.entry?.id ?? null);

      if (executionId && attachments.length > 0) {
        await enqueueExecutionAttachments(
          executionId,
          plan.id,
          parsedDate as string,
          attachments,
        );
      }

      // Daqui em diante os arquivos pertencem à fila: a limpeza da desmontagem
      // não pode mais apagá-los.
      entregues.current = true;

      navigation.goBack();
    } catch (error) {
      if (error instanceof ApiError) {
        const fields = parseFieldErrors(error.payload);
        setErrors({
          actualYield:
            fields.quantity ?? fields.quantityKg ?? fields.actualYield,
          harvestDate: fields.harvestedAt ?? fields.harvestDate,
          form: Object.keys(fields).length === 0 ? error.message : undefined,
        });
      } else {
        setErrors({ form: "Não foi possível salvar a colheita." });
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
        <View>
          <Text variant="titleMedium" style={styles.bold}>
            {isEditing ? "Editar colheita" : "Registrar colheita"}
          </Text>
          <Text variant="bodySmall" style={styles.muted}>
            {plan.crop?.name ?? "Plano"} · {plan.harvest?.label ?? "—"}
          </Text>
        </View>

        {!online ? (
          <View style={styles.offlineNotice}>
            <Text variant="bodySmall" style={styles.muted}>
              Sem sinal: o registro fica salvo no aparelho e sobe sozinho quando
              a conexão voltar.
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
          <TextInput
            label={`Quantidade colhida (${unidade})`}
            value={actualYield}
            onChangeText={setActualYield}
            mode="outlined"
            keyboardType="decimal-pad"
            placeholder="0,00"
            error={Boolean(errors.actualYield)}
            disabled={submitting}
          />
          <HelperText type={errors.actualYield ? "error" : "info"} visible>
            {errors.actualYield ?? dicaDaUnidade}
          </HelperText>
        </View>

        <View>
          <DateField
            label="Data da colheita"
            value={harvestDate}
            onChangeText={setHarvestDate}
            right={
              <TextInput.Icon
                icon="calendar-today"
                onPress={() => setHarvestDate(formatDate(toIsoDate()))}
                accessibilityLabel="Usar a data de hoje"
              />
            }
            error={Boolean(errors.harvestDate)}
            disabled={submitting}
          />
          <HelperText type={errors.harvestDate ? "error" : "info"} visible>
            {errors.harvestDate ?? "Toque no ícone para usar a data de hoje."}
          </HelperText>
        </View>

        {/*
          O estado do GPS aparece antes de salvar, e não depois: o agricultor
          decide se vale sair do galpão para registrar com posição ou se salva
          assim mesmo. Nenhum dos casos bloqueia o botão.
        */}
        {/*
          O estado do GPS aparece antes de salvar, e não depois: o agricultor vê
          a coordenada e a precisão, e decide se aquela posição descreve mesmo o
          lugar da colheita. Nenhum caminho aqui bloqueia o salvamento.
        */}
        <View style={styles.locationBox}>
          <View style={styles.locationRow}>
            <MaterialCommunityIcons
              name={
                locationRemoved
                  ? "map-marker-off"
                  : location === null || recapturing
                    ? "crosshairs-gps"
                    : location.status === "ok"
                      ? "map-marker-check"
                      : "map-marker-off"
              }
              size={18}
              color={
                locationRemoved
                  ? brand.muted
                  : location === null || recapturing
                    ? brand.muted
                    : location.status === "ok"
                      ? brand.primary
                      : brand.warning
              }
            />
            <Text variant="bodySmall" style={styles.locationText}>
              {locationRemoved
                ? "Sem localização: a colheita será salva sem a posição."
                : recapturing || location === null
                  ? "Obtendo a localização..."
                  : location.status === "ok"
                    ? formatCoordinates(location.coordinates)
                    : describeLocationFailure(location.status)}
            </Text>
          </View>

          {/*
            Diz de quando é a posição em tela. Sem isso, a coordenada gravada em
            campo e a capturada agora ficam com a mesma aparência, e o usuário
            não tem como saber qual está prestes a salvar.
          */}
          {!locationRemoved && !recapturing && location?.status === "ok" ? (
            <Text variant="bodySmall" style={styles.locationOrigin}>
              {mantendoPosicaoSalva
                ? `Registrada ${location.coordinates.recordedAt ? formatDateTime(location.coordinates.recordedAt) : "ao registrar"}`
                : "Capturada agora"}
            </Text>
          ) : null}

          {/*
            A data da colheita é escolhida pelo usuário e pode ser retroativa,
            mas a posição é sempre a de agora. Quem colhe de manhã e registra à
            noite, em casa, grava a coordenada da casa — este aviso é o que
            torna isso visível a tempo de corrigir.
          */}
          {!locationRemoved &&
          location?.status === "ok" &&
          parseDateInput(harvestDate) &&
          isLocationFromAnotherDay(
            location.coordinates.recordedAt,
            parseDateInput(harvestDate) as string,
          ) ? (
            <View style={styles.locationRow}>
              <MaterialCommunityIcons
                name="alert-outline"
                size={16}
                color={brand.warning}
              />
              <Text variant="bodySmall" style={styles.locationWarning}>
                A posição foi capturada em dia diferente do da colheita
                {" ("}
                {formatDate(parseDateInput(harvestDate))}
                {"). "}
                Pode não ser o local da colheita.
              </Text>
            </View>
          ) : null}

          {/*
            EXPERIMENTO: mapa embutido com OpenStreetMap. Mostra o ponto e, em
            volta, o raio de erro da leitura — que comunica a confiança da
            posição melhor do que o número em metros.
          */}
          {!locationRemoved && location?.status === "ok" ? (
            <LocationMap coordinates={location.coordinates} />
          ) : null}

          <View style={styles.locationActions}>
            {!locationRemoved && location?.status === "ok" ? (
              <Button
                mode="text"
                compact
                icon="map-search-outline"
                onPress={() =>
                  void openInMaps(
                    (location as { coordinates: Coordinates }).coordinates,
                    "Local da colheita",
                  )
                }
                disabled={submitting || recapturing}
              >
                Ver no mapa
              </Button>
            ) : null}
            <Button
              mode="text"
              compact
              icon="crosshairs-gps"
              onPress={handleRecapture}
              disabled={submitting || recapturing}
            >
              Atualizar
            </Button>
            {!locationRemoved && location?.status === "ok" ? (
              <Button
                mode="text"
                compact
                icon="close"
                textColor={brand.muted}
                onPress={handleRemoveLocation}
                disabled={submitting || recapturing}
              >
                Remover
              </Button>
            ) : null}
          </View>
        </View>

        <PhotoCapture
          attachments={attachments}
          onAdd={(foto) => setAttachments((atuais) => [...atuais, foto])}
          onRemove={handleRemoveAttachment}
          disabled={submitting}
        />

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
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: brand.surface },
  content: { padding: spacing.xl, gap: spacing.md },
  bold: { fontWeight: "600" },
  muted: { color: brand.muted },
  locationBox: {
    borderWidth: 1,
    borderColor: brand.border,
    borderRadius: 8,
    padding: spacing.md,
    marginBottom: spacing.md,
    gap: spacing.xs,
  },
  locationRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  locationText: { color: brand.muted, flex: 1 },
  locationWarning: { color: brand.warning, flex: 1 },
  locationOrigin: { color: brand.muted, fontSize: 11, marginLeft: 26 },
  locationActions: { flexDirection: "row", justifyContent: "flex-end" },
  offlineNotice: {
    backgroundColor: "#F1F5F9",
    padding: spacing.md,
    borderRadius: 10,
  },
  errorBox: {
    backgroundColor: brand.dangerLight,
    padding: spacing.md,
    borderRadius: 10,
  },
  errorText: { color: brand.danger },
  actions: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm },
  flex: { flex: 1 },
});
