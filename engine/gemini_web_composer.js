(() => {
    "use strict";

    const STYLE_ID = "agy-gemini-web-composer-style";
    const BTN_CLASS = "agy-gw-toggle";
    const ATTACH_BTN_CLASS = "agy-gw-attach-btn";
    const MODEL_BTN_CLASS = "agy-gw-model-btn";
    const ATTACH_STRIP_ID = "agy-gw-attach-strip";
    const MENTION_POP_ID = "agy-gw-mention-pop";
    const FILE_INPUT_ID = "agy-gw-file-input";
    const INLINE_THREAD_ID = "agy-gw-inline-thread";
    const FALLBACK_CANVAS_ID = "agy-gw-canvas";
    const MENU_ID = "agy-gw-ctx-menu";
    const MODEL_MENU_ID = "agy-gw-model-menu";
    const AISTUDIO_MODAL_ID = "agy-gw-aistudio-modal";
    const STORAGE_KEY = "agy_gemini_web_mode_v1";
    const HISTORY_KEY = "agy_gemini_web_turns_by_conv_v2";
    const BRIDGE_BASE = "http://127.0.0.1:8788";
    const getBridgeToken = () => (typeof window.__AGY_BRIDGE_TOKEN__ === "string" ? window.__AGY_BRIDGE_TOKEN__.trim() : "");
    const bridgeHeaders = (extra = {}) => {
        const h = { ...extra };
        const tok = getBridgeToken();
        if (tok) h["Authorization"] = `Bearer ${tok}`;
        return h;
    };

    if (typeof window.__AGY_GEMINI_WEB_COMPOSER_REMOVE__ === "function") {
        try { window.__AGY_GEMINI_WEB_COMPOSER_REMOVE__(); } catch (_) {}
    }
    ["agy-gw-drawer", INLINE_THREAD_ID, FALLBACK_CANVAS_ID, MENU_ID, MODEL_MENU_ID, AISTUDIO_MODAL_ID, ATTACH_STRIP_ID, MENTION_POP_ID, FILE_INPUT_ID, STYLE_ID].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.remove();
    });

    let active = false;
    try { active = localStorage.getItem(STORAGE_KEY) === "1"; } catch (_) {}
    let busy = false;
    let activeTurn = null;
    let activeTurnConvId = "";
    let stopRequested = false;
    let chromeVisible = false;
    let mcpAlias = "antigravity";
    let geminiModel = "helium";
    let geminiEffort = "medium";
    let aiStudioProfiles = [];
    let aiStudioDefaultModels = [
        { id: "gemini-helium", displayName: "Gemini Helium" },
        { id: "gemini-4-neon", displayName: "Gemini 4 Neon" },
        { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
        { id: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen" },
        { id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
        { id: "gemini-3.6-flash", displayName: "Gemini 3.6 Flash" },
        { id: "gemini-3.5-flash-lite", displayName: "Gemini 3.5 Flash-Lite" },
    ];
    let switchingModel = false;
    let modelSwitchSeq = 0;
    let busEpoch = "";
    let prevConvId = "";
    let lastNewChatAt = 0;
    let draftTimer = null;
    let lastMirroredDraft = "";
    let pendingAttachments = [];
    let pendingMentions = [];
    let mentionResults = [];
    let mentionActiveIdx = 0;
    let mentionQueryToken = "";
    let mentionFetchSeq = 0;

    // Dọn các lượt bị treo pending:true từ phiên cũ (tránh kẹt "Working 9999s" nhưng không ép cứng "Stopped after 30s")
    const sanitizeStalePendingTurns = (mapObj, opts = {}) => {
        if (!mapObj || typeof mapObj !== "object") return false;
        let changed = false;
        const now = Date.now();
        const activeId = activeTurn ? activeTurn.id : null;
        const graceMs = Number(opts.graceMs || 0);
        for (const list of Object.values(mapObj)) {
            if (!Array.isArray(list)) continue;
            for (const t of list) {
                if (t && t.pending && t.id !== activeId) {
                    const started = Number(t.startedAt || t.id || now);
                    let lastAct = started;
                    if (Array.isArray(t.tools) && t.tools.length) {
                        for (const tk of t.tools) {
                            const ts = Number((tk && (tk.finishedAt || tk.timestamp || tk.startedAt)) || 0);
                            if (ts > lastAct) lastAct = ts;
                        }
                    }
                    if (graceMs > 0 && now - lastAct < graceMs) {
                        continue;
                    }
                    t.pending = false;
                    const hasRealReply = Boolean(t.reply && String(t.reply).trim() && t.reply !== "(Đã dừng)");
                    if (hasRealReply) {
                        t.stopped = false;
                    } else {
                        t.stopped = true;
                    }
                    // Ưu tiên timestamp thực tế cuối cùng từ tool/finish thay vì ép cứng +30000ms (30s)
                    let lastTs = Number(t.finishedAt || 0);
                    if (!lastTs && Array.isArray(t.tools) && t.tools.length) {
                        for (const tk of t.tools) {
                            const ts = Number((tk && (tk.finishedAt || tk.timestamp || tk.startedAt)) || 0);
                            if (ts > lastTs) lastTs = ts;
                        }
                    }
                    if (!lastTs || lastTs < started) {
                        lastTs = now;
                    }
                    t.finishedAt = lastTs;
                    t.elapsedSec = Math.max(1, Math.min(3600, Math.round((t.finishedAt - started) / 1000)));
                    if (Array.isArray(t.plan) && t.plan.length) {
                        t.plan = t.plan.map((st) =>
                            st.status === "in_progress"
                                ? { ...st, status: hasRealReply ? "done" : "skipped" }
                                : st
                        );
                    }
                    changed = true;
                }
            }
        }
        return changed;
    };

    // Lưu lịch sử bền vững theo conversationId vào localStorage (giữ nguyên khi tắt/mở lại Antigravity)
    let turnsByConv = {};
    try {
        const fromLs = localStorage.getItem(HISTORY_KEY);
        const saved = fromLs || sessionStorage.getItem(HISTORY_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed && typeof parsed === "object") {
                turnsByConv = parsed;
                // Giữ lại các lượt pending gần đây (tính theo hoạt động cuối, tối đa 60 phút) để pollOrphanPendingOnce hỏi Bridge trước khi chốt stale
                const cleaned = sanitizeStalePendingTurns(turnsByConv, { graceMs: 60 * 60 * 1000 });
                if (!fromLs || cleaned) localStorage.setItem(HISTORY_KEY, JSON.stringify(turnsByConv));
            }
        }
    } catch (_) {}

    const getConvId = () => {
        const m = (location.pathname || "").match(/\/c\/([a-f0-9-]{8,64})/i);
        return m ? m[1] : "new";
    };

    const getTurns = (cid = getConvId()) => {
        if (!Array.isArray(turnsByConv[cid])) turnsByConv[cid] = [];
        return turnsByConv[cid];
    };

    const writeHistoryLocal = (slimMap) => {
        try {
            localStorage.setItem(HISTORY_KEY, JSON.stringify(slimMap));
            return;
        } catch (_) {}
        // QuotaExceededError fallback: strip heavy base64 thumbs & trim tool outputs for localStorage
        try {
            const lite = {};
            for (const [k, list] of Object.entries(slimMap)) {
                lite[k] = list.slice(-25).map((t) => ({
                    ...t,
                    attachments: Array.isArray(t.attachments)
                        ? t.attachments.map((a) => ({ ...a, thumbDataUrl: "" }))
                        : [],
                    tools: Array.isArray(t.tools)
                        ? t.tools.map((tk) => ({
                            ...tk,
                            output: typeof tk.output === "string" ? tk.output.slice(0, 300) : "",
                        }))
                        : [],
                }));
            }
            localStorage.setItem(HISTORY_KEY, JSON.stringify(lite));
        } catch (_) {}
    };

    let historySaveTimer = null;
    let activePollTimer = null;
    let recoveryPollTimer = null;
    const persistTurns = (immediate = false) => {
        try {
            const entries = Object.entries(turnsByConv)
                .filter(([, v]) => Array.isArray(v) && v.length)
                .slice(-50);
            const slim = {};
            for (const [k, v] of entries) {
                slim[k] = v.slice(-60);
            }
            writeHistoryLocal(slim);
            const pushToBridge = () => {
                fetch(`${BRIDGE_BASE}/gemini/history`, {
                    method: "POST",
                    headers: bridgeHeaders({ "Content-Type": "application/json" }),
                    body: JSON.stringify({ turnsByConv: slim }),
                }).catch(() => {});
            };
            clearTimeout(historySaveTimer);
            if (immediate) {
                pushToBridge();
            } else {
                historySaveTimer = setTimeout(pushToBridge, 180);
            }
        } catch (_) {}
    };

    const loadHistoryFromBridge = async () => {
        try {
            const res = await fetch(`${BRIDGE_BASE}/gemini/history`, {
                headers: bridgeHeaders(),
            });
            const data = await res.json();
            if (!data || !data.ok || !data.turnsByConv || typeof data.turnsByConv !== "object") return;
            let merged = false;
            for (const [cid, savedList] of Object.entries(data.turnsByConv)) {
                if (!Array.isArray(savedList) || !savedList.length) continue;
                const localList = Array.isArray(turnsByConv[cid]) ? turnsByConv[cid] : [];
                if (!localList.length) {
                    const seenSaved = new Set();
                    turnsByConv[cid] = savedList
                        .filter((x) => x && !seenSaved.has(x.id) && (seenSaved.add(x.id), true))
                        .sort((a, b) => Number(a.startedAt || a.id || 0) - Number(b.startedAt || b.id || 0));
                    merged = true;
                } else {
                    const seen = new Set(localList.map((x) => x.id));
                    const extra = savedList.filter((x) => x && !seen.has(x.id));
                    if (extra.length) {
                        turnsByConv[cid] = [...extra, ...localList].sort((a, b) => Number(a.startedAt || a.id || 0) - Number(b.startedAt || b.id || 0));
                        merged = true;
                    }
                }
            }
            if (merged) {
                const cleaned = sanitizeStalePendingTurns(turnsByConv, { graceMs: 60 * 60 * 1000 });
                writeHistoryLocal(turnsByConv);
                if (cleaned) persistTurns(true);
                renderTurns(false);
            }
            // Kiểm tra và tự nối lại polling cho các lượt pending khi bị hot-reload/reload giữa chừng
            const findOrphanPendingTurns = () => {
                const resList = [];
                for (const list of Object.values(turnsByConv)) {
                    if (!Array.isArray(list)) continue;
                    for (const t of list) {
                        if (t && t.pending && (!activeTurn || t.id !== activeTurn.id)) {
                            resList.push(t);
                        }
                    }
                }
                return resList;
            };

            const applyRecoveredEvents = (t, evList) => {
                const tid = String(t.id || "");
                const mine = evList.filter((e) => e && String(e.turnId || "") === tid);
                if (!mine.length) return false;
                let changed = false;
                if (!Array.isArray(t.tools)) t.tools = [];
                for (const ev of mine) {
                    if (ev.kind === "status" && ev.text && t.status !== ev.text) {
                        t.status = ev.text;
                        changed = true;
                    } else if (ev.kind === "plan" && Array.isArray(ev.steps)) {
                        t.plan = ev.steps;
                        if (ev.focus) t.status = ev.focus;
                        changed = true;
                    } else if (ev.kind === "tool" && ev.tool) {
                        if (!(ev.callId && t.tools.some((x) => x.callId === ev.callId))) {
                            t.tools.push({
                                callId: ev.callId || "",
                                tool: ev.tool,
                                args: ev.args || {},
                                resolvedPath: ev.resolvedPath || "",
                                output: "",
                                added: 0,
                                removed: 0,
                            });
                            changed = true;
                        }
                    } else if (ev.kind === "tool_done") {
                        const match = (ev.callId && t.tools.find((x) => x.callId === ev.callId)) || t.tools[t.tools.length - 1];
                        if (match) {
                            if (ev.resolvedPath) match.resolvedPath = ev.resolvedPath;
                            if (ev.output) match.output = ev.output;
                            if (ev.added) match.added = ev.added;
                            if (ev.removed) match.removed = ev.removed;
                            changed = true;
                        }
                    } else if (ev.kind === "image" && ev.path) {
                        if (!Array.isArray(t.images)) t.images = [];
                        if (!t.images.some((im) => im.path === ev.path)) {
                            t.images.push({ path: ev.path, name: ev.name || "image.png", caption: ev.caption || "" });
                            changed = true;
                        }
                    }
                }
                const replies = mine
                    .filter((e) => e.kind === "assistant" && e.text)
                    .map((e) => String(e.text).trim())
                    .filter(Boolean);
                if (replies.length) {
                    t.reply = replies.join("\n\n");
                    t.pending = false;
                    t.stopped = false;
                    const lastEv = mine[mine.length - 1];
                    const started = Number(t.startedAt || t.id || Date.now());
                    t.finishedAt = Number((lastEv && lastEv.timestamp) || Date.now());
                    t.elapsedSec = Math.max(1, Math.round((t.finishedAt - started) / 1000));
                    if (Array.isArray(t.plan) && t.plan.length) {
                        t.plan = t.plan.map((st) =>
                            st.status === "in_progress" || st.status === "pending" ? { ...st, status: "done" } : st
                        );
                    }
                    changed = true;
                }
                return changed;
            };

            let orphanIdleChecks = 0;
            let orphanFetchErrors = 0;
            const pollOrphanPendingOnce = async () => {
                const orphans = findOrphanPendingTurns();
                if (!orphans.length) {
                    if (recoveryPollTimer) {
                        clearInterval(recoveryPollTimer);
                        recoveryPollTimer = null;
                    }
                    return;
                }
                try {
                    const evRes = await fetch(`${BRIDGE_BASE}/gemini/events?since=0`, { headers: bridgeHeaders() });
                    const evData = await evRes.json().catch(() => null);
                    orphanFetchErrors = 0;
                    const evList = evData && Array.isArray(evData.events) ? evData.events : [];
                    const bridgeBusy = Boolean(evData && evData.busy);
                    let recovered = false;
                    for (const t of orphans) {
                        if (applyRecoveredEvents(t, evList)) recovered = true;
                    }
                    if (!bridgeBusy) {
                        orphanIdleChecks += 1;
                        // Chờ 3 nhịp (~2.1s) xác nhận Bridge thật sự rảnh (tránh cắt nhầm đúng lúc chuyển vòng Turbo 300ms)
                        if (orphanIdleChecks >= 3) {
                            if (sanitizeStalePendingTurns(turnsByConv, { graceMs: 0 })) recovered = true;
                        }
                    } else {
                        orphanIdleChecks = 0;
                    }
                    if (recovered) {
                        persistTurns(true);
                        renderTurns(true);
                    }
                    if (!findOrphanPendingTurns().length && recoveryPollTimer) {
                        clearInterval(recoveryPollTimer);
                        recoveryPollTimer = null;
                    }
                } catch (_) {
                    orphanFetchErrors += 1;
                    // Cho phép tối đa 6 nhịp lỗi mạng tạm thời (~4.2s) khi Bridge đang restart trước khi chốt stale
                    if (orphanFetchErrors >= 6) {
                        if (sanitizeStalePendingTurns(turnsByConv, { graceMs: 0 })) {
                            persistTurns(true);
                            renderTurns(false);
                        }
                        if (recoveryPollTimer) {
                            clearInterval(recoveryPollTimer);
                            recoveryPollTimer = null;
                        }
                    }
                }
            };

            if (findOrphanPendingTurns().length) {
                await pollOrphanPendingOnce();
                if (findOrphanPendingTurns().length && !recoveryPollTimer) {
                    recoveryPollTimer = setInterval(pollOrphanPendingOnce, 700);
                }
            }
        } catch (_) {}
    };

    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
.${BTN_CLASS} {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 9px;
    margin-right: 4px;
    border-radius: 999px;
    border: 1px solid transparent;
    background: transparent;
    color: #9b9ba2;
    font: 500 12px/1 "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
    transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.${BTN_CLASS}:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #f0f0f2;
}
.${BTN_CLASS}.is-active {
    background: transparent;
    border-color: rgba(243, 198, 159, 0.55);
    color: #f4f4f6;
}
.${BTN_CLASS}:hover.is-active {
    background: transparent;
    border-color: rgba(243, 198, 159, 0.8);
    color: #ffffff;
}
.${BTN_CLASS} .agy-gw-logo {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
    opacity: 0.72;
    transition: opacity 0.14s ease, filter 0.14s ease;
}
.${BTN_CLASS}.is-active .agy-gw-logo {
    opacity: 1;
}
.${MODEL_BTN_CLASS} {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 4px 0 6px;
    margin-right: 2px;
    border-radius: 9999px;
    border: 0 solid rgba(255, 255, 255, 0.06);
    background: transparent;
    color: rgb(190, 190, 190);
    font: 350 12px/16px "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
    transition: background 150ms cubic-bezier(0.4, 0, 0.2, 1), color 150ms ease, opacity 160ms ease, filter 160ms ease;
}
.${MODEL_BTN_CLASS}.is-disabled {
    opacity: 0.32;
    filter: grayscale(1);
    pointer-events: none;
    cursor: default;
}
.${MODEL_BTN_CLASS}:hover {
    background: rgba(255, 255, 255, 0.075);
    color: rgb(255, 255, 255);
}
.${MODEL_BTN_CLASS} .gw-m-eff {
    color: inherit;
    opacity: 0.7;
    font-weight: 350;
}
.${MODEL_BTN_CLASS}.busy {
    opacity: 0.55;
}
.agy-gw-host-disabled {
    opacity: 0.32 !important;
    filter: grayscale(1) !important;
    pointer-events: none !important;
    cursor: default !important;
    transition: opacity 160ms ease, filter 160ms ease;
}
.agy-gw-stop-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: none;
    border-radius: 9999px;
    background: #ffffff;
    color: #111114;
    cursor: pointer;
    flex-shrink: 0;
    transition: transform 120ms ease, opacity 120ms ease;
}
.agy-gw-stop-btn:hover {
    opacity: 0.88;
}
.agy-gw-stop-btn:active {
    transform: scale(0.94);
}
.agy-gw-stop-btn .agy-gw-stop-sq {
    width: 9px;
    height: 9px;
    border-radius: 2px;
    background: currentColor;
}
.agy-gw-hidden-send {
    display: none !important;
}
.${ATTACH_BTN_CLASS} {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    margin-right: 4px;
    border-radius: 999px;
    border: 1px solid transparent;
    background: transparent;
    color: rgb(172, 172, 180);
    cursor: pointer;
    flex-shrink: 0;
    overflow: hidden;
    opacity: 1;
    transform: scale(1);
    transition: opacity 200ms cubic-bezier(0.22, 1, 0.36, 1), transform 200ms cubic-bezier(0.22, 1, 0.36, 1), width 200ms cubic-bezier(0.22, 1, 0.36, 1), margin-right 200ms cubic-bezier(0.22, 1, 0.36, 1), background 140ms ease, color 140ms ease;
}
.${ATTACH_BTN_CLASS}:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
}
.${ATTACH_BTN_CLASS}.is-hidden {
    opacity: 0;
    transform: scale(0.72);
    width: 0;
    margin-right: 0;
    border-width: 0;
    pointer-events: none;
}
#${ATTACH_STRIP_ID} {
    display: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px 10px 4px;
    width: 100%;
    box-sizing: border-box;
}
#${ATTACH_STRIP_ID}.has-items {
    display: flex;
}
.gw-att-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 210px;
    height: 26px;
    padding: 0 7px 0 6px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e4e4e8;
    font: 450 11.5px/1 "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
}
.gw-att-chip.is-mention {
    border-color: rgba(243, 198, 159, 0.35);
    color: #f3c69f;
}
.gw-att-thumb {
    width: 18px;
    height: 18px;
    border-radius: 4px;
    object-fit: cover;
    flex-shrink: 0;
}
.gw-att-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.gw-att-size {
    color: #9b9ba4;
    font-size: 10.5px;
    flex-shrink: 0;
}
.gw-att-rm {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    padding: 0;
    border: none;
    border-radius: 999px;
    background: transparent;
    color: #9b9ba4;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    flex-shrink: 0;
}
.gw-att-rm:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
}
.agy-gw-drop-active {
    outline: 1.5px dashed rgba(243, 198, 159, 0.72) !important;
    outline-offset: -2px !important;
}
#${MENTION_POP_ID} {
    position: fixed;
    z-index: 2147483270;
    display: flex;
    flex-direction: column;
    gap: 1px;
    width: 320px;
    max-height: 240px;
    overflow-y: auto;
    padding: 6px;
    border-radius: 12px;
    background: #18181b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.58);
    font: 400 12px/16px "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    color: rgb(210, 210, 214);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: translateY(6px) scale(0.985);
    transform-origin: bottom left;
    transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 170ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 170ms;
}
#${MENTION_POP_ID}.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: translateY(0) scale(1);
    transition: opacity 200ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
.gw-mp-head {
    padding: 2px 8px 4px;
    font-size: 11px;
    font-weight: 500;
    color: rgb(138, 138, 138);
}
.gw-mp-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 5px 8px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: rgb(210, 210, 214);
    font: inherit;
    text-align: left;
    cursor: pointer;
}
.gw-mp-item:hover, .gw-mp-item.active {
    background: rgba(255, 255, 255, 0.09);
    color: #ffffff;
}
.gw-mp-name {
    font-weight: 500;
    white-space: nowrap;
}
.gw-mp-path {
    color: rgb(138, 138, 138);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.gw-user-atts {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: flex-end;
    gap: 6px;
}
.gw-user-img-card {
    width: 64px;
    height: 64px;
    border-radius: 12px;
    overflow: hidden;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(16, 14, 28, 0.72);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    flex-shrink: 0;
}
.gw-user-img-card img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}
.gw-user-att-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 8px;
    background: rgba(24, 20, 38, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.12);
    font-size: 12px;
    color: #e4e4e8;
}
.gw-user-att-chip.is-mention {
    color: #f3c69f;
    border-color: rgba(243, 198, 159, 0.32);
}

/* Popup chọn Model khớp từng pixel & thông số đo trực tiếp từ Antigravity DOM (12px / fw 350 / row 24px) */
#${MODEL_MENU_ID}, .gw-effort-sub {
    position: fixed;
    z-index: 2147483250;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 6px;
    border-radius: 12px;
    background: #18181b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.58);
    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    font-size: 12px;
    font-weight: 350;
    line-height: 16px;
    color: rgb(190, 190, 190);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: translateY(6px) scale(0.982);
    transform-origin: bottom left;
    transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 170ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 170ms;
}
#${MODEL_MENU_ID} {
    width: 312px;
}
.gw-effort-sub {
    width: 164px;
    padding: 6px;
    border-radius: 12px;
    z-index: 2147483260;
    transform: translateX(-5px) scale(0.985);
    transform-origin: left center;
}
#${MODEL_MENU_ID}.open, .gw-effort-sub.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: translate3d(0, 0, 0) scale(1);
    transition: opacity 200ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
#${MODEL_MENU_ID} .gw-mm-head,
.gw-effort-sub .gw-eff-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 24px;
    padding: 0 8px 4px;
    font-size: 12px;
    font-weight: 450;
    line-height: 16px;
    color: rgb(138, 138, 138);
}
#${MODEL_MENU_ID} .gw-mm-refresh {
    border: none;
    background: transparent;
    color: rgb(138, 138, 138);
    cursor: pointer;
    padding: 2px 4px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    transition: background 120ms ease, color 120ms ease;
}
#${MODEL_MENU_ID} .gw-mm-refresh:hover {
    background: rgba(255, 255, 255, 0.075);
    color: rgb(255, 255, 255);
}
#${MODEL_MENU_ID} .gw-mm-item,
.gw-effort-sub .gw-eff-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 26px;
    padding: 0 8px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: rgb(190, 190, 190);
    font-family: inherit;
    font-size: 12px;
    font-weight: 350;
    line-height: 16px;
    white-space: nowrap;
    cursor: pointer;
    text-align: left;
    transition: background 100ms ease, color 100ms ease;
}
#${MODEL_MENU_ID} .gw-mm-item:hover,
#${MODEL_MENU_ID} .gw-mm-item.hovered,
.gw-effort-sub .gw-eff-item:hover {
    background: rgba(255, 255, 255, 0.075);
}
#${MODEL_MENU_ID} .gw-mm-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
}
#${MODEL_MENU_ID} .gw-mm-name {
    color: rgb(190, 190, 190);
    font-weight: 350;
    white-space: nowrap;
}
#${MODEL_MENU_ID} .gw-mm-item.is-current .gw-mm-name {
    color: rgb(255, 255, 255);
    font-weight: 450;
}
#${MODEL_MENU_ID} .gw-mm-eff-lbl {
    color: rgb(190, 190, 190);
    opacity: 0.7;
    font-weight: 350;
}
#${MODEL_MENU_ID} .gw-mm-new {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 16px;
    padding: 0 6px;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.075);
    color: rgb(190, 190, 190);
    opacity: 0.7;
    font-size: 12px;
    font-weight: 350;
    line-height: 16px;
}
#${MODEL_MENU_ID} .gw-mm-right {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    padding-left: 4px;
}
#${MODEL_MENU_ID} .gw-mm-arrow {
    color: rgb(190, 190, 190);
    opacity: 0.5;
    display: inline-flex;
    align-items: center;
}
#${MODEL_MENU_ID} .gw-mm-tick {
    color: rgb(255, 255, 255);
    display: none;
    align-items: center;
}
#${MODEL_MENU_ID} .gw-mm-item.is-current.is-direct .gw-mm-tick {
    display: inline-flex;
}
#${MODEL_MENU_ID} .gw-mm-item.is-current:not(:hover):not(.hovered) .gw-mm-tick {
    display: inline-flex;
}
#${MODEL_MENU_ID} .gw-mm-item.is-current:not(:hover):not(.hovered) .gw-mm-arrow {
    display: none;
}
.gw-effort-sub .gw-eff-item.is-selected {
    color: rgb(255, 255, 255);
    font-weight: 450;
}
.gw-effort-sub .gw-eff-check {
    color: rgb(255, 255, 255);
    display: inline-flex;
    align-items: center;
}
#${MODEL_MENU_ID} .gw-mm-sep {
    height: 1px;
    background: rgba(255, 255, 255, 0.08);
    margin: 5px 4px;
}
#${MODEL_MENU_ID} .gw-mm-usage-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 28px;
    padding: 0 8px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: rgb(200, 200, 206);
    font-family: inherit;
    font-size: 12px;
    font-weight: 350;
    line-height: 16px;
    cursor: pointer;
    text-align: left;
    transition: background 100ms ease, color 100ms ease;
}
#${MODEL_MENU_ID} .gw-mm-usage-btn:hover,
#${MODEL_MENU_ID} .gw-mm-usage-btn.hovered {
    background: rgba(255, 255, 255, 0.075);
    color: rgb(255, 255, 255);
}
#${MODEL_MENU_ID} .gw-mm-sec {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px 2px;
    font-size: 10.5px;
    font-weight: 500;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: rgba(180, 182, 192, 0.62);
}
#${MODEL_MENU_ID} .gw-mm-edit-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 5px;
    border: none;
    background: transparent;
    color: rgba(190, 194, 204, 0.55);
    cursor: pointer;
    font-size: 11px;
    padding: 0;
    opacity: 0;
    transition: opacity 120ms ease, background 120ms ease, color 120ms ease;
}
#${MODEL_MENU_ID} .gw-mm-item:hover .gw-mm-edit-btn,
#${MODEL_MENU_ID} .gw-mm-item.is-current .gw-mm-edit-btn {
    opacity: 1;
}
#${MODEL_MENU_ID} .gw-mm-edit-btn:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
}
.gw-as-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    flex-shrink: 0;
    font-size: 13px;
    line-height: 1;
}
.gw-as-ico img {
    width: 14px;
    height: 14px;
    border-radius: 3px;
    object-fit: cover;
}
#${AISTUDIO_MODAL_ID} {
    position: fixed;
    inset: 0;
    z-index: 2147483420;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(9, 9, 11, 0.56);
    backdrop-filter: blur(8px);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition: opacity 180ms cubic-bezier(0.16, 1, 0.3, 1), visibility 180ms cubic-bezier(0.16, 1, 0.3, 1);
    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
}
#${AISTUDIO_MODAL_ID}.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
}
#${AISTUDIO_MODAL_ID} .gw-as-card {
    width: min(416px, calc(100vw - 24px));
    max-height: min(610px, calc(100vh - 32px));
    overflow-y: auto;
    background: rgba(24, 24, 27, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.085);
    border-radius: 14px;
    box-shadow: 0 22px 58px rgba(0, 0, 0, 0.68), 0 0 0 1px rgba(255, 255, 255, 0.025) inset;
    padding: 14px 16px;
    color: rgb(228, 228, 231);
    display: flex;
    flex-direction: column;
    gap: 11px;
    transform: translateY(8px) scale(0.985);
    transition: transform 200ms cubic-bezier(0.16, 1, 0.3, 1);
}
#${AISTUDIO_MODAL_ID}.open .gw-as-card {
    transform: translateY(0) scale(1);
}
#${AISTUDIO_MODAL_ID} .gw-as-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}
#${AISTUDIO_MODAL_ID} .gw-as-title {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    font-weight: 500;
    color: rgb(248, 248, 250);
    letter-spacing: -0.01em;
}
#${AISTUDIO_MODAL_ID} .gw-as-badge {
    font-size: 10px;
    font-weight: 500;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(138, 180, 248, 0.12);
    color: #93bbfa;
    border: 1px solid rgba(138, 180, 248, 0.22);
}
#${AISTUDIO_MODAL_ID} .gw-as-close {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: rgb(148, 148, 158);
    cursor: pointer;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 110ms ease, color 110ms ease;
}
#${AISTUDIO_MODAL_ID} .gw-as-close:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
}
#${AISTUDIO_MODAL_ID} .gw-as-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
#${AISTUDIO_MODAL_ID} .gw-as-label {
    font-size: 11px;
    font-weight: 500;
    color: rgb(161, 161, 170);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}
#${AISTUDIO_MODAL_ID} .gw-as-link {
    font-size: 10.5px;
    font-weight: 400;
    color: #8ab4f8;
    text-decoration: none;
    opacity: 0.9;
}
#${AISTUDIO_MODAL_ID} .gw-as-link:hover {
    text-decoration: underline;
    opacity: 1;
}
#${AISTUDIO_MODAL_ID} .gw-as-hint {
    font-size: 10.5px;
    font-weight: 400;
    color: rgb(120, 120, 130);
}
#${AISTUDIO_MODAL_ID} .gw-as-row {
    display: flex;
    align-items: center;
    gap: 6px;
}
#${AISTUDIO_MODAL_ID} .gw-as-avatar-btn {
    width: 32px;
    height: 32px;
    flex-shrink: 0;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(255, 255, 255, 0.045);
    color: #e4e4e7;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 120ms ease, border-color 120ms ease;
}
#${AISTUDIO_MODAL_ID} .gw-as-avatar-btn:hover,
#${AISTUDIO_MODAL_ID} .gw-as-avatar-btn.open {
    background: rgba(138, 180, 248, 0.14);
    border-color: rgba(138, 180, 248, 0.45);
    color: #fff;
}
#${AISTUDIO_MODAL_ID} .gw-as-icon-drawer {
    display: none;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.075);
}
#${AISTUDIO_MODAL_ID} .gw-as-icon-drawer.open {
    display: flex;
}
#${AISTUDIO_MODAL_ID} .gw-as-presets {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
}
#${AISTUDIO_MODAL_ID} .gw-as-chip {
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.03);
    color: rgb(186, 186, 194);
    font-size: 11px;
    font-family: inherit;
    cursor: pointer;
    transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
}
#${AISTUDIO_MODAL_ID} .gw-as-chip:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
}
#${AISTUDIO_MODAL_ID} .gw-as-chip.active {
    background: rgba(138, 180, 248, 0.15);
    border-color: rgba(138, 180, 248, 0.5);
    color: #fff;
}
#${AISTUDIO_MODAL_ID} input[type="text"],
#${AISTUDIO_MODAL_ID} input[type="password"],
#${AISTUDIO_MODAL_ID} input[type="number"],
#${AISTUDIO_MODAL_ID} textarea,
#${AISTUDIO_MODAL_ID} select {
    width: 100%;
    box-sizing: border-box;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.09);
    border-radius: 8px;
    color: rgb(244, 244, 246);
    padding: 6px 9px;
    font-size: 12px;
    font-family: inherit;
    outline: none;
    transition: border-color 120ms ease, background 120ms ease;
}
#${AISTUDIO_MODAL_ID} input:focus,
#${AISTUDIO_MODAL_ID} textarea:focus,
#${AISTUDIO_MODAL_ID} select:focus {
    border-color: rgba(138, 180, 248, 0.5);
    background: rgba(255, 255, 255, 0.065);
}
#${AISTUDIO_MODAL_ID} .gw-as-icons {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
}
#${AISTUDIO_MODAL_ID} .gw-as-ico-btn {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.07);
    background: rgba(255, 255, 255, 0.025);
    color: #d4d4d8;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
}
#${AISTUDIO_MODAL_ID} .gw-as-ico-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
}
#${AISTUDIO_MODAL_ID} .gw-as-ico-btn.active {
    background: rgba(138, 180, 248, 0.16);
    border-color: rgba(138, 180, 248, 0.5);
    color: #8ab4f8;
}
#${AISTUDIO_MODAL_ID} .gw-as-pills {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 4px;
    padding: 3px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.065);
}
#${AISTUDIO_MODAL_ID} .gw-as-pill {
    padding: 5px 6px;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: rgb(161, 161, 170);
    font-size: 11.5px;
    font-family: inherit;
    cursor: pointer;
    text-align: center;
    transition: background 110ms ease, color 110ms ease;
}
#${AISTUDIO_MODAL_ID} .gw-as-pill:hover {
    color: #fff;
}
#${AISTUDIO_MODAL_ID} .gw-as-pill.active {
    background: rgba(255, 255, 255, 0.11);
    color: #fff;
    font-weight: 500;
}
#${AISTUDIO_MODAL_ID} .gw-as-btn {
    height: 30px;
    padding: 0 11px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: rgba(255, 255, 255, 0.045);
    color: rgb(228, 228, 231);
    font-size: 11.5px;
    font-family: inherit;
    cursor: pointer;
    white-space: nowrap;
    transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
}
#${AISTUDIO_MODAL_ID} .gw-as-btn:hover {
    background: rgba(255, 255, 255, 0.09);
    color: #fff;
}
#${AISTUDIO_MODAL_ID} .gw-as-btn.primary {
    background: rgb(244, 244, 246);
    border-color: rgb(244, 244, 246);
    color: rgb(17, 17, 20);
    font-weight: 500;
}
#${AISTUDIO_MODAL_ID} .gw-as-btn.primary:hover {
    background: #ffffff;
}
#${AISTUDIO_MODAL_ID} .gw-as-btn.danger {
    color: #f87171;
    border-color: rgba(248, 113, 113, 0.22);
    background: rgba(248, 113, 113, 0.07);
}
#${AISTUDIO_MODAL_ID} .gw-as-btn.danger:hover {
    background: rgba(248, 113, 113, 0.15);
}
#${AISTUDIO_MODAL_ID} .gw-as-status {
    font-size: 11px;
    line-height: 15px;
    min-height: 0;
}
#${AISTUDIO_MODAL_ID} .gw-as-status.ok {
    color: #4ade80;
}
#${AISTUDIO_MODAL_ID} .gw-as-status.err {
    color: #f87171;
}
#${AISTUDIO_MODAL_ID} .gw-as-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 2px;
}
#${AISTUDIO_MODAL_ID} details {
    border: 1px solid rgba(255, 255, 255, 0.065);
    border-radius: 9px;
    padding: 7px 10px;
    background: rgba(255, 255, 255, 0.02);
}
#${AISTUDIO_MODAL_ID} details summary {
    cursor: pointer;
    font-size: 11px;
    color: rgb(161, 161, 170);
    user-select: none;
}
#${AISTUDIO_MODAL_ID} details[open] summary {
    margin-bottom: 9px;
}
#${MODEL_MENU_ID} .gw-mm-api-pill {
    font-size: 9.5px;
    font-weight: 500;
    padding: 0 5px;
    height: 15px;
    line-height: 15px;
    border-radius: 999px;
    background: rgba(138, 180, 248, 0.12);
    color: #93bbfa;
    border: 1px solid rgba(138, 180, 248, 0.2);
}
.gw-usage-sub {
    position: fixed;
    z-index: 2147483265;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 268px;
    padding: 10px 12px;
    border-radius: 12px;
    background: #18181b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.58);
    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    font-size: 12px;
    font-weight: 350;
    line-height: 16px;
    color: rgb(190, 190, 190);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: translateX(-5px) scale(0.985);
    transform-origin: left center;
    transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 170ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 170ms;
}
.gw-usage-sub.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: translate3d(0, 0, 0) scale(1);
    transition: opacity 200ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
