import { useEffect, useState } from "react";
import { Image, ScrollView, StyleSheet, View } from "react-native";

import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { ActivityIndicator, Button, Chip, Text } from "react-native-paper";

import { OfflineBanner } from "@/components/OfflineBanner";
import {
  CacheHint,
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/StateViews";
import { useSync } from "@/contexts/SyncContext";
import {
  type ExecutionPhoto,
  executionPhotos,
  fetchExecutionAttachments,
  type ServerAttachment,
} from "@/domain/production";
import { useCachedQuery } from "@/hooks/use-cached-query";
import { loadAttachmentForViewing } from "@/lib/attachments";
import { CacheKeys } from "@/lib/cache";
import { isLocalId } from "@/lib/outbox";
import type { RootStackParamList } from "@/navigation/types";
import { brand, spacing } from "@/theme";

type Props = NativeStackScreenProps<RootStackParamList, "ExecutionPhotos">;

export function ExecutionPhotosScreen({ route }: Props) {
  const { executionId, subtitle } = route.params;
  const { entries } = useSync();

  // Colheita criada sem sinal ainda não existe no servidor: só há o que está
  // na fila, e perguntar à API daria 400.
  const serverQuery = useCachedQuery<ServerAttachment[]>(
    isLocalId(executionId) ? null : CacheKeys.attachments(executionId),
    () => fetchExecutionAttachments(executionId),
  );

  const photos = executionPhotos(executionId, serverQuery.data ?? [], entries);

  if (serverQuery.loading && photos.length === 0) {
    return (
      <View style={styles.container}>
        <OfflineBanner />
        <LoadingState label="Carregando fotos..." />
      </View>
    );
  }

  if (serverQuery.error && photos.length === 0) {
    return (
      <View style={styles.container}>
        <OfflineBanner />
        <ErrorState message={serverQuery.error} onRetry={serverQuery.refetch} />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <OfflineBanner />
      <ScrollView contentContainerStyle={styles.content}>
        <Text variant="bodyMedium" style={styles.muted}>
          {subtitle}
        </Text>

        {photos.length === 0 ? (
          <EmptyState
            icon="camera-off-outline"
            title="Nenhuma foto nesta colheita"
            description="As fotos são anexadas ao registrar ou editar a colheita."
          />
        ) : (
          photos.map((photo, index) => (
            <PhotoCard
              key={photo.key}
              photo={photo}
              label={`Foto ${index + 1} de ${photos.length}`}
            />
          ))
        )}

        <CacheHint cachedAt={serverQuery.cachedAt} stale={serverQuery.stale} />
      </ScrollView>
    </View>
  );
}

function PhotoCard({ photo, label }: { photo: ExecutionPhoto; label: string }) {
  const [uri, setUri] = useState<string | null>(photo.localUri);
  const [failed, setFailed] = useState(false);
  /** Muda a cada "Tentar de novo" para o efeito baixar outra vez. */
  const [attempt, setAttempt] = useState(0);
  const server = photo.server;

  useEffect(() => {
    if (photo.localUri || !server) return;
    // A tela pode fechar no meio do download; aí o resultado é descartado.
    let active = true;
    loadAttachmentForViewing(server.id, server.url)
      .then((local) => {
        if (active) setUri(local);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [photo.localUri, server, attempt]);

  function retry() {
    setFailed(false);
    setAttempt((n) => n + 1);
  }

  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <Text variant="labelLarge">{label}</Text>
        {photo.localUri ? (
          <Chip
            compact
            icon="cloud-upload-outline"
            style={styles.pendingChip}
            textStyle={styles.pendingChipText}
          >
            A enviar
          </Chip>
        ) : null}
      </View>

      {uri ? (
        <Image
          source={{ uri }}
          style={styles.image}
          resizeMode="cover"
          accessibilityLabel={label}
        />
      ) : failed ? (
        <View style={[styles.image, styles.placeholder]}>
          <Text variant="bodySmall" style={styles.placeholderText}>
            Não deu para baixar esta foto. Verifique a conexão.
          </Text>
          <Button mode="text" onPress={retry}>
            Tentar de novo
          </Button>
        </View>
      ) : (
        <View style={[styles.image, styles.placeholder]}>
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: brand.background },
  content: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xl },
  muted: { color: brand.muted },
  card: {
    backgroundColor: brand.surface,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: brand.border,
    overflow: "hidden",
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: spacing.md,
  },
  // A câmera grava em 4:3 e o app reduz para 1280×960.
  image: { width: "100%", aspectRatio: 4 / 3, backgroundColor: "#E2E8F0" },
  placeholder: {
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  placeholderText: { color: brand.muted, textAlign: "center" },
  pendingChip: { backgroundColor: brand.warningLight },
  pendingChipText: { color: brand.warning },
});
