# AEHRAN Reliable Realtime Order System Architecture

## 1. End-to-End Lifecycle Overview

```
Customer Storefront [App: DEFAULT]
  │
  ├─► Order Creation (`finalPlaceOrder`)
  │     ├─ Generates collision-free clientOrderId (`AHR-<ts36>-<rand8hex>`)
  │     ├─ COD:
  │     │    ├─ Try `createCodOrder` Cloud Function (server GST + stock check, stamps `uid`, `email`, `syncedAt`)
  │     │    └─ If callable unavailable/timeout -> `aeLocalCodFallbackFinal(clientOrderId)`
  │     │         └─ AWAITS `window.__aehranFirebasePushOrder(order, { strict: true })`
  │     │              └─ Checks idempotency if retry hits `PERMISSION_DENIED` on already-landed ID
  │     └─ Razorpay:
  │          └─ Keeps `__aehranPaymentBusy=true` across modal (`handler` / `payment.failed` / `modal.ondismiss`)
  │               └─ AWAITS `window.__aehranFirebasePushOrder(order, { strict: true, queueOnFail: true })`
  │                    └─ Displays "Order confirmed" & clears cart ONLY after Firebase ACK
  │
  └─► Customer Private Subscriptions
        ├─ `.info/connected` monitor (flushes pending queue on reconnect)
        ├─ `orders` filtered by `orderByChild('uid').equalTo(u.uid)`
        ├─ `orders` filtered by `orderByChild('email').equalTo(email)` (only when `u.emailVerified === true`)
        └─ `returns` filtered by `orderByChild('uid').equalTo(u.uid)`

Firebase Realtime Database (`/aehran_store_v3`)
  │
  └─► Strict Rules (`database.rules.json`) + `.indexOn` (`uid`, `email`, `accountEmail`, `date`, `syncedAt`, `status`)

Admin Panel [App: 'aehran-admin']  ◄── Isolated IndexedDB Auth + Isolated localStorage (`aehran_admin_orders_cache`)
  │
  ├─► Auth & Verification (`login()` + `onAuthStateChanged`)
  │     ├─ Sign-in via Firebase Auth (`signInWithEmailAndPassword`)
  │     ├─ Verify `aehran_admins/<uid>` or `token.claims.admin === true`
  │     ├─ Load & match active record in `aehran_admin_accounts`
  │     └─ No offline `localStorage` bypass when Firebase denies access
  │
  └─► Targeted Order Feed (`OrdersRealtimeManager`)
        ├─ State Machine: `idle` -> `loading` -> (`empty` | `live` | `permission_denied` | `error` | `disconnected`)
        ├─ Step 1: Initial `get(ref(db, 'aehran_store_v3/orders'))` (handles empty DB accurately)
        ├─ Step 2: Child listeners (`onChildAdded`, `onChildChanged`, `onChildRemoved`) -> batched 35ms flush
        ├─ Step 3: `.info/connected` + `onIdTokenChanged` + `visibilitychange` + `online` + 45s health poll
        ├─ Step 4: Controlled Self-Healing Recovery on transient `PERMISSION_DENIED` / token expiry (`getIdToken(true)` + re-verify + clean re-attach)
        └─ Targeted Writes: `__aehranFirebaseUpdateOrder(id, patch)` updates status/delivery fields directly without rewriting `/orders`
```

---

## 2. Key Architectural Guarantees

### Session & Cache Isolation Between Storefront and Admin
| Boundary | Storefront (`index (29).html`) | Admin Panel (`admin (19).html`) |
|---|---|---|
| Firebase App Name | `[DEFAULT]` | `'aehran-admin'` |
| Auth IndexedDB Key | `[DEFAULT]` | `'aehran-admin'` |
| Local Orders Cache | `aehran_orders` (customer-scoped) | `aehran_admin_orders_cache` (admin-scoped) |
| Local Returns Cache | `aehran_returns` (customer-scoped) | `aehran_admin_returns_cache` (admin-scoped) |
| Cross-Tab `storage` Sync | Customer events | Admin keys only (ignores `aehran_orders` & `aehran_returns`) |

### Error Handling & State Transparency
- The Admin Orders header renders `#aeOrdersSyncBanner` showing live status (`Firebase Live`, `0 orders`, `Connection interrupted`, or `Permission denied / error` with error code and manual **Reconnect** trigger).
- Stale cached records are never labeled `"Firebase Live"` when disconnected or denied.
- Customer checkout (`strict: true`) throws and surfaces retry feedback when a write fails rather than showing false order confirmation.

### Centralized Diagnostics
- Implemented in [firebase-diagnostics.js](file:///d:/firebase-reliability/firebase-diagnostics.js) and embedded inline in both Admin (`window.__aehranAdminDiagnostics`, surfaced under **Data Sync -> System Health & Diagnostics**) and storefront (customer-safe restricted mode).
- Tracks `INIT_FAILURE`, `AUTH_FAILURE`, `PERMISSION_DENIED`, `INVALID_REFERENCE`, `ORDER_CREATE_FAILURE`, `ORDER_FETCH_FAILURE`, `LISTENER_FAILURE`, `CONNECTION_INTERRUPTED`, `CONNECTION_RESTORED`, `UNEXPECTED_RESPONSE`, `ORDER_VALIDATION_ERROR`, `DUPLICATE_ORDER_ID`, and `AUTH_LISTENER_SYNC`.
- Scrubs sensitive fields (`password`, `token`, `idToken`, `email`, `phone`, `address`, `razorpaySignature`, `razorpayPaymentId`, `?auth=` URL tokens, `Bearer` headers) before logging or display.
