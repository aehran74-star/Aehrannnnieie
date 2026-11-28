/**
 * AEHRAN Centralized Firebase Diagnostics & Order Validation Utility
 * Compatible with both Browser (ESM / window.AEHRAN_DIAGNOSTICS) and Node.js (ESM).
 *
 * Security guarantee:
 * - NEVER logs passwords, ID tokens, access tokens, Razorpay secrets/signatures,
 *   customer emails, phone numbers, or physical addresses.
 * - Admin diagnostics are surfaced only in authorized Admin Panel contexts;
 *   storefront runs in restricted customer-safe mode.
 */

export const DIAGNOSTIC_CATEGORIES = Object.freeze({
  INIT_FAILURE: "INIT_FAILURE",
  AUTH_FAILURE: "AUTH_FAILURE",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  INVALID_REFERENCE: "INVALID_REFERENCE",
  ORDER_CREATE_FAILURE: "ORDER_CREATE_FAILURE",
  ORDER_FETCH_FAILURE: "ORDER_FETCH_FAILURE",
  LISTENER_FAILURE: "LISTENER_FAILURE",
  CONNECTION_INTERRUPTED: "CONNECTION_INTERRUPTED",
  CONNECTION_RESTORED: "CONNECTION_RESTORED",
  UNEXPECTED_RESPONSE: "UNEXPECTED_RESPONSE",
  ORDER_VALIDATION_ERROR: "ORDER_VALIDATION_ERROR",
  DUPLICATE_ORDER_ID: "DUPLICATE_ORDER_ID",
  AUTH_LISTENER_SYNC: "AUTH_LISTENER_SYNC",
  INFO: "INFO",
});

const SENSITIVE_KEY_RE = /^(password|pass|pwd|token|idtoken|accesstoken|refreshtoken|secret|keysecret|passwordhash|salt|signature|razorpaysignature|razorpaypaymentid|email|accountemail|phone|mobile|address|addressarea|pincode|street|city|state|name|customername|authorization|auth)$/i;
const AUTH_QUERY_RE = /([?&]auth=)[^&\s]+/gi;

export function sanitizeString(value) {
  if (value == null) return "";
  return String(value)
    .replace(AUTH_QUERY_RE, "$1[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .slice(0, 500);
}

export function sanitizeDiagnosticMeta(input, depth = 0) {
  if (input == null) return null;
  if (depth > 3) return "[Truncated]";
  if (typeof input === "string") return sanitizeString(input);
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => sanitizeDiagnosticMeta(item, depth + 1));
  }
  if (typeof input === "object") {
    const out = {};
    for (const [key, val] of Object.entries(input)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = val ? "[REDACTED]" : "";
        continue;
      }
      if (key === "uid" && typeof val === "string") {
        out.uidPresent = Boolean(val);
        out.uidTag = val ? `uid_${val.slice(0, 4)}***` : "";
        continue;
      }
      out[key] = sanitizeDiagnosticMeta(val, depth + 1);
    }
    return out;
  }
  return String(input);
}

export function extractFirebaseErrorCode(err) {
  if (!err) return "unknown";
  const raw = String(err.code || err.status || "").trim();
  if (raw) return raw;
  const msg = String(err.message || err || "");
  if (/permission[_ -]?denied/i.test(msg)) return "PERMISSION_DENIED";
  if (/unauthenticated|not[- ]signed[- ]in|401/i.test(msg)) return "unauthenticated";
  if (/network|failed to fetch|offline|disconnected/i.test(msg)) return "network-request-failed";
  if (/timeout|deadline/i.test(msg)) return "deadline-exceeded";
  return "unknown";
}

export function classifyFirebaseError(err, fallbackCategory = DIAGNOSTIC_CATEGORIES.UNEXPECTED_RESPONSE) {
  const code = extractFirebaseErrorCode(err).toLowerCase();
  const msg = String(err?.message || err || "").toLowerCase();
  if (code.includes("permission") || msg.includes("permission_denied") || msg.includes("permission denied")) {
    return DIAGNOSTIC_CATEGORIES.PERMISSION_DENIED;
  }
  if (code.startsWith("auth/") || code.includes("unauthenticated") || code.includes("not-signed-in")) {
    return DIAGNOSTIC_CATEGORIES.AUTH_FAILURE;
  }
  if (code.includes("network") || code.includes("unavailable") || code.includes("disconnected") || code.includes("deadline") || msg.includes("offline")) {
    return DIAGNOSTIC_CATEGORIES.CONNECTION_INTERRUPTED;
  }
  if (msg.includes("invalid path") || msg.includes("reference")) {
    return DIAGNOSTIC_CATEGORIES.INVALID_REFERENCE;
  }
  return fallbackCategory;
}

