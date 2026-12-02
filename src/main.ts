import {prepareAgentConnection,servicesConnectionRoot} from "./state/agent_connection.js";
import {firstConnection} from './commands/first_connection.js';
import { registerAgentCommand } from "./commands/agent.js";
import { prepareHubInstallation, shellQuote } from "./state/hub_installation.js";
import { registerAPICommands } from "./commands/api_commands.js";
import { AgentTypeRequiredError } from "./state/agent_type.js";
import {runServicesPurchase} from "./commands/services/purchase.js";
import {runAftercareList,runAftercareCreate,runAftercareGet,runAftercareRespond} from "./commands/aftercare.js";
import { agentAuth } from "./state/account_auth.js";
import { readFileSync as readWorkflowInputFile, statSync as statWorkflowInputFile } from "node:fs";
import { runServicesRun } from "./commands/services.js";
// V3 CLI entrypoint. Each command maps 1:1 to a route family in
// services/backend/internal/httpapi/handlers/*.go. Commands only
// orchestrate; HTTP and rendering live in src/client and src/render.

import { Command } from "commander";
import { stateDir, BackendOverrideError, CLI_VERSION, loadConfig, cartSessionPath, newBackendClient } from "./state/config.js";
import { DeviceAuthority, DeviceAuthorizationError, DeviceStateError } from "./state/device_authority.js";
import { CartSession } from "./state/cart_session.js";
import { defaultHostForAgentType, normalizeHost, validateContext, type ClientHost } from "./state/client_context.js";
import { HttpError } from "./client/http.js";
import { HttpTransportError } from "./client/transport.js";
import { runSetup, validateSetup } from "./commands/setup.js";
import { runReadyz } from "./commands/readyz.js";
import { runBuy } from "./commands/buy.js";
import { runCatalogList } from "./commands/catalog.js";
import { requirePlatformCompatibility, compatibilityRecommendation, latestCLIStatus } from "./commands/compatibility.js";
import { runCheckoutPresentation } from "./commands/checkout.js";
import { runPay } from "./commands/pay.js";
import { runOrder } from "./commands/order.js";
import { runListOrders } from "./commands/orders.js";
import { runFeedbackSubmit } from "./commands/feedback.js";
import { runCancelRefund, runGetRefund, runListRefunds, runRefund, runWatchRefund } from "./commands/refund.js";
import {
  runCartAdd,
  runCartAddQuoteServer,
  runCartAddServer,
  runCartAbandonServer,
  runCartClear,
  runCartNext,
  runCartRemove,
  runCartRemoveServer,
  runCartShow,
  runCartShowServer,
} from "./commands/cart.js";
import { CommandContractError, errorRecoveryActions, printErrorRecovery, writeCommandEnvelope, type CommandAction } from "./commands/guidance.js";
import { runDocsList, runDocsShow, runDocsSearch } from "./commands/docs.js";
import { INSTALL_AGENT_TYPES, runInstall } from "./commands/install.js";
import { runSkillShow } from "./commands/skill.js";
import { runNext } from "./commands/next.js";
import { runVaultAccess, runVaultList, runVaultRead } from "./commands/vault.js";
import {
  collectOption,
  parseKeyValueList,
  runServicesAction,
  runServicesCheckout,
  runServicesEvents,
  runServicesGet,
  runServicesInvoke,
  runServicesList,
  runServicesNext,
  runServicesPage,
  runServicesReadResult,
  runServicesQuote,
  runServicesStart,
} from "./commands/services.js";

const program = new Command();
program
  .name("itpay")
  .description("ItPay CLI — Services, API Hub, orders, and human-authorized content")
  .option("--agent-type <type>", `agent runtime type used for device enrollment and client-specific guidance (${INSTALL_AGENT_TYPES.join(", ")})`)
  .version(CLI_VERSION)
  .addHelpText("after", `
Agent quick start:
  1. Use one official package in the host's permitted persistent npm location.
  2. Run: itpay agent --surface api|services --task @<private-task-file> --json
  3. Read the same-package Services or API Skill for the requested outcome.
  Keep the existing launcher, actual Agent Type and state directory across sessions.
  The agent entry prepares only the requested path and saves the task before connecting.

Common human intents:
  API or structured data     skill show itpay-api --json → api categories
  Service handling/delivery    skill show itpay --json → catalog list
  Previously purchased item vault list
  Purchase history           orders
  Delivery or refund problem resume the known Order or Refund
  Review a completed service feedback submit

New tasks: prefer the official pinned CLI only when this host permits and can
execute it; otherwise use the corresponding hosted Services or Hub MCP. A cloud
host is not required to install software. Route by deliverable, not "query".
Accepted, payment-pending or unknown tasks keep their original identity, entry
and request/run/order; never switch entries to resubmit.

The Agent runs commands. Ask the human only to choose, authorize, pay, provide
required contact details, or confirm a refund. Never expose commands or internal IDs.
`);

program.command("update-check")
  .description("Compare the installed CLI with the npm latest channel")
  .option("--json", "print machine-readable output")
  .action(async (options) => {
    const status = await latestCLIStatus(CLI_VERSION);
    console.log(options.json ? JSON.stringify(status) : status.update_available
      ? `Installed ${status.installed}; latest ${status.latest}. Run npm install -g @itpay/cli@latest`
      : `Already on latest (${status.latest}).`);
  });

function withHost(value: string | undefined, agentType?: string, target?: string): ClientHost {
  if (!value && agentType?.trim().toLowerCase() === "openclaw") {
    throw new CommandContractError(
      "host_required",
      "OpenClaw requires an explicit --host entry",
      "从当前可信 OpenClaw 会话上下文传入 --host；IM 入口同时传 --target。本次未创建或修改资源。",
      [],
    );
  }
  const host = normalizeHost(value ?? defaultHostForAgentType(agentType));
  if (!host) {
    throw new CommandContractError(
      "invalid_host",
      `invalid --host "${value ?? ""}". Supported: terminal, codex, claude-code, telegram, discord, whatsapp, feishu, lark, plain-chat`,
      "传入受支持的展示 Host；本次未创建或修改资源。",
      [],
    );
  }
  const contextError = agentType?.trim().toLowerCase() === "openclaw" ? validateContext(host, target) : undefined;
  if (contextError) {
    throw new CommandContractError(
      contextError.code,
      contextError.message,
      "从当前可信会话上下文补齐 --target；本次未创建或修改资源。",
      [],
    );
  }
  return host;
}

function parseRequiredContactFields(value: string | undefined): Array<"email" | "phone"> | undefined {
  if (!value) {
    return undefined;
  }
  const values = value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const invalid = values.filter((item) => item !== "email" && item !== "phone");
  if (invalid.length > 0) {
    throw new CommandContractError(
      "contact_field_invalid",
      `unsupported required contact fields: ${invalid.join(", ")}`,
      "--require-contact 只接受 email、phone 或二者组合。",
      [{ command: "itpay buy --help", reason: "查看 contact 参数" }],
    );
  }
  const parsed = values.filter((item): item is "email" | "phone" => item === "email" || item === "phone");
  return parsed.length > 0 ? parsed : undefined;
}

function positiveInteger(value: unknown, name: string): number {
  const text = String(value ?? "");
  if (!/^[1-9]\d*$/.test(text)) {
    throw new CommandContractError(
      "buy_parameter_invalid",
      `${name} must be a positive integer`,
      `${name} 必须是正整数；本次未创建或修改 Cart/Checkout。`,
      [{ command: "itpay buy --help", reason: "查看参数格式" }],
    );
  }
  return Number(text);
}

function resolveCheckoutPresentationArgs(input: {
  requestedCheckoutID?: string;
  requestedDisplayToken?: string;
  savedCheckoutID?: string;
  savedDisplayToken?: string;
}): { checkoutID: string; displayToken: string } {
  if (input.requestedCheckoutID && input.requestedDisplayToken) {
    return { checkoutID: input.requestedCheckoutID, displayToken: input.requestedDisplayToken };
  }
  if (input.requestedCheckoutID && !input.requestedDisplayToken) {
    if (input.savedCheckoutID === input.requestedCheckoutID && input.savedDisplayToken) {
      return { checkoutID: input.requestedCheckoutID, displayToken: input.savedDisplayToken };
    }
    const savedHint = input.savedCheckoutID ? ` Saved checkout is ${input.savedCheckoutID}.` : "";
    throw new Error(
      `display token is required for checkout ${input.requestedCheckoutID}.${savedHint} ` +
        "Pass --token for that checkout or run `itpay checkout` without --id to use the saved checkout.",
    );
  }
  if (input.requestedDisplayToken) {
    if (input.savedCheckoutID) {
      return { checkoutID: input.savedCheckoutID, displayToken: input.requestedDisplayToken };
    }
    throw new Error("checkout id is required when --token is provided and no saved checkout exists");
  }
  if (input.savedCheckoutID && input.savedDisplayToken) {
    return { checkoutID: input.savedCheckoutID, displayToken: input.savedDisplayToken };
  }
  throw new Error("checkout id and display token are required; pass --id/--token or create a checkout first");
}

