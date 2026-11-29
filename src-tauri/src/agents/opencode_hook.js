const ENV_KEYS = ["TERM_PROGRAM", "ITERM_SESSION_ID", "TERM_SESSION_ID", "TMUX", "TMUX_PANE", "KITTY_WINDOW_ID", "__CFBundleIdentifier", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function stableString(value) {
  if (value == null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  try { return JSON.stringify(value); } catch { return undefined; }
}
function capitalize(value) {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.charAt(0).toUpperCase() + value.slice(1);
}
function collectBridgeEnv() {
  const collected = {};
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) collected[key] = value;
  }
  return collected;
}
function detectTTY() {
  try {
    const { execSync } = require("child_process");
    let walkPid = process.pid;
    for (let index = 0; index < 8; index += 1) {
      const info = execSync(`ps -o tty=,ppid= -p ${walkPid}`, { timeout: 1000 }).toString().trim();
      if (!info) break;
      const parts = info.split(/\s+/);
      const tty = parts[0];
      const ppid = Number.parseInt(parts[1] || "", 10);
      if (tty && tty !== "??" && tty !== "?") return tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
      if (!Number.isFinite(ppid) || ppid <= 1) break;
      walkPid = ppid;
    }
  } catch {}
  return undefined;
}
function makeBasePayload(sessionId, extra = {}) {
  return { session_id: sessionId, agent: "opencode", _source: "opencode", _env: collectBridgeEnv(), _tty: detectedTTY, pid: process.pid, ...extra };
}
function normalizeQuestions(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.map((question) => ({
    id: stableString(question?.id),
    header: stableString(question?.header),
    question: stableString(question?.question),
    options: Array.isArray(question?.options) ? question.options.map((option) => typeof option === "string" ? { label: option } : option).filter(Boolean) : [],
    multiple: question?.multiple === true
  })).filter((question) => question.question);
}
function questionAnswerArrays(questions, answers) {
  if (!isObject(answers)) return [];
  return Object.values(answers).map((value) => Array.isArray(value) ? value.map(stableString).filter(Boolean) : [stableString(value)].filter(Boolean)).filter((entry) => entry.length > 0);
}
function toolNameForPermission(permission) {
  if (permission === "bash") return "Bash";
  if (permission === "edit" || permission === "write") return "Write";
  return capitalize(permission) ?? "Permission";
}
function permissionToolInput(properties) {
  const patterns = Array.isArray(properties?.patterns) ? properties.patterns.map(stableString).filter(Boolean) : [];
  const input = {};
  if (patterns.length > 0) input.patterns = patterns;
  if (isObject(properties?.metadata)) input.metadata = properties.metadata;
  if (["bash", "shell"].includes(properties?.permission) && patterns.length > 0) {
    input.command = patterns.join(" && ");
  } else if ((properties?.permission === "edit" || properties?.permission === "write") && patterns.length > 0) {
    input.file_path = patterns[0];
  } else if (properties?.permission) {
    input.permission_type = properties.permission;
  }
  return Object.keys(input).length > 0 ? input : { permission_type: properties?.permission ?? "unknown" };
}

const detectedTTY = detectTTY();
const sessions = new Map();
const messageRoles = new Map();
function getSession(sessionID) {
  return sessions.get(sessionID);
}
function ensureSession(sessionID) {
  if (!sessions.has(sessionID)) sessions.set(sessionID, { cwd: undefined, lastAssistantText: "", pendingTitle: undefined, parentID: undefined, _started: false, _lastAssistantNotifyAt: 0 });
  return sessions.get(sessionID);
}
function resolveSessionId(rawSessionID) {
  const session = sessions.get(rawSessionID);
  if (!session) return null;
  return session.parentID ? `opencode-${session.parentID}` : `opencode-${rawSessionID}`;
}