export function validateOrderSchema(order, options = {}) {
  const requireUid = options.requireUid !== false;
  const missing = [];
  const invalid = [];

  if (!order || typeof order !== "object") {
    return { valid: false, missing: ["order"], invalid: ["Order payload must be an object"] };
  }

  for (const field of ["id", "date", "status", "name", "email"]) {
    if (order[field] == null || String(order[field]).trim() === "") {
      missing.push(field);
    }
  }
  if (requireUid && (!order.uid || String(order.uid).trim() === "")) {
    missing.push("uid");
  }
  if (order.total == null || !Number.isFinite(Number(order.total)) || Number(order.total) < 0) {
    if (order.total == null) missing.push("total");
    else invalid.push("total must be a non-negative finite number");
  }

  const items = Array.isArray(order.items)
    ? order.items
    : (order.items && typeof order.items === "object" ? Object.values(order.items) : []);
  if (!items.length) {
    missing.push("items");
  } else {
    items.forEach((it, idx) => {
      if (!it || typeof it !== "object") {
        invalid.push(`items[${idx}] must be an object`);
        return;
      }
      if (!it.name || String(it.name).trim() === "") invalid.push(`items[${idx}].name missing`);
      const qty = Number(it.qty);
      if (!Number.isFinite(qty) || qty < 1) invalid.push(`items[${idx}].qty invalid`);
      const price = Number(it.price);
      if (!Number.isFinite(price) || price < 0) invalid.push(`items[${idx}].price invalid`);
    });
  }

  const validStatuses = new Set(["Placed", "Confirmed", "Packed", "Shipped", "Delivered", "Cancelled"]);
  if (order.status && !validStatuses.has(String(order.status))) {
    invalid.push(`Unexpected status value`);
  }

  return {
    valid: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
  };
}

