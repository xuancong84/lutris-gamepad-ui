import { useEffect, useRef } from "react";

// Chord navigation for pages where vpad mutes the pad's normal output (so pressing a control only highlights it):
//  - hold any button + push a stick  -> next (+) / previous (-) item
//  - press two buttons together (<200 ms apart) -> enter
//  - hold a button (or a stick direction), then press another button -> onHold(heldId, otherId)
//    (a button held first + a stick pushed = next/prev; a stick held first + a button pressed = onHold)
const ON = 0.6;
const OFF = 0.35;
const ENTER_GAP_MS = 200;
const BLOCK_MS = 400; // after a chord, ignore everything so residual presses do not leak into the next page
const POSITIVE = new Set(["ls_d", "ls_r", "rs_d", "rs_r"]);

export const usePadChords = ({
  live,
  modelId,
  slots,
  active,
  onNext,
  onPrev,
  onEnter,
  onHold,
  pickMode = false,
  onPick,
}) => {
  const state = useRef({
    down: new Map(),
    axes: new Set(),
    used: new Set(),
    ignore: new Set(),
    blockUntil: 0,
  });
  const cb = useRef({});
  useEffect(() => {
    cb.current = { onNext, onPrev, onEnter, onHold, onPick, pickMode };
  });

  useEffect(() => {
    const st = state.current;
    const frame = live?.[modelId];
    if (!active || !frame) {
      st.down.clear();
      st.axes.clear();
      st.used.clear();
      st.ignore.clear();
      return;
    }
    const vals = {};
    for (const p of frame.p ?? [])
      for (const [id, v] of Object.entries(p.i))
        vals[id] = Math.max(vals[id] ?? 0, v);
    const now = performance.now();
    for (const [id, , kind] of slots) {
      const v = vals[id] ?? 0;
      const isAxis = kind === "axis";
      const on = isAxis ? st.axes.has(id) : st.down.has(id);
      if (on && v < OFF) {
        st.down.delete(id);
        st.axes.delete(id);
        st.used.delete(id);
        st.ignore.delete(id);
      } else if (!on && v >= ON) {
        if (now < st.blockUntil) {
          // residual input: remember it as held-and-used, never act on it
          if (isAxis) st.axes.add(id);
          else st.down.set(id, now);
          st.used.add(id);
          st.ignore.add(id);
          continue;
        }
        if (cb.current.pickMode && !st.ignore.has(id)) {
          if (isAxis) st.axes.add(id);
          else st.down.set(id, now);
          st.used.add(id);
          st.ignore.add(id);
          cb.current.onPick?.(id);
          continue;
        }
        if (isAxis) {
          st.axes.add(id);
          if (st.down.size > 0) {
            for (const h of st.down.keys()) st.used.add(h);
            st.used.add(id);
            if (POSITIVE.has(id)) cb.current.onNext?.();
            else cb.current.onPrev?.();
          }
        } else {
          const partners = [...st.down].filter(([h]) => !st.used.has(h));
          st.down.set(id, now);
          const axisHeld = [...st.axes].filter((a) => !st.used.has(a));
          if (axisHeld.length > 0) {
            // hold an axis half, then press a button -> act on that axis half
            st.used.add(axisHeld[0]);
            st.used.add(id);
            st.blockUntil = now + BLOCK_MS;
            st.ignore.add(axisHeld[0]);
            st.ignore.add(id);
            cb.current.onHold?.(axisHeld[0], id);
          } else if (st.axes.size > 0) st.used.add(id);
          else if (partners.length > 0) {
            const [h, t] = partners.toSorted((a, b) => a[1] - b[1])[0];
            st.used.add(h);
            st.used.add(id);
            st.blockUntil = now + BLOCK_MS;
            st.ignore.add(h);
            st.ignore.add(id);
            if (now - t < ENTER_GAP_MS) cb.current.onEnter?.();
            else cb.current.onHold?.(h, id);
          }
        }
      }
    }
  }, [live, modelId, slots, active]);
};

// Keeps vpad's output muted (a 3 s lease, renewed every second) while `active`.
export const usePadMute = (modelId, active, call) => {
  useEffect(() => {
    if (!active || !modelId) return;
    const send = (on) =>
      call("/api/mute", { model: modelId, on }).catch(() => {});
    send(true);
    const id = setInterval(() => send(true), 1000);
    return () => {
      clearInterval(id);
      send(false);
    };
  }, [modelId, active, call]);
};

// Drives the focused row of a RowBasedMenu through the keyboard path (works alongside real keyboard/mouse input).
export const pressKey = (key) =>
  document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
