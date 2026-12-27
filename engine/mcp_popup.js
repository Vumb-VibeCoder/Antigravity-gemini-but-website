(() => {
    "use strict";

    const ROOT_ID = "agy-mcp-bridge-popup-root";
    const STYLE_ID = "agy-mcp-bridge-popup-style";
    const STORAGE_KEY = "agy_mcp_bridge_popup_v1";
    const DEFAULT_URL = "http://127.0.0.1:8788/send";

    if (typeof window.__AGY_MCP_POPUP_REMOVE__ === "function") {
        try {
            window.__AGY_MCP_POPUP_REMOVE__();
        } catch (_) {}
    }

    const loadState = () => {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            const parsed = raw ? JSON.parse(raw) : {};
            return {
                url: typeof parsed.url === "string" && parsed.url.trim() ? parsed.url.trim() : DEFAULT_URL,
                token: typeof parsed.token === "string" ? parsed.token : "",
                open: Boolean(parsed.open),
            };
        } catch (_) {
            return { url: DEFAULT_URL, token: "", open: false };
        }
    };

    const saveState = (next) => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch (_) {}
    };

    const extractHost = (urlStr) => {
        try {
            const u = new URL(urlStr);
            return u.host || urlStr;
        } catch (_) {
            return urlStr.replace(/^https?:\/\//, "").split("/")[0] || "127.0.0.1:8788";
        }
    };

    const fmtTime = (date = new Date()) => {
        const pad = (n) => String(n).padStart(2, "0");
        return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    };

    const state = loadState();
    const history = [];

    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
#${ROOT_ID} {
    --ts-bg: rgba(19, 19, 20, 0.94);
    --ts-bg-elev: #1a1a1c;
    --ts-bg-inset: #111113;
    --ts-border: rgba(255, 255, 255, 0.08);
    --ts-border-hi: rgba(243, 198, 159, 0.48);
    --ts-text: #ececef;
    --ts-muted: #9b9ba2;
    --ts-accent: #f3c69f;
    --ts-accent-ink: #1b1612;
    --ts-ok: #4ade80;
    --ts-busy: #fbbf24;
    --ts-err: #f87171;
    --ts-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
    --ts-sans: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif;

    position: fixed;
    right: 18px;
    bottom: 18px;
    z-index: 2147483000;
    font-family: var(--ts-sans);
    font-size: 12.5px;
    color: var(--ts-text);
    pointer-events: none;
    -webkit-font-smoothing: antialiased;
}
#${ROOT_ID} * {
    box-sizing: border-box;
}
@keyframes ts-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
}
#${ROOT_ID} .amp-fab-wrap {
    display: flex;
    justify-content: flex-end;
}
#${ROOT_ID} .amp-fab {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 30px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--ts-border);
    background: var(--ts-bg-elev);
    color: var(--ts-text);
    cursor: pointer;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48);
    font-family: var(--ts-sans);
    font-size: 12px;
    font-weight: 450;
    transition: background 120ms ease, border-color 120ms ease;
}
#${ROOT_ID} .amp-fab:hover {
    background: #262629;
    border-color: var(--ts-border-hi);
}
#${ROOT_ID} .amp-fab-kbd {
    padding: 1px 5px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.04);
    color: var(--ts-muted);
    font-family: var(--ts-mono);
    font-size: 10px;
}
#${ROOT_ID} .amp-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    color: var(--ts-ok);
    background: currentColor;
    flex-shrink: 0;
}
#${ROOT_ID} .amp-dot.busy {
    color: var(--ts-busy);
    animation: ts-pulse 1s ease-in-out infinite;
}
#${ROOT_ID} .amp-dot.err {
    color: var(--ts-err);
}
#${ROOT_ID} .amp-panel {
    pointer-events: auto;
    display: none;
    flex-direction: column;
    width: 368px;
    max-width: calc(100vw - 28px);
    height: 448px;
    max-height: calc(100vh - 88px);
    margin-bottom: 8px;
    border-radius: 12px;
    border: 1px solid var(--ts-border);
    background: var(--ts-bg);
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.6);
    overflow: hidden;
}
#${ROOT_ID}.open .amp-panel {
    display: flex;
}
#${ROOT_ID} .amp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 40px;
    padding: 0 10px 0 14px;
    background: var(--ts-bg-elev);
    border-bottom: 1px solid var(--ts-border);
    user-select: none;
}
#${ROOT_ID} .amp-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: var(--ts-sans);
    font-weight: 500;
    font-size: 13px;
    color: var(--ts-text);
}
#${ROOT_ID} .amp-actions {
    display: flex;
    align-items: center;
    gap: 4px;
}
#${ROOT_ID} .amp-icon-btn {
    border: 1px solid transparent;
    background: transparent;
    color: var(--ts-muted);
    cursor: pointer;
    padding: 4px 8px;
    border-radius: 999px;
    font-family: var(--ts-sans);
    font-size: 11.5px;
    font-weight: 450;
    line-height: 1.2;
    transition: color 120ms ease, background 120ms ease;
}
#${ROOT_ID} .amp-icon-btn:hover {
    color: var(--ts-text);
    background: rgba(255, 255, 255, 0.07);
}
#${ROOT_ID} .amp-icon-btn.close:hover {
    color: var(--ts-err);
    background: rgba(248, 113, 113, 0.1);
}
#${ROOT_ID} .amp-telemetry {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 14px;
    background: rgba(255, 255, 255, 0.02);
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    font-family: var(--ts-mono);
    font-size: 11px;
    color: var(--ts-muted);
}
#${ROOT_ID} .amp-tel-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
#${ROOT_ID} .amp-tel-val {
    color: var(--ts-text);
}
#${ROOT_ID} .amp-tel-val.ok {
    color: var(--ts-ok);
}
#${ROOT_ID} .amp-tel-val.busy {
    color: var(--ts-busy);
}
#${ROOT_ID} .amp-tel-val.err {
    color: var(--ts-err);
}
#${ROOT_ID} .amp-settings {
    display: none;
    flex-direction: column;
    gap: 6px;
    padding: 10px 14px;
    background: var(--ts-bg-elev);
    border-bottom: 1px solid var(--ts-border);
}
#${ROOT_ID}.show-settings .amp-settings {
    display: flex;
}
#${ROOT_ID} .amp-settings label {
    font-family: var(--ts-sans);
    font-size: 11px;
    font-weight: 450;
    color: var(--ts-muted);
}
#${ROOT_ID} .amp-settings input {
    width: 100%;
    padding: 6px 9px;
    border-radius: 8px;
    border: 1px solid var(--ts-border);
    background: var(--ts-bg-inset);
    color: var(--ts-text);
    font-family: var(--ts-mono);
    font-size: 11.5px;
    outline: none;
    transition: border-color 120ms ease;
}
#${ROOT_ID} .amp-settings input:focus {
    border-color: var(--ts-border-hi);
}
#${ROOT_ID} .amp-log {
    flex: 1;
    overflow-y: auto;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}