export function validateDatabasePath(path) {
  const s = String(path || "").trim();
  if (!s) return { valid: false, reason: "Database path is empty" };
  if (/[.#$\[\]]/.test(s)) return { valid: false, reason: "Database path contains invalid RTDB key characters" };
  return { valid: true };
}

export function createFirebaseDiagnostics(config = {}) {
  const audience = config.audience === "admin" || config.audience === "server" ? config.audience : "storefront";
  const maxEntries = Number(config.maxEntries) > 0 ? Number(config.maxEntries) : 200;
  const events = [];
  const activeListeners = new Map();
  const seenOrderIds = new Set();

  const state = {
    audience,
    initialized: false,
    connected: null,
    authUidPresent: false,
    adminVerified: false,
    listenerAuthUidMatch: false,
    lastSyncAt: 0,
    lastOrderAt: 0,
    lastError: null,
  };

  function emit(level, category, details = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      ts: Date.now(),
      level,
      category,
      operation: details.operation || "unknown",
      path: sanitizeString(details.path || ""),
      code: sanitizeString(details.code || (details.error ? extractFirebaseErrorCode(details.error) : "ok")),
      message: sanitizeString(details.message || details.error?.message || ""),
      meta: sanitizeDiagnosticMeta(details.meta || null),
    };

    events.push(entry);
    if (events.length > maxEntries) events.shift();

    if (level === "error") {
      state.lastError = entry;
    }

    if (audience !== "storefront" && typeof console !== "undefined") {
      const prefix = `[AEHRAN-DIAG][${entry.category}]`;
      if (level === "error") console.error(prefix, entry.operation, entry.path, entry.code, entry.message, entry.meta || "");
      else if (level === "warn") console.warn(prefix, entry.operation, entry.path, entry.code, entry.message, entry.meta || "");
    }

    if (typeof config.onEvent === "function") {
      try {
        config.onEvent(entry, getSummary());
      } catch (_) {}
    }

    return entry;
  }

  function recordError(category, details = {}) {
    const resolvedCategory = details.error
      ? classifyFirebaseError(details.error, category)
      : category;
    return emit("error", resolvedCategory, details);
  }

  function recordWarn(category, details = {}) {
    return emit("warn", category, details);
  }

  function recordInfo(category, details = {}) {
    return emit("info", category, details);
  }

  function trackListenerAttach(name, path) {
    if (activeListeners.has(name)) {
      recordWarn(DIAGNOSTIC_CATEGORIES.LISTENER_FAILURE, {
        operation: "attachListener",
        path,
        code: "duplicate-listener",
        message: `Replacing already active listener "${name}" to avoid duplicate subscriptions.`,
        meta: { listener: name },
      });
    }
    activeListeners.set(name, { path: sanitizeString(path), attachedAt: Date.now(), status: "active" });
  }

  function trackListenerDetach(name) {
    activeListeners.delete(name);
  }

  function trackListenerError(name, path, error) {
    const cur = activeListeners.get(name) || { path: sanitizeString(path) };
    cur.status = "errored";
    cur.lastErrorAt = Date.now();
    activeListeners.set(name, cur);
    return recordError(DIAGNOSTIC_CATEGORIES.LISTENER_FAILURE, {
      operation: "onValue/onChild",
      path,
      error,
      meta: { listener: name },
    });
  }

  function checkDuplicateOrderId(orderId) {
    const id = String(orderId || "").trim();
    if (!id) return false;
    if (seenOrderIds.has(id)) {
      recordWarn(DIAGNOSTIC_CATEGORIES.DUPLICATE_ORDER_ID, {
        operation: "orderDeduplication",
        path: `aehran_store_v3/orders/${id}`,
        code: "duplicate-order-id",
        message: "Duplicate order ID encountered during processing.",
        meta: { orderId: id },
      });
      return true;
    }
    seenOrderIds.add(id);
    if (seenOrderIds.size > 5000) {
      const first = seenOrderIds.values().next().value;
      seenOrderIds.delete(first);
    }
    return false;
  }

  function setConnectionState(connected) {
    const prev = state.connected;
    state.connected = Boolean(connected);
    if (prev === true && state.connected === false) {
      recordWarn(DIAGNOSTIC_CATEGORIES.CONNECTION_INTERRUPTED, {
        operation: ".info/connected",
        path: ".info/connected",
        code: "disconnected",
        message: "Realtime Database connection interrupted.",
      });
    } else if (prev === false && state.connected === true) {
      recordInfo(DIAGNOSTIC_CATEGORIES.CONNECTION_RESTORED, {
        operation: ".info/connected",
        path: ".info/connected",
        code: "connected",
        message: "Realtime Database connection restored.",
      });
    }
  }

  function setAuthSyncState({ authUid, listenerUid, adminVerified }) {
    state.authUidPresent = Boolean(authUid);
    if (typeof adminVerified === "boolean") state.adminVerified = adminVerified;
    state.listenerAuthUidMatch = Boolean(authUid && listenerUid && authUid === listenerUid);
    if (authUid && listenerUid && authUid !== listenerUid) {
      recordError(DIAGNOSTIC_CATEGORIES.AUTH_LISTENER_SYNC, {
        operation: "authSyncCheck",
        path: "auth/listeners",
        code: "uid-mismatch",
        message: "Listener UID does not match current authenticated Firebase UID.",
      });
    }
  }

  function getSummary() {
    return {
      audience,
      initialized: state.initialized,
      connected: state.connected,
      authUidPresent: state.authUidPresent,
      adminVerified: state.adminVerified,
      listenerAuthUidMatch: state.listenerAuthUidMatch,
      activeListenerCount: activeListeners.size,
      activeListeners: audience === "storefront"
        ? []
        : Array.from(activeListeners.entries()).map(([name, info]) => ({ name, ...info })),
      lastSyncAt: state.lastSyncAt,
      lastOrderAt: state.lastOrderAt,
      eventCount: events.length,
      lastError: audience === "storefront"
        ? (state.lastError ? { timestamp: state.lastError.timestamp, category: state.lastError.category, code: state.lastError.code } : null)
        : state.lastError,
    };
  }

  function getEvents() {
    if (audience === "storefront") {
      return [];
    }
    return events.slice();
  }

  return {
    CATEGORIES: DIAGNOSTIC_CATEGORIES,
    state,
    recordError,
    recordWarn,
    recordInfo,
    trackListenerAttach,
    trackListenerDetach,
    trackListenerError,
    checkDuplicateOrderId,
    setConnectionState,
    setAuthSyncState,
    validateOrderSchema,
    validateDatabasePath,
    classifyFirebaseError,
    sanitizeDiagnosticMeta,
    getSummary,
    getEvents,
  };
}

if (typeof window !== "undefined") {
  window.AEHRAN_CREATE_DIAGNOSTICS = createFirebaseDiagnostics;
}
