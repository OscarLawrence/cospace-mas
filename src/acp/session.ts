import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ActiveSession,
  type McpServer,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionId,
  type SessionUpdate,
  type StopReason,
  type Stream,
} from "@agentclientprotocol/sdk";
import { resolve } from "node:path";
import type { AgentCommand, AgentPreset } from "./agents.ts";

type OnUpdate = (update: SessionUpdate) => void;
export class ModelSelectionError extends Error {}

/** Bound even a request whose transport never answers or closes. */
export async function untilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([promise, run()]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
type ReconnectedSession = {
  sessionId: SessionId;
  runPrompt: (prompt: string, onUpdate: OnUpdate) => Promise<StopReason>;
};
export type AgentSession = ActiveSession | ReconnectedSession;
export type SessionOptions = {
  env?: Record<string, string | undefined>;
  args?: string[];
  mcpServers?: McpServer[];
  modeId?: string;
  modelId?: string;
  harness?: AgentPreset;
  allowToolCall?: (toolCall: RequestPermissionRequest['toolCall']) => boolean;
  systemPrompt?: string;
  sessionMeta?: Record<string, unknown>;
};

export function agentEnvironment(overrides?: SessionOptions['env']) {
  const env = { ...process.env, ...overrides };
  delete env.MAS_TASK_URL;
  delete env.MAS_TASK_TOKEN;
  delete env.MAS_TASK_AGENT_TOKEN;
  delete env.MAS_TASK_BRIDGE;
  return env;
}

/** Own the stdio transport and child process for the duration of a session. */
export async function withAgentSession<T>(
  [executable, ...args]: AgentCommand,
  signal: AbortSignal,
  run: (session: AgentSession) => Promise<T>,
  cwd = process.cwd(),
  sessionId?: SessionId,
  options: SessionOptions = {},
): Promise<T> {
  signal.throwIfAborted();
  const binary = Bun.which(executable);
  if (!binary) throw new Error(`Executable not found: ${executable}`);

  cwd = resolve(cwd);
  const agent = Bun.spawn([binary, ...args, ...(options.args ?? [])], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: agentEnvironment(options.env),
  });

  try {
    const stdin = new WritableStream<Uint8Array>({
      async write(bytes) {
        agent.stdin.write(bytes);
        await agent.stdin.flush();
      },
    });
    // Don't let ACP close the child's stdout pipe before we terminate the child.
    const stdout = agent.stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
      preventCancel: true,
    });

    return await untilAborted(signal, () => withAcpSession(ndJsonStream(stdin, stdout), cwd, (session) => {
      signal.throwIfAborted();
      return run(session);
    }, sessionId, options));
  } finally {
    agent.kill();
    const force = setTimeout(() => agent.kill('SIGKILL'), 500);
    await agent.exited;
    clearTimeout(force);
  }
}

/** Negotiate ACP and open or reconnect to a session over an existing transport. */
async function withAcpSession<T>(
  stream: Stream,
  cwd: string,
  run: (session: AgentSession) => Promise<T>,
  sessionId: SessionId | undefined,
  { mcpServers = [], modeId, modelId, harness, allowToolCall, systemPrompt, sessionMeta }: SessionOptions,
): Promise<T> {
  let onPromptUpdate: OnUpdate | undefined;
  // Register client-side handlers here. Advertise capabilities only when implemented.
  const app = client({ name: "cospace-mas" })
    .onRequest(methods.client.session.requestPermission, ({ params }): RequestPermissionResponse => {
      if (allowToolCall?.(params.toolCall)) {
        const option =
          params.options.find(({ kind }) => kind === "allow_once") ??
          params.options.find(({ kind }) => kind === "allow_always");
        if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    });
  if (sessionId !== undefined) {
    app.onNotification(methods.client.session.update, ({ params: notification }) => {
      // Only forward updates during a prompt, not the history replay from session/load.
      if (notification.sessionId === sessionId) onPromptUpdate?.(notification.update);
    });
  }

  return app.connectWith(stream, async (connection) => {
    const { protocolVersion, agentCapabilities } = await connection.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    // Accept numeric protocol versions (e.g., Kilo returns 1) in addition to the SDK string.
    const normalizedProtocolVersion = typeof protocolVersion === 'number' ? protocolVersion : PROTOCOL_VERSION;
    if (normalizedProtocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unsupported ACP protocol version: ${protocolVersion}`);
    }

    const caps = agentCapabilities?.sessionCapabilities ?? {};
    const supportsSetMode = 'setMode' in caps;
    const supportsSetConfigOption = 'setConfigOption' in caps;
    const requiresExplicitCapability = harness?.name === 'Kilo' || harness?.name === 'Antigravity';

    const configureSession = async (sessionId: SessionId) => {
      if (modeId && (supportsSetMode || !requiresExplicitCapability)) {
        try {
          await connection.request(methods.agent.session.setMode, { sessionId, modeId });
        } catch {
          if (supportsSetMode) throw new Error(`Failed to set mode ${modeId}`);
        }
      }
      if (modelId && (supportsSetConfigOption || !requiresExplicitCapability)) {
        try {
          await connection.request(methods.agent.session.setConfigOption, { sessionId, configId: 'model', value: modelId });
        } catch (cause) {
          if (supportsSetConfigOption) {
            throw new ModelSelectionError(`Could not select model ${modelId}`, { cause });
          }
        }
      }
    };
    const sessionExtras = {
      ...(caps.systemPrompt != null && systemPrompt ? {
        systemPrompt: { mode: 'append' as const, content: [{ type: 'text' as const, text: systemPrompt }] },
      } : {}),
      ...(sessionMeta ? { _meta: sessionMeta } : {}),
    };
    if (sessionId === undefined) {
      return connection.buildSession({ cwd, mcpServers, ...sessionExtras }).withSession(async (session) => {
        await configureSession(session.sessionId);
        return run(session);
      });
    }

    const request = { sessionId, cwd, mcpServers, ...sessionExtras };
    if (agentCapabilities?.sessionCapabilities?.resume != null) {
      await connection.request(methods.agent.session.resume, request);
    } else if (agentCapabilities?.loadSession) {
      await connection.request(methods.agent.session.load, request);
    } else {
      throw new Error("This ACP agent does not support reconnecting to saved sessions");
    }
    await configureSession(sessionId);

    // The SDK's ActiveSession builder only supports session/new.
    return run({
      sessionId,
      async runPrompt(prompt, onUpdate) {
        onPromptUpdate = onUpdate;
        try {
          const { stopReason } = await connection.request(methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: prompt }],
          });
          return stopReason;
        } finally {
          onPromptUpdate = undefined;
        }
      },
    });
  });
}

/** Forward raw updates so callers can decide which events to show and how. */
export async function runPrompt(
  session: AgentSession,
  prompt: string,
  onUpdate: OnUpdate,
): Promise<StopReason> {
  if ("runPrompt" in session) return session.runPrompt(prompt, onUpdate);

  // Start the request without waiting: nextUpdate() streams events, then reports
  // the stop reason or throws the request error.
  void session.prompt(prompt);
  while (true) {
    const message = await session.nextUpdate();
    if (message.kind === "stop") return message.stopReason;
    onUpdate(message.notification.update);
  }
}
