import {
  STORES,
  inspectMigrationState,
  migrateV1ToV2,
  openV1Database,
} from "./indexeddb-migration.mjs";

const databaseName = "daily-assistant-stage3-device-harness";
const output = document.querySelector("#output");
const statusLine = document.querySelector("#status-line");
let evidence = null;

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("INDEXEDDB_REQUEST_FAILED"));
  });
}

function transactionComplete(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new DOMException("Transaction failed", "AbortError"));
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException("Transaction aborted", "AbortError"));
  });
}

function fixture() {
  const entities = Array.from({ length: 50 }, (_, index) => ({
    userId: index < 30 ? "device-user-a" : "device-user-b",
    entityType: index % 3 === 0 ? "REMINDER" : "TASK",
    id: `entity-${index}`,
    data: {
      title: `真机迁移-${index}`,
      nested: { beta: index, alpha: `中文-${index}` },
      items: [
        { id: "a", value: index },
        { id: "b", value: index + 1 },
      ],
    },
    pending: index % 4 === 0,
    updatedAt: new Date(Date.UTC(2026, 7, 8, 0, index)).toISOString(),
  }));
  const pending = Array.from({ length: 10 }, (_, index) => ({
    id: `mutation-${index}`,
    userId: index < 6 ? "device-user-a" : "device-user-b",
    entityType: "TASK",
    action: "CREATE",
    entityId: null,
    localId: `local-${index}`,
    payload: { title: `待同步-${index}`, secret: `secret-${index}` },
    version: null,
    status: "PENDING",
    errorCode: null,
    errorMessage: null,
    current: null,
    createdAt: Date.now() + index,
  }));
  return { entities, pending };
}

function manualDeviceInfo() {
  return {
    deviceModel: document.querySelector("#device-model").value.trim() || null,
    osVersion: document.querySelector("#os-version").value.trim() || null,
    browserVersion: document.querySelector("#browser-version").value.trim() || null,
    testMode: document.querySelector("#test-mode").value,
    testerNotes: document.querySelector("#tester-notes").value.trim() || null,
  };
}

async function collectEnvironment() {
  const estimate = await navigator.storage?.estimate?.();
  const persisted = await navigator.storage?.persisted?.();
  return {
    timestamp: new Date().toISOString(),
    location: location.href,
    secureContext: window.isSecureContext,
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    language: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    standaloneMedia: matchMedia("(display-mode: standalone)").matches,
    navigatorStandalone: navigator.standalone ?? null,
    online: navigator.onLine,
    serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller),
    storageEstimate: estimate
      ? { usage: estimate.usage ?? null, quota: estimate.quota ?? null }
      : null,
    storagePersisted: persisted ?? null,
    indexedDBAvailable: Boolean(window.indexedDB),
    webCryptoAvailable: Boolean(window.crypto?.subtle),
    manual: manualDeviceInfo(),
  };
}

async function deleteDatabase() {
  await requestResult(indexedDB.deleteDatabase(databaseName));
}

async function seedV1() {
  const source = fixture();
  const database = await openV1Database(indexedDB, databaseName);
  const transaction = database.transaction(
    [STORES.kv, STORES.entitiesV1, STORES.pendingV1],
    "readwrite",
  );
  transaction.objectStore(STORES.kv).put({ key: "activeSchema", value: "v1" });
  for (const row of source.entities) transaction.objectStore(STORES.entitiesV1).put(row);
  for (const row of source.pending) transaction.objectStore(STORES.pendingV1).put(row);
  await transactionComplete(transaction);
  database.close();
  return source;
}

function validateState(state, source) {
  const assertions = {
    activeSchemaV2: state.activeSchema === "v2",
    journalActive: state.journal?.status === "ACTIVE",
    sourceEntityCount: state.sourceEntities.length === source.entities.length,
    sourcePendingCount: state.sourcePending.length === source.pending.length,
    targetEntityCount: state.targetEntities.length === source.entities.length,
    targetPendingCount: state.targetPending.length === source.pending.length,
    accountKeyCount: state.keys.length === 2,
    storedKeysAreCryptoKey:
      state.keys.length === 2 &&
      state.keys.every(
        (row) =>
          row.key instanceof CryptoKey &&
          row.key.type === "secret" &&
          row.key.extractable === false,
      ),
    encryptedEntityPayload:
      state.targetEntities.length > 0 &&
      state.targetEntities.every(
        (row) => !("data" in row) && row.envelope?.scheme === "AES-256-GCM",
      ),
    encryptedPendingPayload:
      state.targetPending.length > 0 &&
      state.targetPending.every(
        (row) => !("payload" in row) && row.envelope?.scheme === "AES-256-GCM",
      ),
  };
  return { assertions, passed: Object.values(assertions).every(Boolean) };
}

function render(value, status = null) {
  output.textContent = JSON.stringify(value, null, 2);
  if (status) {
    statusLine.textContent = status.text;
    statusLine.dataset.state = status.state;
  }
}

function setBusy(busy) {
  for (const button of document.querySelectorAll("button")) button.disabled = busy;
}