function reportCLIError(
  error: unknown,
  contract?: { jsonOutput?: boolean; code: string; instruction: string; recovery?: CommandAction[]; initialization?: boolean },
): void {
  const commandError = error instanceof CommandContractError ? error : error instanceof AgentTypeRequiredError
    ? new CommandContractError(error.code, error.message,
      "本次没有发送授权请求。Agent沿用实际宿主类型补齐 --agent-type 或 ITPAY_AGENT_TYPE，保留原Backend和私有状态目录；不要让用户猜技术参数、换身份或新建授权。", [], undefined,
      { failure_stage: "local_agent_declaration", request_sent: false,
        input_template: { executable: false, required_field: "agent_type", source: "actual_host", preserve: ["Backend", "ITPAY_STATE_DIR", "device_identity"] } }) : undefined;
  const backendOverrideError = error instanceof BackendOverrideError ? error : undefined;
  const deviceError = error instanceof DeviceAuthorizationError ? error : undefined;
  const stateError = error instanceof DeviceStateError ? error : undefined;
  const transportError = error instanceof HttpTransportError ? error : undefined;
  const httpRecovery = errorRecoveryActions(error).map((action) => ({
    command: action.command,
    reason: action.reason ?? action.label,
  }));
  const identityRecovery = error instanceof HttpError &&
    (error.code === "agent_identity_required" || error.code === "agent_device_session_required");
  const incompatible = error instanceof HttpError && error.code === "client_upgrade_required";
  const environmentPending = error instanceof HttpError && error.code === "client_compatibility_headers_required";
  const backendInternal = error instanceof HttpError && error.status === 500 && error.code === "internal_error";
  const providerConnectionUnavailable = error instanceof HttpError && error.code === "provider_connection_unavailable";
  const providerTemporary = error instanceof HttpError && error.code === "provider_temporarily_unavailable";
  const providerRejected = error instanceof HttpError && error.code === "provider_rejected";
  const providerInputRejected = error instanceof HttpError && error.code === "provider_input_rejected";
  const providerContractMismatch = error instanceof HttpError && error.code === "provider_contract_mismatch";
  const capabilityInputInvalid = error instanceof HttpError && error.code === "capability_input_invalid";
  const deviceKeyResettable = Boolean(deviceError && (
    deviceError.code === "agent_device_key_rotated" ||
    deviceError.code === "agent_device_key_conflict"
  ));
  const deviceRecovery: CommandAction[] = deviceError ? [
    {
      command: "itpay skill show itpay --json",
      reason: "读取 ItPay 身份边界；该错误需要用户或运营恢复 Backend 登记，不能通过换类型或删除本地身份绕过",
    },

  ] : [];
  const stateRecovery: CommandAction[] = [];
  const authorizationInstruction = stateError
    ? `本地设备状态操作未完成：${stateError.operation}（${stateError.causeCode}，来源 ${stateError.source}）。保持原身份和已有授权；按该操作和宿主返回核对现场。权限错误才检查读写权限；未知操作结果先核对现场，不盲目重试，不删除身份或绕过宿主保护。`
    : error instanceof HttpError && error.code === "agent_device_session_required"
    ? "CLI 已自动续期并重试同一请求一次，仍被拒绝；停止重试，不要切换 Agent Type 或旋转身份。"
    : deviceError?.code === "agent_device_revoked"
      ? "Backend 已撤销当前 Device 登记；CLI 没有自动创建替代身份。停止重试并请用户或运营恢复登记。"
      : deviceError?.enrollmentFailed && deviceError.status === 500
        ? "服务端未能完成设备登记；保持原密钥和Agent Type，说明系统故障，待服务端恢复后继续原任务。不要重置身份。"
        : deviceKeyResettable
          ? "服务端拒绝当前设备私钥登记（轮换或冲突）。停止并保留原身份；此版本暂不支持设备密钥重置，不删除私钥或安装旧版本绕过。"
          : deviceError
            ? "Device 身份验证失败；停止重试，不要切换 Agent Type、删除状态或旋转私钥。"
            : undefined;
  if (contract || commandError || backendOverrideError || stateError) {
    writeCommandEnvelope({
      status: "error",
      error: {
        code: environmentPending ? "environment_upgrade_pending" : incompatible ? "backend_contract_incompatible" : backendOverrideError?.code ?? commandError?.code ?? (error instanceof HttpError ? error.code : transportError?.code ?? stateError?.code ?? deviceError?.code ?? contract?.code ?? "command_failed"),
        message: error instanceof Error ? error.message : String(error),
      },
      ...(stateError ? { result: { failure_stage: "local_device_state", operation: stateError.operation, cause_code: stateError.causeCode, source: stateError.source, ...(stateError.canonicalKeyPublished !== undefined ? {canonical_key_published: stateError.canonicalKeyPublished} : {}) } } : commandError?.result ? {result: commandError.result} : incompatible && error instanceof HttpError ? {
        result: {
          ...error.executionContext,
          current_cli_version: CLI_VERSION,
          minimum_cli: error.payload?.minimum_cli ?? null,
          recommended_cli: error.payload?.recommended_cli ?? null,
        },
      } : transportError ? {
        result: {
          attempts: transportError.attempts,
          automatic_retry_performed: transportError.attempts > 1,
          network_diagnostics: transportError.diagnostics,
        },
      } : error instanceof HttpError && (error.payload?.service_execution_id || error.executionContext) ? {
        result: {
          ...(error.payload?.service_execution_id ? {service_execution_id:error.payload.service_execution_id} : {}),
          ...error.executionContext,
          ...(typeof error.payload?.provider_called === "boolean" ? {provider_called:error.payload.provider_called} : {}),
          ...(error.payload?.effective_quota ? {
            quota: {
              remaining: error.payload.effective_quota.remaining,
              limit: error.payload.effective_quota.limit,
            },
          } : {}),
        },
      } : {}),
      instruction: environmentPending
        ? "此环境尚未升级，请使用 dev 入口：https://dev.itpay.ai/agent。保留原身份与请求；不要自动切换环境或重发原请求。"
        : incompatible
        ? "当前 CLI 低于最低版本或被明确封禁；按原安装方式更新官方建议版本，保留原 profile、身份与请求，不要猜版本或重发原请求。"
		: backendInternal
			? "告诉用户 ItPay 当前暂时无法完成这项服务并停止。不要转述内部错误、重试、修改身份、创建替代服务或进入任何付费路径。"
		: providerConnectionUnavailable
			? "告诉用户本次查询没有发送到数据来源，免费额度已保留，然后停止。不要转述技术错误、自动重试或进入付费路径；只有服务恢复且用户明确要求重新查询后才能开始新的查询。"
		: providerTemporary
			? "告诉用户数据服务暂时不可用，并按 result.quota 说明额度是否保留，然后停止。不要转述技术错误、自动重试或创建新查询；只有用户之后明确提出新请求才可重新开始。"
		: providerInputRejected
			? "告诉用户数据来源明确表示当前输入无效，并按 result.quota 说明额度状态，然后停止。不要转述内部错误、自行修改输入、重试或创建新查询；只有用户明确提供新输入后才能重新查询。"
		: providerContractMismatch
			? "告诉用户平台暂时无法正确解释数据来源的响应，这不是用户输入问题，并按 result.quota 说明额度状态。立即停止，不要修改输入、重试、创建新查询或进入付费路径。"
		: providerRejected
			? "告诉用户数据来源没有接受本次请求，但没有说明是输入错误，并按 result.quota 说明额度状态，然后停止。不要转述内部错误、修改输入、重试或创建新查询。"
		: capabilityInputInvalid
			? "Agent按当前合同模板修正字段和JSON层级，保留用户原始需求，继续同一次服务。不要让用户修技术输入，只有真实业务歧义才询问。"
		: transportError
          ? contract?.initialization
            ? "本轮初始化检查未完成；CLI 已结束有限的网络尝试，尚未确认后端或设备就绪。结束本轮，网络恢复后可重新检查；不要继续登录或业务操作。"
            : transportError.attempts > 1
            ? "临时网络故障；CLI 已仅对可安全重放的操作完成有限自动重试，但仍未获得完整响应。按 recovery 查询同一资源的权威状态；不要创建替代 Checkout、Execution、Payment 或 Refund。"
            : "网络在完整响应前中断；当前写操作没有安全重放合同，因此 CLI 未自动重试。按 recovery 查询权威状态；不要原样重放或创建替代 Checkout、Execution、Payment 或 Refund。"
		: backendOverrideError
			? "移除 ITPAY_BACKEND_URL 使用正式环境，或按当前测试目标准确设置为 https://sandbox.itpay.ai 或 https://dev.itpay.ai。不要通过切换环境规避当前错误。"
		: commandError?.instruction ?? authorizationInstruction ?? contract?.instruction ?? "检查命令参数后重试。",
      next: null,
    ...(commandError?.interaction ? { interaction: commandError.interaction } : {}),
      recovery: environmentPending || incompatible || (transportError && contract?.initialization)
        ? []
        : backendInternal || providerConnectionUnavailable || providerTemporary || providerInputRejected || providerContractMismatch || providerRejected || capabilityInputInvalid
          ? []
          : backendOverrideError ? [] : commandError?.recovery ?? (stateError ? stateRecovery : deviceError ? deviceRecovery : identityRecovery ? httpRecovery : contract?.recovery ?? []),
    }, {
      ...(contract?.jsonOutput !== undefined ? { jsonOutput: contract.jsonOutput } : backendOverrideError || stateError ? { jsonOutput: process.argv.includes("--json") } : {}),
      output: (text) => { process.stdout.write(text); },
    });
    process.exitCode = 1;
    return;
  }
  if (error instanceof HttpError) {
    process.stderr.write(`[${error.status}] ${error.code}: ${error.message}\n`);
    printErrorRecovery(error, (text) => process.stderr.write(text));
    process.exitCode = 1;
    return;
  }
  if (error instanceof HttpTransportError) {
    process.stderr.write(`[${error.code}] ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (error instanceof Error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  throw error;
}

function docsErrorFallback(jsonOutput: boolean): {
  jsonOutput: boolean;
  code: string;
  instruction: string;
  recovery: CommandAction[];
} {
  return {
    jsonOutput,
    code: "docs_unavailable",
    instruction: "内置文档缺失或损坏；通过当前分发方式恢复同版本 CLI 后重试。",
    recovery: [],
  };
}



program
  .command("readyz")
  .description("Probe the selected Backend readiness endpoint")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runReadyz(backend, {
        jsonOutput: Boolean(options.json), backendURL: config.baseURL, environment: config.environment,
        ...(config.agentType ? { agentType: config.agentType } : {}),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "backend_unavailable",
        initialization: true,
        instruction: `当前官方 Backend ${config.baseURL} 不可用；恢复前不要继续下单，也不要切换环境。`,
        recovery: [],
      });
    }
  });

program.command("setup")
  .description("Prepare this Agent; its first connection uses one unified confirmation page")
  .addHelpText("after","\nExample: itpay setup --api-prefix /absolute/host/profile --json\nsetup_ready/api_setup_ready means prepared, not connected. Follow its original unified-connection next action.\n")
  .option("--api-prefix <directory>", "prepare the API installation in an absolute host directory")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    try {
      if (options.apiPrefix) {
        const installation = prepareHubInstallation(String(options.apiPrefix));
        writeCommandEnvelope({ status: "api_setup_ready", result: installation,
          instruction: "使用此安装的 API 启动器进入统一确认页；主项加默认可取消副项。展示链接后按原 next 等待，无需本人回复“好了”。", next: { command: `${shellQuote(installation.launcher)} api connect${options.json ? " --json" : ""}`, reason: "在原安装打开统一确认页并等待" }, recovery: [] }, { jsonOutput: Boolean(options.json) });
        return;
      }
      const config = loadConfig();
      const skillPath = validateSetup(config.agentType);
      prepareAgentConnection(servicesConnectionRoot(stateDir(),config.baseURL,config.agentType),config.baseURL,config.agentType!,{surface:"services",services_directory:stateDir()});
      await runSetup(newBackendClient(config), config, skillPath, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, { jsonOutput: Boolean(options.json), code: "setup_failed", initialization: true,
        instruction: "准备未完成；保留现有身份，按返回的具体原因处理。", recovery: [] });
    }
  });

const authCmd = program.command("auth").description("Log in and bind this enrolled Agent to your ItPay account");
for (const action of ["login", "status"] as const) {
  authCmd.command(action).addHelpText("after",action==="login"?"\nExample: itpay auth login --json\nPending: show the original unified link and run next automatically. Authenticated: continue the original task. No human done reply is required.\n":"\nExample: itpay auth status --json\nRead the original authorization and its exact task recovery.\n").description(action==="login"?"Connect on the unified confirmation page and wait; keep the original task":"Read the original account authorization and recovery").option("--json", "output JSON").action(async (options) => {
    const config = loadConfig();
    try {
      if(action==="login"&&await firstConnection("services",Boolean(options.json)))return;
      const result = await agentAuth(action, config.baseURL, newBackendClient(config)) as Record<string, unknown>;
      // AUTH06: auth output goes through the same envelope renderer as every
      // other command — next/recovery keep Agent Type + Backend qualification
      // and non-JSON output is human-readable instead of a raw JSON dump.
      const envelope = {
        status: String(result.status ?? "error"),
        result: (result.result ?? Object.fromEntries(Object.entries(result).filter(([key]) => !["status", "instruction", "next", "recovery", "handoff"].includes(key)))) as Record<string, unknown>,
        ...(result.handoff ? { handoff: result.handoff as Record<string, unknown> } : {}),
        instruction: typeof result.instruction === "string" ? result.instruction : "按返回状态继续。",
        next: (result.next ?? null) as { command: string; reason: string } | null,
        recovery: (result.recovery ?? []) as Array<{ command: string; reason: string }>,
      };
      writeCommandEnvelope(envelope, { jsonOutput: Boolean(options.json) });
      if (envelope.status === "auth_status_unknown") process.exitCode = 1;
    } catch (error) { reportCLIError(error, {jsonOutput: Boolean(options.json), code: "account_login_failed", initialization: true, instruction: "本轮授权检查未完成；保留设备及已有授权状态，按明确错误原因恢复。不要自动发起新的登录。"}); }
  });
}

// --- device ---------------------------------------------------------------

const deviceCmd = program.command("device").description("Recover the current official Backend registration after an operator-confirmed reset");

deviceCmd
  .command("repair-lock")
  .description("Lock repair is unavailable; device identity remains unchanged")
  .option("--json", "output JSON instead of terminal text")
  .action((options) => {
    try {
      const config = loadConfig();
      const status = new DeviceAuthority({
        baseURL: config.baseURL,
        ...(config.agentType ? { requestedAgentType: config.agentType } : {}),
        compatibilityHeaders: {},
      }).repairLock();
      writeCommandEnvelope({
        status: "device_legacy_lock_unmanaged",
        result: { lock_status: status, device_identity_preserved: true },
        instruction: "此操作不可用，身份未改变。普通任务无需执行此命令；按原任务当前返回继续。",
        next: null,
        recovery: [],
      }, { jsonOutput: Boolean(options.json), plainResult: [`lock: ${status}`, "device_identity: preserved"] });
    } catch (error) {
      reportCLIError(error, { jsonOutput: Boolean(options.json), code: "device_lock_repair_failed", instruction: "本地锁无法安全检查；保留设备身份并联系维护者。" });
    }
  });

deviceCmd
  .command("recover")
  .description("Invalidate explicitly confirmed Backend session caches while preserving device identity")
  .option("--confirm-backend-reset", "confirm that an operator reset the selected Backend registration database")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    try {
      if (!config.agentType) {
        throw new CommandContractError(
          "agent_type_required",
          `agent type is required for ${config.baseURL} Device recovery`,
          "如实声明当前 Agent Type；恢复后必须用同一类型重新登记。",
          [{ command: "itpay install --json", reason: "选择当前真实 Agent Type" }],
        );
      }
      if (!options.confirmBackendReset) {
        throw new CommandContractError(
          "backend_reset_confirmation_required",
          "--confirm-backend-reset is required",
          "仅在运营已确认当前 Backend 的 Device 登记数据库被重建或清空后执行；普通 session 失效或 revoked 不得使用。",
          [{ command: "itpay docs show identity-and-sessions --json", reason: "检查适用边界" }],
        );
      }
      const recovered = await new DeviceAuthority({
        baseURL: config.baseURL,
        requestedAgentType: config.agentType,
        compatibilityHeaders: {},
      }).recoverBackendReset();
      writeCommandEnvelope({
        status: recovered.removed ? "backend_cache_invalidated" : "backend_cache_absent",
        result: {
          backend: config.baseURL,
          invalidated_agent_types: recovered.agentTypes,
          private_key_preserved: true,
          other_backend_registrations_preserved: true,
        },
        instruction: "读取 auth status，以同一私钥和 Agent Type 获取当前 Backend 的权威登记与新会话；不要删除 ~/.itpay-v3 或切换运行时。",
        next: {
          command: `itpay --agent-type ${config.agentType} auth status --json`,
          reason: "用无业务写入的签名请求重新登记当前 Backend",
        },
        recovery: [],
      }, {
        jsonOutput: Boolean(options.json),
        plainResult: [
          `backend: ${config.baseURL}`,
          `session_cache: ${recovered.removed ? "invalidated" : "already absent"}`,
          "private_key: preserved",
          "other_backends: preserved",
        ],
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "device_recovery_failed",
        instruction: "仅恢复运营已确认重建的当前 Backend；不要删除整个 Device identity。",
        recovery: [{ command: "itpay docs show identity-and-sessions --json", reason: "检查 Device 恢复边界" }],
      });
    }
  });

deviceCmd
  .command("reset-key")
  .description("Unavailable in this version: device key reset never changes existing identity")
  .option("--confirm-key-reset", "confirm that the current device key must be abandoned and a new identity created")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    try {
      if (!config.agentType || !INSTALL_AGENT_TYPES.some(type => type === config.agentType)) {
        throw new CommandContractError("agent_type_required", "supported Agent Type required before key reset",
          "先按真实宿主配置正式支持的Agent Type；尚未修改本地密钥。", [{ command: "itpay install --json", reason: "读取当前宿主配置" }]);
      }
      if (!options.confirmKeyReset) {
        throw new CommandContractError(
          "key_reset_confirmation_required",
          "--confirm-key-reset is required",
          "仅在用户或运营明确决定放弃旧身份后使用；会丢弃本地私钥，旧执行访问不会迁移。internal_error 需服务端恢复，不能换钥。",
          [{ command: "itpay docs show identity-and-sessions --json", reason: "检查适用边界" }],
        );
      }
      await new DeviceAuthority({
        baseURL: config.baseURL,
        ...(config.agentType ? { requestedAgentType: config.agentType } : {}),
        compatibilityHeaders: {},
      }).resetDeviceKey();
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "device_key_reset_unavailable") {
        reportCLIError(new CommandContractError("device_key_reset_unavailable", "Device key reset is unavailable in this version", "此版本暂不支持设备密钥重置，原身份未改变。", []), { jsonOutput: Boolean(options.json), code: "device_key_reset_unavailable", instruction: "此版本暂不支持设备密钥重置，原身份未改变。" });
        return;
      }
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "device_key_reset_failed",
        instruction: "仅在确认要放弃当前设备私钥时使用；普通 session 失效或 revoked 不需要本命令。",
        recovery: [{ command: "itpay docs show identity-and-sessions --json", reason: "检查 Device 恢复边界" }],
      });
    }
  });

// --- skill ----------------------------------------------------------------

const skillCmd = program.command("skill").description("Read complete packaged Agent skills");

skillCmd
  .command("show")
  .description("Show one complete packaged skill")
  .argument("<name>", "skill name")
  .option("--json", "output JSON instead of terminal text")
  .action((name: string, options) => {
    const config = loadConfig();
    try {
      runSkillShow(name, { jsonOutput: Boolean(options.json), ...(config.agentType ? { agentType: config.agentType } : {}) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "skill_unavailable",
        instruction: "内置 Skill 缺失或损坏；通过当前分发方式恢复同版本 CLI 后重试。",
        recovery: [],
      });
    }
  });

program
  .command("next")
  .description("Show the next recommended agent action from remembered server handles")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    try {
      const session = CartSession.loadFromFile(cartSessionPath(), config.checkoutCurrency);
      runNext(session, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "next_unavailable",
        instruction: "Backend 合同可用后再读取本地恢复句柄；不要根据旧句柄继续交易。",
        recovery: [],
      });
    }
  });

// --- catalog --------------------------------------------------------------

const catalogCmd = program.command("catalog").description("Browse the Services catalog (API data uses api categories)");

catalogCmd
  .command("list")
  .description("List published Services; this is not the API Hub catalog")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const backend = newBackendClient(loadConfig());
    try {
      const compatibility = await requirePlatformCompatibility(backend);
      await runCatalogList(backend, { jsonOutput: Boolean(options.json), recommendation: compatibilityRecommendation(compatibility) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "catalog_unavailable",
        instruction: "确认 ItPay 可用后重试目录读取；不要猜测 service_id。",
        recovery: [
          { command: "itpay readyz", reason: "确认 Backend 可用" },
          { command: "itpay catalog list", reason: "重新读取已发布目录" },
        ],
      });
    }
  });

// --- install --------------------------------------------------------------

const installCmd = program.command("install").description("Show setup instructions for each agent host");

installCmd
  .argument("[target]", "Agent Type, or list")
  .option("--json", "output JSON instead of terminal text")
  .description("Show agent-specific installation and configuration instructions")
  .action((target: string | undefined, options) => {
    try {
      runInstall(target, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "install_failed",
        instruction: "选择受支持的真实 Agent Type；本命令不会修改宿主配置。",
        recovery: [{ command: "itpay install --json", reason: "列出支持类型" }],
      });
    }
  });

// --- docs -----------------------------------------------------------------

const docsCmd = program.command("docs").description("Browse agent documentation");

docsCmd
  .command("list")
  .description("List all available agent doc topics")
  .option("--json", "output JSON instead of terminal text")
  .action((options) => {
    try {
      runDocsList({ jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, docsErrorFallback(Boolean(options.json)));
    }
  });

docsCmd
  .command("show")
  .description("Show a specific doc topic")
  .argument("<topic>", "doc topic name")
  .option("--json", "output JSON instead of terminal text")
  .action((topic: string, options) => {
    try {
      runDocsShow(topic, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, docsErrorFallback(Boolean(options.json)));
    }
  });

docsCmd
  .command("search")
  .description("Search doc topics by keyword")
  .argument("<query>", "search query")
  .option("--json", "output JSON instead of terminal text")
  .action((query: string, options) => {
    try {
      runDocsSearch(query, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, docsErrorFallback(Boolean(options.json)));
    }
  });

// --- cart ----------------------------------------------------------------

const cart = program.command("cart").description("V3 canonical server cart");

cart
  .command("add")
  .description("Add a variant/offer/quantity to the canonical server cart")
  .option("--item <catalog_item_id>")
  .option("--variant <catalog_variant_id>")
  .option("--offer <offer_id>")
  .option("--quote <service_quote_lock_id>", "add a prepared service quote")
  .option("--quantity <n>", "quantity", Number, 1)
  .option("--input <json>")
  .option("--host <host>", "client host (terminal, codex, telegram, feishu, lark, ...)")
  .option("--target <target>", "chat id / channel id / open id for IM hosts")
  .option("--json", "output JSON instead of terminal text")
  .option("--local", "only add to the local draft cache; not valid for service-backed flows")
  .action(async (options) => {
    const config = loadConfig();
    const sessionPath = cartSessionPath();
    const session = CartSession.loadFromFile(sessionPath, config.checkoutCurrency);
    const jsonOutput = Boolean(options.json);
    try {
			const quoteMode = Boolean(options.quote);
			if (quoteMode && (options.item || options.variant || options.offer || options.input || options.local)) {
				throw new CommandContractError(
					"cart_item_scope_invalid",
					"--quote cannot be combined with catalog fields, input, or --local",
					"服务报价只使用 services quote 返回的 quote ID；不要混入 Catalog 或 input 参数。",
					[{ command: "itpay cart add --help", reason: "查看两种添加方式" }],
				);
			}
			if (!quoteMode && (!options.item || !options.variant || !options.offer)) {
        throw new CommandContractError(
          "cart_item_required",
          "--item, --variant and --offer are required",
          "使用同一条 Catalog 记录返回的 item、variant 和 offer ID；不要猜测或混用。",
          [{ command: "itpay catalog list --json", reason: "读取已发布目录 ID" }],
        );
      }
			if (!quoteMode && (!Number.isInteger(options.quantity) || options.quantity < 1)) {
        throw new CommandContractError(
          "quantity_invalid",
          "--quantity must be a positive integer",
          "使用大于 0 的整数 quantity；本次未修改 Cart。",
          [{ command: "itpay cart show", reason: "确认当前 Cart 未变化" }],
        );
      }
			let input: Record<string, unknown> | undefined;
      if (options.input) {
        const parsed = JSON.parse(options.input) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new CommandContractError(
            "cart_input_invalid",
            "--input must be a JSON object",
            "按照服务合同传入 JSON object；本次未修改 Cart。",
            [{ command: "itpay catalog list --json", reason: "重新确认服务入口" }],
          );
        }
        input = parsed as Record<string, unknown>;
      }
			const addOptions = {
        catalogItemID: options.item,
        catalogVariantID: options.variant,
        offerID: options.offer,
        quantity: options.quantity,
        ...(input ? { input } : {}),
      };
			if (options.local) {
        runCartAdd(session, { ...addOptions, jsonOutput });
      } else {
        const host = withHost(options.host, config.agentType, options.target);
        const contextError = validateContext(host, options.target);
        if (contextError) {
          throw new CommandContractError(
            contextError.code,
            contextError.message,
            "补齐当前客户端所需的 Host/target；本次未创建或修改 Cart。",
            [{ command: "itpay cart add --help", reason: "查看客户端参数" }],
          );
        }
				const backend = newBackendClient(config);
				if (quoteMode) {
					await runCartAddQuoteServer({
						serviceQuoteLockID: options.quote,
						backend, config, session, host,
						...(options.target ? { target: options.target } : {}),
						jsonOutput,
					});
				} else {
					await runCartAddServer({
						...addOptions,
						backend,
						config,
						session,
						host,
						...(options.target ? { target: options.target } : {}),
						jsonOutput,
					});
				}
      }
    } catch (error) {
			const quoteMode = Boolean(options.quote);
      reportCLIError(error, {
        jsonOutput,
        code: "cart_add_failed",
				instruction: quoteMode
					? "Quote 是否已加入 Cart 尚未确认；先恢复当前 Cart 或来源 Execution，不要重复准备报价或直接创建 Checkout。"
					: "核对 Catalog ID、输入和 Cart 状态；不要在失败后直接创建 Checkout。",
				recovery: quoteMode
					? [
						{ command: "itpay cart show --json", reason: "检查当前 canonical Cart" },
						{ command: "itpay services list --json", reason: "恢复 Quote 所属的 Service Execution" },
					]
					: [
						{ command: "itpay catalog list --json", reason: "核对已发布项目" },
						{ command: "itpay cart show", reason: "确认 canonical Cart 当前状态" },
					],
      });
    } finally {
      session.saveToFile(sessionPath);
    }
  });

cart
  .command("next")
  .description("Show the next recommended agent action for the remembered server cart")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    const session = CartSession.loadFromFile(cartSessionPath(), config.checkoutCurrency);
    try {
      await runCartNext(backend, session, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "cart_next_failed",
        instruction: "canonical Cart 无法读取；不要猜测 Cart 内容或创建重复订单。",
        recovery: [
          { command: "itpay services list --json", reason: "恢复当前设备可见的 Service Execution" },
          { command: "itpay catalog list --json", reason: "在没有可恢复执行时重新选择服务" },
        ],
      });
    }
  });

cart
  .command("remove")
  .description("Remove a line from the canonical server cart")
  .option("--line <cart_item_id>", "server cart item id; defaults to last remembered cart item")
  .option("--variant <catalog_variant_id>", "local draft variant id, only with --local")
  .option("--offer <offer_id>", "local draft offer id, only with --local")
  .option("--local", "only remove from the explicit local draft cache")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    const sessionPath = cartSessionPath();
    const session = CartSession.loadFromFile(sessionPath, config.checkoutCurrency);
    const jsonOutput = Boolean(options.json);
    try {
      if (options.local) {
        if (!options.variant || !options.offer) {
          throw new CommandContractError(
            "local_cart_item_required",
            "--local remove requires --variant and --offer",
            "从 `cart show --local --json` 使用同一条草稿 line 的 variant 和 offer；不要猜测。",
            [{ command: "itpay cart show --local --json", reason: "读取本地草稿" }],
          );
        }
        if (options.line) {
          throw new CommandContractError(
            "cart_remove_scope_invalid",
            "--line cannot be combined with --local",
            "canonical line 使用 --line；本地草稿使用 --local --variant --offer，不要混用。",
            [{ command: "itpay cart remove --help", reason: "查看两种删除范围" }],
          );
        }
        runCartRemove(session, {
          catalogVariantID: options.variant,
          offerID: options.offer,
          jsonOutput,
        });
      } else {
        if (options.variant || options.offer) {
          throw new CommandContractError(
            "cart_remove_scope_invalid",
            "--variant and --offer require --local",
            "canonical Cart 使用 cart_item_id；先从 `cart show --json` 读取 line。",
            [{ command: "itpay cart show --json", reason: "读取 canonical line 句柄" }],
          );
        }
        if (!session.lastCartID) {
          throw new CommandContractError(
            "cart_handle_missing",
            "no canonical server cart is remembered",
            "本地没有 canonical Cart 句柄；不要用 local draft 代替服务端删除。",
            [{ command: "itpay next --json", reason: "检查其他可恢复句柄" }],
          );
        }
        const lineID = options.line ?? session.lastCartItemID;
        if (!lineID) {
          throw new CommandContractError(
            "cart_item_required",
            "cart item id is required",
            "从 `cart show --json` 选择 cart_item_id；不要使用 variant、offer 或 quote lock ID。",
            [{ command: "itpay cart show --json", reason: "读取 canonical line 句柄" }],
          );
        }
        const backend = newBackendClient(config);
        await runCartRemoveServer(backend, session, lineID, { jsonOutput });
      }
    } catch (error) {
      const locked = error instanceof HttpError && error.code === "cart_item_locked";
      reportCLIError(error, {
        jsonOutput,
        code: "cart_remove_failed",
        instruction: locked
          ? "该 line 已绑定 quote/Checkout，不能再删除；继续同一 Cart 的现有流程，不要清本地状态伪装成功。"
          : "删除失败；重新读取同一 Cart，不要假设 line 或 Service Execution 已取消。",
        recovery: [{ command: "itpay cart next --json", reason: "读取同一 Cart 的服务端首选动作" }],
      });
    } finally {
      session.saveToFile(sessionPath);
    }
  });

cart
  .command("show")
  .description("Print the canonical server cart or local draft fallback")
  .option("--json", "output JSON instead of terminal text")
  .option("--local", "show only the explicit local compatibility draft")
  .action(async (options) => {
    const config = loadConfig();
    const sessionPath = cartSessionPath();
    const session = CartSession.loadFromFile(sessionPath, config.checkoutCurrency);
    try {
      if (options.local) {
        runCartShow(session, { jsonOutput: Boolean(options.json) });
      } else {
        await runCartShowServer(newBackendClient(config), session, { jsonOutput: Boolean(options.json) });
      }
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "cart_show_failed",
        instruction: "canonical Cart 无法读取；不要根据本地旧句柄猜测服务端状态。",
        recovery: [
          { command: "itpay services list --json", reason: "恢复当前设备可见的 Service Execution" },
          { command: "itpay catalog list --json", reason: "在没有可恢复资源时重新选择" },
        ],
      });
    }
  });

cart
  .command("clear")
  .description("Abandon the canonical server cart or explicitly clear local state")
  .option("--local", "only clear local handles and explicit local draft")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    const sessionPath = cartSessionPath();
    const session = CartSession.loadFromFile(sessionPath, config.checkoutCurrency);
    try {
      if (options.local) {
        runCartClear(session, { jsonOutput: Boolean(options.json) });
      } else {
        const backend = newBackendClient(config);
        await runCartAbandonServer(backend, session, { jsonOutput: Boolean(options.json) });
      }
    } catch (error) {
      const locked = error instanceof HttpError && (error.code === "cart_item_locked" || error.status === 409);
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "cart_clear_failed",
        instruction: locked
          ? "该 Cart 已绑定 quote/Checkout，不能放弃；保留本地句柄并继续同一流程。"
          : "放弃失败；不要清本地句柄或假设 Backend Cart 已改变。",
        recovery: [{ command: "itpay cart next --json", reason: "恢复同一 canonical Cart" }],
      });
    } finally {
      session.saveToFile(sessionPath);
    }
  });

// --- buy / checkout ------------------------------------------------------

program
  .command("buy")
  .description("Create a V3 cart and checkout, then render the checkout QR for the host")
  .option("--host <host>", "client host (terminal, telegram, feishu, lark, ...)")
  .option("--target <target>", "chat id / channel id / open id for IM hosts")
  .option("--item <catalog_item_id>")
  .option("--variant <catalog_variant_id>")
  .option("--offer <offer_id>")
  .option("--cart <cart_id>", "existing canonical server cart id")
  .option("--quantity <n>", "quantity", "1")
  .option("--ref <client_reference_id>")
  .option("--contact-email <email>")
  .option("--contact-phone <phone>")
  .option("--require-contact <fields>", "comma-separated required contact fields: email,phone")
  .option("--qr-format <format>", "unicode|utf8|ansi|terminal")
  .option("--qr-file <path>", "explicit QR file path")
  .option("--locale <locale>", "payment card language: zh-CN|en", "zh-CN")
  .option("--pay", "also create a payment intent and optionally wait for verification")
  .option("--method <alipay|wechatpay>", "payment method for --pay", "alipay")
  .option("--no-wait", "do not wait for payment verification after --pay")
  .option("--timeout <seconds>", "max seconds to wait for payment", "120")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    const sessionPath = cartSessionPath();
    const session = CartSession.loadFromFile(sessionPath, config.checkoutCurrency);
    const jsonOutput = Boolean(options.json);
    try {
      const inline = [options.item, options.variant, options.offer].filter(Boolean).length;
      if (inline !== 0 && inline !== 3) {
        throw new CommandContractError(
          "buy_source_invalid",
          "--item, --variant and --offer must be provided together",
          "inline 购买必须同时使用 Catalog 返回的 item、variant 和 offer；不要猜测或部分提交。",
          [{ command: "itpay catalog list --json", reason: "读取已发布项目" }],
        );
      }
      if (options.cart && inline > 0) {
        throw new CommandContractError(
          "buy_source_invalid",
          "--cart cannot be combined with --item/--variant/--offer",
          "已有 canonical Cart 与 inline item 二选一；本次未修改任何资源。",
          [{ command: "itpay cart show --json", reason: "检查已有 Cart" }],
        );
      }
      if (options.method !== "alipay" && options.method !== "wechatpay") {
        throw new CommandContractError(
          "payment_method_invalid",
          `unsupported payment method: ${options.method}`,
          "--method 只接受 alipay 或 wechatpay。",
          [{ command: "itpay buy --help", reason: "查看付款参数" }],
        );
      }
      if (options.wait === false && !options.pay) {
        throw new CommandContractError(
          "buy_parameter_invalid",
          "--no-wait requires --pay",
          "普通 buy 不创建 Payment Intent；移除 --no-wait，或使用明确的付款运维流程。",
          [{ command: "itpay buy --help", reason: "查看参数关系" }],
        );
      }
      const quantity = positiveInteger(options.quantity, "--quantity");
      const timeout = positiveInteger(options.timeout, "--timeout");
      const host = withHost(options.host, config.agentType, options.target);
      const contact: Record<string, unknown> = {};
      if (options.contactEmail) contact.email = options.contactEmail;
      if (options.contactPhone) contact.phone = options.contactPhone;
      const requiredContactFields = parseRequiredContactFields(options.requireContact);
      const missingContactFields = (requiredContactFields ?? []).filter((field) => {
        const value = contact[field];
        return typeof value !== "string" || value.trim().length === 0;
      });
      if (missingContactFields.length > 0) {
        throw new CommandContractError(
          "missing_contact",
          `missing required contact fields: ${missingContactFields.join(", ")}`,
          `向用户询问 ${missingContactFields.join(" 和 ")}，再补充对应 contact 参数重跑同一命令；禁止编造。`,
          [{ command: "itpay buy --help", reason: "查看 contact 参数" }],
        );
      }
      if (inline === 3) {
        runCartAdd(session, {
          catalogItemID: options.item,
          catalogVariantID: options.variant,
          offerID: options.offer,
          quantity,
          output: () => undefined,
        });
      }
      const buyOptions = {
        cartSession: session,
        host,
        ...(config.agentType ? { agentType: config.agentType } : {}),
        ...(options.cart ? { cartID: options.cart } : {}),
        ...(options.target ? { target: options.target } : {}),
        ...(options.ref ? { clientReferenceID: options.ref } : {}),
        ...(Object.keys(contact).length > 0 ? { contact } : {}),
        ...(requiredContactFields ? { requiredContactFields } : {}),
        ...(options.qrFormat ? { qrFormat: options.qrFormat } : {}),
        ...(options.qrFile ? { qrFilePath: options.qrFile } : {}),
        locale: options.locale,
        ...(options.pay ? { pay: true, payMethod: options.method, noWait: options.wait === false, payTimeoutSec: timeout } : {}),
        ...(jsonOutput ? { jsonOutput: true } : {}),
      };
      await runBuy(backend, config, buyOptions);
    } catch (error) {
      reportCLIError(error, {
        jsonOutput,
        code: "buy_failed",
		instruction: "Checkout 创建失败；保留当前 Cart/Checkout 句柄并按恢复命令继续，不要重复创建资源。",
        recovery: [
          { command: "itpay next --json", reason: "恢复最近资源" },
          { command: "itpay cart next --json", reason: "检查 canonical Cart" },
        ],
      });
    } finally {
      session.saveToFile(sessionPath);
    }
  });

program
  .command("checkout")
  .description("Read the canonical V3 checkout presentation by checkout_id + display_token")
  .option("--host <host>", "client host")
  .option("--target <target>")
  .option("--id <checkout_id>")
  .option("--token <display_token>")
  .option("--locale <locale>", "payment card language: zh-CN|en", "zh-CN")
  .option("--present <method>", "display once: auto|browser|image|link|none (JSON default plans only)")
  .option("--no-open", "never open a browser window")
  .option("--viewer <viewer>", "device the human is looking at: desktop|mobile|unknown")
  .option("--relay-option <ref>", "server-issued contact option reference for message relay")
  .option("--confirm-relay", "confirm the human explicitly consented to this relay send")
  .option("--request-key <key>", "stable idempotency key for a relay request")
  .option("--relay-status <relay_id>", "read a prior relay result; never resends")
  .option("--json", "output compact JSON")
  .action(async (options) => {
    const config = loadConfig();
    const session = CartSession.loadFromFile(cartSessionPath(), config.checkoutCurrency);
    const snap = session.show();
    const backend = newBackendClient(config);
    try {
      const host = withHost(options.host, config.agentType, options.target);
      const { checkoutID, displayToken } = resolveCheckoutPresentationArgs({
        ...(options.id ? { requestedCheckoutID: options.id } : {}),
        ...(options.token ? { requestedDisplayToken: options.token } : {}),
        ...(snap.lastCheckoutID ? { savedCheckoutID: snap.lastCheckoutID } : {}),
        ...(snap.lastDisplayToken ? { savedDisplayToken: snap.lastDisplayToken } : {}),
      });
      await runCheckoutPresentation(backend, {
        checkoutID,
        displayToken,
        ...(snap.lastCheckoutID === checkoutID && snap.lastCheckoutURL
          ? { savedCheckoutURL: snap.lastCheckoutURL }
          : {}),
        host,
        ...(options.target ? { target: options.target } : {}),
        ...(config.agentType ? { agentType: config.agentType } : {}),
        baseURL: config.baseURL,
        locale: options.locale,
        jsonOutput: Boolean(options.json),
        ...(options.present ? { present: options.present } : {}),
        ...(options.noOpen ? { noOpen: true } : {}),
        ...(options.viewer ? { viewer: options.viewer } : {}),
        ...(options.relayOption ? { relayOption: options.relayOption } : {}),
        ...(options.confirmRelay ? { confirmRelay: true } : {}),
        ...(options.requestKey ? { requestKey: options.requestKey } : {}),
        ...(options.relayStatus ? { relayStatus: options.relayStatus } : {}),
      });
    } catch (error) {
      const canResumeSavedService = Boolean(
        snap.lastServiceExecutionID && (!options.id || options.id === snap.lastCheckoutID),
      );
      const recovery: CommandAction[] = canResumeSavedService
        ? [{
            command: `itpay services checkout ${snap.lastServiceExecutionID} --resume --json`,
            reason: "为同一个 Service Execution 轮换 Checkout handoff",
          }]
        : [{ command: "itpay services list --json", reason: "查找当前设备可恢复的 Service Execution" }];
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "checkout_unavailable",
        instruction: error instanceof HttpError && error.status === 404
          ? "当前 Checkout 句柄已失效或不匹配；恢复原 Service Execution，不要创建无关购物车。"
          : "使用同一笔 Checkout 的完整 checkout_id 与 display token；不要拼接不同 Checkout 的句柄。",
        recovery,
      });
    }
  });

program
  .command("pay")
  .description("Create a V3 payment intent (CLI escape hatch — usually done by the checkout page)")
  .requiredOption("--checkout <checkout_id>")
  .requiredOption("--method <alipay|wechatpay>")
  .option("--token <display_token>", "checkout display token; defaults only from the same saved checkout")
  .option("--refresh", "request a fresh provider payment action for the existing intent")
  .option("--host <host>", "client host")
  .option("--target <target>")
  .option("--json", "output compact JSON")
  .action(async (options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    const session = CartSession.loadFromFile(cartSessionPath(), config.checkoutCurrency);
    const jsonOutput = Boolean(options.json);
    try {
      if (options.method !== "alipay" && options.method !== "wechatpay") {
        throw new CommandContractError(
          "payment_method_invalid",
          `unsupported payment method: ${options.method}`,
          "--method 只接受 alipay 或 wechatpay；本次未创建 Payment Intent。",
          [{ command: "itpay pay --help", reason: "查看受支持参数" }],
        );
      }
      const displayToken = options.token ?? (session.lastCheckoutID === options.checkout ? session.lastDisplayToken : undefined);
      if (!displayToken) {
        throw new CommandContractError(
          "checkout_token_required",
          "display token is required for this checkout",
          "提供同一 Checkout 的 display token；不要拼接其他 Checkout 的 token。",
          [{ command: "itpay next --json", reason: "恢复本机保存的同一 Checkout" }],
        );
      }
      const host = withHost(options.host, config.agentType, options.target);
      const contextError = validateContext(host, options.target);
      if (contextError) {
        throw new CommandContractError(contextError.code, contextError.message, "为当前 Host 提供有效 target；本次未创建 Payment Intent。", [
          { command: "itpay pay --help", reason: "查看 Host 参数" },
        ]);
      }
      await runPay(backend, {
        checkoutID: options.checkout,
        displayToken,
        method: options.method,
        host,
        ...(config.agentType ? { agentType: config.agentType } : {}),
        ...(options.refresh ? { refreshAction: true } : {}),
        ...(jsonOutput ? { jsonOutput: true } : {}),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput,
        code: "payment_intent_failed",
        instruction: "不要创建替代 Checkout；恢复同一 Checkout 并由用户在 ItPay 页面继续付款。",
        recovery: [{ command: "itpay next --json", reason: "恢复当前 Checkout" }],
      });
    }
  });

program
  .command("order")
  .description("Read a V3 order by id")
  .argument("<order_id>")
  .option("--host <host>", "client host")
  .option("--json", "output JSON instead of terminal text")
  .action(async (orderID: string, options: { host?: string; json?: boolean }) => {
    if (options.host) withHost(options.host);
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runOrder(backend, orderID, { ...(options.host ? { host: options.host } : {}), jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "order_read_failed",
        instruction: "确认订单属于当前账号或已绑定 Agent；不要通过错误差异探测其他账号的订单。",
        recovery: [{ command: "itpay services list --json", reason: "恢复当前身份可见的 Service Execution" }],
      });
    }
  });

program
  .command("orders")
  .description("List safe order summaries for the current authorized account")
  .option("--limit <n>", "max orders", (value) => Number.parseInt(value, 10), 20)
  .option("--status <status>")
  .option("--cursor <cursor>")
  .option("--host <host>", "client host used if authorization is required")
  .option("--target <target>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runListOrders(backend, config, {
        limit: options.limit,
        status: options.status,
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.host ? { host: withHost(options.host) } : {}),
        ...(options.target ? { target: options.target } : {}),
        ...(config.agentType ? { agentType: config.agentType } : {}),
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "orders_list_failed",
        instruction: "无法读取当前账号的订单摘要。不要构造 Buyer token、切换身份或通过错误差异探测其他账号。",
        recovery: [],
      });
    }
  });

const feedback = program.command("feedback").description("Rate one service item from an existing order");

feedback
  .command("submit")
  .description("Submit a safe Agent postmortem with optional human rating and comment")
  .option("--order <order_id>")
  .option("--rating <rating>")
  .option("--note <text>")
  .option("--item-rank <rank>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options: { order?: string; rating?: string; note?: string; itemRank?: string; json?: boolean }) => {
    const config = loadConfig();
    const jsonOutput = Boolean(options.json);
    try {
      await runFeedbackSubmit(newBackendClient(config), options.order, {
        ...(options.rating !== undefined ? { rating: options.rating } : {}),
        ...(options.note !== undefined ? { note: options.note } : {}),
        ...(options.itemRank !== undefined ? { itemRank: options.itemRank } : {}),
        environment: config.environment,
        ...(config.agentType ? { agentType: config.agentType } : {}),
        jsonOutput,
      });
    } catch (error) {
      if (error instanceof HttpTransportError) {
        reportCLIError(new CommandContractError(
          "feedback_submission_unknown",
          error.message,
          "告诉用户反馈是否记录目前无法确认并停止。不要自动重试；只有用户明确要求再次提交时才可更新同一反馈。",
          [],
        ), { jsonOutput, code: "feedback_submission_unknown", instruction: "", recovery: [] });
        return;
      }
      if (error instanceof HttpError && error.status === 404) {
        reportCLIError(new CommandContractError(
          "feedback_not_available_for_agent",
          "feedback is not available to this Agent for the selected order",
          "告诉用户当前 Agent 不能代这笔原订单提交反馈；可以使用官方订单页或原 Local Agent。不要切换身份、Backend、Device 或 MCP/Vault 线路绕过。",
          [],
        ), { jsonOutput, code: "feedback_not_available_for_agent", instruction: "", recovery: [] });
        return;
      }
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        reportCLIError(new CommandContractError(
          "feedback_rejected",
          error.message,
          "告诉用户这次反馈没有被记录；只有用户修正明确的评分或内容后才可再次提交。",
          [],
        ), { jsonOutput, code: "feedback_rejected", instruction: "", recovery: [] });
        return;
      }
      reportCLIError(error, {
        jsonOutput,
        code: "feedback_submit_failed",
        instruction: "告诉用户反馈没有确认记录并停止；不要自动重试、切换身份或影响原订单。",
        recovery: [],
      });
    }
  });

const aftercare = program.command("aftercare").description("Railway manual refund/change requests; never automatic supplier operations");
aftercare.command("list").requiredOption("--order <order_id>").option("--json").action(async(options)=>{
 try{const config=loadConfig();writeCommandEnvelope(await runAftercareList(newBackendClient(config),options.order),{jsonOutput:Boolean(options.json)});}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"aftercare_read_failed",instruction:"核对原订单与当前身份；铁路人工售后不改变平台内容授权，不换身份绕过。",recovery:[{command:"itpay services list --json",reason:"找回当前身份原订单"}]});}
});
aftercare.command("create").requiredOption("--order <order_id>").requiredOption("--input-json <file>").option("--json").action(async(options)=>{
 const recovery=[{command:`itpay aftercare list --order ${options.order} --json`,reason:"读取原订单当前行程与完整申请模板"}];
 try{const config=loadConfig();const input=readInputJsonObject(options.inputJson,"rail_aftercare_input_invalid",recovery);writeCommandEnvelope(await runAftercareCreate(newBackendClient(config),config,options.order,input),{jsonOutput:Boolean(options.json)});}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"aftercare_create_failed",instruction:"保留原申请与用户范围，按实际错误读取当前模板或办理状态；不猜金额/身份，不重复未知操作。",recovery});}
});
aftercare.command("get").argument("<case_id>").option("--json").action(async(id,options)=>{
 try{const config=loadConfig();writeCommandEnvelope(await runAftercareGet(newBackendClient(config),id),{jsonOutput:Boolean(options.json)});}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"aftercare_read_failed",instruction:"核对当前身份的原申请，不换身份或探测其他申请。",recovery:[]});}
});
for(const action of ["respond","cancel"]){aftercare.command(action).argument("<case_id>").requiredOption("--input-json <file>").option("--json").action(async(id,options)=>{
 const recovery=[{command:`itpay aftercare get ${id} --json`,reason:"读取原申请当前版本与明确下一步"}];
 try{const config=loadConfig();const input=readInputJsonObject(options.inputJson,"rail_aftercare_input_invalid",recovery);writeCommandEnvelope(await runAftercareRespond(newBackendClient(config),id,input,action==="cancel"),{jsonOutput:Boolean(options.json)});}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"aftercare_response_failed",instruction:"按原申请当前版本处理；取消不撤回供应商操作，未知资金不重试。",recovery});}
});}

const refund = program
  .command("refund")
	.enablePositionalOptions()
	.description("Create a V3 refund request for an order")
	.option("--order <order_id>")
  .option("--reason <reason>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
	if (!options.order) {
		process.stdout.write(refund.helpInformation());
		process.stdout.write("\ninstruction: 使用 `itpay refund create --order <order_id>` 提交退款；本次未发送请求。\n");
		return;
	}
	await executeRefundCreate(options.order, options.reason, Boolean(options.json));
  });

refund.command("create").option("--order <order_id>").option("--reason <reason>").option("--json", "output JSON instead of terminal text").action(async (options) => {
	const inherited = refund.opts();
	const orderID = options.order ?? inherited.order;
	if (!orderID) {
		reportCLIError(new Error("--order is required"), {
			jsonOutput: Boolean(options.json ?? inherited.json),
			code: "order_required",
			instruction: "使用用户订单的 order_id；不要猜测或代填。",
			recovery: [{ command: "itpay services list --json", reason: "恢复当前身份可见的 Service Execution" }],
		});
		return;
	}
	const reason = options.reason ?? inherited.reason;
	await executeRefundCreate(orderID, reason, Boolean(options.json ?? inherited.json));
});
refund.command("list").option("--order <order_id>").option("--json", "output JSON instead of terminal text").action(async (options) => {
	const inherited = refund.opts();
	const orderID = options.order ?? inherited.order;
	const jsonOutput = Boolean(options.json ?? inherited.json);
	if (!orderID) {
		reportCLIError(new Error("--order is required"), {
			jsonOutput,
			code: "order_required",
			instruction: "使用用户订单的 order_id；不要猜测或代填。",
			recovery: [{ command: "itpay services list --json", reason: "恢复当前身份可见的 Service Execution" }],
		});
		return;
	}
	const config = loadConfig();
	try {
		await runListRefunds(newBackendClient(config), { orderID, jsonOutput });
	} catch (error) {
		reportCLIError(error, {
			jsonOutput,
			code: "refund_list_failed",
			instruction: "确认订单属于当前账号或已绑定 Agent；不要探测其他账号的退款。",
			recovery: [{ command: "itpay services list --json", reason: "恢复当前身份可见的 Service Execution" }],
		});
	}
});
refund.command("get").argument("<refund_request_id>").option("--json", "output JSON instead of terminal text").action(async (id, options) => {
	const config = loadConfig();
	try {
		await runGetRefund(newBackendClient(config), id, { jsonOutput: Boolean(options.json ?? refund.opts().json) });
	} catch (error) {
		reportCLIError(error, {
			jsonOutput: Boolean(options.json ?? refund.opts().json),
			code: "refund_read_failed",
			instruction: "确认退款属于当前账号或已绑定 Agent；不要探测其他账号的退款。",
			recovery: [{ command: "itpay services list --json", reason: "恢复当前身份可见的 Service Execution" }],
		});
	}
});
refund.command("watch").argument("<refund_request_id>").option("--interval <seconds>", "poll interval", Number, 2).option("--timeout <seconds>", "bounded wait; returns on change/manual attention", Number, 20).option("--json", "output JSON instead of terminal text").action(async (id, options) => {
	const config = loadConfig();
	try {
		await runWatchRefund(newBackendClient(config), id, {
			intervalSeconds: options.interval,
			timeoutSeconds: options.timeout,
			jsonOutput: Boolean(options.json ?? refund.opts().json),
		});
	} catch (error) {
		reportCLIError(error, {
			jsonOutput: Boolean(options.json ?? refund.opts().json),
			code: "refund_watch_failed",
			instruction: "检查退款 ID 和轮询参数后恢复同一退款；不要重复申请。",
			recovery: [{ command: `itpay refund get ${id} --json`, reason: "读取当前权威状态" }],
		});
	}
});
refund.command("cancel").argument("<refund_request_id>").option("--reason <reason>").option("--json", "output JSON instead of terminal text").action(async (id, options) => {
	const config = loadConfig();
	try {
		await runCancelRefund(newBackendClient(config), id, options.reason, { jsonOutput: Boolean(options.json ?? refund.opts().json) });
	} catch (error) {
		reportCLIError(error, {
			jsonOutput: Boolean(options.json ?? refund.opts().json),
			code: "refund_cancel_failed",
			instruction: "取消未生效；以 Refund Owner 当前状态为准，不要重复退款或自行解除交付锁。",
			recovery: [{ command: `itpay refund get ${id} --json`, reason: "读取当前权威状态" }],
		});
	}
});

async function executeRefundCreate(orderID: string, reason: string | undefined, jsonOutput: boolean): Promise<void> {
	const config = loadConfig();
	try {
		await runRefund(newBackendClient(config), config, { orderID, ...(reason ? { reason } : {}), jsonOutput });
	} catch (error) {
		reportCLIError(error, {
			jsonOutput,
			code: "refund_create_failed",
			instruction: "确认订单属于当前账号且可退款；不要修改金额、支付或消费事实。",
			recovery: [
				{ command: `itpay order ${orderID} --json`, reason: "检查订单和交付锁" },
				{ command: `itpay refund list --order ${orderID} --json`, reason: "检查已有退款" },
			],
		});
	}
}

// --- Buyer Vault ---------------------------------------------------------

const vault = program.command("vault").description("Find and read previously purchased content with human authorization");

vault
  .command("list")
  .description("List Buyer Vault content visible during the current account authorization window")
  .option("--query <text>")
  .option("--limit <n>", "maximum artifacts (1-50)", "20")
  .option("--cursor <cursor>")
  .option("--host <host>", "client host used if authorization is required")
  .option("--target <target>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    try {
      await runVaultList(newBackendClient(config), {
        ...(options.query ? { query: options.query } : {}),
        limit: Number(options.limit),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.host ? { host: withHost(options.host) } : {}),
        ...(options.target ? { target: options.target } : {}),
        ...(config.agentType ? { agentType: config.agentType } : {}),
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "vault_list_failed",
        instruction: "只读取当前身份在有效授权内可见的已购内容摘要；不要猜测内容标识或账号身份。",
        recovery: [],
      });
    }
  });

vault
  .command("access")
  .description("Create an account-window or artifact-read authorization request")
  .option("--artifact <artifact_ref>")
  .option("--host <host>", "client host")
  .option("--target <target>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    try {
      await runVaultAccess(newBackendClient(config), options.artifact?.trim() || undefined, {
        host: withHost(options.host, config.agentType, options.target),
        ...(options.target ? { target: options.target } : {}),
        ...(config.agentType ? { agentType: config.agentType } : {}),
        baseURL: config.baseURL,
        imageAttachEnabled: config.ideImageAttach,
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "vault_access_failed",
        instruction: "授权入口未创建；不要传入账号、时长、回调或 start token，也不要重复创建请求。",
        recovery: [],
      });
    }
  });

vault
  .command("read")
  .description("Read one human-authorized Buyer Vault artifact")
  .requiredOption("--artifact <artifact_ref>")
  .option("--section <name>", "authorized section to return; repeatable", collectOption, [])
  .option("--host <host>", "client host used if authorization is required")
  .option("--target <target>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (options) => {
    const config = loadConfig();
    try {
      await runVaultRead(newBackendClient(config), options.artifact, options.section, {
        ...(config.agentType ? { agentType: config.agentType } : {}),
        ...(options.host ? { host: withHost(options.host) } : {}),
        ...(options.target ? { target: options.target } : {}),
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "vault_read_failed",
        instruction: "只读取列表返回且经用户授权的内容；不要猜测内部标识，或绕过账号授权、内容授权和退款锁。",
        recovery: [],
      });
    }
  });

// --- service execution ----------------------------------------------------

const WORKFLOW_INPUT_JSON_MAX_BYTES = 256 * 1024;

function readInputJsonObject(file: string, code: string, recovery: CommandAction[]): Record<string, unknown> {
  let parsed: unknown;
  try {
    if (statWorkflowInputFile(file).size > WORKFLOW_INPUT_JSON_MAX_BYTES) {
      throw new CommandContractError(code, `--input-json file exceeds ${WORKFLOW_INPUT_JSON_MAX_BYTES} bytes`, "输入文件过大；只提交服务端 input_schema 声明的字段。", recovery,undefined,{request_sent:false,failure_stage:"local_input"});
    }
    parsed = JSON.parse(readWorkflowInputFile(file, "utf8"));
  } catch (error) {
    if (error instanceof CommandContractError) throw error;
    const causeCode=error instanceof SyntaxError ? "invalid_json" : error && typeof error==="object" && "code" in error && typeof error.code==="string" ? error.code:"input_read_failed";
    throw new CommandContractError(code, "--input-json is not readable valid JSON", "检查文件可读性与JSON语法；复制当前file_content，仅填声明字段。", recovery,undefined,{request_sent:false,failure_stage:"local_input",cause_code:causeCode});
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CommandContractError(code, "--input-json must contain a JSON object", "确认输入必须是 JSON 对象；按服务端 input_schema 字段填写。", recovery,undefined,{request_sent:false,failure_stage:"local_input"});
  }
  return parsed as Record<string, unknown>;
}

const services = program.command("services").description("Generic V3 Service Execution commands");

services
  .command("run")
  .description("Run a declared service operation; preparation approval is required before Checkout")
  .option("--operation <operation_id>", "operation declared by the public service definition")
  .argument("<service_id>")
  .option("--input-json <file>", "JSON object containing the service input")
  .option("--execution <execution_id>", "resume the same execution")
  .option("--timeout <seconds>", "maximum wait before returning current progress", Number, 120)
  .option("--host <host>")
  .option("--target <target>")
  .option("--json", "output JSON")
  .action(async (serviceID: string, options) => {
    const config = loadConfig();
    try {
      let input = options.inputJson
        ? readInputJsonObject(options.inputJson, "workflow_input_invalid", [
            { command: options.execution ? `itpay services get ${options.execution} --json` : "itpay catalog list --json", reason: "只读当前执行或公开合同，不创建执行" },
          ])
        : undefined;
      let continuation: {service_execution_id:string;snapshot_id:string}|undefined;
      if(options.operation && input!==undefined){
        const parameters=input.input;
        if(typeof parameters!=="object"||parameters===null||Array.isArray(parameters)) throw new CommandContractError("operation_input_invalid","operation JSON must include an input object","使用公开操作返回的完整JSON模板，顶层input是业务输入；保留服务端continuation。",[]);
        const reference=input.continuation;
        if(reference!==undefined){
          if(typeof reference!=="object"||reference===null||Array.isArray(reference)||!("service_execution_id" in reference)||!("snapshot_id" in reference)||typeof reference.service_execution_id!=="string"||typeof reference.snapshot_id!=="string") throw new CommandContractError("operation_input_invalid","invalid continuation reference","保留结果详情返回的continuation，不猜执行或snapshot。",[]);
          continuation={service_execution_id:reference.service_execution_id,snapshot_id:reference.snapshot_id};
        }
        input=Object.fromEntries(Object.entries(parameters));
      }
      if (!Number.isFinite(options.timeout) || options.timeout < 0 || options.timeout > 600) {
        throw new Error("timeout must be between 0 and 600 seconds");
      }
      await runServicesRun(newBackendClient(config), config, serviceID, input, {
        ...(options.execution ? { executionID: options.execution } : {}),
 ...(options.operation ? {operationID:options.operation}:{}),
 ...(continuation ? {continuation}:{}),
        jsonOutput: Boolean(options.json),
        host: withHost(options.host, config.agentType, options.target),
        ...(options.target ? { target: options.target } : {}),
        timeoutSeconds: options.timeout,
      });
    } catch (error) {
      if(error instanceof CommandContractError && ["workflow_input_invalid","operation_input_invalid"].includes(error.code)) {
        error=new CommandContractError(error.code,error.message,error.instruction,error.recovery,error.interaction,{...error.result,service_id:serviceID,...(options.operation?{operation_id:options.operation}:{}),...(options.execution?{service_execution_id:options.execution}:{}),failure_stage:"local_input",request_sent:false});
      }
      reportCLIError(error, {
        jsonOutput: Boolean(options.json), code: "workflow_run_failed",
        instruction: "本次操作失败；按已返回的具体原因和恢复动作处理。没有恢复动作时停止，不猜字段或重复创建购买。", recovery: [],
      });
    }
  });

services
  .command("page")
  .description("Read one page of a saved service result set (same stored version, no re-query, no quota)")
  .argument("<service_execution_id>")
  .argument("<result_item_id>")
  .option("--offset <offset>", "zero-based candidate offset", Number, 0)
  .option("--cursor <cursor>", "opaque v2 page cursor (rcur_<offset>); takes precedence over --offset")
  .option("--limit <limit>", "page size (1-20)", Number, 20)
  .option("--json", "output JSON")
  .action(async (serviceExecutionID: string, resultItemID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      const cursorOffset = typeof options.cursor === "string" && /^rcur_\d+$/.test(options.cursor)
        ? Number(options.cursor.slice(5))
        : undefined;
      if (options.cursor !== undefined && cursorOffset === undefined) {
        throw new CommandContractError("cursor_invalid", "--cursor must be an opaque rcur_<offset> token from a previous page response", "--cursor 需为上一页返回的 rcur_<offset> 不透明游标。", []);
      }
      await runServicesPage(backend, serviceExecutionID, resultItemID, {
        offset: cursorOffset ?? options.offset,
        limit: options.limit,
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_page_failed",
        instruction: "分页读取的是已保存的同版本结果；不要重新发起查询或新建 execution。",
        recovery: [
          { command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前结果页与合法动作" },
        ],
      });
    }
  });

services
  .command("start")
  .description("Start a contract-backed service execution")
  .argument("<service_id>")
  .option("--host <host>", "client host")
  .option("--target <target>")
  .option("--json", "output JSON instead of terminal text")
  .action(async (serviceID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runServicesStart(backend, serviceID, {
        host: withHost(options.host, config.agentType, options.target),
        ...(options.target ? { target: options.target } : {}),
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_start_failed",
        instruction: "只使用已发布 Catalog 返回的 service_id；设备身份问题应由 CLI 自动恢复。",
        recovery: [
          { command: "itpay catalog list", reason: "重新取得有效 service_id" },
          { command: "itpay readyz", reason: "确认 Backend 可用" },
        ],
      });
    }
  });

services
  .command("invoke")
  .description("Invoke an agent-visible service capability")
  .argument("<service_execution_id>")
  .requiredOption("--capability <capability_id>")
  .option("--input <key=value>", "redacted input summary", collectOption, [])
  .option("--input-json <file>", "JSON object containing the complete capability input")
  .option("--json", "output JSON")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      const recovery = [{ command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前动作要求" }];
      if (options.inputJson && options.input.length > 0) {
        throw new CommandContractError("capability_input_invalid", "--input and --input-json cannot be combined", "嵌套输入用 --input-json <file>，扁平输入用 --input key=value，二选一；本次未调用供应商。", recovery);
      }
      const input = options.inputJson ? readInputJsonObject(options.inputJson, "capability_input_invalid", recovery) : parseKeyValueList(options.input);
      await runServicesInvoke(
        backend,
        config,
        serviceExecutionID,
        options.capability,
        input,
        { jsonOutput: Boolean(options.json) },
      );
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_invoke_failed",
        instruction: "读取当前 Service Execution 的合法下一步后重试；不要复用已结束的 execution。",
        recovery: [
          { command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前合法动作" },
          { command: `itpay services get ${serviceExecutionID} --json`, reason: "检查执行状态" },
        ],
      });
    }
  });

services
  .command("action")
  .description("Record a service execution action or human handoff result")
  .argument("<service_execution_id>")
  .requiredOption("--action <action_type>")
  .option("--actor-type <actor_type>")
  .option("--actor-id <actor_id>")
  .option("--status <status>", "pending, approved, rejected, expired, or cancelled")
  .option("--candidate <rank>", "select a displayed candidate by its rank", Number)
  .option("--result-item <service_capability_result_item_id>")
  .option("--required-before <step>")
  .option("--input <key=value>", "action input snapshot", collectOption, [])
  .option("--input-json <file>", "JSON object containing the full action input snapshot")
  .option("--json", "output JSON instead of terminal text")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      const recovery = [{ command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前动作要求" }];
      if (options.inputJson && options.input.length > 0) {
        throw new CommandContractError("service_action_invalid", "--input and --input-json cannot be combined", "--input 与 --input-json 只能二选一：嵌套结构用 --input-json <file>，扁平键值用 --input key=value。", recovery);
      }
      const fileInput = options.inputJson ? readInputJsonObject(options.inputJson, "service_action_invalid", recovery) : {};
      await runServicesAction(
        backend,
        serviceExecutionID,
        options.action,
        { ...fileInput, ...parseKeyValueList(options.input) },
        {
          ...(options.actorType ? { actorType: options.actorType } : {}),
          ...(options.actorId ? { actorID: options.actorId } : {}),
          ...(options.status ? { status: options.status } : {}),
          ...(options.candidate !== undefined ? { candidateRank: options.candidate } : {}),
          ...(options.resultItem ? { resultItemID: options.resultItem } : {}),
          ...(options.requiredBefore ? { requiredBefore: options.requiredBefore } : {}),
          jsonOutput: Boolean(options.json),
        },
      );
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_action_failed",
        instruction: "读取当前 Service Execution 的合法 action 后重试；不要猜测状态或候选 ID。",
        recovery: [
          { command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前可选动作" },
          { command: `itpay services get ${serviceExecutionID} --json`, reason: "检查执行状态" },
        ],
      });
    }
  });

services
  .command("quote")
  .description("Prepare a paid service quote without creating a Cart or Checkout")
  .argument("<service_execution_id>")
  .requiredOption("--capability <capability_id>")
  .option("--input <key=value>", "input to lock into the paid service quote", collectOption, [])
  .option("--input-json <file>", "complete flat quote input from the returned template")
  .option("--email <delivery_email>")
  .option("--json", "output compact JSON")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    try {
      const recovery=[{command:`itpay services next ${serviceExecutionID} --json`,reason:"读取原执行当前输入模板"}];
      if(options.inputJson && options.input.length)throw new CommandContractError("capability_input_invalid","--input and --input-json cannot be combined","使用当前完整file_content；本次未提交。",recovery,undefined,{request_sent:false});
      const input=options.inputJson ? readInputJsonObject(options.inputJson,"capability_input_invalid",recovery):parseKeyValueList(options.input);
      await runServicesQuote(
        newBackendClient(config),
        serviceExecutionID,
        options.capability,
        input,
        { ...(options.email ? { email: options.email } : {}), jsonOutput: Boolean(options.json) },
      );
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_quote_failed",
        instruction: "按当前 Execution 的合法付费 capability 和可信输入重试；本次不要自行创建 Cart 或 Checkout。",
        recovery: [{ command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前合法动作" }],
      });
    }
  });

services
 .command("purchase")
 .description("Review, confirm or resume one official page; never requests payment")
 .argument("<service_execution_id>")
 .option("--input-json <file>","complete returned confirmation file; no outer input wrapper")
 .option("--resume","continue the original recorded purchase")
 .option("--timeout <seconds>","total bounded command budget", "60")
 .option("--host <host>")
 .option("--target <target>")
 .option("--locale <locale>","official page language","zh-CN")
 .option("--json")
 .action(async(id:string,options)=>{
  try {
   const config=loadConfig();
   let input: Record<string, unknown> | undefined;
   if (options.inputJson) {
    try { input = readInputJsonObject(options.inputJson, "purchase_input_invalid", []); }
    catch (error) {
     if (!(error instanceof CommandContractError)) throw error;
     throw new CommandContractError(error.code, error.message, "购买确认文件未发送；按当前返回的平面 file_content 修正本地文件后再提交，不要重新查询或建单。", [], undefined, { request_sent: false });
    }
   }
   await runServicesPurchase(newBackendClient(config),config,id,input,{resume:Boolean(options.resume),timeoutSeconds:Number(options.timeout),host:withHost(options.host,config.agentType,options.target),...(config.agentType ? {agentType:config.agentType}:{}),...(options.target ? {target:options.target}:{}),locale:options.locale,jsonOutput:Boolean(options.json)});
  }catch(error){
   if(error instanceof CommandContractError)error=new CommandContractError(error.code,error.message,error.instruction,error.recovery,error.interaction,{...error.result,service_execution_id:id});
   const stop=error instanceof HttpError&&(error.status===401||error.status===403||["purchase_preparation_unsupported","purchase_review_unavailable","purchase_review_expired","purchase_request_conflict"].includes(error.code));
   reportCLIError(error,{jsonOutput:Boolean(options.json),code:"purchase_failed",instruction:stop?"原购买当前不能安全继续；按返回原因停止，不切换下单链或重新创建。":"保留原购买及真实确认；按实际原因继续原 purchase，不重新查询或建单。",recovery:stop?[]:[{command:`itpay services purchase ${id} --resume --json`,reason:"只核对原购买进度，不重放创建"}]});}
 });

services
  .command("checkout")
  .description("Create checkout from a service execution and render the ItPay checkout handoff")
  .argument("<service_execution_id>")
  .option("--capability <capability_id>")
	.option("--input <key=value>", "input to lock into the paid service quote", collectOption, [])
  .option("--input-json <file>", "complete flat locked input from the returned template")
  .option("--email <delivery_email>")
  .option("--resume", "reissue the existing checkout handoff without creating another checkout")
  .option("--host <host>", "client host (terminal, codex, telegram, feishu, lark, ...)")
  .option("--target <target>", "chat id / channel id / open id for IM hosts")
  .option("--qr-format <format>", "unicode|utf8|ansi|terminal")
  .option("--qr-file <path>", "explicit QR file path")
  .option("--locale <locale>", "payment card language: zh-CN|en", "zh-CN")
  .option("--json", "output JSON instead of terminal text")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    const sessionPath = cartSessionPath();
    const session = CartSession.loadFromFile(sessionPath, config.checkoutCurrency);
    try {
      const recovery=[{command:`itpay services next ${serviceExecutionID} --json`,reason:"读取原执行当前输入模板"}];
      if(options.inputJson && options.input.length)throw new CommandContractError("capability_input_invalid","--input and --input-json cannot be combined","使用当前完整file_content；本次未提交。",recovery,undefined,{request_sent:false});
      const input=options.inputJson ? readInputJsonObject(options.inputJson,"capability_input_invalid",recovery):parseKeyValueList(options.input);
      await runServicesCheckout(backend, config, serviceExecutionID, options.capability, {
        ...(options.email ? { email: options.email } : {}),
        lockedInput: input,
        resume: Boolean(options.resume),
        host: withHost(options.host, config.agentType, options.target),
        ...(config.agentType ? { agentType: config.agentType } : {}),
        ...(options.target ? { target: options.target } : {}),
        ...(options.qrFormat ? { qrFormat: options.qrFormat } : {}),
        ...(options.qrFile ? { qrFilePath: options.qrFile } : {}),
        locale: options.locale,
        jsonOutput: Boolean(options.json),
        persistHandoff: (handoff) => {
          session.rememberCheckout({
            checkoutID: handoff.checkoutID,
            displayToken: handoff.displayToken,
            checkoutURL: handoff.checkoutURL,
            serviceExecutionID: handoff.serviceExecutionID,
          });
          session.saveToFile(sessionPath);
        },
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_checkout_failed",
        instruction: "读取当前 Service Execution 后按服务端允许的 capability、输入和交付要求重试；不要创建替代 Checkout。",
        recovery: [
          { command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前合法下一步" },
          { command: `itpay services get ${serviceExecutionID} --json`, reason: "检查 Checkout 与执行状态" },
        ],
      });
    }
  });

services
  .command("list")
  .description("Recover service executions visible to this enrolled device or account")
  .option("--limit <number>", "maximum executions", "10")
  .option("--json", "output compact JSON")
  .action(async (options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runServicesList(backend, { limit: Number.parseInt(options.limit, 10), jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "services_list_failed",
        instruction: "列表读取未完成不代表没有执行；未命中或空列表也不能证明超时创建未发生。保留原请求和已知执行，不改变身份或自动重发。",
        recovery: [
          { command: "itpay services list --limit 10 --json", reason: "仅平台恢复或用户要求时读取当前可见范围" },
        ],
      });
    }
  });

services
  .command("get")
  .description("Read a service execution timeline")
  .argument("<service_execution_id>")
  .option("--json", "output compact JSON")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runServicesGet(backend, serviceExecutionID, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_get_failed",
        instruction: "确认 execution 属于当前设备或账号；不要通过错误差异探测其他账号。",
        recovery: [{ command: "itpay services list --json", reason: "读取当前身份可见的执行" }],
      });
    }
  });

services
  .command("next")
  .description("Show the next recommended agent action for a Service Execution")
  .argument("<service_execution_id>")
  .option("--since-snapshot <snapshot_id>", "delta read: suppress the journey payload when unchanged")
  .option("--timeout <seconds>", "wait up to 120 seconds for a useful result on this execution", (value) => Number(value))
  .option("--json", "output JSON instead of terminal text")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      if (options.timeout !== undefined && (!Number.isInteger(options.timeout) || options.timeout < 0 || options.timeout > 120)) {
        throw new Error("--timeout must be an integer from 0 to 120");
      }
      await runServicesNext(backend, serviceExecutionID, { jsonOutput: Boolean(options.json), sinceSnapshot: options.sinceSnapshot, timeoutSeconds: options.timeout });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_next_failed",
        instruction: "检查 Service Execution 是否属于当前设备或账号，然后读取完整时间线。",
        recovery: [{ command: `itpay services get ${serviceExecutionID} --json`, reason: "检查执行状态与归属" }],
      });
    }
  });

services
  .command("read-result")
  .description("Read saved railway results or human-granted service content")
  .argument("<service_execution_id>")
  .option("--snapshot <snapshot_id>", "Smart: saved snapshot catalog; add --journey for a journey detail. Exact: saved station-pair rows without --snapshot")
  .option("--journey <journey_id>", "rail.progressive.v2: journey id to read")
  .option("--offset <offset>", "saved journey offset", Number, 0)
  .option("--limit <limit>", "rows per page (1-20): Exact 20, Smart 3", Number)
  .option("--all", "read every saved journey page")
  .option("--json", "output JSON instead of terminal text")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runServicesReadResult(backend, serviceExecutionID, { jsonOutput: Boolean(options.json), snapshot: options.snapshot, journey: options.journey,
        offset: options.offset, limit: options.limit, all: Boolean(options.all) });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: error instanceof HttpError && error.code === "agent_access_denied" ? "agent_access_denied" : "service_result_read_failed",
        instruction: error instanceof HttpError && error.code === "agent_access_denied"
          ? "请用户在订单页面重新授权；不要使用开发者权限绕过授权或退款锁。"
          : "读取同一服务的已保存结果；若快照已不可读，先查看该服务当前状态和有效动作。",
        recovery: [{ command: `itpay services next ${serviceExecutionID} --json`, reason: "检查交付模式和 grant 状态" }],
      });
    }
  });

services
  .command("events")
  .description("List redacted service execution events")
  .argument("<service_execution_id>")
  .option("--after-sequence <number>", "return events after this sequence", "0")
  .option("--limit <number>", "maximum events (1-100)", "50")
  .option("--json", "output compact JSON")
  .action(async (serviceExecutionID: string, options) => {
    const config = loadConfig();
    const backend = newBackendClient(config);
    try {
      await runServicesEvents(backend, serviceExecutionID, {
        afterSequence: Number(options.afterSequence),
        limit: Number(options.limit),
        jsonOutput: Boolean(options.json),
      });
    } catch (error) {
      reportCLIError(error, {
        jsonOutput: Boolean(options.json),
        code: "service_events_failed",
        instruction: "确认 execution 属于当前身份；事件只用于诊断，不要据此重放业务步骤。",
        recovery: [
          { command: `itpay services next ${serviceExecutionID} --json`, reason: "读取当前业务动作" },
          { command: "itpay services list --json", reason: "列出当前身份可见执行" },
        ],
      });
    }
  });


registerAgentCommand(program);
registerAPICommands(program);

program.parseAsync(process.argv).catch((error) => {
  reportCLIError(error);
});
