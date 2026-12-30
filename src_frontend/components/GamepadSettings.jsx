import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { pressKey, usePadChords, usePadMute } from "../hooks/usePadChords";
import { useScopedInput } from "../hooks/useScopedInput";
import RowBasedMenu from "../navigation/row_based_menu/RowBasedMenu";
import padImage from "../resources/joystick.webp";
import { useLutris } from "../stores/lutrisStore";
import { useModalActions } from "../stores/modalStore";
import { useToastActions } from "../stores/toastStore";
import { useTranslation } from "../stores/translationStore";
import * as api from "../utils/ipc";

import BooleanIcon from "./BooleanIcon";
import ConfirmationDialog from "./ConfirmationDialog";
import DialogLayout from "./DialogLayout";
import FocusableRow from "./FocusableRow";
import SelectionMenu from "./SelectionMenu";
import "../styles/GamepadSettings.css";

export const GamepadSettingsFocusId = "GamepadSettings";

// control positions on the picture, in % of its size
const LAY = {
  lt: [24, 7.5],
  rt: [76.5, 7.5],
  lb: [15, 16],
  rb: [85, 16],
  back: [30, 16],
  start: [70, 16],
  guide: [50.7, 47.7],
  dup: [22.5, 23],
  dleft: [17.5, 30],
  dright: [27.5, 30],
  ddown: [22.5, 37.5],
  y: [77, 20],
  x: [70.5, 29],
  b: [83.5, 29],
  a: [77, 40],
  l3: [34.6, 47],
  ls_u: [34.6, 38.5],
  ls_l: [28.5, 47],
  ls_r: [40.7, 47],
  ls_d: [34.6, 55.5],
  r3: [63.2, 47],
  rs_u: [63.2, 38.5],
  rs_l: [57, 47],
  rs_r: [69.4, 47],
  rs_d: [63.2, 55.5],
};
const SHORT = {
  dup: "▲",
  ddown: "▼",
  dleft: "◀",
  dright: "▶",
  ls_u: "↑",
  ls_d: "↓",
  ls_l: "←",
  ls_r: "→",
  rs_u: "↑",
  rs_d: "↓",
  rs_l: "←",
  rs_r: "→",
  l3: "L3",
  r3: "R3",
};
const ORDER = [
  "a", "b", "x", "y", "lb", "rb", "lt", "rt", "back", "start", "guide", "l3",
  "r3", "dleft", "dright", "dup", "ddown", "ls_l", "ls_u", "rs_l", "rs_u",
  "ls_r", "ls_d", "rs_r", "rs_d",
]; // prettier-ignore
const LEARN_TIMEOUT_S = 8;
const KEEP_TIMEOUT_S = 10;

const pretty = (token) => {
  if (!token) return "—";
  const m = token.match(/^ABS_(\w+):([+-])$/);
  return m
    ? `axis ${m[1].toLowerCase()}${m[2] === "+" ? "+" : "−"}`
    : token.replace(/^BTN_/, "button ").toLowerCase();
};

const isDigitalTarget = (slots, id) => {
  const kind = slots.find((s) => s[0] === id)?.[2];
  return kind === "btn" || kind === "dpad";
};

const HOLD_TOGGLE_MS = 2000;
const call = (path, body) => api.vpadCall(path, body);

// "Keep these changes?" countdown. If nobody confirms (e.g. the new layout made the pad unusable) it reverts.
const KeepRevert = ({ onKeep, onRevert }) => {
  const { t } = useTranslation();
  const [left, setLeft] = useState(KEEP_TIMEOUT_S);
  const handler = useCallback(
    (input) => {
      if (input.name === "A") onKeep();
      else if (input.name === "B") onRevert();
    },
    [onKeep, onRevert],
  );
  useScopedInput(handler, "GamepadKeepRevert", true);
  useEffect(() => {
    if (left <= 0) {
      onRevert();
      return;
    }
    const id = setTimeout(() => setLeft((value) => value - 1), 1000);
    return () => clearTimeout(id);
  }, [left, onRevert]);
  return (
    <div className="gps-banner">
      <b>{t("Keep these changes?")}</b>
      <div className="gps-hint">
        {t(
          "Press A to keep, B to revert. Reverting automatically in {{seconds}} s.",
          { seconds: left },
        )}
      </div>
    </div>
  );
};

// key instructions, one line per row, shown under the pad picture
const Hints = ({ lines }) => (
  <div className="gps-hints">
    {lines.map((line) => (
      <div key={line} className="gps-hint">
        {line}
      </div>
    ))}
  </div>
);

