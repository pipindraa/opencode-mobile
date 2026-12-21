/** Обёртка над AsyncStorage — настройки подключения + фэйвориты моделей и чатов */
import AsyncStorageInternal from "@react-native-async-storage/async-storage";
import type { ServerKind } from "./api";

const PREFIX = "oc_remote.";

/** Пользовательская вкладка (папка) чатов: имя + id сессий, живёт на телефоне */
export interface ChatTab {
  id: string;
  name: string;
  ids: string[];
}

type SettingKey = "url" | "password" | "updateRepo";

export const AsyncStorage = {
  async get(key: SettingKey): Promise<string> {
    return (await AsyncStorageInternal.getItem(PREFIX + key)) ?? "";
  },
  async set(key: SettingKey, value: string): Promise<void> {
    await AsyncStorageInternal.setItem(PREFIX + key, value);
  },
  /** фэйвориты моделей: массив ключей "providerID/modelID" */
  async getFavorites(): Promise<string[]> {
    try {
      const raw = await AsyncStorageInternal.getItem(PREFIX + "favorites");
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((x: any) => typeof x === "string") : [];
    } catch {
      return [];
    }
  },
  async saveFavorites(keys: string[]): Promise<void> {
    await AsyncStorageInternal.setItem(PREFIX + "favorites", JSON.stringify(keys));
  },
  /** фэйвориты чатов — id сессий, живут только на телефоне */
  async getChatFavs(server: ServerKind): Promise<string[]> {
    try {
      const raw = await AsyncStorageInternal.getItem(PREFIX + "chatFavs." + server);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((x: any) => typeof x === "string") : [];
    } catch {
      return [];
    }
  },
  async saveChatFavs(server: ServerKind, ids: string[]): Promise<void> {
    await AsyncStorageInternal.setItem(PREFIX + "chatFavs." + server, JSON.stringify(ids));
  },
  /** непрочитанные сессии (закончилось, пока чат был закрыт) — для синих точек */
  async getUnread(server: ServerKind): Promise<string[]> {
    try {
      const raw = await AsyncStorageInternal.getItem(PREFIX + "unread." + server);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((x: any) => typeof x === "string") : [];
    } catch {
      return [];
    }
  },
  async saveUnread(server: ServerKind, ids: string[]): Promise<void> {
    await AsyncStorageInternal.setItem(PREFIX + "unread." + server, JSON.stringify(ids));
  },
  /** черновик сообщения: текст на сессию, живёт на телефоне (выход из чата, рестарт приложения) */
  async getDraft(server: ServerKind, sessionID: string): Promise<string> {
    try {
      return (await AsyncStorageInternal.getItem(PREFIX + "draft." + server + "." + sessionID)) ?? "";
    } catch {
      return "";
    }
  },
  async saveDraft(server: ServerKind, sessionID: string, text: string): Promise<void> {
    const key = PREFIX + "draft." + server + "." + sessionID;
    try {
      if (text.trim().length > 0) await AsyncStorageInternal.setItem(key, text);
      else await AsyncStorageInternal.removeItem(key);
    } catch {
      /* черновик не критичен */
    }
  },
  /** все черновики сервера: { sessionID: текст } — для превью «Черновик: …» в списке чатов */
  async getDrafts(server: ServerKind): Promise<Record<string, string>> {
    try {
      const prefix = PREFIX + "draft." + server + ".";
      const keys = (await AsyncStorageInternal.getAllKeys()).filter((k) => k.startsWith(prefix));
      if (keys.length === 0) return {};
      const pairs = await AsyncStorageInternal.multiGet(keys);
      const out: Record<string, string> = {};
      for (const [k, v] of pairs) {
        if (v && v.trim()) out[k.slice(prefix.length)] = v;
      }
      return out;
    } catch {
      return {};
    }
  },
  /** пользовательские вкладки чатов (имя + состав); порядок = порядок вкладок */
  async getChatTabs(server: ServerKind): Promise<ChatTab[]> {
    try {
      const raw = await AsyncStorageInternal.getItem(PREFIX + "chatTabs." + server);
      const arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((x: any) => x && typeof x.id === "string" && typeof x.name === "string")
        .map((x: any) => ({
          id: x.id,
          name: x.name,
          ids: Array.isArray(x.ids) ? x.ids.filter((k: any) => typeof k === "string") : [],
        }));
    } catch {
      return [];
    }
  },
  async saveChatTabs(server: ServerKind, tabs: ChatTab[]): Promise<void> {
    try {
      await AsyncStorageInternal.setItem(PREFIX + "chatTabs." + server, JSON.stringify(tabs));
    } catch {
      /* вкладки не критичны */
    }
  },
  /** быстрые фразы: чипы над полем ввода */
  async getQuickPhrases(): Promise<string[]> {
    try {
      const raw = await AsyncStorageInternal.getItem(PREFIX + "quickPhrases");
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim()) : [];
    } catch {
      return [];
    }
  },
  async saveQuickPhrases(phrases: string[]): Promise<void> {
    await AsyncStorageInternal.setItem(PREFIX + "quickPhrases", JSON.stringify(phrases));
  },
};
