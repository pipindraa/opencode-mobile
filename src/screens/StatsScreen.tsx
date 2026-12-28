import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
} from "react-native";
import { OpenCodeApi } from "../api";
import { colors, spacing, fontSize } from "../theme";
import { Ionicons } from "@expo/vector-icons";

/**
 * Экран «Расходы»: сколько ВХОДНЫХ токенов сожрал агент (input + кэш-чтение).
 * Именно они уходят провайдеру и упираются в лимиты (5M / 1M и т.п.);
 * output/размышление — мелким справочно.
 * Сегменты День / Неделя:
 *  - день: навигация дат (‹ ›), вход крупно, разбор по чатам;
 *  - неделя: 7 строк по дням, тап по дню → сегмент «День» на эту дату.
 *
 * Источник: v2-эндпоинт /api/experimental/session/stats (по дню — отдельные
 * вызовы). Токены дня по чату: сообщения с time.created в пределах дня.
 */

interface Props {
  api: OpenCodeApi;
  onBack: () => void;
}

type Seg = "day" | "week";

interface DayTotals {
  output: number;
  input: number;
  reasoning: number;
  cacheRead: number;
  cost: number;
  prompts: number;
}

interface ChatRow {
  id: string;
  title: string;
  directory: string;
  input: number;
}

const DAY_MS = 86400000;

function dayStartOf(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dayLabel(ts: number): string {
  const now = Date.now();
  const diff = Math.round((dayStartOf(now) - dayStartOf(ts)) / DAY_MS);
  if (diff === 0) return "Сегодня";
  if (diff === 1) return "Вчера";
  return new Date(ts).toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" });
}

function dayShort(ts: number): string {
  return new Date(ts).toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "numeric" });
}

function fmtTok(n: any): string {
  const v = Number(n) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(1).replace(".", ",") + " млн";
  if (v >= 1e4) return Math.round(v / 1e3) + " тыс.";
  return String(Math.round(v));
}