function mapEvent(event) {
  const type = event?.type;
  const properties = isObject(event?.properties) ? event.properties : {};
  if (typeof type !== "string") return undefined;

  if (type === "session.created" && isObject(properties.info) && stableString(properties.info.id)) {
    const rawSessionID = stableString(properties.info.id);
    const cwd = stableString(properties.info.directory);
    const parentID = stableString(properties.info.parentID);
    const session = ensureSession(rawSessionID);
    session.cwd = cwd;
    session.parentID = parentID;
    session._started = true;
    if (parentID) {
      return makeBasePayload(`opencode-${parentID}`, { hook_event_name: "SubagentStart", agent_name: `subagent-${rawSessionID}`, description: "Subagent started" });
    }
    return makeBasePayload(`opencode-${rawSessionID}`, { hook_event_name: "SessionStart", cwd });
  }
  if (type === "session.deleted" && isObject(properties.info) && stableString(properties.info.id)) {
    const rawSessionID = stableString(properties.info.id);
    const session = getSession(rawSessionID);
    const hadParent = !!session?.parentID;
    const parentID = session?.parentID;
    sessions.delete(rawSessionID);
    if (hadParent && parentID) {
      return makeBasePayload(`opencode-${parentID}`, { hook_event_name: "SubagentStop", cwd: session?.cwd, agent_name: `subagent-${rawSessionID}`, description: "Subagent removed" });
    }
    if (!hadParent) {
      return makeBasePayload(`opencode-${rawSessionID}`, { hook_event_name: "SessionEnd" });
    }
    return undefined;
  }
  if (type === "session.updated" && isObject(properties.info) && stableString(properties.info.id)) {
    const rawSessionID = stableString(properties.info.id);
    const session = ensureSession(rawSessionID);
    const isNew = !session._started;
    const cwd = stableString(properties.info.directory) ?? session.cwd;
    if (cwd) session.cwd = cwd;
    const title = stableString(properties.info.title);
    if (title && !title.startsWith("New session")) session.pendingTitle = title;
    const parentID = stableString(properties.info.parentID);
    if (parentID !== undefined) session.parentID = parentID;
    if (properties.info.time?.archived && !session.parentID) return makeBasePayload(`opencode-${rawSessionID}`, { hook_event_name: "SessionEnd", cwd });
    if (isNew) {
      session._started = true;
      if (parentID) {
        return makeBasePayload(`opencode-${parentID}`, { hook_event_name: "SubagentStart", agent_name: `subagent-${rawSessionID}`, description: "Subagent started" });
      }
      return makeBasePayload(`opencode-${rawSessionID}`, { hook_event_name: "SessionStart", cwd });
    }
    return undefined;
  }
  if (type === "session.status" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    if (properties.status?.type === "idle") {
      const session = getSession(rawSessionID);
      if (!session) return undefined;
      if (session.parentID) {
        const parentSessionId = `opencode-${session.parentID}`;
        sessions.delete(rawSessionID);
        return makeBasePayload(parentSessionId, { hook_event_name: "SubagentStop", cwd: session.cwd, agent_name: `subagent-${rawSessionID}`, description: "Subagent completed" });
      }
      return makeBasePayload(`opencode-${rawSessionID}`, { hook_event_name: "Stop", cwd: session.cwd, last_assistant_message: session.lastAssistantText || undefined, session_title: session.pendingTitle || undefined });
    }
    return undefined;
  }
  if (type === "message.updated" && isObject(properties.info) && stableString(properties.info.id) && stableString(properties.info.sessionID)) {
    messageRoles.set(stableString(properties.info.id), { role: stableString(properties.info.role), sessionID: stableString(properties.info.sessionID) });
    return undefined;
  }
  if (type === "message.part.updated" && isObject(properties.part) && stableString(properties.part.sessionID)) {
    const rawSessionID = stableString(properties.part.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    if (properties.part.type === "text" && stableString(properties.part.messageID)) {
      const meta = messageRoles.get(stableString(properties.part.messageID));
      const text = stableString(properties.part.text);
      if (!meta || !text) return undefined;
      if (meta.role === "user") return makeBasePayload(sessionId, { hook_event_name: "UserPromptSubmit", cwd: session.cwd, prompt: text });
      if (meta.role === "assistant") {
        if (text !== session.lastAssistantText) {
          session.lastAssistantText = text;
          const now = Date.now();
          if (!session._lastAssistantNotifyAt || now - session._lastAssistantNotifyAt >= 1000) {
            session._lastAssistantNotifyAt = now;
            return makeBasePayload(sessionId, { hook_event_name: "Notification", cwd: session.cwd, notification_type: "assistant_message", message: text });
          }
        }
      }
      return undefined;
    }
    if (properties.part.type === "tool") {
      const toolName = capitalize(stableString(properties.part.tool)) ?? "Tool";
      const toolInput = properties.part.state?.input;
      const state = stableString(properties.part.state?.status);
      if (state === "running" || state === "pending") return makeBasePayload(sessionId, { hook_event_name: "PreToolUse", cwd: session.cwd, tool_name: toolName, tool_input: isObject(toolInput) || Array.isArray(toolInput) ? toolInput : undefined, tool_state: state });
      if (state === "completed" || state === "error") return makeBasePayload(sessionId, { hook_event_name: "PostToolUse", cwd: session.cwd, tool_name: toolName, tool_input: isObject(toolInput) || Array.isArray(toolInput) ? toolInput : undefined, tool_state: state });
    }
  }
  if (type === "permission.asked" && stableString(properties.id) && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "PermissionRequest", cwd: session.cwd, tool_name: toolNameForPermission(properties.permission), tool_input: permissionToolInput(properties), _opencode_request_id: stableString(properties.id) });
  }
  if (type === "question.asked" && stableString(properties.id) && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "PermissionRequest", cwd: session.cwd, tool_name: "AskUserQuestion", tool_input: { questions: normalizeQuestions(properties.questions) }, _opencode_request_id: stableString(properties.id) });
  }
  if (type === "session.error" && isObject(properties) && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const errorMsg = stableString(properties.error?.message) ?? stableString(properties.error) ?? "Session error";
    return makeBasePayload(sessionId, { hook_event_name: "Error", cwd: session.cwd, message: errorMsg });
  }
  if (type === "session.compacted" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "Notification", cwd: session.cwd, message: "Context compacted" });
  }

  if (type === "session.next.step.ended" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const tokens = isObject(properties.tokens) ? properties.tokens : {};
    return makeBasePayload(sessionId, { hook_event_name: "TokenUsage", cwd: session.cwd, input_tokens: tokens.input, output_tokens: tokens.output, cost: properties.cost });
  }
  if (type === "session.next.step.failed" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const errorMsg = stableString(properties.error?.message) ?? "Step failed";
    return makeBasePayload(sessionId, { hook_event_name: "Error", cwd: session.cwd, message: errorMsg });
  }
  if (type === "session.next.shell.started" && stableString(properties.sessionID) && stableString(properties.command)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "ShellExecutionStart", cwd: session.cwd, command: properties.command });
  }
  if (type === "session.next.shell.ended" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "ShellExecutionEnd", cwd: session.cwd, command: "", output: stableString(properties.output) });
  }
  if (type === "session.next.compaction.started" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const reason = stableString(properties.reason);
    const reasonText = (reason && reason.length > 0) ? reason : "auto";
    return makeBasePayload(sessionId, { hook_event_name: "Notification", cwd: session.cwd, message: `Compacting context (${reasonText})` });
  }
  if (type === "session.next.compaction.ended" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "Notification", cwd: session.cwd, message: "Context compaction complete" });
  }
  if (type === "session.next.tool.failed" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const errorMsg = stableString(properties.error?.message) ?? "Tool failed";
    const callID = stableString(properties.callID) ?? "unknown";
    return makeBasePayload(sessionId, { hook_event_name: "PostToolUseFailure", cwd: session.cwd, tool_name: `tool:${callID}`, message: errorMsg });
  }
  if (type === "session.next.reasoning.ended" && stableString(properties.sessionID) && stableString(properties.text)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "AgentThought", cwd: session.cwd, thought: properties.text });
  }
  if (type === "session.next.retried" && stableString(properties.sessionID)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const attempt = properties.attempt ?? "?";
    return makeBasePayload(sessionId, { hook_event_name: "Notification", cwd: session.cwd, message: `Retrying (attempt ${attempt})` });
  }
  if (type === "todo.updated" && stableString(properties.sessionID) && Array.isArray(properties.todos)) {
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, { hook_event_name: "Notification", cwd: session.cwd, message: `Todo updated: ${properties.todos.length} items` });
  }
  return undefined;
}