const shortOf = (id) => SHORT[id] ?? id.toUpperCase();

// `swap` (optional) makes the chips draggable: { perm, off, onSwap(a, b) } -> drop a chip on another to swap them
const PadPicture = ({
  layout,
  focusId,
  pressed,
  waitingId,
  swap,
  flash,
  onChip,
  onChipDouble,
}) => (
  <div className="gps-pad">
    <img src={padImage} alt="" />
    {Object.entries(LAY).map(([id, [x, y]]) => {
      const tgt = swap?.perm[id] ?? id;
      const cls = [
        "gps-chip",
        layout[id] ? "" : "unset",
        pressed(id) ? "on" : "",
        focusId === id ? "focus" : "",
        waitingId === id ? "wait" : "",
        swap && tgt !== id ? "moved" : "",
        swap?.off.has(id) ? "off" : "",
        swap ? "drag" : "",
        onChip ? "clk" : "",
        flash?.(id) ? "flash" : "",
      ].join(" ");
      const dragProps = swap
        ? {
            draggable: true,
            onDragStart: (event) => event.dataTransfer.setData("text/plain", id),
            onDragOver: (event) => event.preventDefault(),
            onDrop: (event) => {
              event.preventDefault();
              const from = event.dataTransfer.getData("text/plain");
              if (from && from !== id) swap.onSwap(from, id);
            },
            onClick: () => swap.onClick(id),
          }
        : onChip
          ? {
              onClick: () => onChip(id),
              onDoubleClick: () => onChipDouble?.(id),
            }
          : {};
      return (
        <div
          key={id}
          className={cls}
          style={{ left: `${x}%`, top: `${y}%` }}
          {...dragProps}
        >
          {shortOf(id)}
          {swap && tgt !== id ? ` → ${shortOf(tgt)}` : ""}
        </div>
      );
    })}
  </div>
);

