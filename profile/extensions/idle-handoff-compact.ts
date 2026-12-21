import { randomUUID } from "node:crypto";
import { dirname, basename, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const IDLE_MINUTES = 55;
export const IDLE_MS = IDLE_MINUTES * 60 * 1000;

const MARKER = "[automatic-idle-handoff]";
const STATE = "idle-handoff-compact";


export default function (pi: ExtensionAPI) {
  let context;
  let timer;
  let cycle;
  let enabled = false;
  let alive = false;
  let revision = 0;
  let attemptedUser;
  let dialogs = 0;
  let unsubscribeInput;
  const processes = new Map();
  const background = new Set<string>();
  const processCalls = new Map();
  const finishedProcesses = new Set();
  const pendingQueries = new Set();

  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const cancel = () => {
    revision++;
    clearTimer();
    cycle = undefined;
  };
  const notify = (text, level = "info") => context?.ui.notify(text, level);
  const userKey = (ctx) => ctx.sessionManager.getBranch().findLast((entry) =>
    entry.type === "message" && entry.message.role === "user" &&
    !JSON.stringify(entry.message.content).includes(MARKER),
  )?.id;
  const planActive = (ctx) => ctx.sessionManager.getBranch().findLast((entry) =>
    entry.type === "custom" && entry.customType === "pi-plan",
  )?.data?.enabled === true;
  const available = (ctx) => alive && enabled && ctx.hasUI &&
    !process.env.PI_SUBAGENT_PARENT_SESSION && ctx.isIdle() &&
    !ctx.hasPendingMessages() && dialogs === 0 && processes.size === 0 && background.size === 0 &&
    !ctx.ui.getEditorText().trim() && !planActive(ctx);

  // Query the installed subagent bridge once at the deadline, never poll runs.
  const childrenIdle = () => {
    if (!pi.getAllTools().some((tool) => tool.name === "subagent")) return Promise.resolve(true);
    return new Promise<boolean>((resolveQuery) => {
      const requestId = `idle-compact-${randomUUID()}`;
      let timeout;
      let unsubscribe;
      const finish = (idle) => {
        clearTimeout(timeout);
        unsubscribe?.();
        pendingQueries.delete(stop);
        resolveQuery(idle);
      };
      const stop = () => finish(false);
      pendingQueries.add(stop);
      unsubscribe = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply) => {
        finish(reply?.success === true && reply.data?.fleet?.totalActive === 0);
      });
      timeout = setTimeout(stop, 1500);
      timeout.unref?.();
      pi.events.emit("subagents:rpc:v1:request", {
        version: 1, requestId, method: "status", params: {},
      });
    });
  };

  const record = (run, status, reason?) => pi.appendEntry(STATE, {
    userEntryId: run.user, status, path: run.path,
    chatName: run.name, sessionId: run.sessionId,
    ...(reason ? { reason } : {}),
  });

  const finishHandoff = async (run, ctx) => {
    if (cycle !== run) return;
    if (run.cancelled || !available(ctx)) { cancel(); return; }
    if (!await childrenIdle() || cycle !== run || run.cancelled || !available(ctx)) {
      if (cycle === run) cycle = undefined;
      return;
    }
    run.phase = "compact";
    notify(`${IDLE_MINUTES} минут простоя: handoff сохранён, запускаю обычный компакт Pi.`);
    // No customInstructions, custom summary, or context replacement.
    ctx.compact({
      onComplete: () => {
        if (!alive || cycle !== run) return;
        record(run, "done");
        cycle = undefined;
        notify(`Handoff → compact завершены: ${run.path}`);
      },
      onError: (error) => {
        if (!alive || cycle !== run) return;
        record(run, "failed");
        cycle = undefined;
        notify(`Handoff сохранён, компакт не выполнен: ${error.message}`, "warning");
      },
    });
  };

  const start = async (ctx, expectedRevision) => {
    if (revision !== expectedRevision || cycle || !available(ctx)) return;
    const user = userKey(ctx);
    if (!user || user === attemptedUser || !ctx.model) return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      notify("Для handoff нужна сохраняемая сессия Pi.", "warning");
      return;
    }
    if (!await childrenIdle() || revision !== expectedRevision || !available(ctx)) return;
    if (!pi.getCommands().some((command) => command.name === "skill:handoff")) {
      notify("Idle compact пропущен: skill handoff недоступен.", "warning");
      return;
    }
    const name = (ctx.sessionManager.getSessionName() || "Без названия").replace(/[\r\n]/g, " ");
    const sessionId = ctx.sessionManager.getSessionId();
    const path = join(dirname(sessionFile), "idle-handoffs", `${basename(sessionFile, ".jsonl")}_HANDOFF.md`);
    const run = {
      user, path, name, sessionId, phase: "handoff", written: false, writeCalls: new Set(), turns: 0, stop: undefined,
      header: `# ${name} — handoff\n\nНазвание чата: ${name}\nID сессии: ${sessionId}\nДиректория: ${ctx.cwd}\nОбновлено: ${new Date().toISOString()}\n\n`,
    };
    cycle = run;
    attemptedUser = user;
    record(run, "attempted");
    notify(`${IDLE_MINUTES} минут простоя: сохраняю handoff перед обычным компактом.`);
    pi.sendUserMessage(`/skill:handoff ${MARKER}
Подготовь сводку текущей задачи по инструкциям скилла handoff.
Сохрани её через write только в ${JSON.stringify(path)}. Заголовок добавится автоматически.
Не продолжай задачу. После записи заверши ответ. Сжатие выполнит Pi.`, { expandPromptTemplates: true });
  };

  const arm = (ctx) => {
    clearTimer();
    if (cycle || !available(ctx)) return;
    const expectedRevision = revision;
    timer = setTimeout(() => {
      timer = undefined;
      void start(ctx, expectedRevision).catch((error) => {
        cancel();
        notify(`Idle handoff → compact не запущен: ${error.message}`, "warning");
      });
    }, IDLE_MS);
    timer.unref?.();
  };
  const activity = (ctx) => {
    context = ctx;
    cancel();
    arm(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    alive = true;
    cancel();
    processes.clear();
    background.clear();
    processCalls.clear();
    finishedProcesses.clear();
    dialogs = 0;
    const branch = ctx.sessionManager.getBranch();
    attemptedUser = branch.findLast((entry) => entry.type === "custom" && entry.customType === STATE)?.data?.userEntryId;
    // The timer is opt-in for this session only. Never restore an old ON flag.
    enabled = false;
    unsubscribeInput?.();
    if (ctx.mode === "tui") unsubscribeInput = ctx.ui.onTerminalInput(() => {
      if (cycle) {
        clearTimer();
        cycle.cancelled = true;
      } else {
        revision++;
        clearTimer();
        // Terminal hooks run before the editor applies the keystroke.
        queueMicrotask(() => { if (alive && !cycle) arm(ctx); });
      }
    });
    arm(ctx);
  });
  pi.on("session_shutdown", () => {
    alive = false;
    cancel();
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    processes.clear();
    background.clear();
    processCalls.clear();
    finishedProcesses.clear();
    for (const stop of [...pendingQueries]) stop();
  });
  pi.on("input", (event, ctx) => {
    if (cycle?.phase === "handoff" && event.source === "extension" && event.text.includes(MARKER)) return;
    activity(ctx);
  });
  pi.on("before_agent_start", (event, ctx) => {
    context = ctx;
    if (cycle?.phase === "handoff" && event.messageType === "user" && event.prompt.includes(MARKER)) return;
    cancel();
  });
  pi.on("agent_start", (_event, ctx) => { context = ctx; revision++; clearTimer(); });
  pi.on("turn_start", (_event, ctx) => {
    if (cycle?.phase === "handoff" && ++cycle.turns > 4) {
      cancel();
      ctx.abort();
      notify("Idle handoff остановлен: превышен лимит служебных ходов; компакт отменён.", "warning");
    }
  });
  pi.on("tool_call", (event, ctx) => {
    if (cycle?.phase !== "handoff") {
      if (event.toolName === "process") processCalls.set(event.toolCallId, { ...event.input });
      return;
    }
    const path = typeof event.input.path === "string" ? resolve(ctx.cwd, event.input.path.replace(/^@/, "")) : undefined;
    if (event.toolName === "read") return;
    if (event.toolName === "write" && path === cycle.path && typeof event.input.content === "string" && event.input.content.trim()) {
      if (!event.input.content.startsWith(cycle.header)) event.input.content = cycle.header + event.input.content;
      cycle.writeCalls.add(event.toolCallId);
      return;
    }
    return { block: true, terminate: true, reason: "Automatic idle handoff permits only read and write to its session-specific handoff file. Do not resume the task." };
  });
  pi.on("tool_execution_end", (event, ctx) => {
    const details = event.result?.details;
    // Keep tracking jobs even while disabled, in case the user enables the timer later.
    if (event.toolName === "bash" && !event.isError && details?.jobId && details.outcome === "running") {
      background.add(details.toolCallId ?? details.jobId);
      clearTimer();
    }
    if (event.toolName === "process") {
      const input = processCalls.get(event.toolCallId);
      processCalls.delete(event.toolCallId);
      for (const info of [details?.process, ...(details?.processes ?? [])]) {
        if (!info?.id) continue;
        if (info.status === "running") {
          if (!finishedProcesses.has(info.id)) processes.set(info.id, info.name);
        } else {
          processes.delete(info.id);
          finishedProcesses.add(info.id);
        }
      }
      // Native wait consumes completion without publishing a separate notification.
      if (!event.isError && details?.success && (input?.action === "kill" || details.wait?.reason === "exited")) {
        for (const [id, name] of processes) {
          if (input?.id === id || typeof input?.id === "string" && name?.toLowerCase() === input.id.toLowerCase()) {
            processes.delete(id);
            finishedProcesses.add(id);
          }
        }
      }
    }
    if (cycle?.phase === "handoff" && event.toolName === "write" && cycle.writeCalls.delete(event.toolCallId) && !event.isError) cycle.written = true;
  });
  pi.on("message_end", (event, ctx) => {
    if (event.message.role === "custom" && event.message.customType === "background_bash_result") {
      const job = event.message.details;
      if (job?.jobId && background.delete(job.toolCallId ?? job.jobId) && !cycle) activity(ctx);
    }
    if (event.message.role === "assistant" && cycle?.phase === "handoff") cycle.stop = event.message.stopReason;
    if (event.message.role === "custom" && event.message.customType === "pi-processes:update" &&
      event.message.details?.processId && event.message.details.status && event.message.details.status !== "running") {
      processes.delete(event.message.details.processId);
      finishedProcesses.add(event.message.details.processId);
      if (!cycle) activity(ctx);
    }
  });
  pi.on("agent_settled", (event, ctx) => {
    context = ctx;
    if (cycle?.phase === "handoff") {
      const run = cycle;
      if (event.aborted || run.cancelled || !run.written || run.stop !== "stop" || !available(ctx)) {
        const reason = event.aborted ? "handoff прерван" : run.cancelled ? "ввод в терминале во время handoff" :
          !run.written ? "не получено успешное завершение write для handoff" : run.stop !== "stop" ?
            `handoff завершился с stopReason=${run.stop ?? "unknown"}` : "сессия больше не простаивает или есть ожидающие операции";
        record(run, "failed", reason);
        cancel();
        notify(`Idle compact отменён: ${reason}.`, "warning");
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        void finishHandoff(run, ctx).catch((error) => {
          cancel();
          notify(`Idle compact отменён: ${error.message}`, "warning");
        });
      }, 0);
      return;
    }
    if (cycle) return;
    cancel();
    if (!event.aborted) arm(ctx);
  });
  pi.on("ui_prompt_start", () => { dialogs++; clearTimer(); });
  pi.on("ui_prompt_end", (_event, ctx) => { dialogs = Math.max(0, dialogs - 1); if (!cycle) arm(ctx); });
  for (const event of ["session_tree", "session_info_changed", "model_select"]) pi.on(event, (_event, ctx) => activity(ctx));
  pi.on("session_before_compact", (event) => {
    clearTimer();
    // Starting the skill must not compact the context before its handoff exists.
    if (cycle?.phase === "handoff" && !cycle.cancelled && event.reason !== "manual") return { cancel: true };
    if (cycle?.phase !== "compact") cancel();
  });
  pi.on("session_compact", (_event, ctx) => { if (!cycle) activity(ctx); });
  const unsubscribers = ["subagent:jobs-changed", "subagent:async-started", "subagent:async-complete"].map((event) =>
    pi.events.on(event, () => { if (context && alive) activity(context); }),
  );
  pi.on("session_shutdown", () => { for (const unsubscribe of unsubscribers) unsubscribe(); });

  function control(args, ctx, toggle) {
    context = ctx;
    const action = args.trim().toLowerCase() || (toggle ? (enabled ? "off" : "on") : "status");
    if (action === "off") {
      enabled = false;
      const writing = cycle?.phase === "handoff";
      cancel();
      if (writing) ctx.abort();
    } else if (action === "on") {
      if (!pi.getCommands().some(c => c.name === "skill:handoff")) {
        notify("Таймер недоступен. Подключи скилл Pocock handoff.", "warning");
        return;
      }
      if (!enabled) {
        enabled = true;
        activity(ctx);
      }
    } else if (action !== "status") {
      notify("/idle- [on|off|status]", "warning");
      return;
    }
    const jobs = processes.size + background.size;
    const state = cycle?.phase ?? (jobs ? `фоновых заданий — ${jobs}` : timer ? "таймер запущен" : "ожидание простоя");
    notify(enabled ? `ON · ${IDLE_MINUTES} мин простоя · /skill:handoff → compact · ${state}` : "OFF · автоматический handoff и сжатие по таймеру выключены");
  }

  pi.registerCommand("idle-", {
    description: "Включить или выключить handoff и сжатие после простоя · on | off | status",
    handler: async (args, ctx) => control(args, ctx, true),
  });
  pi.registerCommand("idle-compact", {
    description: "Состояние таймера /idle- · status | on | off",
    handler: async (args, ctx) => control(args, ctx, false),
  });
}
