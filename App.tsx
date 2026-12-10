import React, { useEffect, useRef, useState } from "react";
import { StatusBar } from "expo-status-bar";
import { Platform, StatusBar as RNStatusBar, AppState, View } from "react-native";
import { AsyncStorage } from "./src/store";
import { OpenCodeApi, basicAuthHeader } from "./src/api";
import { events, BusEvent } from "./src/events";
import { initNotifications, notify, onTapped } from "./src/notifications";
import SetupScreen from "./src/screens/SetupScreen";
import HomeScreen from "./src/screens/HomeScreen";
import ChatScreen from "./src/screens/ChatScreen";
import StatsScreen from "./src/screens/StatsScreen";
import { monitor } from "./src/monitor";
import { colors } from "./src/theme";

type Screen = "setup" | "home" | "chat" | "stats";

const DEFAULT_URL = "http://100.125.84.47:4097";

export default function App() {
  const [screen, setScreen] = useState<Screen | null>(null); // null = грузимся
  const [api, setApi] = useState<OpenCodeApi | null>(null); // сервер OpenCode
  const [currentSession, setCurrentSession] = useState<{ id: string; directory: string } | null>(null);
  const [saved, setSaved] = useState<{ url: string; password: string }>({
    url: "",
    password: "",
  });
  // — статусы сессий для кружков на списке (сервер OpenCode, из SSE-потока) —
  const [unread, setUnread] = useState<Set<string>>(new Set()); // синяя точка: закончилось, пока чат был закрыт
  const unreadRef = useRef<Set<string>>(new Set()); // источник истины (без сайд-эффектов в updater'ах)
  const [errors, setErrors] = useState<Set<string>>(new Set()); // красная точка: была ошибка
  const [titles, setTitles] = useState<Record<string, string>>({}); // свежие имена из session.renamed
  const curSessionRef = useRef<string | null>(null); // id открытого чата (null — на списке)
  // — связь: пингуем сервер, список/чат показывают индикатор и ресинкаются —
  const [conn, setConn] = useState<boolean>(true);

  const applyUnread = (next: Set<string>) => {
    unreadRef.current = next;
    setUnread(next);
    AsyncStorage.saveUnread("opencode", [...next]);
  };

  useEffect(() => {
    (async () => {
      const url = await AsyncStorage.get("url");
      const password = await AsyncStorage.get("password");
      if (url && password) {
        setSaved({ url, password });
        setApi(new OpenCodeApi({ baseURL: url, password }));
        setScreen("home");
      } else {
        setScreen("setup");
      }
    })();
  }, []);

  // живой поток событий OpenCode (SSE)
  useEffect(() => {
    if (!api) return;
    events.start(api.base, basicAuthHeader(api.cfg.password));
    return () => events.stop();
  }, [api]);

  // синие точки: восстановили сохранённые «непрочитанные» при старте
  useEffect(() => {
    if (!api) return;
    AsyncStorage.getUnread("opencode").then((ids) => {
      const s = new Set(ids);
      unreadRef.current = s;
      setUnread(s);
    });
  }, [api]);

  /** отметить сессию прочитанной (открыли чат / тап по уведомлению) */
  const markRead = (sid: string) => {
    if (!unreadRef.current.has(sid)) {
      setErrors((prev) => (prev.has(sid) ? new Set([...prev].filter((x) => x !== sid)) : prev));
      return;
    }
    const next = new Set(unreadRef.current);
    next.delete(sid);
    applyUnread(next);
    setErrors((prev) => (prev.has(sid) ? new Set([...prev].filter((x) => x !== sid)) : prev));
  };

  /**
   * Де-дуп уведомлений: сервер может прислать завершение дважды за один ран
   * (session.execution.succeeded + session.idle), ошибку — тоже (execution.failed
   * + session.error). В течение 5с на сессию (и тип) баннер только один;
   * два реальных рана подряд (финиш >5с спустя) оба простучат.
   */
  const lastNotifyAt = useRef<Record<string, number>>({});
  const notifyOnce = (key: string): boolean => {
    const now = Date.now();
    if (now - (lastNotifyAt.current[key] ?? 0) < 5_000) return false;
    lastNotifyAt.current[key] = now;
    return true;
  };

  // глобальные события → кружки на списке + уведомления.
  // «Чат открыт» (curSessionRef) — там изменения и так видны, баннерами не шумим.
  useEffect(() => {
    if (!api) return;
    const off = events.subscribe((e: BusEvent) => {
      const sid = (e as { sessionID?: string }).sessionID;
      if (!sid) return;
      const chatOpen = curSessionRef.current === sid;
      switch (e.kind) {
        case "renamed":
          setTitles((prev) => (prev[sid] === e.title ? prev : { ...prev, [sid]: e.title }));
          break;
        case "finished":
          if (e.outcome === "success" && !chatOpen) {
            const next = new Set(unreadRef.current);
            next.add(sid);
            applyUnread(next);
            // название для строки уведомления — догоняем с сервера (best effort);
            // succeeded+idle приходят парой — баннер только с первого
            if (notifyOnce("done:" + sid)) {
              api.sessionInfo(sid)
                .then((s) => notify("✅ Готово", (s?.title ? String(s.title) : "чат") + " — агент закончил", { sessionID: sid }))
                .catch(() => notify("✅ Готово", "агент закончил работу", { sessionID: sid }));
            }
          }
          break;
        case "error":
          setErrors((prev) => {
            const next = new Set(prev);
            next.add(sid);
            return next;
          });
          if (!chatOpen && notifyOnce("err:" + sid)) {
            const body = (e.message ?? "ошибка").slice(0, 140);
            api.sessionInfo(sid)
              .then((s) => notify("⛔ Ошибка", (s?.title ? String(s.title) + " — " : "") + body, { sessionID: sid }))
              .catch(() => notify("⛔ Ошибка", body, { sessionID: sid }));
          }
          break;
        case "permission":
          // агент ждёт разрешения — уведомление важно всегда (пользователь мог уйти в другое приложение)
          const r = e.request;
          const res = r.resources && r.resources[0] ? " " + r.resources[0].slice(0, 80) : "";
          if (notifyOnce("perm:" + r.id)) {
            api.sessionInfo(sid)
              .then((s) => notify("✋ Нужно разрешение", (s?.title ? String(s.title) + " — " : "") + r.action + res, { sessionID: sid }))
              .catch(() => notify("✋ Нужно разрешение", r.action + res, { sessionID: sid }));
          }
          break;
        default:
          break;
      }
    });
    return () => {
      off();
    };
  }, [api]);

  // уведомления включаем один раз при появлении сервера OpenCode
  useEffect(() => {
    if (!api) return;
    initNotifications();
  }, [api]);

  // пинг связи: каждые 15с спрашиваем сервер, жив ли (лёгкий info-эндпоинт)
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (!api) return;
      let ok = false;
      try {
        await api.info();
        ok = true;
      } catch {
        ok = false;
      }
      if (alive) setConn((prev) => (prev === ok ? prev : ok));
    };
    tick();
    const t = setInterval(tick, 15000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [api]);

  // передний/фоновый план: нативному монитору (впереди баннеры шлёт сам JS, не дублировать)
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const sub = AppState.addEventListener("change", (st) => monitor.setForeground(st === "active"));
    monitor.setForeground(true);
    return () => sub.remove();
  }, []);

  // тап по уведомлению → открыть сессию (hot + cold start)
  useEffect(() => {
    if (!api) return;
    return onTapped((data) => {
      const sid = data.sessionID;
      if (!sid) return;
      (async () => {
        const s = await api.sessionInfo(sid).catch(() => null);
        curSessionRef.current = sid;
        setCurrentSession({ id: sid, directory: s?.directory ? String(s.directory) : "" });
        setScreen("chat");
        markRead(sid);
      })();
    });
  }, [api]);

  if (screen === null) return null;

  const saveAndUse = (url: string, password: string) => {
    AsyncStorage.set("url", url);
    AsyncStorage.set("password", password);
    setSaved({ url, password });
    setApi(new OpenCodeApi({ baseURL: url, password }));
    setScreen("home");
  };

  if (!api) {
    // первый запуск — настроек ещё нет, назад нет куда идти
    return (
      <Root>
        <SetupScreen initialURL={DEFAULT_URL} initialPassword="" onSave={saveAndUse} />
      </Root>
    );
  }

  if (screen === "setup") {
    // открыт через ⚙ — назад к списку сессий, форма со спасёнными значениями
    return (
      <Root>
        <SetupScreen
          initialURL={saved.url || DEFAULT_URL}
          initialPassword={saved.password}
          onSave={saveAndUse}
          onCancel={() => setScreen("home")}
        />
      </Root>
    );
  }

  // открыть чат: запоминаем «какой открыт» (события не должны дублировать баннерами) и снимаем точки
  const openChat = (sessionID: string, directory: string) => {
    curSessionRef.current = sessionID;
    setCurrentSession({ id: sessionID, directory });
    setScreen("chat");
    markRead(sessionID);
  };
  const closeChat = () => {
    curSessionRef.current = null;
    setCurrentSession(null);
    setScreen("home");
  };

  return (
    <Root>
      {screen === "chat" && currentSession ? (
        <ChatScreen
          api={api}
          sessionID={currentSession.id}
          directory={currentSession.directory}
          onBack={closeChat}
          conn={conn}
        />
      ) : screen === "stats" ? (
        <StatsScreen api={api} onBack={() => setScreen("home")} />
      ) : (
        <View style={{ flex: 1 }}>
          <HomeScreen
            api={api}
            conn={conn}
            unread={unread}
            errors={errors}
            titles={titles}
            onOpen={(sessionID, directory) => openChat(sessionID, directory)}
            onSettings={() => setScreen("setup")}
            onOpenStats={() => setScreen("stats")}
          />
        </View>
      )}
    </Root>
  );
}

function Root({ children }: { children: React.ReactNode }) {
  // приложение рисуется edge-to-edge (на телефоне header уходил под часы и инпут под
  // навбар), поэтому сами отступаем от системных панелей
  const top = Platform.OS === "android" ? RNStatusBar.currentHeight ?? 0 : 44;
  return (
    <>
      <StatusBar style="light" />
      <View style={{ flex: 1, backgroundColor: colors.bg, paddingTop: top, paddingBottom: Platform.OS === "android" ? 24 : 0 }}>
        {children}
      </View>
    </>
  );
}