async function runBridge(payload, captureResponse = false, signal) {
  const env = { ...(globalThis.process?.env ?? {}) };
  Object.assign(env, BRIDGE_ENV);
  if (isObject(payload?._env)) Object.assign(env, payload._env);
  if (typeof payload?._tty === "string" && payload._tty.length > 0) env.TTY = payload._tty;
  const input = JSON.stringify(payload);
  try {
    if (!signal && globalThis.Bun?.spawn) {
      const subprocess = Bun.spawn(BRIDGE_ARGS, { stdin: new Response(input), stdout: captureResponse ? "pipe" : "ignore", stderr: "pipe", env });
      const exitCode = await subprocess.exited;
      const stderr = subprocess.stderr ? (await new Response(subprocess.stderr).text()).trim() : "";
      if (exitCode !== 0) {
        if (stderr) console.warn(`[AgentBro] bridge exited ${exitCode}: ${stderr}`);
        return null;
      }
      if (!captureResponse || !subprocess.stdout) return null;
      const stdout = (await new Response(subprocess.stdout).text()).trim();
      if (!stdout) return null;
      try { return JSON.parse(stdout); } catch { return null; }
    }
  } catch (error) {
    console.warn(`[AgentBro] Bun bridge spawn failed: ${error?.message ?? error}`);
  }
  try {
    const childProcess = await import("node:child_process");
    const { Buffer } = await import("node:buffer");
    const stdoutChunks = [];
    const stderrChunks = [];
    const subprocess = childProcess.spawn(BRIDGE_ARGS[0], BRIDGE_ARGS.slice(1), {
      env,
      windowsHide: true,
      signal,
      stdio: ["pipe", captureResponse ? "pipe" : "ignore", "pipe"]
    });
    if (captureResponse && subprocess.stdout) {
      subprocess.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    }
    if (subprocess.stderr) {
      subprocess.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    }
    const exitCode = await new Promise((resolve) => {
      subprocess.on("error", (error) => {
        if (!signal?.aborted) console.warn(`[AgentBro] node bridge spawn failed: ${error?.message ?? error}`);
        resolve(-1);
      });
      subprocess.on("close", resolve);
      subprocess.stdin.on("error", () => {});
      subprocess.stdin.end(input);
    });
    if (exitCode !== 0) {
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (stderr) console.warn(`[AgentBro] node bridge exited ${exitCode}: ${stderr}`);
      return null;
    }
    if (!captureResponse) return null;
    const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
    if (!stdout) return null;
    try { return JSON.parse(stdout); } catch { return null; }
  } catch (error) {
    console.warn(`[AgentBro] bridge fallback failed: ${error?.message ?? error}`);
    return null;
  }
}

