import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  BackHandler,
  ScrollView,
  Alert,
  Switch,
  Modal,
} from "react-native";
import Constants from "expo-constants";
import { Ionicons } from "@expo/vector-icons";
import { OpenCodeApi } from "../api";
import { monitor } from "../monitor";
import { checkLatest, downloadAndInstall, isNewer, UPDATE_REPO } from "../updater";
import { colors, spacing, fontSize } from "../theme";
import { AsyncStorage } from "../store";

interface Props {
  initialURL: string;
  initialPassword: string;
  onSave: (url: string, password: string, repo: string) => void;
  /** указан, когда открыли через кнопку настроек из списка сессий — тогда "назад" возвращает туда */
  onCancel?: () => void;
}

const APP_VERSION = String(Constants.expoConfig?.version ?? "0.0.0");

export default function SetupScreen({ initialURL, initialPassword, onSave, onCancel }: Props) {
  const [url, setURL] = useState(initialURL);
  const [password, setPassword] = useState(initialPassword);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [updateState, setUpdateState] = useState<string | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  // — фоновый монитор: нативная WorkManager-цепочка, переживает убийство приложения —
  const [monOn, setMonOn] = useState(false);
  const [monBusy, setMonBusy] = useState(false);
  const [monErr, setMonErr] = useState<string | null>(null);
  // — быстрые фразы: чипы над полем ввода в чате —
  const [phrases, setPhrases] = useState<string[]>([]);
  const [phraseEdit, setPhraseEdit] = useState(false);
  const [phraseDraft, setPhraseDraft] = useState<string[]>([]);

  const DEFAULT_PHRASES = ["что сделал", "продолжай", "проверь ошибки", "подведи итог"];

  // при открытии настроек подгружаем сохранённые фразы (пусто → дефолты)
  useEffect(() => {
    AsyncStorage.getQuickPhrases().then((p) => setPhrases(p.length > 0 ? p : DEFAULT_PHRASES));
  }, []);

  const savePhrases = async () => {
    const list = phraseDraft.map((x) => x.trim()).filter(Boolean).slice(0, 12);
    setPhrases(list);
    setPhraseEdit(false);
    try {
      await AsyncStorage.saveQuickPhrases(list);
    } catch {
      /* ignore */
    }
  };

  // состояние монитора при открытии настроек (работал до рестарта — WorkManager помнит)
  useEffect(() => {
    monitor.isRunning().then(setMonOn);
  }, []);

  const toggleMonitor = async () => {
    setMonErr(null);
    if (!monitor.available()) {
      setMonErr("Монитор недоступен в этой сборке");
      return;
    }
    const on = !monOn;
    setMonBusy(true);
    try {
      if (on) {
        if (!url.trim() || !password.trim()) {
          setMonErr("Сначала введи адрес и пароль сервера");
          return;
        }
        // монитор держит REST-сервер OpenCode
        const ok = await monitor.start(url.trim(), password.trim());
        setMonOn(ok);
        if (!ok) setMonErr("Не удалось запустить монитор — попробуй ещё раз");
      } else {
        const ok = await monitor.stop();
        setMonOn(!ok);
        if (!ok) setMonErr("Не удалось остановить монитор");
      }
    } finally {
      setMonBusy(false);
    }
  };

  // Android "назад" — назад к списку сессий, а не выход из приложения
  useEffect(() => {
    if (!onCancel) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onCancel();
      return true;
    });
    return () => sub.remove();
  }, [onCancel]);

  // проверяем обновления сами при открытии настроек — нажимать ничего не нужно
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const rel = await checkLatest(UPDATE_REPO);
        if (!alive) return;
        if (rel && isNewer(rel.version, APP_VERSION)) {
          setUpdateState(`Доступна версия ${rel.version}`);
        }
      } catch {
        /* нет сети — молчим, кнопка проверит вручную */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const connect = async () => {
    setError(null);
    setOk(null);
    if (!url.trim() || !password.trim()) {
      setError("Заполни адрес и пароль");
      return;
    }
    setChecking(true);
    try {
      const api = new OpenCodeApi({ baseURL: url.trim(), password: password.trim() });
      const info = await api.info();
      setOk(`Подключено: OpenCode v${info?.version ?? "?"}`);
      setTimeout(() => onSave(url.trim(), password.trim(), UPDATE_REPO), 600);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setChecking(false);
    }
  };

  /** обновление: GitHub Releases → скачать APK → системный установщик */
  const [updateError, setUpdateError] = useState<string | null>(null);
  const checkUpdates = async () => {
    setUpdateError(null);
    setUpdateState(null);
    setUpdateBusy(true);
    try {
      const rel = await checkLatest(UPDATE_REPO);
      if (!rel || !isNewer(rel.version, APP_VERSION)) {
        setUpdateState(
          rel
            ? `Установлена последняя версия ${APP_VERSION}`
            : `Установлена версия ${APP_VERSION}`
        );
        return;
      }
      setUpdateBusy(false);
      Alert.alert(
        `Доступна версия ${rel.version}`,
        `${rel.notes || "Что нового — в описании релиза."}\n\nУ вас установлена ${APP_VERSION}`,
        [
          { text: "Позже", style: "cancel" },
          {
            text: "Обновить",
            onPress: async () => {
              try {
                setUpdateBusy(true);
                setUpdateState("Скачиваю 0%");
                await downloadAndInstall(rel, (p) =>
                  setUpdateState(p < 0 ? "Скачиваю…" : `Скачиваю ${Math.round(p * 100)}%`)
                );
                setUpdateState("Открыл установщик — подтверди установку");
              } catch (e: any) {
                setUpdateError(e?.message ?? String(e));
              } finally {
                setUpdateBusy(false);
              }
            },
          },
        ]
      );
    } catch (e: any) {
      setUpdateError(e?.message ?? String(e));
    } finally {
      setUpdateBusy(false);
    }
  };

  return (
    <View style={s.wrap}>
      <View style={s.header}>
        {onCancel && (
          <Pressable accessibilityRole="button" accessibilityLabel="Назад" style={s.back} onPress={onCancel} android_ripple={{ color: colors.surface2, borderless: true }}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </Pressable>
        )}
        <Text accessibilityRole="header" style={s.title}>Настройки</Text>
      </View>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <Text style={s.section}>Подключение</Text>
        <Text style={s.label}>Адрес сервера</Text>
        <TextInput
          style={s.input}
          accessibilityLabel="Адрес сервера"
          value={url}
          onChangeText={setURL}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          placeholder="http://100.125.84.47:4097"
          placeholderTextColor={colors.textDim}
        />

        <Text style={s.label}>Пароль сервера</Text>
        <TextInput
          style={s.input}
          accessibilityLabel="Пароль сервера"
          value={password}
          onChangeText={setPassword}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          placeholder="пароль из opencode serve"
          placeholderTextColor={colors.textDim}
        />

        <Pressable
          style={({ pressed }) => [s.btn, pressed && { opacity: 0.85 }]}
          onPress={connect}
          disabled={checking}
        >
          {checking ? (
            <ActivityIndicator color={colors.text} />
          ) : (
            <Text style={s.btnText}>Подключиться</Text>
          )}
        </Pressable>

        {ok ? <Text style={s.ok}>{ok}</Text> : null}
        {error ? <Text style={s.err}>{error}</Text> : null}

        <Text style={s.section}>Чат</Text>
        <View style={s.row}>
          <Ionicons name="notifications-outline" size={22} color={colors.textDim} />
          <View style={s.copy}>
            <Text style={s.label}>Фоновый монитор</Text>
            <Text style={s.meta}>Раз в минуту проверяет сервер и сообщает о завершении сессии, даже если приложение закрыто.</Text>
            {monErr ? <Text style={s.err}>{monErr}</Text> : null}
          </View>
          {monBusy ? <ActivityIndicator color={colors.accent} /> : (
            <Switch
              accessibilityLabel="Фоновый монитор"
              value={monOn}
              onValueChange={toggleMonitor}
              trackColor={{ false: colors.border, true: colors.accent }}
              thumbColor={colors.text}
            />
          )}
        </View>
        <Pressable
          accessibilityRole="button"
          android_ripple={{ color: colors.surface2 }}
          style={s.row}
          onPress={() => {
            setPhraseDraft(phrases.length > 0 ? [...phrases] : [""]);
            setPhraseEdit(true);
          }}
        >
          <Ionicons name="chatbubble-ellipses-outline" size={22} color={colors.textDim} />
          <View style={s.copy}>
            <Text style={s.label}>Быстрые фразы</Text>
            <Text style={s.meta} numberOfLines={2}>{phrases.join(" · ") || "Добавить фразы для чата"}</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
        </Pressable>

        <Text style={s.section}>Приложение</Text>
        <Pressable style={s.row} onPress={checkUpdates} disabled={updateBusy} accessibilityRole="button" android_ripple={{ color: colors.surface2 }}>
          <Ionicons name="cloud-download-outline" size={22} color={colors.textDim} />
          <View style={s.copy}>
            <Text style={s.label}>Проверить обновления</Text>
            <Text style={s.meta}>Версия {APP_VERSION}</Text>
            {updateError ? <Text style={s.err}>{updateError}</Text> : updateState ? <Text style={s.status}>{updateState}</Text> : null}
          </View>
          {updateBusy ? <ActivityIndicator color={colors.accent} /> : <Ionicons name="chevron-forward" size={18} color={colors.textDim} />}
        </Pressable>
      </ScrollView>

      <Modal visible={phraseEdit} transparent animationType="slide" onRequestClose={() => setPhraseEdit(false)}>
        <View style={s.overlay}>
          <View style={s.phraseModal}>
            <View style={s.actions}>
              <Text style={s.sheetTitle}>Быстрые фразы</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Отмена" style={s.icon} onPress={() => setPhraseEdit(false)}>
                <Ionicons name="close" size={24} color={colors.text} />
              </Pressable>
            </View>
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={s.meta}>Нажми на фразу над полем ввода в чате, чтобы добавить её к сообщению. Можно сохранить до 12 фраз.</Text>
              {phraseDraft.map((p, i) => (
                <View key={i} style={s.actions}>
                  <TextInput
                    style={[s.input, s.copy]}
                    accessibilityLabel={`Фраза ${i + 1}`}
                    value={p}
                    onChangeText={(t) =>
                      setPhraseDraft((prev) => prev.map((x, j) => (j === i ? t : x)))
                    }
                    placeholder={"например: проверь ошибки"}
                    placeholderTextColor={colors.textDim}
                    returnKeyType={i < phraseDraft.length - 1 ? "next" : "done"}
                    onSubmitEditing={() => {
                      if (i < phraseDraft.length - 1) return;
                      if (phraseDraft.length < 12) setPhraseDraft((prev) => [...prev, ""]);
                    }}
                  />
                  {phraseDraft.length > 1 && (
                    <Pressable
                      accessibilityLabel={`Удалить фразу ${i + 1}`} accessibilityRole="button" style={s.icon}
                      onPress={() => setPhraseDraft((prev) => prev.filter((_, j) => j !== i))}
                    >
                      <Ionicons name="close-outline" size={20} color={colors.textDim} />
                    </Pressable>
                  )}
                </View>
              ))}
              {phraseDraft.length < 12 && (
                <Pressable style={s.actions} onPress={() => setPhraseDraft((prev) => [...prev, ""])} accessibilityRole="button">
                  <Ionicons name="add" size={22} color={colors.accent} />
                  <Text style={s.status}>Добавить фразу</Text>
                </Pressable>
              )}
            </ScrollView>
            <Pressable style={s.btn} onPress={savePhrases}>
              <Text style={s.btnText}>Сохранить</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg },
  header: { flexDirection: "row", alignItems: "center", minHeight: 64, paddingHorizontal: spacing.l, gap: spacing.s },
  back: { width: 48, height: 48, marginLeft: -12, alignItems: "center", justifyContent: "center" },
  title: { flex: 1, fontSize: 24, fontWeight: "600", color: colors.text },
  content: { paddingHorizontal: spacing.l, paddingBottom: 40 },
  section: { color: colors.accent, fontSize: fontSize.m, fontWeight: "600", marginTop: spacing.xl, marginBottom: spacing.s },
  label: { fontSize: 16, color: colors.text, marginTop: spacing.xs },
  input: {
    minHeight: 48, color: colors.text, fontSize: 16, paddingHorizontal: 0, marginBottom: spacing.s,
    borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth,
  },
  btn: {
    backgroundColor: colors.accentDark, borderRadius: 12, alignItems: "center", justifyContent: "center",
    minHeight: 48, paddingVertical: spacing.m, marginTop: spacing.m,
  },
  btnText: { color: colors.text, fontSize: 16, fontWeight: "600" },
  ok: { color: colors.ok, marginTop: spacing.s },
  err: { color: colors.danger, marginTop: spacing.s },
  status: { color: colors.accent, fontSize: fontSize.m, paddingVertical: spacing.xs },
  row: {
    flexDirection: "row", alignItems: "center", gap: spacing.l, paddingVertical: spacing.m,
    borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth,
  },
  copy: { flex: 1 },
  meta: { color: colors.textDim, marginTop: spacing.xs, fontSize: 14, lineHeight: 20 },
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)", justifyContent: "flex-end" },
  phraseModal: {
    maxHeight: "94%", backgroundColor: colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20,
    paddingHorizontal: spacing.l, paddingTop: spacing.s, paddingBottom: spacing.xl,
  },
  sheetTitle: { flex: 1, color: colors.text, fontSize: fontSize.xl, fontWeight: "600" },
  actions: { flexDirection: "row", alignItems: "center", gap: spacing.s, minHeight: 48 },
  icon: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
});
