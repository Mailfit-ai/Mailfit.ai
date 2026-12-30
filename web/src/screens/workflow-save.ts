import * as React from "react";
import { ApiError } from "../lib/api";
import { workflowsApi, type Checklist, type Workflow, type WorkflowGraph, type WorkflowSettings } from "../lib/automation";
import { AUTOMATION } from "../../../shared/config";

// The editor's content, saved by itself: a short while after the last change (changes in a row are one save), at
// once when the screen changes or the page closes. Each save carries the version it started from: if the workflow
// was saved elsewhere meanwhile (another tab, another person), the server refuses it and the editor asks what to
// keep. A failed save is tried again a few times, then a button tries again. Undo and redo: Ctrl/Cmd+Z.

export interface Content {
  graph: WorkflowGraph;
  settings: WorkflowSettings;
  name: string;
}

export type SaveState = "saved" | "pending" | "saving" | "retrying" | "error" | "conflict";

const keyOf = (c: Content) => JSON.stringify({ g: c.graph, s: c.settings, n: c.name.trim() });

export function useAutosave({
  id,
  content,
  base,
  readOnly,
  onSaved,
}: {
  id: string;
  content: Content | null;
  // What the server holds (loaded or reloaded): the content and its version.
  base: { content: Content; version: string } | null;
  readOnly: boolean;
  onSaved: (w: Workflow & { checklist: Checklist }) => void;
}) {
  const saved = React.useRef<{ key: string; version: string } | null>(null);
  const current = React.useRef(content);
  const inflight = React.useRef<Promise<void> | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const attempt = React.useRef(0);
  const onSavedRef = React.useRef(onSaved);
  const [state, setState] = React.useState<SaveState>("saved");
  // Bumped by a new base with changes waiting: they are saved on it.
  const [kick, setKick] = React.useState(0);
  const [error, setError] = React.useState<string | null>(null);
  const stateRef = React.useRef(state);
  React.useLayoutEffect(() => {
    current.current = content;
    onSavedRef.current = onSaved;
    stateRef.current = state;
  });

  // A new base (first load, a reload after a conflict): what is saved from now on is compared with it.
  React.useEffect(() => {
    if (!base) return;
    saved.current = { key: keyOf(base.content), version: base.version };
    attempt.current = 0;
    setError(null);
    const waiting = !!current.current && keyOf(current.current) !== saved.current.key;
    stateRef.current = waiting ? "pending" : "saved";
    setState(stateRef.current);
    if (waiting) setKick((k) => k + 1);
  }, [base]);

  // The save itself calls itself again (after a save in progress, after a failure): through this ref.
  const sendRef = React.useRef<(keepalive?: boolean) => Promise<void>>(() => Promise.resolve());
  const dirty = () => !!current.current && !!saved.current && keyOf(current.current) !== saved.current.key;

  const send = React.useCallback(
    (keepalive = false): Promise<void> => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      if (readOnly || !saved.current || !current.current || stateRef.current === "conflict") return Promise.resolve();
      if (inflight.current) return inflight.current.then(() => (dirty() ? sendRef.current(keepalive) : undefined));
      if (!dirty()) return Promise.resolve();
      const c = current.current;
      const key = keyOf(c);
      setState("saving");
      const p = workflowsApi
        .update(
          id,
          { graph: c.graph, settings: c.settings, ...(c.name.trim() ? { name: c.name.trim() } : {}), baseVersion: saved.current.version },
          { keepalive },
        )
        .then((w) => {
          saved.current = { key, version: w.version };
          attempt.current = 0;
          setError(null);
          onSavedRef.current(w);
          setState(dirty() ? "pending" : "saved");
        })
        .catch((e: unknown) => {
          const err = e instanceof ApiError ? e : null;
          setError((e as Error).message);
          if (err?.status === 409 && err.code === "workflowConflict") return setState("conflict");
          // Refused as it is (an invalid graph): trying again changes nothing.
          if (err && err.status >= 400 && err.status < 500) return setState("error");
          const delays = AUTOMATION.workflow.autosaveRetryMs;
          if (attempt.current < delays.length) {
            setState("retrying");
            timer.current = setTimeout(() => void sendRef.current(), delays[attempt.current++]);
          } else setState("error");
        })
        .finally(() => {
          inflight.current = null;
        });
      inflight.current = p;
      return p;
    },
    [id, readOnly],
  );
  React.useLayoutEffect(() => {
    sendRef.current = send;
  }, [send]);

  // Each change: saved a short while after the last one.
  const key = content ? keyOf(content) : "";
  React.useEffect(() => {
    if (!content || readOnly || !saved.current || stateRef.current === "conflict") return;
    if (!dirty()) return;
    if (stateRef.current !== "saving") setState("pending");
    if (timer.current) clearTimeout(timer.current);
    attempt.current = 0;
    timer.current = setTimeout(() => void send(), AUTOMATION.workflow.autosaveDelayMs);
    // key stands for the content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, kick, readOnly, send]);

  // Leaving: the screen changes (the app stays, the save finishes), the page closes (the browser finishes the call).
  React.useEffect(() => {
    const onHide = () => {
      if (dirty()) void send(true);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") onHide();
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      onHide();
      // Changes that could not be saved (refused, conflict): the browser asks before leaving.
      if (dirty() && (stateRef.current === "error" || stateRef.current === "conflict")) e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("visibilitychange", onVisibility);
      onHide();
    };
  }, [send]);

  return {
    state,
    error,
    // Saves now what is not saved yet (before activating, publishing, simulating).
    flush: () => send(),
    retry: () => {
      attempt.current = 0;
      setState("pending");
      return send();
    },
  };
}

// Undo and redo of the editor's changes. Changes in a row to the same field (typing) are one step.
export function useHistory(initial: Content | null) {
  const [content, setContent] = React.useState<Content | null>(initial);
  const past = React.useRef<Content[]>([]);
  const future = React.useRef<Content[]>([]);
  const last = React.useRef<{ at: number; tag: string } | null>(null);
  const contentRef = React.useRef(content);
  React.useLayoutEffect(() => {
    contentRef.current = content;
  });
  // How many steps can be undone and redone (shown by the buttons).
  const [counts, setCounts] = React.useState({ undo: 0, redo: 0 });
  const bump = () => setCounts({ undo: past.current.length, redo: future.current.length });

  // tag: what changes (a field); the same tag within a second joins the previous step.
  const change = React.useCallback((next: Content, tag?: string) => {
    const prev = contentRef.current;
    if (!prev) return setContent(next);
    const now = Date.now();
    const join = !!tag && last.current?.tag === tag && now - last.current.at < 1000;
    if (!join) {
      past.current = [...past.current, prev].slice(-AUTOMATION.workflow.undoDepth);
      future.current = [];
    }
    last.current = { at: now, tag: tag ?? "" };
    contentRef.current = next;
    setContent(next);
    bump();
  }, []);
  const undo = React.useCallback(() => {
    const prev = past.current.pop();
    if (!prev || !contentRef.current) return false;
    future.current.push(contentRef.current);
    last.current = null;
    contentRef.current = prev;
    setContent(prev);
    bump();
    return true;
  }, []);
  const redo = React.useCallback(() => {
    const next = future.current.pop();
    if (!next || !contentRef.current) return false;
    past.current.push(contentRef.current);
    last.current = null;
    contentRef.current = next;
    setContent(next);
    bump();
    return true;
  }, []);
  // A content loaded from the server: no undo across it.
  const reset = React.useCallback((c: Content) => {
    past.current = [];
    future.current = [];
    last.current = null;
    contentRef.current = c;
    setContent(c);
    bump();
  }, []);
  return { content, change, undo, redo, reset, canUndo: counts.undo > 0, canRedo: counts.redo > 0, current: contentRef };
}