.gw-usage-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: rgb(138, 138, 138);
    font-size: 12px;
    font-weight: 450;
}
.gw-usage-sec-title {
    color: rgb(245, 245, 248);
    font-size: 12.5px;
    font-weight: 500;
    margin-bottom: 2px;
}
.gw-usage-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
}
.gw-usage-labels {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}
.gw-usage-name {
    color: rgb(190, 190, 196);
    font-size: 12px;
    font-weight: 350;
}
.gw-usage-reset {
    color: rgb(132, 132, 140);
    font-size: 11px;
    font-weight: 350;
}
.gw-usage-right {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex-shrink: 0;
    font-size: 12px;
    font-weight: 450;
    color: rgb(235, 235, 240);
}
.gw-usage-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 7px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 11.5px;
    color: rgb(138, 138, 138);
}
.gw-usage-plan {
    color: rgb(240, 240, 244);
    font-weight: 500;
}

/* Luồng inline gắn sát ngay sau danh sách tin nhắn Antigravity — khớp từng pixel & font-weight 350 của Antigravity */
#${INLINE_THREAD_ID} {
    display: flex;
    flex-direction: column;
    gap: 12px;
    width: 100%;
    padding: 12px 0 36px;
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 22.75px;
    color: rgb(255, 255, 255);
}

/* Fallback khi ở màn New Conversation (chưa có autoscroll-viewport) */
#${FALLBACK_CANVAS_ID} {
    position: fixed;
    z-index: 40;
    display: none;
    overflow-y: auto;
    overscroll-behavior: contain;
    overflow-anchor: none;
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 22.75px;
    color: rgb(255, 255, 255);
    padding: 0;
}
#${FALLBACK_CANVAS_ID}.open {
    display: block;
}
#${FALLBACK_CANVAS_ID} .gw-col {
    display: flex;
    flex-direction: column;
    min-height: 100%;
    gap: 12px;
    padding: clamp(24px, 8vh, 84px) 0 18px;
    box-sizing: border-box;
}
.gw-pure-web-list {
    padding-top: clamp(24px, 8vh, 84px);
    padding-bottom: 36px;
    box-sizing: border-box;
}
/* Bỏ min-height spacer (~585px) của tin nhắn Antigravity gốc khi có tin nhắn Gemini Web nối ngay phía sau */
.agy-gw-trim-spacer {
    min-height: 0 !important;
}

@keyframes gwFadeIn {
    from { opacity: 0; transform: translateY(5px) scale(0.992); }
    to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes gwShimmer {
    0% { background-position: 180% 0; }
    100% { background-position: -180% 0; }
}
.gw-shimmer {
    background: linear-gradient(90deg, rgba(160, 160, 170, 0.65) 0%, rgba(255, 255, 255, 0.96) 50%, rgba(160, 160, 170, 0.65) 100%);
    background-size: 220% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent !important;
    animation: gwShimmer 2.1s linear infinite;
}
.gw-turn {
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    margin: 4px 0 12px;
}
.gw-turn.gw-turn-enter {
    animation: gwFadeIn 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
.gw-user-row {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
}
.gw-user-bubble {
    max-width: 84%;
    padding: 10px 16px;
    border-radius: var(--gw-user-radius, 14px);
    background: var(--gw-user-bg, rgba(24, 20, 38, 0.78));
    border: var(--gw-user-border, 1px solid rgba(192, 132, 252, 0.38));
    color: rgb(255, 255, 255);
    white-space: pre-wrap;
    word-break: break-word;
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 21px;
}
/* Khung card chung bọc CẢ Thinking (Worked for...) LẪN câu trả lời — khớp 100% Antigravity */
.gw-card {
    display: flex;
    flex-direction: column;
    gap: 0;
    padding: 12px 16px;
    border-radius: var(--gw-card-radius, 14px);
    background: var(--gw-card-bg, rgba(12, 10, 24, 0.68));
    border: var(--gw-card-border, 1px solid rgba(192, 132, 252, 0.18));
    color: rgb(255, 255, 255);
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 22.75px;
    word-break: break-word;
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
    transition: padding 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
.gw-card.is-compact {
    width: 100%;
    padding: 9px 16px;
}
.gw-card.err {
    border-color: rgba(248, 113, 113, 0.35);
    background: rgba(56, 22, 26, 0.72);
    color: #fecaca;
}
.gw-meta-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}
.gw-plan-toggle {
    display: none;
    align-items: center;
    gap: 6px;
    border: none;
    background: transparent;
    padding: 2px 4px;
    border-radius: 6px;
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 350;
    line-height: 20px;
    color: rgb(190, 190, 196);
    cursor: pointer;
    user-select: none;
    transition: color 140ms ease, background 140ms ease;
}
.gw-plan-toggle:hover {
    color: rgb(255, 255, 255);
    background: rgba(255, 255, 255, 0.06);
}
.gw-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 20px;
    color: rgb(138, 138, 138);
    cursor: pointer;
    user-select: none;
    width: fit-content;
    padding: 2px 0;
    transition: color 160ms ease;
}
.gw-meta:hover {
    color: rgb(220, 220, 224);
}
.gw-meta-sec {
    margin-left: 4px;
    color: rgb(138, 138, 138);
    font-size: 13px;
    font-weight: 350;
}
.gw-stopped-note {
    margin-top: 6px;
    font-size: 12.5px;
    font-weight: 350;
    font-style: italic;
    color: rgb(138, 138, 138);
}
/* Bảng Plan / Checklist chuẩn Antigravity */
.gw-plan-box {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.018);
}
.gw-plan-row {
    display: flex;
    align-items: center;
    gap: 9px;
    font-size: 13.5px;
    line-height: 19px;
    font-weight: 350;
    color: rgb(210, 210, 218);
}
.gw-plan-row.is-progress {
    color: rgb(255, 255, 255);
    font-weight: 400;
}
.gw-plan-row.is-done {
    color: rgb(156, 156, 165);
}
.gw-plan-row.is-failed {
    color: #fca5a5;
}
.gw-plan-row.is-skipped {
    color: rgb(125, 125, 134);
    text-decoration: line-through;
}
.gw-plan-ico {
    width: 15px;
    height: 15px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
}
@keyframes gwDotPulse {
    0%, 100% { opacity: 0.4; }
    50% { opacity: 1; }
}
.gw-plan-dots circle:nth-child(1) { animation: gwDotPulse 1.2s ease-in-out 0s infinite; }
.gw-plan-dots circle:nth-child(2) { animation: gwDotPulse 1.2s ease-in-out 0.2s infinite; }
.gw-plan-dots circle:nth-child(3) { animation: gwDotPulse 1.2s ease-in-out 0.4s infinite; }
.gw-plan-dots circle:nth-child(4) { animation: gwDotPulse 1.2s ease-in-out 0.6s infinite; }
.gw-step-reveal {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(3px);
    transition: grid-template-rows 260ms cubic-bezier(0.16, 1, 0.3, 1), opacity 220ms cubic-bezier(0.16, 1, 0.3, 1), transform 260ms cubic-bezier(0.16, 1, 0.3, 1);
}
.gw-step-reveal.shown {
    grid-template-rows: 1fr;
    opacity: 1;
    transform: translateY(0);
}
.gw-step-reveal > .gw-step-reveal-inner {
    overflow: hidden;
    min-height: 0;
}
.gw-chev {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    color: inherit;
    transition: transform 240ms cubic-bezier(0.16, 1, 0.3, 1);
}
.gw-meta.open .gw-chev,
.gw-tool-row.open .gw-chev {
    transform: rotate(90deg);
}

/* Smooth easing accordion (grid-template-rows 0fr -> 1fr) giống Antigravity */
.gw-collapse {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    margin-top: 0;
    transition: grid-template-rows 260ms cubic-bezier(0.16, 1, 0.3, 1), opacity 220ms cubic-bezier(0.16, 1, 0.3, 1), margin-top 260ms cubic-bezier(0.16, 1, 0.3, 1);
}
.gw-collapse.expanded {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-top: 6px;
}
.gw-collapse.gw-tools-collapse.expanded {
    margin-top: 2px;
}
.gw-collapse-inner {
    overflow: hidden;
    min-height: 0;
    contain: layout style;
    transform: translateY(-3px);
    transition: transform 260ms cubic-bezier(0.16, 1, 0.3, 1);
}
.gw-collapse.expanded > .gw-collapse-inner {
    transform: translateY(0);
}

.gw-tools {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 0 0 2px 16px;
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 350;
    line-height: 19px;
    color: rgb(138, 138, 138);
}
.gw-tool-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.gw-tool-row {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    width: fit-content;
    border: none;
    background: transparent;
    padding: 2px 4px 2px 0;
    margin: 0;
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 20px;
    color: rgb(138, 138, 138);
    cursor: pointer;
    text-align: left;
    transition: color 160ms ease;
}
.gw-tool-row:hover {
    color: rgb(215, 215, 220);
}
.gw-ext-badge {
    display: inline-flex;
    align-items: center;
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1;
    padding: 1px 3px;
    border-radius: 3px;
}
.gw-file-btn {
    border: none;
    background: transparent;
    padding: 0 2px;
    margin: 0;
    font-family: inherit;
    font-size: 14px;
    font-weight: 350;
    line-height: 20px;
    color: inherit;
    cursor: pointer;
    text-decoration: none;
    transition: color 140ms ease;
}
.gw-file-btn:hover {
    color: rgb(106, 159, 203);
    text-decoration: underline;
}
.gw-diff-add { color: var(--color-green-400, #7aae66); font-size: 12.5px; font-weight: 350; }
.gw-diff-del { color: var(--color-red-500, #de5555); font-size: 12.5px; font-weight: 350; }
.gw-tool-detail {
    margin: 4px 0 6px 0;
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(14, 12, 26, 0.42);
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-family: "Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    line-height: 1.55;
    color: rgba(235, 235, 240, 0.9);
    max-height: 260px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
}
.gw-tok-kw { color: #c4b5fd; }
.gw-tok-str { color: #86efac; }
.gw-tok-num { color: #fdba74; }
.gw-tok-com { color: #71717a; font-style: italic; }
.gw-tok-key { color: #7dd3fc; }
.gw-tok-cmd { color: #93c5fd; font-weight: 500; }
.gw-changed-bar {
    display: flex;
    flex-direction: column;
    padding: 0;
    margin-top: 8px;
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.02);
    font-size: 13.5px;
    font-weight: 350;
    color: rgb(180, 180, 188);
    overflow: hidden;
}
.gw-changed-bar .gw-collapse {
    width: 100%;
}
.gw-changed-bar .gw-collapse.expanded {
    margin-top: 0;
}
.gw-changed-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 8px 7px 12px;
    cursor: pointer;
    user-select: none;
    transition: background 140ms ease, color 140ms ease;
}
.gw-changed-head:hover {
    background: rgba(255, 255, 255, 0.045);
    color: rgb(235, 235, 240);
}
.gw-changed-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 0;
    color: inherit;
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 350;
    min-width: 0;
    flex: 1 1 auto;
}
.gw-changed-head.open .gw-chev,
.gw-changed-left.open .gw-chev {
    transform: rotate(90deg);
}
.gw-changed-list {
    display: flex;
    flex-direction: column;
    gap: 0;
    padding: 3px 6px 4px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
}
.gw-changed-file-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    padding: 5px 6px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: rgb(225, 225, 232);
    font-family: inherit;
    font-size: 13px;
    font-weight: 350;
    cursor: pointer;
    text-align: left;
    transition: background 120ms ease, color 120ms ease;
}
.gw-changed-file-row:hover {
    background: rgba(255, 255, 255, 0.06);
    color: rgb(255, 255, 255);
}
.gw-changed-file-name {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.gw-changed-file-dir {
    color: rgb(120, 120, 130);
    font-size: 12.5px;
    font-weight: 350;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.gw-review-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 26px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: rgb(220, 220, 225);
    border-radius: 6px;
    padding: 2px 8px;
    font-family: inherit;
    font-size: 13px;
    font-weight: 400;
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.gw-review-btn:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
}
.gw-changed-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
}
.gw-undo-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 26px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: transparent;
    color: rgb(185, 185, 195);
    border-radius: 6px;
    padding: 2px 8px;
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 400;
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.gw-undo-btn:hover {
    background: rgba(248, 113, 113, 0.12);
    border-color: rgba(248, 113, 113, 0.35);
    color: #fca5a5;
}
.gw-undo-btn.is-reverted {
    color: #fbbf24;
    border-color: rgba(251, 191, 36, 0.3);
    cursor: default;
}
.gw-undo-btn.is-kept {
    color: #4ade80;
    border-color: rgba(74, 222, 128, 0.28);
    cursor: default;
}
/* Inline Diff & Checkpoint Review Modal (opaque dark surface, zero live blur) */
.gw-diff-backdrop {
    position: fixed;
    inset: 0;
    z-index: 2147483050;
    background: rgba(8, 8, 14, 0.78);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px;
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition: opacity 180ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 180ms;
}
.gw-diff-backdrop.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
.gw-diff-modal {
    width: min(1040px, 94vw);
    max-height: 86vh;
    display: flex;
    flex-direction: column;
    border-radius: 14px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #14141c;
    color: #e4e4e7;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
    overflow: hidden;
    font-family: inherit;
    transform: translateY(8px) scale(0.98);
    transition: transform 240ms cubic-bezier(0.16, 1, 0.3, 1);
}
.gw-diff-backdrop.open .gw-diff-modal {
    transform: translateY(0) scale(1);
}
.gw-diff-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    background: #1a1a24;
}
.gw-diff-title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 500;
    color: #f4f4f6;
}
.gw-diff-hactions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
}
.gw-diff-hbtn {
    height: 28px;
    padding: 0 11px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: #e4e4e7;
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 450;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease;
}
.gw-diff-hbtn:hover {
    background: rgba(255, 255, 255, 0.11);
}
.gw-diff-hbtn.primary {
    background: rgba(74, 222, 128, 0.14);
    border-color: rgba(74, 222, 128, 0.35);
    color: #86efac;
}
.gw-diff-hbtn.primary:hover {
    background: rgba(74, 222, 128, 0.24);
}
.gw-diff-hbtn.danger {
    background: rgba(248, 113, 113, 0.12);
    border-color: rgba(248, 113, 113, 0.34);
    color: #fca5a5;
}
.gw-diff-hbtn.danger:hover {
    background: rgba(248, 113, 113, 0.22);
}
.gw-diff-body {
    flex: 1 1 auto;
    overflow: auto;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
}
.gw-diff-file {
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: #101017;
    overflow: hidden;
}
.gw-diff-fhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 12px;
    background: rgba(255, 255, 255, 0.035);
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    font-size: 12.5px;
}
.gw-diff-code {
    margin: 0;
    padding: 4px 0;
    font-family: "Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    overflow-x: auto;
}
.gw-diff-ln {
    display: grid;
    grid-template-columns: 44px 44px 18px 1fr;
    padding: 0 10px;
    white-space: pre;
}
.gw-diff-ln.add { background: rgba(34, 197, 94, 0.13); color: #dcfce7; }
.gw-diff-ln.del { background: rgba(239, 68, 68, 0.14); color: #fee2e2; }
.gw-diff-ln.ctx { color: rgba(212, 212, 222, 0.72); }
.gw-diff-ln.fold {
    display: block;
    text-align: center;
    padding: 3px 10px;
    background: rgba(255, 255, 255, 0.03);
    color: rgba(161, 161, 170, 0.8);
    font-size: 11px;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
}
.gw-diff-num {
    color: rgba(161, 161, 170, 0.48);
    text-align: right;
    padding-right: 8px;
    user-select: none;
}
.gw-diff-sign {
    text-align: center;
    user-select: none;
    font-weight: 600;
}
.gw-hunk-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 3px 10px;
    background: rgba(96, 165, 250, 0.08);
    border-top: 1px solid rgba(96, 165, 250, 0.16);
    border-bottom: 1px solid rgba(96, 165, 250, 0.14);
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
    color: #93c5fd;
}
.gw-hunk-btn {
    border: 1px solid rgba(248, 113, 113, 0.35);
    background: rgba(248, 113, 113, 0.12);
    color: #fca5a5;
    border-radius: 5px;
    padding: 1px 7px;
    font-size: 11px;
    font-family: inherit;
    cursor: pointer;
}
.gw-hunk-btn:hover {
    background: rgba(248, 113, 113, 0.25);
}
/* Interactive Ask/Approve Card (ask_question / request_plan_approval / Policy) */
.gw-prompt-dock {
    position: fixed;
    right: 24px;
    bottom: 92px;
    z-index: 2147483045;
    width: min(460px, 92vw);
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    border-radius: 14px;
    border: 1px solid rgba(243, 198, 159, 0.42);
    background: #16161f;
    color: #f4f4f6;
    box-shadow: 0 20px 56px rgba(0, 0, 0, 0.65);
    font-family: inherit;
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: translateY(10px) scale(0.98);
    transition: opacity 160ms cubic-bezier(0.16, 1, 0.3, 1), transform 190ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 190ms;
}
.gw-prompt-dock.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: translateY(0) scale(1);
    transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1), transform 240ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
.gw-prompt-title {
    font-size: 13.5px;
    font-weight: 600;
    color: #f3c69f;
}
.gw-prompt-q {
    font-size: 13px;
    color: #e4e4e7;
    line-height: 1.45;
}
.gw-prompt-detail {
    max-height: 180px;
    overflow: auto;
    padding: 8px 10px;
    border-radius: 8px;
    background: #0e0e15;
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-family: "Google Sans Code", ui-monospace, Consolas, monospace;
    font-size: 12px;
    color: #d4d4dc;
    white-space: pre-wrap;
    word-break: break-word;
}
.gw-prompt-opts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}
.gw-prompt-opt {
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: #f4f4f6;
    font-size: 12.5px;
    font-family: inherit;
    cursor: pointer;
}
.gw-prompt-opt:hover {
    background: rgba(243, 198, 159, 0.18);
    border-color: rgba(243, 198, 159, 0.5);
}
.gw-prompt-opt.approve {
    background: rgba(74, 222, 128, 0.16);
    border-color: rgba(74, 222, 128, 0.42);
    color: #86efac;
}
.gw-prompt-opt.reject {
    background: rgba(248, 113, 113, 0.14);
    border-color: rgba(248, 113, 113, 0.4);
    color: #fca5a5;
}
.gw-prompt-note {
    width: 100%;
    box-sizing: border-box;
    padding: 6px 10px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #101018;
    color: #f4f4f6;
    font-size: 12.5px;
    font-family: inherit;
    outline: none;
}
/* Alt+I Floating Inline Command Bar */
.gw-inline-cmd {
    position: fixed;
    top: 84px;
    left: 50%;
    transform: translateX(-50%) translateY(-8px) scale(0.985);
    z-index: 2147483048;
    width: min(580px, 92vw);
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border-radius: 13px;
    border: 1px solid rgba(243, 198, 159, 0.45);
    background: #15151e;
    color: #f4f4f6;
    box-shadow: 0 22px 58px rgba(0, 0, 0, 0.72);
    font-family: inherit;
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 180ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 180ms;
}
.gw-inline-cmd.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: translateX(-50%) translateY(0) scale(1);
    transition: opacity 200ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
.gw-inline-cmd-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
    color: #a1a1aa;
}
.gw-inline-cmd-row {
    display: flex;
    align-items: center;
    gap: 8px;
}
.gw-inline-cmd-input {
    flex: 1;
    padding: 8px 11px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: #0e0e16;
    color: #ffffff;
    font-size: 13px;
    font-family: inherit;
    outline: none;
}
.gw-inline-cmd-input:focus {
    border-color: rgba(243, 198, 159, 0.65);
}
.gw-chrome-dock-btn {
    position: fixed;
    z-index: 45;
    display: none;
    align-items: center;
    gap: 5px;
    padding: 1px 6px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: rgba(190, 190, 200, 0.68);
    font-family: inherit;
    font-size: 11px;
    font-weight: 400;
    line-height: 15px;
    cursor: pointer;
    user-select: none;
    transition: color 140ms ease, background 140ms ease;
}
.gw-chrome-dock-btn:hover {
    color: #f4f4f6;
    background: rgba(255, 255, 255, 0.07);
}
.gw-chrome-dock-btn.is-open {
    color: #f3c69f;
}
.gw-chrome-dock-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: rgba(160, 160, 170, 0.45);
    transition: background 160ms ease;
}
.gw-chrome-dock-btn.is-open .gw-chrome-dock-dot {
    background: #4ade80;
}
.gw-inline-presets {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
}
.gw-inline-preset {
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(255, 255, 255, 0.04);
    color: #d4d4dc;
    font-size: 11.5px;
    font-family: inherit;
    cursor: pointer;
}
.gw-inline-preset:hover {
    background: rgba(243, 198, 159, 0.15);
    border-color: rgba(243, 198, 159, 0.45);
    color: #ffffff;
}
.gw-prompt-opt.is-picked {
    background: rgba(243, 198, 159, 0.22);
    border-color: rgba(243, 198, 159, 0.65);
    color: #ffffff;
}
.gw-prompt-opt.allow-always {
    background: rgba(96, 165, 250, 0.15);
    border-color: rgba(96, 165, 250, 0.42);
    color: #93c5fd;
}
.gw-hunk-actions {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}
.gw-hunk-btn.accept {
    border-color: rgba(74, 222, 128, 0.35);
    background: rgba(74, 222, 128, 0.12);
    color: #86efac;
}
.gw-hunk-btn.accept:hover {
    background: rgba(74, 222, 128, 0.24);
}
.gw-gen-images {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
}
.gw-gen-img-card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 320px;
    padding: 6px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.1);
}
.gw-gen-img-card img {
    max-width: 100%;
    max-height: 220px;
    border-radius: 7px;
    object-fit: contain;
    cursor: pointer;
    background: #0c0c12;
}
.gw-gen-img-cap {
    font-size: 11.5px;
    color: #a1a1aa;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.gw-reply-body p {
    margin: 0 0 10px;
    font-weight: 350;
}
.gw-reply-body p:last-child {
    margin-bottom: 0;
}
.gw-reply-body strong {
    font-weight: 600;
}
.gw-reply-body ul {
    list-style-type: disc;
    margin: 6px 0 8px;
    padding-left: 22px;
}
.gw-reply-body ul ul {
    list-style-type: disc;
    margin: 4px 0;
    padding-left: 20px;
}
.gw-reply-body ol {
    list-style-type: decimal;
    margin: 6px 0 8px;
    padding-left: 22px;
}
.gw-reply-body ol ul, .gw-reply-body ul ol {
    margin: 4px 0;
    padding-left: 20px;
}
.gw-reply-body li {
    display: list-item;
    margin: 4px 0;
    padding-left: 2px;
    font-weight: 350;
}
.gw-reply-body li::marker {
    color: rgba(255, 255, 255, 0.78);
}
.gw-reply-body code {
    font-family: "Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    padding: 1px 5px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.043);
    color: oklab(0.826054 0.0150765 0.0267928);
}
.gw-reply-body a.gw-inline-file {
    color: rgb(106, 159, 203);
    font-weight: 450;
    text-decoration: none;
    cursor: pointer;
}
.gw-reply-body a.gw-inline-file:hover {
    text-decoration: underline;
}
.gw-reply-body pre {
    margin: 8px 0;
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(14, 12, 26, 0.45);
    border: 1px solid rgba(255, 255, 255, 0.08);
    overflow-x: auto;
}
.gw-reply-body pre code {
    padding: 0;
    background: transparent;
    color: #e4e4e7;
}
.gw-table-wrap {
    margin: 10px 0;
    overflow-x: auto;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.015);
}
.gw-reply-body table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13.5px;
    line-height: 20px;
    text-align: left;
}
.gw-reply-body thead th {
    padding: 8px 12px;
    font-weight: 500;
    color: rgb(245, 245, 250);
    background: rgba(255, 255, 255, 0.045);
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}
.gw-reply-body tbody td {
    padding: 8px 12px;
    font-weight: 350;
    color: rgb(232, 232, 238);
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    vertical-align: top;
}
.gw-reply-body tbody tr:last-child td {
    border-bottom: none;
}
.gw-reply-body tbody tr:hover td {
    background: rgba(255, 255, 255, 0.025);
}

/* Hàng action icon nhỏ dưới mỗi câu trả lời — đồng bộ 100% Antigravity (srgb 0.747, 16x16 Material SVG, xếp khít nhau) */
.gw-foot {
    display: flex;
    align-items: center;
    gap: 1px;
    padding-left: 2px;
    margin-top: 2px;
    color: rgb(190, 190, 190);
    font-family: inherit;
    font-size: 12px;
    font-weight: 350;
}
.gw-foot-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: rgb(190, 190, 190);
    cursor: pointer;
    transition: background 0.12s ease, color 0.12s ease;
}
.gw-foot-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: rgb(255, 255, 255);
}
.gw-foot-btn.active {
    color: #f3c69f;
}
.gw-foot-time {
    margin-left: 4px;
    font-size: 12px;
    font-weight: 350;
    color: rgb(138, 138, 138);
}

