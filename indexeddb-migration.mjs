const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const DATABASE_VERSION_V1 = 1;
export const DATABASE_VERSION_V2 = 2;
export const MIGRATION_ID = "v1-to-v2";

export const STORES = Object.freeze({
  kv: "kv",
  entitiesV1: "entities",
  pendingV1: "pending",
  entitiesV2: "entities_v2",
  pendingV2: "pending_v2",
  keys: "crypto_keys",
  journal: "migration_journal",
});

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
      reject(
        transaction.error ??
          new DOMException("IndexedDB transaction failed", "AbortError"),
      );
    transaction.onabort = () =>
      reject(
        transaction.error ??
          new DOMException("IndexedDB transaction aborted", "AbortError"),
      );
  });
}

function openDatabase(indexedDB, name, version, onUpgrade) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = (event) => onUpgrade(request.result, event);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error ?? new Error("INDEXEDDB_OPEN_FAILED"));
    request.onblocked = () => reject(new Error("INDEXEDDB_OPEN_BLOCKED"));
  });
}

function createV1Stores(database) {
  if (!database.objectStoreNames.contains(STORES.kv)) {
    database.createObjectStore(STORES.kv, { keyPath: "key" });
  }
  if (!database.objectStoreNames.contains(STORES.entitiesV1)) {
    const store = database.createObjectStore(STORES.entitiesV1, {
      keyPath: ["userId", "entityType", "id"],
    });
    store.createIndex("userEntityType", ["userId", "entityType"], {
      unique: false,
    });
  }
  if (!database.objectStoreNames.contains(STORES.pendingV1)) {
    const store = database.createObjectStore(STORES.pendingV1, {
      keyPath: "id",
    });
    store.createIndex("userId", "userId", { unique: false });
    store.createIndex("createdAt", "createdAt", { unique: false });
  }
}

function createV2Stores(database) {
  if (!database.objectStoreNames.contains(STORES.entitiesV2)) {
    const store = database.createObjectStore(STORES.entitiesV2, {
      keyPath: ["userId", "entityType", "id"],
    });
    store.createIndex("userEntityType", ["userId", "entityType"], {
      unique: false,
    });
    store.createIndex("keyId", "envelope.keyId", { unique: false });
  }
  if (!database.objectStoreNames.contains(STORES.pendingV2)) {
    const store = database.createObjectStore(STORES.pendingV2, {
      keyPath: "id",
    });
    store.createIndex("userId", "userId", { unique: false });
    store.createIndex("createdAt", "createdAt", { unique: false });
    store.createIndex("keyId", "envelope.keyId", { unique: false });
  }
  if (!database.objectStoreNames.contains(STORES.keys)) {
    const store = database.createObjectStore(STORES.keys, {
      keyPath: "keyId",
    });
    store.createIndex("userId", "userId", { unique: false });
  }
  if (!database.objectStoreNames.contains(STORES.journal)) {
    database.createObjectStore(STORES.journal, { keyPath: "id" });
  }
}

export function openV1Database(indexedDB, name) {
  return openDatabase(indexedDB, name, DATABASE_VERSION_V1, (database) => {
    createV1Stores(database);
  });
}

export function openV2Database(indexedDB, name) {
  return openDatabase(indexedDB, name, DATABASE_VERSION_V2, (database) => {
    createV1Stores(database);
    createV2Stores(database);
  });
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalize(value, seen = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("NON_FINITE_NUMBER_NOT_SUPPORTED");
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("CYCLIC_VALUE_NOT_SUPPORTED");
    seen.add(value);
    const result = value.map((item) => canonicalize(item, seen));
    seen.delete(value);
    return result;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new TypeError("CYCLIC_VALUE_NOT_SUPPORTED");
    seen.add(value);
    const result = {};
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      if (["undefined", "function", "symbol", "bigint"].includes(typeof child)) {
        throw new TypeError(`UNSUPPORTED_VALUE_AT_KEY:${key}`);
      }
      result[key] = canonicalize(child, seen);
    }
    seen.delete(value);
    return result;
  }
  throw new TypeError("ONLY_JSON_COMPATIBLE_PLAIN_VALUES_SUPPORTED");
}