// ---------------------------------------------------------------- layout
const LayoutView = ({ m, slots, live, scope, onBack, reload }) => {
  const { t } = useTranslation();
  const [queue, setQueue] = useState(null);
  const [pos, setPos] = useState(0);
  const [secs, setSecs] = useState(LEARN_TIMEOUT_S);
  const [focused, setFocused] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const misses = useRef(0);
  const sawLearn = useRef(false);
  const before = useRef(m.layout);
  const current = queue?.[pos] ?? null;
  const liveLearn = live?.[m.id]?.learn ?? null;
  const labelOf = useCallback(
    (id) => slots.find((s) => s[0] === id)?.[1] ?? id,
    [slots],
  );
  const pressedOf = useCallback(
    (id) => (live?.[m.id]?.p ?? []).some((p) => (p.i[id] ?? 0) > 0.03),
    [live, m.id],
  );

  const finish = useCallback(() => {
    setQueue(null);
    setPos(0);
    misses.current = 0;
    if (scope === "default") setConfirm(true);
  }, [scope]);

  const advance = useCallback(() => {
    sawLearn.current = false;
    setSecs(LEARN_TIMEOUT_S);
    setPos((p) => p + 1);
  }, []);

  useEffect(() => {
    if (queue && pos >= queue.length) finish();
  }, [queue, pos, finish]);

  // start learning the current control
  useEffect(() => {
    if (!current) return;
    sawLearn.current = false;
    call("/api/learn", { model: m.id, slot: current, scope }).catch(() => {});
  }, [current, m.id, scope]);

  // vpad reports learn=null once the control was captured
  useEffect(() => {
    if (!current) return;
    if (liveLearn === current) sawLearn.current = true;
    else if (sawLearn.current && liveLearn === null) {
      misses.current = 0;
      advance();
    }
  }, [liveLearn, current, advance]);

  // timeout -> skip; three misses in a row -> stop
  useEffect(() => {
    if (!current) return;
    if (secs <= 0) {
      call("/api/learn", { model: m.id, slot: null, scope }).catch(() => {});
      misses.current += 1;
      if (misses.current >= 3) finish();
      else advance();
      return;
    }
    const id = setTimeout(() => setSecs((s) => s - 1), 1000);
    return () => clearTimeout(id);
  }, [secs, current, m.id, scope, advance, finish]);

  const cancelLearn = useCallback(() => {
    call("/api/learn", { model: m.id, slot: null, scope }).catch(() => {});
    setQueue(null);
    setPos(0);
  }, [m.id, scope]);

  // keyboard escape hatch while the pad is muted for learning
  const learnInput = useCallback(
    (input) => {
      if (input.name === "B") cancelLearn();
      else if (input.name === "A") {
        call("/api/learn", { model: m.id, slot: null, scope }).catch(() => {});
        advance();
      }
    },
    [cancelLearn, advance, m.id, scope],
  );
  useScopedInput(learnInput, "GamepadLearn", !!current);

  const startLearn = (ids) => {
    setSecs(LEARN_TIMEOUT_S);
    setPos(0);
    setQueue(ids);
  };

  // mouse: click a control box = disable / re-enable it (its binding is remembered); double-click = learn it
  const disabledTokens = useRef({});
  // a disabled control has no slot signal, so light its box from the raw pad signal instead
  const flashOf = (id) => {
    const token = disabledTokens.current[id];
    return (
      !m.layout[id] &&
      !!token &&
      (live?.[m.id]?.p ?? []).some((pad) => (pad.k ?? []).includes(token))
    );
  };
  const toggleSlot = async (id) => {
    if (current || confirm) return;
    const bound = m.layout[id];
    if (bound) {
      disabledTokens.current[id] = bound;
      await call("/api/layout", { model: m.id, slot: id, token: null, scope });
    } else if (disabledTokens.current[id]) {
      const token = disabledTokens.current[id];
      delete disabledTokens.current[id];
      await call("/api/layout", { model: m.id, slot: id, token, scope });
    } else {
      startLearn([id]);
      return;
    }
    reload();
  };

  const chordsOn = !current && !confirm;
  usePadMute(m.id, chordsOn, call);
  usePadChords({
    live,
    modelId: m.id,
    slots,
    active: chordsOn,
    onNext: () => pressKey("ArrowDown"),
    onPrev: () => pressKey("ArrowUp"),
    onEnter: () => pressKey("a"),
    onHold: (held) => startLearn([held]),
  });

  // pad: hold ONE button for 2 s (outside learning) = disable / enable the control it is bound to
  const toggleRef = useRef(null);
  toggleRef.current = (token) => {
    const slot =
      Object.keys(m.layout).find((id) => m.layout[id] === token) ??
      Object.keys(disabledTokens.current).find(
        (id) => disabledTokens.current[id] === token,
      );
    if (slot) toggleSlot(slot);
  };
  const hold = useRef({ tok: null, timer: null, tainted: new Set(), fired: null });
  useEffect(() => {
    const h = hold.current;
    const held = new Set(
      (live?.[m.id]?.p ?? []).flatMap((pad) => pad.k ?? []),
    );
    if (!chordsOn) held.clear();
    for (const tok of h.tainted) if (!held.has(tok)) h.tainted.delete(tok);
    if (held.size > 1) for (const tok of held) h.tainted.add(tok); // part of a chord: not a long press
    if (h.fired && !held.has(h.fired)) h.fired = null;
    const tok = held.size === 1 ? [...held][0] : null;
    if (tok !== h.tok) {
      clearTimeout(h.timer);
      h.tok = tok;
      if (tok && !h.tainted.has(tok) && h.fired !== tok) {
        h.timer = setTimeout(() => {
          h.fired = tok;
          toggleRef.current?.(tok);
        }, HOLD_TOGGLE_MS);
      }
    }
  }, [live, chordsOn, m.id]);
  useEffect(() => () => clearTimeout(hold.current.timer), []);

  const keep = useCallback(() => {
    before.current = m.layout;
    setConfirm(false);
  }, [m.layout]);
  const revert = useCallback(async () => {
    setConfirm(false);
    await call("/api/setlayout", {
      model: m.id,
      scope,
      layout: before.current,
    });
    reload();
  }, [m.id, scope, reload]);

  const items = useMemo(
    () => [
      { type: "back", label: t("← Back") },
      { type: "learnAll", label: t("Learn all, one by one") },
      { type: "guess", label: t("Guess layout") },
      { type: "clear", label: t("Clear layout") },
      ...ORDER.map((id) => ({ type: "slot", id, label: labelOf(id) })),
    ],
    [t, labelOf],
  );

  const onAction = useCallback(
    async (name, item) => {
      if (name === "B") return onBack();
      if (name !== "A" || !item) return;
      switch (item.type) {
        case "back": {
          onBack();
          break;
        }
        case "slot": {
          startLearn([item.id]);
          break;
        }
        case "learnAll": {
          startLearn(ORDER);
          break;
        }
        case "guess":
        case "clear": {
          await call(
            item.type === "guess" ? "/api/guess" : "/api/clearlayout",
            {
              model: m.id,
              scope,
            },
          );
          reload();
          if (scope === "default") setConfirm(true);

          break;
        }
        // No default
      }
    },
    [m.id, scope, onBack, reload],
  );

  const renderItem = useCallback(
    (item, isFocused, onMouseEnter, ref) => (
      <FocusableRow
        ref={ref}
        isFocused={isFocused}
        onMouseEnter={onMouseEnter}
        onClick={() => onAction("A", item)}
      >
        <div
          className={`gps-row ${item.type === "slot" && pressedOf(item.id) ? "pressed" : ""}`}
        >
          <span>
            {item.type === "slot" && <span className="gps-led" />}
            {item.label}
          </span>
          {item.type === "slot" && (
            <span className="gps-value">{pretty(m.layout[item.id])}</span>
          )}
        </div>
      </FocusableRow>
    ),
    [m.layout, onAction, pressedOf],
  );

  const legend = useMemo(
    () => [
      { button: "A", label: t("Learn") },
      { button: "B", label: t("Back"), onClick: onBack },
    ],
    [t, onBack],
  );

  return (
    <DialogLayout
      title={t("Pad layout")}
      description={
        scope === "default"
          ? t(
              "Which physical control is which Xbox control (applies to all games).",
            )
          : t("Which physical control is which Xbox control (this game only).")
      }
      legendItems={legend}
      className="wide"
      scrollable={false}
    >
      {current && (
        <div className="gps-banner">
          <b>
            {t("Press “{{control}}” on the pad…", {
              control: labelOf(current),
            })}
          </b>
          <div className="gps-hint">
            {t("Skipping in {{seconds}} s. Keyboard: A skips, B cancels.", {
              seconds: secs,
            })}
          </div>
        </div>
      )}
      {confirm && <KeepRevert onKeep={keep} onRevert={revert} />}
      <div className="gps-split">
        <div className="gps-list">
          <RowBasedMenu
            items={items}
            renderItem={renderItem}
            onAction={onAction}
            onFocusChange={(item) =>
              setFocused(item?.type === "slot" ? item.id : null)
            }
            focusId="GamepadLayout"
            isActive={!current && !confirm}
            itemKey={(item) => item.type + (item.id ?? "")}
          />
        </div>
        <div className="gps-side">
          <PadPicture
            layout={m.layout}
            focusId={focused}
            pressed={pressedOf}
            waitingId={current}
            flash={flashOf}
            onChip={toggleSlot}
            onChipDouble={(id) => !confirm && startLearn([id])}
          />
          <Hints
            lines={[
              t("Pad: hold a button and push a stick = next / previous"),
              t("Pad: press two buttons together = Enter"),
              t("Pad: hold a button and press another = re-learn the held control"),
              t("Pad: hold one button for 2 s = disable / enable that control"),
              t("Mouse: click a control = disable / enable, double-click = learn"),
            ]}
          />
        </div>
      </div>
    </DialogLayout>
  );
};