async function runMigration({ preservePrevious = false } = {}) {
  setBusy(true);
  render({ status: "RUNNING" }, { text: "迁移执行中…", state: "running" });
  try {
    await deleteDatabase();
    const source = await seedV1();
    const startedAt = performance.now();
    const migration = await migrateV1ToV2({
      indexedDB,
      cryptoProvider: crypto,
      databaseName,
      deviceId: "real-device-harness",
      batchSize: 5,
    });
    const durationMs = performance.now() - startedAt;
    const state = await inspectMigrationState({ indexedDB, databaseName });
    const validation = validateState(state, source);
    const run = {
      timestamp: new Date().toISOString(),
      migration,
      durationMs,
      validation,
      counts: {
        sourceEntities: state.sourceEntities.length,
        sourcePending: state.sourcePending.length,
        targetEntities: state.targetEntities.length,
        targetPending: state.targetPending.length,
        keys: state.keys.length,
      },
    };
    const previous = preservePrevious
      ? JSON.parse(localStorage.getItem("stage3-device-evidence") ?? "null")
      : null;
    evidence = {
      test: "stage3-real-device-v1-to-v2",
      harnessVersion: "2026-08-08-pages-1",
      environment: await collectEnvironment(),
      runs: [...(previous?.runs ?? []), run],
      latest: run,
      reopen: previous?.reopen ?? null,
    };
    localStorage.setItem("stage3-device-evidence", JSON.stringify(evidence));
    render(evidence, {
      text: validation.passed ? "本轮迁移通过" : "本轮迁移未通过",
      state: validation.passed ? "passed" : "failed",
    });
    return run;
  } finally {
    setBusy(false);
  }
}

async function runTenRounds() {
  setBusy(true);
  const rounds = [];
  try {
    localStorage.removeItem("stage3-device-evidence");
    for (let index = 0; index < 10; index += 1) {
      render(
        { status: "STRESS_RUNNING", round: index + 1, completed: rounds.length },
        { text: `连续测试 ${index + 1}/10…`, state: "running" },
      );
      await deleteDatabase();
      const source = await seedV1();
      const startedAt = performance.now();
      const migration = await migrateV1ToV2({
        indexedDB,
        cryptoProvider: crypto,
        databaseName,
        deviceId: "real-device-harness",
        batchSize: 5,
      });
      const state = await inspectMigrationState({ indexedDB, databaseName });
      const validation = validateState(state, source);
      rounds.push({
        round: index + 1,
        durationMs: performance.now() - startedAt,
        status: migration.status,
        passed: validation.passed,
        assertions: validation.assertions,
      });
      if (!validation.passed) break;
    }
    const passed = rounds.length === 10 && rounds.every((round) => round.passed);
    evidence = {
      test: "stage3-real-device-10-round-stress",
      harnessVersion: "2026-08-08-pages-1",
      environment: await collectEnvironment(),
      requestedRounds: 10,
      completedRounds: rounds.length,
      passedRounds: rounds.filter((round) => round.passed).length,
      failedRounds: rounds.filter((round) => !round.passed).length,
      passed,
      rounds,
    };
    localStorage.setItem("stage3-device-evidence", JSON.stringify(evidence));
    render(evidence, {
      text: passed ? "连续10轮全部通过" : "连续测试存在失败",
      state: passed ? "passed" : "failed",
    });
  } finally {
    setBusy(false);
  }
}

async function reopenVerification() {
  setBusy(true);
  try {
    const state = await inspectMigrationState({ indexedDB, databaseName });
    const previous = JSON.parse(localStorage.getItem("stage3-device-evidence") ?? "null");
    const result = {
      test: "stage3-real-device-reopen",
      environment: await collectEnvironment(),
      previousEvidencePresent: Boolean(previous),
      activeSchema: state.activeSchema,
      journalStatus: state.journal?.status ?? null,
      counts: {
        sourceEntities: state.sourceEntities.length,
        sourcePending: state.sourcePending.length,
        targetEntities: state.targetEntities.length,
        targetPending: state.targetPending.length,
        keys: state.keys.length,
      },
      storedKeysAreCryptoKey:
        state.keys.length === 2 && state.keys.every((row) => row.key instanceof CryptoKey),
      passed:
        state.activeSchema === "v2" &&
        state.journal?.status === "ACTIVE" &&
        state.targetEntities.length === 50 &&
        state.targetPending.length === 10 &&
        state.keys.length === 2 &&
        state.keys.every((row) => row.key instanceof CryptoKey),
    };
    evidence = { ...(previous ?? {}), reopen: result };
    localStorage.setItem("stage3-device-evidence", JSON.stringify(evidence));
    render(evidence, {
      text: result.passed ? "关闭重开验证通过" : "关闭重开验证未通过",
      state: result.passed ? "passed" : "failed",
    });
  } finally {
    setBusy(false);
  }
}

function exportEvidence() {
  const value = evidence ?? JSON.parse(localStorage.getItem("stage3-device-evidence") ?? "null");
  if (!value) {
    render({ error: "NO_EVIDENCE_TO_EXPORT" }, { text: "暂无可导出证据", state: "failed" });
    return;
  }
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `stage3-device-evidence-${Date.now()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function handleError(error) {
  render(
    { status: "FAILED", name: error.name, message: error.message, stack: error.stack ?? null },
    { text: `${error.name}: ${error.message}`, state: "failed" },
  );
  setBusy(false);
}

document.querySelector("#run").addEventListener("click", () => runMigration().catch(handleError));
document.querySelector("#stress").addEventListener("click", () => runTenRounds().catch(handleError));
document.querySelector("#reopen").addEventListener("click", () => reopenVerification().catch(handleError));
document.querySelector("#clear").addEventListener("click", () => {
  setBusy(true);
  deleteDatabase()
    .then(() => {
      localStorage.removeItem("stage3-device-evidence");
      evidence = null;
      render({ status: "CLEARED" }, { text: "测试数据已清除", state: "idle" });
    })
    .catch(handleError)
    .finally(() => setBusy(false));
});
document.querySelector("#export").addEventListener("click", exportEvidence);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch((error) => {
    console.warn("Service worker registration failed", error);
  });
}

collectEnvironment()
  .then((environment) =>
    render(
      {
        status: "READY",
        environment,
        instructions: "先填写设备信息，再运行完整迁移或连续10轮测试。",
      },
      { text: "页面已就绪", state: "idle" },
    ),
  )
  .catch(handleError);