async function stableJsonSha256(value, cryptoProvider) {
  const bytes = textEncoder.encode(JSON.stringify(canonicalize(value)));
  const digest = await cryptoProvider.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function base64UrlToBytes(value) {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function buildKeyId(userId, deviceId) {
  return [
    "daily-assistant-key",
    encodeURIComponent(userId),
    encodeURIComponent(deviceId),
    "v1",
  ].join(":");
}

function buildAdditionalData({ userId, keyId, recordType, recordId }) {
  return textEncoder.encode(
    JSON.stringify({
      app: "daily-assistant",
      schemeVersion: 1,
      userId,
      keyId,
      recordType,
      recordId,
    }),
  );
}

async function generateDeviceKey(cryptoProvider) {
  return cryptoProvider.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptJson({
  cryptoProvider,
  key,
  keyId,
  userId,
  recordType,
  recordId,
  value,
}) {
  const iv = cryptoProvider.getRandomValues(new Uint8Array(12));
  const additionalData = buildAdditionalData({
    userId,
    keyId,
    recordType,
    recordId,
  });
  const ciphertext = await cryptoProvider.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key,
    textEncoder.encode(JSON.stringify(value)),
  );
  return {
    scheme: "AES-256-GCM",
    schemeVersion: 1,
    keyId,
    userId,
    recordType,
    recordId,
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
  };
}

async function decryptJson({ cryptoProvider, key, envelope }) {
  const plaintext = await cryptoProvider.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64UrlToBytes(envelope.iv),
      additionalData: buildAdditionalData(envelope),
      tagLength: 128,
    },
    key,
    base64UrlToBytes(envelope.ciphertext),
  );
  return JSON.parse(textDecoder.decode(plaintext));
}

async function readSource(database) {
  const transaction = database.transaction(
    [STORES.entitiesV1, STORES.pendingV1],
    "readonly",
  );
  const entityRequest = transaction.objectStore(STORES.entitiesV1).getAll();
  const pendingRequest = transaction.objectStore(STORES.pendingV1).getAll();
  const [entities, pending] = await Promise.all([
    requestResult(entityRequest),
    requestResult(pendingRequest),
  ]);
  await transactionComplete(transaction);
  return { entities, pending };
}

async function putRows(database, storeName, rows) {
  if (rows.length === 0) return;
  const transaction = database.transaction(storeName, "readwrite");
  const store = transaction.objectStore(storeName);
  for (const row of rows) store.put(row);
  await transactionComplete(transaction);
}

async function clearShadow(database, reason) {
  const transaction = database.transaction(
    [STORES.entitiesV2, STORES.pendingV2, STORES.keys, STORES.journal, STORES.kv],
    "readwrite",
  );
  transaction.objectStore(STORES.entitiesV2).clear();
  transaction.objectStore(STORES.pendingV2).clear();
  transaction.objectStore(STORES.keys).clear();
  transaction.objectStore(STORES.journal).put({
    id: MIGRATION_ID,
    status: "ROLLED_BACK",
    reason,
    activeSchema: "v1",
    updatedAt: new Date().toISOString(),
  });
  transaction.objectStore(STORES.kv).put({ key: "activeSchema", value: "v1" });
  await transactionComplete(transaction);
}

async function readAllMigrationState(database) {
  const transaction = database.transaction(
    [
      STORES.kv,
      STORES.entitiesV1,
      STORES.pendingV1,
      STORES.entitiesV2,
      STORES.pendingV2,
      STORES.keys,
      STORES.journal,
    ],
    "readonly",
  );
  const requests = {
    schema: transaction.objectStore(STORES.kv).get("activeSchema"),
    sourceEntities: transaction.objectStore(STORES.entitiesV1).getAll(),
    sourcePending: transaction.objectStore(STORES.pendingV1).getAll(),
    targetEntities: transaction.objectStore(STORES.entitiesV2).getAll(),
    targetPending: transaction.objectStore(STORES.pendingV2).getAll(),
    keys: transaction.objectStore(STORES.keys).getAll(),
    journal: transaction.objectStore(STORES.journal).get(MIGRATION_ID),
  };
  const [schema, sourceEntities, sourcePending, targetEntities, targetPending, keys, journal] =
    await Promise.all(Object.values(requests).map(requestResult));
  await transactionComplete(transaction);
  return {
    activeSchema: schema?.value ?? null,
    sourceEntities,
    sourcePending,
    targetEntities,
    targetPending,
    keys,
    journal: journal ?? null,
  };
}

export async function inspectMigrationState({ indexedDB, databaseName }) {
  const database = await openV2Database(indexedDB, databaseName);
  try {
    return await readAllMigrationState(database);
  } finally {
    database.close();
  }
}