// ---------------------------------------------------------------- mapping (swap / disable)
const MappingView = ({ m, slots, live, scope, onBack, reload }) => {
  const { t } = useTranslation();
  const { showModal } = useModalActions();
  const fromModel = useCallback(
    () => ({ perm: { ...m.perm }, off: new Set(m.disabled) }),
    [m.perm, m.disabled],
  );
  const [draft, setDraft] = useState(fromModel);
  const [picked, setPicked] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [focused, setFocused] = useState(null);
  const before = useRef(fromModel());
  const labelOf = useCallback(
    (id) => slots.find((s) => s[0] === id)?.[1] ?? id,
    [slots],
  );
  const target = (id) => draft.perm[id] ?? id;
  const dirty = useMemo(() => {
    const cur = fromModel();
    return (
      slots.some(([id]) => (draft.perm[id] ?? id) !== (cur.perm[id] ?? id)) ||
      [...draft.off].toSorted().join(",") !== [...cur.off].toSorted().join(",")
    );
  }, [draft, fromModel, slots]);
  const pressedOf = useCallback(
    (id) => (live?.[m.id]?.p ?? []).some((p) => (p.i[id] ?? 0) > 0.03),
    [live, m.id],
  );

  const send = useCallback(
    async (perm, off) => {
      const full = {};
      for (const [id] of slots) full[id] = perm[id] ?? id;
      await call("/api/apply", {
        model: m.id,
        scope,
        perm: full,
        disabled: [...off],
      });
      reload();
    },
    [m.id, scope, slots, reload],
  );

  const apply = async () => {
    before.current = fromModel();
    await send(draft.perm, draft.off);
    if (scope === "default") setConfirm(true);
  };
  const keep = useCallback(() => setConfirm(false), []);
  const revert = useCallback(async () => {
    setConfirm(false);
    await send(before.current.perm, before.current.off);
    setDraft({
      perm: { ...before.current.perm },
      off: new Set(before.current.off),
    });
  }, [send]);

  const swap = (a, b) =>
    setDraft((d) => {
      const perm = { ...d.perm };
      const pa = perm[a] ?? a;
      const pb = perm[b] ?? b;
      perm[a] = pb;
      perm[b] = pa;
      for (const k of [a, b]) if (perm[k] === k) delete perm[k];
      return { ...d, perm };
    });

  const leave = useCallback(() => {
    if (!dirty) return onBack();
    setModalOpen(true);
    showModal((hide) => (
      <ConfirmationDialog
        message={t("Discard the changes that were not applied?")}
        onConfirm={() => {
          hide();
          setModalOpen(false);
          onBack();
        }}
        onDeny={() => {
          hide();
          setModalOpen(false);
        }}
      />
    ));
  }, [dirty, onBack, showModal, t]);

  const chordsOn = !confirm && !modalOpen;
  usePadMute(m.id, chordsOn, call);
  usePadChords({
    live,
    modelId: m.id,
    slots,
    active: chordsOn,
    onNext: () => pressKey("ArrowDown"),
    onPrev: () => pressKey("ArrowUp"),
    onEnter: () => pressKey("a"),
    // hold a control + press any other button -> that control is picked; then press the target control
    onHold: (held) => setPicked(held),
    pickMode: picked !== null,
    onPick: (id) => {
      if (id !== picked) swap(picked, id);
      setPicked(null);
    },
  });

  // a pick that is never completed must not trap the pad
  useEffect(() => {
    if (picked === null) return;
    const id = setTimeout(() => setPicked(null), 10_000);
    return () => clearTimeout(id);
  }, [picked]);

  const clickChip = (id) => {
    if (picked === null) setPicked(id);
    else {
      if (picked !== id) swap(picked, id);
      setPicked(null);
    }
  };

  const items = useMemo(
    () => [
      { type: "back", label: t("← Back") },
      { type: "apply", label: t("Apply") },
      { type: "revert", label: t("Revert changes") },
      { type: "reset", label: t("Reset all swaps") },
      ...ORDER.map((id) => ({ type: "slot", id, label: labelOf(id) })),
    ],
    [t, labelOf],
  );

  const onAction = useCallback(
    (name, item) => {
      if (name === "B") {
        if (picked) setPicked(null);
        else leave();
        return;
      }
      if (!item) return;
      if (name === "A") {
        switch (item.type) {
          case "back": {
            leave();
            break;
          }
          case "apply": {
            apply();
            break;
          }
          case "revert": {
            setDraft(fromModel());
            break;
          }
          case "reset": {
            setDraft({ perm: {}, off: new Set() });
            break;
          }
          default: {
            if (picked === null) setPicked(item.id);
            else {
              if (picked !== item.id) swap(picked, item.id);
              setPicked(null);
            }
          }
        }
      } else if (name === "X" && item.type === "slot") {
        setDraft((d) => {
          const off = new Set(d.off);
          if (off.has(item.id)) off.delete(item.id);
          else off.add(item.id);
          return { ...d, off };
        });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [picked, leave, draft, fromModel],
  );

  const renderItem = useCallback(
    (item, isFocused, onMouseEnter, ref) => {
      if (item.type !== "slot") {
        return (
          <FocusableRow
            ref={ref}
            isFocused={isFocused}
            onMouseEnter={onMouseEnter}
            onClick={() => onAction("A", item)}
          >
            <span>
              {item.label}
              {item.type === "apply" && dirty ? " •" : ""}
            </span>
          </FocusableRow>
        );
      }
      const id = item.id;
      const off = draft.off.has(id);
      const tgt = target(id);
      const tok = m.layout[id];
      const analogToDigital =
        tok &&
        tok.startsWith("ABS_") &&
        !tok.startsWith("ABS_HAT") &&
        isDigitalTarget(slots, tgt);
      return (
        <FocusableRow
          ref={ref}
          isFocused={isFocused}
          onMouseEnter={onMouseEnter}
          onClick={() => onAction("A", item)}
        >
          <div
            className={`gps-row ${pressedOf(id) ? "pressed" : ""} ${picked === id ? "picked" : ""}`}
          >
            <span>
              <span className="gps-led" />
              {labelOf(id)}
            </span>
            <span className="gps-value">
              {off
                ? t("disabled")
                : tgt === id
                  ? t("(unchanged)")
                  : `→ ${labelOf(tgt)}`}
              {analogToDigital && !off && (
                <span className="gps-warn">⚠ {t("analog→on/off")}</span>
              )}
            </span>
          </div>
        </FocusableRow>
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draft, picked, pressedOf, m.layout, slots, onAction, dirty],
  );

  const legend = useMemo(
    () => [
      { button: "A", label: picked ? t("Swap with") : t("Pick / Select") },
      { button: "X", label: t("Disable / Enable") },
      {
        button: "B",
        label: picked ? t("Cancel pick") : t("Back"),
        onClick: leave,
      },
    ],
    [t, picked, leave],
  );

  return (
    <DialogLayout
      title={t("Button mapping")}
      description={
        scope === "default"
          ? t(
              "Pick a control, then pick another one to swap what they do (all games).",
            )
          : t(
              "Pick a control, then pick another one to swap what they do (this game only).",
            )
      }
      legendItems={legend}
      className="wide"
      scrollable={false}
    >
      {confirm && <KeepRevert onKeep={keep} onRevert={revert} />}
      {picked && (
        <div className="gps-banner">
          <b>
            {t("Press the control to swap “{{control}}” with…", {
              control: labelOf(picked),
            })}
          </b>
          <div className="gps-hint">
            {t("Escape / B cancels. Or drag one control onto another.")}
          </div>
        </div>
      )}
      <div className="gps-split">
        <div className="gps-list">
          <RowBasedMenu
            items={items}
            renderItem={renderItem}
            onAction={onAction}
            onFocusChange={(item) =>
              setFocused(item?.type === "slot" ? item.id : null)
            }
            focusId="GamepadMapping"
            isActive={!confirm && !modalOpen}
            itemKey={(item) => item.type + (item.id ?? "")}
          />
        </div>
        <div className="gps-side">
          <PadPicture
            layout={m.layout}
            focusId={picked ?? focused}
            pressed={pressedOf}
            waitingId={picked}
            swap={{
              perm: draft.perm,
              off: draft.off,
              onSwap: swap,
              onClick: clickChip,
            }}
          />
          <Hints
            lines={[
              t("Pad: hold a button and push a stick = next / previous"),
              t("Pad: press two buttons together = Enter"),
              t("Pad: hold a button or stick half and press a button = pick it, then press the control to swap with"),
              t("Mouse: drag one control onto another to swap, click to pick"),
            ]}
          />
        </div>
      </div>
    </DialogLayout>
  );
};

// ---------------------------------------------------------------- main menu
const GamepadSettings = ({ onClose, initialGame }) => {
  const { t } = useTranslation();
  const { games } = useLutris();
  const { showModal } = useModalActions();
  const { showToast } = useToastActions();
  const [scope, setScope] = useState(
    initialGame ? String(initialGame.id) : "default",
  );
  const [view, setView] = useState("main");
  const [copyWhat, setCopyWhat] = useState(null);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [modelId, setModelId] = useState(null);
  const [live, setLive] = useState(null);
  const lastRev = useRef({});
  const cursor = useRef(0); // main-menu row to return to after a submenu
  const onMenuState = useCallback(({ selectedIndex }) => {
    cursor.current = selectedIndex;
  }, []);

  const reload = useCallback(async () => {
    try {
      const st = await call(`/api/state?scope=${encodeURIComponent(scope)}`);
      setData(st);
      setError(null);
    } catch (error_) {
      setError(String(error_?.message ?? error_));
    }
  }, [scope]);

  useEffect(() => {
    reload();
    api.vpadLiveStart(scope);
    const off = api.onVpadLive((frame) => {
      setLive(frame);
      let changed = false;
      for (const id in frame) {
        if (
          lastRev.current[id] !== undefined &&
          lastRev.current[id] !== frame[id].rev
        )
          changed = true;
        lastRev.current[id] = frame[id].rev;
      }
      if (changed) reload();
    });
    return () => {
      off?.();
      api.vpadLiveStop();
    };
  }, [scope, reload]);

  const models = data?.models ?? [];
  const m = models.find((x) => x.id === modelId) ?? models[0];
  const gameName = useCallback(
    (id) => games.find((g) => String(g.id) === String(id))?.title ?? `#${id}`,
    [games],
  );
  const scopeLabel =
    scope === "default" ? t("All games (default global)") : gameName(scope);
  const isGame = scope !== "default";
  const backToMain = useCallback(() => setView("main"), []);

  const post = useCallback(
    async (path, body) => {
      try {
        await call(path, { model: m.id, scope, ...body });
        await reload();
      } catch (error_) {
        showToast({
          title: t("Gamepad settings error"),
          description: String(error_?.message ?? error_),
          type: "error",
        });
      }
    },
    [m, scope, reload, showToast, t],
  );

  const otherGameIds = useMemo(
    () => games.map((g) => String(g.id)).filter((id) => id !== scope),
    [games, scope],
  );

  const broadcast = useCallback(
    (what) => {
      showModal((hide) => (
        <ConfirmationDialog
          message={t("Copy this {{what}} to all other games?", {
            what: what === "mapping" ? t("mapping") : t("layout"),
          })}
          description={t("Their own {{what}} will be overwritten.", {
            what: what === "mapping" ? t("mapping") : t("layout"),
          })}
          onConfirm={async () => {
            hide();
            await post("/api/copy", {
              from: scope,
              to: otherGameIds,
              what: [what],
            });
            showToast({
              title: t("Copied to {{count}} games", {
                count: otherGameIds.length,
              }),
              type: "info",
            });
          }}
          onDeny={hide}
        />
      ));
    },
    [showModal, post, scope, otherGameIds, showToast, t],
  );

  const profiles = data?.profiles ?? {};
  const profileKeys = Object.keys(profiles);

  const items = useMemo(() => {
    if (!m) return [];
    const list = [];
    if (models.length > 1)
      list.push({ type: "pad", label: t("Gamepad"), value: m.name });
    list.push({
      type: "scope",
      label: t("Settings for"),
      value: scopeLabel,
      hot: isGame,
    });
    const own = (key, label) =>
      isGame &&
      list.push({
        type: "own",
        key,
        label,
        checked: m.own[key],
        disabled: m.excluded,
      });
    // a game's setting can only be edited once the game has its own copy; the global default only under "All games"
    const locked = (key) => isGame && (m.excluded || !m.own[key]);
    own("layout", t("The game uses its own layout (or default global)"));
    list.push({
      type: "layout",
      label: t("Pad layout"),
      disabled: locked("layout"),
      value: `${m.layout_complete}/25`,
    });
    own("mapping", t("The game uses its own mapping (or default global)"));
    list.push({
      type: "mapping",
      label: t("Button mapping"),
      disabled: locked("mapping"),
      value: "",
    });
    own(
      "identity",
      t("The game uses its own advertise-as (or default global)"),
    );
    list.push({
      type: "identity",
      label: t("Advertise as"),
      disabled: locked("identity"),
      value:
        m.identity.profile === "custom"
          ? m.identity.name
          : (profiles[m.identity.profile] ?? m.identity.profile).split(" (")[0],
    });
    if (isGame) {
      list.push({
        type: "exclude",
        label: t("Exclude layout (game sees the raw pad)"),
        checked: m.excluded,
      });
    }
    list.push({
      type: "copyFrom",
      what: ["mapping"],
      label: t("Copy mapping from another game…"),
    });
    list.push({
      type: "copyFrom",
      what: ["layout"],
      label: t("Copy layout from another game…"),
    });
    list.push({
      type: "broadcast",
      what: "mapping",
      label: t("Apply this mapping to all other games"),
    });
    list.push({
      type: "broadcast",
      what: "layout",
      label: t("Apply this layout to all other games"),
    });
    return list;
  }, [m, models.length, t, scopeLabel, isGame, profiles]);

  const onAction = useCallback(
    (name, item) => {
      if (name === "B") return onClose();
      if (!item || !m || item.disabled) return;
      const dir =
        name === "RIGHT" ? 1 : name === "LEFT" ? -1 : name === "A" ? 1 : 0;
      if (!dir) return;
      switch (item.type) {
        case "pad": {
          const i = models.findIndex((x) => x.id === m.id);
          setModelId(models[(i + dir + models.length) % models.length].id);
          break;
        }
        case "scope": {
          if (name === "A") setView("scope");
          break;
        }
        case "layout": {
          if (name === "A") setView("layout");
          break;
        }
        case "mapping": {
          if (name === "A") setView("mapping");
          break;
        }
        case "identity": {
          const keys = profileKeys;
          const i = Math.max(0, keys.indexOf(m.identity.profile));
          post("/api/identity", {
            identity: { profile: keys[(i + dir + keys.length) % keys.length] },
          });
          break;
        }
        case "own": {
          if (name === "A")
            post("/api/scope", { own: { [item.key]: !item.checked } });
          break;
        }
        case "exclude": {
          if (name === "A") post("/api/scope", { excluded: !item.checked });
          break;
        }
        case "copyFrom": {
          if (name === "A") {
            setCopyWhat(item.what);
            setView("copy");
          }
          break;
        }
        case "broadcast": {
          if (name === "A") broadcast(item.what);
          break;
        }
      }
    },
    [m, models, onClose, profileKeys, post, broadcast],
  );

  const renderItem = useCallback(
    (item, isFocused, onMouseEnter, ref) => (
      <FocusableRow
        ref={ref}
        isFocused={isFocused}
        onMouseEnter={onMouseEnter}
        onClick={() => onAction("A", item)}
      >
        {item.checked === undefined ? (
          <div className={`gps-row ${item.disabled ? "gps-dim" : ""}`}>
            <span>{item.label}</span>
            {item.value !== undefined && (
              <span className={`gps-value ${item.hot ? "gps-game" : ""}`}>
                {item.value}
              </span>
            )}
          </div>
        ) : (
          <div className={item.disabled ? "gps-dim" : ""}>
            <BooleanIcon checked={item.checked}>
              <span className="settings-menu-label">{item.label}</span>
            </BooleanIcon>
          </div>
        )}
      </FocusableRow>
    ),
    [onAction],
  );

  const legend = useMemo(
    () => [
      { button: "A", label: t("Select") },
      { button: "B", label: t("Close"), onClick: onClose },
    ],
    [t, onClose],
  );

  if (error || !m) {
    return (
      <DialogLayout
        title={t("Gamepad Settings")}
        description={error ?? t("No gamepad found. Plug one in.")}
        legendItems={[{ button: "B", label: t("Close"), onClick: onClose }]}
        scrollable={false}
      >
        <RowBasedMenu
          items={[{ label: t("Close") }]}
          renderItem={(item, f, h, ref) => (
            <FocusableRow
              ref={ref}
              isFocused={f}
              onMouseEnter={h}
              onClick={onClose}
            >
              {item.label}
            </FocusableRow>
          )}
          onAction={(name) => (name === "A" || name === "B") && onClose()}
          focusId={GamepadSettingsFocusId}
        />
      </DialogLayout>
    );
  }

  if (view === "scope") {
    const options = [
      [t("All games (default global)"), "default"],
      ...games.map((g) => [
        `${g.title}${m.games.includes(String(g.id)) ? "  •" : ""}`,
        String(g.id),
      ]),
    ];
    return (
      <SelectionMenu
        title={t("Settings for")}
        description={t("• = the game has its own settings")}
        options={options}
        currentValue={scope}
        onSelect={(value) => {
          setScope(value);
          cursor.current = models.length > 1 ? 1 : 0; // the "Settings for" row
          setView("main");
        }}
        onClose={backToMain}
      />
    );
  }

  if (view === "copy") {
    const options = [
      ...(isGame ? [[t("All games (default global)"), "default"]] : []),
      ...games
        .filter((g) => String(g.id) !== scope)
        .map((g) => [
          `${g.title}${m.games.includes(String(g.id)) ? "  •" : ""}`,
          String(g.id),
        ]),
    ];
    return (
      <SelectionMenu
        title={
          copyWhat?.[0] === "mapping"
            ? t("Copy mapping from…")
            : t("Copy layout from…")
        }
        description={t("Into: {{target}}", { target: scopeLabel })}
        options={options}
        currentValue={null}
        showCheckmark={false}
        onSelect={async (from) => {
          await post("/api/copy", { from, to: [scope], what: copyWhat });
          showToast({ title: t("Copied"), type: "info" });
          setView("main");
        }}
        onClose={backToMain}
      />
    );
  }

  if (view === "layout") {
    return (
      <LayoutView
        m={m}
        slots={data.slots}
        live={live}
        scope={scope}
        onBack={backToMain}
        reload={reload}
      />
    );
  }
  if (view === "mapping") {
    return (
      <MappingView
        m={m}
        slots={data.slots}
        live={live}
        scope={scope}
        onBack={backToMain}
        reload={reload}
      />
    );
  }

  return (
    <DialogLayout
      title={t("Gamepad Settings")}
      description={t("Layout and button mapping of your gamepads, per game.")}
      legendItems={legend}
      className="wide"
      scrollable={false}
    >
      <RowBasedMenu
        items={items}
        renderItem={renderItem}
        onAction={onAction}
        focusId={GamepadSettingsFocusId}
        initialSelectedIndex={cursor.current}
        onStateChange={onMenuState}
        itemKey={(item) => item.type + (item.key ?? "") + (item.what ?? "")}
      />
    </DialogLayout>
  );
};

export default GamepadSettings;
