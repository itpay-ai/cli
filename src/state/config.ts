import { CLI_VERSION } from "./release_identity.js";
export { CLI_VERSION, API_CONTRACT_REVISION } from "./release_identity.js";
// CLI configuration loader. Fresh Services profiles default to itpay.ai. Checkout
// display-token persistence belongs to the cart session file, protected with
// owner-only permissions. Provider secrets are explicitly out of scope here.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";

import { HttpClient } from "../client/http.js";
import { BackendClient } from "../client/backend.js";
import { declaredAgentType } from "./agent_type.js";
import { DeviceAuthority } from "./device_authority.js";
import { OperationJournal } from "./operation_journal.js";
import { authStatePath } from "./auth_storage.js";

export interface CLIConfig {
  baseURL: string;
  environment: "production" | "development";
  bearerToken?: string;
  agentType?: string;
  checkoutCurrency: string;
  idempotencyKey: string;
  operationJournal?: OperationJournal;
  // IDE image attach contract — defaults to true. Disabled with
  // ITPAY_IDE_IMAGE_ATTACH=0 when the runner has a read-only filesystem
  // or strict scratch-dir policy. When disabled every render path still
  // surfaces a `status:"disabled"` attach so agents see the opt-out
  // instead of wondering why no image appeared.
  ideImageAttach: boolean;
  // Optional override of the canonical IDE image directory.
  ideImageDirOverride?: string;
}

export const PRODUCTION_ORIGIN = "https://itpay.ai";
export const DEFAULT_BASE_URL = PRODUCTION_ORIGIN;
export const LEGACY_PRODUCTION_BASE_URL = "https://app.itpay.ai";
export const DEV_BASE_URL = "https://dev.itpay.ai";
export const SANDBOX_BASE_URL = "https://sandbox.itpay.ai";
export const TEST_BASE_URL = "https://app-test.itpay.ai";
export const OFFICIAL_BACKEND_URLS = [DEFAULT_BASE_URL, LEGACY_PRODUCTION_BASE_URL, SANDBOX_BASE_URL, DEV_BASE_URL, TEST_BASE_URL] as const;


const CART_SESSION_DEFAULT_DIR = ".itpay-v3";
const CART_SESSION_FILENAME = "cart.json";
const OPERATION_JOURNAL_FILENAME = "operations.json";
const TASK_JOURNAL_FILENAME = "tasks.json";
const APEX_SERVICES_DIR = "services-itpay.ai";

export type CLIDistribution = "npm" | "openclaw-skill-bundle" | "kimi-plugin-bundle";

export function cliDistribution(env: NodeJS.ProcessEnv = process.env): CLIDistribution {
  if (env.ITPAY_DISTRIBUTION === "openclaw-skill-bundle") return "openclaw-skill-bundle";
  if (env.ITPAY_DISTRIBUTION === "kimi-plugin-bundle") return "kimi-plugin-bundle";
  return "npm";
}

export class BackendOverrideError extends Error {
  readonly code = "backend_override_forbidden";

  constructor(message = `ITPAY_BACKEND_URL only supports ${OFFICIAL_BACKEND_URLS.join(", ")}`) {
    super(message);
    this.name = "BackendOverrideError";
  }
}

export function resolveBackendURL(env: NodeJS.ProcessEnv = process.env): string {
  const requested = env.ITPAY_BACKEND_URL?.trim();
  if (!requested) return hasLegacyServicesState(env) ? LEGACY_PRODUCTION_BASE_URL : DEFAULT_BASE_URL;
  const official = OFFICIAL_BACKEND_URLS.find(origin => requested === origin || requested === `${origin}/`);
  if (official === DEFAULT_BASE_URL && (env.ITPAY_CART_SESSION_PATH || env.ITPAY_TASK_JOURNAL_PATH)) {
    throw new BackendOverrideError("Use ITPAY_STATE_DIR without custom cart/task paths for https://itpay.ai. Keep the original Backend for existing tasks.");
  }
  if (official) return official;
  if (env.ITPAY_CLI_DEV === "1" && /^http:\/\/(localhost|127\.0\.0\.1):\d+\/?$/.test(requested)) return requested.replace(/\/$/, "");
  throw new BackendOverrideError();
}

export function qualifyBackendCommand(command: string, env: NodeJS.ProcessEnv = process.env): string {
  const requested = env.ITPAY_BACKEND_URL?.trim();
  if (!requested) return command;
  const target = resolveBackendURL(env);
  if (!command.startsWith("itpay ") || command.startsWith(`ITPAY_BACKEND_URL=${target} `)) return command;
  return `ITPAY_BACKEND_URL=${target} ${command}`;
}

function stateFilename(filename: string, baseURL: string): string {
  if (isProductionBackend(baseURL)) return filename;
  const suffix = baseURL === SANDBOX_BASE_URL ? "sandbox" : baseURL === DEV_BASE_URL ? "dev" : `local-${createHash("sha256").update(baseURL).digest("hex").slice(0, 16)}`;
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? `${filename}.${suffix}` : `${filename.slice(0, dot)}.${suffix}${filename.slice(dot)}`;
}

function backendKey(baseURL: string): string {
  return createHash("sha256").update(baseURL).digest("hex").slice(0, 16);
}

export function agentRoot(type: string, env: NodeJS.ProcessEnv = process.env, baseURL = resolveBackendURL(env)): string {
  return resolve(env.ITPAY_AGENT_HOME ?? resolve(env.HOME || homedir(), ".local/share/itpay/agents"), backendKey(baseURL), type);
}