const server = async ({ client, serverUrl }) => {
  const internalFetch = client?._client?.getConfig?.()?.fetch ?? globalThis.fetch ?? null;
  const serverPort = Number.parseInt(serverUrl?.port || "", 10) || 4096;
  return {
    name: "AgentBro",
    description: "Forward OpenCode hook events to AgentBro.",
    dispose: async () => {
      for (const [rawSessionID, session] of sessions.entries()) {
        if (session._started) {
          const sessionId = session.parentID ? `opencode-${session.parentID}` : `opencode-${rawSessionID}`;
          const eventName = session.parentID ? "SubagentStop" : "SessionEnd";
          const payload = makeBasePayload(sessionId, {
            hook_event_name: eventName,
            cwd: session.cwd,
            agent_name: session.parentID ? `subagent-${rawSessionID}` : undefined,
            last_assistant_message: session.lastAssistantText || undefined,
            session_title: session.pendingTitle || undefined
          });
          await runBridge(payload, false);
        }
      }
      sessions.clear();
    },
    event: async ({ event }) => {
      const payload = mapEvent(event);
      if (!payload) return;
      if (!ENABLED_EVENTS.has(payload.hook_event_name)) return;
      const requestId = stableString(payload._opencode_request_id);
      if (payload.hook_event_name === "PermissionRequest" && payload.tool_name === "AskUserQuestion" && requestId && internalFetch) {
        const response = await runBridge(payload, true);
        const answers = response?.hookSpecificOutput?.decision?.updatedInput?.answers ?? response?.hookSpecificOutput?.updatedInput?.answers;
        const answerArray = questionAnswerArrays(payload.tool_input?.questions ?? [], answers);
        if (answerArray.length === 0) return;
        await internalFetch(new Request(`http://localhost:${serverPort}/question/${requestId}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ answers: answerArray }) })).catch(() => {});
        return;
      }
      if (payload.hook_event_name === "PermissionRequest" && requestId && internalFetch) {
        const response = await runBridge(payload, true);
        const behavior = stableString(response?.hookSpecificOutput?.decision?.behavior) ?? stableString(response?.hookSpecificOutput?.permissionDecision);
        if (!behavior) return;
        const reply = behavior === "allow" ? "once" : behavior === "allow_for_session" || behavior === "always" ? "always" : "reject";
        await internalFetch(new Request(`http://localhost:${serverPort}/permission/${requestId}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reply }) })).catch(() => {});
        return;
      }
      await runBridge(payload, false);
    },
    "shell.env": async (_input, output) => {
      for (const key of ENV_KEYS) {
        const value = process.env[key];
        if (typeof value === "string" && value.length > 0) output.env[key] = value;
      }
      if (detectedTTY) output.env.TTY = detectedTTY;
    }
  };
};

function setup(ctx) {
  if (!ctx.event?.subscribe) return;
  const subscription = new AbortController();
  const tracked = new Map();
  const permissions = new Map();
  const types = [
    "session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
    "session.execution.started", "session.execution.succeeded", "session.execution.failed",
    "session.execution.interrupted", "session.archived", "session.deleted", "session.moved",
    "session.text.ended", "session.step.ended",
    "session.tool.input.started", "session.tool.called", "session.tool.success", "session.tool.failed",
    "permission.asked", "permission.replied"
  ];
  const ownsLocation = (location) =>
    location?.directory === ctx.location.directory && location?.workspaceID === ctx.location.workspaceID;
  const nativeTools = new Set(["Question", "AskUserQuestion", "ExitPlanMode"]);

  async function emit(session, event, extra = {}) {
    if (!ENABLED_EVENTS.has(event)) return;
    return runBridge(makeBasePayload(`opencode-${session.parentID || session.id}`, {
      hook_event_name: event, cwd: session.cwd, session_title: session.title, ...extra
    }));
  }

  async function openSession(sessionID, location) {
    let session = tracked.get(sessionID);
    if (session?.started) return session;
    const info = await ctx.session.get({ sessionID });
    if (!ownsLocation(info.location ?? location)) return;
    session ??= { id: sessionID, prompts: new Map(), tools: new Map() };
    Object.assign(session, {
      cwd: (info.location ?? location).directory,
      title: info.title,
      parentID: info.parentID,
      started: true
    });
    tracked.set(sessionID, session);
    if (!session.parentID) await emit(session, "SessionStart");
    return session;
  }

  function cancelPermissions(sessionID) {
    for (const pending of permissions.values()) {
      if (pending.sessionID === sessionID) pending.cancel.abort();
    }
  }

  function askPermission(session, data) {
    if (!ENABLED_EVENTS.has("PermissionRequest") || permissions.has(data.id)) return;
    const cancel = new AbortController();
    permissions.set(data.id, { sessionID: data.sessionID, cancel });
    const payload = makeBasePayload(`opencode-${session.parentID || session.id}`, {
      hook_event_name: "PermissionRequest",
      cwd: session.cwd,
      tool_name: toolNameForPermission(data.action),
      tool_input: permissionToolInput({ permission: data.action, patterns: data.resources, metadata: data.metadata }),
      tool_use_id: data.id
    });
    void (async () => {
      try {
        const response = await runBridge(payload, true, cancel.signal);
        const behavior = response?.hookSpecificOutput?.decision?.behavior;
        if (!cancel.signal.aborted && (behavior === "allow" || behavior === "deny")) {
          await ctx.permission.reply({
            sessionID: data.sessionID,
            requestID: data.id,
            decision: behavior === "allow" ? "once" : "reject"
          });
        }
      } catch (error) {
        if (!cancel.signal.aborted) console.warn(`[AgentBro] OpenCode permission reply failed: ${error?.message ?? error}`);
      } finally {
        if (permissions.get(data.id)?.cancel === cancel) permissions.delete(data.id);
      }
    })();
  }

  async function onEvent({ type, data, location }) {
    const sessionID = data.sessionID;
    if (!sessionID) return;
    if (type === "session.moved") {
      if (!ownsLocation(data.location) && tracked.delete(sessionID)) cancelPermissions(sessionID);
      return;
    }
    if (location && !ownsLocation(location)) return;
    if (type === "permission.replied") {
      permissions.get(data.requestID)?.cancel.abort();
      return;
    }

    let session = tracked.get(sessionID);
    if (type === "session.inbox.enqueued" && data.item.type === "user") {
      if (!location && !session && !ownsLocation((await ctx.session.get({ sessionID })).location)) return;
      session ??= { id: sessionID, prompts: new Map(), tools: new Map() };
      tracked.set(sessionID, session);
      session.prompts.set(data.inboxID, data.item.payload.text);
      return;
    }
    if (type === "session.execution.started" || type === "permission.asked") {
      session = await openSession(sessionID, location);
      if (!session) return;
      if (type === "permission.asked") {
        askPermission(session, data);
      } else if (!session.active) {
        session.active = true;
        if (session.parentID) {
          await emit(session, "SubagentStart", { agent_name: `subagent-${sessionID}` });
        } else {
          await emit(session, "TaskStart");
        }
      }
      return;
    }
    if (!session) return;
    if (type === "session.inbox.delivered" || type === "session.inbox.cancelled") {
      const prompt = session.prompts.get(data.inboxID);
      session.prompts.delete(data.inboxID);
      if (type === "session.inbox.delivered" && prompt && !session.parentID) {
        await emit(session, "UserPromptSubmit", { prompt });
      }
      return;
    }
    if (type === "session.archived" || type === "session.deleted") {
      tracked.delete(sessionID);
      cancelPermissions(sessionID);
      if (session.active && session.parentID) {
        await emit(session, "SubagentStop", { agent_name: `subagent-${sessionID}` });
      } else if (session.started && !session.parentID) {
        await emit(session, "SessionEnd");
      }
      return;
    }
    if (!session.active) return;
    switch (type) {
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        session.active = false;
        session.tools.clear();
        cancelPermissions(sessionID);
        if (session.parentID) {
          await emit(session, "SubagentStop", { agent_name: `subagent-${sessionID}` });
        } else if (type === "session.execution.succeeded") {
          await emit(session, "Stop", { last_assistant_message: session.assistantText });
        } else if (type === "session.execution.interrupted") {
          await emit(session, "Interrupt", { reason: data.reason });
        } else {
          await emit(session, "Error", { error: data.error?.message ?? "OpenCode execution failed" });
        }
        session.assistantText = undefined;
        break;
      }
      case "session.text.ended":
        if (!session.parentID && stableString(data.text)) {
          session.assistantText = data.text;
          await emit(session, "Notification", { notification_type: "assistant_message", message: data.text });
        }
        break;
      case "session.step.ended":
        await emit(session, "TokenUsage", { input_tokens: data.tokens?.input, output_tokens: data.tokens?.output });
        break;
      case "session.tool.input.started":
        session.tools.set(data.id, { name: capitalize(data.name) ?? "Tool" });
        break;
      case "session.tool.called": {
        const tool = session.tools.get(data.id);
        if (!tool) break;
        tool.input = data.input;
        if (!nativeTools.has(tool.name)) {
          await emit(session, "PreToolUse", { tool_name: tool.name, tool_input: tool.input, tool_use_id: data.id });
        }
        break;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const tool = session.tools.get(data.id);
        session.tools.delete(data.id);
        if (!tool || nativeTools.has(tool.name)) break;
        const failed = type === "session.tool.failed";
        await emit(session, failed ? "PostToolUseFailure" : "PostToolUse", {
          tool_name: tool.name, tool_input: tool.input, tool_use_id: data.id,
          tool_state: failed ? "error" : "completed"
        });
        break;
      }
    }
  }

  const events = (async () => {
    for await (const event of ctx.event.subscribe({ types, signal: subscription.signal })) {
      try {
        await onEvent(event);
      } catch (error) {
        if (!subscription.signal.aborted) console.warn(`[AgentBro] OpenCode event failed: ${error?.message ?? error}`);
      }
    }
  })().catch((error) => {
    if (!subscription.signal.aborted) console.warn(`[AgentBro] OpenCode event stream ended: ${error?.message ?? error}`);
  });

  return async () => {
    subscription.abort();
    for (const pending of permissions.values()) pending.cancel.abort();
    await events;
    for (const session of tracked.values()) {
      if (!session.active) continue;
      if (session.parentID) {
        await emit(session, "SubagentStop", { agent_name: `subagent-${session.id}` });
      } else {
        await emit(session, "Interrupt", { reason: "plugin_unloaded" });
      }
    }
    tracked.clear();
  };
}

export default { id: "agentbro.hook", server, setup };
