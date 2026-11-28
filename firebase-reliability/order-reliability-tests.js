/**
 * AEHRAN Automated Firebase Realtime Database & Order Lifecycle Reliability Test Suite
 *
 * Strictly executes against local Firebase Auth + Realtime Database Emulators ONLY.
 * Never connects to or modifies the live production database (aehran123).
 *
 * Run via:
 *   npm run test:emulator
 *   (or) firebase emulators:exec --project demo-aehran-test --only auth,database "node order-reliability-tests.js"
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from "@firebase/rules-unit-testing";
import { initializeApp, deleteApp } from "firebase/app";
import {
  getAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
} from "firebase/auth";
import {
  getDatabase,
  connectDatabaseEmulator,
  ref,
  get,
  set,
  update,
  query,
  orderByChild,
  equalTo,
  onValue,
  onChildAdded,
  onChildChanged,
  onChildRemoved,
  goOffline,
  goOnline,
} from "firebase/database";
import {
  createFirebaseDiagnostics,
  DIAGNOSTIC_CATEGORIES,
  validateOrderSchema,
} from "./firebase-diagnostics.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || "demo-aehran-test";
// @firebase/rules-unit-testing v5 defaults its RTDB namespace to `projectId`
const DB_NAMESPACE = PROJECT_ID;
const ROOT = "aehran_store_v3";
const ADMIN_USERS_ROOT = "aehran_admin_accounts";
const ADMINS_ROOT = "aehran_admins";
const IMAGE_ROOT = "aehran_image_store_v1";

const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || "127.0.0.1:9099";
const DB_HOST_PORT = process.env.FIREBASE_DATABASE_EMULATOR_HOST || "127.0.0.1:9000";
const [DB_HOST, DB_PORT_STR] = DB_HOST_PORT.split(":");
const DB_PORT = Number(DB_PORT_STR || 9000);

// Production safety guard: refuse to start against any non-local host
if (!/^127\.0\.0\.1|^localhost/i.test(AUTH_HOST) || !/^127\.0\.0\.1|^localhost/i.test(DB_HOST)) {
  throw new Error(`SAFETY ABORT: Non-local emulator host detected (auth=${AUTH_HOST}, db=${DB_HOST_PORT})`);
}

const RULES_PATH = path.join(__dirname, "database.rules.json");
const RULES_JSON = fs.readFileSync(RULES_PATH, "utf8");
const STOREFRONT_HTML_PATH = "D:\\Downloads\\index (29).html";
const ADMIN_HTML_PATH = "D:\\Downloads\\admin (19).html";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicateFn, timeoutMs = 6000, label = "condition") {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicateFn()) return Date.now() - started;
    await sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function deployRulesToEmulatorNamespace() {
  const url = `http://${DB_HOST}:${DB_PORT}/.settings/rules.json?ns=${encodeURIComponent(DB_NAMESPACE)}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer owner",
    },
    body: RULES_JSON,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Failed to load database.rules.json onto emulator namespace ${DB_NAMESPACE}: ${res.status} ${txt}`);
  }
}

async function clearEmulatorDb() {
  const url = `http://${DB_HOST}:${DB_PORT}/.json?ns=${encodeURIComponent(DB_NAMESPACE)}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer owner",
    },
    body: "null",
  });
  if (!res.ok) {
    throw new Error(`Failed to clear emulator RTDB: ${res.status}`);
  }
}

async function clearEmulatorAuthUsers() {
  const url = `http://${AUTH_HOST}/emulator/v1/projects/${encodeURIComponent(PROJECT_ID)}/accounts`;
  const res = await fetch(url, { method: "DELETE" });
  if (!res.ok) {
    throw new Error(`Failed to clear emulator Auth accounts: ${res.status}`);
  }
}

function createClientApp(name) {
  const app = initializeApp(
    {
      apiKey: "demo-test-api-key-emulator-only",
      authDomain: `${PROJECT_ID}.firebaseapp.com`,
      databaseURL: `http://${DB_HOST}:${DB_PORT}/?ns=${DB_NAMESPACE}`,
      projectId: PROJECT_ID,
    },
    name
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const db = getDatabase(app);
  connectDatabaseEmulator(db, DB_HOST, DB_PORT);
  return { app, auth, db };
}

function makeOrder(id, uid, email, overrides = {}) {
  return {
    id,
    uid,
    accountEmail: email.toLowerCase(),
    email: email.toLowerCase(),
    name: overrides.name || "Test Customer",
    phone: overrides.phone || "9876543210",
    address: "12 Park Street",
    addressArea: "Park Street",
    city: "Kolkata",
    state: "West Bengal",
    pincode: "700016",
    addressType: "Home",
    date: overrides.date || new Date().toISOString(),
    syncedAt: Date.now(),
    status: overrides.status || "Placed",
    payment: overrides.payment || "COD",
    paymentStatus: overrides.paymentStatus || "cod",
    paymentVerified: overrides.paymentVerified ?? false,
    items: overrides.items || [
      {
        id: "prod-01",
        name: "Royal Ivory Kurta Set",
        price: 4990,
        old: 5990,
        qty: 1,
        size: "L",
        color: "Ivory",
      },
    ],
    total: overrides.total ?? 4990,
    subtotal: overrides.subtotal ?? 4990,
    discount: 0,
    gstRate: 12,
    gstAmount: 534.64,
    source: overrides.source || "storefront-direct",
    ...overrides,
  };
}

function attachAdminOrdersManager(db, ordersMap, diag, eventsOut) {
  const unsubs = [];
  const ordersRef = ref(db, `${ROOT}/orders`);
  const syncStatus = { connected: null, errored: false, errorCode: "" };

  const uConn = onValue(ref(db, ".info/connected"), (s) => {
    syncStatus.connected = Boolean(s.val());
    diag.setConnectionState(syncStatus.connected);
    eventsOut.push({ type: "connected", value: syncStatus.connected, at: Date.now() });
  });
  unsubs.push(uConn);

  const onErr = (name) => (err) => {
    syncStatus.errored = true;
    syncStatus.errorCode = diag.trackListenerError(name, `${ROOT}/orders`, err).code;
    eventsOut.push({ type: "error", listener: name, code: syncStatus.errorCode, at: Date.now() });
  };

  diag.trackListenerAttach("orders-added", `${ROOT}/orders`);
  unsubs.push(
    onChildAdded(
      ordersRef,
      (snap) => {
        const val = snap.val();
        if (!val || typeof val !== "object") return;
        const oid = String(val.id || snap.key);
        ordersMap.set(snap.key, { ...val, id: oid });
        eventsOut.push({ type: "added", id: oid, at: Date.now() });
      },
      onErr("orders-added")
    )
  );

  diag.trackListenerAttach("orders-changed", `${ROOT}/orders`);
  unsubs.push(
    onChildChanged(
      ordersRef,
      (snap) => {
        const val = snap.val();
        if (!val || typeof val !== "object") return;
        const oid = String(val.id || snap.key);
        ordersMap.set(snap.key, { ...val, id: oid });
        eventsOut.push({ type: "changed", id: oid, status: val.status, at: Date.now() });
      },
      onErr("orders-changed")
    )
  );

  diag.trackListenerAttach("orders-removed", `${ROOT}/orders`);
  unsubs.push(
    onChildRemoved(
      ordersRef,
      (snap) => {
        ordersMap.delete(snap.key);
        eventsOut.push({ type: "removed", id: snap.key, at: Date.now() });
      },
      onErr("orders-removed")
    )
  );

  return {
    syncStatus,
    detach() {
      diag.trackListenerDetach("orders-added");
      diag.trackListenerDetach("orders-changed");
      diag.trackListenerDetach("orders-removed");
      unsubs.splice(0).forEach((fn) => {
        try {
          fn();
        } catch (_) {}
      });
    },
  };
}

const results = [];
async function runCase(id, name, fn) {
  const t0 = Date.now();
  try {
    const details = await fn();
    const durationMs = Date.now() - t0;
    results.push({ id, name, status: "PASS", durationMs, details: details || "" });
    console.log(`PASS [${id}] ${name} (${durationMs}ms)${details ? ` — ${details}` : ""}`);
  } catch (err) {
    const durationMs = Date.now() - t0;
    results.push({ id, name, status: "FAIL", durationMs, details: String(err?.stack || err) });
    console.error(`FAIL [${id}] ${name} (${durationMs}ms):`, err?.message || err);
  }
}

async function main() {
  console.log("=== AEHRAN Firebase Realtime Database Reliability Test Suite ===");
  console.log(`Emulator Targets -> Auth: ${AUTH_HOST} | RTDB: ${DB_HOST}:${DB_PORT} | Project: ${PROJECT_ID}`);

  await clearEmulatorAuthUsers();
  await deployRulesToEmulatorNamespace();
  await clearEmulatorDb();

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    database: {
      host: DB_HOST,
      port: DB_PORT,
      rules: RULES_JSON,
    },
  });

  // Create isolated Firebase apps representing storefront tabs, admin tabs, and outsider
  const adminApp = createClientApp("aehran-admin-test");
  const adminTab2App = createClientApp("aehran-admin-tab-2");
  const cust1App = createClientApp("storefront-cust-1");
  const cust2App = createClientApp("storefront-cust-2");
  const outsiderApp = createClientApp("storefront-outsider");

  const createdApps = [adminApp, adminTab2App, cust1App, cust2App, outsiderApp];
  let adminUser, cust1User, cust2User, outsiderUser;
  let adminDiag;
  let adminOrdersMap = new Map();
  let adminEvents = [];
  let adminFeed = null;

  try {
    // Seed products, cms & customer accounts before T16a; seed aehran_admins after signing in
    const c1Cred = await createUserWithEmailAndPassword(cust1App.auth, "customer1@aehran.example", "CustPass#2026");
    await updateProfile(c1Cred.user, { displayName: "Aarav Mehta" });
    cust1User = c1Cred.user;

    const c2Cred = await createUserWithEmailAndPassword(cust2App.auth, "customer2@aehran.example", "CustPass#2026");
    await updateProfile(c2Cred.user, { displayName: "Zoya Khan" });
    cust2User = c2Cred.user;

    const outCred = await createUserWithEmailAndPassword(outsiderApp.auth, "outsider@aehran.example", "OutPass#2026");
    outsiderUser = outCred.user;

    const admCred = await createUserWithEmailAndPassword(adminApp.auth, "admin-test@aehran.example", "TestAdmin#2026");
    adminUser = admCred.user;

    // Provision aehran_admins, aehran_admin_accounts & initial storefront catalog in the shared testEnv namespace
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const rootDb = ctx.database();
      await rootDb.ref(ADMINS_ROOT).set({
        [adminUser.uid]: { role: "Admin", active: true, email: "admin-test@aehran.example" },
      });
      await rootDb.ref(ADMIN_USERS_ROOT).set({
        "usr-test-admin": {
          id: "usr-test-admin",
          name: "Test Admin",
          email: "admin-test@aehran.example",
          role: "Admin",
          active: true,
          salt: "test-salt",
          passwordHash: "synthetic-hash-only",
        },
      });
      await rootDb.ref(`${ROOT}/products`).set({
        "prod-01": { id: "prod-01", name: "Royal Ivory Kurta Set", price: 4990, stock: 50, img: "assets/images/test.jpg" },
      });
      await rootDb.ref(`${ROOT}/cms`).set({ branding: { brandName: "AEHRAN" } });
    });

    // Test 16a first while orders node is completely empty
    await runCase("T16a", "Empty orders database initializes clean empty state without errors", async () => {
      const snap = await get(ref(adminApp.db, `${ROOT}/orders`));
      assert.equal(snap.exists(), false, "Initial orders tree must be empty");
      const diag = createFirebaseDiagnostics({ audience: "admin" });
      assert.equal(diag.getEvents().length, 0);
      return "Empty state cleanly detected (exists=false)";
    });

    // Attach Admin Panel realtime feed
    adminDiag = createFirebaseDiagnostics({ audience: "admin" });
    adminFeed = attachAdminOrdersManager(adminApp.db, adminOrdersMap, adminDiag, adminEvents);
    await waitFor(() => adminFeed.syncStatus.connected === true, 5000, "admin RTDB connected");

    // Test 1: Customer successfully creates an order
    await runCase("T01", "Customer creates a valid order and Firebase confirms save", async () => {
      const oid = `AHR-TEST-T01-${Date.now().toString(36).toUpperCase()}`;
      const order = makeOrder(oid, cust1User.uid, "customer1@aehran.example");
      const v = validateOrderSchema(order, { requireUid: true });
      assert.equal(v.valid, true, `Schema should be valid: ${JSON.stringify(v)}`);
      await set(ref(cust1App.db, `${ROOT}/orders/${oid}`), order);
      const readBack = await get(ref(cust1App.db, `${ROOT}/orders/${oid}`));
      assert.equal(readBack.exists(), true, "Customer should be able to read back own saved order");
      assert.equal(readBack.val().uid, cust1User.uid);
      return `Order ${oid} saved & verified`;
    });

    // Test 2: Admin receives the new order
    await runCase("T02", "Admin realtime listener receives Customer 1 order", async () => {
      const waitMs = await waitFor(
        () => [...adminOrdersMap.values()].some((o) => o.id.startsWith("AHR-TEST-T01-")),
        5000,
        "admin receives T01 order"
      );
      return `Delivered to Admin in ${waitMs}ms`;
    });

    // Test 3: Admin receives multiple new orders across multiple customers
    await runCase("T03", "Admin receives multiple orders from distinct customers", async () => {
      const oA = makeOrder("AHR-TEST-T03-A", cust1User.uid, "customer1@aehran.example", { total: 4990 });
      const oB = makeOrder("AHR-TEST-T03-B", cust2User.uid, "customer2@aehran.example", { total: 8990 });
      await set(ref(cust1App.db, `${ROOT}/orders/${oA.id}`), oA);
      await set(ref(cust2App.db, `${ROOT}/orders/${oB.id}`), oB);
      const waitMs = await waitFor(
        () => adminOrdersMap.has("AHR-TEST-T03-A") && adminOrdersMap.has("AHR-TEST-T03-B"),
        5000,
        "admin receives T03-A and T03-B"
      );
      assert.equal(adminOrdersMap.get("AHR-TEST-T03-B").uid, cust2User.uid);
      return `Both customer orders received in ${waitMs}ms`;
    });

    // Test 4: 15 orders created sequentially
    await runCase("T04", "15 test orders created sequentially and received by Admin", async () => {
      const ids = [];
      const t0 = Date.now();
      for (let i = 1; i <= 15; i++) {
        const useCust2 = i % 2 === 0;
        const client = useCust2 ? cust2App : cust1App;
        const user = useCust2 ? cust2User : cust1User;
        const oid = `AHR-SEQ-${String(i).padStart(2, "0")}`;
        ids.push(oid);
        const order = makeOrder(oid, user.uid, user.email, { total: 3000 + i * 100 });
        await set(ref(client.db, `${ROOT}/orders/${oid}`), order);
      }
      const writeMs = Date.now() - t0;
      const syncWaitMs = await waitFor(
        () => ids.every((id) => adminOrdersMap.has(id)),
        8000,
        "all 15 sequential orders synced to Admin"
      );
      return `15/15 sequential writes=${writeMs}ms, full Admin sync +${syncWaitMs}ms`;
    });

    // Test 5: 15 orders created concurrently
    await runCase("T05", "15 test orders submitted concurrently via Promise.all and received by Admin", async () => {
      const ids = Array.from({ length: 15 }, (_, idx) => `AHR-CON-${String(idx + 1).padStart(2, "0")}`);
      const t0 = Date.now();
      await Promise.all(
        ids.map((oid, idx) => {
          const useCust2 = idx % 2 === 1;
          const client = useCust2 ? cust2App : cust1App;
          const user = useCust2 ? cust2User : cust1User;
          const order = makeOrder(oid, user.uid, user.email, { total: 5000 + idx * 50 });
          return set(ref(client.db, `${ROOT}/orders/${oid}`), order);
        })
      );
      const writeMs = Date.now() - t0;
      const syncWaitMs = await waitFor(
        () => ids.every((id) => adminOrdersMap.has(id)),
        8000,
        "all 15 concurrent orders synced to Admin"
      );
      return `15/15 concurrent writes=${writeMs}ms, full Admin sync +${syncWaitMs}ms (total in Admin: ${adminOrdersMap.size})`;
    });

    // Test 6: Existing orders load when fresh Admin dashboard opens
    await runCase("T06", "Fresh Admin dashboard boot loads all existing orders", async () => {
      await signInWithEmailAndPassword(adminTab2App.auth, "admin-test@aehran.example", "TestAdmin#2026");
      const freshSnap = await get(ref(adminTab2App.db, `${ROOT}/orders`));
      assert.equal(freshSnap.exists(), true);
      const keys = Object.keys(freshSnap.val() || {});
      assert.ok(keys.length >= 33, `Expected >= 33 orders, got ${keys.length}`);
      return `Loaded ${keys.length} pre-existing orders on fresh Admin boot`;
    });

    // Test 7: New orders appear without refreshing the browser
    await runCase("T07", "New order appears on live Admin feed without browser refresh or manual get()", async () => {
      const tab2Map = new Map();
      const tab2Events = [];
      const tab2Feed = attachAdminOrdersManager(adminTab2App.db, tab2Map, adminDiag, tab2Events);
      try {
        await waitFor(() => tab2Map.size >= 33, 5000, "tab2 initial listener hydrate");
        const liveOrderId = "AHR-LIVE-NOREFRESH-01";
        await set(
          ref(cust1App.db, `${ROOT}/orders/${liveOrderId}`),
          makeOrder(liveOrderId, cust1User.uid, "customer1@aehran.example")
        );
        const waitMs = await waitFor(
          () => adminOrdersMap.has(liveOrderId) && tab2Map.has(liveOrderId),
          5000,
          "live order delivered to both Admin tabs"
        );
        return `Propagated to 2 open Admin tabs in ${waitMs}ms without reload`;
      } finally {
        tab2Feed.detach();
      }
    });

    // Test 8: Updated orders appear correctly (Admin status + Customer self-cancel)
    await runCase("T08", "Order updates propagate live to Admin and customer listeners", async () => {
      const targetId = "AHR-SEQ-01";
      const custSeen = [];
      const uCust = onValue(
        query(ref(cust1App.db, `${ROOT}/orders`), orderByChild("uid"), equalTo(cust1User.uid)),
        (snap) => {
          const val = snap.val() || {};
          if (val[targetId]) custSeen.push(val[targetId].status);
        }
      );
      try {
        const now = new Date().toISOString();
        await update(ref(adminApp.db, `${ROOT}/orders/${targetId}`), {
          status: "Packed",
          statusUpdatedAt: now,
        });
        await waitFor(() => custSeen.includes("Packed"), 5000, "customer sees Packed status");
        await waitFor(
          () => adminOrdersMap.get(targetId)?.status === "Packed",
          5000,
          "admin listener reflects Packed"
        );

        // Customer cancels another Placed order AHR-SEQ-03
        await update(ref(cust1App.db, `${ROOT}/orders/AHR-SEQ-03`), {
          status: "Cancelled",
          cancelledBy: "user",
          cancelledAt: now,
          statusUpdatedAt: now,
        });
        await waitFor(
          () =>
            adminOrdersMap.get("AHR-SEQ-03")?.status === "Cancelled" &&
            adminOrdersMap.get("AHR-SEQ-03")?.cancelledBy === "user",
          5000,
          "admin sees customer self-cancellation"
        );
        return "Status updates & customer self-cancellation synced bi-directionally";
      } finally {
        uCust();
      }
    });

    // Test 9: Unauthorized users cannot access admin order feed or admin paths
    await runCase("T09", "Unauthorized & non-admin users blocked from admin orders, accounts, and writes", async () => {
      const unauthCtx = testEnv.unauthenticatedContext();
      const nonAdminCtx = testEnv.authenticatedContext(outsiderUser.uid, { email: "outsider@aehran.example", email_verified: true });

      await assertFails(unauthCtx.database().ref(`${ROOT}/orders`).once("value"));
      await assertFails(nonAdminCtx.database().ref(`${ROOT}/orders`).once("value"));
      await assertFails(nonAdminCtx.database().ref(ADMIN_USERS_ROOT).once("value"));
      await assertFails(nonAdminCtx.database().ref(`${ROOT}/customerAccounts`).once("value"));
      await assertFails(nonAdminCtx.database().ref(`${ROOT}/products/prod-01/price`).set(1));
      await assertFails(nonAdminCtx.database().ref(`${IMAGE_ROOT}/hack`).set({ data: "data:image/png;base64,AA==" }));

      // Real client SDK check
      let sdkDenied = false;
      try {
        await get(ref(outsiderApp.db, `${ROOT}/orders`));
      } catch (e) {
        sdkDenied = /permission/i.test(String(e?.code || e?.message || ""));
      }
      assert.equal(sdkDenied, true, "Client SDK outsider read of full orders must throw permission error");
      return "All unauthorized/non-admin reads & admin-only writes denied (PERMISSION_DENIED)";
    });

    // Test 10: Customers cannot read other customers' orders
    await runCase("T10", "Customers cannot read or query another customer's private orders", async () => {
      const c2Ctx = testEnv.authenticatedContext(cust2User.uid, { email: "customer2@aehran.example", email_verified: true });
      await assertFails(c2Ctx.database().ref(`${ROOT}/orders/AHR-SEQ-01`).once("value"));
      await assertFails(
        c2Ctx.database().ref(`${ROOT}/orders`).orderByChild("uid").equalTo(cust1User.uid).once("value")
      );
      await assertFails(
        c2Ctx.database().ref(`${ROOT}/orders`).orderByChild("email").equalTo("customer1@aehran.example").once("value")
      );
      await assertSucceeds(
        c2Ctx.database().ref(`${ROOT}/orders`).orderByChild("uid").equalTo(cust2User.uid).once("value")
      );
      const ownQuery = await get(query(ref(cust2App.db, `${ROOT}/orders`), orderByChild("uid"), equalTo(cust2User.uid)));
      const ownOrders = Object.values(ownQuery.val() || {});
      assert.ok(ownOrders.length > 0 && ownOrders.every((o) => o.uid === cust2User.uid));
      return `Cross-customer reads blocked; cust2 query returned only own ${ownOrders.length} orders`;
    });

    // Test 11: Customers cannot modify another customer's orders or tamper immutable fields
    await runCase("T11", "Customers cannot modify other customers' orders or tamper price/status/uid", async () => {
      const c2Ctx = testEnv.authenticatedContext(cust2User.uid, { email: "customer2@aehran.example", email_verified: true });
      const c1Ctx = testEnv.authenticatedContext(cust1User.uid, { email: "customer1@aehran.example", email_verified: true });

      // Cross-customer cancel/edit denied
      await assertFails(
        c2Ctx.database().ref(`${ROOT}/orders/AHR-SEQ-05`).update({ status: "Cancelled", cancelledBy: "user" })
      );
      // Customer cannot modify order price/total during cancel
      await assertFails(
        c1Ctx.database().ref(`${ROOT}/orders/AHR-SEQ-05`).update({ status: "Cancelled", cancelledBy: "user", total: 1 })
      );
      // Customer cannot cancel an already Packed order (AHR-SEQ-01 was marked Packed in T08)
      await assertFails(
        c1Ctx.database().ref(`${ROOT}/orders/AHR-SEQ-01`).update({ status: "Cancelled", cancelledBy: "user" })
      );
      // Customer cannot set paymentVerified: true from browser
      await assertFails(
        c1Ctx.database().ref(`${ROOT}/orders/AHR-TAMPER-01`).set(
          makeOrder("AHR-TAMPER-01", cust1User.uid, "customer1@aehran.example", { paymentVerified: true })
        )
      );
      return "Cross-customer mutations & price/status/paymentVerified tampering blocked";
    });

    // Test 12: Invalid order data is rejected
    await runCase("T12", "Invalid order payloads are rejected by both validator and RTDB rules", async () => {
      const c1Ctx = testEnv.authenticatedContext(cust1User.uid, { email: "customer1@aehran.example" });
      const badSchemaCases = [
        { key: "AHR-BAD-EMPTY-ITEMS", data: makeOrder("AHR-BAD-EMPTY-ITEMS", cust1User.uid, "customer1@aehran.example", { items: [] }) },
        { key: "AHR-BAD-NEG-TOTAL", data: makeOrder("AHR-BAD-NEG-TOTAL", cust1User.uid, "customer1@aehran.example", { total: -50 }) },
        { key: "AHR-BAD-UNKNOWN-STATUS", data: makeOrder("AHR-BAD-UNKNOWN-STATUS", cust1User.uid, "customer1@aehran.example", { status: "BogusStatus" }) },
      ];
      for (const c of badSchemaCases) {
        assert.equal(validateOrderSchema(c.data, { requireUid: true }).valid, false, `Validator must reject ${c.key}`);
        await assertFails(c1Ctx.database().ref(`${ROOT}/orders/${c.key}`).set(c.data));
      }
      const badRuleCases = [
        { key: "AHR-BAD-SHORT-PHONE", data: makeOrder("AHR-BAD-SHORT-PHONE", cust1User.uid, "customer1@aehran.example", { phone: "123" }) },
        { key: "AHR-BAD-STATUS-SHIPPED", data: makeOrder("AHR-BAD-STATUS-SHIPPED", cust1User.uid, "customer1@aehran.example", { status: "Shipped" }) },
        { key: "AHR-BAD-ID-MISMATCH", data: { ...makeOrder("AHR-BAD-ID-MISMATCH", cust1User.uid, "customer1@aehran.example"), id: "DIFFERENT-ID" } },
      ];
      for (const c of badRuleCases) {
        await assertFails(c1Ctx.database().ref(`${ROOT}/orders/${c.key}`).set(c.data));
      }
      return "All 6 invalid order variants rejected by validator/RTDB rules";
    });

    // Test 13: Missing UID is handled cleanly
    await runCase("T13", "Missing UID order is rejected and recorded by diagnostics", async () => {
      const noUidOrder = makeOrder("AHR-NO-UID-01", "", "customer1@aehran.example");
      delete noUidOrder.uid;
      const check = validateOrderSchema(noUidOrder, { requireUid: true });
      assert.equal(check.valid, false);
      assert.ok(check.missing.includes("uid"));

      const diag = createFirebaseDiagnostics({ audience: "admin" });
      const c1Ctx = testEnv.authenticatedContext(cust1User.uid, { email: "customer1@aehran.example" });
      await assertFails(c1Ctx.database().ref(`${ROOT}/orders/${noUidOrder.id}`).set(noUidOrder));
      diag.recordError(DIAGNOSTIC_CATEGORIES.ORDER_CREATE_FAILURE, {
        operation: "set",
        path: `${ROOT}/orders/${noUidOrder.id}`,
        code: "PERMISSION_DENIED",
        message: "Rejected order missing uid",
        meta: { orderId: noUidOrder.id, uid: noUidOrder.uid || "" },
      });
      assert.equal(diag.getEvents().length, 1);
      return "Missing UID caught by client schema check and denied by RTDB security rules";
    });

    // Test 14 & Test 15: Temporary network disconnection & reconnection restore
    await runCase("T14", "Temporary network disconnection transitions listener out of live state", async () => {
      goOffline(adminApp.db);
      const disconnectWait = await waitFor(() => adminFeed.syncStatus.connected === false, 5000, "RTDB goes offline");
      // Place order while Admin DB connection is offline
      await set(
        ref(cust1App.db, `${ROOT}/orders/AHR-WHILE-OFFLINE-01`),
        makeOrder("AHR-WHILE-OFFLINE-01", cust1User.uid, "customer1@aehran.example")
      );
      assert.equal(adminFeed.syncStatus.connected, false);
      return `Disconnected cleanly in ${disconnectWait}ms; offline warning state verified`;
    });

    await runCase("T15", "Reconnection restores live updates and catches missed + new orders", async () => {
      goOnline(adminApp.db);
      const reconnWait = await waitFor(() => adminFeed.syncStatus.connected === true, 8000, "RTDB reconnects");
      const catchUpWait = await waitFor(
        () => adminOrdersMap.has("AHR-WHILE-OFFLINE-01"),
        8000,
        "missed offline order arrives on reconnect"
      );
      await set(
        ref(cust2App.db, `${ROOT}/orders/AHR-POST-RECONNECT-01`),
        makeOrder("AHR-POST-RECONNECT-01", cust2User.uid, "customer2@aehran.example")
      );
      const liveAfterWait = await waitFor(
        () => adminOrdersMap.has("AHR-POST-RECONNECT-01"),
        5000,
        "new post-reconnect order arrives live"
      );
      return `Reconnected in ${reconnWait}ms; caught missed order (+${catchUpWait}ms) + live post-reconnect order (+${liveAfterWait}ms)`;
    });

    // Test 16b: Page refresh & isolated storefront vs admin Auth session coexistence
    await runCase("T16b", "Page refresh restores session & storefront customer login never corrupts Admin Auth", async () => {
      // Simulate opening storefront app on same origin while Admin session stays signed in as adminUser
      assert.equal(adminApp.auth.currentUser.uid, adminUser.uid);
      assert.equal(cust1App.auth.currentUser.uid, cust1User.uid);
      assert.notEqual(adminApp.app.name, cust1App.app.name);

      // Simulate Admin tab refresh (new app instance signing back in cleanly)
      const refreshApp = createClientApp("aehran-admin-refresh");
      try {
        await signInWithEmailAndPassword(refreshApp.auth, "admin-test@aehran.example", "TestAdmin#2026");
        const admSnap = await get(ref(refreshApp.db, `${ADMINS_ROOT}/${refreshApp.auth.currentUser.uid}`));
        assert.equal(admSnap.exists(), true);
        const ordSnap = await get(ref(refreshApp.db, `${ROOT}/orders`));
        assert.ok(Object.keys(ordSnap.val() || {}).length >= 36);
        return "Isolated app sessions verified & refreshed Admin instance restored all orders";
      } finally {
        goOffline(refreshApp.db);
        await deleteApp(refreshApp.app);
      }
    });

    // Test 16c: Admin logout/login listener cleanup (0 leaks / 0 duplicates across 3 cycles)
    await runCase("T16c", "Admin logout & re-login cleanly detaches listeners without duplicates", async () => {
      const cycleApp = createClientApp("aehran-admin-cycle");
      try {
        let countAfterLastLogin = 0;
        for (let cycle = 1; cycle <= 3; cycle++) {
          await signInWithEmailAndPassword(cycleApp.auth, "admin-test@aehran.example", "TestAdmin#2026");
          const cMap = new Map();
          const cEvents = [];
          const cDiag = createFirebaseDiagnostics({ audience: "admin" });
          const feed = attachAdminOrdersManager(cycleApp.db, cMap, cDiag, cEvents);
          await waitFor(() => cMap.has("AHR-POST-RECONNECT-01"), 5000, `cycle ${cycle} hydrate`);
          feed.detach();
          assert.equal(cDiag.getSummary().activeListenerCount, 0, "Listener count must be 0 after detach");
          await signOut(cycleApp.auth);
          countAfterLastLogin = cMap.size;
        }
        assert.ok(countAfterLastLogin >= 36);
        return `3 logout/login cycles clean; 0 dangling listeners (final count ${countAfterLastLogin})`;
      } finally {
        await deleteApp(cycleApp.app);
      }
    });

    // Test 16d: Duplicate order prevention (rules block overwrite + idempotency check)
    await runCase("T16d", "Duplicate order submission to existing orderId is rejected by rules", async () => {
      const dupId = "AHR-SEQ-02";
      const c2Ctx = testEnv.authenticatedContext(cust2User.uid, { email: "customer2@aehran.example" });
      await assertFails(
        c2Ctx.database().ref(`${ROOT}/orders/${dupId}`).set(
          makeOrder(dupId, cust2User.uid, "customer2@aehran.example", { total: 9999 })
        )
      );
      return `Overwrite / duplicate submission to ${dupId} blocked by !data.exists() rule`;
    });

    // Test 16e: Returns & Reviews security rules
    await runCase("T16e", "Return requests and reviews enforce ownership and validation rules", async () => {
      const c1Ctx = testEnv.authenticatedContext(cust1User.uid, { email: "customer1@aehran.example" });
      const c2Ctx = testEnv.authenticatedContext(cust2User.uid, { email: "customer2@aehran.example" });

      // Mark AHR-SEQ-05 delivered first via admin
      await update(ref(adminApp.db, `${ROOT}/orders/AHR-SEQ-05`), { status: "Delivered" });

      // Customer 1 can request return for own order AHR-SEQ-05
      await assertSucceeds(
        c1Ctx.database().ref(`${ROOT}/returns/RET-TEST-01`).set({
          id: "RET-TEST-01",
          orderId: "AHR-SEQ-05",
          uid: cust1User.uid,
          status: "Requested",
          date: new Date().toISOString(),
        })
      );
      // Customer 2 CANNOT request return for Customer 1's order
      await assertFails(
        c2Ctx.database().ref(`${ROOT}/returns/RET-HACK-01`).set({
          id: "RET-HACK-01",
          orderId: "AHR-SEQ-05",
          uid: cust2User.uid,
          status: "Requested",
          date: new Date().toISOString(),
        })
      );
      // Authenticated customer can add individual review node
      await assertSucceeds(
        c1Ctx.database().ref(`${ROOT}/reviews/prod-01/REV-TEST-01`).set({
          id: "REV-TEST-01",
          uid: cust1User.uid,
          name: "Aarav",
          title: "Superb embroidery",
          text: "Fits cleanly and fabric feels premium.",
          stars: 5,
          date: new Date().toISOString(),
        })
      );
      // Public user CANNOT overwrite entire product review tree
      await assertFails(c2Ctx.database().ref(`${ROOT}/reviews/prod-01`).set([]));
      // Customer CANNOT overwrite someone else's existing review
      await assertFails(
        c2Ctx.database().ref(`${ROOT}/reviews/prod-01/REV-TEST-01`).set({
          id: "REV-TEST-01",
          uid: cust2User.uid,
          name: "Attacker",
          title: "Tampered",
          text: "Tampered",
          stars: 1,
          date: new Date().toISOString(),
        })
      );
      return "Return ownership & append-only review security rules enforced";
    });

    // Test 16f: Centralized diagnostics PII/token redaction + storefront isolation
    await runCase("T16f", "Centralized diagnostics redacts PII/tokens and hides details from customers", async () => {
      const adm = createFirebaseDiagnostics({ audience: "admin" });
      adm.recordError(DIAGNOSTIC_CATEGORIES.AUTH_FAILURE, {
        operation: "signIn",
        path: `${ROOT}/orders?auth=SECRET_FIREBASE_TOKEN_123`,
        error: new Error("Failed for Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"),
        meta: {
          password: "SuperSecretPassword!",
          email: "private-customer@example.com",
          phone: "9876543210",
          address: "123 Secret Street",
          razorpaySignature: "sig_abc123",
          uid: "abcdef1234567890",
        },
      });
      const json = JSON.stringify(adm.getEvents());
      assert.equal(json.includes("SECRET_FIREBASE_TOKEN_123"), false, "URL auth token leaked");
      assert.equal(json.includes("eyJhbGci"), false, "Bearer token leaked");
      assert.equal(json.includes("SuperSecretPassword"), false, "Password leaked");
      assert.equal(json.includes("private-customer@example.com"), false, "Email leaked");
      assert.equal(json.includes("9876543210"), false, "Phone leaked");
      assert.equal(json.includes("123 Secret Street"), false, "Address leaked");
      assert.equal(json.includes("sig_abc123"), false, "Signature leaked");
      assert.equal(json.includes("uid_abcd***"), true, "Masked UID tag missing");

      const custDiag = createFirebaseDiagnostics({ audience: "storefront" });
      custDiag.recordError(DIAGNOSTIC_CATEGORIES.PERMISSION_DENIED, { operation: "read", path: "aehran_store_v3/orders" });
      assert.deepEqual(custDiag.getEvents(), [], "Storefront diagnostics must not expose internal log arrays to visitors");
      return "Zero secret/PII leakage across events; storefront diagnostics properly restricted";
    });

    // Test 16g: Repaired HTML static & JS syntax verification
    await runCase("T16g", "Repaired storefront and admin HTML files pass JS syntax & integration checks", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aehran-syntax-"));
      const checkHtmlScripts = (filePath) => {
        const html = fs.readFileSync(filePath, "utf8");
        const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
        let m;
        let classicCount = 0;
        let moduleCount = 0;
        let idx = 0;
        while ((m = re.exec(html)) !== null) {
          const attrs = m[1] || "";
          const code = m[2] || "";
          if (/src\s*=/.test(attrs) || !code.trim()) continue;
          const typeMatch = /type\s*=\s*["']([^"']+)["']/i.exec(attrs);
          const scriptType = (typeMatch ? typeMatch[1] : "").trim().toLowerCase();
          if (scriptType && !["text/javascript", "application/javascript", "module"].includes(scriptType)) {
            continue; // skip JSON-LD / non-JS script blocks
          }
          idx++;
          if (scriptType === "module") {
            moduleCount++;
            const tmpFile = path.join(tmpDir, `${path.basename(filePath)}.${idx}.mjs`);
            fs.writeFileSync(tmpFile, code, "utf8");
            execFileSync(process.execPath, ["--check", tmpFile], { stdio: "pipe" });
          } else {
            classicCount++;
            const tmpFile = path.join(tmpDir, `${path.basename(filePath)}.${idx}.cjs`);
            fs.writeFileSync(tmpFile, code, "utf8");
            execFileSync(process.execPath, ["--check", tmpFile], { stdio: "pipe" });
          }
        }
        return { html, classicCount, moduleCount };
      };

      let sf, adm;
      try {
        sf = checkHtmlScripts(STOREFRONT_HTML_PATH);
        adm = checkHtmlScripts(ADMIN_HTML_PATH);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // Verify storefront fixes
      assert.equal(sf.html.includes("strict:true"), true, "Storefront checkout must await strict Firebase confirmation");
      assert.equal(sf.html.includes("orderByChild('uid'),equalTo(u.uid)"), true, "Storefront must query orders by uid");
      assert.equal(sf.html.includes("aehran_store_v3/bannersV2"), true, "Storefront loadCloudBanners must fetch bannersV2");
      assert.equal(sf.html.includes("modalOpen=!!document.querySelector('#modalWrap.open')"), true, "bridge.__aeSafeWrapped must guard open modals");

      // Verify admin fixes
      assert.equal(adm.html.includes("const ADMIN_APP_NAME='aehran-admin'"), true, "Admin must use isolated Firebase app name 'aehran-admin'");
      assert.equal(adm.html.includes("aehran_admin_orders_cache"), true, "Admin must isolate localStorage order cache from storefront");
      assert.equal(adm.html.includes("window.__aehranVerifyAdminAccess=verifyAdminAccess"), true, "Admin login must verify aehran_admins/<uid>");
      assert.equal(adm.html.includes("window.__aehranFirebaseUpdateOrder=async"), true, "Admin must use targeted order updates");
      assert.equal(adm.html.includes("aeOrdersSyncBanner"), true, "Admin Orders page must render live sync banner");
      assert.equal(adm.html.includes("window.__aehranAdminDiagnostics=diag"), true, "Admin diagnostics must be wired");
      assert.equal(adm.html.includes("listen(ref(db,ROOT),x=>"), false, "Dangerous full-root onValue(ROOT) listener must be removed from Admin");
      assert.equal(adm.html.includes("saved staff list se login"), false, "Insecure offline staff bypass must be removed");

      return `Storefront (${sf.classicCount} classic, ${sf.moduleCount} ESM) & Admin (${adm.classicCount} classic, ${adm.moduleCount} ESM) scripts parsed cleanly`;
    });
  } finally {
    try {
      adminFeed?.detach();
    } catch (_) {}
    await Promise.allSettled(
      createdApps.map((c) => {
        try {
          goOffline(c.db);
        } catch (_) {}
        return deleteApp(c.app);
      })
    );
    await testEnv.cleanup();
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed (Total ${results.length}) ===`);

  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL TEST RUNNER ERROR:", err);
  process.exitCode = 1;
});
