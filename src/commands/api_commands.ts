import { PRODUCTION_HUB } from "../state/hub_oauth.js";
import {AgentTaskConflict} from "../state/agent_task.js";
import {walletRefund} from "./wallet_refund.js";
import {firstConnection} from './first_connection.js';
import {walletTopup} from "./wallet_topup.js";
import {shelfCategories,shelfList,shelfShow,shelfCall,shelfStatus,resultFileOption} from "./shelf.js";
import { connectHubDevice, hubDeviceStatus, restartHubDevice } from "../state/hub_device.js";
import { hasHubInstallation, selectHubInstallation } from "../state/hub_installation.js";
import {storedHubProfile,hubCredentialKind} from "../state/hub_credentials.js";
import {runAdminCommand} from "./admin.js";
import {TOPUP_INSTRUCTION,runHubAccount,HubTaskRequestError,runHubCredentialsImport,runHubDoctor,runHubWallet} from "./hub.js";
import { Command } from "commander";
import { HttpError } from "../client/http.js";
import {hubErrorDetails} from "../client/hub.js";
import {declaredAgentType,qualifyItPayCommand} from "../state/agent_type.js";
import { hubFailureFacts, hubFailureInstruction, writeCommandEnvelope } from "./hub_guidance.js";

function reportCLIError(error: unknown, contract?: {jsonOutput?: boolean; resultFile?: string; code: string; instruction: string; recovery: Array<{command: string; reason: string}>}): void {
 if(error instanceof AgentTaskConflict){
  writeCommandEnvelope({status:"error",error:{code:"task_conflict",message:error.message},result:{request_id:error.requestID,operation_id:error.operationID},instruction:"同一宿主已有原请求；先只读核对其状态，保留原身份与请求，不并发创建替代调用。",next:{command:`itpay api status ${error.requestID}${resultFileOption(contract?.resultFile)}${contract?.jsonOutput?' --json':''}`,reason:"只读核对当前profile的原请求"},recovery:[]},{jsonOutput:Boolean(contract?.jsonOutput)});process.exitCode=1;return;
 }
 const code=error instanceof HubTaskRequestError?error.code:error instanceof HttpError?error.code:error instanceof Error&&["credential_conflict","show_required","connection_recovery_conflict","connection_recovery_denied","authorization_required","connection_not_saved","connection_verification_pending","credential_persistence_failed"].some(code=>error.message.startsWith(code+":"))?error.message.split(":",1)[0]!:contract?.code??"command_failed";
 let original=false;
 let installed=hasHubInstallation();
 try {
  const profile=storedHubProfile();
  original=Boolean(profile?.consumer_id);
  installed ||= Boolean(profile?.device_approval_id);
 } catch { original=true; }
 const auth=code==="authorization_required"||code==="unauthenticated";
 let key=false;try{key=hubCredentialKind()==="api_key"}catch{/* conflict remains an error */}
 const details=hubErrorDetails(error);
 const facts=hubFailureFacts(code,error instanceof HubTaskRequestError?error.httpStatus:error instanceof HttpError?error.status:undefined,details?.method,details?.itpay_retry_after_seconds);
 const platformRateLimited=facts?.category==="platform_rate_limited";
 if(key&&!platformRateLimited){
  const base=new URL(process.env.ITPAY_HUB_URL??PRODUCTION_HUB);
  const keysURL=base.origin+"/me/keys";
  writeCommandEnvelope({status:"error",error:{code,message:error instanceof Error?error.message:"API Key request failed"},result:{credential_kind:"api_key",keys_url:keysURL,...(error instanceof HubTaskRequestError?error.references:{})},instruction:auth?"当前 API Key 无效或已撤销；到返回的本人密钥页检查，使用安全 stdin 重新导入所选 Key，不发起 OAuth 或退回其他身份。":"当前 Key 的范围、预算或原请求受限；核对具体错误及本人密钥页。保留原凭据和原单，不切换 OAuth 绕过。",next:null,recovery:[]},{jsonOutput:contract?.jsonOutput??process.argv.includes("--json")});process.exitCode=1;return;
 }
 const stop=platformRateLimited||facts?.category==="challenge_or_limit";
 const taskID=error instanceof HubTaskRequestError?error.requestID:undefined;
 const references=error instanceof HubTaskRequestError?error.references:undefined;
 const recover=taskID?{command:qualifyItPayCommand(`itpay api status ${taskID}${resultFileOption(contract?.resultFile)}${contract?.jsonOutput?" --json":""}`,declaredAgentType()),reason:"只读核对同一原请求"}:null;
 writeCommandEnvelope({status:"error",error:{code,message:error instanceof Error?error.message:String(error),...(hubErrorDetails(error)?{details:hubErrorDetails(error)}:{})},...(references||facts?{result:{...references,...facts}}:{}),instruction:platformRateLimited?`ItPay 请求限流，请保留原请求，等待 ${facts.retry_after_seconds} 秒后再按原任务重试。`:stop?"遇到挑战或限流，停止此项并保留原请求。":facts?.category==="read_unavailable"?"当前原单状态读取超时。只读核对原请求，不重复提交。":code==="connection_recovery_conflict"?"已有其他active连接；保留原连接、任务与私有候选，交owner裁决，不替换或撤销其他连接。":code==="connection_recovery_denied"?"原连接恢复未通过；保留原profile、任务及私有恢复材料，不新建connect、不重发业务。":code==="connection_not_saved"?"本次连接校验暂未完成，尚未保存；原有连接未替换。服务恢复后按原配置正常 connect，保留原身份和任务，不重发业务。":code==="connection_verification_pending"?"原连接校验暂未完成；保留原身份和引用，不重新授权、不重发业务。稍后只读核对原任务。":code==="credential_persistence_failed"?"原连接未能安全落盘；停止重试并核对私有存储，不清状态或换身份。":auth&&original?(installed?"原连接失效，请按原安装重新授权并核对原请求。":"原连接失效；按原配置 connect 核对原授权。"):auth?"先完成 ItPay API 正常连接；保留原身份和任务，不要创建替代请求。":["idempotency_conflict","invalid_state"].includes(code)?"原任务记录不一致；保留记录核对，不能修改冻结参数继续发送。":taskID?"原请求尚未取得可用回执；这不代表未到达服务器。保留原请求恢复，不重新调用或购买 credit。":hubFailureInstruction(error,contract?.instruction??"Check the command and current Hub connection; preserve original tasks."),next:stop?null:auth||code==="connection_not_saved"?{command:qualifyItPayCommand(`itpay api connect${installed&&taskID?` --request ${taskID}${resultFileOption(contract?.resultFile)}`:""}${contract?.jsonOutput?" --json":""}`,declaredAgentType()),reason:code==="connection_not_saved"?"本次连接未保存；按原配置完成正常连接":"正常授权后继续原任务"}:["idempotency_conflict","invalid_state","forbidden","publication_changed","credential_revalidation_required","credential_persistence_failed"].includes(code)?null:recover,recovery:stop?[]:auth&&recover?[recover]:contract?.recovery??[]},{jsonOutput:contract?.jsonOutput??process.argv.includes("--json")});
 process.exitCode=1;
}