/* Context menu chuột phải */
#${MENU_ID} {
    position: fixed;
    z-index: 2147483200;
    display: flex;
    flex-direction: column;
    min-width: 195px;
    padding: 4px;
    border-radius: 12px;
    background: #1c1c1e;
    border: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    font-size: 12.5px;
    color: #ececef;
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: translateY(6px) scale(0.98);
    transform-origin: bottom left;
    transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 170ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 170ms;
}
#${MENU_ID}.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: translateY(0) scale(1);
    transition: opacity 200ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0s;
}
#${MENU_ID} button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    border: none;
    background: transparent;
    color: inherit;
    padding: 7px 10px;
    border-radius: 8px;
    cursor: pointer;
    text-align: left;
    font: inherit;
}
#${MENU_ID} button:hover {
    background: rgba(255, 255, 255, 0.08);
}
#${MENU_ID} .gw-menu-hint {
    font-size: 11px;
    color: #8b8b94;
}
#${MENU_ID} .gw-menu-sep {
    height: 1px;
    background: rgba(255, 255, 255, 0.07);
    margin: 4px 6px;
}
/* Bulk Multi-Select Conversations Delete */
.agy-bulk-toggle-btn {
    color: var(--muted-foreground, color-mix(in srgb, #ffffff 51%, #101010));
    transition: background-color 140ms ease, color 140ms ease;
}
.agy-bulk-toggle-btn:hover {
    color: var(--foreground, #ffffff);
    background: var(--secondary, rgb(255 255 255 / 0.075));
}
.agy-bulk-toggle-btn.is-active {
    background: color-mix(in srgb, var(--primary, #ffc799) 15%, transparent);
    color: var(--primary, #ffc799);
}
.agy-bulk-toggle-btn svg {
    width: 15px;
    height: 15px;
    pointer-events: none;
}
.agy-bulk-bar {
    display: flex;
    align-items: center;
    gap: 4px;
    margin: 2px 6px 6px;
    padding: 4px 6px;
    border-radius: 8px;
    background: var(--muted, rgb(255 255 255 / 0.042));
    border: 1px solid var(--border, rgb(255 255 255 / 0.06));
    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, sans-serif;
    font-size: 12px;
    color: var(--foreground, #ffffff);
    user-select: none;
    animation: agyBulkBarIn 140ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes agyBulkBarIn {
    from { opacity: 0; transform: translateY(-3px); }
    to { opacity: 1; transform: translateY(0); }
}
.agy-bulk-bar-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    height: 22px;
    border: none;
    border-radius: 6px;
    padding: 0 7px;
    font: inherit;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    background: transparent;
    color: var(--muted-foreground, rgba(255, 255, 255, 0.62));
    transition: background-color 120ms ease, color 120ms ease, opacity 120ms ease;
    white-space: nowrap;
}
.agy-bulk-bar-btn:hover:not(:disabled) {
    background: var(--secondary, rgb(255 255 255 / 0.075));
    color: var(--foreground, #ffffff);
}
.agy-bulk-bar-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
}
.agy-bulk-bar-btn.is-icon {
    width: 22px;
    padding: 0;
}
.agy-bulk-bar-btn.is-danger {
    background: rgba(248, 113, 113, 0.14);
    color: #fca5a5;
}
.agy-bulk-bar-btn.is-danger:hover:not(:disabled) {
    background: rgba(248, 113, 113, 0.26);
    color: #fee2e2;
}
.agy-bulk-bar-btn svg {
    width: 13px;
    height: 13px;
    pointer-events: none;
    flex-shrink: 0;
}
.agy-bulk-bar-count {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0 3px;
    color: var(--muted-foreground, rgba(255, 255, 255, 0.56));
    font-size: 11.5px;
    font-weight: 450;
}
.agy-bulk-bar-count.has-sel {
    color: var(--foreground, #ffffff);
}
.agy-bulk-bar-count.is-error {
    color: #fca5a5;
}
.agy-bulk-bar-count.is-ok {
    color: var(--primary, #ffc799);
}
.agy-bulk-cb {
    position: relative;
    z-index: 4;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    margin-right: 7px;
    border-radius: 4px;
    border: 1.5px solid color-mix(in srgb, var(--foreground, #ffffff) 28%, transparent);
    background: transparent;
    flex-shrink: 0;
    transition: background-color 120ms ease, border-color 120ms ease, transform 120ms ease;
    pointer-events: none;
}
.agy-bulk-cb svg {
    width: 10px;
    height: 10px;
    opacity: 0;
    transform: scale(0.7);
    transition: opacity 110ms ease, transform 110ms ease;
    color: #101010;
}
.agy-sidebar-row.agy-bulk-selectable {
    cursor: pointer !important;
}
.agy-sidebar-row.agy-bulk-selectable:hover .agy-bulk-cb {
    border-color: color-mix(in srgb, var(--foreground, #ffffff) 52%, transparent);
}
.agy-sidebar-row.agy-bulk-selected {
    background: color-mix(in srgb, var(--primary, #ffc799) 11%, transparent) !important;
}
.agy-sidebar-row.agy-bulk-selected .agy-bulk-cb {
    background: var(--primary, #ffc799);
    border-color: var(--primary, #ffc799);
}
.agy-sidebar-row.agy-bulk-selected .agy-bulk-cb svg {
    opacity: 1;
    transform: scale(1);
}
.agy-sidebar-row[data-agy-bulk-deleted="1"] {
    display: none !important;
}
`;
    document.head.appendChild(style);

    const inlineThread = document.createElement("div");
    inlineThread.id = INLINE_THREAD_ID;

    const fallbackCanvas = document.createElement("div");
    fallbackCanvas.id = FALLBACK_CANVAS_ID;
    const fallbackCol = document.createElement("div");
    fallbackCol.className = "gw-col";
    fallbackCanvas.appendChild(fallbackCol);
    document.body.appendChild(fallbackCanvas);

    const menu = document.createElement("div");
    menu.id = MENU_ID;
    menu.innerHTML = `
        <button type="button" data-act="chrome-vis"><span data-role="chrome-label">Show Chrome</span><span class="gw-menu-hint">login</span></button>
        <button type="button" data-act="policy"><span>Policy Sandbox</span><span class="gw-menu-hint" data-role="policy-label">Turbo</span></button>
        <button type="button" data-act="inline-cmd"><span>Inline Command</span><span class="gw-menu-hint">Alt+I</span></button>
        <button type="button" data-act="new"><span>New chat (Gemini Web)</span></button>
        <button type="button" data-act="alias"><span>Change MCP alias</span><span class="gw-menu-hint" data-role="alias-label">@antigravity</span></button>
        <div class="gw-menu-sep"></div>
        <button type="button" data-act="clear"><span>Clear Gemini Web messages in this chat</span></button>
    `;
    document.body.appendChild(menu);

    // Logo sao 4 cánh gradient tím-xanh cho nút Gemini Web + Icon 4 màu chuẩn Google Gemini 14x14
    const ICON_GW_LOGO = '<svg class="agy-gw-logo" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><defs><linearGradient id="agyGwStarGrad" x1="0" y1="12" x2="24" y2="12" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#9168C0"/><stop offset="50%" stop-color="#5684D1"/><stop offset="100%" stop-color="#1BA1E3"/></linearGradient></defs><path d="M12 0C12.9 7.2 16.8 11.1 24 12C16.8 12.9 12.9 16.8 12 24C11.1 16.8 7.2 12.9 0 12C7.2 11.1 11.1 7.2 12 0Z" fill="url(#agyGwStarGrad)"/></svg>';
    const ICON_GEMINI_SPARK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="flex-shrink:0"><path d="M12 2C12.7 6.8 14.5 9.8 17 12H12V2Z" fill="#EA4335"/><path d="M22 12C17.2 12.7 14.2 14.5 12 17V12H22Z" fill="#4285F4"/><path d="M12 22C11.3 17.2 9.5 14.2 7 12H12V22Z" fill="#34A853"/><path d="M2 12C6.8 11.3 9.8 9.5 12 7V12H2Z" fill="#FBBC05"/></svg>';
    const ICON_DOWN_SM = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true" style="flex-shrink:0"><path d="M466.54-375.23q-6.23-2.31-11.85-7.92L274.92-562.92q-8.31-8.31-8.5-20.88t8.5-21.27T296-613.77t21.08,8.69L480-442.15L642.92-605.08q8.31-8.31 20.88-8.5t21.27,8.5T693.77-584t-8.69,21.08L505.31-383.15q-5.62,5.62-11.85,7.92T480-372.92t-13.46-2.31Z"/></svg>';
    const ICON_RIGHT_SM = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M517.85-480L354.92-642.92q-8.31-8.31-8.5-20.88t8.5-21.27T376-693.77t21.08,8.69L576.85-505.31q5.62,5.62 7.92,11.85T587.08-480t-2.31,13.46t-7.92,11.85L397.08-274.92q-8.31,8.31-20.88,8.5t-21.27-8.5T346.23-296t8.69-21.08L517.85-480Z"/></svg>';
    const ICON_INFO_SM = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true" style="flex-shrink:0"><path d="M450-290h60V-520H450v230Zm52.92-307.75q9.38-9.29 9.38-23.02t-9.29-23.02T480-653.07t-23.02,9.29t-9.29,23.02t9.38,23.02T480-588.46t22.92-9.29ZM480.07-100q-78.84,0-148.2-29.92T211.18-211.13T129.93-331.76T100-479.93t29.92-148.2t81.21-120.68t120.63-81.25T479.93-860t148.2,29.92t120.68,81.21t81.25,120.63T860-480.07t-29.92,148.2t-81.21,120.68t-120.63,81.25T480.07-100Zm-.07-60q134,0 227-93t93-227t-93-227t-227-93t-227,93t-93,227t93,227t227,93Z"/></svg>';
    const ICON_TICK_SM = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z"/></svg>';
    const ICON_ATTACH = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M720-330q0 104-73 177T470-80q-104 0-177-73t-73-177v-370q0-75 52.5-127.5T400-880q75 0 127.5 52.5T580-700v350q0 46-32 78t-78 32q-46 0-78-32t-32-78v-370h80v370q0 13 8.5 21.5T470-320q13 0 21.5-8.5T500-350v-350q0-42-29-71t-71-29q-42 0-71 29t-29 71v370q0 71 49.5 120.5T470-160q71 0 120.5-49.5T640-330v-390h80v390Z"/></svg>';

    const attachStrip = document.createElement("div");
    attachStrip.id = ATTACH_STRIP_ID;

    const mentionPop = document.createElement("div");
    mentionPop.id = MENTION_POP_ID;
    document.body.appendChild(mentionPop);

    const hiddenFileInput = document.createElement("input");
    hiddenFileInput.id = FILE_INPUT_ID;
    hiddenFileInput.type = "file";
    hiddenFileInput.multiple = true;
    hiddenFileInput.style.display = "none";
    document.body.appendChild(hiddenFileInput);

    const formatBytes = (n) => {
        const v = Number(n) || 0;
        if (v < 1024) return `${v}B`;
        if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)}KB`;
        return `${(v / (1024 * 1024)).toFixed(1)}MB`;
    };

    const makeImageThumb = (dataUrl) => new Promise((resolve) => {
        try {
            const img = new Image();
            img.onload = () => {
                try {
                    const maxDim = 160;
                    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
                    const w = Math.max(1, Math.round((img.width || 1) * scale));
                    const h = Math.max(1, Math.round((img.height || 1) * scale));
                    const cv = document.createElement("canvas");
                    cv.width = w;
                    cv.height = h;
                    const ctx = cv.getContext("2d");
                    if (ctx) {
                        ctx.drawImage(img, 0, 0, w, h);
                        resolve(cv.toDataURL("image/jpeg", 0.82));
                        return;
                    }
                } catch (_) {}
                resolve("");
            };
            img.onerror = () => resolve("");
            img.src = dataUrl;
        } catch (_) {
            resolve("");
        }
    });

    const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("read error"));
        reader.readAsDataURL(file);
    });

    const renderAttachStrip = () => {
        attachStrip.innerHTML = "";
        const hasAny = active && (pendingAttachments.length > 0 || pendingMentions.length > 0);
        attachStrip.classList.toggle("has-items", hasAny);
        if (!hasAny) return;
        for (const att of pendingAttachments) {
            const chip = document.createElement("span");
            chip.className = "gw-att-chip";
            if (att.isImage && att.thumbDataUrl) {
                const img = document.createElement("img");
                img.className = "gw-att-thumb";
                img.src = att.thumbDataUrl;
                img.alt = att.name;
                chip.appendChild(img);
            }
            const nm = document.createElement("span");
            nm.className = "gw-att-name";
            nm.textContent = att.name;
            nm.title = `${att.name} (${formatBytes(att.size)})`;
            const sz = document.createElement("span");
            sz.className = "gw-att-size";
            sz.textContent = formatBytes(att.size);
            const rm = document.createElement("button");
            rm.type = "button";
            rm.className = "gw-att-rm";
            rm.textContent = "×";
            rm.title = "Remove file";
            rm.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                pendingAttachments = pendingAttachments.filter((x) => x.id !== att.id);
                renderAttachStrip();
            });
            chip.append(nm, sz, rm);
            attachStrip.appendChild(chip);
        }
        for (const m of pendingMentions) {
            const chip = document.createElement("span");
            chip.className = "gw-att-chip is-mention";
            const nm = document.createElement("span");
            nm.className = "gw-att-name";
            nm.textContent = `@${m.path}`;
            nm.title = m.path;
            const rm = document.createElement("button");
            rm.type = "button";
            rm.className = "gw-att-rm";
            rm.textContent = "×";
            rm.title = "Remove @mention";
            rm.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                pendingMentions = pendingMentions.filter((x) => x.path !== m.path);
                renderAttachStrip();
            });
            chip.append(nm, rm);
            attachStrip.appendChild(chip);
        }
    };

    const addFilesToPending = async (fileList) => {
        if (!fileList || !fileList.length) return;
        const arr = Array.from(fileList);
        for (const f of arr) {
            if (pendingAttachments.length >= 10) break;
            if (!f || f.size > 15 * 1024 * 1024) continue;
            try {
                const dataUrl = await readFileAsDataUrl(f);
                const isImage = /^image\//i.test(f.type || "") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || "");
                const ext = (f.type && f.type.split("/")[1]) ? f.type.split("/")[1].replace(/[^a-z0-9]/gi, "") : "png";
                const name = (f.name && f.name.trim()) ? f.name.trim() : `pasted_${Date.now()}.${ext || "bin"}`;
                const thumbDataUrl = isImage ? await makeImageThumb(dataUrl) : "";
                pendingAttachments.push({
                    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    name,
                    mimeType: f.type || "application/octet-stream",
                    size: f.size || 0,
                    dataBase64: dataUrl,
                    thumbDataUrl,
                    isImage,
                });
            } catch (_) {}
        }
        renderAttachStrip();
    };

    hiddenFileInput.addEventListener("change", async () => {
        if (hiddenFileInput.files && hiddenFileInput.files.length) {
            await addFilesToPending(hiddenFileInput.files);
        }
        hiddenFileInput.value = "";
    });

    const closeMentionPop = () => {
        mentionPop.classList.remove("open");
        mentionResults = [];
        mentionActiveIdx = 0;
        mentionQueryToken = "";
    };

    const renderMentionPop = (composer) => {
        if (!mentionResults.length || !active) {
            closeMentionPop();
            return;
        }
        mentionPop.innerHTML = `<div class="gw-mp-head">@mention (file, @terminal, @problems, @conv, @skill:...)</div>`;
        mentionResults.forEach((f, idx) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "gw-mp-item" + (idx === mentionActiveIdx ? " active" : "");
            btn.innerHTML = `<span class="gw-mp-name">${escapeHtml(f.name || "")}</span><span class="gw-mp-path">${escapeHtml(f.desc || f.path || "")}</span>`;
            btn.addEventListener("mousedown", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                selectMentionItem(f);
            });
            mentionPop.appendChild(btn);
        });
        const rect = (composer || findComposerBox())?.getBoundingClientRect();
        mentionPop.classList.add("open");
        if (rect) {
            const mh = mentionPop.offsetHeight || 180;
            mentionPop.style.left = `${Math.max(12, Math.round(rect.left + 8))}px`;
            mentionPop.style.top = `${Math.max(12, Math.round(rect.top - mh - 8))}px`;
        }
    };

    const selectMentionItem = (fileItem) => {
        if (!fileItem || !fileItem.path) return;
        const composer = findComposerBox();
        const inp = findComposerInput(composer);
        if (inp) {
            const full = readInputText(inp);
            const idx = full.lastIndexOf(`@${mentionQueryToken}`);
            if (idx >= 0) {
                const replaced = full.slice(0, idx) + `@${fileItem.path} ` + full.slice(idx + 1 + mentionQueryToken.length);
                if (inp.tagName === "TEXTAREA" || inp.tagName === "INPUT") {
                    inp.value = replaced;
                    inp.dispatchEvent(new Event("input", { bubbles: true }));
                } else {
                    inp.textContent = replaced;
                    inp.focus();
                    const range = document.createRange();
                    range.selectNodeContents(inp);
                    range.collapse(false);
                    const sel = window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                    inp.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
                }
            }
        }
        if (!pendingMentions.some((m) => m.path === fileItem.path)) {
            pendingMentions.push({ path: fileItem.path, name: fileItem.name });
            renderAttachStrip();
        }
        closeMentionPop();
    };

    const collectNativeComposerMentions = (composer) => {
        const found = [];
        if (!composer) return found;
        const seen = new Set();
        composer.querySelectorAll('[data-mention], [data-file-path], [data-testid*="mention"], [data-testid*="context-chip"]').forEach((el) => {
            const p = (el.getAttribute("data-file-path") || el.getAttribute("data-mention") || el.getAttribute("title") || el.textContent || "").trim().replace(/^@+/, "");
            if (p && p.length <= 220 && !seen.has(p)) {
                seen.add(p);
                found.push({ path: p, name: p.split(/[\\/]/).pop() || p });
            }
        });
        return found;
    };

    const modelMenu = document.createElement("div");
    modelMenu.id = MODEL_MENU_ID;
    document.body.appendChild(modelMenu);

    const ICON_USAGE_GAUGE = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true" style="flex-shrink:0"><path d="M418-340q24 24 62 23.5t56-27.5l224-336-336 224q-27 18-28.5 55t22.5 61Zm62-460q59 0 113.5 16.5T696-734l-76 48q-33-17-68.5-25.5T480-720q-133 0-226.5 93.5T160-400q0 42 11.5 83t32.5 77h552q23-38 33.5-79t10.5-85q0-36-8.5-70T766-540l48-76q30 47 47.5 100T880-406q1 57-13 109t-41 99q-11 18-30 28t-40 10H204q-21 0-40-10t-30-28q-26-45-40-95.5T80-400q0-83 31.5-155.5t86-127Q252-737 325-768.5T480-800Z"/></svg>';

    const buildUsageRingSvg = (leftPct) => {
        const pct = Math.max(0, Math.min(100, Number(leftPct) || 0));
        const r = 6.5;
        const c = 2 * Math.PI * r;
        const dash = ((pct / 100) * c).toFixed(2);
        const color = pct <= 10 ? "#f87171" : (pct <= 25 ? "#fbbf24" : "#4ade80");
        return `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style="flex-shrink:0;transform:rotate(-90deg)"><circle cx="8" cy="8" r="${r}" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="2"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${dash} ${c.toFixed(2)}"/></svg>`;
    };

    const effortSub = document.createElement("div");
    effortSub.className = "gw-effort-sub";
    document.body.appendChild(effortSub);

    const usageSub = document.createElement("div");
    usageSub.className = "gw-usage-sub";
    document.body.appendChild(usageSub);

    let cachedUsage = null;
    let usageLoading = false;
    let hoveredModelId = null;
    const cap = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : "";

    const closeUsageSub = () => {
        usageSub.classList.remove("open");
        modelMenu.querySelectorAll(".gw-mm-usage-btn.hovered").forEach((el) => el.classList.remove("hovered"));
    };

    const closeEffortSub = () => {
        effortSub.classList.remove("open");
        hoveredModelId = null;
        modelMenu.querySelectorAll(".gw-mm-item.hovered").forEach((el) => el.classList.remove("hovered"));
    };

    const closeModelMenu = () => {
        modelMenu.classList.remove("open");
        closeEffortSub();
        closeUsageSub();
    };

    const renderUsageSubContent = () => {
        if (usageLoading && !cachedUsage) {
            usageSub.innerHTML = `<div class="gw-usage-head"><span>Usage</span></div><div class="gw-usage-name">Loading usage from gemini.google.com/usage...</div>`;
            return;
        }
        if (!cachedUsage || !cachedUsage.ok) {
            const errMsg = (cachedUsage && cachedUsage.error) || "No usage data available yet.";
            usageSub.innerHTML = `
                <div class="gw-usage-head">
                    <span>Usage</span>
                    <button type="button" class="gw-mm-refresh" data-usage="refresh" title="Refresh">↻</button>
                </div>
                <div class="gw-usage-reset">${escapeHtml(errMsg)}</div>
            `;
            return;
        }
        const renderRow = (title, obj) => {
            if (!obj) return "";
            const left = Math.max(0, Math.min(100, Number(obj.leftPct) || 0));
            const pctColor = left <= 10 ? "#f87171" : (left <= 25 ? "#fbbf24" : "#e4e4e7");
            return `
                <div class="gw-usage-row">
                    <div class="gw-usage-labels">
                        <span class="gw-usage-name">${title}</span>
                        ${obj.resetText ? `<span class="gw-usage-reset">${escapeHtml(obj.resetText)}</span>` : ""}
                    </div>
                    <div class="gw-usage-right">
                        <span style="color:${pctColor}">${left}% left</span>
                        ${buildUsageRingSvg(left)}
                    </div>
                </div>
            `;
        };
        usageSub.innerHTML = `
            <div class="gw-usage-head">
                <span>Usage</span>
                <button type="button" class="gw-mm-refresh" data-usage="refresh" title="Refresh usage">↻</button>
            </div>
            <div class="gw-usage-sec-title">Gemini Web Models</div>
            ${renderRow("Weekly limit", cachedUsage.weekly)}
            ${renderRow("Current limit", cachedUsage.current)}
            <div class="gw-usage-foot">
                <span class="gw-usage-plan">${escapeHtml(cachedUsage.plan || "Google AI")}</span>
                <span>${cachedUsage.updatedText ? escapeHtml(cachedUsage.updatedText) : ""}</span>
            </div>
        `;
    };

    const loadUsage = async (force = false) => {
        if (usageLoading) return;
        usageLoading = true;
        renderUsageSubContent();
        try {
            const data = await callBridge(`/gemini/usage${force ? "?refresh=1" : ""}`);
            if (data) cachedUsage = data;
        } catch (err) {
            cachedUsage = { ok: false, error: "Unable to connect to Local Bridge (8788)." };
        } finally {
            usageLoading = false;
            renderUsageSubContent();
        }
    };

    usageSub.addEventListener("click", (ev) => {
        const ref = ev.target && ev.target.closest ? ev.target.closest('[data-usage="refresh"]') : null;
        if (ref) {
            ev.stopPropagation();
            loadUsage(true);
        }
    });

    const openUsageSubFor = (btnEl) => {
        closeEffortSub();
        modelMenu.querySelectorAll(".gw-mm-usage-btn").forEach((el) => el.classList.add("hovered"));
        renderUsageSubContent();
        const mr = modelMenu.getBoundingClientRect();
        const br = btnEl.getBoundingClientRect();
        usageSub.classList.add("open");
        const sw = usageSub.offsetWidth || 268;
        const sh = usageSub.offsetHeight || 168;
        const openRight = mr.right + sw + 10 < window.innerWidth;
        const left = openRight ? Math.round(mr.right + 4) : Math.max(12, Math.round(mr.left - sw - 4));
        const top = Math.min(window.innerHeight - sh - 12, Math.max(12, Math.round(br.bottom - sh)));
        usageSub.style.left = `${left}px`;
        usageSub.style.top = `${top}px`;
        if (!cachedUsage || Date.now() - (cachedUsage.fetchedAt || 0) > 60000) {
            loadUsage(false);
        }
    };

    const isAiStudioModel = (m) => String(m || "").toLowerCase().startsWith("aistudio:");
    const findAiStudioProfile = (modelId) => {
        const clean = String(modelId || "").replace(/^aistudio:/i, "").trim();
        return aiStudioProfiles.find((p) => p.id === clean) || null;
    };

    const AI_STUDIO_ICON_SVGS = {
        spark: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l2.6 6.4L21 11l-6.4 2.6L12 20l-2.6-6.4L3 11l6.4-2.6L12 2z"/></svg>',
        key: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>',
        bolt: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
        brain: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.04Z"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.04Z"/></svg>',
        code: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
        rocket: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/></svg>',
        terminal: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
        star: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
        cpu: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>',
        flame: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
    };

    const renderAiStudioIconHtml = (icon) => {
        const s = String(icon || "spark").trim();
        if (AI_STUDIO_ICON_SVGS[s]) {
            return `<span class="gw-as-ico">${AI_STUDIO_ICON_SVGS[s]}</span>`;
        }
        if (/^(data:image\/|https:\/\/)/i.test(s)) {
            return `<span class="gw-as-ico"><img src="${escapeHtml(s)}" alt=""/></span>`;
        }
        return `<span class="gw-as-ico">${escapeHtml(s.slice(0, 4))}</span>`;
    };

    const aiStudioModal = document.createElement("div");
    aiStudioModal.id = AISTUDIO_MODAL_ID;
    document.body.appendChild(aiStudioModal);

    const closeAiStudioModal = () => {
        aiStudioModal.classList.remove("open");
    };

    const openAiStudioModal = (editProfile = null) => {
        closeModelMenu();
        const isEdit = Boolean(editProfile && editProfile.id);
        let selectedIcon = (editProfile && editProfile.icon) || "spark";
        let selectedEffort = (editProfile && editProfile.thinkingEffort) || "medium";
        let fetchedModels = aiStudioDefaultModels.slice();
        let nameTouched = isEdit;

        const quickPresets = [
            { id: "gemini-helium", label: "Helium", name: "Gemini Helium" },
            { id: "gemini-4-neon", label: "4 Neon", name: "Gemini 4 Neon" },
            { id: "gemini-4-carbon", label: "4 Carbon", name: "Gemini 4 Carbon" },
            { id: "gemini-3.8-flash", label: "3.8 Flash", name: "Gemini 3.8 Flash" },
            { id: "gemini-3.5-flash-lite", label: "3.5 Lite", name: "Gemini 3.5 Flash-Lite" },
        ];
        const initialModel = (editProfile && editProfile.model) || "gemini-helium";
        const initialName = (editProfile && editProfile.name) || "Gemini Helium";

        const renderDatalist = (list) => {
            const dl = aiStudioModal.querySelector("#gw-as-model-list");
            if (!dl) return;
            dl.innerHTML = (list || []).map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.displayName || m.id)}</option>`).join("");
        };

        aiStudioModal.innerHTML = `
            <div class="gw-as-card" role="dialog" aria-modal="true">
                <div class="gw-as-head">
                    <div class="gw-as-title">
                        <span>${isEdit ? "Edit AI Studio Model" : "Google AI Studio"}</span>
                        <span class="gw-as-badge">API</span>
                    </div>
                    <button type="button" class="gw-as-close" data-as-close="1" title="Close">✕</button>
                </div>

                <div class="gw-as-field">
                    <label class="gw-as-label"><span>Icon & Display Name</span><span class="gw-as-hint">Click icon to customize</span></label>
                    <div class="gw-as-row">
                        <button type="button" class="gw-as-avatar-btn" id="gw-as-avatar-btn" title="Choose icon / emoji / upload">${renderAiStudioIconHtml(selectedIcon)}</button>
                        <input type="text" id="gw-as-name" placeholder="e.g. Gemini Helium" value="${escapeHtml(initialName)}" maxlength="60"/>
                    </div>
                    <div class="gw-as-icon-drawer" id="gw-as-icon-drawer">
                        <div class="gw-as-icons">
                            ${Object.keys(AI_STUDIO_ICON_SVGS).map((k) => `<button type="button" class="gw-as-ico-btn${selectedIcon === k ? " active" : ""}" data-as-icon="${k}" title="${k}">${AI_STUDIO_ICON_SVGS[k]}</button>`).join("")}
                        </div>
                        <div class="gw-as-row">
                            <input type="text" id="gw-as-icon-custom" placeholder="Emoji (🚀) or https://... icon URL" value="${escapeHtml(AI_STUDIO_ICON_SVGS[selectedIcon] ? "" : selectedIcon)}"/>
                            <button type="button" class="gw-as-btn" id="gw-as-icon-upload-btn" title="Upload PNG/SVG (<= 24 KB)">Upload</button>
                            <input type="file" id="gw-as-icon-file" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/gif" style="display:none"/>
                        </div>
                    </div>
                </div>

                <div class="gw-as-field">
                    <label class="gw-as-label">
                        <span>API Key</span>
                        ${isEdit && editProfile.hasApiKey
                            ? `<span class="gw-as-hint">Saved: ${escapeHtml(editProfile.apiKeyPreview || "••••")}</span>`
                            : `<a class="gw-as-link" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Get free key ↗</a>`}
                    </label>
                    <div class="gw-as-row">
                        <input type="password" id="gw-as-key" autocomplete="off" placeholder="${isEdit && editProfile.hasApiKey ? "Leave blank to keep saved key" : "Paste AIza... key here"}"/>
                        <button type="button" class="gw-as-btn" id="gw-as-key-toggle">Show</button>
                        <button type="button" class="gw-as-btn" id="gw-as-fetch-models" title="Verify key & load available models">Test Key</button>
                    </div>
                </div>

                <div class="gw-as-field">
                    <label class="gw-as-label"><span>Model</span><span class="gw-as-hint">Pick preset or type any ID</span></label>
                    <div class="gw-as-presets">
                        ${quickPresets.map((pr) => `<button type="button" class="gw-as-chip${initialModel === pr.id ? " active" : ""}" data-as-preset="${pr.id}" data-as-preset-name="${pr.name}">${pr.label}</button>`).join("")}
                    </div>
                    <input type="text" id="gw-as-model" list="gw-as-model-list" placeholder="gemini-helium" value="${escapeHtml(initialModel)}"/>
                    <datalist id="gw-as-model-list"></datalist>
                </div>

                <div class="gw-as-field">
                    <label class="gw-as-label"><span>Thinking Effort</span></label>
                    <div class="gw-as-pills">
                        ${["off", "low", "medium", "high"].map((e) => `<button type="button" class="gw-as-pill${selectedEffort === e ? " active" : ""}" data-as-eff="${e}">${cap(e)}</button>`).join("")}
                    </div>
                </div>

                <details>
                    <summary>Advanced · Proxy Base URL, Temperature, MCP Tools</summary>
                    <div style="display:flex;flex-direction:column;gap:8px">
                        <div class="gw-as-field">
                            <label class="gw-as-label"><span>Base URL (Proxy / Custom Endpoint)</span></label>
                            <input type="text" id="gw-as-baseurl" placeholder="https://generativelanguage.googleapis.com/v1beta" value="${escapeHtml(editProfile ? editProfile.baseUrl : "https://generativelanguage.googleapis.com/v1beta")}"/>
                        </div>
                        <div class="gw-as-row" style="gap:10px">
                            <div class="gw-as-field" style="flex:1">
                                <label class="gw-as-label"><span>Temperature (0–2)</span></label>
                                <input type="number" id="gw-as-temp" min="0" max="2" step="0.1" value="${escapeHtml(editProfile && editProfile.temperature != null ? String(editProfile.temperature) : "0.7")}"/>
                            </div>
                            <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:#d4d4d8;margin-top:15px;cursor:pointer">
                                <input type="checkbox" id="gw-as-tools" ${!editProfile || editProfile.enableTools !== false ? "checked" : ""}/>
                                <span>Antigravity MCP Tools</span>
                            </label>
                        </div>
                        <div class="gw-as-field">
                            <label class="gw-as-label"><span>System Instruction</span></label>
                            <textarea id="gw-as-sys" rows="2" placeholder="Optional custom instructions...">${escapeHtml(editProfile ? (editProfile.systemInstruction || "") : "")}</textarea>
                        </div>
                    </div>
                </details>

                <div class="gw-as-status" id="gw-as-status"></div>

                <div class="gw-as-foot">
                    <div>
                        ${isEdit ? `<button type="button" class="gw-as-btn danger" id="gw-as-delete">Delete</button>` : ""}
                    </div>
                    <div class="gw-as-row">
                        <button type="button" class="gw-as-btn" data-as-close="1">Cancel</button>
                        <button type="button" class="gw-as-btn primary" id="gw-as-save">Save & Use</button>
                    </div>
                </div>
            </div>
        `;
        renderDatalist(fetchedModels);

        const statusEl = aiStudioModal.querySelector("#gw-as-status");
        const setStatus = (msg, kind = "") => {
            if (!statusEl) return;
            statusEl.textContent = msg || "";
            statusEl.className = `gw-as-status${kind ? ` ${kind}` : ""}`;
        };

        const avatarBtn = aiStudioModal.querySelector("#gw-as-avatar-btn");
        const iconDrawer = aiStudioModal.querySelector("#gw-as-icon-drawer");
        const nameInput = aiStudioModal.querySelector("#gw-as-name");
        const modelInput = aiStudioModal.querySelector("#gw-as-model");
        const keyEl = aiStudioModal.querySelector("#gw-as-key");

        const updatePreview = () => {
            if (avatarBtn) avatarBtn.innerHTML = renderAiStudioIconHtml(selectedIcon);
            aiStudioModal.querySelectorAll(".gw-as-ico-btn").forEach((b) => {
                b.classList.toggle("active", b.getAttribute("data-as-icon") === selectedIcon);
            });
        };

        if (avatarBtn && iconDrawer) {
            avatarBtn.addEventListener("click", () => {
                const open = iconDrawer.classList.toggle("open");
                avatarBtn.classList.toggle("open", open);
            });
        }
        if (nameInput) {
            nameInput.addEventListener("input", () => { nameTouched = true; });
        }

        const syncPresetChips = (mid) => {
            aiStudioModal.querySelectorAll(".gw-as-chip").forEach((c) => {
                c.classList.toggle("active", c.getAttribute("data-as-preset") === mid);
            });
        };
        aiStudioModal.querySelectorAll(".gw-as-chip").forEach((chip) => {
            chip.addEventListener("click", () => {
                const pid = chip.getAttribute("data-as-preset") || "";
                const pname = chip.getAttribute("data-as-preset-name") || pid;
                if (modelInput) modelInput.value = pid;
                if (nameInput && !nameTouched) nameInput.value = pname;
                syncPresetChips(pid);
            });
        });
        if (modelInput) {
            modelInput.addEventListener("input", () => syncPresetChips(modelInput.value.trim()));
        }

        aiStudioModal.querySelectorAll("[data-as-close]").forEach((b) => b.addEventListener("click", closeAiStudioModal));
        aiStudioModal.querySelectorAll(".gw-as-ico-btn").forEach((b) => {
            b.addEventListener("click", () => {
                selectedIcon = b.getAttribute("data-as-icon") || "spark";
                const ci = aiStudioModal.querySelector("#gw-as-icon-custom");
                if (ci) ci.value = "";
                updatePreview();
            });
        });
        const customIconEl = aiStudioModal.querySelector("#gw-as-icon-custom");
        if (customIconEl) {
            customIconEl.addEventListener("input", () => {
                const v = customIconEl.value.trim();
                selectedIcon = v || "spark";
                updatePreview();
            });
        }
        const upBtn = aiStudioModal.querySelector("#gw-as-icon-upload-btn");
        const upInput = aiStudioModal.querySelector("#gw-as-icon-file");
        if (upBtn && upInput) {
            upBtn.addEventListener("click", () => upInput.click());
            upInput.addEventListener("change", () => {
                const f = upInput.files && upInput.files[0];
                if (!f) return;
                if (f.size > 24 * 1024) {
                    setStatus("Icon file must be <= 24 KB.", "err");
                    return;
                }
                const rd = new FileReader();
                rd.onload = () => {
                    if (typeof rd.result === "string") {
                        selectedIcon = rd.result;
                        if (customIconEl) customIconEl.value = "(uploaded image)";
                        updatePreview();
                    }
                };
                rd.readAsDataURL(f);
            });
        }
        const keyToggle = aiStudioModal.querySelector("#gw-as-key-toggle");
        if (keyToggle && keyEl) {
            keyToggle.addEventListener("click", () => {
                const showing = keyEl.type === "text";
                keyEl.type = showing ? "password" : "text";
                keyToggle.textContent = showing ? "Show" : "Hide";
            });
        }
        aiStudioModal.querySelectorAll(".gw-as-pill").forEach((p) => {
            p.addEventListener("click", () => {
                selectedEffort = p.getAttribute("data-as-eff") || "medium";
                aiStudioModal.querySelectorAll(".gw-as-pill").forEach((x) => x.classList.toggle("active", x === p));
            });
        });

        const friendlyBridgeErr = (e) => {
            if (e && e.status === 404) {
                return "Bridge daemon is still running an older build (404). Restart tailscale-bridge node process or run start-antigravity-mod.bat.";
            }
            return String((e && e.message) || e || "Request failed.");
        };

        const fetchBtn = aiStudioModal.querySelector("#gw-as-fetch-models");
        if (fetchBtn) {
            fetchBtn.addEventListener("click", async () => {
                setStatus("Testing API key...", "");
                fetchBtn.disabled = true;
                fetchBtn.textContent = "Testing...";
                try {
                    const r = await callBridge("/gemini/aistudio/models", {
                        apiKey: keyEl ? keyEl.value.trim() : "",
                        profileId: isEdit ? editProfile.id : "",
                        baseUrl: (aiStudioModal.querySelector("#gw-as-baseurl")?.value || "").trim(),
                    });
                    if (r && r.ok && Array.isArray(r.models) && r.models.length) {
                        fetchedModels = r.models;
                        renderDatalist(fetchedModels);
                        setStatus(r.fallback ? (r.note || "Enter an API key to test live connection.") : `✓ Connected · ${fetchedModels.length} models available`, r.fallback ? "" : "ok");
                    } else {
                        setStatus((r && r.error) || "Invalid API key or connection failed.", "err");
                    }
                } catch (e) {
                    setStatus(friendlyBridgeErr(e), "err");
                } finally {
                    fetchBtn.disabled = false;
                    fetchBtn.textContent = "Test Key";
                }
            });
        }
        const delBtn = aiStudioModal.querySelector("#gw-as-delete");
        if (delBtn && isEdit) {
            delBtn.addEventListener("click", async () => {
                delBtn.disabled = true;
                try {
                    const r = await callBridge("/gemini/aistudio/profiles/delete", { id: editProfile.id });
                    if (r && r.ok) {
                        aiStudioProfiles = Array.isArray(r.profiles) ? r.profiles : [];
                        if (r.geminiModel) geminiModel = r.geminiModel;
                        if (r.geminiEffort) geminiEffort = r.geminiEffort;
                        syncButtons();
                        closeAiStudioModal();
                    }
                } catch (e) {
                    setStatus(friendlyBridgeErr(e), "err");
                } finally {
                    delBtn.disabled = false;
                }
            });
        }
        const saveBtn = aiStudioModal.querySelector("#gw-as-save");
        if (saveBtn) {
            saveBtn.addEventListener("click", async () => {
                setStatus("", "");
                const modelVal = (modelInput ? modelInput.value : "").trim();
                const nameVal = (nameInput ? nameInput.value : "").trim() || modelVal || "AI Studio";
                const apiKeyVal = keyEl ? keyEl.value.trim() : "";
                const baseUrlVal = (aiStudioModal.querySelector("#gw-as-baseurl")?.value || "").trim();
                const tempVal = Number(aiStudioModal.querySelector("#gw-as-temp")?.value);
                const sysVal = aiStudioModal.querySelector("#gw-as-sys")?.value || "";
                const toolsVal = Boolean(aiStudioModal.querySelector("#gw-as-tools")?.checked);
                if (!modelVal) {
                    setStatus("Please select or enter a Model ID.", "err");
                    return;
                }
                if (!isEdit && !apiKeyVal) {
                    setStatus("Please paste your Google AI Studio API Key.", "err");
                    return;
                }
                saveBtn.disabled = true;
                saveBtn.textContent = "Saving...";
                try {
                    const r = await callBridge("/gemini/aistudio/profiles", {
                        ...(isEdit ? { id: editProfile.id } : {}),
                        name: nameVal,
                        icon: selectedIcon,
                        model: modelVal,
                        apiKey: apiKeyVal,
                        baseUrl: baseUrlVal,
                        thinkingEffort: selectedEffort,
                        temperature: Number.isFinite(tempVal) ? tempVal : 0.7,
                        systemInstruction: sysVal,
                        enableTools: toolsVal,
                        select: true,
                    });
                    if (!r || !r.ok) {
                        setStatus((r && r.error) || "Failed to save AI Studio profile.", "err");
                        return;
                    }
                    aiStudioProfiles = Array.isArray(r.profiles) ? r.profiles : aiStudioProfiles;
                    if (r.geminiModel) geminiModel = r.geminiModel;
                    if (r.geminiEffort) geminiEffort = r.geminiEffort;
                    syncButtons();
                    closeAiStudioModal();
                } catch (e) {
                    setStatus(friendlyBridgeErr(e), "err");
                } finally {
                    saveBtn.disabled = false;
                    saveBtn.textContent = "Save & Use";
                }
            });
        }

        aiStudioModal.classList.add("open");
        if (keyEl && !isEdit) setTimeout(() => keyEl.focus(), 40);
        else if (nameInput) setTimeout(() => nameInput.focus(), 40);
    };

    aiStudioModal.addEventListener("click", (ev) => {
        if (ev.target === aiStudioModal) closeAiStudioModal();
    });
    aiStudioModal.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
            ev.stopPropagation();
            closeAiStudioModal();
        }
    });

    const openEffortSubFor = (modelId, rowEl) => {
        closeUsageSub();
        hoveredModelId = modelId;
        modelMenu.querySelectorAll(".gw-mm-item").forEach((el) => {
            el.classList.toggle("hovered", el.getAttribute("data-mm-row") === modelId);
        });
        const isAs = isAiStudioModel(modelId);
        const efforts = isAs
            ? [
                { id: "off", label: "Off" },
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
            ]
            : [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
            ];
        effortSub.innerHTML = `
            <div class="gw-eff-head">
                <span>Thinking effort</span>
                ${ICON_INFO_SM}
            </div>
            ${efforts.map((e) => {
                const sel = geminiModel === modelId && geminiEffort === e.id;
                return `<button type="button" class="gw-eff-item${sel ? " is-selected" : ""}" data-mm-model="${escapeHtml(modelId)}" data-mm-effort="${e.id}"><span>${e.label}</span><span class="gw-eff-check">${sel ? ICON_TICK_SM : ""}</span></button>`;
            }).join("")}
        `;

        const mr = modelMenu.getBoundingClientRect();
        const rr = rowEl.getBoundingClientRect();
        effortSub.classList.add("open");
        const sw = effortSub.offsetWidth || 164;
        const sh = effortSub.offsetHeight || 116;
        const openRight = mr.right + sw + 10 < window.innerWidth;
        const left = openRight ? Math.round(mr.right + 4) : Math.max(12, Math.round(mr.left - sw - 4));
        const top = Math.min(window.innerHeight - sh - 12, Math.max(12, Math.round(rr.top - 28)));
        effortSub.style.left = `${left}px`;
        effortSub.style.top = `${top}px`;
    };

    const renderModelMenu = () => {
        const models = [
            { id: "neon", name: "Gemini Neon", isNew: true, hasEffort: true },
            { id: "helium", name: "Gemini Helium", isNew: true, hasEffort: true },
            { id: "neon_task", name: "Gemini Neon", sub: "Task", isNew: true, hasEffort: false },
            { id: "helium_task", name: "Gemini Helium", sub: "Task", isNew: true, hasEffort: false },
        ];
        const asRowsHtml = aiStudioProfiles.length
            ? aiStudioProfiles.map((p) => {
                const mid = `aistudio:${p.id}`;
                const isCur = geminiModel === mid;
                const effText = cap(isCur ? geminiEffort : (p.thinkingEffort || "medium"));
                return `
                <button type="button" class="gw-mm-item${isCur ? " is-current" : ""}" data-mm-row="${escapeHtml(mid)}" data-mm-has-effort="1" data-as-id="${escapeHtml(p.id)}">
                    <span class="gw-mm-left">
                        ${renderAiStudioIconHtml(p.icon)}
                        <span class="gw-mm-name">${escapeHtml(p.name)}</span>
                        <span class="gw-mm-eff-lbl">${escapeHtml(effText)}</span>
                        <span class="gw-mm-api-pill">API</span>
                    </span>
                    <span class="gw-mm-right">
                        <span class="gw-mm-edit-btn" data-as-edit="${escapeHtml(p.id)}" title="Edit AI Studio config">✎</span>
                        <span class="gw-mm-tick">${ICON_TICK_SM}</span>
                        <span class="gw-mm-arrow">${ICON_RIGHT_SM}</span>
                    </span>
                </button>`;
            }).join("")
            : `<div style="padding:4px 8px 6px;font-size:11px;color:rgba(161,161,170,0.7)">No API key configured yet</div>`;

        modelMenu.innerHTML = `
            <div class="gw-mm-head">
                <span>Model</span>
                <button type="button" class="gw-mm-refresh" data-mm="refresh" title="Refresh">↻</button>
            </div>
            ${models.map((m) => {
                const isCur = geminiModel === m.id;
                const effText = m.hasEffort ? (isCur && geminiEffort !== "task" ? cap(geminiEffort) : "Medium") : m.sub;
                return `
                <button type="button" class="gw-mm-item${isCur ? " is-current" : ""}${m.hasEffort ? "" : " is-direct"}" data-mm-row="${m.id}" data-mm-has-effort="${m.hasEffort ? "1" : "0"}">
                    <span class="gw-mm-left">
                        ${ICON_GEMINI_SPARK}
                        <span class="gw-mm-name">${m.name}</span>
                        <span class="gw-mm-eff-lbl">${effText}</span>
                        ${m.isNew ? `<span class="gw-mm-new"><span>New</span>${ICON_INFO_SM}</span>` : ""}
                    </span>
                    <span class="gw-mm-right"><span class="gw-mm-tick">${ICON_TICK_SM}</span>${m.hasEffort ? `<span class="gw-mm-arrow">${ICON_RIGHT_SM}</span>` : ""}</span>
                </button>`;
            }).join("")}
            <div class="gw-mm-sep"></div>
            <div class="gw-mm-sec"><span>Google AI Studio (API)</span></div>
            ${asRowsHtml}
            <button type="button" class="gw-mm-usage-btn" data-mm="add-aistudio">
                <span class="gw-mm-left"><span class="gw-as-ico">${AI_STUDIO_ICON_SVGS.key}</span><span>+ Add AI Studio Model</span></span>
            </button>
            <div class="gw-mm-sep"></div>
            <button type="button" class="gw-mm-usage-btn" data-mm="usage">
                <span class="gw-mm-left">${ICON_USAGE_GAUGE}<span>View Usage</span></span>
                <span class="gw-mm-arrow">${ICON_RIGHT_SM}</span>
            </button>
        `;
        const addAsBtn = modelMenu.querySelector('[data-mm="add-aistudio"]');
        if (addAsBtn) {
            addAsBtn.addEventListener("mouseenter", () => { closeEffortSub(); closeUsageSub(); });
            addAsBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                openAiStudioModal(null);
            });
        }
        const usageBtn = modelMenu.querySelector('[data-mm="usage"]');
        if (usageBtn) {
            usageBtn.addEventListener("mouseenter", () => openUsageSubFor(usageBtn));
            usageBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                openUsageSubFor(usageBtn);
            });
        }
        modelMenu.querySelectorAll("[data-as-edit]").forEach((editBtn) => {
            editBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                const pid = editBtn.getAttribute("data-as-edit");
                const prof = aiStudioProfiles.find((p) => p.id === pid);
                if (prof) openAiStudioModal(prof);
            });
        });
        modelMenu.querySelectorAll(".gw-mm-item").forEach((rowEl) => {
            const mid = rowEl.getAttribute("data-mm-row");
            const hasEffort = rowEl.getAttribute("data-mm-has-effort") === "1";
            if (hasEffort) {
                rowEl.addEventListener("mouseenter", () => openEffortSubFor(mid, rowEl));
                rowEl.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    if (isAiStudioModel(mid)) {
                        const prof = findAiStudioProfile(mid);
                        const eff = (prof && prof.thinkingEffort) || "medium";
                        geminiModel = mid;
                        geminiEffort = eff;
                        const seq = ++modelSwitchSeq;
                        switchingModel = true;
                        syncButtons();
                        closeModelMenu();
                        try {
                            await callBridge("/gemini/model", { model: mid, effort: eff });
                        } catch {} finally {
                            if (seq === modelSwitchSeq) {
                                switchingModel = false;
                                syncButtons();
                            }
                        }
                        return;
                    }
                    openEffortSubFor(mid, rowEl);
                });
            } else {
                rowEl.addEventListener("mouseenter", () => closeEffortSub());
                rowEl.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    geminiModel = mid;
                    geminiEffort = "task";
                    const seq = ++modelSwitchSeq;
                    switchingModel = true;
                    syncButtons();
                    closeModelMenu();
                    try {
                        await callBridge("/gemini/model", { model: mid, effort: "task" });
                    } catch {} finally {
                        if (seq === modelSwitchSeq) {
                            switchingModel = false;
                            syncButtons();
                        }
                    }
                });
            }
        });
    };

    const openModelMenuNear = (btn) => {
        closeMenu();
        closeEffortSub();
        renderModelMenu();
        const r = btn.getBoundingClientRect();
        modelMenu.classList.add("open");
        const mw = modelMenu.offsetWidth || 312;
        const mh = modelMenu.offsetHeight || 96;
        const left = Math.min(window.innerWidth - mw - 12, Math.max(12, Math.round(r.left)));
        const top = Math.max(12, Math.round(r.top - mh - 8));
        modelMenu.style.left = `${left}px`;
        modelMenu.style.top = `${top}px`;
    };

    modelMenu.addEventListener("click", async (ev) => {
        const refBtn = ev.target && ev.target.closest ? ev.target.closest('[data-mm="refresh"]') : null;
        if (refBtn) {
            await syncBridgeMeta();
            renderModelMenu();
        }
    });

    effortSub.addEventListener("click", async (ev) => {
        const item = ev.target && ev.target.closest ? ev.target.closest("button[data-mm-model]") : null;
        if (!item) return;
        const m = item.getAttribute("data-mm-model");
        const e = item.getAttribute("data-mm-effort");
        geminiModel = m;
        geminiEffort = e;
        const seq = ++modelSwitchSeq;
        switchingModel = true;
        syncButtons();
        closeModelMenu();
        try {
            await callBridge("/gemini/model", { model: m, effort: e });
        } catch {} finally {
            if (seq === modelSwitchSeq) {
                switchingModel = false;
                syncButtons();
            }
        }
    });

    const hiddenWelcomeNodes = new Set();
    let lastRenderedConvId = "";

    const escapeHtml = (s) =>
        String(s || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");

    const highlightCode = (raw) => {
        const src = String(raw || "");
        const tokenRe = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\/\/[^\n]*|(?:^|(?<=[\s;(]))#[^\n]*)|(\b(?:const|let|var|function|return|async|await|import|from|export|if|else|for|while|try|catch|finally|class|new|def|pub|fn|struct|impl|true|false|null|undefined|None|True|False)\b)|(\b\d+(?:\.\d+)?\b)|(^[\s]*\$[^\n]*)/gm;
        let out = "";
        let lastIdx = 0;
        let m;
        while ((m = tokenRe.exec(src)) !== null) {
            if (m.index > lastIdx) out += escapeHtml(src.slice(lastIdx, m.index));
            const [full, str, com, kw, num, cmd] = m;
            const esc = escapeHtml(full);
            if (str) out += `<span class="gw-tok-str">${esc}</span>`;
            else if (com) out += `<span class="gw-tok-com">${esc}</span>`;
            else if (cmd) out += `<span class="gw-tok-cmd">${esc}</span>`;
            else if (kw) out += `<span class="gw-tok-kw">${esc}</span>`;
            else if (num) out += `<span class="gw-tok-num">${esc}</span>`;
            else out += esc;
            lastIdx = tokenRe.lastIndex;
        }
        if (lastIdx < src.length) out += escapeHtml(src.slice(lastIdx));
        return out;
    };

    const buildTurnFileMap = (tools) => {
        const map = new Map();
        if (!Array.isArray(tools)) return map;
        for (const tk of tools) {
            const fp = tk && tk.resolvedPath ? String(tk.resolvedPath) : "";
            if (!fp) continue;
            const norm = fp.replace(/\\/g, "/");
            const base = norm.split("/").filter(Boolean).pop() || "";
            if (base && /\.[a-z0-9]{1,5}$/i.test(base)) {
                map.set(base.toLowerCase(), norm);
            }
        }
        return map;
    };

    const renderMarkdown = (md, fileMap) => {
        const src = String(md || "").replace(/\r\n/g, "\n");
        const blocks = [];
        const withPlaceholders = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
            const idx = blocks.length;
            blocks.push(`<pre><code>${highlightCode(code.replace(/\n$/, ""))}</code></pre>`);
            return `\u0000BLOCK_${idx}\u0000`;
        });
        const lines = withPlaceholders.split("\n");
        const out = [];
        const listStack = [];

        const closeListsTo = (minIndent) => {
            while (listStack.length && listStack[listStack.length - 1].indent > minIndent) {
                out.push(`</${listStack.pop().tag}>`);
            }
        };
        const closeAllLists = () => {
            while (listStack.length) out.push(`</${listStack.pop().tag}>`);
        };

        const inlineFmt = (line) => {
            // Tách inline code trước để tránh format nhầm bên trong backtick;
            // nếu là tên file trùng với file đã đọc/sửa trong lượt này -> tự nâng cấp thành link file clickable có badge!
            const codes = [];
            const noCode = String(line || "").replace(/`([^`]+)`/g, (_, c) => {
                const i = codes.length;
                const trimmed = String(c || "").trim();
                const normTrim = trimmed.replace(/\\/g, "/");
                const base = normTrim.split("/").filter(Boolean).pop() || "";
                const looksLikeFile = base && /\.[a-z0-9]{1,5}$/i.test(base) && !trimmed.includes(" ");
                const matchedPath = looksLikeFile && fileMap && fileMap.get(base.toLowerCase());
                if (matchedPath) {
                    const uri = matchedPath.startsWith("file://") ? matchedPath : `file:///${matchedPath.replace(/^\/+/, "")}`;
                    const badge = getExtBadge(base);
                    const badgeHtml = badge ? `<span class="gw-ext-badge" style="color:${badge.color};margin-right:3px">${badge.label}</span>` : "";
                    codes.push(`<a class="gw-inline-file" href="#" data-gw-file="${escapeHtml(uri)}">${badgeHtml}${escapeHtml(base)}</a>`);
                } else {
                    codes.push(`<code>${escapeHtml(c)}</code>`);
                }
                return `\u0001CODE_${i}\u0001`;
            });
            const links = [];
            const noLinks = noCode.replace(/\[([^\]]+)\]\((file:\/\/\/[^)]+)\)/g, (_, label, href) => {
                const i = links.length;
                const badge = getExtBadge(label) || getExtBadge(href);
                const badgeHtml = badge ? `<span class="gw-ext-badge" style="color:${badge.color};margin-right:3px">${badge.label}</span>` : "";
                links.push(`<a class="gw-inline-file" href="#" data-gw-file="${escapeHtml(href)}">${badgeHtml}${escapeHtml(label)}</a>`);
                return `\u0001LINK_${i}\u0001`;
            });
            let html = escapeHtml(noLinks)
                .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
                .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
            html = html.replace(/\u0001LINK_(\d+)\u0001/g, (_, i) => links[Number(i)] || "");
            html = html.replace(/\u0001CODE_(\d+)\u0001/g, (_, i) => codes[Number(i)] || "");
            return html;
        };

        const parseTableCells = (rowLine) => {
            let s = String(rowLine || "").trim();
            if (s.startsWith("|")) s = s.slice(1);
            if (s.endsWith("|")) s = s.slice(0, -1);
            return s.split("|").map((c) => c.trim());
        };
        const isTableSepLine = (rowLine) => {
            const s = String(rowLine || "").trim();
            if (!s.includes("|") || !s.includes("-")) return false;
            const cells = parseTableCells(s);
            return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
        };

        for (let idx = 0; idx < lines.length; idx++) {
            const line = lines[idx];
            const blockMatch = line.match(/^\u0000BLOCK_(\d+)\u0000$/);
            if (blockMatch) {
                closeAllLists();
                out.push(blocks[Number(blockMatch[1])]);
                continue;
            }
            // GFM Markdown Table (header | separator | rows)
            if (line.includes("|") && idx + 1 < lines.length && isTableSepLine(lines[idx + 1])) {
                closeAllLists();
                const headers = parseTableCells(line);
                const aligns = parseTableCells(lines[idx + 1]).map((c) => {
                    if (c.startsWith(":") && c.endsWith(":")) return "center";
                    if (c.endsWith(":")) return "right";
                    return "left";
                });
                idx += 2;
                const rows = [];
                while (idx < lines.length && lines[idx].trim() && lines[idx].includes("|")) {
                    rows.push(parseTableCells(lines[idx]));
                    idx += 1;
                }
                idx -= 1;
                const thead = `<thead><tr>${headers.map((h, ci) => `<th style="text-align:${aligns[ci] || "left"}">${inlineFmt(h)}</th>`).join("")}</tr></thead>`;
                const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td style="text-align:${aligns[ci] || "left"}">${inlineFmt(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
                out.push(`<div class="gw-table-wrap"><table>${thead}${tbody}</table></div>`);
                continue;
            }
            const ulMatch = line.match(/^(\s*)[-*•]\s+(.*)$/);
            const olMatch = !ulMatch && line.match(/^(\s*)\d+\.\s+(.*)$/);
            if (ulMatch || olMatch) {
                const m = ulMatch || olMatch;
                const tag = ulMatch ? "ul" : "ol";
                const indent = m[1].replace(/\t/g, "  ").length;
                closeListsTo(indent);
                const top = listStack[listStack.length - 1];
                if (!top || indent > top.indent) {
                    out.push(`<${tag}>`);
                    listStack.push({ tag, indent });
                } else if (top.tag !== tag) {
                    out.push(`</${listStack.pop().tag}>`);
                    out.push(`<${tag}>`);
                    listStack.push({ tag, indent });
                }
                out.push(`<li>${inlineFmt(m[2])}</li>`);
                continue;
            }
            if (!line.trim()) continue;
            closeAllLists();
            const hMatch = line.match(/^#{1,3}\s+(.*)$/);
            if (hMatch) {
                out.push(`<p><strong>${inlineFmt(hMatch[1])}</strong></p>`);
            } else {
                out.push(`<p>${inlineFmt(line)}</p>`);
            }
        }
        closeAllLists();
        return out.join("") || `<p>${escapeHtml(src)}</p>`;
    };

    const ICON_CHEV = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';

    const formatDuration = (sec) => {
        const s = Math.max(1, Math.round(Number(sec) || 1));
        if (s < 60) return `${s}s`;
        const m = Math.round(s / 60);
        return `${m}m`;
    };

    const formatRelTime = (ts) => {
        const diff = Math.max(0, Math.floor((Date.now() - (ts || Date.now())) / 1000));
        if (diff < 45) return "just now";
        const mins = Math.floor(diff / 60);
        if (mins < 60) return `${mins}m ago`;
        const hrs = Math.floor(mins / 60);
        if (hrs < 24) return `${hrs}h ago`;
        return `${Math.floor(hrs / 24)}d ago`;
    };

    const copyToClipboard = async (text) => {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (_) {}
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
        } catch (_) {
            return false;
        }
    };

    const ICON_COPY = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M362.31-260Q332-260 311-281t-21-51.31V-787.69Q290-818 311-839t51.31-21H697.69Q728-860 749-839t21,51.31v455.38Q770-302 749-281t-51.31,21H362.31Zm0-60H697.69q4.62,0 8.46-3.85t3.85-8.46V-787.69q0-4.62-3.85-8.46T697.69-800H362.31q-4.62,0-8.46,3.85T350-787.69v455.38q0,4.62 3.85,8.46t8.46,3.85Zm-140,200Q192-120 171-141t-21-51.31V-677.69q0-12.77 8.62-21.38T180-707.69t21.38,8.62T210-677.69v485.38q0,4.62 3.85,8.46t8.46,3.85H587.69q12.77,0 21.38,8.62T617.69-150t-8.62,21.38T587.69-120H222.31Z"/></svg>';
    const ICON_CHECK = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    const ICON_RETRY = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M530-140V-290.77q-18.77-68.62-66-101.81T360.85-425.77q-16.39,0-33.15,1.88t-32.77,4.65l73.39,74l-42.15,42.15L180-449.23L326.15-595.38l42.15,42.15l-73.39,74q14.77-2.77 30.54-4.15t32.92-1.38q49.39,0 93.96,18.69T530-407.54V-704.69l-74,74l-42.15-42.77L560-819.61L706.15-673.46L664-631.31l-74-73.39V-140H530Z"/></svg>';
    const ICON_UP = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M709.23-140H288.46V-620L553.85-883.84L587.69-850q6.23,6.23 10.35,16.5t4.12,19.35V-804L559.69-620h268q28.54,0 50.42,21.88T900-547.69v64.61q0,6.23-1.62,13.46t-3.62,13.46L780.15-185.69q-8.62,19.23-28.85,32.46T709.23-140ZM348.46-200H709.23q4.23,0 8.65-2.31t6.73-7.69L840-480v-67.69q0-5.39-3.46-8.85T827.69-560H483.85L534-779.23L348.46-594.46V-200Zm-60-420v60H160v360H288.46v60H100V-620H288.46Z"/></svg>';
    const ICON_DOWN = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M250.77-803.84H671.54v480L406.15-60L372.31-93.85q-6.23-6.23-10.35-16.5t-4.12-19.35v-10.15l42.46-184h-268q-28.54,0-50.42-21.88T60-396.15v-64.61q0-6.23 1.62-13.46t3.62-13.46L179.85-758.15q8.62-19.23 28.85-32.46t42.08-13.23Zm360.77,60H250.77q-4.23,0-8.65,2.31t-6.73,7.69L120-463.84v67.69q0,5.39 3.46,8.85t8.85,3.46H476.15L426-164.61L611.54-349.38V-743.84Zm60,420v-60H800v-360H671.54v-60H860v480H671.54Z"/></svg>';

    const EXT_COLORS = {
        js: "#eab308", mjs: "#eab308", cjs: "#eab308", jsx: "#38bdf8",
        ts: "#3b82f6", tsx: "#38bdf8", py: "#60a5fa", rs: "#fb923c",
        json: "#a1a1aa", md: "#60a5fa", css: "#c084fc", html: "#f97316",
        ps1: "#38bdf8", bat: "#a3e635", sh: "#a3e635", toml: "#f59e0b"
    };

    const getExtBadge = (filePath) => {
        const s = String(filePath || "");
        const m = s.match(/\.([a-z0-9]{1,4})$/i);
        if (!m) return null;
        const ext = m[1].toLowerCase();
        return { label: ext.toUpperCase().slice(0, 3), color: EXT_COLORS[ext] || "#9ca3af" };
    };

    const ICON_REVIEW = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M240-80q-33 0-56.5-23.5T160-160v-640q0-33 23.5-56.5T240-880h320l240 240v480q0 33-23.5 56.5T720-80H240Zm280-520v-200H240v640h480v-440H520ZM320-280h320v-60H320v60Zm0-140h320v-60H320v60Z"/></svg>';
    const navigateAntigravityTab = (tabValue) => {
        try {
            const url = new URL(window.location.href);
            const curTab = url.searchParams.get("tab") || "";
            if (curTab === tabValue) {
                // Nếu URL đã đang giữ đúng tab này (VD user vừa đóng side pane rồi bấm mở lại lần 2)
                // -> tạm bỏ param tab rồi đặt lại ngay để React Router mở lại panel 100%!
                url.searchParams.delete("tab");
                window.history.replaceState(window.history.state, "", url.toString());
                window.dispatchEvent(new PopStateEvent("popstate"));
                requestAnimationFrame(() => {
                    const u2 = new URL(window.location.href);
                    u2.searchParams.set("tab", tabValue);
                    window.history.pushState(window.history.state, "", u2.toString());
                    window.dispatchEvent(new PopStateEvent("popstate"));
                });
                return;
            }
            url.searchParams.set("tab", tabValue);
            window.history.pushState(window.history.state, "", url.toString());
            window.dispatchEvent(new PopStateEvent("popstate"));
        } catch (_) {}
    };

    const openReviewInAntigravity = (fallbackPath) => {
        try {
            const topRev = Array.from(document.querySelectorAll("button, [role='tab']")).find((b) => {
                if (b.classList.contains("gw-review-btn") || (b.innerText || "").trim() !== "Review") return false;
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 64;
            });
            if (topRev) {
                topRev.click();
                return;
            }
            navigateAntigravityTab("review");
        } catch (_) {
            if (fallbackPath) openFileInAntigravity(fallbackPath);
        }
    };

    // Inline Diff / Review & Checkpoint Modal (Undo / Keep / Per-file Revert)
    const diffBackdrop = document.createElement("div");
    diffBackdrop.className = "gw-diff-backdrop";
    diffBackdrop.innerHTML = `
        <div class="gw-diff-modal" role="dialog" aria-label="Gemini Web Diff Review">
            <div class="gw-diff-header">
                <div class="gw-diff-title" data-diff="title">Review Changes</div>
                <div class="gw-diff-hactions">
                    <button type="button" class="gw-diff-hbtn" data-diff="native">Native Review</button>
                    <button type="button" class="gw-diff-hbtn danger" data-diff="revert-all">Undo Turn</button>
                    <button type="button" class="gw-diff-hbtn primary" data-diff="keep-all">Keep All</button>
                    <button type="button" class="gw-diff-hbtn" data-diff="close">✕</button>
                </div>
            </div>
            <div class="gw-diff-body" data-diff="body"></div>
        </div>
    `;
    document.body.appendChild(diffBackdrop);

    let currentDiffTurn = null;
    const closeDiffModal = () => {
        diffBackdrop.classList.remove("open");
        currentDiffTurn = null;
    };
    diffBackdrop.addEventListener("click", (ev) => {
        if (ev.target === diffBackdrop) closeDiffModal();
    });

    const openTurnDiffModal = async (turnObj, fallbackPath) => {
        const turnId = turnObj && turnObj.id ? String(turnObj.id) : "";
        if (!turnId) {
            openReviewInAntigravity(fallbackPath);
            return;
        }
        currentDiffTurn = turnObj;
        const titleEl = diffBackdrop.querySelector('[data-diff="title"]');
        const bodyEl = diffBackdrop.querySelector('[data-diff="body"]');
        const revAllBtn = diffBackdrop.querySelector('[data-diff="revert-all"]');
        const keepAllBtn = diffBackdrop.querySelector('[data-diff="keep-all"]');
        titleEl.textContent = "Loading diff...";
        bodyEl.innerHTML = `<div style="padding:18px;color:#a1a1aa;font-size:13px;">Loading checkpoint for this turn...</div>`;
        diffBackdrop.classList.add("open");

        let data = null;
        try {
            data = await callBridge(`/gemini/diff?turnId=${encodeURIComponent(turnId)}`);
        } catch (_) {}

        if (!data || !data.ok || !Array.isArray(data.files) || !data.files.length) {
            closeDiffModal();
            openReviewInAntigravity(fallbackPath);
            return;
        }

        const totalAdd = data.files.reduce((s, f) => s + (f.added || 0), 0);
        const totalDel = data.files.reduce((s, f) => s + (f.removed || 0), 0);
        const statusBadge = data.status === "reverted" ? " • Reverted" : (data.status === "kept" ? " • Kept" : "");
        titleEl.innerHTML = `<span>${data.files.length} file${data.files.length > 1 ? "s" : ""} changed</span>` +
            (totalAdd ? `<span class="gw-diff-add">+${totalAdd}</span>` : "") +
            (totalDel ? `<span class="gw-diff-del">-${totalDel}</span>` : "") +
            `<span style="color:#a1a1aa;font-size:12px;">${escapeHtml(statusBadge)}</span>`;

        revAllBtn.disabled = data.status === "reverted";
        keepAllBtn.disabled = data.status === "kept" || data.status === "reverted";

        bodyEl.innerHTML = "";
        for (const f of data.files) {
            const card = document.createElement("div");
            card.className = "gw-diff-file";

            const fh = document.createElement("div");
            fh.className = "gw-diff-fhead";
            const badge = getExtBadge(f.path);
            const badgeHtml = badge ? `<span class="gw-ext-badge" style="color:${badge.color};margin-right:5px">${badge.label}</span>` : "";
            const leftInfo = document.createElement("div");
            leftInfo.style.cssText = "display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;";
            leftInfo.innerHTML = `${badgeHtml}<span style="color:#f4f4f6;font-weight:500;">${escapeHtml(f.relPath || f.path)}</span>` +
                (f.added ? `<span class="gw-diff-add">+${f.added}</span>` : "") +
                (f.removed ? `<span class="gw-diff-del">-${f.removed}</span>` : "") +
                (f.reverted ? `<span style="color:#fbbf24;font-size:11.5px;">(Reverted)</span>` : "");

            const fActs = document.createElement("div");
            fActs.style.cssText = "display:inline-flex;align-items:center;gap:6px;flex-shrink:0;";
            const openBtn = document.createElement("button");
            openBtn.type = "button";
            openBtn.className = "gw-diff-hbtn";
            openBtn.textContent = "Open";
            openBtn.addEventListener("click", () => {
                closeDiffModal();
                openFileInAntigravity(f.path);
            });
            const revFileBtn = document.createElement("button");
            revFileBtn.type = "button";
            revFileBtn.className = "gw-diff-hbtn danger";
            revFileBtn.textContent = f.reverted ? "Reverted" : "Revert File";
            revFileBtn.disabled = Boolean(f.reverted);
            revFileBtn.addEventListener("click", async () => {
                revFileBtn.disabled = true;
                revFileBtn.textContent = "Reverting...";
                const res = await callBridge("/gemini/checkpoint/revert", { turnId, filePath: f.path }).catch(() => null);
                if (res && res.ok) {
                    if (turnObj && res.status) {
                        turnObj.checkpointStatus = res.status;
                        persistTurns();
                        renderTurns(false);
                    }
                    openTurnDiffModal(turnObj, fallbackPath);
                } else {
                    revFileBtn.textContent = "Error";
                }
            });
            fActs.append(openBtn, revFileBtn);
            fh.append(leftInfo, fActs);

            const codeBox = document.createElement("div");
            codeBox.className = "gw-diff-code";
            if (!Array.isArray(f.lines) || !f.lines.length) {
                codeBox.innerHTML = `<div class="gw-diff-ln fold">${f.reverted ? "File has been reverted to original" : "No content differences"}</div>`;
            } else {
                const hunkMeta = new Map();
                for (const h of (f.hunks || [])) hunkMeta.set(Number(h.hunkId), h);
                const seenHunks = new Set();
                const frag = document.createDocumentFragment();
                for (const ln of f.lines) {
                    if (ln.hunkId && !seenHunks.has(ln.hunkId) && !f.reverted) {
                        seenHunks.add(ln.hunkId);
                        const hm = hunkMeta.get(Number(ln.hunkId));
                        const hbar = document.createElement("div");
                        hbar.className = "gw-hunk-bar";
                        const hLabel = document.createElement("span");
                        hLabel.textContent = `@@ Hunk #${ln.hunkId} (L${hm ? hm.newStart : "?"}${hm && hm.added ? ` +${hm.added}` : ""}${hm && hm.removed ? ` -${hm.removed}` : ""}) @@`;
                        const hActions = document.createElement("div");
                        hActions.className = "gw-hunk-actions";
                        const hAcc = document.createElement("button");
                        hAcc.type = "button";
                        hAcc.className = "gw-hunk-btn accept";
                        hAcc.textContent = "Accept Hunk";
                        hAcc.addEventListener("click", () => {
                            hAcc.disabled = true;
                            hAcc.textContent = "Accepted ✓";
                            hbar.style.background = "rgba(74, 222, 128, 0.1)";
                        });
                        const hRej = document.createElement("button");
                        hRej.type = "button";
                        hRej.className = "gw-hunk-btn";
                        hRej.textContent = "Reject Hunk";
                        const targetHunkId = ln.hunkId;
                        hRej.addEventListener("click", async () => {
                            hRej.disabled = true;
                            hRej.textContent = "Reverting...";
                            const res = await callBridge("/gemini/checkpoint/revert-hunk", {
                                turnId,
                                filePath: f.path,
                                hunkId: targetHunkId,
                            }).catch(() => null);
                            if (res && res.ok) {
                                openTurnDiffModal(turnObj, fallbackPath);
                            } else {
                                hRej.textContent = "Mismatch";
                            }
                        });
                        hActions.append(hAcc, hRej);
                        hbar.append(hLabel, hActions);
                        frag.appendChild(hbar);
                    }
                    const rowDiv = document.createElement("div");
                    if (ln.type === "fold") {
                        rowDiv.className = "gw-diff-ln fold";
                        rowDiv.textContent = ln.text;
                    } else {
                        rowDiv.className = `gw-diff-ln ${ln.type}`;
                        const sign = ln.type === "add" ? "+" : (ln.type === "del" ? "-" : " ");
                        const oldN = ln.oldLine != null ? ln.oldLine : "";
                        const newN = ln.newLine != null ? ln.newLine : "";
                        rowDiv.innerHTML = `<span class="gw-diff-num">${oldN}</span><span class="gw-diff-num">${newN}</span><span class="gw-diff-sign">${sign}</span><span>${escapeHtml(ln.text || "")}</span>`;
                    }
                    frag.appendChild(rowDiv);
                }
                if (f.truncated) {
                    const trDiv = document.createElement("div");
                    trDiv.className = "gw-diff-ln fold";
                    trDiv.textContent = "··· Diff truncated — click Open to view the full file ···";
                    frag.appendChild(trDiv);
                }
                codeBox.appendChild(frag);
            }

            card.append(fh, codeBox);
            bodyEl.appendChild(card);
        }
    };

    diffBackdrop.querySelector('[data-diff="close"]').addEventListener("click", closeDiffModal);
    diffBackdrop.querySelector('[data-diff="native"]').addEventListener("click", () => {
        closeDiffModal();
        openReviewInAntigravity("");
    });
    diffBackdrop.querySelector('[data-diff="keep-all"]').addEventListener("click", async () => {
        if (!currentDiffTurn) return;
        const turnId = String(currentDiffTurn.id || "");
        const res = await callBridge("/gemini/checkpoint/keep", { turnId }).catch(() => null);
        if (res && res.ok) {
            currentDiffTurn.checkpointStatus = "kept";
            persistTurns();
            renderTurns(false);
            closeDiffModal();
        }
    });
    diffBackdrop.querySelector('[data-diff="revert-all"]').addEventListener("click", async () => {
        if (!currentDiffTurn) return;
        const turnId = String(currentDiffTurn.id || "");
        const res = await callBridge("/gemini/checkpoint/revert", { turnId }).catch(() => null);
        if (res && res.ok) {
            currentDiffTurn.checkpointStatus = "reverted";
            persistTurns();
            renderTurns(false);
            closeDiffModal();
        }
    });

    // Interactive Prompt Dock (ask_question / request_plan_approval / Policy approval)
    const promptDock = document.createElement("div");
    promptDock.className = "gw-prompt-dock";
    document.body.appendChild(promptDock);

    let activePromptId = "";
    const closePromptDock = () => {
        promptDock.classList.remove("open");
        promptDock.innerHTML = "";
        activePromptId = "";
    };
    const showInteractivePrompt = (prm) => {
        if (!prm || !prm.promptId || activePromptId === prm.promptId) return;
        activePromptId = prm.promptId;
        promptDock.innerHTML = "";
        const titleEl = document.createElement("div");
        titleEl.className = "gw-prompt-title";
        titleEl.textContent = prm.title || "Gemini Web needs your input";
        const qEl = document.createElement("div");
        qEl.className = "gw-prompt-q";
        qEl.textContent = prm.question || "";
        promptDock.append(titleEl, qEl);

        if (prm.detail) {
            const det = document.createElement("div");
            det.className = "gw-prompt-detail";
            det.textContent = prm.detail;
            promptDock.appendChild(det);
        }

        const noteInp = document.createElement("input");
        noteInp.type = "text";
        noteInp.className = "gw-prompt-note";
        noteInp.placeholder = "Additional note (optional)...";
        promptDock.appendChild(noteInp);

        const optsWrap = document.createElement("div");
        optsWrap.className = "gw-prompt-opts";
        const isApproval = prm.kind === "plan_approval" || prm.kind === "command_approval";
        const isMulti = Boolean(prm.multiSelect) && !isApproval;
        const optList = Array.isArray(prm.options) && prm.options.length ? prm.options : (isApproval ? ["Approve", "Reject"] : ["OK"]);
        const pickedSet = new Set();

        for (const opt of optList) {
            const b = document.createElement("button");
            b.type = "button";
            const low = String(opt).toLowerCase();
            const isAlways = /always\s*allow/i.test(low);
            b.className = "gw-prompt-opt" + (isApproval
                ? (isAlways ? " allow-always" : (/approve|ok|yes|proceed/i.test(low) ? " approve" : " reject"))
                : "");
            b.textContent = opt;
            b.addEventListener("click", async () => {
                if (isMulti) {
                    if (pickedSet.has(opt)) {
                        pickedSet.delete(opt);
                        b.classList.remove("is-picked");
                    } else {
                        pickedSet.add(opt);
                        b.classList.add("is-picked");
                    }
                    return;
                }
                const approved = isApproval ? (isAlways || /approve|ok|yes|proceed/i.test(low)) : true;
                closePromptDock();
                await callBridge("/gemini/prompt/respond", {
                    promptId: prm.promptId,
                    approved,
                    alwaysAllow: isAlways,
                    selected: opt,
                    note: noteInp.value.trim(),
                }).catch(() => {});
            });
            optsWrap.appendChild(b);
        }
        if (isMulti) {
            const submitMulti = document.createElement("button");
            submitMulti.type = "button";
            submitMulti.className = "gw-prompt-opt approve";
            submitMulti.textContent = "Submit selection";
            submitMulti.addEventListener("click", async () => {
                const chosen = Array.from(pickedSet);
                closePromptDock();
                await callBridge("/gemini/prompt/respond", {
                    promptId: prm.promptId,
                    approved: true,
                    selected: chosen.length ? chosen : (noteInp.value.trim() ? [noteInp.value.trim()] : []),
                    note: noteInp.value.trim(),
                }).catch(() => {});
            });
            optsWrap.appendChild(submitMulti);
        }
        promptDock.appendChild(optsWrap);
        promptDock.classList.add("open");
    };

    // Alt+I / Ctrl+Shift+I Inline Command Bar (gửi lệnh chỉnh sửa nhanh từ file/selection đang mở)
    const inlineCmdBar = document.createElement("div");
    inlineCmdBar.className = "gw-inline-cmd";
    inlineCmdBar.innerHTML = `
        <div class="gw-inline-cmd-meta">
            <span data-ic="ctx">✦ Gemini Web Inline Command</span>
            <span>Enter to send · Alt+I / Ctrl+Shift+I · Esc to close</span>
        </div>
        <div class="gw-inline-cmd-row">
            <input type="text" class="gw-inline-cmd-input" data-ic="input" placeholder="Enter a quick edit request for the active file or selection..." />
            <button type="button" class="gw-diff-hbtn primary" data-ic="send">Send</button>
        </div>
        <div class="gw-inline-presets">
            <button type="button" class="gw-inline-preset" data-ic-preset="Briefly explain this open file or selected code.">Explain</button>
            <button type="button" class="gw-inline-preset" data-ic-preset="Find and fix potential bugs in the active file or selection while keeping the architecture intact.">Fix Bugs</button>
            <button type="button" class="gw-inline-preset" data-ic-preset="Refactor the selected code to be cleaner, simpler, and more efficient.">Refactor</button>
            <button type="button" class="gw-inline-preset" data-ic-preset="Write unit tests covering edge cases for this open file or function.">Add Tests</button>
        </div>
    `;
    document.body.appendChild(inlineCmdBar);
    const closeInlineCmd = () => inlineCmdBar.classList.remove("open");
    const openInlineCmd = () => {
        const ide = collectIdeContext();
        const metaEl = inlineCmdBar.querySelector('[data-ic="ctx"]');
        const inp = inlineCmdBar.querySelector('[data-ic="input"]');
        const shortFile = ide.activeFile ? ide.activeFile.split(/[\\/]/).pop() : "current workspace";
        metaEl.textContent = `✦ Gemini Web Inline · ${shortFile}${ide.selection ? ` (${ide.selection.length} chars selected)` : ""}`;
        inlineCmdBar.classList.add("open");
        if (inp) { inp.value = ""; inp.focus(); }
    };
    const submitInlineCmd = (overrideText = "") => {
        const inp = inlineCmdBar.querySelector('[data-ic="input"]');
        const val = String(overrideText || (inp && inp.value) || "").trim();
        if (!val) return;
        closeInlineCmd();
        if (!active) setActive(true);
        sendPromptText(val);
    };
    inlineCmdBar.querySelector('[data-ic="send"]').addEventListener("click", () => submitInlineCmd());
    inlineCmdBar.querySelectorAll("[data-ic-preset]").forEach((btn) => {
        btn.addEventListener("click", () => submitInlineCmd(btn.getAttribute("data-ic-preset") || ""));
    });
    inlineCmdBar.querySelector('[data-ic="input"]').addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); submitInlineCmd(); }
        else if (ev.key === "Escape") { ev.preventDefault(); closeInlineCmd(); }
    });

    let currentPolicyMode = "always-proceed";
    const POLICY_LABELS = {
        "always-proceed": "Turbo",
        "request-review": "Review",
        "proceed-in-sandbox": "Sandbox",
        "strict": "Strict",
    };

    let lastNonEmptySelection = "";
    let lastNonEmptySelectionAt = 0;

    const onSelectionChange = () => {
        try {
            const selObj = window.getSelection ? window.getSelection() : null;
            if (!selObj || selObj.isCollapsed) return;
            const anchor = selObj.anchorNode;
            const anchorEl = anchor && anchor.nodeType === 1 ? anchor : (anchor && anchor.parentElement);
            // Không ghi đè bằng đoạn chữ đang bôi trong ô nhập composer
            if (anchorEl && anchorEl.closest && anchorEl.closest(".surface-composer")) return;
            const txt = String(selObj || "").trim();
            if (txt && txt.length >= 3) {
                lastNonEmptySelection = txt.slice(0, 1200);
                lastNonEmptySelectionAt = Date.now();
            }
        } catch (_) {}
    };

    const collectIdeContext = (opts = {}) => {
        const includeTerminal = opts.includeTerminal !== false;
        const ctx = { activeFile: "", openTabs: [], selection: "", problems: [], terminalText: "" };
        try {
            const url = new URL(window.location.href);
            const tab = url.searchParams.get("tab") || "";
            if (tab.startsWith("file__")) {
                let f = tab.slice(6);
                try { f = decodeURIComponent(f); } catch (_) {}
                f = f.replace(/^file:\/\//i, "").replace(/^\/+([A-Za-z]:)/, "$1");
                ctx.activeFile = f;
            }
            const tabNames = [];
            const seenTabs = new Set();
            // Đọc trực tiếp từ thanh tab gốc của Antigravity (dùng textContent tránh forced reflow)
            const stripButtons = document.querySelectorAll('[data-testid="side-panel-tab-strip-scroller"] button[data-tab-id]');
            for (let i = 0; i < stripButtons.length; i += 1) {
                const btn = stripButtons[i];
                const tabId = btn.getAttribute("data-tab-id") || "";
                const title = (btn.getAttribute("title") || btn.textContent || "").replace(/\s+/g, " ").trim();
                let label = title;
                if (!label && tabId.startsWith("file__")) {
                    let p = tabId.slice(6);
                    try { p = decodeURIComponent(p); } catch (_) {}
                    label = p.split(/[\\/]/).filter(Boolean).pop() || "";
                }
                if (label && label !== "Review" && !seenTabs.has(label)) {
                    seenTabs.add(label);
                    tabNames.push(label);
                }
                // Nếu URL không có ?tab=file__..., dùng tab đang active (parent không có bg-transparent)
                if (!ctx.activeFile && tabId.startsWith("file__")) {
                    const wrapCls = String((btn.parentElement && btn.parentElement.className) || "");
                    if (wrapCls && !wrapCls.includes("bg-transparent")) {
                        let p = tabId.slice(6);
                        try { p = decodeURIComponent(p); } catch (_) {}
                        ctx.activeFile = p.replace(/^file:\/\//i, "").replace(/^\/+([A-Za-z]:)/, "$1");
                    }
                }
            }
            // Fallback phụ cho các chế độ layout khác
            if (!tabNames.length) {
                document.querySelectorAll('[role="tab"], [data-testid="file-title-name"]').forEach((el) => {
                    const txt = (el.getAttribute("title") || el.textContent || "").replace(/\s+/g, " ").trim();
                    if (txt && txt.length <= 60 && /\.[a-z0-9]{1,5}$/i.test(txt) && !seenTabs.has(txt)) {
                        seenTabs.add(txt);
                        tabNames.push(txt);
                    }
                });
            }
            ctx.openTabs = tabNames.slice(0, 12);

            const liveSel = window.getSelection ? String(window.getSelection() || "").trim() : "";
            if (liveSel && liveSel.length >= 3) {
                ctx.selection = liveSel.slice(0, 1200);
            } else if (lastNonEmptySelection && (Date.now() - lastNonEmptySelectionAt) < 120000) {
                ctx.selection = lastNonEmptySelection;
            }
            // Đọc nhanh các dòng cảnh báo/lỗi đang hiển thị trong panel Problems (dùng textContent tránh reflow)
            document.querySelectorAll('[data-testid*="problem"], [class*="problem-item"], [class*="diagnostic"]').forEach((el) => {
                if (ctx.problems.length >= 10) return;
                const txt = (el.textContent || "").trim();
                if (txt && txt.length >= 6 && txt.length <= 240 && !ctx.problems.includes(txt)) {
                    ctx.problems.push(txt);
                }
            });
            // Chỉ đọc panel Terminal khi gửi prompt (bỏ qua ở background ticker 8s để tránh reflow .xterm-rows)
            if (includeTerminal) {
                const termEl = document.querySelector('.xterm-rows, [data-testid*="terminal"] pre, [class*="terminal-output"]');
                if (termEl) {
                    const tTxt = (termEl.textContent || "").trim();
                    if (tTxt) ctx.terminalText = tTxt.slice(-1600);
                }
            }
        } catch (_) {}
        return ctx;
    };

    const openFileInAntigravity = (absPath) => {
        if (!absPath) return;
        let clean = String(absPath).trim();
        try { clean = decodeURIComponent(clean); } catch (_) {}
        clean = clean.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/");
        clean = clean.replace(/^\/+/, "");
        const driveMatch = clean.match(/^([A-Za-z]):(\/.*)$/);
        const uri = driveMatch
            ? `file:///${driveMatch[1].toLowerCase()}%3A${driveMatch[2]}`
            : `file:///${clean}`;
        navigateAntigravityTab(`file__${uri}`);
    };

    const isVisibleBox = (el) => {
        if (!el || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.height < 40) return false;
        const cs = getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
    };

    const findComposerBox = () => {
        const directs = document.querySelectorAll(".surface-composer");
        for (let i = 0; i < directs.length; i += 1) {
            if (isVisibleBox(directs[i])) return directs[i];
        }
        const inps = document.querySelectorAll('[contenteditable="true"][role="combobox"], [contenteditable="true"][role="textbox"], div[contenteditable="true"], textarea');
        for (let i = 0; i < inps.length; i += 1) {
            const inp = inps[i];
            if (!inp || !isVisibleBox(inp.parentElement)) continue;
            let cur = inp.parentElement;
            while (cur && cur !== document.body) {
                const r = cur.getBoundingClientRect();
                if (r.width >= 320 && r.height >= 64 && r.height <= 320 && cur.querySelector("button") && isVisibleBox(cur)) {
                    return cur;
                }
                cur = cur.parentElement;
            }
        }
        return null;
    };

    const findInlineContainer = () => {
        const vps = document.querySelectorAll('[data-testid="autoscroll-viewport"]');
        let vp = null;
        for (let i = 0; i < vps.length; i += 1) {
            if (isVisibleBox(vps[i])) { vp = vps[i]; break; }
        }
        if (!vp) return null;
        // Gắn ngay sau danh sách tin nhắn chính (div.relative.flex.flex-col) bên trong div.relative.w-full
        // để nằm TRƯỚC spacer đáy rỗng của Antigravity -> loại bỏ 100% khoảng trống thừa!
        const relWrap = vp.querySelector("div.relative.w-full");
        if (relWrap) {
            const msgList = Array.from(relWrap.children).find(
                (c) => c.id !== INLINE_THREAD_ID && c.className && String(c.className).includes("flex-col")
            );
            if (msgList) {
                return { viewport: vp, container: relWrap, afterNode: msgList };
            }
            return { viewport: vp, container: relWrap, afterNode: null };
        }
        const colWrap = vp.querySelector(":scope > div") || vp.firstElementChild;
        return colWrap ? { viewport: vp, container: colWrap, afterNode: null } : null;
    };

    const formatToolStep = (tool, args = {}) => {
        const baseName = (p) => {
            const s = String(p || "").replace(/\\/g, "/");
            const parts = s.split("/").filter(Boolean);
            return parts.length ? parts[parts.length - 1] : s;
        };
        if (tool === "read_file") {
            const range = args.startLine || args.endLine ? ` #L${args.startLine || 1}${args.endLine ? "-" + args.endLine : ""}` : "";
            return { verb: "Analyzed", arg: `${baseName(args.path)}${range}` };
        }
        if (tool === "write_file") return { verb: "Created", arg: baseName(args.path) };
        if (tool === "edit_file" || tool === "multi_edit_file") return { verb: "Edited", arg: baseName(args.path) };
        if (tool === "list_dir") return { verb: "Listed", arg: args.path ? baseName(args.path) : "workspace" };
        if (tool === "find_files") return { verb: "Found", arg: args.pattern || "files" };
        if (tool === "search_text") return { verb: "Searched", arg: `"${String(args.query || "").slice(0, 60)}"` };
        if (tool === "run_command") return { verb: "Ran", arg: String(args.command || "").slice(0, 80) };
        if (tool === "git_status_diff") return { verb: "Git", arg: args.file ? baseName(args.file) : "status & diff" };
        if (tool === "get_diagnostics") return { verb: "Checked", arg: args.target ? baseName(args.target) : (args.kind || "diagnostics") };
        if (tool === "read_log_tail") return { verb: "Tailed", arg: baseName(args.path) };
        if (tool === "start_background_task") return { verb: "Started", arg: args.name || String(args.command || "").slice(0, 60) };
        if (tool === "manage_background_task") return { verb: "Task", arg: `${args.action || "list"} ${args.taskId || ""}`.trim() };
        if (tool === "list_skills") return { verb: "Listed skills", arg: args.query ? `"${String(args.query).slice(0, 40)}"` : (args.scope || "all") };
        if (tool === "read_skill") return { verb: "Read skill", arg: args.file && args.file !== "SKILL.md" ? `${args.name}/${args.file}` : String(args.name || "SKILL.md") };
        if (tool === "read_rules") return { verb: "Read rules", arg: "AGENTS.md / workspace rules" };
        if (tool === "manage_artifacts") return { verb: "Artifact", arg: `${args.action || "list"} ${args.name || ""}`.trim() };
        if (tool === "code_intel") return { verb: "LSP", arg: `${args.action || "symbols"} ${args.symbol || (args.path ? baseName(args.path) : "")}`.trim() };
        if (tool === "browser_action") return { verb: "Browser", arg: `${args.action || "inspect"} ${args.url || args.selector || args.text || ""}`.trim().slice(0, 65) };
        if (tool === "list_checkpoints") return { verb: "Checkpoints", arg: "list" };
        if (tool === "revert_checkpoint") return { verb: "Undo", arg: args.filePath ? baseName(args.filePath) : String(args.turnId || "checkpoint") };
        if (tool === "ask_question") return { verb: "Asked", arg: String(args.question || "").slice(0, 60) };
        if (tool === "request_plan_approval") return { verb: "Plan Review", arg: String(args.title || "awaiting approval").slice(0, 60) };
        if (tool === "terminal_session") return { verb: "Terminal", arg: args.action === "run" ? String(args.command || "").slice(0, 65) : (args.action || "read") };
        if (tool === "manage_policy") return { verb: "Policy", arg: args.mode || args.action || "get" };
        if (tool === "manage_hooks") return { verb: "Hooks", arg: `${args.action || "list"} ${args.event || ""}`.trim() };
        if (tool === "manage_schedules") return { verb: "Schedule", arg: `${args.action || "list"} ${args.name || ""}`.trim() };
        if (tool === "start_subagent") return { verb: "Subagents", arg: `${Array.isArray(args.tasks) ? args.tasks.length : 0} parallel worker(s)` };
        if (tool === "search_web") return { verb: "Searched web", arg: `"${String(args.query || "").slice(0, 60)}"` };
        if (tool === "generate_image") return { verb: "Generated image", arg: String(args.imageName || args.prompt || "").slice(0, 60) };
        if (tool === "get_ide_context") return { verb: "Read IDE", arg: "live tabs / selection / problems" };
        if (tool === "revert_hunk") return { verb: "Reverted hunk", arg: `${baseName(args.filePath)} #${args.hunkId || ""}`.trim() };
        if (tool === "web_fetch") return { verb: "Fetched", arg: String(args.url || "").slice(0, 70) };
        if (tool === "agy_read_current_chat") return { verb: "Read chat", arg: "current conversation" };
        if (tool === "agy_list_conversations") return { verb: "List chats", arg: "Antigravity" };
        if (tool === "agy_create_conversation") return { verb: "New chat", arg: String(args.title || args.prompt || "").slice(0, 60) };
        if (tool === "agy_get_conversation") return { verb: "Inspect chat", arg: String(args.conversationId || "").slice(0, 12) };
        const fallbackArg = args && Object.keys(args).length ? JSON.stringify(args).slice(0, 70) : "";
        return { verb: tool, arg: fallbackArg };
    };

    let welcomeHiddenBody = null;
    const restoreWelcomeNodes = () => {
        if (!hiddenWelcomeNodes.size && !welcomeHiddenBody) return;
        for (const el of hiddenWelcomeNodes) {
            try { el.style.visibility = ""; } catch (_) {}
        }
        hiddenWelcomeNodes.clear();
        welcomeHiddenBody = null;
    };

    const hideWelcomeHeading = (mainBody, composerBox, opts = {}) => {
        if (!mainBody || !composerBox) return;
        const onlyEmptyState = Boolean(opts && opts.onlyEmptyState);
        if (welcomeHiddenBody && welcomeHiddenBody !== mainBody) {
            restoreWelcomeNodes();
        }
        welcomeHiddenBody = mainBody;
        const cr = composerBox.getBoundingClientRect();
        const skipOwn = (el) =>
            !el ||
            el === composerBox ||
            el.contains(composerBox) ||
            composerBox.contains(el) ||
            (el.closest && (el.closest(".gw-turn") || el.closest(`#${INLINE_THREAD_ID}`) || el.closest(`#${FALLBACK_CANVAS_ID}`)));

        if (!onlyEmptyState) {
            const nodes = mainBody.querySelectorAll("h1, h2, h3, p");
            for (let i = 0; i < nodes.length; i += 1) {
                const el = nodes[i];
                if (hiddenWelcomeNodes.has(el) || skipOwn(el)) continue;
                const t = (el.textContent || "").trim();
                if (t.length > 0 && t.length < 120 && el.children.length === 0) {
                    const r = el.getBoundingClientRect();
                    if (r.width > 80 && r.bottom <= cr.top + 4 && r.top > 40) {
                        el.style.visibility = "hidden";
                        hiddenWelcomeNodes.add(el);
                    }
                }
            }
        }

        // Ẩn các nút/banner empty-state của Antigravity (vd: "Set up my environment") bị đè phía sau .gw-foot khi hội thoại đã có tin nhắn Gemini Web
        const actionNodes = mainBody.querySelectorAll('button, a, [role="button"], div, span');
        for (let i = 0; i < actionNodes.length; i += 1) {
            const el = actionNodes[i];
            if (hiddenWelcomeNodes.has(el) || skipOwn(el)) continue;
            if (el.children && el.children.length > 3) continue;
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (!t || t.length > 80) continue;
            if (/^set up my environment$/i.test(t)) {
                const r = el.getBoundingClientRect();
                if (r.width > 40 && r.height > 12 && r.height < 72 && r.bottom <= cr.top + 32 && r.top > 40) {
                    el.style.visibility = "hidden";
                    hiddenWelcomeNodes.add(el);
                }
            }
        }
    };

    let cardThemeSyncedAt = 0;
    const syncCardThemeFromHost = () => {
        const now = Date.now();
        if (cardThemeSyncedAt && now - cardThemeSyncedAt < 30000) return;
        try {
            const vps = document.querySelectorAll('[data-testid="autoscroll-viewport"]');
            let vp = null;
            for (let i = 0; i < vps.length; i += 1) {
                if (isVisibleBox(vps[i])) { vp = vps[i]; break; }
            }
            if (!vp) return;
            const btns = vp.querySelectorAll("button, span");
            let worked = null;
            for (let i = 0; i < btns.length && i < 200; i += 1) {
                const el = btns[i];
                if (!el.closest(`#${INLINE_THREAD_ID}`) && !el.closest(".gw-turn") && /^Worked for /i.test((el.textContent || "").trim())) {
                    worked = el;
                    break;
                }
            }
            let card = worked;
            while (card && card !== vp) {
                const cs = getComputedStyle(card);
                if (cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" && parseFloat(cs.borderRadius) >= 8) {
                    const rootStyle = document.documentElement.style;
                    rootStyle.setProperty("--gw-card-bg", cs.backgroundColor);
                    if (cs.border && !cs.border.startsWith("0px")) rootStyle.setProperty("--gw-card-border", cs.border);
                    rootStyle.setProperty("--gw-card-radius", cs.borderRadius);
                    cardThemeSyncedAt = now;
                    break;
                }
                card = card.parentElement;
            }
        } catch (_) {}
    };

    const ICON_PLAN_PROGRESS = '<svg class="gw-plan-dots" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.2" cy="5.2" r="1.7"/><circle cx="10.8" cy="5.2" r="1.7"/><circle cx="5.2" cy="10.8" r="1.7"/><circle cx="10.8" cy="10.8" r="1.7"/></svg>';
    const ICON_PLAN_PENDING = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="rgba(255,255,255,0.42)" stroke-width="1.35" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/></svg>';
    const ICON_PLAN_DONE = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="rgba(255,255,255,0.72)" stroke-width="1.35"/><path d="M5.4 8.2L7.2 10L10.8 6.2" stroke="rgba(255,255,255,0.82)" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const ICON_STEPS_RING = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="rgba(255,255,255,0.85)" stroke-width="1.6"/></svg>';
    const ICON_PLAN_FAILED = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="#f87171" stroke-width="1.35"/><path d="M5.8 5.8L10.2 10.2M10.2 5.8L5.8 10.2" stroke="#f87171" stroke-width="1.4" stroke-linecap="round"/></svg>';
    const ICON_PLAN_SKIPPED = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="rgba(255,255,255,0.3)" stroke-width="1.35"/><path d="M5.5 8H10.5" stroke="rgba(255,255,255,0.45)" stroke-width="1.4" stroke-linecap="round"/></svg>';

    const createToolRowNode = (tk) => {
        const reveal = document.createElement("div");
        reveal.className = "gw-step-reveal";
        const revealInner = document.createElement("div");
        revealInner.className = "gw-step-reveal-inner";

        const fmt = formatToolStep(tk.tool, tk.args || {});
        const itemWrap = document.createElement("div");
        itemWrap.className = "gw-tool-item";

        const row = document.createElement("button");
        row.type = "button";
        row.className = "gw-tool-row";

        const verbSpan = document.createElement("span");
        verbSpan.textContent = fmt.verb;
        row.appendChild(verbSpan);

        const filePath = tk.resolvedPath || (tk.args && tk.args.path) || "";
        const isFileTool = tk.tool === "read_file" || tk.tool === "edit_file" || tk.tool === "multi_edit_file" || tk.tool === "write_file" || tk.tool === "read_log_tail" || tk.tool === "read_skill" || tk.tool === "read_rules" || tk.tool === "manage_artifacts" || tk.tool === "code_intel" || tk.tool === "browser_action";
        if (isFileTool && filePath) {
            const badge = getExtBadge(filePath);
            if (badge) {
                const bEl = document.createElement("span");
                bEl.className = "gw-ext-badge";
                bEl.style.color = badge.color;
                bEl.textContent = badge.label;
                row.appendChild(bEl);
            }
            const fBtn = document.createElement("span");
            fBtn.className = "gw-file-btn";
            fBtn.textContent = fmt.arg;
            fBtn.title = `Open ${filePath} in Antigravity`;
            fBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                openFileInAntigravity(filePath);
            });
            row.appendChild(fBtn);
        } else if (fmt.arg) {
            const argSpan = document.createElement("span");
            argSpan.textContent = fmt.arg;
            row.appendChild(argSpan);
        }

        const diffWrap = document.createElement("span");
        diffWrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;";
        row.appendChild(diffWrap);

        const arr = document.createElement("span");
        arr.className = "gw-chev";
        arr.innerHTML = ICON_CHEV;
        row.appendChild(arr);

        const detailCollapse = document.createElement("div");
        detailCollapse.className = "gw-collapse";
        const detailInner = document.createElement("div");
        detailInner.className = "gw-collapse-inner";
        const detail = document.createElement("pre");
        detail.className = "gw-tool-detail";
        detailInner.appendChild(detail);
        detailCollapse.appendChild(detailInner);

        row.addEventListener("click", () => {
            const opened = detailCollapse.classList.toggle("expanded");
            row.classList.toggle("open", opened);
        });

        itemWrap.append(row, detailCollapse);
        revealInner.appendChild(itemWrap);
        reveal.appendChild(revealInner);
        reveal._toolRefs = { diffWrap, detail, filePath, lastOutput: null, lastDiff: "" };
        return reveal;
    };

    const patchToolRowNode = (reveal, tk) => {
        const refs = reveal._toolRefs;
        if (!refs) return;
        const diffKey = `${tk.added || 0}:${tk.removed || 0}`;
        if (refs.lastDiff !== diffKey) {
            refs.lastDiff = diffKey;
            refs.diffWrap.innerHTML = "";
            if (tk.added) {
                const addEl = document.createElement("span");
                addEl.className = "gw-diff-add";
                addEl.textContent = `+${tk.added}`;
                refs.diffWrap.appendChild(addEl);
            }
            if (tk.removed) {
                const delEl = document.createElement("span");
                delEl.className = "gw-diff-del";
                delEl.textContent = `-${tk.removed}`;
                refs.diffWrap.appendChild(delEl);
            }
        }
        const fp = tk.resolvedPath || refs.filePath || "";
        const detailText = tk.output || (fp ? `Path: ${fp}` : "(no details)");
        if (refs.lastOutput !== detailText) {
            refs.lastOutput = detailText;
            refs.detail.innerHTML = highlightCode(detailText);
        }
    };

    const createTurnElement = (t) => {
        const turnEl = document.createElement("div");
        turnEl.className = "gw-turn";
        turnEl.dataset.gwTurnId = String(t.id || "");
        turnEl.dataset.gwStartedAt = String(Number(t.startedAt || t.id || 0));
        turnEl.dataset.afterHost = String(Number.isFinite(t.afterHostIndex) ? t.afterHostIndex : -1);
        turnEl.dataset.anchorText = String(t.afterHostText || "");

        const uRow = document.createElement("div");
        uRow.className = "gw-user-row";
        const hasAtts = Array.isArray(t.attachments) && t.attachments.length > 0;
        const hasMents = Array.isArray(t.mentions) && t.mentions.length > 0;
        if (hasAtts || hasMents) {
            const attBar = document.createElement("div");
            attBar.className = "gw-user-atts";
            if (hasAtts) {
                for (const att of t.attachments) {
                    if (att.isImage && att.thumbDataUrl) {
                        const cardImg = document.createElement("div");
                        cardImg.className = "gw-user-img-card";
                        cardImg.title = att.name || "image";
                        const img = document.createElement("img");
                        img.src = att.thumbDataUrl;
                        img.alt = att.name || "image";
                        cardImg.appendChild(img);
                        attBar.appendChild(cardImg);
                    } else {
                        const chip = document.createElement("span");
                        chip.className = "gw-user-att-chip";
                        const badge = getExtBadge(att.name || "");
                        if (badge) {
                            const bEl = document.createElement("span");
                            bEl.className = "gw-ext-badge";
                            bEl.style.color = badge.color;
                            bEl.textContent = badge.label;
                            chip.appendChild(bEl);
                        }
                        const nm = document.createElement("span");
                        nm.textContent = att.name || "file";
                        chip.appendChild(nm);
                        attBar.appendChild(chip);
                    }
                }
            }
            if (hasMents) {
                for (const m of t.mentions) {
                    const chip = document.createElement("span");
                    chip.className = "gw-user-att-chip is-mention";
                    chip.textContent = `@${m.path || m.name || m}`;
                    attBar.appendChild(chip);
                }
            }
            uRow.appendChild(attBar);
        }
        const uBub = document.createElement("div");
        uBub.className = "gw-user-bubble";
        uBub.textContent = t.user || (hasAtts ? "(Attachment)" : "");
        uRow.appendChild(uBub);
        turnEl.appendChild(uRow);

        const card = document.createElement("div");
        card.className = "gw-card";
        card.setAttribute("data-testid", "agent-response");

        // 1. Header row: Thinking ("Worked for Xs ›") + Plan toggle ("○ 4/4 steps")
        const metaRow = document.createElement("div");
        metaRow.className = "gw-meta-row";

        const meta = document.createElement("div");
        meta.className = "gw-meta";
        const metaLabel = document.createElement("span");
        const metaSec = document.createElement("span");
        metaSec.className = "gw-meta-sec";
        const metaChev = document.createElement("span");
        metaChev.className = "gw-chev";
        metaChev.innerHTML = ICON_CHEV;
        meta.append(metaLabel, metaSec, metaChev);

        const planToggle = document.createElement("button");
        planToggle.type = "button";
        planToggle.className = "gw-plan-toggle";
        planToggle.innerHTML = `${ICON_STEPS_RING}<span class="gw-plan-toggle-txt"></span>`;
        metaRow.append(meta, planToggle);
        card.appendChild(metaRow);

        // 2. Plan collapse wrapper (mở khi đang chạy, tự thu gọn khi xong -> bấm "○ X/Y steps" để mở xem)
        const planCollapse = document.createElement("div");
        planCollapse.className = "gw-collapse";
        const planInner = document.createElement("div");
        planInner.className = "gw-collapse-inner";
        const planBox = document.createElement("div");
        planBox.className = "gw-plan-box";
        planInner.appendChild(planBox);
        planCollapse.appendChild(planInner);
        card.appendChild(planCollapse);

        planToggle.addEventListener("click", () => {
            planCollapse.classList.toggle("expanded");
            turnEl._gw.userToggledPlan = true;
        });

        // 3. Tools collapse wrapper (smooth grid-template-rows expand & collapse)
        const toolsCollapse = document.createElement("div");
        toolsCollapse.className = "gw-collapse gw-tools-collapse";
        const toolsInner = document.createElement("div");
        toolsInner.className = "gw-collapse-inner";
        const toolsBox = document.createElement("div");
        toolsBox.className = "gw-tools";
        toolsInner.appendChild(toolsBox);
        toolsCollapse.appendChild(toolsInner);
        card.appendChild(toolsCollapse);

        meta.addEventListener("click", () => {
            if (!toolsBox.children.length) return;
            const next = toolsCollapse.classList.toggle("expanded");
            meta.classList.toggle("open", next);
            turnEl._gw.userToggledTools = true;
        });

        // 4. Reply collapse wrapper (smoothly glides in when reply arrives)
        const replyCollapse = document.createElement("div");
        replyCollapse.className = "gw-collapse";
        const replyInner = document.createElement("div");
        replyInner.className = "gw-collapse-inner";
        const replyBody = document.createElement("div");
        replyBody.className = "gw-reply-body";
        replyBody.addEventListener("click", (ev) => {
            const a = ev.target && ev.target.closest ? ev.target.closest("a[data-gw-file]") : null;
            if (!a) return;
            ev.preventDefault();
            ev.stopPropagation();
            openFileInAntigravity(a.getAttribute("data-gw-file") || "");
        });
        replyInner.appendChild(replyBody);
        replyCollapse.appendChild(replyInner);
        card.appendChild(replyCollapse);

        // 4b. Inline generated images / screenshots gallery slot
        const imagesBox = document.createElement("div");
        imagesBox.className = "gw-gen-images";
        imagesBox.style.display = "none";
        card.appendChild(imagesBox);

        // 5. Changed files bar slot
        const changedBar = document.createElement("div");
        changedBar.className = "gw-changed-bar";
        changedBar.style.display = "none";
        card.appendChild(changedBar);

        turnEl.appendChild(card);

        // 6. Footer action bar (hidden until reply/error arrives)
        const foot = document.createElement("div");
        foot.className = "gw-foot";
        foot.style.display = "none";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "gw-foot-btn";
        copyBtn.title = "Copy";
        copyBtn.innerHTML = ICON_COPY;
        copyBtn.addEventListener("click", async () => {
            const cur = turnEl._gw.turn;
            const ok = await copyToClipboard((cur && (cur.reply || cur.error)) || "");
            if (ok) {
                copyBtn.innerHTML = ICON_CHECK;
                setTimeout(() => { copyBtn.innerHTML = ICON_COPY; }, 1400);
            }
        });

        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "gw-foot-btn";
        retryBtn.title = "Retry";
        retryBtn.innerHTML = ICON_RETRY;
        retryBtn.addEventListener("click", () => {
            const cur = turnEl._gw.turn;
            if (!busy && cur) {
                if (!active) setActive(true);
                sendPromptText(cur.user, { mentions: Array.isArray(cur.mentions) ? cur.mentions : [] });
            }
        });

        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "gw-foot-btn";
        upBtn.title = "Helpful";
        upBtn.innerHTML = ICON_UP;
        upBtn.addEventListener("click", () => {
            const cur = turnEl._gw.turn;
            if (!cur) return;
            cur.vote = cur.vote === "up" ? null : "up";
            upBtn.classList.toggle("active", cur.vote === "up");
            downBtn.classList.toggle("active", cur.vote === "down");
            persistTurns();
        });

        const downBtn = document.createElement("button");
        downBtn.type = "button";
        downBtn.className = "gw-foot-btn";
        downBtn.title = "Not helpful";
        downBtn.innerHTML = ICON_DOWN;
        downBtn.addEventListener("click", () => {
            const cur = turnEl._gw.turn;
            if (!cur) return;
            cur.vote = cur.vote === "down" ? null : "down";
            upBtn.classList.toggle("active", cur.vote === "up");
            downBtn.classList.toggle("active", cur.vote === "down");
            persistTurns();
        });

        const timeEl = document.createElement("span");
        timeEl.className = "gw-foot-time";

        foot.append(copyBtn, retryBtn, upBtn, downBtn, timeEl);
        turnEl.appendChild(foot);

        turnEl._gw = {
            turn: t,
            card,
            planCollapse,
            planBox,
            planToggle,
            planToggleTxt: planToggle.querySelector(".gw-plan-toggle-txt"),
            meta,
            metaLabel,
            metaSec,
            metaChev,
            toolsCollapse,
            toolsBox,
            toolNodes: [],
            replyCollapse,
            replyBody,
            imagesBox,
            changedBar,
            foot,
            upBtn,
            downBtn,
            timeEl,
            wasPending: null,
            userToggledTools: false,
            userToggledPlan: false,
            lastReplyKey: null,
            lastImagesKey: "",
            lastChangedKey: "",
        };
        return turnEl;
    };

    const patchTurnElement = (turnEl, t, isInitialMount = false) => {
        const g = turnEl._gw;
        if (!g) return;
        g.turn = t;
        turnEl.dataset.afterHost = String(Number.isFinite(t.afterHostIndex) ? t.afterHostIndex : -1);
        turnEl.dataset.anchorText = String(t.afterHostText || "");
        g.card.classList.toggle("err", Boolean(t.error));

        // 1. Patch Plan box in-place (zero flicker)
        const plan = Array.isArray(t.plan) ? t.plan : [];
        if (plan.length) {
            while (g.planBox.children.length > plan.length) {
                g.planBox.lastElementChild.remove();
            }
            for (let i = 0; i < plan.length; i++) {
                const st = plan[i];
                const s = st.status || "pending";
                let row = g.planBox.children[i];
                if (!row) {
                    row = document.createElement("div");
                    const ico = document.createElement("span");
                    ico.className = "gw-plan-ico";
                    const lbl = document.createElement("span");
                    row.append(ico, lbl);
                    g.planBox.appendChild(row);
                }
                const cls = "gw-plan-row" +
                    (s === "in_progress" ? " is-progress" : s === "done" ? " is-done" : s === "failed" ? " is-failed" : s === "skipped" ? " is-skipped" : "");
                if (row.className !== cls) row.className = cls;
                const icoHtml = s === "in_progress" ? ICON_PLAN_PROGRESS
                    : s === "done" ? ICON_PLAN_DONE
                    : s === "failed" ? ICON_PLAN_FAILED
                    : s === "skipped" ? ICON_PLAN_SKIPPED
                    : ICON_PLAN_PENDING;
                if (row.dataset.icoStatus !== s) {
                    row.dataset.icoStatus = s;
                    row.firstElementChild.innerHTML = icoHtml;
                }
                if (row.lastElementChild.textContent !== (st.title || "")) {
                    row.lastElementChild.textContent = st.title || "";
                }
            }
            const doneCount = plan.filter((st) => st.status === "done").length;
            if (!t.pending) {
                g.planToggle.style.display = "inline-flex";
                g.planToggleTxt.textContent = `${doneCount}/${plan.length} steps`;
                if (!g.userToggledPlan) {
                    g.planCollapse.classList.remove("expanded");
                }
            } else {
                g.planToggle.style.display = "none";
                if (!g.planCollapse.classList.contains("expanded")) {
                    if (isInitialMount) g.planCollapse.classList.add("expanded");
                    else requestAnimationFrame(() => g.planCollapse.classList.add("expanded"));
                }
            }
        } else {
            g.planToggle.style.display = "none";
            g.planCollapse.classList.remove("expanded");
        }

        // 2. Patch Thinking / Working header in-place
        const hasTools = Boolean(t.tools && t.tools.length);
        if (t.pending) {
            g.metaLabel.className = "gw-shimmer";
            const nextStatus = t.status || "Working";
            if (g.metaLabel.textContent !== nextStatus) g.metaLabel.textContent = nextStatus;
            g.metaSec.style.display = "";
            g.metaSec.dataset.startedAt = String(t.startedAt || Date.now());
            g.metaSec.textContent = `${Math.max(1, Math.floor((Date.now() - (t.startedAt || Date.now())) / 1000))}s`;
        } else {
            g.metaLabel.className = "";
            const isLegacyStopped = t.stopped || t.reply === "(Đã dừng)";
            const workedTxt = isLegacyStopped && (!t.reply || t.reply === "(Đã dừng)")
                ? `Stopped after ${formatDuration(t.elapsedSec)}`
                : `Worked for ${formatDuration(t.elapsedSec)}`;
            if (g.metaLabel.textContent !== workedTxt) g.metaLabel.textContent = workedTxt;
            g.metaSec.style.display = "none";
        }
        g.metaChev.style.display = (hasTools || t.pending) ? "" : "none";

        // 3. Incrementally append ONLY meaningful tool rows (bỏ nhiễu nội bộ như antigravity_status / agy_read_current_chat)
        const NOISY_TOOLS = new Set(["antigravity_status", "agy_read_current_chat", "agy_list_conversations"]);
        const allTools = Array.isArray(t.tools) ? t.tools : [];
        const visibleTools = allTools.filter((tk) => !NOISY_TOOLS.has(tk.tool));
        const hasVisibleTools = visibleTools.length > 0;
        g.metaChev.style.display = (hasVisibleTools || t.pending) ? "" : "none";

        for (let i = 0; i < visibleTools.length; i++) {
            let node = g.toolNodes[i];
            if (!node) {
                node = createToolRowNode(visibleTools[i]);
                g.toolNodes.push(node);
                g.toolsBox.appendChild(node);
                if (isInitialMount) {
                    node.classList.add("shown");
                } else {
                    requestAnimationFrame(() => node.classList.add("shown"));
                }
            }
            // Trong lúc đang chạy (pending), chỉ hiện tối đa 3 bước gần nhất cho gọn như Antigravity (bấm mở thì xem đủ)
            if (t.pending && !g.userToggledTools && visibleTools.length > 3 && i < visibleTools.length - 3) {
                node.style.display = "none";
            } else {
                node.style.display = "";
            }
            patchToolRowNode(node, visibleTools[i]);
        }

        // Smooth expand while pending, smooth collapse when pending -> done (exact Antigravity easing!)
        if (!g.userToggledTools) {
            if (t.pending && hasVisibleTools) {
                if (!g.toolsCollapse.classList.contains("expanded")) {
                    if (isInitialMount) {
                        g.toolsCollapse.classList.add("expanded");
                        g.meta.classList.add("open");
                    } else {
                        requestAnimationFrame(() => {
                            g.toolsCollapse.classList.add("expanded");
                            g.meta.classList.add("open");
                        });
                    }
                }
            } else if (!t.pending && g.wasPending === true) {
                // Vừa chạy xong -> hiện đủ tool khi user bấm mở lại, đồng thời thu gọn mượt mà (1fr -> 0fr) như Antigravity!
                g.toolNodes.forEach((n) => { n.style.display = ""; });
                g.toolsCollapse.classList.remove("expanded");
                g.meta.classList.remove("open");
            }
        }
        g.wasPending = Boolean(t.pending);

        // 4. Patch reply body với hiệu ứng chạy chữ (token streaming 60fps) giống Antigravity!
        const fileMap = buildTurnFileMap(allTools);
        const cleanReply = t.reply === "(Đã dừng)" ? "" : (t.reply || "");
        const replyKey = t.error ? `E:${t.error}` : (cleanReply ? `R:${cleanReply}${t.stopped ? ":S" : ""}` : "");
        if (replyKey) {
            if (g.lastReplyKey !== replyKey) {
                g.lastReplyKey = replyKey;
                if (g.streamRaf) {
                    cancelAnimationFrame(g.streamRaf);
                    g.streamRaf = 0;
                }
                const stopSuffix = t.stopped ? '<div class="gw-stopped-note">Stopped</div>' : "";
                if (t.error || isInitialMount || cleanReply.length <= 240) {
                    g.streamedLen = cleanReply.length;
                    if (t.error) g.replyBody.textContent = t.error;
                    else g.replyBody.innerHTML = renderMarkdown(cleanReply, fileMap) + stopSuffix;
                } else {
                    const full = String(cleanReply);
                    let cursor = Math.min(g.streamedLen || 0, full.length);
                    let lastTick = 0;
                    const stepSize = Math.max(140, Math.ceil((full.length - cursor) / 6));
                    const stepStream = (now) => {
                        if (now && lastTick && now - lastTick < 90) {
                            g.streamRaf = requestAnimationFrame(stepStream);
                            return;
                        }
                        lastTick = now || performance.now();
                        const sc = getActiveScrollHost();
                        const wasPinned = sc ? isNearScrollBottom(sc, 320) : false;
                        const rem = full.length - cursor;
                        if (rem <= stepSize) {
                            g.streamRaf = 0;
                            g.streamedLen = full.length;
                            withMutationGuard(() => {
                                g.replyBody.innerHTML = renderMarkdown(full, fileMap) + stopSuffix;
                            });
                            if (wasPinned && sc) followScrollToBottom(sc, { force: true });
                            return;
                        }
                        cursor = Math.min(full.length, cursor + stepSize);
                        while (cursor < full.length && !/\s/.test(full[cursor]) && (cursor - (g.streamedLen || 0)) < stepSize + 24) {
                            cursor += 1;
                        }
                        g.streamedLen = cursor;
                        withMutationGuard(() => {
                            g.replyBody.innerHTML = renderMarkdown(full.slice(0, cursor), fileMap);
                        });
                        if (wasPinned && sc) sc.scrollTop = sc.scrollHeight;
                        g.streamRaf = requestAnimationFrame(stepStream);
                    };
                    g.streamRaf = requestAnimationFrame(stepStream);
                }
            }
            if (!g.replyCollapse.classList.contains("expanded")) {
                if (isInitialMount) g.replyCollapse.classList.add("expanded");
                else requestAnimationFrame(() => g.replyCollapse.classList.add("expanded"));
            }
        } else {
            g.replyCollapse.classList.remove("expanded");
        }

        // 4b. Patch generated images / browser screenshots inline
        const imgs = Array.isArray(t.images) ? t.images : [];
        if (imgs.length) {
            const imgKey = imgs.map((im) => im.path || "").join("|");
            if (g.lastImagesKey !== imgKey) {
                g.lastImagesKey = imgKey;
                g.imagesBox.innerHTML = "";
                for (const im of imgs) {
                    const wrap = document.createElement("div");
                    wrap.className = "gw-gen-img-card";
                    const imgEl = document.createElement("img");
                    const tokQ = getBridgeToken() ? `&token=${encodeURIComponent(getBridgeToken())}` : "";
                    imgEl.src = `${BRIDGE_BASE}/gemini/media?path=${encodeURIComponent(im.path || "")}${tokQ}`;
                    imgEl.alt = im.caption || im.name || "image";
                    imgEl.title = `Open ${im.path || ""}`;
                    imgEl.addEventListener("click", () => {
                        if (im.path) openFileInAntigravity(im.path);
                    });
                    const cap = document.createElement("div");
                    cap.className = "gw-gen-img-cap";
                    cap.textContent = im.caption || im.name || "Generated Image";
                    wrap.append(imgEl, cap);
                    g.imagesBox.appendChild(wrap);
                }
            }
            g.imagesBox.style.display = "flex";
        } else {
            g.imagesBox.style.display = "none";
        }

        // 5. Patch changed files summary bar (giống hệt "3 files changed +37 -7 › | 📄 Review" có thể bấm mở danh sách file)
        const changedFiles = allTools.filter((tk) => (tk.tool === "edit_file" || tk.tool === "multi_edit_file" || tk.tool === "write_file") && tk.resolvedPath);
        const isCompact = (Boolean(t.pending) || Boolean(t.stopped) || t.reply === "(Đã dừng)") && !plan.length && !hasVisibleTools && !replyKey && !imgs.length && !changedFiles.length;
        g.card.classList.toggle("is-compact", isCompact);
        if (changedFiles.length) {
            const byFile = new Map();
            for (const tk of changedFiles) {
                const p = tk.resolvedPath;
                const prev = byFile.get(p) || { path: p, added: 0, removed: 0 };
                prev.added += Number(tk.added) || 0;
                prev.removed += Number(tk.removed) || 0;
                byFile.set(p, prev);
            }
            const fileStats = Array.from(byFile.values());
            const sumAdd = fileStats.reduce((s, x) => s + x.added, 0);
            const sumDel = fileStats.reduce((s, x) => s + x.removed, 0);
            const cKey = `${fileStats.map((x) => `${x.path}:${x.added}:${x.removed}`).join("|")}|${t.checkpointStatus || ""}`;
            if (g.lastChangedKey !== cKey) {
                g.lastChangedKey = cKey;
                g.changedBar.innerHTML = "";

                const head = document.createElement("div");
                head.className = "gw-changed-head" + (g.changedOpen ? " open" : "");
                head.setAttribute("role", "button");
                head.tabIndex = 0;

                const left = document.createElement("div");
                left.className = "gw-changed-left" + (g.changedOpen ? " open" : "");
                left.innerHTML = `<span>${fileStats.length} file${fileStats.length > 1 ? "s" : ""} changed</span>` +
                    (sumAdd ? `<span class="gw-diff-add">+${sumAdd}</span>` : "") +
                    (sumDel ? `<span class="gw-diff-del">-${sumDel}</span>` : "") +
                    `<span class="gw-chev">${ICON_CHEV}</span>`;

                const actionsWrap = document.createElement("div");
                actionsWrap.className = "gw-changed-actions";

                const undoBtn = document.createElement("button");
                undoBtn.type = "button";
                undoBtn.className = "gw-undo-btn" + (t.checkpointStatus === "reverted" ? " is-reverted" : (t.checkpointStatus === "kept" ? " is-kept" : ""));
                undoBtn.textContent = t.checkpointStatus === "reverted" ? "Reverted" : (t.checkpointStatus === "kept" ? "Kept ✓" : "Undo");
                undoBtn.title = t.checkpointStatus === "reverted" ? "This turn has been reverted" : "Revert all changes from this turn to original";
                undoBtn.disabled = t.checkpointStatus === "reverted" || t.checkpointStatus === "kept";
                undoBtn.addEventListener("click", async (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (undoBtn.disabled) return;
                    undoBtn.disabled = true;
                    undoBtn.textContent = "Undoing...";
                    const res = await callBridge("/gemini/checkpoint/revert", { turnId: String(t.id || "") }).catch(() => null);
                    if (res && res.ok) {
                        t.checkpointStatus = "reverted";
                        persistTurns();
                        renderTurns(false);
                    } else {
                        undoBtn.disabled = false;
                        undoBtn.textContent = "No snapshot";
                        setTimeout(() => { undoBtn.textContent = "Undo"; }, 1800);
                    }
                });

                const revBtn = document.createElement("button");
                revBtn.type = "button";
                revBtn.className = "gw-review-btn";
                revBtn.innerHTML = `${ICON_REVIEW}<span>Review</span>`;
                revBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    openTurnDiffModal(t, fileStats[0].path);
                });
                actionsWrap.append(undoBtn, revBtn);
                head.append(left, actionsWrap);

                const listCollapse = document.createElement("div");
                listCollapse.className = "gw-collapse" + (g.changedOpen ? " expanded" : "");
                const listInner = document.createElement("div");
                listInner.className = "gw-collapse-inner";
                const listBox = document.createElement("div");
                listBox.className = "gw-changed-list";

                for (const f of fileStats) {
                    const fRow = document.createElement("button");
                    fRow.type = "button";
                    fRow.className = "gw-changed-file-row";
                    fRow.title = `Open ${f.path} in Antigravity`;
                    const normFull = String(f.path).replace(/\\/g, "/");
                    const slashIdx = normFull.lastIndexOf("/");
                    const base = slashIdx >= 0 ? normFull.slice(slashIdx + 1) : normFull;
                    const dirPart = slashIdx > 0 ? "/" + normFull.slice(0, slashIdx).replace(/^\/+/, "").replace(/^([A-Za-z]):/, (_, d) => `${d.toLowerCase()}:`) : "";
                    const badge = getExtBadge(f.path);
                    const nameSpan = document.createElement("span");
                    nameSpan.className = "gw-changed-file-name";
                    if (badge) {
                        const bEl = document.createElement("span");
                        bEl.className = "gw-ext-badge";
                        bEl.style.color = badge.color;
                        bEl.textContent = badge.label;
                        nameSpan.appendChild(bEl);
                    }
                    const txtSpan = document.createElement("span");
                    txtSpan.textContent = base;
                    nameSpan.appendChild(txtSpan);
                    if (dirPart) {
                        const dirSpan = document.createElement("span");
                        dirSpan.className = "gw-changed-file-dir";
                        dirSpan.textContent = dirPart;
                        nameSpan.appendChild(dirSpan);
                    }

                    const diffSpan = document.createElement("span");
                    diffSpan.style.cssText = "display:inline-flex;align-items:center;gap:4px;flex-shrink:0;";
                    if (f.added) diffSpan.innerHTML += `<span class="gw-diff-add">+${f.added}</span>`;
                    if (f.removed) diffSpan.innerHTML += `<span class="gw-diff-del">-${f.removed}</span>`;

                    fRow.append(nameSpan, diffSpan);
                    fRow.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        openFileInAntigravity(f.path);
                    });
                    listBox.appendChild(fRow);
                }
                listInner.appendChild(listBox);
                listCollapse.appendChild(listInner);

                const toggleChangedList = (ev) => {
                    if (ev && ev.target && ev.target.closest && ev.target.closest(".gw-changed-actions")) return;
                    if (ev) {
                        ev.preventDefault();
                        ev.stopPropagation();
                    }
                    const opened = listCollapse.classList.toggle("expanded");
                    g.changedOpen = opened;
                    head.classList.toggle("open", opened);
                    left.classList.toggle("open", opened);
                };
                head.addEventListener("click", toggleChangedList);
                head.addEventListener("keydown", (ev) => {
                    if (ev.key === "Enter" || ev.key === " ") toggleChangedList(ev);
                });

                g.changedBar.append(head, listCollapse);
            }
            g.changedBar.style.display = "flex";
        } else {
            g.changedBar.style.display = "none";
        }

        // 6. Patch footer
        if (cleanReply || t.error || t.stopped || t.reply === "(Đã dừng)") {
            g.foot.style.display = "flex";
            g.upBtn.classList.toggle("active", t.vote === "up");
            g.downBtn.classList.toggle("active", t.vote === "down");
            const ts = String(t.finishedAt || t.startedAt || Date.now());
            if (g.timeEl.dataset.ts !== ts) {
                g.timeEl.dataset.ts = ts;
                g.timeEl.textContent = formatRelTime(Number(ts));
            }
        } else {
            g.foot.style.display = "none";
        }
    };

    const reconcileTurnsInto = (container, list, interleaveInMsgList = false) => {
        const existingMap = new Map();
        const existingNodes = Array.from(container.querySelectorAll(":scope > .gw-turn"));
        for (const el of existingNodes) {
            const k = el.dataset.gwTurnId || "";
            if (existingMap.has(k)) {
                el.remove();
                continue;
            }
            existingMap.set(k, el);
        }
        const wantedIds = new Set(list.map((t) => String(t.id || "")));
        for (const el of existingNodes) {
            if (!wantedIds.has(el.dataset.gwTurnId || "")) el.remove();
        }
        const sortedList = Array.from(list).sort((a, b) => Number(a.startedAt || a.id || 0) - Number(b.startedAt || b.id || 0));
        const orderedNodes = [];
        for (const t of sortedList) {
            const key = String(t.id || "");
            let el = existingMap.get(key);
            const isNew = !el;
            if (!el) {
                el = createTurnElement(t);
            } else {
                el.dataset.gwStartedAt = String(Number(t.startedAt || t.id || 0));
            }
            patchTurnElement(el, t, isNew && !t.pending);
            orderedNodes.push(el);
        }
        if (interleaveInMsgList) {
            placeInterleavedTurns(container, orderedNodes);
        } else {
            let expectedNext = null;
            for (let i = orderedNodes.length - 1; i >= 0; i -= 1) {
                const el = orderedNodes[i];
                if (el.parentElement !== container || el.nextSibling !== expectedNext) {
                    container.insertBefore(el, expectedNext);
                }
                expectedNext = el;
            }
        }
    };

    const normAnchorText = (el) => String((el && el.textContent) || "").replace(/\s+/g, " ").trim().slice(0, 80);
    const timelineCache = new Map(); // convId -> { items: [{ts, text}], fetchedAt, nativeSig }
    const timelineInFlight = new Set();
    const timelineRetryTimers = new Map();
    let lastInterleaveSig = "";

    const ensureConvTimeline = (cid, nativeSig = "", nativeCount = 0, force = false) => {
        if (!cid || cid === "new" || timelineInFlight.has(cid)) return;
        const cached = timelineCache.get(cid);
        const now = Date.now();
        // Nếu danh sách tin nhắn gốc (nativeSig) vừa thay đổi -> lấy lại timeline ngay (tránh lệch thứ tự)
        if (!force && cached && cached.nativeSig === nativeSig && (now - cached.fetchedAt) < 15000) return;
        timelineInFlight.add(cid);
        callBridge(`/gemini/conv-timeline?conversationId=${encodeURIComponent(cid)}`)
            .then((res) => {
                if (res && res.ok && Array.isArray(res.items)) {
                    timelineCache.set(cid, { items: res.items, fetchedAt: Date.now(), nativeSig });
                    if (getConvId() === cid) {
                        syncPlacement(false);
                    }
                    // Nếu DOM đã có tin nhắn Antigravity mới nhưng transcript.jsonl chưa kịp flush -> thử lại 1 lần sau 1.5s
                    if (!force && nativeCount > res.items.length && !timelineRetryTimers.has(cid)) {
                        const tmr = setTimeout(() => {
                            timelineRetryTimers.delete(cid);
                            if (getConvId() === cid) ensureConvTimeline(cid, nativeSig, nativeCount, true);
                        }, 1500);
                        timelineRetryTimers.set(cid, tmr);
                    }
                }
            })
            .catch(() => {})
            .finally(() => timelineInFlight.delete(cid));
    };

    const getNativeMsgNodes = (msgList) => {
        if (!msgList) return [];
        const out = [];
        const kids = msgList.children;
        for (let i = 0; i < kids.length; i += 1) {
            const c = kids[i];
            if (c.id === INLINE_THREAD_ID || c.classList.contains("gw-turn")) continue;
            if (c.classList.contains("sr-only") || c.getAttribute("aria-hidden") === "true") continue;
            if (c.tagName === "H1" && !c.textContent.trim()) continue;
            out.push(c);
        }
        return out;
    };

    const syncNativeSpacers = (msgList) => {
        if (!msgList) return;
        const kids = Array.from(msgList.children);
        let lastGwIdx = -1;
        for (let i = kids.length - 1; i >= 0; i -= 1) {
            if (kids[i].classList && kids[i].classList.contains("gw-turn")) {
                lastGwIdx = i;
                break;
            }
        }
        for (let i = 0; i < kids.length; i += 1) {
            const c = kids[i];
            if (!c.classList || c.classList.contains("gw-turn") || c.id === INLINE_THREAD_ID) continue;
            // Mọi khối tin nhắn Antigravity đứng trước tin nhắn Gemini Web đều bỏ min-height spacer thừa (~585px)
            const shouldTrim = lastGwIdx >= 0 && i < lastGwIdx;
            if (c.classList.contains("agy-gw-trim-spacer") !== shouldTrim) {
                c.classList.toggle("agy-gw-trim-spacer", shouldTrim);
            }
        }
    };

    const placeInterleavedTurns = (msgList, turnNodes) => {
        if (!msgList) return;
        const nativeNodes = getNativeMsgNodes(msgList);
        const cid = getConvId();
        const nativeSig = nativeNodes.length ? `${nativeNodes.length}:${normAnchorText(nativeNodes[nativeNodes.length - 1]).slice(0, 24)}` : "0";
        if (nativeNodes.length) ensureConvTimeline(cid, nativeSig, nativeNodes.length);

        const tlEntry = timelineCache.get(cid);
        const tlItems = (tlEntry && Array.isArray(tlEntry.items)) ? tlEntry.items : [];
        const placeSig = `${cid}|${nativeSig}|${turnNodes.map((n) => `${n.dataset.gwTurnId || ""}:${n.dataset.gwStartedAt || ""}`).join(",")}|${tlEntry ? tlEntry.fetchedAt : 0}`;
        const allMounted = turnNodes.every((n) => n.parentElement === msgList);
        if (allMounted && placeSig === lastInterleaveSig) {
            syncNativeSpacers(msgList);
            return;
        }
        lastInterleaveSig = placeSig;

        // Khớp đơn điệu (forward monotonic) timestamp từ transcript.jsonl cho từng node Antigravity
        let tlCursor = 0;
        const nativeWithTs = nativeNodes.map((el) => {
            const rawTxt = normAnchorText(el).toLowerCase();
            const cleanTxt = rawTxt.replace(/^you said\s+/i, "");
            let ts = 0;
            for (let j = tlCursor; j < tlItems.length; j += 1) {
                const needle = String(tlItems[j].text || "").slice(0, 32).toLowerCase();
                if (needle && needle.length >= 2 && (cleanTxt.startsWith(needle) || cleanTxt.includes(needle))) {
                    ts = Number(tlItems[j].ts) || 0;
                    tlCursor = j + 1;
                    break;
                }
            }
            return { el, ts, cleanTxt };
        });

        // Nếu số lượng node Antigravity khớp 1-1 với số mục transcript.jsonl -> bổ sung timestamp cho node còn thiếu (vd tin nhắn chỉ có ảnh/ngắn)
        if (nativeWithTs.length === tlItems.length && tlItems.length > 0) {
            for (let i = 0; i < nativeWithTs.length; i += 1) {
                if (!nativeWithTs[i].ts && tlItems[i] && tlItems[i].ts) {
                    nativeWithTs[i].ts = Number(tlItems[i].ts) || 0;
                }
            }
        }

        const hasTimeline = nativeWithTs.some((n) => n.ts > 0);
        // Tìm node <h1 class="sr-only"> để luôn giữ ở đầu (không bao giờ chèn lên trước nó)
        const srOnly = Array.from(msgList.children).find((c) => c.classList && c.classList.contains("sr-only"));
        const ordered = Array.from(turnNodes).sort((a, b) => {
            const ta = Number(a.dataset.gwStartedAt || a.dataset.gwTurnId || 0);
            const tb = Number(b.dataset.gwStartedAt || b.dataset.gwTurnId || 0);
            return ta - tb;
        });

        // Tìm chỉ số neo (anchorIdx) của một turn Gemini Web dựa trên afterHostText / afterHostIndex lúc gửi
        const resolveAnchorIdx = (node) => {
            const rawIdx = Number(node.dataset.afterHost);
            const anchorTxt = String(node.dataset.anchorText || "").trim();
            if (anchorTxt && nativeWithTs.length) {
                const needle = anchorTxt.replace(/^you said\s+/i, "").slice(0, 48).toLowerCase();
                let bestIdx = -1;
                let bestDist = Infinity;
                const hintIdx = Number.isFinite(rawIdx) && rawIdx > 0 ? rawIdx - 1 : nativeWithTs.length - 1;
                for (let i = 0; i < nativeWithTs.length; i += 1) {
                    if (nativeWithTs[i].cleanTxt.includes(needle) || normAnchorText(nativeWithTs[i].el).toLowerCase().includes(needle)) {
                        const dist = Math.abs(i - hintIdx);
                        if (dist < bestDist) {
                            bestDist = dist;
                            bestIdx = i;
                        }
                    }
                }
                if (bestIdx >= 0) return bestIdx;
            }
            if (Number.isFinite(rawIdx)) {
                if (rawIdx === 0) return -1; // Gửi trước mọi tin nhắn Antigravity
                if (rawIdx > 0 && rawIdx <= nativeWithTs.length) return rawIdx - 1;
            }
            return null;
        };

        const groups = new Map();
        for (const node of ordered) {
            const turnTs = Number(node.dataset.gwStartedAt || node.dataset.gwTurnId || 0);
            const anchorIdx = resolveAnchorIdx(node);
            let beforeEl = null;
            let placed = false;

            // 1. Ưu tiên so khớp timestamp thực tế với dòng thời gian transcript.jsonl của Antigravity
            if (hasTimeline && turnTs > 1000000000000) {
                for (let i = 0; i < nativeWithTs.length; i += 1) {
                    const n = nativeWithTs[i];
                    if (n.ts > 0 && n.ts > turnTs) {
                        beforeEl = n.el;
                        placed = true;
                        break;
                    }
                }
                if (!placed) {
                    // Nếu có tin nhắn Antigravity mới hơn ở cuối nhưng chưa kịp ghi vào transcript.jsonl (ts === 0),
                    // giữ nguyên turn Gemini Web ở đúng vị trí trước tin nhắn mới đó dựa theo anchorIdx
                    if (anchorIdx !== null && anchorIdx + 1 < nativeWithTs.length && nativeWithTs[anchorIdx + 1].ts === 0) {
                        beforeEl = nativeWithTs[anchorIdx + 1].el;
                    } else {
                        beforeEl = null; // mới hơn tất cả tin nhắn Antigravity -> nằm ở cuối
                    }
                    placed = true;
                }
            }

            // 2. Fallback nếu chưa có timeline: dùng anchorIdx (hỗ trợ cả trường hợp rawIdx === 0 đứng đầu trước tin nhắn Anti)
            if (!placed && anchorIdx !== null) {
                if (anchorIdx === -1 && nativeWithTs.length > 0) {
                    beforeEl = nativeWithTs[0].el;
                    placed = true;
                } else if (anchorIdx >= 0 && anchorIdx + 1 < nativeWithTs.length) {
                    beforeEl = nativeWithTs[anchorIdx + 1].el;
                    placed = true;
                } else {
                    beforeEl = null;
                    placed = true;
                }
            }

            if (beforeEl && srOnly && beforeEl === srOnly) {
                beforeEl = srOnly.nextSibling;
            }
            const key = beforeEl || "__TAIL__";
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(node);
        }

        // Chèn ngược từng nhóm để KHÔNG gây DOM thrashing / nhảy thứ tự khi nhiều turn Gemini Web nằm cạnh nhau
        for (const [key, nodes] of groups.entries()) {
            let expectedNext = key === "__TAIL__" ? null : key;
            for (let j = nodes.length - 1; j >= 0; j -= 1) {
                const node = nodes[j];
                if (node.parentElement !== msgList || node.nextSibling !== expectedNext) {
                    msgList.insertBefore(node, expectedNext);
                }
                expectedNext = node;
            }
        }
        syncNativeSpacers(msgList);
    };

    let isInternalMutating = false;
    const withMutationGuard = (fn) => {
        if (isInternalMutating) return fn();
        isInternalMutating = true;
        try {
            return fn();
        } finally {
            isInternalMutating = false;
        }
    };

    const clearInlineTurns = () => {
        withMutationGuard(() => {
            if (inlineThread.parentElement) inlineThread.remove();
            document.querySelectorAll(".agy-gw-trim-spacer").forEach((el) => el.classList.remove("agy-gw-trim-spacer"));
        document.querySelectorAll(".gw-pure-web-list").forEach((el) => el.classList.remove("gw-pure-web-list"));
            const turns = document.querySelectorAll('[data-testid="autoscroll-viewport"] .gw-turn');
            for (let i = 0; i < turns.length; i += 1) turns[i].remove();
        });
    };

    let followRaf = 0;
    let userScrolledUpAt = 0;
    let lastFallbackScrollTop = 0;
    let fallbackWasPinned = true;

    const cancelFollowScroll = () => {
        if (followRaf) {
            cancelAnimationFrame(followRaf);
            followRaf = 0;
        }
    };

    const onUserWheelUp = (ev) => {
        if (ev && ev.deltaY < -4) {
            userScrolledUpAt = Date.now();
            fallbackWasPinned = false;
            cancelFollowScroll();
        }
    };
    window.addEventListener("wheel", onUserWheelUp, { passive: true, capture: true });

    fallbackCanvas.addEventListener("scroll", () => {
        if (!fallbackCanvas.classList.contains("open")) return;
        lastFallbackScrollTop = fallbackCanvas.scrollTop;
        fallbackWasPinned = isNearScrollBottom(fallbackCanvas, 120);
    }, { passive: true });

    const getActiveScrollHost = () => {
        const inlineTarget = findInlineContainer();
        if (inlineTarget && inlineTarget.viewport) return inlineTarget.viewport;
        if (fallbackCanvas && fallbackCanvas.classList.contains("open")) return fallbackCanvas;
        return fallbackCanvas || null;
    };

    const isNearScrollBottom = (host, threshold = 260) => {
        if (!host) return true;
        const maxScroll = host.scrollHeight - host.clientHeight;
        if (maxScroll <= 12) return true;
        return (maxScroll - host.scrollTop) <= threshold;
    };

    const followScrollToBottom = (host, opts = {}) => {
        if (!host) return;
        const force = Boolean(opts.force);
        const durationMs = Number(opts.durationMs || 320);
        if (!force && (Date.now() - userScrolledUpAt) < 1200) return;
        cancelFollowScroll();
        const started = performance.now();
        const tick = (now) => {
            if (!host || !host.isConnected) {
                followRaf = 0;
                return;
            }
            if (!force && (Date.now() - userScrolledUpAt) < 1200) {
                followRaf = 0;
                return;
            }
            host.scrollTop = host.scrollHeight;
            if (host === fallbackCanvas) {
                lastFallbackScrollTop = host.scrollTop;
                fallbackWasPinned = true;
            }
            if (now - started < durationMs) {
                followRaf = requestAnimationFrame(tick);
            } else {
                followRaf = 0;
            }
        };
        followRaf = requestAnimationFrame(tick);
    };

    let lastFallbackGeom = "";
    const syncPlacement = (scrollToBottom = false, preScrollPinned = null) => withMutationGuard(() => {
        const cid = getConvId();
        const list = getTurns(cid);
        const composer = findComposerBox();
        const inlineTarget = findInlineContainer();

        if (!composer || !list.length) {
            clearInlineTurns();
            if (fallbackCanvas.classList.contains("open")) fallbackCanvas.classList.remove("open");
            lastFallbackGeom = "";
            restoreWelcomeNodes();
            return;
        }

        if (inlineTarget) {
            if (fallbackCanvas.classList.contains("open")) fallbackCanvas.classList.remove("open");
            lastFallbackGeom = "";
            const mainBody = document.querySelector('[data-main-content-body]') || document.querySelector('[data-testid="conversation-view"]');
            const msgList = inlineTarget.afterNode;
            let isPureWeb = false;
            if (msgList && msgList.parentElement === inlineTarget.container) {
                if (inlineThread.parentElement) inlineThread.remove();
                const existing = Array.from(msgList.querySelectorAll(":scope > .gw-turn"));
                if (existing.length !== list.length) {
                    renderTurns(scrollToBottom);
                    return;
                }
                placeInterleavedTurns(msgList, existing);
                isPureWeb = getNativeMsgNodes(msgList).length === 0 && existing.length > 0;
                msgList.classList.toggle("gw-pure-web-list", isPureWeb);
            } else if (inlineThread.parentElement !== inlineTarget.container) {
                inlineTarget.container.appendChild(inlineThread);
            }
            if (mainBody) {
                if (isPureWeb) {
                    hideWelcomeHeading(mainBody, composer);
                } else {
                    hideWelcomeHeading(mainBody, composer, { onlyEmptyState: true });
                }
            } else {
                restoreWelcomeNodes();
            }
            if (scrollToBottom) {
                const vp = inlineTarget.viewport;
                const shouldSnap = preScrollPinned !== null ? Boolean(preScrollPinned) : isNearScrollBottom(vp, 480);
                if (vp && shouldSnap) {
                    followScrollToBottom(vp, { force: true });
                }
            }
            return;
        }

        // Màn hình New Conversation (chưa có autoscroll-viewport)
        clearInlineTurns();
        const mainBody = document.querySelector('[data-main-content-body]') || document.querySelector('[data-testid="conversation-view"]');
        if (!mainBody) {
            if (fallbackCanvas.classList.contains("open")) fallbackCanvas.classList.remove("open");
            lastFallbackGeom = "";
            restoreWelcomeNodes();
            return;
        }
        const mr = mainBody.getBoundingClientRect();
        const cr = composer.getBoundingClientRect();
        // Tránh đè lên thanh chọn workspace phía trên composer ("This Computer | project | branch") trên màn New Conversation
        let composerTop = cr.top;
        try {
            const prevSib = composer.previousElementSibling;
            if (prevSib && prevSib.getBoundingClientRect) {
                const pr = prevSib.getBoundingClientRect();
                if (pr.height > 16 && pr.height <= 48 && pr.bottom <= cr.top + 8 && cr.top - pr.top <= 56) {
                    composerTop = Math.min(composerTop, pr.top);
                }
            }
        } catch (_) {}
        const top = Math.max(40, Math.round(mr.top));
        const height = Math.max(120, Math.round(composerTop - top - 8));
        const left = Math.round(mr.left);
        const width = Math.round(mr.width);
        const colML = Math.max(16, Math.round(cr.left - mr.left));
        const colW = Math.round(cr.width);
        const geomKey = `${left}:${top}:${width}:${height}:${colML}:${colW}`;
        if (lastFallbackGeom !== geomKey) {
            lastFallbackGeom = geomKey;
            fallbackCanvas.style.left = `${left}px`;
            fallbackCanvas.style.top = `${top}px`;
            fallbackCanvas.style.width = `${width}px`;
            fallbackCanvas.style.height = `${height}px`;
            fallbackCol.style.marginLeft = `${colML}px`;
            fallbackCol.style.width = `${colW}px`;
        }
        const wasClosed = !fallbackCanvas.classList.contains("open");
        if (wasClosed) fallbackCanvas.classList.add("open");
        hideWelcomeHeading(mainBody, composer);
        if (scrollToBottom) {
            const shouldSnap = preScrollPinned !== null ? Boolean(preScrollPinned) : (fallbackWasPinned || isNearScrollBottom(fallbackCanvas, 480));
            if (shouldSnap) {
                followScrollToBottom(fallbackCanvas, { force: true, durationMs: 320 });
            }
        } else if (wasClosed) {
            // Chống Chromium reset scrollTop=0 khi fallbackCanvas vừa mở lại sau 1 nhịp re-render của Antigravity
            requestAnimationFrame(() => {
                if (!fallbackCanvas.classList.contains("open")) return;
                if (fallbackWasPinned) {
                    fallbackCanvas.scrollTop = fallbackCanvas.scrollHeight;
                } else if (lastFallbackScrollTop > 0) {
                    fallbackCanvas.scrollTop = lastFallbackScrollTop;
                }
            });
        }
    });

    const clearFallbackTurns = () => {
        if (!fallbackCol.children.length) return;
        fallbackCol.querySelectorAll(".gw-turn").forEach((el) => {
            if (el._gw && el._gw.streamRaf) {
                cancelAnimationFrame(el._gw.streamRaf);
                el._gw.streamRaf = 0;
            }
            el.remove();
        });
    };

    const renderTurns = (scrollToBottom = true) => withMutationGuard(() => {
        syncCardThemeFromHost();
        const cid = getConvId();
        lastRenderedConvId = cid;
        const list = getTurns(cid);
        const inlineTarget = findInlineContainer();
        const preHost = (inlineTarget && inlineTarget.viewport) || fallbackCanvas;
        const prePinned = scrollToBottom ? isNearScrollBottom(preHost, 280) : false;

        if (inlineTarget) {
            clearFallbackTurns();
            const msgList = inlineTarget.afterNode;
            if (msgList && msgList.parentElement === inlineTarget.container) {
                if (inlineThread.parentElement) inlineThread.remove();
                reconcileTurnsInto(msgList, list, true);
            } else {
                reconcileTurnsInto(inlineThread, list, false);
            }
        } else {
            clearInlineTurns();
            reconcileTurnsInto(fallbackCol, list, false);
        }
        syncPlacement(scrollToBottom, prePinned);
    });

    const callBridge = async (path, body) => {
        const res = await fetch(BRIDGE_BASE + path, {
            method: body === undefined ? "GET" : "POST",
            headers: body === undefined ? bridgeHeaders() : bridgeHeaders({ "Content-Type": "application/json" }),
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        let data = null;
        if (ct.includes("application/json")) {
            data = await res.json().catch(() => null);
        } else {
            const txt = await res.text().catch(() => "");
            try {
                data = txt ? JSON.parse(txt) : null;
            } catch (_) {
                data = { ok: false, error: txt || `HTTP ${res.status}` };
            }
        }
        if (!res.ok) {
            const err = new Error((data && data.error) || `Bridge HTTP ${res.status}`);
            err.isHttpError = true;
            err.status = res.status;
            err.data = data;
            throw err;
        }
        return data;
    };

    const chromeDockBtn = document.createElement("button");
    chromeDockBtn.type = "button";
    chromeDockBtn.className = "gw-chrome-dock-btn";
    chromeDockBtn.title = "Show / Hide Gemini Web Chrome on the right dock (Alt+G)";
    chromeDockBtn.innerHTML = `<span class="gw-chrome-dock-dot"></span><span data-cd="lbl">Show Chrome</span>`;
    document.body.appendChild(chromeDockBtn);

    const computeRightDockBounds = () => {
        const winLeft = Number.isFinite(window.screenX) ? window.screenX : 0;
        const winTop = Number.isFinite(window.screenY) ? window.screenY : 0;
        const winW = window.outerWidth || window.innerWidth || 1280;
        const winH = window.outerHeight || window.innerHeight || 720;
        const dockW = Math.min(480, Math.max(380, Math.round(winW * 0.24)));
        const headerOffset = 46;
        const bottomGap = 8;
        return {
            x: Math.max(0, Math.round(winLeft + winW - dockW - 6)),
            y: Math.max(0, Math.round(winTop + headerOffset)),
            w: dockW,
            h: Math.max(420, Math.round(winH - headerOffset - bottomGap)),
        };
    };

    const syncChromeDockBtn = () => {
        const lbl = chromeDockBtn.querySelector('[data-cd="lbl"]');
        chromeDockBtn.classList.toggle("is-open", chromeVisible);
        if (lbl) lbl.textContent = chromeVisible ? "Hide Chrome" : "Show Chrome";
        const composer = findComposerBox();
        if (!composer) {
            chromeDockBtn.style.display = "none";
            return;
        }
        const cr = composer.getBoundingClientRect();
        if (cr.width < 120 || cr.height < 30) {
            chromeDockBtn.style.display = "none";
            return;
        }
        chromeDockBtn.style.display = "inline-flex";
        const top = Math.min(window.innerHeight - 19, Math.round(cr.bottom + 2));
        const rightGap = Math.max(8, Math.round(window.innerWidth - cr.right + 4));
        chromeDockBtn.style.top = `${top}px`;
        chromeDockBtn.style.right = `${rightGap}px`;
    };

    let togglingChrome = false;
    const toggleChromeDocked = async () => {
        if (togglingChrome) return;
        togglingChrome = true;
        const prevVisible = chromeVisible;
        const wantVisible = !chromeVisible;
        // Phản hồi UI tức thì để bấm mượt tay, không chờ roundtrip nặng
        chromeVisible = wantVisible;
        syncChromeDockBtn();
        const cl = menu.querySelector('[data-role="chrome-label"]');
        if (cl) cl.textContent = chromeVisible ? "Hide Chrome" : "Show Chrome";
        try {
            const payload = { visible: wantVisible, applyModel: false, fast: true };
            if (wantVisible) payload.bounds = computeRightDockBounds();
            const res = await callBridge("/gemini/launch", payload);
            if (res && res.gemini && typeof res.gemini.visible === "boolean") {
                chromeVisible = res.gemini.visible;
            }
            chromeDockBtn.title = "Show / Hide Gemini Web Chrome on the right dock (Alt+G)";
        } catch (err) {
            chromeVisible = prevVisible;
            const msg = (err && err.message) ? String(err.message) : "Failed to launch Chrome";
            chromeDockBtn.title = `Chrome error: ${msg}`;
            const lbl = chromeDockBtn.querySelector('[data-cd="lbl"]');
            if (lbl) {
                lbl.textContent = "Chrome failed";
                setTimeout(() => { syncChromeDockBtn(); }, 3500);
            }
            console.warn("[GeminiWeb] Chrome launch/toggle failed:", msg);
        } finally {
            togglingChrome = false;
            const lbl = chromeDockBtn.querySelector('[data-cd="lbl"]');
            if (!lbl || lbl.textContent !== "Chrome failed") {
                syncChromeDockBtn();
            }
            if (cl) cl.textContent = chromeVisible ? "Hide Chrome" : "Show Chrome";
        }
    };

    chromeDockBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleChromeDocked();
    });

    const syncBridgeMeta = async () => {
        try {
            const data = await callBridge("/gemini/status");
            if (data && data.mcpAlias) mcpAlias = data.mcpAlias;
            if (data && data.geminiModel) geminiModel = data.geminiModel;
            else if (data && data.gemini && data.gemini.detectedModel) geminiModel = data.gemini.detectedModel;
            if (data && data.geminiEffort) geminiEffort = data.geminiEffort;
            if (data && Array.isArray(data.aiStudioProfiles)) aiStudioProfiles = data.aiStudioProfiles;
            if (data && data.busEpoch) busEpoch = data.busEpoch;
            if (data && data.gemini) chromeVisible = Boolean(data.gemini.visible);
            const cl = menu.querySelector('[data-role="chrome-label"]');
            const al = menu.querySelector('[data-role="alias-label"]');
            const pl = menu.querySelector('[data-role="policy-label"]');
            if (cl) cl.textContent = chromeVisible ? "Hide Chrome" : "Show Chrome";
            if (al) al.textContent = `@${mcpAlias}`;
            try {
                const pRes = await callBridge("/gemini/policy");
                if (pRes && pRes.ok && pRes.policy && pRes.policy.mode) {
                    currentPolicyMode = pRes.policy.mode;
                }
            } catch (_) {}
            if (pl) pl.textContent = POLICY_LABELS[currentPolicyMode] || currentPolicyMode;
            syncButtons();
            syncChromeDockBtn();
        } catch (_) {}
    };

    const closeMenu = () => menu.classList.remove("open");

    const openMenuNear = (btn) => {
        syncBridgeMeta();
        const r = btn.getBoundingClientRect();
        menu.classList.add("open");
        const mw = menu.offsetWidth || 200;
        const mh = menu.offsetHeight || 150;
        const left = Math.min(window.innerWidth - mw - 12, Math.max(12, Math.round(r.left)));
        const top = Math.max(12, Math.round(r.top - mh - 8));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
    };

    menu.addEventListener("click", async (ev) => {
        const item = ev.target && ev.target.closest ? ev.target.closest("button[data-act]") : null;
        if (!item) return;
        const act = item.getAttribute("data-act");
        closeMenu();
        if (act === "chrome-vis") {
            toggleChromeDocked();
        } else if (act === "policy") {
            const order = ["proceed-in-sandbox", "always-proceed", "request-review", "strict"];
            const nextMode = order[(order.indexOf(currentPolicyMode) + 1) % order.length];
            currentPolicyMode = nextMode;
            const pl = menu.querySelector('[data-role="policy-label"]');
            if (pl) pl.textContent = POLICY_LABELS[nextMode] || nextMode;
            callBridge("/gemini/policy", { mode: nextMode }).catch(() => {});
        } else if (act === "inline-cmd") {
            openInlineCmd();
        } else if (act === "new") {
            turnsByConv[getConvId()] = [];
            persistTurns();
            renderTurns(false);
            callBridge("/gemini/new", {}).catch(() => {});
        } else if (act === "alias") {
            const next = window.prompt("Enter the MCP server alias configured on Gemini Web (without @):", mcpAlias);
            if (next && next.trim()) {
                mcpAlias = next.trim().replace(/^@+/, "");
                callBridge("/gemini/config", { mcpAlias }).catch(() => {});
            }
        } else if (act === "clear") {
            turnsByConv[getConvId()] = [];
            persistTurns();
            renderTurns(false);
        }
    });

    const syncHostModelButton = () => {
        const composer = findComposerBox();
        if (!composer) return;
        const hostBtn = Array.from(composer.querySelectorAll("button")).find((b) => {
            if (b.classList.contains(BTN_CLASS) || b.classList.contains(MODEL_BTN_CLASS)) return false;
            const t = (b.textContent || "").trim();
            return /\b(Gemini\s+(Neon|Helium|Carbon|Hydrogen)|Orchestrator|Claude)\b/i.test(t);
        });
        if (!hostBtn) return;
        hostBtn.classList.toggle("agy-gw-host-disabled", active);
        if (active) hostBtn.setAttribute("aria-disabled", "true");
        else hostBtn.removeAttribute("aria-disabled");
    };

    const syncButtons = () => {
        const asProf = isAiStudioModel(geminiModel) ? findAiStudioProfile(geminiModel) : null;
        document.querySelectorAll(`.${BTN_CLASS}`).forEach((btn) => {
            btn.classList.toggle("is-active", active);
            btn.setAttribute("aria-pressed", active ? "true" : "false");
            btn.title = active
                ? (asProf
                    ? `Chatting via Google AI Studio (${asProf.name} · ${asProf.model}) · Right-click for options`
                    : `Chatting via Gemini Web (@${mcpAlias}) · Right-click to Show/Hide Chrome`)
                : "Enable to route chat through Gemini Web / AI Studio · Right-click for options";
        });
        const isTask = String(geminiModel || "").endsWith("_task");
        const baseName = String(geminiModel || "helium").startsWith("neon") ? "Neon" : "Helium";
        const effDisp = asProf
            ? cap(["off", "low", "medium", "high"].includes(geminiEffort) ? geminiEffort : (asProf.thinkingEffort || "medium"))
            : (isTask ? "Task" : cap(["low", "medium", "high"].includes(geminiEffort) ? geminiEffort : "medium"));
        document.querySelectorAll(`.${MODEL_BTN_CLASS}`).forEach((mb) => {
            mb.classList.toggle("is-disabled", !active);
            mb.classList.toggle("busy", switchingModel);
            mb.disabled = !active;
            mb.setAttribute("aria-disabled", active ? "false" : "true");
            mb.innerHTML = asProf
                ? `${renderAiStudioIconHtml(asProf.icon)}<span>${escapeHtml(asProf.name)}</span><span class="gw-m-eff">${escapeHtml(effDisp)}</span>${ICON_DOWN_SM}`
                : `${ICON_GEMINI_SPARK}<span>Gemini ${baseName}</span><span class="gw-m-eff">${effDisp}</span>${ICON_DOWN_SM}`;
            mb.title = active
                ? (asProf ? `Google AI Studio · ${asProf.model}` : "Select Model & Effort / Task on Gemini Web or AI Studio")
                : "Enable Gemini Web / AI Studio to choose a model";
        });
        document.querySelectorAll(`.${ATTACH_BTN_CLASS}`).forEach((ab) => {
            ab.classList.toggle("is-hidden", !active);
        });
        if (!active) closeMentionPop();
        renderAttachStrip();
        syncHostModelButton();
        syncChromeDockBtn();
    };

    const scheduleDraftMirror = (inputEl) => {
        if (!active || busy || isAiStudioModel(geminiModel)) return;
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
            if (!active || busy) return;
            const txt = readInputText(inputEl);
            if (txt === lastMirroredDraft) return;
            lastMirroredDraft = txt;
            callBridge("/gemini/draft", {
                text: txt,
                mcpAlias,
                conversationId: getConvId() === "new" ? "" : getConvId(),
            }).catch(() => {});
        }, 1200);
    };

    const setActive = (next) => {
        active = Boolean(next);
        try { localStorage.setItem(STORAGE_KEY, active ? "1" : "0"); } catch (_) {}
        syncButtons();
        syncStopButton();
        if (!active) {
            clearTimeout(draftTimer);
            lastMirroredDraft = "";
        }
        if (active) {
            syncBridgeMeta().then(() => {
                if (isAiStudioModel(geminiModel)) return;
                callBridge("/gemini/launch", {
                    visible: false,
                    applyModel: true,
                    preserveConversation: true,
                    model: geminiModel,
                    effort: geminiEffort,
                }).catch(() => {});
            });
        }
        syncPlacement(false);
    };

    const findComposerInput = (root) => {
        const scope = root || document;
        return scope.querySelector(
            '[contenteditable="true"][role="combobox"], [contenteditable="true"][role="textbox"], div[contenteditable="true"], textarea'
        );
    };

    const readInputText = (el) => {
        if (!el) return "";
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return (el.value || "").trim();
        return (el.innerText || el.textContent || "").trim();
    };

    const clearInput = (el) => {
        if (!el) return;
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
            el.value = "";
            el.dispatchEvent(new Event("input", { bubbles: true }));
            return;
        }
        el.focus();
        try {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand("selectAll", false, null);
            el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
            document.execCommand("delete", false, null);
        } catch (_) {
            el.textContent = "";
        }
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    };

    const syncStopButton = () => {
        const shouldShowStop = Boolean(busy && active && (!activeTurnConvId || getConvId() === activeTurnConvId));
        if (!shouldShowStop) {
            document.querySelectorAll(".agy-gw-stop-btn").forEach((el) => el.remove());
            document.querySelectorAll(".agy-gw-hidden-send").forEach((el) => el.classList.remove("agy-gw-hidden-send"));
            return;
        }
        const composer = findComposerBox();
        if (!composer) return;
        const buttons = Array.from(composer.querySelectorAll("button")).filter((b) => {
            if (
                b.classList.contains(BTN_CLASS) ||
                b.classList.contains(MODEL_BTN_CLASS) ||
                b.classList.contains(ATTACH_BTN_CLASS) ||
                b.classList.contains("agy-gw-stop-btn") ||
                b.classList.contains("agy-stop-button")
            ) return false;
            const aria = (b.getAttribute("aria-label") || "").toLowerCase();
            if (/cancel|context window|record voice memo|add context|select model|permissions/.test(aria)) return false;
            return true;
        });
        const primaryActionBtn =
            buttons.find((b) => b.type === "submit" || /send|submit|gửi|start voice mode/i.test((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-testid") || ""))) ||
            buttons[buttons.length - 1];
        if (!primaryActionBtn || !primaryActionBtn.parentElement) return;

        // Đảm bảo chỉ ẩn đúng 1 nút Send/Voice mới nhất (nếu React vừa thay nút mới -> cập nhật lại ngay)
        composer.querySelectorAll(".agy-gw-hidden-send").forEach((el) => {
            if (el !== primaryActionBtn) el.classList.remove("agy-gw-hidden-send");
        });
        primaryActionBtn.classList.add("agy-gw-hidden-send");

        let stopBtn = composer.querySelector(".agy-gw-stop-btn");
        if (!stopBtn) {
            stopBtn = document.createElement("button");
            stopBtn.type = "button";
            stopBtn.className = "agy-gw-stop-btn";
            stopBtn.title = "Stop Gemini Web";
            stopBtn.setAttribute("aria-label", "Stop Gemini Web");
            stopBtn.innerHTML = '<span class="agy-gw-stop-sq"></span>';
            stopBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                stopGeminiWeb();
            });
        }
        if (stopBtn.parentElement !== primaryActionBtn.parentElement || stopBtn.previousSibling !== primaryActionBtn) {
            primaryActionBtn.parentElement.insertBefore(stopBtn, primaryActionBtn.nextSibling);
        }
    };

    const stopGeminiWeb = async () => {
        if (!busy) return;
        const stoppingTurn = activeTurn;
        stopRequested = true;
        if (stoppingTurn) {
            stoppingTurn._stopRequested = true;
            stoppingTurn.status = "Stopping...";
            renderTurns(false);
        }
        try {
            await callBridge("/gemini/stop", {});
        } catch (_) {}
        if (stoppingTurn && stoppingTurn.pending) {
            stoppingTurn.pending = false;
            stoppingTurn.stopped = true;
            stoppingTurn.finishedAt = Date.now();
            stoppingTurn.elapsedSec = Math.max(1, Math.round((stoppingTurn.finishedAt - stoppingTurn.startedAt) / 1000));
            if (Array.isArray(stoppingTurn.plan) && stoppingTurn.plan.length) {
                stoppingTurn.plan = stoppingTurn.plan.map((st) =>
                    st.status === "in_progress" ? { ...st, status: "skipped" } : st
                );
            }
        }
        if (activeTurn === stoppingTurn) {
            busy = false;
            activeTurn = null;
            activeTurnConvId = "";
        }
        syncStopButton();
        persistTurns();
        renderTurns(false);
    };

    const sendPromptText = async (text, opts = {}) => {
        const atts = Array.isArray(opts.attachments) ? opts.attachments : [];
        const ments = Array.isArray(opts.mentions) ? opts.mentions : [];
        if (busy || (!text && !atts.length)) return;
        let cid = getConvId();
        // Nếu đang ở màn hình New Conversation ("new") -> tự tạo 1 cuộc trò chuyện thật (rỗng, idle) trong Antigravity
        // để xuất hiện ngay trên thanh sidebar Conversations và lưu bền vững giống hệt model gốc của Antigravity!
        if (cid === "new") {
            try {
                const urlObj = new URL(window.location.href);
                const projectId = urlObj.searchParams.get("project") || "";
                const titleHint = String(text || (atts[0] && atts[0].name) || "Gemini Web Chat").replace(/\s+/g, " ").trim().slice(0, 52);
                const created = await callBridge("/gemini/create-conv", { title: titleHint, projectId });
                if (created && created.ok && created.conversationId) {
                    cid = created.conversationId;
                    if (Array.isArray(turnsByConv["new"]) && turnsByConv["new"].length) {
                        const migrated = turnsByConv["new"].map((t) => ({ ...t, afterHostIndex: -1, afterHostText: "" }));
                        const existing = Array.isArray(turnsByConv[cid]) ? turnsByConv[cid] : [];
                        const seen = new Set(existing.map((x) => x && x.id));
                        turnsByConv[cid] = [...existing, ...migrated.filter((x) => x && !seen.has(x.id))];
                        turnsByConv["new"] = [];
                        persistTurns(true);
                    }
                    prevConvId = cid;
                    urlObj.pathname = `/c/${cid}`;
                    window.history.pushState(window.history.state, "", urlObj.toString());
                    window.dispatchEvent(new PopStateEvent("popstate"));
                    await new Promise((r) => setTimeout(r, 120));
                }
            } catch (_) {}
        }
        const list = getTurns(cid);
        const inlineTarget = findInlineContainer();
        const hostNative = inlineTarget && inlineTarget.afterNode ? getNativeMsgNodes(inlineTarget.afterNode) : [];
        const hostCount = hostNative.length;
        const lastNative = hostCount > 0 ? hostNative[hostCount - 1] : null;
        const hostAnchorText = lastNative ? normAnchorText(lastNative) : "";
        const slimAtts = atts.map((a) => ({
            name: a.name,
            mimeType: a.mimeType,
            size: a.size,
            isImage: Boolean(a.isImage),
            thumbDataUrl: a.thumbDataUrl || "",
        }));
        const turn = {
            id: Date.now(),
            user: text || "",
            attachments: slimAtts,
            mentions: ments.map((m) => ({ path: m.path, name: m.name })),
            plan: [],
            tools: [],
            status: atts.length ? `Uploading ${atts.length} attachment${atts.length > 1 ? "s" : ""}...` : "Working",
            reply: "",
            error: "",
            pending: true,
            startedAt: Date.now(),
            finishedAt: null,
            elapsedSec: 0,
            vote: null,
            afterHostIndex: hostCount,
            afterHostText: hostAnchorText,
        };
        list.push(turn);
        if (list.length > 60) list.shift();
        persistTurns();
        activeTurn = turn;
        activeTurnConvId = cid;
        stopRequested = false;
        busy = true;
        syncStopButton();
        renderTurns(true);

        const turnIdStr = String(turn.id || "");
        let turnEventCursor = 0;
        let gotBusReply = false;
        const seenEventIds = new Set();
        const applyBusEvent = (ev) => {
            if (!ev || typeof ev !== "object") return false;
            if (ev.id && seenEventIds.has(ev.id)) return false;
            if (ev.id) seenEventIds.add(ev.id);
            if (ev.id > turnEventCursor) turnEventCursor = ev.id;
            if (ev.kind === "status" && ev.text) {
                turn.status = ev.text;
                return true;
            } else if (ev.kind === "plan" && Array.isArray(ev.steps)) {
                turn.plan = ev.steps;
                if (ev.focus) turn.status = ev.focus;
                return true;
            } else if (ev.kind === "tool" && ev.tool) {
                if (ev.callId && turn.tools.some((x) => x.callId === ev.callId)) return false;
                turn.tools.push({
                    callId: ev.callId || "",
                    tool: ev.tool,
                    args: ev.args || {},
                    resolvedPath: ev.resolvedPath || "",
                    output: "",
                    added: 0,
                    removed: 0,
                });
                const fmt = formatToolStep(ev.tool, ev.args || {});
                if (ev.tool !== "antigravity_status" && ev.tool !== "agy_read_current_chat" && ev.tool !== "agy_list_conversations") {
                    turn.status = `${fmt.verb} ${fmt.arg}`.trim();
                }
                return true;
            } else if (ev.kind === "tool_done") {
                const match = (ev.callId && turn.tools.find((x) => x.callId === ev.callId)) || turn.tools[turn.tools.length - 1];
                if (match) {
                    if (ev.resolvedPath) match.resolvedPath = ev.resolvedPath;
                    if (ev.output) match.output = ev.output;
                    if (ev.added) match.added = ev.added;
                    if (ev.removed) match.removed = ev.removed;
                    return true;
                }
            } else if (ev.kind === "interactive_prompt" && ev.promptId) {
                showInteractivePrompt(ev);
                turn.status = ev.title || "Waiting for your confirmation...";
                return true;
            } else if (ev.kind === "image" && ev.path) {
                if (!Array.isArray(turn.images)) turn.images = [];
                if (!turn.images.some((im) => im.path === ev.path)) {
                    turn.images.push({ path: ev.path, name: ev.name || "image.png", caption: ev.caption || "" });
                    return true;
                }
            } else if (ev.kind === "assistant" && ev.text) {
                const nextTxt = String(ev.text).trim();
                const curTxt = String(turn.reply || "").trim();
                gotBusReply = true;
                if (nextTxt && curTxt !== nextTxt && !curTxt.endsWith(nextTxt)) {
                    turn.reply = curTxt ? `${curTxt}\n\n${nextTxt}` : nextTxt;
                    turn.status = "Finishing...";
                    persistTurns();
                    return true;
                }
            }
            return false;
        };

        let drainPromise = null;
        const drainEvents = () => {
            if (drainPromise) return drainPromise;
            drainPromise = (async () => {
                try {
                    const evRes = await callBridge(
                        `/gemini/events?since=${turnEventCursor}&turnId=${encodeURIComponent(turnIdStr)}&epoch=${encodeURIComponent(busEpoch)}`
                    );
                    if (!evRes || !Array.isArray(evRes.events)) return;
                    if (evRes.epoch && evRes.epoch !== busEpoch) {
                        busEpoch = evRes.epoch;
                        turnEventCursor = 0;
                    }
                    let dirty = false;
                    for (const ev of evRes.events) {
                        if (applyBusEvent(ev)) dirty = true;
                    }
                    if (dirty) renderTurns(true);
                } catch (_) {}
            })().finally(() => {
                drainPromise = null;
            });
            return drainPromise;
        };

        // SSE fetch-stream tức thì (gửi X-Agy-Token qua header, không lộ token trong URL) + dự phòng polling nhẹ
        const sseAbort = new AbortController();
        let sseConnected = false;
        (async () => {
            try {
                const streamUrl = `${BRIDGE_BASE}/gemini/events/stream?since=${turnEventCursor}&turnId=${encodeURIComponent(turnIdStr)}&epoch=${encodeURIComponent(busEpoch)}`;
                const res = await fetch(streamUrl, {
                    method: "GET",
                    headers: bridgeHeaders({ Accept: "text/event-stream" }),
                    signal: sseAbort.signal,
                });
                if (!res.ok || !res.body) return;
                sseConnected = true;
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buf = "";
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buf += decoder.decode(value, { stream: true });
                    let sepIdx;
                    while ((sepIdx = buf.indexOf("\n\n")) >= 0) {
                        const frame = buf.slice(0, sepIdx);
                        buf = buf.slice(sepIdx + 2);
                        const lines = frame.split(/\r?\n/);
                        let isMeta = false;
                        for (const ln of lines) {
                            if (ln.startsWith("event:")) {
                                isMeta = ln.slice(6).trim() === "meta";
                            } else if (ln.startsWith("data:")) {
                                const rawJson = ln.slice(5).trim();
                                if (!rawJson) continue;
                                try {
                                    const parsed = JSON.parse(rawJson);
                                    if (isMeta) {
                                        if (parsed && parsed.epoch && parsed.epoch !== busEpoch) {
                                            busEpoch = parsed.epoch;
                                            turnEventCursor = 0;
                                        }
                                    } else if (applyBusEvent(parsed)) {
                                        renderTurns(true);
                                    }
                                } catch (_) {}
                            }
                        }
                    }
                }
            } catch (_) {
                // fallback pollTimer đã xử lý nếu SSE ngắt
            } finally {
                sseConnected = false;
            }
        })();

        const pollTimer = setInterval(() => {
            if (!sseConnected) drainEvents();
        }, 700);
        activePollTimer = pollTimer;

        try {
            const payload = {
                message: text,
                mcpAlias,
                model: geminiModel,
                turnId: String(turn.id || ""),
                conversationId: cid === "new" ? "" : cid,
                ideContext: collectIdeContext({ includeTerminal: true }),
            };
            if (atts.length) {
                payload.attachments = atts.map((a) => ({
                    name: a.name,
                    mimeType: a.mimeType,
                    size: a.size,
                    dataBase64: a.dataBase64,
                }));
            }
            if (ments.length) {
                payload.mentions = ments.map((m) => ({ path: m.path, label: m.name }));
            }
            const data = await callBridge("/gemini/chat", payload);
            clearInterval(pollTimer);
            await drainEvents();
            await drainEvents();
            if (turn.pending) {
                turn.pending = false;
                turn.finishedAt = Date.now();
                turn.elapsedSec = Math.max(1, Math.round((turn.finishedAt - turn.startedAt) / 1000));
                if (turn._stopRequested || (data && data.stopped)) {
                    turn.stopped = true;
                } else if (data && data.ok) {
                    if (!gotBusReply && data.reply) {
                        turn.reply = data.reply;
                    } else if (!turn.reply) {
                        turn.reply = "(Completed)";
                    }
                    if (data.partial) {
                        turn.status = "Timed out (incomplete response)";
                    } else if (Array.isArray(turn.plan) && turn.plan.length) {
                        turn.plan = turn.plan.map((st) =>
                            st.status === "in_progress" || st.status === "pending"
                                ? { ...st, status: "done" }
                                : st
                        );
                    }
                } else {
                    turn.error = (data && data.error) || "No response received from Gemini Web.";
                    if (Array.isArray(turn.plan) && turn.plan.length) {
                        turn.plan = turn.plan.map((st) =>
                            st.status === "in_progress" ? { ...st, status: "failed" } : st
                        );
                    }
                }
            }
        } catch (err) {
            if (turn.pending) {
                turn.pending = false;
                turn.finishedAt = Date.now();
                turn.elapsedSec = Math.max(1, Math.round((turn.finishedAt - turn.startedAt) / 1000));
                if (turn._stopRequested) {
                    turn.stopped = true;
                } else if (err && err.isHttpError) {
                    turn.error = err.message || `Local Bridge error (HTTP ${err.status || "?"}).`;
                } else {
                    const msg = String((err && err.message) || err || "");
                    const isNet = !msg || /failed to fetch|networkerror|load failed|connection|econnrefused|fetch/i.test(msg);
                    turn.error = isNet
                        ? "Unable to connect to Local Bridge (127.0.0.1:8788)."
                        : `Gemini Web client error: ${msg}`;
                }
            }
        } finally {
            try { sseAbort.abort(); } catch (_) {}
            clearInterval(pollTimer);
            if (activePollTimer === pollTimer) activePollTimer = null;
            if (activeTurn === turn) {
                busy = false;
                activeTurn = null;
                activeTurnConvId = "";
            }
            syncStopButton();
            persistTurns(true);
            renderTurns(true);
        }
    };

    const sendToGeminiWeb = (inputEl) => {
        const text = readInputText(inputEl);
        const composer = (inputEl && inputEl.closest && inputEl.closest(".surface-composer")) || findComposerBox();
        const nativeMentions = collectNativeComposerMentions(composer);
        const mergedMentions = [];
        const seenM = new Set();
        for (const m of [...pendingMentions, ...nativeMentions]) {
            if (m && m.path && !seenM.has(m.path)) {
                seenM.add(m.path);
                mergedMentions.push(m);
            }
        }
        const attsToSend = pendingAttachments.slice();
        if (!text && !attsToSend.length) return;
        clearTimeout(draftTimer);
        lastMirroredDraft = "";
        clearInput(inputEl);
        pendingAttachments = [];
        pendingMentions = [];
        closeMentionPop();
        renderAttachStrip();
        sendPromptText(text, { attachments: attsToSend, mentions: mergedMentions });
    };

    const triggerGeminiNewChat = async (clearLocalNew = true) => {
        const now = Date.now();
        if (now - lastNewChatAt < 1500) return;
        lastNewChatAt = now;
        if (busy) {
            await stopGeminiWeb().catch(() => {});
        }
        if (clearLocalNew) {
            turnsByConv["new"] = [];
            persistTurns();
            if (getConvId() === "new") renderTurns(false);
        }
        callBridge("/gemini/new", { onlyIfRunning: true }).catch(() => {});
    };

    const isOpaquePillWrapper = (el, stopAt) => {
        if (!el || el === stopAt || el === document.body) return false;
        try {
            const cs = window.getComputedStyle(el);
            const bg = cs.backgroundColor || "";
            const m = bg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/i);
            if (!m) return false;
            const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
            const a = m[4] === undefined ? 1 : Number(m[4]);
            if (a < 0.15) return false;
            // Chặn gắn nút Gemini Web vào trong pill nền trắng/sáng (vd vỏ nút Voice/Live của Antigravity)
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (lum > 140) return true;
            // Hoặc vỏ pill bo tròn đặc chỉ bọc riêng nút hành động
            const br = parseFloat(cs.borderRadius) || 0;
            if (br >= 14 && a >= 0.6 && el.children.length <= 4) return true;
        } catch (_) {}
        return false;
    };

    // ===== Bulk Multi-Select Conversations Delete =====
    const BULK_BTN_CLASS = "agy-bulk-toggle-btn";
    const BULK_BAR_CLASS = "agy-bulk-bar";
    const BULK_CB_CLASS = "agy-bulk-cb";
    // Material Symbols Rounded: delete_sweep (matches Antigravity's native sidebar icon style)
    const ICON_BULK_SELECT = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M15.75 18c-.213 0-.391-.072-.535-.216A.728.728 0 0 1 15 17.25c0-.213.072-.391.215-.535a.728.728 0 0 1 .535-.215h2.5c.213 0 .391.072.535.215.143.144.215.322.215.535s-.072.391-.215.534a.728.728 0 0 1-.535.216h-2.5Zm0-4a.728.728 0 0 1-.535-.216A.728.728 0 0 1 15 13.25c0-.213.072-.391.215-.535a.728.728 0 0 1 .535-.215h4.5c.213 0 .391.072.535.215.143.144.215.322.215.535s-.072.391-.215.534a.728.728 0 0 1-.535.216h-4.5Zm0-4a.728.728 0 0 1-.535-.216A.728.728 0 0 1 15 9.25c0-.213.072-.391.215-.535a.728.728 0 0 1 .535-.215h5.5c.213 0 .391.072.535.215.143.144.215.322.215.535s-.072.391-.215.534a.728.728 0 0 1-.535.216h-5.5ZM4.808 19c-.497 0-.92-.175-1.268-.525A1.73 1.73 0 0 1 3 17.192V8h-.25a.728.728 0 0 1-.535-.215A.728.728 0 0 1 2 7.25c0-.213.072-.391.215-.535a.728.728 0 0 1 .535-.215H6v-.23c0-.353.124-.653.372-.9A1.23 1.23 0 0 1 7.27 5h1.96c.353 0 .653.124.9.37.247.247.37.547.37.9v.23h3.25c.213 0 .391.072.535.215.143.144.215.322.215.535s-.072.391-.215.535a.728.728 0 0 1-.535.215h-.25v9.192c0 .506-.175.933-.525 1.283-.35.35-.777.525-1.283.525H4.808ZM12 8H4.5v9.192c0 .09.03.164.087.221a.298.298 0 0 0 .22.087h6.885a.3.3 0 0 0 .221-.087.298.298 0 0 0 .087-.22V8Z"/></svg>`;
    const ICON_BULK_TRASH = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M7.308 20.5c-.506 0-.933-.175-1.283-.525a1.75 1.75 0 0 1-.525-1.283V6.5h-.25a.728.728 0 0 1-.535-.215.728.728 0 0 1-.215-.535c0-.213.072-.391.215-.535A.728.728 0 0 1 5.25 5h3.5v-.23c0-.353.124-.653.371-.9.247-.246.547-.37.9-.37h3.958c.353 0 .653.124.9.37.247.247.371.547.371.9V5h3.5c.213 0 .391.072.535.215.143.144.215.322.215.535s-.072.391-.215.535a.728.728 0 0 1-.535.215h-.25v12.192c0 .506-.175.933-.525 1.283-.35.35-.777.525-1.283.525H7.308ZM17 6.5H7v12.192c0 .09.029.164.087.221a.298.298 0 0 0 .22.087h9.385a.3.3 0 0 0 .221-.087.298.298 0 0 0 .087-.22V6.5ZM9.75 16.5c.213 0 .391-.072.535-.215a.728.728 0 0 0 .215-.535v-6.5a.728.728 0 0 0-.215-.535.728.728 0 0 0-.535-.215.728.728 0 0 0-.535.215.728.728 0 0 0-.215.535v6.5c0 .213.072.391.215.535a.728.728 0 0 0 .535.215Zm4.5 0c.213 0 .391-.072.535-.215a.728.728 0 0 0 .215-.535v-6.5a.728.728 0 0 0-.215-.535.728.728 0 0 0-.535-.215.728.728 0 0 0-.535.215.728.728 0 0 0-.215.535v6.5c0 .213.072.391.215.535a.728.728 0 0 0 .535.215Z"/></svg>`;
    const ICON_BULK_CLOSE = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
    const ICON_BULK_CHECK = `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 6.2l2.4 2.4 5.2-5.2"/></svg>`;

    const getAgyCsrfToken = () => {
        try {
            const ls = localStorage.getItem("agy_session_csrf_token");
            if (ls && ls.trim()) return ls.trim();
        } catch (_) {}
        try {
            const cfg = window.__APP_CONFIG__;
            if (cfg && typeof cfg.csrfToken === "string" && cfg.csrfToken.trim()) return cfg.csrfToken.trim();
        } catch (_) {}
        return "";
    };

    const deleteConvNativeSameOrigin = async (cid, csrf) => {
        const res = await fetch("/product.v1.ConversationService/DeleteConversation", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                ...(csrf ? { "x-antigravity-csrf-token": csrf } : {}),
            },
            body: JSON.stringify({ conversationId: cid }),
        });
        const text = await res.text().catch(() => "");
        if (res.ok) return { ok: true };
        if (res.status === 404 || /not_found|not found/i.test(text)) {
            return { ok: true, alreadyGone: true };
        }
        return { ok: false, error: `HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}` };
    };

    let bulkSelectMode = false;
    let bulkDeleting = false;
    let bulkLastClickedId = "";
    let bulkStatusMsg = "";
    let bulkStatusKind = "";
    let bulkStatusTimer = 0;
    const bulkSelectedIds = new Set();
    const bulkDeletedIds = new Set();

    const extractConvIdFromRow = (row) => {
        if (!row) return "";
        const link = row.querySelector('a[href*="/c/"]');
        if (!link) return "";
        const href = link.getAttribute("href") || "";
        const m = href.match(/\/c\/([a-zA-Z0-9-]{8,})/);
        return m ? m[1] : "";
    };

    const findConversationsHeader = () => {
        const headers = Array.from(document.querySelectorAll('[class*="group/section-header"]'));
        for (const h of headers) {
            const label = h.querySelector("span.truncate, h2");
            if (label && /^\s*Conversations\s*$/i.test((label.textContent || "").trim())) {
                return h;
            }
        }
        return null;
    };

    const getVisibleConvRows = () => {
        const rows = Array.from(document.querySelectorAll(".agy-sidebar-row"));
        const out = [];
        for (const row of rows) {
            const cid = extractConvIdFromRow(row);
            if (!cid) continue;
            if (bulkDeletedIds.has(cid)) {
                row.setAttribute("data-agy-bulk-deleted", "1");
                continue;
            }
            out.push({ row, cid });
        }
        return out;
    };

    const setBulkStatus = (msg, kind = "", autoClearMs = 0) => {
        clearTimeout(bulkStatusTimer);
        bulkStatusMsg = msg;
        bulkStatusKind = kind;
        updateBulkBarState();
        if (autoClearMs > 0) {
            bulkStatusTimer = setTimeout(() => {
                bulkStatusMsg = "";
                bulkStatusKind = "";
                updateBulkBarState();
            }, autoClearMs);
        }
    };

    const updateBulkBarState = () => {
        const bar = document.querySelector(`.${BULK_BAR_CLASS}`);
        const toggleBtn = document.querySelector(`.${BULK_BTN_CLASS}`);
        if (toggleBtn) {
            toggleBtn.classList.toggle("is-active", bulkSelectMode);
            toggleBtn.title = bulkSelectMode ? "Exit multi-select (Esc)" : "Select multiple conversations to delete";
            toggleBtn.setAttribute("aria-pressed", bulkSelectMode ? "true" : "false");
        }
        if (!bar) return;
        const visible = getVisibleConvRows();
        const visibleIds = visible.map((v) => v.cid);
        const selectedVisibleCount = visibleIds.filter((id) => bulkSelectedIds.has(id)).length;
        const allSelected = visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
        const totalSelected = bulkSelectedIds.size;

        const allBtn = bar.querySelector('[data-bulk-action="all"]');
        const countEl = bar.querySelector(".agy-bulk-bar-count");
        const delBtn = bar.querySelector('[data-bulk-action="delete"]');
        const cancelBtn = bar.querySelector('[data-bulk-action="cancel"]');

        if (allBtn) {
            allBtn.textContent = allSelected ? "None" : "All";
            allBtn.disabled = bulkDeleting || visibleIds.length === 0;
        }
        if (countEl) {
            const cls = ["agy-bulk-bar-count"];
            if (bulkStatusKind) cls.push(`is-${bulkStatusKind}`);
            else if (totalSelected > 0) cls.push("has-sel");
            countEl.className = cls.join(" ");
            countEl.textContent = bulkStatusMsg || (totalSelected > 0 ? `${totalSelected} selected` : "Select chats");
        }
        if (delBtn) {
            delBtn.innerHTML = bulkDeleting
                ? `<span>Deleting...</span>`
                : `${ICON_BULK_TRASH}${totalSelected > 0 ? `<span>${totalSelected}</span>` : ""}`;
            delBtn.title = totalSelected > 0 ? `Delete ${totalSelected} conversation(s)` : "Select conversations to delete";
            delBtn.disabled = bulkDeleting || totalSelected === 0;
        }
        if (cancelBtn) {
            cancelBtn.disabled = bulkDeleting;
        }
    };

    const decorateBulkRows = () => {
        const rows = Array.from(document.querySelectorAll(".agy-sidebar-row"));
        for (const row of rows) {
            const cid = extractConvIdFromRow(row);
            if (!cid) continue;
            if (bulkDeletedIds.has(cid)) {
                row.setAttribute("data-agy-bulk-deleted", "1");
                continue;
            }
            if (bulkSelectMode) {
                row.classList.add("agy-bulk-selectable");
                row.setAttribute("data-agy-bulk-cid", cid);
                row.classList.toggle("agy-bulk-selected", bulkSelectedIds.has(cid));
                if (!row.querySelector(`.${BULK_CB_CLASS}`)) {
                    const cb = document.createElement("span");
                    cb.className = BULK_CB_CLASS;
                    cb.setAttribute("aria-hidden", "true");
                    cb.innerHTML = ICON_BULK_CHECK;
                    row.insertBefore(cb, row.firstChild);
                }
            } else {
                row.classList.remove("agy-bulk-selectable", "agy-bulk-selected");
                row.removeAttribute("data-agy-bulk-cid");
                const cb = row.querySelector(`.${BULK_CB_CLASS}`);
                if (cb) cb.remove();
            }
        }
    };

    const exitBulkSelectMode = () => {
        bulkSelectMode = false;
        bulkDeleting = false;
        bulkLastClickedId = "";
        bulkStatusMsg = "";
        bulkStatusKind = "";
        clearTimeout(bulkStatusTimer);
        bulkSelectedIds.clear();
        withMutationGuard(() => {
            document.querySelectorAll(`.${BULK_BAR_CLASS}`).forEach((el) => el.remove());
            decorateBulkRows();
            updateBulkBarState();
        });
    };

    const runBulkDelete = async () => {
        const ids = Array.from(bulkSelectedIds);
        if (!ids.length || bulkDeleting) return;
        bulkDeleting = true;
        setBulkStatus(`Deleting 0/${ids.length}...`, "");
        try {
            const deletedList = [];
            const failedList = [];
            const csrf = getAgyCsrfToken();

            // 1. Delete directly via Antigravity's native same-origin RPC (zero Bridge/CORS dependency)
            if (csrf) {
                const concurrency = 5;
                let doneCount = 0;
                for (let i = 0; i < ids.length; i += concurrency) {
                    const batch = ids.slice(i, i + concurrency);
                    const results = await Promise.all(
                        batch.map(async (cid) => {
                            try {
                                const r = await deleteConvNativeSameOrigin(cid, csrf);
                                return { cid, ...r };
                            } catch (e) {
                                return { cid, ok: false, error: (e && e.message) || "network error" };
                            }
                        })
                    );
                    for (const r of results) {
                        doneCount += 1;
                        if (r.ok) deletedList.push(r.cid);
                        else failedList.push({ id: r.cid, error: r.error });
                    }
                    setBulkStatus(`Deleting ${doneCount}/${ids.length}...`, "");
                }
            } else {
                // Fallback to Bridge endpoint if CSRF token isn't present in localStorage
                const res = await callBridge("/gemini/delete-convs", { conversationIds: ids });
                if (Array.isArray(res && res.deleted)) deletedList.push(...res.deleted);
                if (Array.isArray(res && res.failed)) failedList.push(...res.failed);
            }

            let historyChanged = false;
            const curCid = getConvId();
            let activeDeleted = false;

            for (const cid of deletedList) {
                bulkDeletedIds.add(cid);
                bulkSelectedIds.delete(cid);
                if (turnsByConv[cid]) {
                    delete turnsByConv[cid];
                    historyChanged = true;
                }
                if (cid === curCid) activeDeleted = true;
            }
            if (historyChanged) {
                persistTurns(true);
            }
            if (activeDeleted) {
                renderTurns(false);
            }

            withMutationGuard(() => {
                decorateBulkRows();
            });

            bulkDeleting = false;
            if (failedList.length === 0) {
                setBulkStatus(`Deleted ${deletedList.length}`, "ok");
                setTimeout(() => {
                    if (!bulkDeleting) exitBulkSelectMode();
                }, 850);
            } else {
                setBulkStatus(`Deleted ${deletedList.length}, failed ${failedList.length}`, "error", 4000);
            }
        } catch (err) {
            bulkDeleting = false;
            setBulkStatus((err && err.message) || "Delete failed", "error", 5000);
        }
    };

    const ensureBulkBar = (header) => {
        if (!bulkSelectMode) {
            document.querySelectorAll(`.${BULK_BAR_CLASS}`).forEach((el) => el.remove());
            return;
        }
        let bar = document.querySelector(`.${BULK_BAR_CLASS}`);
        if (!bar) {
            bar = document.createElement("div");
            bar.className = BULK_BAR_CLASS;
            bar.innerHTML = `
                <button type="button" class="agy-bulk-bar-btn" data-bulk-action="all">All</button>
                <span class="agy-bulk-bar-count">Select chats</span>
                <button type="button" class="agy-bulk-bar-btn is-danger" data-bulk-action="delete" disabled>${ICON_BULK_TRASH}</button>
                <button type="button" class="agy-bulk-bar-btn is-icon" data-bulk-action="cancel" title="Cancel (Esc)">${ICON_BULK_CLOSE}</button>
            `;
            bar.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                const btn = ev.target && ev.target.closest ? ev.target.closest("[data-bulk-action]") : null;
                if (!btn || bulkDeleting) return;
                const action = btn.getAttribute("data-bulk-action");
                if (action === "cancel") {
                    exitBulkSelectMode();
                } else if (action === "all") {
                    const visible = getVisibleConvRows();
                    const allSelected = visible.length > 0 && visible.every((v) => bulkSelectedIds.has(v.cid));
                    if (allSelected) {
                        visible.forEach((v) => bulkSelectedIds.delete(v.cid));
                    } else {
                        visible.forEach((v) => bulkSelectedIds.add(v.cid));
                    }
                    withMutationGuard(() => {
                        decorateBulkRows();
                        updateBulkBarState();
                    });
                } else if (action === "delete") {
                    runBulkDelete();
                }
            });
        }
        if (header && header.nextElementSibling !== bar) {
            header.insertAdjacentElement("afterend", bar);
        }
    };

    const syncBulkSidebarUI = () => {
        const header = findConversationsHeader();
        if (!header) return;
        let toggleBtn = header.querySelector(`.${BULK_BTN_CLASS}`);
        if (!toggleBtn) {
            toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = `agy-button agy-button-icon-sm inline-flex items-center justify-center h-5 w-5 shrink-0 rounded-md cursor-pointer select-none outline-none bg-transparent ${BULK_BTN_CLASS}`;
            toggleBtn.title = "Select multiple conversations to delete";
            toggleBtn.setAttribute("aria-label", "Select multiple conversations to delete");
            toggleBtn.setAttribute("aria-pressed", "false");
            toggleBtn.innerHTML = ICON_BULK_SELECT;
            toggleBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (bulkDeleting) return;
                if (bulkSelectMode) {
                    exitBulkSelectMode();
                } else {
                    bulkSelectMode = true;
                    bulkLastClickedId = "";
                    bulkStatusMsg = "";
                    bulkStatusKind = "";
                    withMutationGuard(() => {
                        ensureBulkBar(header);
                        decorateBulkRows();
                        updateBulkBarState();
                    });
                }
            });
            const createProjBtn = header.querySelector('button[aria-label="Create New Project"], button[aria-label="Customize Sidebar"]');
            if (createProjBtn && createProjBtn.parentElement) {
                createProjBtn.parentElement.insertBefore(toggleBtn, createProjBtn);
            } else {
                header.appendChild(toggleBtn);
            }
        }
        ensureBulkBar(header);
        decorateBulkRows();
        updateBulkBarState();
    };

    const onBulkRowClick = (ev) => {
        if (!bulkSelectMode) return;
        const target = ev.target;
        if (!target || !target.closest) return;
        if (target.closest(`.${BULK_BAR_CLASS}`) || target.closest(`.${BULK_BTN_CLASS}`)) return;
        const row = target.closest(".agy-sidebar-row");
        if (!row) return;
        const cid = extractConvIdFromRow(row);
        if (!cid) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
        if (bulkDeleting) return;

        const visible = getVisibleConvRows();
        const ids = visible.map((v) => v.cid);
        if (ev.shiftKey && bulkLastClickedId && ids.includes(bulkLastClickedId)) {
            const fromIdx = ids.indexOf(bulkLastClickedId);
            const toIdx = ids.indexOf(cid);
            if (fromIdx >= 0 && toIdx >= 0) {
                const start = Math.min(fromIdx, toIdx);
                const end = Math.max(fromIdx, toIdx);
                const shouldSelect = !bulkSelectedIds.has(cid);
                for (let i = start; i <= end; i += 1) {
                    if (shouldSelect) bulkSelectedIds.add(ids[i]);
                    else bulkSelectedIds.delete(ids[i]);
                }
            }
        } else {
            if (bulkSelectedIds.has(cid)) bulkSelectedIds.delete(cid);
            else bulkSelectedIds.add(cid);
        }
        bulkLastClickedId = cid;
        withMutationGuard(() => {
            decorateBulkRows();
            updateBulkBarState();
        });
    };

    const onBulkKeyDown = (ev) => {
        if (bulkSelectMode && !bulkDeleting && ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            exitBulkSelectMode();
        }
    };

    window.addEventListener("click", onBulkRowClick, true);
    window.addEventListener("keydown", onBulkKeyDown, true);

    const mountToggle = () => withMutationGuard(() => {
        syncBulkSidebarUI();
        const curCid = getConvId();
        if (!prevConvId) {
            prevConvId = curCid;
        } else if (curCid !== prevConvId) {
            const oldCid = prevConvId;
            prevConvId = curCid;
            if (oldCid === "new" && curCid !== "new" && Array.isArray(turnsByConv["new"]) && turnsByConv["new"].length) {
                if (!Array.isArray(turnsByConv[curCid]) || !turnsByConv[curCid].length) {
                    turnsByConv[curCid] = turnsByConv["new"].map((t) => ({ ...t, afterHostIndex: -1, afterHostText: "" }));
                }
                turnsByConv["new"] = [];
                persistTurns();
            }
        }
        if (curCid !== lastRenderedConvId) {
            renderTurns(false);
        } else {
            syncPlacement(false);
        }

        const composer = findComposerBox();
        if (!composer) return;
        if (!composer.contains(attachStrip)) {
            composer.insertBefore(attachStrip, composer.firstChild);
        }
        const existingBtn = composer.querySelector(`.${BTN_CLASS}`);
        if (existingBtn) {
            // Tự nhấc các nút ra ngoài nếu Antigravity đổi vỏ bọc sang nền trắng/pill đục
            if (isOpaquePillWrapper(existingBtn.parentElement, composer)) {
                let outer = existingBtn.parentElement;
                while (outer.parentElement && outer.parentElement !== composer && isOpaquePillWrapper(outer.parentElement, composer)) {
                    outer = outer.parentElement;
                }
                if (outer && outer.parentElement) {
                    const existingAttach = composer.querySelector(`.${ATTACH_BTN_CLASS}`);
                    const existingModel = composer.querySelector(`.${MODEL_BTN_CLASS}`);
                    if (existingAttach) outer.parentElement.insertBefore(existingAttach, outer);
                    outer.parentElement.insertBefore(existingBtn, outer);
                    if (existingModel) outer.parentElement.insertBefore(existingModel, outer);
                }
            }
            syncHostModelButton();
            syncStopButton();
            return;
        }

        const buttons = Array.from(composer.querySelectorAll("button"));
        const turboBtn = buttons.find((b) => /\b(turbo|fast|auto|planning)\b/i.test((b.textContent || "").trim()));
        let anchor = turboBtn || buttons[buttons.length - 1];
        if (!anchor || !anchor.parentElement) return;
        // Leo ra ngoài bất kỳ wrapper pill nền sáng/đục nào (tránh nút Gemini Web bị bọc trong thanh nền trắng)
        while (anchor.parentElement && anchor.parentElement !== composer && isOpaquePillWrapper(anchor.parentElement, composer)) {
            anchor = anchor.parentElement;
        }
        if (!anchor.parentElement) return;

        const attachBtn = document.createElement("button");
        attachBtn.type = "button";
        attachBtn.className = ATTACH_BTN_CLASS;
        attachBtn.title = "Attach images or files to Gemini Web (supports Ctrl+V / Drag & Drop / @file)";
        attachBtn.setAttribute("aria-label", "Attach files for Gemini Web");
        attachBtn.innerHTML = ICON_ATTACH;
        attachBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (!active) return;
            hiddenFileInput.click();
        });

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = BTN_CLASS;
        btn.innerHTML = `${ICON_GW_LOGO}<span>Gemini Web</span>`;
        btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            closeModelMenu();
            setActive(!active);
        });
        btn.addEventListener("contextmenu", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            closeModelMenu();
            openMenuNear(btn);
        });

        const modelBtn = document.createElement("button");
        modelBtn.type = "button";
        modelBtn.className = MODEL_BTN_CLASS;
        modelBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (!active) return;
            if (modelMenu.classList.contains("open")) closeModelMenu();
            else openModelMenuNear(modelBtn);
        });

        anchor.parentElement.insertBefore(attachBtn, anchor);
        anchor.parentElement.insertBefore(btn, anchor);
        anchor.parentElement.insertBefore(modelBtn, anchor);
        syncButtons();
    });

    const onKeyDown = (ev) => {
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey && String(ev.key || "").toLowerCase() === "g") {
            ev.preventDefault();
            ev.stopPropagation();
            toggleChromeDocked();
            return;
        }
        const isInlineHotkey =
            (ev.altKey && !ev.ctrlKey && !ev.metaKey && String(ev.key || "").toLowerCase() === "i") ||
            ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && !ev.altKey && String(ev.key || "").toLowerCase() === "i");
        if (isInlineHotkey) {
            ev.preventDefault();
            ev.stopPropagation();
            if (inlineCmdBar.classList.contains("open")) closeInlineCmd();
            else openInlineCmd();
            return;
        }
        if (ev.key === "Escape" && inlineCmdBar.classList.contains("open")) {
            ev.preventDefault();
            ev.stopPropagation();
            closeInlineCmd();
            return;
        }
        if (ev.key === "Escape" && diffBackdrop.classList.contains("open")) {
            ev.preventDefault();
            ev.stopPropagation();
            closeDiffModal();
            return;
        }
        if (!active) return;
        if (mentionPop.classList.contains("open")) {
            if (ev.key === "ArrowDown") {
                ev.preventDefault();
                ev.stopPropagation();
                mentionActiveIdx = (mentionActiveIdx + 1) % Math.max(1, mentionResults.length);
                renderMentionPop();
                return;
            }
            if (ev.key === "ArrowUp") {
                ev.preventDefault();
                ev.stopPropagation();
                mentionActiveIdx = (mentionActiveIdx - 1 + mentionResults.length) % Math.max(1, mentionResults.length);
                renderMentionPop();
                return;
            }
            if (ev.key === "Enter" || ev.key === "Tab") {
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                selectMentionItem(mentionResults[mentionActiveIdx]);
                return;
            }
            if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                closeMentionPop();
                return;
            }
        }
        if (ev.key !== "Enter" || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return;
        const target = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
        if (!target || !target.closest) return;
        const composer = target.closest(".surface-composer") || findComposerBox();
        if (!composer || !composer.contains(target)) return;
        const inp = findComposerInput(composer);
        if (!inp || (!readInputText(inp) && !pendingAttachments.length)) return;

        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        sendToGeminiWeb(inp);
    };

    const onClick = (ev) => {
        const raw = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
        if (menu.classList.contains("open") && (!raw || !menu.contains(raw))) {
            closeMenu();
        }
        if (modelMenu.classList.contains("open") && (!raw || (!modelMenu.contains(raw) && !effortSub.contains(raw) && !usageSub.contains(raw) && !(raw.closest && raw.closest(`.${MODEL_BTN_CLASS}`))))) {
            closeModelMenu();
        }
        if (mentionPop.classList.contains("open") && (!raw || !mentionPop.contains(raw))) {
            closeMentionPop();
        }
        // Khi người dùng bấm nút New Conversation của Antigravity -> tự mở chat mới trên Gemini Web luôn
        const newBtn = raw && raw.closest ? raw.closest("button, a, [role='button']") : null;
        if (newBtn && !newBtn.classList.contains(BTN_CLASS) && !newBtn.classList.contains(MODEL_BTN_CLASS) && !newBtn.classList.contains(ATTACH_BTN_CLASS)) {
            const lbl = `${newBtn.getAttribute("aria-label") || ""} ${newBtn.getAttribute("title") || ""} ${(newBtn.textContent || "").trim()}`.toLowerCase();
            if (/\b(new conversation|start conversation|new chat)\b/.test(lbl) && lbl.length < 60) {
                triggerGeminiNewChat();
            }
        }
        if (!active) return;
        const btn = raw && raw.closest ? raw.closest("button") : null;
        if (!btn || btn.classList.contains(BTN_CLASS) || btn.classList.contains(MODEL_BTN_CLASS) || btn.classList.contains(ATTACH_BTN_CLASS)) return;
        const composer = btn.closest(".surface-composer") || findComposerBox();
        if (!composer || !composer.contains(btn)) return;
        const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
        const tid = (btn.getAttribute("data-testid") || "").toLowerCase();
        if (busy && /cancel|stop|dừng/.test(aria + " " + tid)) {
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
            stopGeminiWeb();
            return;
        }
        if (/cancel|stop|voice|record|context|model|permission/.test(aria + " " + tid)) return;
        const isSend = btn.type === "submit" || /send|submit|gửi/.test(aria + " " + tid);
        if (!isSend) return;
        const inp = findComposerInput(composer);
        if (!inp || (!readInputText(inp) && !pendingAttachments.length)) return;

        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        sendToGeminiWeb(inp);
    };

    const onPaste = (ev) => {
        if (!active) return;
        const target = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
        const composer = (target && target.closest && target.closest(".surface-composer")) || findComposerBox();
        if (!composer || !target || !composer.contains(target)) return;
        const cd = ev.clipboardData;
        if (!cd) return;
        const files = [];
        if (cd.files && cd.files.length) {
            files.push(...Array.from(cd.files));
        } else if (cd.items && cd.items.length) {
            for (const it of Array.from(cd.items)) {
                if (it.kind === "file") {
                    const f = it.getAsFile();
                    if (f) files.push(f);
                }
            }
        }
        if (files.length) {
            ev.preventDefault();
            ev.stopPropagation();
            addFilesToPending(files);
        }
    };

    const onDragOver = (ev) => {
        if (!active) return;
        const composer = findComposerBox();
        if (!composer) return;
        const target = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
        if (!target || !composer.contains(target)) return;
        if (ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes("Files")) {
            ev.preventDefault();
            composer.classList.add("agy-gw-drop-active");
        }
    };

    const onDragLeave = (ev) => {
        const composer = findComposerBox();
        if (!composer) return;
        if (!ev.relatedTarget || !composer.contains(ev.relatedTarget)) {
            composer.classList.remove("agy-gw-drop-active");
        }
    };

    const onDrop = (ev) => {
        const composer = findComposerBox();
        if (composer) composer.classList.remove("agy-gw-drop-active");
        if (!active || !composer) return;
        const target = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
        if (!target || !composer.contains(target)) return;
        const files = ev.dataTransfer && ev.dataTransfer.files ? Array.from(ev.dataTransfer.files) : [];
        if (files.length) {
            ev.preventDefault();
            ev.stopPropagation();
            addFilesToPending(files);
        }
    };

    const onInput = (ev) => {
        if (!active) return;
        const target = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
        const composer = (target && target.closest && target.closest(".surface-composer")) || findComposerBox();
        if (!composer || !target || !composer.contains(target)) return;
        const inp = findComposerInput(composer);
        if (!inp) return;
        if (!ev.isComposing) scheduleDraftMirror(inp);
        const text = readInputText(inp);
        const m = text.match(/(?:^|\s)@([A-Za-z0-9_./:\\-]{1,80})$/);
        if (!m) {
            closeMentionPop();
            return;
        }
        const q = m[1];
        mentionQueryToken = q;
        const seq = ++mentionFetchSeq;
        callBridge(`/gemini/files?q=${encodeURIComponent(q)}&limit=10`)
            .then((res) => {
                if (seq !== mentionFetchSeq || !active) return;
                if (res && res.ok && Array.isArray(res.files) && res.files.length) {
                    mentionResults = res.files;
                    mentionActiveIdx = 0;
                    renderMentionPop(composer);
                } else {
                    closeMentionPop();
                }
            })
            .catch(() => closeMentionPop());
    };

    const timeTicker = setInterval(() => {
        document.querySelectorAll(".gw-foot-time[data-ts]").forEach((el) => {
            el.textContent = formatRelTime(Number(el.dataset.ts));
        });
    }, 30000);

    const liveSecTicker = setInterval(() => {
        if (!busy) return;
        document.querySelectorAll(".gw-meta-sec[data-started-at]").forEach((el) => {
            const s = Math.max(1, Math.floor((Date.now() - Number(el.dataset.startedAt)) / 1000));
            el.textContent = `${s}s`;
        });
    }, 1000);

    let lastIdePushSig = "";
    const pushIdeContextIfChanged = (force = false) => {
        if (document.hidden) return;
        const ctx = collectIdeContext({ includeTerminal: false });
        const sig = JSON.stringify([ctx.activeFile, ctx.openTabs.join(","), ctx.selection.slice(0, 120), ctx.problems.length]);
        if (!force && sig === lastIdePushSig) return;
        lastIdePushSig = sig;
        callBridge("/gemini/ide-context", ctx).catch(() => {});
    };
    const liveIdeTicker = setInterval(() => pushIdeContextIfChanged(false), 12000);

    document.addEventListener("selectionchange", onSelectionChange, { passive: true });
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("paste", onPaste, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("dragleave", onDragLeave, true);
    window.addEventListener("drop", onDrop, true);
    window.addEventListener("input", onInput, true);
    const onResize = () => {
        lastFallbackGeom = "";
        syncPlacement(false);
        syncChromeDockBtn();
    };
    window.addEventListener("resize", onResize);

    mountToggle();
    syncBridgeMeta();
    pushIdeContextIfChanged(true);
    loadHistoryFromBridge();
    renderTurns(false);

    const isOwnNode = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const el = node;
        if (
            el === inlineThread || el === fallbackCanvas || el === attachStrip || el === chromeDockBtn ||
            el === menu || el === modelMenu || el === aiStudioModal || el === effortSub || el === usageSub ||
            el === diffBackdrop || el === promptDock || el === inlineCmdBar || el === mentionPop
        ) return true;
        return Boolean(
            el.closest && el.closest(
                `#${INLINE_THREAD_ID}, #${FALLBACK_CANVAS_ID}, .gw-turn, #${ATTACH_STRIP_ID}, #${MENU_ID}, #${MODEL_MENU_ID}, #${AISTUDIO_MODAL_ID}, #${MENTION_POP_ID}, .gw-effort-sub, .gw-usage-sub, .gw-diff-backdrop, .gw-prompt-dock, .gw-inline-cmd, .${BULK_BAR_CLASS}, .${BULK_BTN_CLASS}, .${BULK_CB_CLASS}`
            )
        );
    };

    let mountTimer = 0;
    let mountRaf = 0;
    const scheduleMount = () => {
        if (mountTimer || mountRaf) return;
        mountTimer = setTimeout(() => {
            mountTimer = 0;
            mountRaf = requestAnimationFrame(() => {
                mountRaf = 0;
                mountToggle();
            });
        }, 260);
    };

    const obs = new MutationObserver((records) => {
        if (isInternalMutating) return;
        let hasExternal = false;
        for (let i = 0; i < records.length; i += 1) {
            const t = records[i].target;
            if (t && !isOwnNode(t)) {
                hasExternal = true;
                break;
            }
        }
        if (hasExternal) scheduleMount();
    });
    obs.observe(document.body, { childList: true, subtree: true });

    window.__AGY_GEMINI_WEB_COMPOSER_REMOVE__ = () => {
        clearTimeout(draftTimer);
        clearTimeout(historySaveTimer);
        clearTimeout(mountTimer);
        if (activePollTimer) { clearInterval(activePollTimer); activePollTimer = null; }
        if (recoveryPollTimer) { clearInterval(recoveryPollTimer); recoveryPollTimer = null; }
        for (const tmr of timelineRetryTimers.values()) clearTimeout(tmr);
        timelineRetryTimers.clear();
        if (mountRaf) cancelAnimationFrame(mountRaf);
        clearInterval(timeTicker);
        clearInterval(liveSecTicker);
        clearInterval(liveIdeTicker);
        obs.disconnect();
        restoreWelcomeNodes();
        clearInlineTurns();
        document.querySelectorAll(".agy-gw-trim-spacer").forEach((el) => el.classList.remove("agy-gw-trim-spacer"));
        document.querySelectorAll(".agy-gw-stop-btn").forEach((el) => el.remove());
        document.querySelectorAll(".agy-gw-hidden-send").forEach((el) => el.classList.remove("agy-gw-hidden-send"));
        document.querySelectorAll(".agy-gw-drop-active").forEach((el) => el.classList.remove("agy-gw-drop-active"));
        document.querySelectorAll(".agy-gw-host-disabled").forEach((el) => {
            el.classList.remove("agy-gw-host-disabled");
            el.removeAttribute("aria-disabled");
        });
        window.removeEventListener("resize", onResize);
        window.removeEventListener("wheel", onUserWheelUp, true);
        cancelFollowScroll();
        document.removeEventListener("selectionchange", onSelectionChange);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("click", onClick, true);
        window.removeEventListener("click", onBulkRowClick, true);
        window.removeEventListener("keydown", onBulkKeyDown, true);
        clearTimeout(bulkStatusTimer);
        document.querySelectorAll(`.${BULK_BTN_CLASS}, .${BULK_BAR_CLASS}, .${BULK_CB_CLASS}`).forEach((el) => el.remove());
        document.querySelectorAll(".agy-sidebar-row").forEach((row) => {
            row.classList.remove("agy-bulk-selectable", "agy-bulk-selected");
            row.removeAttribute("data-agy-bulk-cid");
            row.removeAttribute("data-agy-bulk-deleted");
        });
        window.removeEventListener("paste", onPaste, true);
        window.removeEventListener("dragover", onDragOver, true);
        window.removeEventListener("dragleave", onDragLeave, true);
        window.removeEventListener("drop", onDrop, true);
        window.removeEventListener("input", onInput, true);
        document.querySelectorAll(`.${BTN_CLASS}, .${MODEL_BTN_CLASS}, .${ATTACH_BTN_CLASS}`).forEach((el) => el.remove());
        attachStrip.remove();
        mentionPop.remove();
        hiddenFileInput.remove();
        inlineThread.remove();
        fallbackCanvas.remove();
        menu.remove();
        modelMenu.remove();
        aiStudioModal.remove();
        effortSub.remove();
        usageSub.remove();
        diffBackdrop.remove();
        promptDock.remove();
        inlineCmdBar.remove();
        chromeDockBtn.remove();
        style.remove();
        delete window.__AGY_GEMINI_WEB_COMPOSER_REMOVE__;
    };
})();
