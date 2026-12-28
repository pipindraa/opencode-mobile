import React, { useEffect, useRef, useState } from "react";
import { Animated, Pressable, ScrollView, StyleSheet, Text, Vibration, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { ChatTab } from "../store";
import { colors } from "../theme";

type Props = {
  tabs: ChatTab[];
  active: string | null;
  select: (id: string | null) => void;
  edit: (tab: ChatTab) => void;
  add: (id?: string) => void;
  save: (tabs: ChatTab[]) => void;
};

type Touch = {
  from: number; to: number; start: number; finger: number; y: number; scroll: number;
  held: boolean; moved: boolean;
};

export default function ChatTabs({ tabs, active, select, edit, add, save }: Props) {
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const viewport = useRef({ offset: 0, width: 0, content: 0 }).current;
  const boxes = useRef(new Map<string, { x: number; width: number }>()).current;
  const offsets = useRef(new Map<string, Animated.Value>()).current;
  const touch = useRef<Touch | null>(null);
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frame = useRef<number | undefined>(undefined);
  const [lifted, setLifted] = useState<number | null>(null);

  function clearTimers() {
    clearTimeout(hold.current);
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }
  useEffect(() => () => clearTimers(), []);
  useEffect(() => {
    for (const id of offsets.keys()) if (!tabs.some(t => t.id === id)) {
      offsets.delete(id);
      boxes.delete(id);
    }
  }, [tabs]);

  function reorder(from: number, to: number) {
    if (to === from || to < 0 || to >= tabs.length) return;
    const next = [...tabs];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  }

  function finish(commit: boolean) {
    clearTimers();
    const g = touch.current;
    touch.current = null;
    setLifted(null);
    if (!g) return;
    if (g.held) offsets.forEach(v => v.setValue(0));
    if (!commit) return;
    if (!g.held) select(tabs[g.from].id);
    else if (!g.moved) edit(tabs[g.from]);
    else reorder(g.from, g.to);
  }

  // До отпускания не меняем layout: сдвигаем соседей на ширину взятой вкладки.
  function draw(g: Touch) {
    const id = tabs[g.from].id;
    const box = boxes.get(id);
    if (!box) return;
    const dx = g.finger - g.start + viewport.offset - g.scroll;
    offsets.get(id)?.setValue(dx);
    let to = g.from;
    tabs.forEach((t, i) => {
      const b = boxes.get(t.id);
      if (!b) return;
      const mid = b.x + b.width / 2;
      if (i < g.from && box.x + dx < mid) to = Math.min(i, to);
      if (i > g.from && box.x + box.width + dx > mid) to = i;
    });
    if (to === g.to) return;
    g.to = to;
    tabs.forEach((t, i) => {
      if (i === g.from) return;
      const delta = i >= to && i < g.from ? box.width : i <= to && i > g.from ? -box.width : 0;
      Animated.timing(offsets.get(t.id)!, { toValue: delta, duration: 130, useNativeDriver: false }).start();
    });
  }

  // Ряд занимает всю ширину экрана. У края прокручиваем даже при неподвижном пальце.
  function autoScroll() {
    frame.current = undefined;
    const g = touch.current;
    if (!g?.moved) return;
    const step = g.finger < 36 ? -5 : g.finger > viewport.width - 36 ? 5 : 0;
    const x = Math.max(0, Math.min(viewport.content - viewport.width, viewport.offset + step));
    if (x === viewport.offset) return;
    viewport.offset = x;
    scroll.current?.scrollTo({ x, animated: false });
    draw(g);
    frame.current = requestAnimationFrame(autoScroll);
  }

  function start(from: number, x: number, y: number) {
    const g: Touch = { from, to: from, start: x, finger: x, y, scroll: viewport.offset, held: false, moved: false };
    touch.current = g;
    hold.current = setTimeout(() => {
      if (touch.current !== g) return;
      g.held = true;
      setLifted(from);
      Vibration.vibrate(12);
    }, 320);
  }

  function move(x: number, y: number) {
    const g = touch.current;
    if (!g) return;
    if (!g.held) {
      if (Math.hypot(x - g.start, y - g.y) > 8) finish(false);
      return;
    }
    if (!g.moved && Math.abs(x - g.start) < 7) return;
    g.moved = true;
    g.finger = x;
    draw(g);
    if (frame.current === undefined) frame.current = requestAnimationFrame(autoScroll);
  }

  return (
    <ScrollView horizontal ref={scroll} scrollEnabled={lifted === null} showsHorizontalScrollIndicator={false}
      style={s.bar} contentContainerStyle={s.row} scrollEventThrottle={16}
      onLayout={e => { viewport.width = e.nativeEvent.layout.width; }}
      onContentSizeChange={w => { viewport.content = w; }}
      onScroll={e => { if (!touch.current?.held) viewport.offset = e.nativeEvent.contentOffset.x; }}>
      <Pressable style={[s.item, !active && s.selected]} onPress={() => select(null)}>
        <Text style={[s.label, !active && s.current]}>Все</Text>
      </Pressable>
      {tabs.map((t, i) => {
        const on = active === t.id;
        if (!offsets.has(t.id)) offsets.set(t.id, new Animated.Value(0));
        return (
          <Animated.View key={t.id} onLayout={e => boxes.set(t.id, e.nativeEvent.layout)}
            style={[s.tab, on && s.selected, lifted === i && s.lift,
              { transform: [{ translateX: offsets.get(t.id)! }, { scale: lifted === i ? 1.05 : 1 }] }]}>
            <View style={s.item} accessible accessibilityRole="tab" accessibilityState={{ selected: on }}
              accessibilityLabel={`${t.name}, чатов: ${t.ids.length}`}
              accessibilityHint="Удерживайте и тяните для перемещения, отпустите без движения для правки"
              accessibilityActions={[{ name: "activate" }, { name: "longpress", label: "Изменить" },
                { name: "increment", label: "Переместить вперёд" }, { name: "decrement", label: "Переместить назад" }]}
              onAccessibilityAction={({ nativeEvent: { actionName } }) => {
                if (actionName === "activate") select(t.id);
                if (actionName === "longpress") edit(t);
                if (actionName === "increment") reorder(i, i + 1);
                if (actionName === "decrement") reorder(i, i - 1);
              }}
              onStartShouldSetResponder={() => !touch.current}
              onResponderGrant={e => start(i, e.nativeEvent.pageX, e.nativeEvent.pageY)}
              onResponderMove={e => move(e.nativeEvent.pageX, e.nativeEvent.pageY)}
              onResponderTerminationRequest={() => !touch.current?.held}
              onResponderTerminate={() => finish(false)}
              onResponderRelease={() => finish(true)}>
              <Text numberOfLines={1} style={[s.label, on && s.current]}>{t.name}</Text>
              <Text style={s.count}>{t.ids.length}</Text>
            </View>
            {on && <Pressable style={s.plus} accessibilityLabel={`Добавить чаты в «${t.name}»`} onPress={() => add(t.id)}>
              <Ionicons name="add-circle-outline" size={20} color={colors.accent} />
            </Pressable>}
          </Animated.View>
        );
      })}
      <Pressable style={s.plus} accessibilityLabel="Создать вкладку" onPress={() => add()}>
        <Ionicons name="add" size={22} color={colors.textDim} />
      </Pressable>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  bar: { flexGrow: 0, flexShrink: 0, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  row: { paddingHorizontal: 6, alignItems: "center", paddingTop: 4 },
  tab: { flexDirection: "row", alignItems: "center" },
  item: { flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 46, minWidth: 48, maxWidth: 152, paddingHorizontal: 11, gap: 6 },
  plus: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  selected: { borderBottomWidth: 2, borderBottomColor: colors.accent },
  label: { color: colors.textDim, fontSize: 15, fontWeight: "600", flexShrink: 1 },
  current: { color: colors.text },
  count: { color: colors.textDim, fontSize: 12, fontVariant: ["tabular-nums"] },
  lift: { zIndex: 10, elevation: 6, backgroundColor: colors.surface2, borderRadius: 10 },
});