export function registerAPICommands(program: Command): void {
const hubCmd = program.command("api").alias("hub").description("ItPay API Hub: API prices, balances and charges in credit")
 .addHelpText("after", "\nCredit: 1 credit = CNY 1 equivalent. Quote users in credit; optionally add approximately CNY X. Other payment currencies convert at the frozen purchase-time FX rate. The payment page shows fiat paid; receipts show credit received. Insufficient credit: buy credit on the ItPay website, keeping the original request. Wire currency/atoms and grants remain unchanged.\n")
 .option("--profile <file>","absolute API installation selector")
 .option("--host <host>","payment presentation host")
 .option("--target <target>","trusted host destination for payment presentation");
hubCmd.hook("preAction", (command) => {
  const profile = command.opts().profile as string | undefined;
  if (profile) selectHubInstallation(profile);
});
hubCmd.command("admin <action>").description("Admin imports, credentials and safe acceptance via scoped ItPay Key")
 .option("--input <source>","JSON from stdin (-) or private @file; never secret argv","-").option("--json","output JSON")
 .action(async(action:string,options)=>{try{await runAdminCommand(action,String(options.input));}catch{reportCLIError(new Error("Admin action failed. Check the masked response, key scopes and current administrator role."));}});
hubCmd.command("account").description("Read this connection's own masked account information").option("--json","output JSON").action(async options=>{try{await runHubAccount(Boolean(options.json))}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"account_unavailable",instruction:"保留原连接；当前账号信息暂不可读取。",recovery:[]})}});
hubCmd
  .command("connect [action] [handle]")
  .description("New connections use one unified confirmation page; existing requests keep original recovery")
  .addHelpText("after","\nExample: itpay api --profile /absolute/host/api-profile.json connect --json\nA fresh connection shows one unified page and waits. Pending keeps the same profile/next; connected resumes the original task. Existing request recovery uses its returned --request/continue action.\n")
  .option("--request <id>", "continue the original local API request after authorization")
  .option("--result-file <path>", "save the original request result to a new private absolute file")
  .option("--operation <id>", "look up the buyer-visible quote for an exact operation on a new connection")
  .option("--wait <seconds>", "wait for the same authorization, up to 120 seconds", "120")
  .option("--json", "output JSON")
  .action(async (action: string | undefined, handle: string | undefined, options) => {
    try {
      if (action === "status" && handle === undefined) {
        writeCommandEnvelope({ status: "device_status", result: hubDeviceStatus(), instruction: "当前安装的连接状态。", next: null, recovery: [] }, { jsonOutput: Boolean(options.json) });
        return;
      }
      if (!hasHubInstallation() && !storedHubProfile()?.access_token) {
      throw new Error("Prepare this Agent with setup --api-prefix <absolute host directory> before connecting");
      }
      if (action !== undefined && !(action === "restart" && !handle) && (action !== "continue" || !handle)) {
      throw new Error("Use connect continue <handle> to wait for the original Device authorization");
      }
      const wait = Number(options.wait);
      if (!Number.isInteger(wait) || wait < 0 || wait > 120) throw new Error("Device wait must be between 0 and 120 seconds");
      if(options.operation&&(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(options.operation)||options.request||action!==undefined))throw new Error("invalid_input: an exact operation can prefill only a new connection");
      if(options.resultFile&&!(options.request||action==="continue"))throw new Error("invalid_input: result file requires an original request");
      if(action===undefined&&!options.request&&await firstConnection("api",Boolean(options.json),wait,options.operation))return;
      if(options.operation)throw new Error("invalid_state: use the existing connection for this quote");
      const result = action === "restart" ? await restartHubDevice() : await connectHubDevice(handle, wait, options.request);
      if(result.phase==="connected"&&result.approved_request===true&&result.request_id){
        await shelfCall(undefined,{pending:result.request_id,json:Boolean(options.json),resultFile:options.resultFile});
        return;
      }
      const next = result.phase === "pending" ? {
        command: `itpay api connect continue --wait 120${resultFileOption(options.resultFile)}${options.json ? " --json" : ""} -- ${result.handle}`,
        reason: "等待原授权完成",
      } : result.phase === "connected" && result.request_id ? {
        command: `itpay api status ${result.request_id} --wait 120${resultFileOption(options.resultFile)}${options.json ? " --json" : ""}`,
        reason: "只读核对同一原请求",
      } : null;
      writeCommandEnvelope({
        status: result.phase,
        result,
        instruction: result.phase === "pending" ? "请打开原授权链接，Agent 继续等待。" :
          result.phase === "connected" ? "已核对并保存原账号的连接。" :
            result.phase === "exchange_unknown" ? "兑换结果待核对，保留原连接。" : "本次授权已结束。",
        next,
        recovery: [],
      }, { jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, { jsonOutput: Boolean(options.json), code: "hub_connect_failed", instruction: "确认 API 服务可达并保留原连接。", recovery: [] });
    }
  });


hubCmd.command("categories").description("List market categories, including empty shelves").option("--json","output JSON")
 .action(async options=>{try{await shelfCategories(Boolean(options.json));}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"categories_failed",instruction:"稍后重试分类读取。",recovery:[]});}});
