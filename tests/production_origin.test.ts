import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { authStatePath } from "../src/state/auth_storage.js";
import { agentRoot, cartSessionPath, loadConfig, operationID, qualifyBackendCommand, resolveBackendURL, stateDir, taskJournalPath } from "../src/state/config.js";

const apex = "https://itpay.ai";
const legacy = "https://app.itpay.ai";

test("fresh Services state stays on the apex while legacy journals keep their origin", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "itpay-prod-origin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ITPAY_STATE_DIR: root };
  const apexEnv = { ...env, ITPAY_BACKEND_URL: apex + "/" };
  const legacyEnv = { ...env, ITPAY_BACKEND_URL: legacy };
  const apexTask = join(root, "services-itpay.ai", "tasks.json");
  const legacyTask = join(root, "tasks.json");
  assert.equal(resolveBackendURL(env), apex);
  assert.equal(taskJournalPath(env), apexTask);
  const apexOperation = await operationID(loadConfig(env), "same-operation");
  writeFileSync(apexTask, "new-task");
  assert.equal(resolveBackendURL(env), apex);

  writeFileSync(legacyTask, "original-task");
  mkdirSync(join(root, "device"));
  writeFileSync(join(root, "device", "device-private.pem"), "original-fixture");
  assert.equal(resolveBackendURL(env), legacy);
  assert.equal(taskJournalPath(env), legacyTask);
  assert.equal(taskJournalPath(apexEnv), apexTask);
  assert.equal(cartSessionPath(env), join(root, "cart.json"));
  assert.equal(cartSessionPath(apexEnv), join(root, "services-itpay.ai", "cart.json"));
  assert.notEqual(await operationID(loadConfig(env), "same-operation"), apexOperation);
  assert.equal(await operationID(loadConfig(apexEnv), "same-operation"), apexOperation);
  assert.equal(readFileSync(legacyTask, "utf8"), "original-task");
  assert.equal(readFileSync(join(root, "device", "device-private.pem"), "utf8"), "original-fixture");
  assert.equal(readFileSync(apexTask, "utf8"), "new-task");
  for (const [selected, origin] of [[apexEnv, apex], [legacyEnv, legacy]] as const) {
    assert.equal(loadConfig(selected).environment, "production");
    assert.equal(qualifyBackendCommand("itpay setup --json", selected), `ITPAY_BACKEND_URL=${origin} itpay setup --json`);
  }
});

test("preserves pre-cutover login and override bindings and rejects invalid apex origins", (t) => {
  const root = mkdtempSync(join(tmpdir(), "itpay-prod-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ITPAY_STATE_DIR: root };
  const apexLogin = authStatePath(apex, env, "agent-login");
  mkdirSync(dirname(apexLogin));
  writeFileSync(apexLogin, "apex-fixture");
  assert.equal(resolveBackendURL(env), apex);
  writeFileSync(authStatePath(legacy, env, "agent-login"), "legacy-fixture");
  assert.equal(resolveBackendURL(env), legacy);
  const customPath = { ITPAY_TASK_JOURNAL_PATH: join(root, "original-tasks.json") };
  assert.equal(resolveBackendURL({ ...env, ...customPath }), legacy);
  assert.equal(taskJournalPath({ ...env, ...customPath }), customPath.ITPAY_TASK_JOURNAL_PATH);
  assert.throws(() => taskJournalPath({ ...env, ...customPath, ITPAY_BACKEND_URL: apex }), /Keep the original Backend/);
  for (const value of ["http://itpay.ai", "https://itpay.ai.evil.test", "https://itpay.ai:443", "https://itpay.ai/v1", "https://itpay.ai?x=1"]) {
    assert.throws(() => resolveBackendURL({ ...env, ITPAY_BACKEND_URL: value }), /only supports/);
  }
});

test("canonical host state and original request select the same origin after upgrade", (t) => {
  const home = mkdtempSync(join(tmpdir(), "itpay-prod-agent-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, ITPAY_AGENT_TYPE: "muse" };
  const pinnedApex = { ...env, ITPAY_BACKEND_URL: apex };
  const pinnedLegacy = { ...env, ITPAY_BACKEND_URL: legacy };
  const apexRoot = agentRoot("muse", pinnedApex);
  const oldRoot = agentRoot("muse", pinnedLegacy);
  assert.equal(agentRoot("muse", env), apexRoot);
  const apexState = join(apexRoot, "services");
  assert.equal(stateDir(pinnedApex), apexState);
  assert.equal(stateDir({ ...pinnedApex, ITPAY_STATE_DIR: apexState }), apexState);
  mkdirSync(oldRoot, { recursive: true });
  const oldTask = join(oldRoot, "task.json");
  writeFileSync(oldTask, '{"request_id":"original-fixture"}');
  assert.equal(resolveBackendURL(env), legacy);
  assert.equal(agentRoot("muse", env), oldRoot);
  assert.equal(stateDir(env), join(oldRoot, "services"));
  assert.equal(stateDir(pinnedApex), apexState);
  assert.equal(readFileSync(oldTask, "utf8"), '{"request_id":"original-fixture"}');
});