function fmtFull(n: any): string {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function fmtCost(c: any): string {
  const v = Number(c) || 0;
  if (v === 0) return "";
  return "$" + (v >= 1 ? v.toFixed(2) : v.toFixed(4));
}

export default function StatsScreen({ api, onBack }: Props) {
  const [seg, setSeg] = useState<Seg>("day");
  const [dayTs, setDayTs] = useState<number>(() => dayStartOf(Date.now()));
  const [dayTotals, setDayTotals] = useState<DayTotals | null>(null);
  const [chatRows, setChatRows] = useState<ChatRow[] | null>(null);
  const [week, setWeek] = useState<DayTotals[] | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const todayStart = dayStartOf(Date.now());

  const dayStart = dayStartOf(dayTs);
  const dayEnd = dayStart + DAY_MS;

  /** входные токены (input + cache.read) по сообщениям за [from, to) — разбор по чатам */
  const chatBreakdown = useCallback(
    async (from: number, to: number, limit = 10): Promise<ChatRow[]> => {
      const lists = await Promise.all([
        api.sessions(false, 200).catch(() => [] as any[]),
        api.sessions(true, 200).catch(() => [] as any[]),
      ]);
      const seen = new Set<string>();
      const cands: { id: string; title: string; directory: string; timeCreated: number; timeUpdated: number }[] = [];
      for (const s of [...lists[0], ...lists[1]]) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        if (s.timeCreated <= to && s.timeUpdated >= from) cands.push(s);
      }
      cands.sort((a, b) => b.timeUpdated - a.timeUpdated);
      const rows: ChatRow[] = [];
      for (const s of cands.slice(0, limit)) {
        try {
          const msgs = await api.rawMessages(s.id, 500);
          let inp = 0;
          for (const m of msgs) {
            const info = m?.info ?? m;
            const t = Number(info?.time?.created ?? 0) || 0;
            if (t >= from && t < to) {
              inp += (Number(info?.tokens?.input ?? 0) || 0) + (Number(info?.tokens?.cache?.read ?? 0) || 0);
            }
          }
          rows.push({ id: s.id, title: s.title, directory: s.directory, input: inp });
        } catch {
          /* одна сессия не загрузилась — остальным верим */
        }
      }
      rows.sort((a, b) => b.input - a.input);
      return rows;
    },
    [api]
  );

  /** агрегаты дня: v2 stats-эндпоинт */
  const loadDay = useCallback(
    async (from: number, to: number) => {
      const id = ++request.current;
      setLoading(true);
      setError(null);
      setDayTotals(null);
      setChatRows(null);
      try {
        const st: any = await api.sessionStats(from, to);
        if (id !== request.current) return;
        setDayTotals({
          output: Number(st?.tokens?.output ?? 0) || 0,
          input: Number(st?.tokens?.input ?? 0) || 0,
          reasoning: Number(st?.tokens?.reasoning ?? 0) || 0,
          cacheRead: Number(st?.tokens?.cache?.read ?? 0) || 0,
          cost: Number(st?.cost ?? 0) || 0,
          prompts: Number(st?.prompts ?? 0) || 0,
        });
        const rows = await chatBreakdown(from, to);
        if (id === request.current) setChatRows(rows);
      } catch (e: any) {
        if (id === request.current) setError(e?.message ?? String(e));
      } finally {
        if (id === request.current) setLoading(false);
      }
    },
    [api, chatBreakdown]
  );

  /** неделя: 7 stats-вызовов по дню */
  const loadWeek = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    setWeek(null);
    try {
      const start = dayStartOf(Date.now()) - 6 * DAY_MS;
      const days: DayTotals[] = [];
      for (let i = 0; i < 7; i++) {
        if (id !== request.current) return;
        const from = start + i * DAY_MS;
        const to = from + DAY_MS;
        try {
          const st: any = await api.sessionStats(from, to);
          days.push({
            output: Number(st?.tokens?.output ?? 0) || 0,
            input: Number(st?.tokens?.input ?? 0) || 0,
            reasoning: Number(st?.tokens?.reasoning ?? 0) || 0,
            cacheRead: Number(st?.tokens?.cache?.read ?? 0) || 0,
            cost: Number(st?.cost ?? 0) || 0,
            prompts: Number(st?.prompts ?? 0) || 0,
          });
        } catch {
          days.push({ output: 0, input: 0, reasoning: 0, cacheRead: 0, cost: 0, prompts: 0 });
        }
      }
      if (id === request.current) setWeek(days);
    } catch (e: any) {
      if (id === request.current) setError(e?.message ?? String(e));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (seg === "day") loadDay(dayStart, dayEnd);
    else loadWeek();
  }, [seg, dayTs, loadDay, loadWeek, dayStart, dayEnd]);

  const openDay = (ts: number) => {
    setDayTs(ts);
    setSeg("day");
  };

  const inTotal = (d: DayTotals) => d.input + d.cacheRead;
  const maxWeek = week ? Math.max(1, ...week.map((d) => inTotal(d))) : 1;
  /** старт недели для строк (пересчитывается каждый рендер — не дрейфует за полночь) */
  const startWeek = dayStartOf(Date.now()) - 6 * DAY_MS;

  const maxChat = Math.max(1, chatRows?.[0]?.input ?? 0);
  const firstDay = dayStart <= todayStart - 365 * DAY_MS;
  const lastDay = dayStart >= todayStart;

  return (
    <View style={s.wrap}>
      <View style={s.header}>
        <Pressable accessibilityLabel="Назад" accessibilityRole="button" style={[s.icon, s.back]} onPress={onBack} android_ripple={{ color: colors.surface2, borderless: true }}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </Pressable>
        <Text style={s.title} accessibilityRole="header">Расходы</Text>
      </View>
      <View style={s.tabs}>
        {(["day", "week"] as const).map((x) => (
          <Pressable key={x} accessibilityRole="tab" accessibilityState={{ selected: seg === x }}
            style={[s.tab, seg === x && s.selected]} onPress={() => setSeg(x)} android_ripple={{ color: colors.surface2 }}>
            <Text style={[s.tabLabel, seg === x && s.accent]}>{x === "day" ? "День" : "Неделя"}</Text>
          </Pressable>
        ))}
      </View>
      <ScrollView key={`${seg}-${dayStart}`} contentContainerStyle={s.content}>
        {seg === "day" && (
          <View style={s.date}>
            <Pressable accessibilityRole="button" accessibilityLabel="Предыдущий день" style={s.icon} disabled={firstDay} onPress={() => setDayTs(dayStart - DAY_MS)}>
              <Ionicons name="chevron-back" size={22} color={firstDay ? colors.border : colors.text} />
            </Pressable>
            <Text style={s.dateLabel}>{dayLabel(dayTs)}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Следующий день" style={s.icon} disabled={lastDay} onPress={() => setDayTs(Math.min(dayStart + DAY_MS, todayStart))}>
              <Ionicons name="chevron-forward" size={22} color={lastDay ? colors.border : colors.text} />
            </Pressable>
          </View>
        )}
        {error ? (
          <View style={s.message}>
            <Text style={s.error}>{error}</Text>
            <Pressable style={s.retry} onPress={() => seg === "day" ? loadDay(dayStart, dayEnd) : loadWeek()}>
              <Text style={s.accent}>Повторить</Text>
            </Pressable>
          </View>
        ) : loading && !(seg === "day" ? dayTotals : week) ? (
          <ActivityIndicator color={colors.accent} style={s.message} />
        ) : seg === "day" ? dayTotals && (
          <>
            <View style={s.line}>
              <Text style={s.heading}>Входные токены</Text>
              <Text style={s.total}>{fmtFull(inTotal(dayTotals))}</Text>
            </View>
            <View style={s.split}>
              <View style={{ flex: dayTotals.input, backgroundColor: colors.accent }} />
              <View style={{ flex: dayTotals.cacheRead, backgroundColor: colors.textDim }} />
            </View>
            <View style={s.legend}>
              <Text style={s.accent}>Вход {fmtTok(dayTotals.input)}</Text>
              <Text style={s.dim}>Из кэша {fmtTok(dayTotals.cacheRead)}</Text>
            </View>
            {[
              ["Выходные токены", fmtTok(dayTotals.output)],
              ["Размышления", fmtTok(dayTotals.reasoning)],
              ["Запросы", fmtFull(dayTotals.prompts)],
              ["Стоимость", fmtCost(dayTotals.cost)],
            ].map(([label, value]) => value ? (
              <View key={label} style={s.line}>
                <Text style={s.dim}>{label}</Text>
                <Text style={s.count}>{value}</Text>
              </View>
            ) : null)}
            <Text style={s.section}>Входные токены по чатам</Text>
            {!chatRows ? <ActivityIndicator color={colors.accent} style={s.message} /> : !chatRows.length ? (
              <Text style={s.dim}>Нет данных по чатам за этот день.</Text>
            ) : chatRows.map((chat) => (
              <View key={chat.id} style={s.row}>
                <View style={s.line}>
                  <Text style={s.name} numberOfLines={1}>{chat.title || "Без названия"}</Text>
                  <Text style={s.count}>{fmtTok(chat.input)}</Text>
                </View>
                <Text style={s.path} numberOfLines={1} ellipsizeMode="middle">{chat.directory || "Путь не указан"}</Text>
                <UsageBar ratio={chat.input / maxChat} />
              </View>
            ))}
          </>
        ) : week && (
          <>
            <Text style={s.section}>Входные токены за 7 дней</Text>
            {week.map((day, i) => {
              const ts = startWeek + i * DAY_MS;
              return (
                <Pressable key={ts} style={s.row} accessibilityRole="button" onPress={() => openDay(ts)} android_ripple={{ color: colors.surface2 }}>
                  <View style={s.line}>
                    <Text style={[s.name, ts === todayStart && s.accent]}>{ts === todayStart ? "Сегодня" : dayShort(ts)}</Text>
                    <Text style={s.count}>{fmtTok(inTotal(day))}</Text>
                    <Ionicons name="chevron-forward" size={16} color={colors.textDim} />
                  </View>
                  <UsageBar ratio={inTotal(day) / maxWeek} />
                </Pressable>
              );
            })}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function UsageBar({ ratio }: { ratio: number }) {
  return (
    <View style={s.track}>
      <View style={{ width: `${ratio * 100}%`, minWidth: ratio > 0 ? 2 : 0, backgroundColor: colors.accent }} />
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg },
  header: { flexDirection: "row", alignItems: "center", minHeight: 64, paddingHorizontal: spacing.l, gap: spacing.s },
  icon: { width: 48, height: 48, justifyContent: "center", alignItems: "center" },
  back: { marginLeft: -12 },
  title: { flex: 1, fontSize: 24, fontWeight: "600", color: colors.text },
  tabs: { flexDirection: "row", borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { flex: 1, minHeight: 48, justifyContent: "center", alignItems: "center", borderBottomWidth: 2, borderBottomColor: colors.bg },
  selected: { borderBottomColor: colors.accent },
  tabLabel: { fontSize: 16, color: colors.textDim, fontWeight: "600" },
  content: { paddingHorizontal: spacing.l, paddingBottom: 40 },
  date: { flexDirection: "row", alignItems: "center", marginVertical: spacing.s },
  dateLabel: { flex: 1, textAlign: "center", color: colors.text, fontWeight: "500", fontSize: fontSize.l },
  message: { marginTop: spacing.xl, alignItems: "center" },
  error: { color: colors.danger, fontSize: fontSize.m },
  retry: { minHeight: 48, justifyContent: "center" },
  accent: { color: colors.accent },
  dim: { color: colors.textDim, fontSize: fontSize.m },
  line: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.s, minHeight: 28 },
  heading: { color: colors.text, fontSize: fontSize.l, fontWeight: "500", flexShrink: 1 },
  total: { color: colors.text, fontSize: 22, fontWeight: "600", fontVariant: ["tabular-nums"] },
  split: { flexDirection: "row", backgroundColor: colors.surface2, height: 10, borderRadius: 5, overflow: "hidden", marginVertical: spacing.m },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: spacing.s, justifyContent: "space-between", marginBottom: spacing.l },
  section: { color: colors.text, fontWeight: "600", fontSize: 18, marginTop: spacing.xl, marginBottom: spacing.s },
  row: { paddingVertical: spacing.m, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  name: { color: colors.text, fontSize: 16, flex: 1 },
  path: { fontSize: fontSize.s, color: colors.textDim },
  count: { color: colors.text, fontVariant: ["tabular-nums"], fontSize: fontSize.m, fontWeight: "500" },
  track: { flexDirection: "row", overflow: "hidden", height: 4, borderRadius: 2, backgroundColor: colors.surface2, marginTop: spacing.s },
});