hubCmd.command("list").description("List products from the shared market").option("--category <category>","category ID, slug or label")
 .option("--query <query>","search products").option("--limit <limit>","page size 1..100","20").option("--cursor <cursor>","opaque next page cursor").option("--json","output JSON")
 .action(async options=>{try{await shelfList(options);}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"list_failed",instruction:"核对分类并重试。",recovery:[]});}});
hubCmd.command("show <operation_id>").description("Show purpose, credit price, example and result retention").option("--json","output JSON")
 .action(async(id:string,options)=>{try{if(!/^[A-Za-z0-9_-]{1,200}$/.test(id))throw new Error("invalid_input: invalid operation ID");await shelfShow(id,Boolean(options.json));}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),code:"show_failed",instruction:"使用 list 返回的商品编号。",recovery:[]});}});
hubCmd.command("call [operation_id]").description("Call a shown product or continue the original pending request")
 .option("--credential-mode <mode>","explicit platform supply for a new request").option("--credential-id <id>","explicit My Key reference for a new request; never supply a raw key").option("--input <input>","JSON object, @file or - for stdin").option("--pending <request_id>","continue this installation's original request").option("--result-file <path>","save a terminal result to a new private absolute file").option("--json","output JSON")
 .action(async(id:string|undefined,options)=>{try{if(id&&!/^[A-Za-z0-9_-]{1,200}$/.test(id))throw new Error("invalid_input: invalid operation ID");await shelfCall(id,options);}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),resultFile:options.resultFile,code:"call_failed",instruction:"保留原请求。先 show 查看用途和价格。",recovery:[]});}});