#${ROOT_ID} .amp-log::-webkit-scrollbar {
    width: 5px;
}
#${ROOT_ID} .amp-log::-webkit-scrollbar-track {
    background: transparent;
}
#${ROOT_ID} .amp-log::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.14);
    border-radius: 99px;
}
#${ROOT_ID} .amp-empty {
    margin: auto 0;
    text-align: center;
    color: var(--ts-muted);
    font-family: var(--ts-sans);
    font-size: 12px;
    line-height: 1.7;
    padding: 0 12px;
}
#${ROOT_ID} .amp-empty kbd {
    padding: 1px 6px;
    border-radius: 5px;
    border: 1px solid var(--ts-border);
    background: rgba(255, 255, 255, 0.05);
    color: var(--ts-text);
    font-family: var(--ts-mono);
    font-size: 10.5px;
}
#${ROOT_ID} .amp-msg {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 8px 11px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.06);
    background: var(--ts-bg-elev);
    white-space: pre-wrap;
    word-break: break-word;
    line-height: 1.45;
    font-size: 12.5px;
}
#${ROOT_ID} .amp-msg-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: var(--ts-sans);
    font-size: 10.5px;
    color: var(--ts-muted);
}
#${ROOT_ID} .amp-msg.user {
    border-color: rgba(243, 198, 159, 0.25);
    background: rgba(243, 198, 159, 0.07);
    color: var(--ts-text);
}
#${ROOT_ID} .amp-msg.user .amp-msg-tag {
    color: var(--ts-accent);
}
#${ROOT_ID} .amp-msg.bot .amp-msg-tag {
    color: var(--ts-ok);
}
#${ROOT_ID} .amp-msg.err {
    border-color: rgba(248, 113, 113, 0.28);
    background: rgba(248, 113, 113, 0.08);
    color: #fecaca;
}
#${ROOT_ID} .amp-msg.err .amp-msg-tag {
    color: var(--ts-err);
}
#${ROOT_ID} .amp-foot {
    display: flex;
    gap: 7px;
    align-items: flex-end;
    padding: 10px 12px;
    background: var(--ts-bg-elev);
    border-top: 1px solid var(--ts-border);
}
#${ROOT_ID} .amp-input {
    flex: 1;
    min-height: 34px;
    max-height: 108px;
    resize: none;
    padding: 7px 10px;
    border-radius: 9px;
    border: 1px solid var(--ts-border);
    background: var(--ts-bg-inset);
    color: var(--ts-text);
    font-family: var(--ts-sans);
    font-size: 12.5px;
    line-height: 1.4;
    outline: none;
    transition: border-color 120ms ease;
}
#${ROOT_ID} .amp-input::placeholder {
    color: #6e6e75;
}
#${ROOT_ID} .amp-input:focus {
    border-color: var(--ts-border-hi);
}
#${ROOT_ID} .amp-send {
    height: 34px;
    padding: 0 14px;
    border-radius: 999px;
    border: none;
    background: var(--ts-accent);
    color: var(--ts-accent-ink);
    font-family: var(--ts-sans);
    font-weight: 550;
    font-size: 12px;
    cursor: pointer;
    flex-shrink: 0;
    transition: opacity 120ms ease;
}
#${ROOT_ID} .amp-send:hover {
    opacity: 0.9;
}
#${ROOT_ID} .amp-send:disabled {
    opacity: 0.42;
    cursor: default;
}
`;

    const root = document.createElement("div");
    root.id = ROOT_ID;
    if (state.open) root.classList.add("open");

    root.innerHTML = `
        <div class="amp-panel" role="dialog" aria-label="Tailscale Bridge">
            <div class="amp-head">
                <div class="amp-title">
                    <span class="amp-dot" data-role="dot"></span>
                    <span>Tailscale Bridge</span>
                </div>
                <div class="amp-actions">
                    <button type="button" class="amp-icon-btn" data-role="toggle-settings" title="Bridge settings">Settings</button>
                    <button type="button" class="amp-icon-btn" data-role="clear" title="Clear history">Clear</button>
                    <button type="button" class="amp-icon-btn close" data-role="close" title="Collapse (Ctrl+Shift+M)">✕</button>
                </div>
            </div>
            <div class="amp-telemetry">
                <span class="amp-tel-item">Status <span class="amp-tel-val ok" data-role="status-label">Ready</span></span>
                <span class="amp-tel-item">Host <span class="amp-tel-val" data-role="host-label"></span></span>
            </div>
            <div class="amp-settings">
                <label>Bridge Endpoint</label>
                <input type="text" data-role="url" placeholder="http://127.0.0.1:8788/send" />
                <label>Bearer Token (optional)</label>
                <input type="password" data-role="token" placeholder="Leave empty if unauthenticated" />
            </div>
            <div class="amp-log" data-role="log">
                <div class="amp-empty">Tailscale Bridge ready<br/><kbd>Enter</kbd> Send &nbsp;·&nbsp; <kbd>Ctrl+Shift+M</kbd> Toggle</div>
            </div>
            <form class="amp-foot" data-role="form">
                <textarea class="amp-input" data-role="input" rows="1" placeholder="Send a message to Tailscale Bridge..."></textarea>
                <button type="submit" class="amp-send" data-role="send">Send</button>
            </form>
        </div>
        <div class="amp-fab-wrap">
            <button type="button" class="amp-fab" data-role="fab" title="Open Tailscale Bridge (Ctrl+Shift+M)">
                <span class="amp-dot" data-role="fab-dot"></span>
                <span>Tailscale Bridge</span>
                <span class="amp-fab-kbd">^⇧M</span>
            </button>
        </div>
    `;

    document.head.appendChild(style);
    document.body.appendChild(root);

    const q = (role) => root.querySelector(`[data-role="${role}"]`);
    const dot = q("dot");
    const fabDot = q("fab-dot");
    const statusLabel = q("status-label");
    const hostLabel = q("host-label");
    const logEl = q("log");
    const inputEl = q("input");
    const sendBtn = q("send");
    const urlEl = q("url");
    const tokenEl = q("token");
    const formEl = q("form");

    urlEl.value = state.url;
    tokenEl.value = state.token;
    hostLabel.textContent = extractHost(state.url);

    const setStatus = (mode) => {
        for (const el of [dot, fabDot]) {
            el.classList.remove("err", "busy");
            if (mode === "err") el.classList.add("err");
            if (mode === "busy") el.classList.add("busy");
        }
        statusLabel.classList.remove("ok", "busy", "err");
        if (mode === "err") {
            statusLabel.classList.add("err");
            statusLabel.textContent = "Error";
        } else if (mode === "busy") {
            statusLabel.classList.add("busy");
            statusLabel.textContent = "Sending...";
        } else {
            statusLabel.classList.add("ok");
            statusLabel.textContent = "Ready";
        }
    };

    const renderLog = () => {
        logEl.innerHTML = "";
        if (!history.length) {
            const empty = document.createElement("div");
            empty.className = "amp-empty";
            empty.innerHTML = "Tailscale Bridge ready<br/><kbd>Enter</kbd> Send &nbsp;·&nbsp; <kbd>Ctrl+Shift+M</kbd> Toggle";
            logEl.appendChild(empty);
            return;
        }
        for (const item of history) {
            const div = document.createElement("div");
            div.className = `amp-msg ${item.kind}`;

            const meta = document.createElement("div");
            meta.className = "amp-msg-meta";
            const tag = document.createElement("span");
            tag.className = "amp-msg-tag";
            tag.textContent = item.kind === "user" ? "You" : item.kind === "err" ? "Error" : "Bridge";
            const ts = document.createElement("span");
            ts.textContent = item.time;
            meta.appendChild(tag);
            meta.appendChild(ts);

            const body = document.createElement("div");
            body.textContent = item.text;

            div.appendChild(meta);
            div.appendChild(body);
            logEl.appendChild(div);
        }
        logEl.scrollTop = logEl.scrollHeight;
    };

    const pushMsg = (kind, text) => {
        history.push({ kind, text, time: fmtTime() });
        if (history.length > 80) history.shift();
        renderLog();
    };

    const setOpen = (next) => {
        state.open = Boolean(next);
        root.classList.toggle("open", state.open);
        saveState(state);
        if (state.open) {
            setTimeout(() => inputEl.focus(), 20);
        }
    };

    const persistSettings = () => {
        state.url = urlEl.value.trim() || DEFAULT_URL;
        state.token = tokenEl.value;
        hostLabel.textContent = extractHost(state.url);
        saveState(state);
    };

    urlEl.addEventListener("change", persistSettings);
    tokenEl.addEventListener("change", persistSettings);

    q("fab").addEventListener("click", () => setOpen(!state.open));
    q("close").addEventListener("click", () => setOpen(false));
    q("toggle-settings").addEventListener("click", () => root.classList.toggle("show-settings"));
    q("clear").addEventListener("click", () => {
        history.length = 0;
        renderLog();
        setStatus("ok");
    });

    inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.shiftKey) {
            ev.preventDefault();
            formEl.requestSubmit();
        }
    });

    formEl.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        persistSettings();
        const text = inputEl.value.trim();
        if (!text) return;

        inputEl.value = "";
        pushMsg("user", text);
        setStatus("busy");
        sendBtn.disabled = true;

        try {
            const headers = { "Content-Type": "application/json" };
            if (state.token) {
                headers.Authorization = `Bearer ${state.token}`;
            }
            const res = await fetch(state.url, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    message: text,
                    source: "antigravity-mcp-popup",
                    timestamp: Date.now(),
                }),
            });
            const raw = await res.text();
            let reply = raw;
            try {
                const parsed = JSON.parse(raw);
                reply = parsed.reply || parsed.message || parsed.text || JSON.stringify(parsed, null, 2);
            } catch (_) {}

            if (!res.ok) {
                setStatus("err");
                pushMsg("err", `HTTP ${res.status}: ${reply || res.statusText}`);
            } else {
                setStatus("ok");
                pushMsg("bot", reply || "OK");
            }
        } catch (err) {
            setStatus("err");
            pushMsg("err", `BRIDGE UNREACHABLE (${state.url}): ${err && err.message ? err.message : err}`);
        } finally {
            sendBtn.disabled = false;
            inputEl.focus();
        }
    });

    const onKeyDown = (ev) => {
        if (ev.ctrlKey && ev.shiftKey && (ev.key === "M" || ev.key === "m")) {
            ev.preventDefault();
            setOpen(!state.open);
        }
    };
    window.addEventListener("keydown", onKeyDown, true);

    window.__AGY_MCP_POPUP_REMOVE__ = () => {
        window.removeEventListener("keydown", onKeyDown, true);
        style.remove();
        root.remove();
        delete window.__AGY_MCP_POPUP_REMOVE__;
    };
})();
