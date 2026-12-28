import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  FlatList,
  ScrollView,
  ActivityIndicator,
  RefreshControl,
  Modal,
  TextInput,
  Linking,
  Alert,
  PanResponder,
  Animated,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { OpenCodeApi } from "../api";
import { AsyncStorage, ChatTab } from "../store";
import ReorderList from "../components/ReorderList";
import { colors, spacing, fontSize } from "../theme";
import { Ionicons } from "@expo/vector-icons";

/** ID RustDesk на ноутбуке (меняется только при переустановке клиента) */
const RUSTDESK_ID = "28440006";

type IconName = React.ComponentProps<typeof Ionicons>["name"];

type Filter = "all" | "active" | "closed" | "archived";

interface Props {
  api: OpenCodeApi;
  /** сервер на связи? false — показываем индикатор (пинг из App) */
  conn?: boolean;
  onOpen: (sessionID: string, directory: string) => void;
  /** настройки подключения */
  onSettings?: () => void;
  /** экран «Расходы» (статистика токенов) */
  onOpenStats?: () => void;
  /** синие точки: закончилось, пока чат был закрыт (сервер OpenCode, из SSE) */
  unread?: Set<string>;
  /** красные точки: была ошибка */
  errors?: Set<string>;
  /** свежие названия из session.renamed (пока поллинг не обновило) */
  titles?: Record<string, string>;
}

interface SessionItem {
  id: string;
  title: string;
  directory: string;
  active: boolean;
  timeCreated: number;
  timeUpdated: number;
}

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return "Сегодня";
  if (diff === 1) return "Вчера";
  return d.toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

function timeLabel(ts: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

/** «когда последний раз писали/отвечали»: сегодня — время, вчера — «вчера ЧЧ:ММ», дальше дата + время */
function whenLabel(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const dayOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((dayOf(now) - dayOf(d)) / 86400000);
  const hm = timeLabel(ts);
  if (diff === 0) return hm;
  if (diff === 1) return "вчера " + hm;
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = d
    .toLocaleDateString("ru-RU", sameYear ? { day: "numeric", month: "short" } : { day: "2-digit", month: "2-digit", year: "2-digit" })
    .replace(/\.$/, "");
  return `${date}, ${hm}`;
}

/** время последней активности в сессии (сообщения/ответы), иначе создания */
function lastTs(it: { timeCreated: number; timeUpdated: number }): number {
  return it.timeUpdated || it.timeCreated;
}

/** «1 чат / 2 чата / 5 чатов» */
function pluralChats(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return "чат";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "чата";
  return "чатов";
}

/** состояние окна «Добавить чаты» (пополнение вкладки, как «Добавить треки» в плеере) */
interface TabPicker {
  /** id вкладки, куда добавляем; "" — вкладок ещё нет */
  targetId: string;
  /** выбранные чаты */
  selected: string[];
  search: string;
  /** показать строку создания новой вкладки */
  showNew: boolean;
  newName: string;
  /** раскрыт список «Куда» */
  targetOpen: boolean;
  status: { text: string; ok: boolean } | null;
}

/** максимальная длина названия вкладки */
const MAX_TAB_NAME = 16;

/** начало черновика одной строкой — для превью в списке */
function draftPreview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 120 ? oneLine.slice(0, 120) + "…" : oneLine;
}

/**
 * Карточка с свайпом влево: слева… нет, справа (куда ушла карточка)
 * открывается фоновое действие «В архив» / «Вернуть». Долгий тап по карточке
 * — меню (переименовать/архив/удалить). Тап по открытой карточке — закрыть свайп.
 */
interface SwipeAction {
  label: string;
  icon: IconName;
  color: string;
}

const ACTION_W = 120;
const SWIPE_THRESH = 60;

function SwipeRow({
  apiRef,
  action,
  onAction,
  children,
}: {
  apiRef: React.MutableRefObject<{ open: () => boolean; close: () => void } | null>;
  action: SwipeAction;
  onAction: () => void;
  children: React.ReactNode;
}) {
  const openRef = useRef(false);
  const offRef = useRef(0);
  const dx = useRef(new Animated.Value(0)).current;

  const close = useCallback(() => {
    openRef.current = false;
    offRef.current = 0;
    Animated.spring(dx, { toValue: 0, useNativeDriver: true }).start();
  }, [dx]);

  useEffect(() => {
    apiRef.current = { open: () => openRef.current, close };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, close]);

  const pan = useMemo(
    () =>
      PanResponder.create({
        // горизонтальный жест побеждает вертикальный скролл списка
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dy) < 30 && Math.abs(g.dx) > 8,
        onPanResponderMove: (_e, g) => {
          const base = openRef.current ? -ACTION_W : 0;
          const v = Math.max(-ACTION_W, Math.min(0, base + g.dx));
          offRef.current = v;
          dx.setValue(v);
        },
        onPanResponderRelease: (_e, g) => {
          if (offRef.current < -SWIPE_THRESH || g.dx < -SWIPE_THRESH || g.vx < -0.5) {
            openRef.current = true;
            offRef.current = -ACTION_W;
            Animated.spring(dx, { toValue: -ACTION_W, useNativeDriver: true }).start();
            onAction();
          } else {
            close();
          }
        },
      }),
    [close, dx, onAction]
  );

  return (
    <View>
      {/* фоновое действие: за карточкой, справа (туда уходит карточка при свайпе влево) */}
      <Pressable
        style={{
          position: "absolute",
          right: spacing.l,
          top: 0,
          bottom: 0,
          width: ACTION_W,
          backgroundColor: action.color,
          borderRadius: 12,
          justifyContent: "center",
          alignItems: "center",
        }}
        onPress={() => {
          close();
          onAction();
        }}
      >
        <Ionicons name={action.icon} size={20} color="#fff" />
        <Text style={{ color: "#fff", fontSize: 12, fontWeight: "600", marginTop: 2 }}>{action.label}</Text>
      </Pressable>
      {/* карточка поверх: сдвигается влево, открывая действие */}
      <Animated.View style={{ transform: [{ translateX: dx }] }} {...pan.panHandlers}>
        {children}
      </Animated.View>
    </View>
  );
}

function SessionRow({
  it,
  title,
  status,
  isFav,
  draft,
  swipeAction,
  onOpen,
  onLongPress,
  onFav,
  onAction,
  handleProps,
}: {
  it: SessionItem;
  title: string;
  status: React.ReactNode;
  isFav: boolean;
  /** черновик сообщения — как в ТГ: «Черновик: начало текста» вместо папки */
  draft?: string;
  swipeAction: SwipeAction | null;
  onOpen: () => void;
  onLongPress?: () => void;
  onFav: () => void;
  onAction: () => void;
  /** пропсы ручки перетаскивания (из ReorderList) — только для избранного */
  handleProps?: any;
}) {
  const swipeApi = useRef<{ open: () => boolean; close: () => void } | null>(null);
  const card = (
    <Pressable
      style={[s.card, { flexDirection: "row", alignItems: "center" }]}
      onPress={() => {
        // открыт свайп — первый тап закрывает его, не уводит в чат
        if (swipeApi.current?.open()) {
          swipeApi.current.close();
          return;
        }
        onOpen();
      }}
      onLongPress={onLongPress}
    >
      {handleProps && (
        <View
          {...handleProps}
          style={{
            width: 44,
            alignSelf: "stretch",
            marginLeft: -spacing.s,
            marginRight: spacing.xs,
            alignItems: "center",
            justifyContent: "center",
          }}
          accessibilityLabel="Перетащить"
        >
          <Ionicons name="reorder-three" size={22} color={colors.textDim} />
        </View>
      )}
      {status}
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs }}>
          <Text style={[s.cardTitle, { flex: 1 }]} numberOfLines={1}>
            {title}
          </Text>
          <Text style={s.timeTxt} numberOfLines={1}>{whenLabel(lastTs(it))}</Text>
        </View>
        {draft && draft.trim() ? (
          <Text style={s.draftLine} numberOfLines={1}>
            <Text style={s.draftLabel}>Черновик: </Text>
            {draftPreview(draft)}
          </Text>
        ) : null}
        <Text style={s.cardDir} numberOfLines={1}>
          {it.directory || "(нет пути)"}
        </Text>
      </View>
      <Pressable hitSlop={10} style={{ paddingLeft: spacing.m }} onPress={onFav}>
        <Ionicons name={isFav ? "star" : "star-outline"} size={22} color={isFav ? "#f5b73e" : colors.textDim} />
      </Pressable>
    </Pressable>
  );
  if (!swipeAction) return card;
  return (
    <SwipeRow apiRef={swipeApi} action={swipeAction} onAction={onAction}>
      {card}
    </SwipeRow>
  );
}