hubCmd.command("status <request_id>").description("Read only the original request, result and credit charge").option("--wait <seconds>","read-only wait for the original request, up to 120 seconds","0").option("--result-file <path>","save a terminal result to a new private absolute file").option("--json","output JSON")
 .action(async(id:string,options)=>{try{if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw new Error("invalid_input: invalid request ID");await shelfStatus(id,Boolean(options.json),Number(options.wait),options.resultFile);}catch(error){reportCLIError(error,{jsonOutput:Boolean(options.json),resultFile:options.resultFile,code:"status_failed",instruction:"保留原请求与安装身份，稍后读取。",recovery:[]});}});
hubCmd.command("credentials").description("Developer credential management")
 .command("import").description("Import a scoped key from stdin").option("--json","output JSON")
 .action(async options=>{try{await runHubCredentialsImport({jsonOutput:Boolean(options.json)});}catch(error){reportCLIError(error);}});
hubCmd
  .command("doctor")
  .description("Check local agent↔hub connectivity, credentials and catalog (read-only)")
  .option("--json", "output JSON")
  .action(async (options) => {
    try {
      await runHubDoctor({ jsonOutput: Boolean(options.json) });
    } catch (error) {
      reportCLIError(error, { jsonOutput: Boolean(options.json), code: "hub_doctor_failed", instruction: "按输出逐条修复本地栈。", recovery: [] });
    }
  });

hubCmd
  .command("wallet")
  .description("Read this account credit balance; an explicit amount prepares its original credit purchase")
  .addHelpText("after",`\n${TOPUP_INSTRUCTION}\nExamples (keep this installation's profile):\n  itpay api wallet --json\n  itpay api wallet --topup 15 --json\n  itpay api wallet --topup 10 --payer-currency USD --json\n  itpay api wallet --refund-latest --json\n  itpay api wallet --refund-latest --refund-request <saved_id> --confirm --json\n  itpay api wallet --refund-status <saved_id> --json\n  itpay api wallet --topup 15 --request <original_request_id> --json\nQuick amounts are shortcuts, not limits. Links identify 当前账号：名字 · 末6位.\n`)
  .option("--refund-latest","preview the latest original wallet credit; --confirm and a saved --refund-request express explicit refund intent")
  .option("--refund-request <request_id>","saved original refund request ID; repeating it only reads the original")
  .option("--refund-status <request_id>","read this installation original refund without submitting")
  .option("--confirm","explicitly confirm the original refund intent; never supplies amount or destination")
  .option("--topup <amount>","purchase a custom credit quantity; server-quoted credit minimum (production 10; approved dev 1); same-order QR or checkout")
  .option("--payer-currency <currency>","CNY (default) or USD for --topup; server-scoped admission and frozen quote apply")
  .option("--topup-status <topup_id>","read the original credit purchase")
  .option("--request <request_id>","retain your original pending API request")
  .option("--no-open","this host does not open a browser; retain the same payment links")
  .option("--usage", "read current Key/Consumer usage; not account-wide")
  .option("--transactions", "read scoped transactions; owner history uses the official page")
  .option("--json", "output JSON")
  .action(async (options) => {
    try {
      if(options.refundLatest||options.refundStatus||options.refundRequest||options.confirm){
        if(options.topup||options.topupStatus||options.payerCurrency||options.request||options.usage||options.transactions)throw Error("invalid_input: refund intent cannot mix with funding, usage or an API task");
        await walletRefund({latest:Boolean(options.refundLatest),request:options.refundRequest,status:options.refundStatus,confirm:Boolean(options.confirm),jsonOutput:Boolean(options.json)});return;
      }
      if(options.topup||options.topupStatus){await walletTopup({topup:options.topup,topupStatus:options.topupStatus,request:options.request,payerCurrency:options.payerCurrency,noOpen:options.open===false,jsonOutput:Boolean(options.json)});return;}
      if(options.payerCurrency)throw Error("invalid_input: --payer-currency requires --topup");
      await runHubWallet({ jsonOutput: Boolean(options.json),usage:Boolean(options.usage),transactions:Boolean(options.transactions) });
    } catch (error) {
      reportCLIError(error, { jsonOutput: Boolean(options.json), code: "hub_wallet_failed", instruction: "确认原安装的连接身份。", recovery: [] });
    }
  });


}