export async function migrateV1ToV2({
  indexedDB,
  cryptoProvider,
  databaseName,
  deviceId,
  batchSize = 20,
}) {
  const database = await openV2Database(indexedDB, databaseName);
  const startedAt = Date.now();
  try {
    const source = await readSource(database);
    const users = [...new Set([
      ...source.entities.map((row) => row.userId),
      ...source.pending.map((row) => row.userId),
    ])];

    const keyRows = [];
    for (const userId of users) {
      const key = await generateDeviceKey(cryptoProvider);
      keyRows.push({
        keyId: buildKeyId(userId, deviceId),
        userId,
        deviceId,
        keyVersion: 1,
        key,
        createdAt: new Date().toISOString(),
      });
    }
    await putRows(database, STORES.keys, keyRows);
    const keyMap = new Map(keyRows.map((row) => [row.userId, row]));

    const encryptedEntities = [];
    for (const row of source.entities) {
      const keyRow = keyMap.get(row.userId);
      encryptedEntities.push({
        userId: row.userId,
        entityType: row.entityType,
        id: row.id,
        pending: row.pending,
        updatedAt: row.updatedAt,
        envelope: await encryptJson({
          cryptoProvider,
          key: keyRow.key,
          keyId: keyRow.keyId,
          userId: row.userId,
          recordType: "SYNC_ENTITY",
          recordId: `${row.entityType}:${row.id}`,
          value: { data: row.data },
        }),
      });
    }

    const encryptedPending = [];
    for (const row of source.pending) {
      const keyRow = keyMap.get(row.userId);
      encryptedPending.push({
        id: row.id,
        userId: row.userId,
        entityType: row.entityType,
        action: row.action,
        entityId: row.entityId,
        localId: row.localId,
        version: row.version,
        status: row.status,
        createdAt: row.createdAt,
        envelope: await encryptJson({
          cryptoProvider,
          key: keyRow.key,
          keyId: keyRow.keyId,
          userId: row.userId,
          recordType: "PENDING_MUTATION",
          recordId: row.id,
          value: {
            payload: row.payload,
            errorCode: row.errorCode,
            errorMessage: row.errorMessage,
            current: row.current,
          },
        }),
      });
    }

    for (let offset = 0; offset < encryptedEntities.length; offset += batchSize) {
      await putRows(
        database,
        STORES.entitiesV2,
        encryptedEntities.slice(offset, offset + batchSize),
      );
    }
    for (let offset = 0; offset < encryptedPending.length; offset += batchSize) {
      await putRows(
        database,
        STORES.pendingV2,
        encryptedPending.slice(offset, offset + batchSize),
      );
    }

    const state = await readAllMigrationState(database);
    if (
      state.targetEntities.length !== source.entities.length ||
      state.targetPending.length !== source.pending.length ||
      state.keys.length !== users.length
    ) {
      throw new Error("MIGRATION_COUNT_MISMATCH");
    }

    const storedKeys = new Map(state.keys.map((row) => [row.keyId, row]));
    const sourceEntityMap = new Map(
      source.entities.map((row) => [`${row.userId}:${row.entityType}:${row.id}`, row]),
    );
    for (const target of state.targetEntities) {
      const sourceRow = sourceEntityMap.get(
        `${target.userId}:${target.entityType}:${target.id}`,
      );
      const keyRow = storedKeys.get(target.envelope.keyId);
      const decrypted = await decryptJson({
        cryptoProvider,
        key: keyRow.key,
        envelope: target.envelope,
      });
      const [sourceHash, targetHash] = await Promise.all([
        stableJsonSha256({ data: sourceRow.data }, cryptoProvider),
        stableJsonSha256(decrypted, cryptoProvider),
      ]);
      if (sourceHash !== targetHash) throw new Error("MIGRATION_ENTITY_HASH_MISMATCH");
    }

    const sourcePendingMap = new Map(source.pending.map((row) => [row.id, row]));
    for (const target of state.targetPending) {
      const sourceRow = sourcePendingMap.get(target.id);
      const keyRow = storedKeys.get(target.envelope.keyId);
      const decrypted = await decryptJson({
        cryptoProvider,
        key: keyRow.key,
        envelope: target.envelope,
      });
      const expected = {
        payload: sourceRow.payload,
        errorCode: sourceRow.errorCode,
        errorMessage: sourceRow.errorMessage,
        current: sourceRow.current,
      };
      const [sourceHash, targetHash] = await Promise.all([
        stableJsonSha256(expected, cryptoProvider),
        stableJsonSha256(decrypted, cryptoProvider),
      ]);
      if (sourceHash !== targetHash) throw new Error("MIGRATION_PENDING_HASH_MISMATCH");
    }

    const activation = database.transaction([STORES.kv, STORES.journal], "readwrite");
    activation.objectStore(STORES.kv).put({ key: "activeSchema", value: "v2" });
    activation.objectStore(STORES.journal).put({
      id: MIGRATION_ID,
      status: "ACTIVE",
      activeSchema: "v2",
      sourceEntityCount: source.entities.length,
      sourcePendingCount: source.pending.length,
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await transactionComplete(activation);

    return {
      status: "COMPLETED",
      activeSchema: "v2",
      entityCount: source.entities.length,
      pendingCount: source.pending.length,
      keyCount: users.length,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    try {
      await clearShadow(database, `${error.name}:${error.message}`);
    } catch {
      // Preserve the original error in the returned evidence.
    }
    return {
      status: "ROLLED_BACK",
      activeSchema: "v1",
      errorName: error.name,
      error: error.message,
      recoverable: true,
      userAction: "CLEAR_TEST_DATA_AND_RETRY",
    };
  } finally {
    database.close();
  }
}