export function stateDir(env: NodeJS.ProcessEnv = process.env, baseURL = resolveBackendURL(env)): string {
  const type = declaredAgentType(env);
  const canonical = type && resolve(agentRoot(type, env, baseURL), "services");
  const shared = resolve(env.HOME || homedir(), CART_SESSION_DEFAULT_DIR);
  if (baseURL === PRODUCTION_ORIGIN) {
    const root = env.ITPAY_STATE_DIR ? resolve(env.ITPAY_STATE_DIR) : canonical || shared;
    // Continuations pass the effective directory back as ITPAY_STATE_DIR.
    return root === canonical || basename(root) === APEX_SERVICES_DIR ? root : resolve(root, APEX_SERVICES_DIR);
  }
  if (env.ITPAY_STATE_DIR) return resolve(env.ITPAY_STATE_DIR);
  const useCanonical = env.ITPAY_AGENT_HOME || !existsSync(shared) ||
    readdirSync(shared).every(name => name === "shown" || name === APEX_SERVICES_DIR);
  return canonical && useCanonical ? canonical : shared;
}

function isProductionBackend(baseURL: string): boolean {
  return baseURL === PRODUCTION_ORIGIN || baseURL === LEGACY_PRODUCTION_BASE_URL;
}

function hasLegacyServicesState(env: NodeJS.ProcessEnv): boolean {
  if (env.ITPAY_CART_SESSION_PATH || env.ITPAY_TASK_JOURNAL_PATH || env.ITPAY_BEARER_TOKEN || env.ITPAY_IDEMPOTENCY_KEY) return true;
  const legacy = LEGACY_PRODUCTION_BASE_URL;
  const dir = stateDir(env, legacy);
  if (env.ITPAY_STATE_DIR && dir === stateDir(env, PRODUCTION_ORIGIN)) return false;
  const type = declaredAgentType(env);
  const rootEntries = ["device", "connection.json", "task.json", `connections/${backendKey(legacy)}`,
    CART_SESSION_FILENAME, TASK_JOURNAL_FILENAME, `${TASK_JOURNAL_FILENAME}.d`, OPERATION_JOURNAL_FILENAME, `${OPERATION_JOURNAL_FILENAME}.d`];
  const legacyPaths = rootEntries.map(name => resolve(dir, name))
    .concat(["agent-login", "seller"].map(purpose => authStatePath(legacy, env, purpose)));
  if (type) legacyPaths.push(agentRoot(type, env, legacy));
  return legacyPaths.some(path => {
    try { lstatSync(path); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  });
}

export function cartSessionPath(env: NodeJS.ProcessEnv = process.env): string {
  const baseURL = resolveBackendURL(env);
  if (env.ITPAY_CART_SESSION_PATH) {
    return resolve(env.ITPAY_CART_SESSION_PATH);
  }
  const dir = stateDir(env, baseURL);
  mkdirSync(dir, { recursive: true });
  return resolve(dir, stateFilename(CART_SESSION_FILENAME, baseURL));
}

// Task journal (AUTH04): paused Service Executions per backend, so a login
// completion can resume the SAME task instead of guessing from the latest order.
export function taskJournalPath(env: NodeJS.ProcessEnv = process.env): string {
  const baseURL = resolveBackendURL(env);
  if (env.ITPAY_TASK_JOURNAL_PATH) {
    return resolve(env.ITPAY_TASK_JOURNAL_PATH);
  }
  const dir = stateDir(env, baseURL);
  mkdirSync(dir, { recursive: true });
  return resolve(dir, stateFilename(TASK_JOURNAL_FILENAME, baseURL));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CLIConfig {
  const baseURL = resolveBackendURL(env);
  const bearerToken = env.ITPAY_BEARER_TOKEN || undefined;
  const agentType = declaredAgentType(env);
  const checkoutCurrency = env.ITPAY_CURRENCY || "CNY";
  const idempotencyKey = env.ITPAY_IDEMPOTENCY_KEY || `cli_${shortRandom()}`;
  const ideImageAttach = env.ITPAY_IDE_IMAGE_ATTACH !== "0";
  const ideImageDirOverride = env.ITPAY_IDE_IMAGE_DIR_OVERRIDE;
  return {
    baseURL,
    environment: isProductionBackend(baseURL) ? "production" : "development",
    ...(agentType ? { agentType } : {}),
    checkoutCurrency,
    idempotencyKey,
    ...(!env.ITPAY_IDEMPOTENCY_KEY ? { operationJournal: new OperationJournal(resolve(stateDir(env, baseURL), stateFilename(OPERATION_JOURNAL_FILENAME, baseURL))) } : {}),
    ideImageAttach,
    ...(ideImageDirOverride ? { ideImageDirOverride } : {}),
    ...(bearerToken ? { bearerToken } : {}),
  };
}

export function operationID(config: CLIConfig, operationKey: string): Promise<string> {
  if (config.operationJournal) return config.operationJournal.getOrCreate(operationKey);
  return Promise.resolve(config.idempotencyKey);
}

export function newBackendClient(config: CLIConfig): BackendClient {
  const authority = new DeviceAuthority({
    baseURL: config.baseURL,
    ...(config.agentType ? { requestedAgentType: config.agentType } : {}),
    compatibilityHeaders: {
      "X-ItPay-CLI-Version": CLI_VERSION,
    },
  });
  const http = new HttpClient({
    baseURL: config.baseURL,
    defaultHeaders: {
      "X-ItPay-CLI-Version": CLI_VERSION,
    },
    requestAuthorizer: (input) => {
      return authority.authorizationHeaders(input);
    },
    recoverAuthorization: options => authority.recoverAuthorization(options),
  });
  return new BackendClient(http);
}

function shortRandom(): string {
  return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
}