export default function HomeScreen({ api, conn, onOpen, onSettings, onOpenStats, unread, errors, titles }: Props) {
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [projects, setProjects] = useState<{ directory: string; title: string }[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [activeCount, setActiveCount] = useState(0);
  const [favs, setFavs] = useState<string[]>([]);
  const hasFav = (id: string) => favs.includes(id);
  /** поиск по названию и папке */
  const [q, setQ] = useState("");
  /** фильтр списка: все / активные / закрытые / архив */
  const [filter, setFilter] = useState<Filter>("all");
  /** «только что закончилось» по поллингу (страховка, если SSE что-то пропустил) */
  const [justDone, setJustDone] = useState<Set<string>>(new Set());
  const prevActiveRef = useRef<Set<string> | null>(null);
  // — меню карточки (долгий тап): переименовать / архив / удалить —
  const [menuFor, setMenuFor] = useState<SessionItem | null>(null);
  const [renaming, setRenaming] = useState<SessionItem | null>(null);
  const [renameText, setRenameText] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  // — пользовательские вкладки чатов (папки) + черновики для превью —
  const [tabs, setTabs] = useState<ChatTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null); // null = «Все»
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // редактирование вкладки (долгий тап по вкладке): переименовать/удалить/добавить чаты
  const [tabEditing, setTabEditing] = useState<ChatTab | null>(null);
  const [tabEditName, setTabEditName] = useState("");
  const [tabPosition, setTabPosition] = useState(0);
  const editTab = (tab: ChatTab) => {
    setTabPosition(tabs.indexOf(tab));
    setTabEditName(tab.name);
    setTabEditing(tab);
  };
  // быстрое меню «Добавить во вкладку» из меню чата (как «Добавить в плейлист» в плеере):
  // список вкладок с галочками, тап сразу добавляет/убирает, меню остаётся открытым
  const [quickFor, setQuickFor] = useState<SessionItem | null>(null);
  const [quickStatus, setQuickStatus] = useState<{ text: string; ok: boolean } | null>(null);
  const [quickNew, setQuickNew] = useState(false);
  const [quickNewName, setQuickNewName] = useState("");
  // окно «Добавить чаты»: несколько чатов сразу в одну вкладку
  const [picker, setPicker] = useState<TabPicker | null>(null);
  const pickerCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isUnread = (id: string) => (unread?.has(id) ?? false) || justDone.has(id);

  // статус кружок карточки: работает (спиннер) > ошибка (красная) > непрочитано (синяя)
  const statusFor = (it: SessionItem) =>
    it.active ? (
      <ActivityIndicator size="small" color={colors.accent} style={s.statusDot} />
    ) : errors?.has(it.id) ? (
      <View style={[s.statusDot, { backgroundColor: colors.danger }]} />
    ) : isUnread(it.id) ? (
      <View style={[s.statusDot, { backgroundColor: colors.accent }]} />
    ) : null;

  const filtered = useMemo(() => {
    let list = sessions;
    if (activeTab) {
      const tab = tabs.find((t) => t.id === activeTab);
      if (tab) {
        const inTab = new Set(tab.ids);
        list = list.filter((x) => inTab.has(x.id));
      }
    }
    if (filter === "active") list = list.filter((x) => x.active);
    else if (filter === "closed") list = list.filter((x) => !x.active);
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((x) => (x.title + " " + x.directory).toLowerCase().includes(needle));
    return list;
  }, [sessions, q, filter, activeTab, tabs]);

  // избранное в текущей выборке — секция сверху; ПОРЯДОК = порядок массива favs
  // (именно его меняет перетаскивание), показываем только то, что попало в выборку
  const favById = new Map(filtered.map((it) => [it.id, it]));
  const favsList = favs
    .map((id) => favById.get(id))
    .filter((it): it is SessionItem => it !== undefined);

  // избранное чатов — живёт только на телефоне;
  // ПОРЯДОК массива = порядок секции «Избранное» (перетаскивание ручкой)
  useEffect(() => {
    (async () => {
      const ids = await AsyncStorage.getChatFavs("opencode").catch(() => [] as string[]);
      // дедупликация (ручной JSON / старая версия могли дать повторы)
      setFavs([...new Set(ids)]);
    })();
  }, []);

  // вкладки чатов — при старте; если активная вкладка исчезла — назад на «Все»
  useEffect(() => {
    (async () => {
      const list = await AsyncStorage.getChatTabs("opencode").catch(() => [] as ChatTab[]);
      setTabs(list);
    })();
  }, []);

  const saveTabs = (next: ChatTab[]) => {
    setTabs(next);
    AsyncStorage.saveChatTabs("opencode", next).catch(() => {});
  };

  const tabNameTaken = (name: string, exceptId?: string) =>
    tabs.some((t) => t.id !== exceptId && t.name.trim().toLowerCase() === name.trim().toLowerCase());

  /** создать вкладку (сразу с чатами, если переданы) */
  const addTab = (name: string, ids: string[] = []): ChatTab => {
    const tab: ChatTab = {
      id: "t" + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36),
      name,
      ids,
    };
    saveTabs([...tabs, tab]);
    return tab;
  };

  const toggleInTab = (tabId: string, sessionId: string) => {
    const next = tabs.map((t) =>
      t.id === tabId
        ? { ...t, ids: t.ids.includes(sessionId) ? t.ids.filter((x) => x !== sessionId) : [...t.ids, sessionId] }
        : t
    );
    saveTabs(next);
  };

  // Имя и позиция — один черновик. «Отмена» не меняет порядок.
  const saveTabEdit = () => {
    if (!tabEditing) return;
    const from = tabs.findIndex((t) => t.id === tabEditing.id);
    const name = tabEditName.trim();
    if (from < 0 || !name) return;
    if (name !== tabEditing.name && name.length > MAX_TAB_NAME) {
      Alert.alert("Слишком длинное название", `Оставь не больше ${MAX_TAB_NAME} символов.`);
      return;
    }
    if (tabNameTaken(name, tabEditing.id)) {
      Alert.alert("Такая вкладка уже есть", "Придумай другое название.");
      return;
    }
    const next = [...tabs];
    const [moved] = next.splice(from, 1);
    next.splice(tabPosition, 0, { ...moved, name });
    saveTabs(next);
    setTabEditing(null);
  };

  const deleteTab = (tab: ChatTab) => {
    Alert.alert("Удалить вкладку?", `«${tab.name}» будет удалена. Чаты и их история останутся.`, [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: () => {
          saveTabs(tabs.filter((t) => t.id !== tab.id));
          if (activeTab === tab.id) setActiveTab(null);
          setTabEditing(null);
        },
      },
    ]);
  };

  // — быстрое меню «Добавить во вкладку» (как «Добавить в плейлист» в плеере) —
  const openQuickFor = (it: SessionItem) => {
    setMenuFor(null);
    setQuickStatus(null);
    setQuickNew(false);
    setQuickNewName("");
    setQuickFor(it);
  };

  const quickToggle = (tab: ChatTab) => {
    if (!quickFor) return;
    const member = tab.ids.includes(quickFor.id);
    toggleInTab(tab.id, quickFor.id);
    setQuickStatus({
      text: member ? `Убрано из «${tab.name}»` : `Добавлено в «${tab.name}»`,
      ok: true,
    });
  };

  const quickCreate = () => {
    if (!quickFor) return;
    const name = quickNewName.trim();
    if (!name) return;
    if (name.length > MAX_TAB_NAME) {
      setQuickStatus({ text: `Название — не больше ${MAX_TAB_NAME} символов`, ok: false });
      return;
    }
    if (tabNameTaken(name)) {
      setQuickStatus({ text: `Вкладка «${name}» уже есть`, ok: false });
      return;
    }
    addTab(name, [quickFor.id]);
    setQuickNew(false);
    setQuickNewName("");
    setQuickStatus({ text: `Вкладка «${name}» создана`, ok: true });
  };

  // — окно «Добавить чаты»: несколько чатов сразу в одну вкладку —
  const openPicker = (opts: { targetId?: string; selected?: string[]; newTab?: boolean } = {}) => {
    if (pickerCloseTimer.current) {
      clearTimeout(pickerCloseTimer.current);
      pickerCloseTimer.current = null;
    }
    setQuickFor(null);
    setTabEditing(null);
    setMenuFor(null);
    const preferred = opts.targetId || activeTab || null;
    const targetId = tabs.find((t) => t.id === preferred)?.id ?? tabs[0]?.id ?? "";
    const targetTab = tabs.find((t) => t.id === targetId);
    const selected = (opts.selected ?? []).filter((id) => !(targetTab?.ids.includes(id) ?? false));
    setPicker({
      targetId,
      selected,
      search: "",
      showNew: !!opts.newTab || tabs.length === 0,
      newName: "",
      targetOpen: false,
      status: null,
    });
  };

  const closePicker = () => {
    if (pickerCloseTimer.current) {
      clearTimeout(pickerCloseTimer.current);
      pickerCloseTimer.current = null;
    }
    setPicker(null);
  };

  const pickerSwitchTarget = (tabId: string) => {
    setPicker((p) => {
      if (!p) return p;
      const tab = tabs.find((t) => t.id === tabId);
      const inTab = new Set(tab?.ids ?? []);
      return {
        ...p,
        targetId: tabId,
        targetOpen: false,
        selected: p.selected.filter((id) => !inTab.has(id)),
        status: null,
      };
    });
  };

  const pickerCreateTab = () => {
    if (!picker) return;
    const name = picker.newName.trim();
    if (!name) return;
    if (name.length > MAX_TAB_NAME) {
      setPicker({ ...picker, status: { text: `Название — не больше ${MAX_TAB_NAME} символов`, ok: false } });
      return;
    }
    if (tabNameTaken(name)) {
      setPicker({ ...picker, status: { text: `Вкладка «${name}» уже есть`, ok: false } });
      return;
    }
    const tab = addTab(name);
    // новая вкладка сразу становится целью — остаётся отметить чаты
    setPicker({
      ...picker,
      targetId: tab.id,
      showNew: false,
      newName: "",
      targetOpen: false,
      status: { text: `Вкладка «${name}» создана`, ok: true },
    });
  };

  const pickerToggle = (id: string) => {
    setPicker((p) => {
      if (!p) return p;
      const has = p.selected.includes(id);
      return {
        ...p,
        selected: has ? p.selected.filter((x) => x !== id) : [...p.selected, id],
        status: null,
      };
    });
  };

  const pickerAdd = () => {
    if (!picker) return;
    const target = tabs.find((t) => t.id === picker.targetId);
    if (!target) return;
    const sel = picker.selected.filter((id) => !target.ids.includes(id));
    if (sel.length === 0) {
      setPicker({ ...picker, status: { text: "Выбери хотя бы один чат", ok: false } });
      return;
    }
    const next = tabs.map((t) => (t.id === target.id ? { ...t, ids: [...t.ids, ...sel] } : t));
    saveTabs(next);
    setPicker({
      ...picker,
      selected: [],
      status: { text: `Готово: добавлено ${sel.length} ${pluralChats(sel.length)} в «${target.name}»`, ok: true },
    });
    pickerCloseTimer.current = setTimeout(() => {
      pickerCloseTimer.current = null;
      setPicker(null);
    }, 1000);
  };

  useEffect(
    () => () => {
      if (pickerCloseTimer.current) clearTimeout(pickerCloseTimer.current);
    },
    []
  );

  const toggleFav = async (id: string) => {
    const next = favs.includes(id) ? favs.filter((x) => x !== id) : [...favs, id];
    setFavs(next);
    try {
      await AsyncStorage.saveChatFavs("opencode", next);
    } catch {
      /* ignore */
    }
  };

  /** новый порядок секции «Избранное» (ReorderList на отпускании).
      Показанные могут быть ПОДМНОЖЕСТВОМ (фильтр/поиск): скрытые держим
      на своих местах, показанные ставим в новый относительный порядок */
  const onFavsReorder = (shownIds: string[]) => {
    const shownSet = new Set(shownIds);
    let i = 0;
    const next = favs.map((k) => (shownSet.has(k) ? shownIds[i++] : k));
    setFavs(next);
    AsyncStorage.saveChatFavs("opencode", next).catch(() => {});
  };

  const openRustDesk = () => {
    Linking.openURL(`rustdesk://connection/new/${RUSTDESK_ID}`).catch(() => {
      // RustDesk не установлен на телефоне — откроем страницу релиза APK
      Linking.openURL("https://github.com/rustdesk/rustdesk/releases");
    });
  };

  const load = useCallback(async () => {
    setError(null);
    try {
      const archived = filter === "archived";
      const [s, activeIDs, perms, dr] = await Promise.all([
        api.sessions(archived),
        api.sessionsActive().catch(() => [] as string[]),
        api.pendingPermissions().catch(() => [] as any[]),
        AsyncStorage.getDrafts("opencode").catch(() => ({}) as Record<string, string>),
      ]);
      setDrafts(dr);
      const activeSet = new Set(activeIDs);
      // смена active → finished: отмечаем «только что закончилось» (синяя точка)
      if (prevActiveRef.current && !archived) {
        for (const id of prevActiveRef.current) {
          if (!activeSet.has(id)) setJustDone((prev) => new Set(prev).add(id));
        }
      }
      if (!archived) prevActiveRef.current = activeSet;
      const list: SessionItem[] = s.map((x) => ({
        ...x,
        active: activeSet.has(x.id),
      }));
      if (archived) {
        // в архиве свежие (по дате последнего изменения) сверху
        list.sort((a, b) => lastTs(b) - lastTs(a));
      } else {
        // сначала активные, дальше по свежести (последняя активность)
        list.sort((a, b) => {
          if (a.active !== b.active) return a.active ? -1 : 1;
          return lastTs(b) - lastTs(a);
        });
      }
      setSessions(list);
      setActiveCount(perms.length);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [api, filter]);

  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  const openCreate = async () => {
    setCreating(true);
    setProjectsLoading(true);
    try {
      const list = await api.projects();
      setProjects(list);
    } catch {
      setProjects([]);
    } finally {
      setProjectsLoading(false);
    }
  };

  const createIn = async (directory: string) => {
    setCreating(false);
    setLoading(true);
    try {
      const s = await api.createSession(directory);
      const id = s?.id;
      if (id) onOpen(String(id), directory);
      else load();
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setLoading(false);
    }
  };

  // ————— действия карточки (только сервер OpenCode — у форка их нет) —————

  const toggleArchive = async (it: SessionItem, archived: boolean) => {
    setBusyAction(true);
    try {
      await api.setArchived(it.id, archived);
      await load();
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusyAction(false);
    }
  };

  const doRename = async () => {
    if (!renaming) return;
    const t = renameText.trim();
    if (!t) return;
    setBusyAction(true);
    try {
      await api.renameSession(renaming.id, t);
      setRenaming(null);
      await load();
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusyAction(false);
    }
  };

  const askDelete = (it: SessionItem) => {
    Alert.alert("Удалить сессию?", `«${it.title}» и вся её история будут удалены. Вернуть не получится.`, [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: async () => {
          setMenuFor(null);
          setBusyAction(true);
          try {
            await api.deleteSession(it.id);
            await load();
          } catch (e: any) {
            setError(e?.message ?? String(e));
          } finally {
            setBusyAction(false);
          }
        },
      },
    ]);
  };

  const swipeAction: SwipeAction | null =
    filter === "archived"
      ? { label: "Вернуть", icon: "archive-outline", color: colors.accentDark }
      : { label: "В архив", icon: "archive-outline", color: colors.danger };

  // — перетаскивание избранного: скролл-контейнер, автоскролл у краёв —
  const listRef = useRef<any>(null);
  const listWrapRef = useRef<any>(null);
  const scrollInfo = useRef({ y: 0, height: 0, top: 0 });
  const [draggingFav, setDraggingFav] = useState(false);

  /** верхнюю границу списка (pageY) измеряем перед драгом — для автоскролла */
  const measureListTop = () => {
    listWrapRef.current?.measureInWindow((_x: number, y: number, _w: number, h: number) => {
      scrollInfo.current.top = y;
      if (h > 0) scrollInfo.current.height = h;
    });
  };

  return (
    <View style={s.wrap}>
      <View style={s.header}>
        <Text style={s.title}>Сессии OpenCode</Text>
        <View style={s.headerBtns}>
          {conn === false && (
            <View style={[s.badge, { borderColor: colors.danger }]}>
              <Ionicons name="cloud-offline-outline" size={14} color={colors.danger} />
              <Text style={[s.badgeText, { color: colors.danger }]}>нет связи</Text>
            </View>
          )}
          {activeCount > 0 && (
            <View style={[s.badge, { borderColor: colors.warn }]}>
              <Ionicons name="alert-circle-outline" size={14} color={colors.warn} />
              <Text style={[s.badgeText, { color: colors.warn }]}>{activeCount}</Text>
            </View>
          )}
          {onOpenStats && (
            <Pressable style={s.iconBtn} onPress={onOpenStats}>
              <Ionicons name="stats-chart-outline" size={20} color={colors.text} />
            </Pressable>
          )}
          <Pressable style={s.iconBtn} onPress={openRustDesk}>
            <Ionicons name="desktop-outline" size={22} color={colors.text} />
          </Pressable>
          <Pressable style={s.iconBtn} onPress={openCreate}>
            <Ionicons name="add" size={24} color={colors.text} />
          </Pressable>
          {onSettings && (
            <Pressable style={s.iconBtn} onPress={onSettings}>
              <Ionicons name="settings-outline" size={22} color={colors.text} />
            </Pressable>
          )}
        </View>
      </View>

      {/* вкладки чатов: «Все» + пользовательские (долгий тап — переименовать/удалить) + «+» */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={s.tabsScroll}
        contentContainerStyle={s.tabsRow}
      >
        <Pressable style={[s.tabChip, activeTab === null && s.tabChipOn]} onPress={() => setActiveTab(null)}>
          <Text style={[s.tabText, activeTab === null && s.tabTextOn]}>Все</Text>
        </Pressable>
        {tabs.map((t) => {
          const on = activeTab === t.id;
          return (
            <View key={t.id} style={[s.tabChip, s.tabChipSplit, on && s.tabChipOn]}>
              <Pressable
                style={s.tabChipMain}
                onPress={() => setActiveTab(t.id)}
                onLongPress={() => editTab(t)}
                accessibilityLabel={`${t.name}, ${t.ids.length} ${pluralChats(t.ids.length)}`}
                accessibilityHint="Удерживайте для изменения названия и порядка"
              >
                <Text style={[s.tabText, on && s.tabTextOn, { flexShrink: 1 }]} numberOfLines={1}>{t.name}</Text>
                <Text style={[s.tabCount, on && s.tabCountOn]}> · {t.ids.length}</Text>
              </Pressable>
              {on && (
                <Pressable
                  style={s.tabChipAdd}
                  hitSlop={6}
                  onPress={() => openPicker({ targetId: t.id })}
                  onLongPress={() => editTab(t)}
                  accessibilityLabel={`Добавить чаты во вкладку «${t.name}»`}
                >
                  <Ionicons name="add" size={17} color="#fff" />
                </Pressable>
              )}
            </View>
          );
        })}
        <Pressable style={[s.tabChip, s.tabAdd]} onPress={() => openPicker({ newTab: true })}>
          <Ionicons name="add" size={18} color={colors.textDim} />
        </Pressable>
      </ScrollView>

      {error && (
        <Pressable onPress={load} style={s.errRow}>
          <Ionicons name="alert-circle-outline" size={15} color={colors.danger} />
          <Text style={s.err}>{error} (нажми — повторит)</Text>
        </Pressable>
      )}

      {/* фильтр: Все / Активные / Закрытые / Архив */}
      <View style={s.filterRow}>
        {(
          [
            ["all", "Все"],
            ["active", "Активные"],
            ["closed", "Закрытые"],
            ["archived", "Архив"],
          ] as [Filter, string][]
        ).map(([f, label]) => (
          <Pressable key={f} style={[s.filterChip, filter === f && s.filterChipOn]} onPress={() => setFilter(f)}>
            <Text style={[s.filterText, filter === f && s.filterTextOn]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      {/* поиск по названию и папке сессии */}
      <View style={s.searchWrap}>
        <Ionicons name="search-outline" size={16} color={colors.textDim} />
        <TextInput
          style={s.searchInput}
          value={q}
          onChangeText={setQ}
          placeholder="Поиск по сессиям…"
          placeholderTextColor={colors.textDim}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {q.length > 0 && (
          <Pressable hitSlop={10} onPress={() => setQ("")}>
            <Ionicons name="close" size={15} color={colors.textDim} />
          </Pressable>
        )}
      </View>

      {loading && sessions.length === 0 ? (
        <ActivityIndicator color={colors.accent} style={{ marginTop: spacing.xl }} />
      ) : (
        <View ref={listWrapRef} style={{ flex: 1 }}>
        // ОДИН скроллер (FlatList): избранное — в шапке. Вложенные скроллы
        // (ScrollView + FlatList) ломают жесты и виртуализацию.
        <FlatList
          ref={listRef}
          data={(() => {
            const rows: ({ kind: "h"; key: string; label: string } | { kind: "s"; key: string; item: SessionItem })[] = [];
            let last = "";
            for (const it of filtered) {
              if (hasFav(it.id)) continue;
              const label = dayLabel(lastTs(it));
              if (label !== last) {
                last = label;
                rows.push({ kind: "h", key: "h_" + label, label });
              }
              rows.push({ kind: "s", key: it.id || String(rows.length), item: it });
            }
            return rows;
          })()}
          scrollEnabled={!draggingFav}
          onScroll={(e) => {
            scrollInfo.current.y = e.nativeEvent.contentOffset.y;
            scrollInfo.current.height = e.nativeEvent.layoutMeasurement.height;
          }}
          scrollEventThrottle={16}
          onLayout={(e) => {
            scrollInfo.current.height = e.nativeEvent.layout.height;
          }}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={colors.accent} />
          }
          contentContainerStyle={{ paddingBottom: spacing.xl }}
          ItemSeparatorComponent={() => <View style={{ height: spacing.s }} />}
          ListHeaderComponent={
            favsList.length > 0 ? (
              <View>
                <View style={s.favHdrRow}>
                  <Ionicons name="star" size={13} color="#f5b73e" />
                  <Text style={s.dayHdr}>Избранное</Text>
                </View>
                <ReorderList
                  items={favsList}
                  keyOf={(it) => it.id}
                  onReorder={(its) => onFavsReorder(its.map((i) => i.id))}
                  gap={spacing.s}
                  getScrollInfo={() => scrollInfo.current}
                  onDragChange={(d) => {
                    if (d) measureListTop();
                    setDraggingFav(d);
                  }}
                  scrollTo={(y) => listRef.current?.scrollToOffset({ offset: y, animated: false })}
                  renderItem={(it, ctx) => (
                    <SessionRow
                      it={it}
                      title={titles?.[it.id] ?? it.title}
                      status={statusFor(it)}
                      isFav
                      draft={drafts[it.id]}
                      swipeAction={swipeAction}
                      handleProps={ctx.handleProps}
                      onOpen={() => {
                        setJustDone((prev) => (prev.has(it.id) ? new Set([...prev].filter((x) => x !== it.id)) : prev));
                        onOpen(it.id, it.directory);
                      }}
                      onLongPress={() => setMenuFor(it)}
                      onFav={() => toggleFav(it.id)}
                      onAction={() => toggleArchive(it, filter !== "archived")}
                    />
                  )}
                />
              </View>
            ) : undefined
          }
          renderItem={({ item }) => {
            if (item.kind === "h") {
              return <Text style={s.dayHdr}>{item.label}</Text>;
            }
            const it = item.item;
            return (
              <SessionRow
                it={it}
                title={titles?.[it.id] ?? it.title}
                status={statusFor(it)}
                isFav={hasFav(it.id)}
                draft={drafts[it.id]}
                swipeAction={swipeAction}
                onOpen={() => {
                  setJustDone((prev) => (prev.has(it.id) ? new Set([...prev].filter((x) => x !== it.id)) : prev));
                  onOpen(it.id, it.directory);
                }}
                onLongPress={() => setMenuFor(it)}
                onFav={() => toggleFav(it.id)}
                onAction={() => toggleArchive(it, filter !== "archived")}
              />
            );
          }}
          ListEmptyComponent={
            activeTab && !(tabs.find((t) => t.id === activeTab)?.ids.length) ? (
              <View style={s.emptyBox}>
                <Ionicons name="albums-outline" size={34} color={colors.textDim} />
                <Text style={[s.empty, s.emptyInBox]}>Во вкладке пока нет чатов</Text>
                <Pressable
                  style={s.emptyAddBtn}
                  onPress={() => {
                    const tab = tabs.find((t) => t.id === activeTab);
                    if (tab) openPicker({ targetId: tab.id });
                  }}
                >
                  <Ionicons name="add" size={19} color="#fff" />
                  <Text style={s.emptyAddBtnText}>Добавить чаты</Text>
                </Pressable>
                <Text style={s.emptyHint}>Или долгий тап по чату → «Во вкладку…»</Text>
              </View>
            ) : (
              <Text style={s.empty}>
                {favsList.length > 0
                  ? "Все чаты в избранном."
                  : filter === "archived"
                  ? "Архив пуст. Свайпни карточку влево — сессия уйдёт сюда."
                  : "Сессий пока нет. Нажми «+» вверху, чтобы создать.\n\nСессии, созданные в TUI на ноуте, тоже появятся здесь после обновления."}
              </Text>
            )
          }
        />
        </View>
      )}

      {/* меню карточки: долгий тап (переименовать / архив / удалить) */}
      <Modal visible={menuFor !== null} transparent animationType="fade" onRequestClose={() => setMenuFor(null)}>
        <Pressable style={s.overlay} onPress={() => setMenuFor(null)}>
          <View style={s.modal}>
            <Text style={s.title} numberOfLines={2}>{menuFor ? (titles?.[menuFor.id] ?? menuFor.title) : ""}</Text>
            {menuFor && (
              <>
                <Pressable
                  style={s.menuRow}
                  onPress={() => {
                    const it = menuFor;
                    setMenuFor(null);
                    setRenameText(titles?.[it.id] ?? it.title);
                    setRenaming(it);
                  }}
                >
                  <View style={s.menuRowIcon}>
                    <Ionicons name="pencil-outline" size={17} color={colors.text} />
                    <Text style={s.menuRowText}>Переименовать</Text>
                  </View>
                </Pressable>
                <Pressable
                  style={s.menuRow}
                  onPress={() => {
                    const it = menuFor;
                    openQuickFor(it);
                  }}
                >
                  <View style={s.menuRowIcon}>
                    <Ionicons name="albums-outline" size={17} color={colors.text} />
                    <Text style={s.menuRowText}>Во вкладку…</Text>
                  </View>
                </Pressable>
                <Pressable
                  style={s.menuRow}
                  disabled={busyAction}
                  onPress={() => {
                    const it = menuFor;
                    setMenuFor(null);
                    toggleArchive(it, filter !== "archived");
                  }}
                >
                  <View style={s.menuRowIcon}>
                    <Ionicons name="archive-outline" size={17} color={colors.text} />
                    <Text style={s.menuRowText}>{filter === "archived" ? "Вернуть из архива" : "В архив"}</Text>
                  </View>
                </Pressable>
                <Pressable
                  style={s.menuRow}
                  disabled={busyAction}
                  onPress={() => {
                    const it = menuFor;
                    askDelete(it);
                  }}
                >
                  <View style={s.menuRowIcon}>
                    <Ionicons name="trash-outline" size={17} color={colors.danger} />
                    <Text style={[s.menuRowText, { color: colors.danger }]}>Удалить</Text>
                  </View>
                </Pressable>
              </>
            )}
            <Pressable style={[s.btn, s.btnGhost]} onPress={() => setMenuFor(null)}>
              <Text style={[s.btnText, { color: colors.text }]}>Отмена</Text>
            </Pressable>
          </View>
        </Pressable>
      </Modal>

      {/* переименование */}
      <Modal visible={renaming !== null} transparent animationType="slide" onRequestClose={() => setRenaming(null)}>
        <KeyboardAvoidingView style={s.overlay} behavior={Platform.OS === "ios" ? "padding" : "height"}>
          <View style={s.modal}>
            <Text style={[s.title, { flex: 0, marginBottom: spacing.s }]}>Новое название</Text>
            <TextInput
              style={[s.newInput, { fontSize: fontSize.m, paddingVertical: 10 }]}
              value={renameText}
              onChangeText={setRenameText}
              placeholder="название сессии"
              placeholderTextColor={colors.textDim}
              autoCapitalize="sentences"
              autoFocus
            />
            <Pressable style={s.btn} onPress={doRename} disabled={busyAction || !renameText.trim()}>
              {busyAction ? <ActivityIndicator color="#fff" /> : <Text style={s.btnText}>Сохранить</Text>}
            </Pressable>
            <Pressable style={[s.btn, s.btnGhost]} onPress={() => setRenaming(null)}>
              <Text style={[s.btnText, { color: colors.text }]}>Отмена</Text>
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={creating} transparent animationType="slide">
        <View style={s.overlay}>
          <View style={s.modal}>
            <Text style={s.title}>Новая сессия в папке…</Text>
            {projectsLoading ? (
              <ActivityIndicator color={colors.accent} />
            ) : (
              <>
                <FlatList
                  data={projects}
                  keyExtractor={(item) => item.directory}
                  style={{ maxHeight: 300 }}
                  ItemSeparatorComponent={() => <View style={{ height: spacing.s }} />}
                  renderItem={({ item }) => (
                    <Pressable style={s.card} onPress={() => createIn(item.directory)}>
                      <Text style={s.cardTitle}>{item.title}</Text>
                      <Text style={s.cardDir} numberOfLines={1}>{item.directory}</Text>
                    </Pressable>
                  )}
                  ListEmptyComponent={<Text style={s.empty}>Проектов не найдено — создай их в TUI</Text>}
                />
                <Text style={s.cardDir}>
                  Список папок берётся из проектов, открытых в OpenCode на ноуте.
                </Text>
              </>
            )}
            <Pressable style={[s.btn, s.btnRow]} onPress={() => setCreating(false)}>
              <Text style={s.btnText}>Отмена</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* редактирование вкладки (долгий тап по вкладке) */}
      <Modal visible={tabEditing !== null} transparent animationType="slide" onRequestClose={() => setTabEditing(null)}>
        <KeyboardAvoidingView style={s.overlay} behavior={Platform.OS === "ios" ? "padding" : "height"}>
          <View style={s.modal}>
            <ScrollView style={{ flexGrow: 0 }} keyboardShouldPersistTaps="handled">
            <Text style={[s.title, { flex: 0, marginBottom: spacing.s }]}>Вкладка</Text>
            {tabEditing && (
              <Text style={[s.cardDir, { marginBottom: spacing.s }]}>
                {tabEditing.ids.length} {pluralChats(tabEditing.ids.length)} во вкладке
              </Text>
            )}
            <TextInput
              style={[s.newInput, { fontSize: fontSize.m, paddingVertical: 10 }]}
              maxLength={MAX_TAB_NAME}
              value={tabEditName}
              onChangeText={setTabEditName}
              placeholder="название вкладки"
              placeholderTextColor={colors.textDim}
              autoCapitalize="sentences"
            />
            <Text style={s.cardDir}>Название: {tabEditName.length}/{MAX_TAB_NAME}</Text>
            {tabs.length > 1 && (
              <View style={s.moveRow}>
                <Pressable style={[s.moveBtn, tabPosition === 0 && s.moveBtnOff]}
                  disabled={tabPosition === 0} onPress={() => setTabPosition(tabPosition - 1)}>
                  <Ionicons name="arrow-back" size={18} color={colors.text} />
                  <Text style={s.moveBtnText}>Влево</Text>
                </Pressable>
                <Text style={s.moveBtnText} accessibilityLiveRegion="polite">{tabPosition + 1} из {tabs.length}</Text>
                <Pressable style={[s.moveBtn, tabPosition === tabs.length - 1 && s.moveBtnOff]}
                  disabled={tabPosition === tabs.length - 1} onPress={() => setTabPosition(tabPosition + 1)}>
                  <Text style={s.moveBtnText}>Вправо</Text>
                  <Ionicons name="arrow-forward" size={18} color={colors.text} />
                </Pressable>
              </View>
            )}
            <Pressable style={[s.btn, { marginTop: spacing.m }]} onPress={saveTabEdit} disabled={!tabEditName.trim()}>
              <Text style={s.btnText}>Сохранить</Text>
            </Pressable>
            <Pressable
              style={[s.btn, { marginTop: spacing.m, backgroundColor: colors.accentDark }]}
              onPress={() => tabEditing && openPicker({ targetId: tabEditing.id })}
            >
              <Text style={s.btnText}>＋ Добавить чаты…</Text>
            </Pressable>
            <Pressable
              style={[s.btn, { marginTop: spacing.m, backgroundColor: colors.danger }]}
              onPress={() => tabEditing && deleteTab(tabEditing)}
            >
              <Text style={s.btnText}>Удалить вкладку</Text>
            </Pressable>
            <Pressable style={[s.btn, s.btnGhost]} onPress={() => setTabEditing(null)}>
              <Text style={[s.btnText, { color: colors.text }]}>Отмена</Text>
            </Pressable>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* «Во вкладку…»: быстрое меню, как «Добавить в плейлист» в плеере.
          Тап по вкладке сразу добавляет/убирает чат, меню остаётся открытым. */}
      <Modal visible={quickFor !== null} transparent animationType="slide" onRequestClose={() => setQuickFor(null)}>
        <KeyboardAvoidingView style={s.overlay} behavior={Platform.OS === "ios" ? "padding" : "height"}>
          {quickFor && (
            <View style={s.quickCard}>
              <View style={s.sheetHead}>
                <View style={{ flex: 1 }}>
                  <Text style={s.eyebrow}>ДОБАВИТЬ ВО ВКЛАДКУ</Text>
                  <Text style={s.sheetTitle} numberOfLines={1}>
                    {titles?.[quickFor.id] ?? quickFor.title}
                  </Text>
                </View>
                <Pressable style={s.sheetClose} hitSlop={10} onPress={() => setQuickFor(null)}>
                  <Ionicons name="close" size={22} color={colors.textDim} />
                </Pressable>
              </View>
              <ScrollView style={{ maxHeight: 300, flexGrow: 0, flexShrink: 1 }} keyboardShouldPersistTaps="handled">
                {tabs.length === 0 && <Text style={s.quickEmpty}>Вкладок пока нет — создай первую ниже.</Text>}
                {tabs.map((t) => {
                  const on = t.ids.includes(quickFor.id);
                  return (
                    <Pressable key={t.id} style={s.quickRow} onPress={() => quickToggle(t)}>
                      <Ionicons
                        name={on ? "checkmark-circle" : "ellipse-outline"}
                        size={22}
                        color={on ? colors.accent : colors.textDim}
                      />
                      <Text style={[s.quickRowName, on && { color: "#a9c0ff" }]} numberOfLines={1}>
                        {t.name}
                      </Text>
                      <Text style={s.quickRowCount}>{t.ids.length}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              {quickStatus && (
                <Text style={[s.sheetStatus, { color: quickStatus.ok ? colors.ok : colors.danger }]}>
                  {quickStatus.text}
                </Text>
              )}
              {quickNew && (
                <View style={s.newRow}>
                  <TextInput
                    style={[s.newInput, { flex: 1 }]}
                    maxLength={MAX_TAB_NAME}
                    value={quickNewName}
                    onChangeText={setQuickNewName}
                    placeholder="Название вкладки"
                    placeholderTextColor={colors.textDim}
                    autoCapitalize="sentences"
                    autoFocus
                  />
                  <Pressable
                    style={[s.newBtn, !quickNewName.trim() && { opacity: 0.5 }]}
                    onPress={quickCreate}
                    disabled={!quickNewName.trim()}
                  >
                    <Text style={s.newBtnText}>Создать</Text>
                  </Pressable>
                </View>
              )}
              <View style={s.quickFoot}>
                <Pressable
                  hitSlop={10}
                  onPress={() => {
                    setQuickNew(!quickNew);
                    setQuickStatus(null);
                  }}
                >
                  <Text style={s.textBtnText}>{quickNew ? "Скрыть поле" : "＋ Новая вкладка"}</Text>
                </Pressable>
                <Pressable
                  hitSlop={10}
                  onPress={() => openPicker({ selected: [quickFor.id], targetId: activeTab ?? undefined })}
                >
                  <Text style={s.textBtnText}>Выбрать несколько…</Text>
                </Pressable>
              </View>
            </View>
          )}
        </KeyboardAvoidingView>
      </Modal>

      {/* «Добавить чаты»: пополнение вкладки, как «Добавить треки» в плеере */}
      <Modal visible={picker !== null} transparent animationType="slide" onRequestClose={closePicker}>
        <KeyboardAvoidingView style={s.overlay} behavior={Platform.OS === "ios" ? "padding" : "height"}>
          {picker &&
            (() => {
              const targetTab = tabs.find((t) => t.id === picker.targetId) ?? null;
              const needle = picker.search.trim().toLowerCase();
              const cands = needle
                ? sessions.filter((it) =>
                    ((titles?.[it.id] ?? it.title) + " " + it.directory).toLowerCase().includes(needle)
                  )
                : sessions;
              // выбранные — наверх, остальное в порядке списка (активные и свежие сверху)
              const sorted = [...cands].sort(
                (a, b) => Number(picker.selected.includes(b.id)) - Number(picker.selected.includes(a.id))
              );
              return (
                <View style={[s.modal, s.pickCard]}>
                  <View style={s.sheetHead}>
                    <View style={{ flex: 1 }}>
                      <Text style={s.eyebrow}>ПОПОЛНЕНИЕ ВКЛАДКИ</Text>
                      <Text style={s.sheetTitle}>Добавить чаты</Text>
                    </View>
                    <Pressable style={s.sheetClose} hitSlop={10} onPress={closePicker}>
                      <Ionicons name="close" size={22} color={colors.textDim} />
                    </Pressable>
                  </View>
                  <ScrollView style={s.pickBody} keyboardShouldPersistTaps="handled">
                  <Text style={s.sheetText}>
                    {targetTab
                      ? `Отметь чаты, которые попадут во вкладку «${targetTab.name}».`
                      : "Вкладок пока нет — создай первую, затем отметь чаты."}
                  </Text>

                  <Text style={s.fieldLabel}>Куда</Text>
                  <Pressable
                    style={[s.targetBtn, picker.targetOpen && { borderColor: colors.accent }]}
                    onPress={() => setPicker({ ...picker, targetOpen: !picker.targetOpen })}
                  >
                    <View style={s.targetDot}>
                      <Text style={s.targetDotText}>
                        {(targetTab ? targetTab.name.trim().charAt(0) : "?").toUpperCase() || "?"}
                      </Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.targetName, !targetTab && { color: colors.textDim }]} numberOfLines={1}>
                        {targetTab ? targetTab.name : tabs.length ? "Выбери вкладку" : "Вкладок пока нет"}
                      </Text>
                      <Text style={s.targetMeta} numberOfLines={1}>
                        {targetTab
                          ? `${targetTab.ids.length} ${pluralChats(targetTab.ids.length)} · без копий`
                          : "Создай вкладку ниже"}
                      </Text>
                    </View>
                    <Ionicons
                      name={picker.targetOpen ? "chevron-up" : "chevron-down"}
                      size={18}
                      color={colors.textDim}
                    />
                  </Pressable>
                  {picker.targetOpen && (
                    <View style={s.targetList}>
                      {tabs.map((t) => {
                        const on = t.id === picker.targetId;
                        return (
                          <Pressable
                            key={t.id}
                            style={[s.targetRow, on && s.targetRowOn]}
                            onPress={() => pickerSwitchTarget(t.id)}
                          >
                            <View style={s.targetRowArt}>
                              <Text style={s.targetDotText}>
                                {(t.name.trim().charAt(0) || "?").toUpperCase()}
                              </Text>
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={s.pickTitle} numberOfLines={1}>
                                {t.name}
                              </Text>
                              <Text style={s.targetMeta}>
                                {t.ids.length} {pluralChats(t.ids.length)}
                              </Text>
                            </View>
                            {on && <Ionicons name="checkmark" size={17} color={colors.accent} />}
                          </Pressable>
                        );
                      })}
                    </View>
                  )}

                  {!picker.targetOpen && (
                    <>
                      <View style={s.pickSearchWrap}>
                        <Ionicons name="search-outline" size={16} color={colors.textDim} />
                        <TextInput
                          style={s.pickSearchInput}
                          value={picker.search}
                          onChangeText={(v) => setPicker({ ...picker, search: v })}
                          placeholder="Найти чат по названию или папке"
                          placeholderTextColor={colors.textDim}
                          autoCapitalize="none"
                          autoCorrect={false}
                        />
                        {picker.search.length > 0 && (
                          <Pressable hitSlop={10} onPress={() => setPicker({ ...picker, search: "" })}>
                            <Ionicons name="close" size={15} color={colors.textDim} />
                          </Pressable>
                        )}
                      </View>

                      {!picker.showNew && (
                        <Pressable
                          style={s.pickNewLink}
                          onPress={() => setPicker({ ...picker, showNew: true, targetOpen: false, newName: "", status: null })}
                        >
                          <Ionicons name="add-circle-outline" size={18} color={colors.accent} />
                          <Text style={s.pickNewLinkText}>Создать новую вкладку</Text>
                        </Pressable>
                      )}
                      {picker.showNew && (
                        <View style={s.newRow}>
                          <TextInput
                            style={[s.newInput, { flex: 1 }]}
                            maxLength={MAX_TAB_NAME}
                            onSubmitEditing={pickerCreateTab}
                            value={picker.newName}
                            onChangeText={(v) => setPicker({ ...picker, newName: v })}
                            placeholder="Название новой вкладки"
                            placeholderTextColor={colors.textDim}
                            autoCapitalize="sentences"
                            autoFocus
                          />
                          <Pressable
                            style={[s.newBtn, !picker.newName.trim() && { opacity: 0.5 }]}
                            onPress={pickerCreateTab}
                            disabled={!picker.newName.trim()}
                          >
                            <Text style={s.newBtnText}>Создать</Text>
                          </Pressable>
                        </View>
                      )}

                      {targetTab ? (
                        <>
                          <View style={s.pickSummary}>
                            <Text style={s.pickSummaryText}>
                              {picker.selected.length
                                ? `Выбрано: ${picker.selected.length}`
                                : "Ничего не выбрано"}
                            </Text>
                            {picker.selected.length > 0 && (
                              <Pressable
                                hitSlop={10}
                                onPress={() => setPicker({ ...picker, selected: [], status: null })}
                              >
                                <Text style={s.pickClear}>Снять выбор</Text>
                              </Pressable>
                            )}
                          </View>
                          <View style={s.pickList}>
                            {sorted.map((it) => {
                              const locked = targetTab.ids.includes(it.id);
                              const on = picker.selected.includes(it.id);
                              const others = tabs
                                .filter((t) => t.id !== targetTab.id && t.ids.includes(it.id))
                                .map((t) => t.name);
                              return (
                                <Pressable
                                  key={it.id}
                                  style={[s.pickRow, on && s.pickRowOn, locked && { opacity: 0.5 }]}
                                  disabled={locked}
                                  onPress={() => pickerToggle(it.id)}
                                >
                                  <Ionicons
                                    name={locked ? "lock-closed-outline" : on ? "checkbox" : "square-outline"}
                                    size={19}
                                    color={on ? colors.accent : colors.textDim}
                                  />
                                  <View style={{ flex: 1 }}>
                                    <Text style={s.pickTitle} numberOfLines={1}>
                                      {titles?.[it.id] ?? it.title}
                                    </Text>
                                    <Text style={s.pickSub} numberOfLines={1}>
                                      {it.directory || "(нет пути)"}
                                    </Text>
                                  </View>
                                  <Text style={s.pickWhere} numberOfLines={1}>
                                    {locked
                                      ? "уже здесь"
                                      : others.length
                                      ? others.join(", ")
                                      : whenLabel(lastTs(it))}
                                  </Text>
                                </Pressable>
                              );
                            })}
                            {sorted.length === 0 && <Text style={s.quickEmpty}>Ничего не нашлось</Text>}
                          </View>
                        </>
                      ) : (
                        <Text style={[s.quickEmpty, { marginVertical: spacing.l }]}>
                          Вкладок пока нет — введи название и нажми «Создать».
                        </Text>
                      )}
                    </>
                  )}
                  </ScrollView>

                  {picker.status && (
                    <Text
                      style={[s.sheetStatus, { color: picker.status.ok ? colors.ok : colors.danger }]}
                    >
                      {picker.status.text}
                    </Text>
                  )}

                  <View style={s.pickActions}>
                    <View style={{ flexDirection: "row", gap: spacing.s, marginTop: spacing.xs }}>
                      <Pressable style={[s.secondaryBtn, { flex: 1 }]} onPress={closePicker}>
                        <Text style={s.secondaryBtnText}>Отмена</Text>
                      </Pressable>
                      <Pressable
                        style={[
                          s.primaryBtn,
                          { flex: 1.4 },
                          (picker.selected.length === 0 || !targetTab) && { opacity: 0.45 },
                        ]}
                        onPress={pickerAdd}
                        disabled={picker.selected.length === 0 || !targetTab}
                      >
                        <Text style={s.primaryBtnText}>
                          {picker.selected.length ? `Добавить (${picker.selected.length})` : "Добавить"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              );
            })()}
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg, paddingTop: spacing.xl },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.l,
    marginBottom: spacing.m,
  },
  title: { color: colors.text, fontSize: fontSize.xl, fontWeight: "700", flex: 1 },
  headerBtns: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: spacing.s,
    paddingVertical: spacing.xs,
  },
  badgeText: { fontSize: fontSize.s, fontWeight: "700" },
  iconBtn: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  tabsScroll: { flexGrow: 0, flexShrink: 0 },
  tabsRow: { gap: spacing.xs, paddingHorizontal: spacing.l, paddingBottom: spacing.s, alignItems: "center" },
  tabChip: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: spacing.m,
    paddingVertical: 7,
    maxWidth: 180,
  },
  tabChipOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  // вкладка-«пилюля»: имя + счётчик, у активной справа сегмент «＋» (добавить чаты)
  tabChipSplit: {
    paddingHorizontal: 0,
    paddingVertical: 0,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  tabChipMain: {
    flexDirection: "row", alignItems: "center", maxWidth: 144,
    paddingHorizontal: spacing.m, paddingVertical: 7, flexShrink: 1,
  },
  tabChipAdd: {
    alignSelf: "stretch",
    justifyContent: "center",
    paddingHorizontal: 12,
    minWidth: 44,
    backgroundColor: "rgba(255,255,255,0.22)",
    borderLeftWidth: 1,
    borderLeftColor: "rgba(255,255,255,0.3)",
  },
  tabAdd: { paddingHorizontal: 10 },
  tabText: { color: colors.textDim, fontSize: fontSize.s, fontWeight: "600" },
  tabTextOn: { color: "#fff", fontWeight: "700" },
  tabCount: { color: colors.textDim, fontSize: fontSize.s, fontWeight: "500" },
  tabCountOn: { color: "rgba(255,255,255,0.75)" },
  draftLine: { color: colors.text, fontSize: fontSize.s, marginTop: spacing.xs },
  draftLabel: { color: colors.danger, fontWeight: "700" },
  filterRow: {
    flexDirection: "row",
    gap: spacing.xs,
    paddingHorizontal: spacing.l,
    marginBottom: spacing.s,
  },
  filterChip: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: spacing.m,
    paddingVertical: 7,
  },
  filterChipOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  filterText: { color: colors.textDim, fontSize: fontSize.s, fontWeight: "600" },
  filterTextOn: { color: "#fff", fontWeight: "700" },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: spacing.l,
    marginBottom: spacing.m,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: spacing.m,
    gap: spacing.s,
  },
  searchInput: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.m,
    paddingVertical: 10,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginRight: spacing.s,
  },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: spacing.m,
    marginHorizontal: spacing.l,
  },
  cardTitle: { color: colors.text, fontSize: fontSize.m, fontWeight: "600" },
  cardDir: { color: colors.textDim, fontSize: fontSize.s, marginTop: spacing.xs },
  dayHdr: {
    color: colors.accent,
    fontSize: fontSize.s,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginHorizontal: spacing.l,
    marginTop: spacing.m,
    marginBottom: spacing.xs,
  },
  favHdrRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  timeTxt: { color: colors.textDim, fontSize: fontSize.s },
  empty: {
    color: colors.textDim,
    fontSize: fontSize.m,
    textAlign: "center",
    marginTop: spacing.xl * 2,
    marginHorizontal: spacing.xl,
  },
  errRow: { flexDirection: "row", alignItems: "flex-start", gap: 6, marginHorizontal: spacing.l, marginBottom: spacing.s },
  err: {
    color: colors.danger,
    fontSize: fontSize.s,
    flex: 1,
  },
  btn: {
    backgroundColor: colors.accent,
    borderRadius: 12,
    alignItems: "center",
    paddingVertical: 14,
  },
  btnRow: { marginTop: spacing.l },
  btnText: { color: "#fff", fontSize: fontSize.l, fontWeight: "600" },
  btnGhost: { backgroundColor: colors.surface2, marginTop: spacing.m },
  moveRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, marginTop: spacing.m },
  moveBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: colors.surface2,
    borderRadius: 12,
    paddingVertical: 12,
  },
  moveBtnOff: { opacity: 0.4 },
  moveBtnText: { color: "#fff", fontSize: fontSize.m, fontWeight: "600" },
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "flex-end",
  },
  modal: {
    backgroundColor: colors.bg,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: spacing.l,
    maxHeight: "85%",
  },
  menuRow: {
    backgroundColor: colors.surface2,
    borderRadius: 12,
    paddingHorizontal: spacing.m,
    paddingVertical: 14,
    marginBottom: spacing.xs,
  },
  menuRowIcon: { flexDirection: "row", alignItems: "center", gap: 10 },
  menuRowText: { color: colors.text, fontSize: fontSize.m, fontWeight: "600" },

  emptyBox: { alignItems: "center", marginTop: spacing.xl * 2, marginHorizontal: spacing.xl },
  emptyInBox: { marginTop: spacing.m, marginHorizontal: 0, marginBottom: 0 },
  emptyAddBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: colors.accent,
    borderRadius: 12,
    paddingHorizontal: spacing.l,
    paddingVertical: 12,
    marginTop: spacing.l,
  },
  emptyAddBtnText: { color: "#fff", fontSize: fontSize.m, fontWeight: "600" },
  emptyHint: { color: colors.textDim, fontSize: fontSize.s, marginTop: spacing.m, textAlign: "center" },

  quickCard: {
    backgroundColor: colors.bg,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: spacing.l,
    paddingBottom: spacing.xl,
    maxHeight: "80%",
  },
  quickEmpty: { color: colors.textDim, fontSize: fontSize.s, paddingVertical: spacing.m, textAlign: "center" },
  quickRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: spacing.s,
    paddingVertical: 12,
    borderRadius: 10,
  },
  quickRowName: { color: colors.text, fontSize: fontSize.m, fontWeight: "500", flex: 1 },
  quickRowCount: { color: colors.textDim, fontSize: fontSize.s },
  quickFoot: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    borderTopWidth: 1,
    borderTopColor: colors.border,
    marginTop: spacing.s,
    paddingTop: spacing.m,
  },
  textBtn: {},
  textBtnText: { color: colors.accent, fontSize: fontSize.s, fontWeight: "600" },

  pickCard: { maxHeight: "94%", paddingBottom: spacing.m },
  pickBody: { flexShrink: 1 },
  sheetHead: { flexDirection: "row", alignItems: "flex-start", gap: spacing.m, marginBottom: spacing.s },
  eyebrow: { color: "#9bb5ff", fontSize: 11, fontWeight: "700", letterSpacing: 1.2 },
  sheetTitle: { color: colors.text, fontSize: fontSize.xl, fontWeight: "700", marginTop: 2 },
  sheetClose: { padding: spacing.xs },
  sheetText: { color: colors.textDim, fontSize: fontSize.s, lineHeight: 19, marginBottom: spacing.m },
  fieldLabel: { color: colors.textDim, fontSize: fontSize.s, marginBottom: 5 },
  targetBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: spacing.s,
  },
  targetDot: {
    width: 34,
    height: 34,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accentDark,
  },
  targetDotText: { color: "#dfe7ff", fontSize: fontSize.m, fontWeight: "700" },
  targetName: { color: colors.text, fontSize: fontSize.m, fontWeight: "600" },
  targetMeta: { color: colors.textDim, fontSize: fontSize.s, marginTop: 1 },
  targetList: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 4,
    marginBottom: spacing.s,
  },
  targetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: spacing.s,
    paddingVertical: 7,
    borderRadius: 8,
  },
  targetRowOn: { backgroundColor: "rgba(79,140,255,0.12)" },
  targetRowArt: {
    width: 30,
    height: 30,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accentDark,
  },
  pickSearchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: spacing.m,
    marginBottom: spacing.s,
  },
  pickSearchInput: { flex: 1, color: colors.text, fontSize: fontSize.s, paddingVertical: 8 },
  pickNewLink: {
    flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start",
    minHeight: 44, paddingHorizontal: spacing.xs, marginBottom: spacing.s,
  },
  pickNewLinkText: { color: colors.accent, fontSize: fontSize.s, fontWeight: "600" },
  newRow: {
    flexDirection: "row",
    gap: spacing.s,
    alignItems: "center",
    marginBottom: spacing.s,
  },
  newInput: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.text,
    fontSize: fontSize.s,
  },
  newBtn: {
    backgroundColor: colors.accent,
    borderRadius: 8,
    paddingHorizontal: spacing.m,
    paddingVertical: 10,
  },
  newBtnText: { color: "#fff", fontSize: fontSize.s, fontWeight: "600" },
  pickSummary: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 6,
    minHeight: 20,
  },
  pickSummaryText: { color: colors.textDim, fontSize: fontSize.s },
  pickClear: { color: "#7fa8ff", fontSize: fontSize.s, fontWeight: "600" },
  pickList: {
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    backgroundColor: colors.surface,
    padding: 4,
    marginBottom: spacing.s,
  },
  pickRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: spacing.s,
    paddingVertical: 8,
    borderRadius: 9,
  },
  pickRowOn: { backgroundColor: "rgba(79,140,255,0.12)" },
  pickTitle: { color: colors.text, fontSize: fontSize.s, fontWeight: "500" },
  pickSub: { color: colors.textDim, fontSize: 11, marginTop: 1 },
  pickWhere: { color: colors.textDim, fontSize: 11, maxWidth: "32%", flexShrink: 0 },
  sheetStatus: { fontSize: fontSize.s, minHeight: 18, marginBottom: spacing.xs },
  pickActions: { marginTop: spacing.xs },
  secondaryBtn: {
    backgroundColor: colors.surface2,
    borderRadius: 9,
    paddingHorizontal: spacing.m,
    paddingVertical: 11,
    alignItems: "center",
  },
  secondaryBtnText: { color: "#dbe5ff", fontSize: fontSize.s, fontWeight: "600" },
  primaryBtn: {
    backgroundColor: colors.accent,
    borderRadius: 9,
    paddingHorizontal: spacing.m,
    paddingVertical: 11,
    alignItems: "center",
  },
  primaryBtnText: { color: "#fff", fontSize: fontSize.s, fontWeight: "700" },
});
