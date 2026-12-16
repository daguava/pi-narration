import { NARRATION_NAMESPACE, NARRATION_METADATA_VERSION, } from "../shared/narration.js";
import { plainNarrationText, renderInlineMarkdown } from "./markdown.js";
const POLL_ACTIVE_MS = 1_000;
const POLL_IDLE_MS = 4_000;
const FETCH_TIMEOUT_MS = 5_000;
const TICK_MS = 1_000;
const DOCK_GAP = 6;
// Reserve a fixed band: measuring the dock makes the composer jump when it appears.
const DOCK_BAND = 18;
const INDICATOR_PROBE_MS = 5_000;
const FALLBACK_COMPOSER = 120;
const DONE_STRIP_KEY = "__done-strip__";
// The end-of-work retrospective shows briefly, then yields to the last live line.
const RETRO_AUTOHIDE_MS = 10_000;
const STYLE = `
:host { all: initial; position: fixed; left: 0; right: 0; z-index: 40; display: flex; justify-content: center; pointer-events: none; }
.wrap { width: 100%; display: flex; justify-content: center; pointer-events: none; }
.panel { width: 100%; box-sizing: border-box; padding: 4px 12px; border-radius: 9px;
  background: color-mix(in srgb, var(--pi-bg, #101418) 90%, transparent); color: var(--pi-text-secondary, #b9c0c7);
  font: 12px/18px var(--pi-font, system-ui, sans-serif); box-shadow: 0 1px 0 color-mix(in srgb, var(--pi-border, #333) 60%, transparent); }
.list { display: grid; gap: 2px; }
.row { display: flex; align-items: center; gap: 8px; min-width: 0; border-radius: 6px; }
/* Zebra: the main row stays clean, subagent rows alternate a subtle surface tint. */
.row:nth-child(even) { background: color-mix(in srgb, var(--pi-surface-hover, var(--pi-border, #2a2f36)) 52%, transparent); }
/* Fixed gutters keep every row's text centered on the same axis. */
.name { flex: 0 0 auto; max-width: 22%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pi-muted, #6b7280); font-size: 11px; }
/* Align text across rows only while subagent rows participate. */
.list.has-subagents .row > .name { flex: 0 0 22%; }
.slot { flex: 1 1 auto; min-width: 0; height: 36px; display: flex; align-items: center; justify-content: center; }
.text { max-height: 36px; min-width: 0; display: -webkit-box; overflow: hidden; text-overflow: ellipsis; -webkit-box-orient: vertical;
  -webkit-line-clamp: 2; text-align: center; unicode-bidi: plaintext; color: var(--pi-text-secondary, #b9c0c7); }
.text.retro { white-space: pre-wrap; -webkit-line-clamp: 6; max-height: 108px; }
.text strong { font-weight: 600; }
.text em { font-style: italic; }
.text del { text-decoration: line-through; color: var(--pi-muted, #6b7280); }
.text code { font-family: var(--pi-mono, ui-monospace, SFMono-Regular, monospace); font-size: 0.92em; padding: 0 3px; border-radius: 3px;
  background: color-mix(in srgb, var(--pi-border-muted, var(--pi-border, #333)) 55%, transparent); }
.text.shimmer { animation: breathe 2.4s ease-in-out infinite; }
.elapsed { flex: 0 0 auto; min-width: 34px; text-align: right; color: var(--pi-dim, #6b7280); font-size: 11px; font-variant-numeric: tabular-nums; }
.mark { flex: 0 0 14px; display: flex; justify-content: center; line-height: 1; }
.check { color: var(--pi-success, #008c82); }
.end { color: var(--pi-muted, #6b7280); }
/* Completed subagents collapse into one muted strip; names carry the detail in the tooltip. */
.row.done-strip { background: transparent; }
.row.done-strip .name, .row.done-strip .elapsed { display: none; }
.row.done-strip .slot { height: auto; justify-content: flex-start; }
.row.done-strip .text { -webkit-line-clamp: 1; max-height: 18px; text-align: left; color: var(--pi-muted, #6b7280); font-size: 10px; }
@supports ((-webkit-background-clip: text) or (background-clip: text)) {
  .text.shimmer { color: transparent; background-image: linear-gradient(100deg, var(--pi-text-secondary, #b9c0c7) 20%, var(--pi-text, #e6edf3) 45%, var(--pi-text-secondary, #b9c0c7) 70%);
    background-position: 130% 0; background-size: 220% 100%; -webkit-background-clip: text; background-clip: text; animation: shine 2.4s linear infinite; }
}
@keyframes shine { 0% { background-position: 130% 0; } 100% { background-position: -30% 0; } }
@keyframes breathe { 0%, 100% { opacity: 0.55; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .text.shimmer { animation: none; background-image: none; color: var(--pi-text-secondary, #b9c0c7); } }
`;
function deepFind(selector) {
    const walk = (root) => {
        const direct = root.querySelector(selector);
        if (direct instanceof HTMLElement)
            return direct;
        for (const element of root.querySelectorAll("*")) {
            if (element.shadowRoot) {
                const found = walk(element.shadowRoot);
                if (found)
                    return found;
            }
        }
        return null;
    };
    return walk(document);
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseRow(value) {
    if (!isRecord(value))
        return undefined;
    const status = value["status"];
    if (status !== "active" && status !== "complete" && status !== "failed" && status !== "cancelled")
        return undefined;
    if (typeof value["sessionId"] !== "string" || typeof value["startedAt"] !== "number")
        return undefined;
    return {
        sessionId: value["sessionId"],
        name: typeof value["name"] === "string" ? value["name"] : "Agent",
        subagent: value["subagent"] === true,
        status,
        ...(typeof value["summary"] === "string" ? { summary: value["summary"] } : {}),
        ...(typeof value["summaryAt"] === "number" ? { summaryAt: value["summaryAt"] } : {}),
        startedAt: value["startedAt"],
        ...(typeof value["completedAt"] === "number" ? { completedAt: value["completedAt"] } : {}),
        ...(typeof value["retrospective"] === "string" ? { retrospective: value["retrospective"] } : {}),
        retrospectiveState: value["retrospectiveState"] === "ready" || value["retrospectiveState"] === "pending" || value["retrospectiveState"] === "failed"
            ? value["retrospectiveState"]
            : "none",
    };
}
function parseRecord(metadata) {
    if (!isRecord(metadata))
        return undefined;
    const namespaced = metadata[NARRATION_NAMESPACE];
    if (!isRecord(namespaced) || namespaced["v"] !== NARRATION_METADATA_VERSION)
        return undefined;
    if (typeof namespaced["sessionId"] !== "string" || typeof namespaced["executionId"] !== "string")
        return undefined;
    const agent = parseRow(namespaced["agent"]);
    if (agent === undefined)
        return undefined;
    return {
        v: NARRATION_METADATA_VERSION,
        sessionId: namespaced["sessionId"],
        executionId: namespaced["executionId"],
        updatedAt: typeof namespaced["updatedAt"] === "number" ? namespaced["updatedAt"] : Date.now(),
        agent,
        metrics: { succeeded: 0, failed: 0, suppressedDuplicates: 0, skippedUnchanged: 0 },
    };
}
/** The host normalizes trailing separators before comparing child paths. */
function normalizeSessionPath(value) {
    return value.replace(/\\/gu, "/").replace(/\/+$/u, "");
}
function parseSessionRows(value) {
    if (!Array.isArray(value))
        return [];
    return value.flatMap((item) => {
        if (!isRecord(item) || typeof item["id"] !== "string")
            return [];
        return [{
                id: item["id"],
                ...(typeof item["path"] === "string" ? { path: item["path"] } : {}),
                ...(typeof item["parentSessionPath"] === "string" ? { parentSessionPath: item["parentSessionPath"] } : {}),
                ...(item["agentSubsession"] === true ? { agentSubsession: true } : {}),
                ...(item["metadata"] === undefined ? {} : { metadata: item["metadata"] }),
            }];
    });
}
function elapsedLabel(ms) {
    const total = Math.max(0, Math.floor(ms / 1_000));
    const minutes = Math.floor(total / 60);
    return minutes === 0 ? `${String(total)}s` : `${String(minutes)}:${String(total % 60).padStart(2, "0")}`;
}
class NarrationOverlay {
    host;
    panel;
    list;
    views = new Map();
    rows = [];
    retroShownAt = new Map();
    hasSubagents = false;
    selectedSessionId;
    selection;
    pollTimer;
    pollAbort;
    polling = false;
    epoch = 0;
    tickTimer;
    resizeObserver;
    composer;
    reservedComposer;
    indicator;
    indicatorProbeAt = 0;
    originalMargin = "";
    marginReserved = false;
    disposed = false;
    constructor() {
        this.host = document.createElement("div");
        this.host.dataset.plugin = "pi-narration";
        this.host.style.display = "none";
        const shadow = this.host.attachShadow({ mode: "open" });
        const style = document.createElement("style");
        style.textContent = STYLE;
        this.panel = document.createElement("div");
        this.panel.className = "wrap";
        const card = document.createElement("div");
        card.className = "panel";
        card.setAttribute("role", "list");
        card.setAttribute("aria-label", "Live activity narration");
        this.list = document.createElement("div");
        this.list.className = "list";
        card.appendChild(this.list);
        this.panel.appendChild(card);
        shadow.append(style, this.panel);
        document.body.appendChild(this.host);
    }
    start(selection) {
        if (this.disposed)
            return;
        this.selection = selection;
        this.selectedSessionId = selection?.getSnapshot()?.selectedSession?.id;
        this.tickTimer = setInterval(() => { this.tick(); }, TICK_MS);
        this.schedulePoll(0);
    }
    updateSelection(selection) {
        if (this.selectedSessionId === selection.selectedSession?.id)
            return;
        this.selectedSessionId = selection.selectedSession?.id;
        this.epoch += 1;
        this.clearRows();
        if (this.pollTimer !== undefined) {
            clearTimeout(this.pollTimer);
            this.pollTimer = undefined;
        }
        this.pollAbort?.abort();
        if (!this.polling)
            void this.poll();
    }
    dispose() {
        this.disposed = true;
        this.pollAbort?.abort();
        if (this.pollTimer !== undefined)
            clearTimeout(this.pollTimer);
        if (this.tickTimer !== undefined)
            clearInterval(this.tickTimer);
        this.resizeObserver?.disconnect();
        this.restoreComposer();
        this.host.remove();
    }
    schedulePoll(delay) {
        if (this.disposed)
            return;
        if (this.pollTimer !== undefined)
            clearTimeout(this.pollTimer);
        this.pollTimer = setTimeout(() => { this.pollTimer = undefined; void this.poll(); }, delay);
        this.pollTimer.unref?.();
    }
    async poll() {
        if (this.disposed || this.polling)
            return;
        if (typeof document !== "undefined" && document.hidden) {
            this.schedulePoll(POLL_IDLE_MS);
            return;
        }
        const snapshot = this.selection?.getSnapshot();
        const session = snapshot?.selectedSession;
        if (session === undefined || session.id !== this.selectedSessionId) {
            this.schedulePoll(POLL_IDLE_MS);
            return;
        }
        const epoch = this.epoch;
        this.polling = true;
        const controller = new AbortController();
        this.pollAbort = controller;
        const timeout = setTimeout(() => { controller.abort(); }, FETCH_TIMEOUT_MS);
        timeout.unref?.();
        let nextDelay = POLL_IDLE_MS;
        try {
            const machineId = snapshot?.selectedMachine?.id ?? "local";
            const endpoint = `api/machines/${encodeURIComponent(machineId)}/sessions?cwd=${encodeURIComponent(session.cwd)}`;
            const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
            if (this.disposed || epoch !== this.epoch)
                return;
            if (!response.ok)
                return;
            const sessions = parseSessionRows(await response.json());
            if (this.disposed || epoch !== this.epoch)
                return;
            const own = sessions.find((row) => row.id === session.id);
            const ownRecord = own === undefined ? undefined : parseRecord(own.metadata);
            if (ownRecord === undefined) {
                this.applyRows([]);
                return;
            }
            const parentStarted = ownRecord.agent.startedAt;
            const ownPath = own?.path === undefined ? undefined : normalizeSessionPath(own.path);
            const children = sessions
                .filter((row) => row.id !== session.id && row.agentSubsession === true && ownPath !== undefined && row.parentSessionPath !== undefined && normalizeSessionPath(row.parentSessionPath) === ownPath)
                .flatMap((row) => {
                const record = parseRecord(row.metadata);
                return record === undefined ? [] : [record];
            })
                .filter((record) => record.agent.status === "active" || record.agent.startedAt >= parentStarted)
                .map((record) => record.agent)
                .sort((left, right) => left.startedAt - right.startedAt || left.sessionId.localeCompare(right.sessionId));
            this.applyRows([ownRecord.agent, ...children]);
            nextDelay = this.rows.some((row) => row.status === "active") ? POLL_ACTIVE_MS : POLL_IDLE_MS;
        }
        catch {
            // Keep the last snapshot: a transient fetch failure must not invent progress.
        }
        finally {
            clearTimeout(timeout);
            this.polling = false;
            this.pollAbort = undefined;
            // A selection switch aborted an old poll: repoll immediately for the new session.
            if (!this.disposed)
                this.schedulePoll(this.epoch === epoch ? nextDelay : 0);
        }
    }
    applyRows(rows) {
        if (this.disposed)
            return;
        const visible = rows.filter((row) => {
            if ((row.summary ?? "") !== "")
                return true;
            // Child retrospectives are intentionally shown only in the child's own view.
            return row.sessionId === this.selectedSessionId && row.retrospective !== undefined && row.retrospectiveState === "ready";
        });
        this.rows = visible;
        if (visible.length === 0) {
            this.hide();
            return;
        }
        this.show();
        this.hasSubagents = visible.some((row) => row.subagent);
        this.list.classList.toggle("has-subagents", this.hasSubagents);
        const keep = new Set(visible.map((row) => row.sessionId));
        for (const [sessionId, view] of this.views) {
            if (keep.has(sessionId) || sessionId === DONE_STRIP_KEY)
                continue;
            view.root.remove();
            this.views.delete(sessionId);
        }
        // Main row, then active children, then failed/cancelled children; completed children
        // collapse into a single muted strip at the bottom so finished work stops stacking.
        const children = visible.filter((row) => row.sessionId !== this.selectedSessionId);
        const orderedRows = [
            ...visible.filter((row) => row.sessionId === this.selectedSessionId),
            ...children.filter((row) => row.status === "active"),
            ...children.filter((row) => row.status === "failed" || row.status === "cancelled"),
        ];
        const doneChildren = children.filter((row) => row.status === "complete");
        const ordered = [];
        for (const row of orderedRows) {
            let view = this.views.get(row.sessionId);
            if (view === undefined) {
                view = this.createRow();
                this.views.set(row.sessionId, view);
            }
            ordered.push(view);
            this.renderRow(row, view);
        }
        if (doneChildren.length > 0)
            ordered.push(this.renderDoneStrip(doneChildren));
        else {
            const strip = this.views.get(DONE_STRIP_KEY);
            if (strip !== undefined) {
                strip.root.remove();
                this.views.delete(DONE_STRIP_KEY);
            }
        }
        // Only touch DOM order when it changed: replaceChildren restarts CSS animations.
        const current = [...this.list.children];
        if (current.length !== ordered.length || ordered.some((view, index) => current[index] !== view.root)) {
            this.list.replaceChildren(...ordered.map((view) => view.root));
        }
        this.dock();
    }
    createRow() {
        const root = document.createElement("div");
        root.className = "row";
        root.setAttribute("role", "listitem");
        const name = document.createElement("span");
        name.className = "name";
        const slot = document.createElement("span");
        slot.className = "slot";
        const text = document.createElement("span");
        text.className = "text";
        text.setAttribute("dir", "auto");
        slot.appendChild(text);
        const elapsed = document.createElement("span");
        elapsed.className = "elapsed";
        const mark = document.createElement("span");
        mark.className = "mark";
        root.append(name, slot, elapsed, mark);
        return { root, name, slot, text, elapsed, mark };
    }
    renderRow(row, view) {
        const active = row.status === "active";
        const ownThread = row.sessionId === this.selectedSessionId;
        const retroEligible = ownThread && !active && row.retrospectiveState === "ready";
        let retro = retroEligible ? row.retrospective : undefined;
        if (retro !== undefined) {
            // Show the retrospective once, then hide it after a short window.
            const shownAt = this.retroShownAt.get(row.sessionId);
            if (shownAt === undefined)
                this.retroShownAt.set(row.sessionId, Date.now());
            else if (Date.now() - shownAt >= RETRO_AUTOHIDE_MS)
                retro = undefined;
        }
        else {
            this.retroShownAt.delete(row.sessionId);
        }
        const text = retro ?? row.summary ?? "";
        // The main row labels its gutter only when a subagent gutter exists to match.
        const name = row.subagent ? row.name : this.hasSubagents ? "Main session" : "";
        const stamp = `${row.status}|${text}|${name}|${retro === undefined ? "0" : "1"}`;
        if (view.stamp !== stamp) {
            view.stamp = stamp;
            if (view.name.textContent !== name)
                view.name.textContent = name;
            view.name.title = name === "" ? row.name : name;
            renderInlineMarkdown(view.text, text);
            view.text.title = plainNarrationText(text);
            view.text.classList.toggle("shimmer", active);
            view.text.classList.toggle("retro", retro !== undefined);
            view.slot.style.height = retro === undefined ? "36px" : "auto";
            this.renderStatus(row, view);
        }
        this.renderTimer(row, view);
    }
    renderDoneStrip(done) {
        let view = this.views.get(DONE_STRIP_KEY);
        if (view === undefined) {
            view = this.createRow();
            view.root.classList.add("done-strip");
            this.views.set(DONE_STRIP_KEY, view);
        }
        const stamp = done.map((row) => `${row.name}|${row.summary ?? ""}`).join(";");
        if (view.stamp !== stamp) {
            view.stamp = stamp;
            // Names are plain text; their final summaries live in the tooltip.
            view.text.textContent = done.map((row) => row.name).join(", ");
            const title = done.map((row) => {
                const summary = plainNarrationText(row.summary ?? "");
                return summary === "" ? row.name : `${row.name} — ${summary}`;
            }).join("; ");
            view.root.title = title;
            view.text.title = title;
            view.text.classList.remove("shimmer", "retro");
            view.slot.style.height = "auto";
            const check = document.createElement("span");
            check.className = "check";
            check.textContent = "✓";
            check.setAttribute("role", "img");
            check.setAttribute("aria-label", `${String(done.length)} subagents completed`);
            view.mark.replaceChildren(check);
        }
        return view;
    }
    renderStatus(row, view) {
        if (row.status === "complete") {
            const check = document.createElement("span");
            check.className = "check";
            check.textContent = "✓";
            check.setAttribute("role", "img");
            check.setAttribute("aria-label", "Completed");
            view.mark.replaceChildren(check);
        }
        else if (row.status === "failed" || row.status === "cancelled") {
            const end = document.createElement("span");
            end.className = "end";
            end.textContent = "✕";
            end.setAttribute("role", "img");
            end.setAttribute("aria-label", row.status === "failed" ? "Failed" : "Cancelled");
            view.mark.replaceChildren(end);
        }
        else {
            view.mark.replaceChildren();
        }
    }
    renderTimer(row, view) {
        const elapsed = Math.max(0, (row.completedAt ?? Date.now()) - row.startedAt);
        view.elapsed.textContent = elapsedLabel(elapsed);
    }
    tick() {
        if (this.disposed)
            return;
        for (const row of this.rows) {
            const view = this.views.get(row.sessionId);
            if (view === undefined)
                continue;
            this.renderTimer(row, view);
            // Re-render once a shown retrospective passes its auto-hide window; polling
            // may have backed off to idle by then.
            if (row.sessionId === this.selectedSessionId && row.status !== "active" && row.retrospectiveState === "ready") {
                const shownAt = this.retroShownAt.get(row.sessionId);
                if (shownAt !== undefined && Date.now() - shownAt >= RETRO_AUTOHIDE_MS)
                    this.renderRow(row, view);
            }
        }
        if (this.rows.some((row) => row.status === "active"))
            this.dock();
    }
    hide() {
        this.rows = [];
        this.host.style.display = "none";
        this.restoreComposer();
    }
    show() {
        this.host.style.display = "flex";
    }
    clearRows() {
        this.rows = [];
        this.views.clear();
        this.retroShownAt.clear();
        this.list.replaceChildren();
        this.hide();
    }
    dock() {
        if (this.disposed)
            return;
        if (this.composer === undefined || !this.composer.isConnected) {
            const found = deepFind("prompt-editor");
            this.composer = found ?? undefined;
            if (this.composer !== undefined) {
                this.resizeObserver?.disconnect();
                this.resizeObserver = new ResizeObserver(() => { this.dock(); });
                this.resizeObserver.observe(this.composer);
            }
        }
        const composerRect = this.composer?.getBoundingClientRect();
        const composerTop = composerRect?.top;
        // The compact activity indicator floats across the composer border; dock above
        // its top edge so narration never covers the "message started/receiving" line.
        // Probe sparingly: the full-document walk is expensive on the active-work hot path.
        if (this.indicator === undefined || !this.indicator.isConnected) {
            const now = Date.now();
            if (now - this.indicatorProbeAt >= INDICATOR_PROBE_MS) {
                this.indicatorProbeAt = now;
                this.indicator = deepFind(".activity-dock") ?? undefined;
            }
        }
        const indicatorRect = this.indicator?.getBoundingClientRect();
        const overlayHeight = this.panel.getBoundingClientRect().height || 46;
        const dockVisible = indicatorRect !== undefined && indicatorRect.height > 0;
        // Prefer the reserved band between the dock and the composer; fall back above
        // the dock when the band is too short for the rows.
        const fitsBelowDock = dockVisible && typeof composerTop === "number"
            && composerTop - DOCK_GAP - overlayHeight >= indicatorRect.bottom;
        const ceiling = typeof composerTop !== "number"
            ? undefined
            : dockVisible && !fitsBelowDock
                ? Math.min(composerTop, indicatorRect.top)
                : composerTop;
        const bottom = ceiling === undefined ? FALLBACK_COMPOSER : innerHeight - ceiling + DOCK_GAP;
        this.host.style.bottom = `${String(Math.max(0, bottom))}px`;
        // Match the composer column exactly instead of spanning the whole viewport.
        this.host.style.left = composerRect === undefined ? "0px" : `${String(Math.round(composerRect.left))}px`;
        this.host.style.right = composerRect === undefined ? "0px" : `${String(Math.max(0, Math.round(innerWidth - composerRect.right)))}px`;
        const height = this.panel.getBoundingClientRect().height || 46;
        // Reserve a fixed dock band so the composer never jumps when the indicator appears.
        const reserve = `${String(Math.round(height + DOCK_GAP + DOCK_BAND))}px`;
        if (this.composer !== undefined && this.composer.style.marginTop !== reserve) {
            if (!this.marginReserved)
                this.originalMargin = this.composer.style.marginTop;
            this.marginReserved = true;
            this.reservedComposer = this.composer;
            this.composer.style.marginTop = reserve;
        }
    }
    restoreComposer() {
        const target = this.reservedComposer?.isConnected === true ? this.reservedComposer : this.composer;
        if (target !== undefined && this.marginReserved) {
            target.style.marginTop = this.originalMargin;
            this.originalMargin = "";
            this.marginReserved = false;
        }
        this.reservedComposer = undefined;
    }
}
const plugin = {
    apiVersion: 5,
    name: "Narration",
    activate(context) {
        const overlay = new NarrationOverlay();
        const unsubscribe = context.selection?.subscribe((snapshot) => { overlay.updateSelection(snapshot); });
        overlay.start(context.selection);
        return {
            contributions: {},
            dispose: () => {
                unsubscribe?.();
                overlay.dispose();
            },
        };
    },
};
export default plugin;
