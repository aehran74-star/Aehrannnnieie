# AEHRAN Firebase Realtime Database & Order Fetching Audit

## 1. Audited Project Scope

| Component | Target File / Directory | Stack & SDK |
|---|---|---|
| Customer Storefront | [index (29).html](file:///d:/Downloads/index%20(29).html) | Vanilla HTML/CSS/ES6 + Modular Firebase Web SDK `12.18.0` (`firebase-app.js`, `firebase-auth.js`, `firebase-database.js`, `firebase-functions.js`, `firebase-analytics.js`) |
| Admin Panel | [admin (19).html](file:///d:/Downloads/admin%20(19).html) | Vanilla HTML/CSS/ES6 + Modular Firebase Web SDK `12.18.0` + REST Image Bridge |
| Cloud Functions | [functions/index.js](file:///d:/firebase-reliability/functions/index.js) | Firebase Functions v2 (`firebase-functions/v2/https`), `firebase-admin`, Razorpay Node SDK, region `asia-southeast1` |
| Realtime Database Rules | [database.rules.json](file:///d:/firebase-reliability/database.rules.json) | Firebase RTDB Rules covering `aehran_admins`, `aehran_admin_accounts`, `aehran_image_store_v1`, and `aehran_store_v3` |
| Firebase Configuration | `projectId: "aehran123"`, `databaseURL: "https://aehran123-default-rtdb.asia-southeast1.firebasedatabase.app"` | Shared project across storefront, Admin Panel, and Cloud Functions |

---

## 2. Confirmed Root Causes of Missing & Stalling Orders

### Root Cause 1 — Same-Origin Firebase Auth Session Collision (`[DEFAULT]` App Clobbering)
- **What existed:** Both `index (29).html` (`aehran-firebase-storefront-module`) and `admin (19).html` (`aehran-admin-image-db-module` and `aehran-firebase-admin-module`) initialized Firebase using `getApps().length ? getApp() : initializeApp(firebaseConfig)` (`[DEFAULT]`).
- **Impact:** Firebase Auth stores persistence in IndexedDB keyed by `apiKey` + `appName` (`[DEFAULT]`). Opening the storefront on the same origin and signing in with a customer account silently replaced the Admin Panel's authenticated user UID in IndexedDB, while `sessionStorage.aehran_admin_panel` stayed `"1"`. Subsequent Admin reads/writes hit RTDB as a customer UID -> `PERMISSION_DENIED` -> Firebase permanently cancelled Admin listeners.
- **Fix applied:** `admin (19).html` (`aehran-admin-image-db-module` and `aehran-firebase-admin-module`) now initializes an isolated named Firebase App instance (`ADMIN_APP_NAME = 'aehran-admin'`). Storefront customer sessions (`[DEFAULT]`) and Admin sessions (`aehran-admin`) never overwrite each other.

### Root Cause 2 — Storefront Unawaited Order Saves & Silent Failure Masking
- **What existed:** In `index (29).html`:
  - `aeLocalCodFallbackFinal` and `aeFinalizeLegacyRazorpayOrder` called `window.__aehranFirebasePushOrder?.(order)` **without `await`**, mutated local `orders`/`cart`/`stock`, and immediately invoked `aeHandleSecureOrderResult({ order })` showing `"Order confirmed"`.
  - If Firebase rejected the write (rule mismatch, network timeout, expired token) or hit a 6-digit random ID collision (`'AHR' + Math.floor(100000 + Math.random()*900000)` against `!data.exists()`), the order remained stranded in `localStorage.aehran_pending_orders_v1` in the customer's browser and never reached Firebase or Admin.
  - `functions/index.js` (`orderFromPayload`) omitted `uid`, `accountEmail`, and `syncedAt`, and used `'AHR' + Date.now()` IDs without `clientOrderId` idempotency.
- **Fix applied:**
  - `makeClientOrderId` / `__aehranMakeOrderId` creates collision-resistant IDs (`AHR-<base36-timestamp>-<random-hex>`).
  - `__aehranFirebasePushOrder(order, { strict: true })` validates required order fields (`id`, `uid`, `date`, `status`, `name`, `email`, `phone`, `items`, `total`), enforces normalized lowercase `email` and digits-only `phone`, checks for idempotent server existence on retry (`get(orderRef)` if `PERMISSION_DENIED` occurs after an ACK loss), and `finalPlaceOrder` **awaits** Firebase confirmation before clearing cart or displaying `"Order confirmed"`.
  - `functions/index.js` requires `request.auth.uid`, stamps `uid`, lowercase `email`, `accountEmail`, `syncedAt`, uses cryptographic suffixes in `makeOrderId()`, and honors `clientOrderId` to prevent duplicates if a slow COD callable triggers fallback.

### Root Cause 3 — Cross-Tab `localStorage` Private Order Overwrite
- **What existed:** Both `index (29).html` and `admin (19).html` read/wrote `aehran_orders` and `aehran_returns`. When a customer (or admin testing checkout in another tab on the same origin) loaded the storefront, `index (29).html` wrote customer-only orders (0 or a few orders) to `localStorage['aehran_orders']`. The `storage` listener in `admin (19).html` immediately replaced Admin's full `orders` list with that customer-scoped subset.
- **Fix applied:** Admin Panel uses isolated keys `aehran_admin_orders_cache` and `aehran_admin_returns_cache` and ignores storefront `aehran_orders` / `aehran_returns` storage events.

### Root Cause 4 — Unauthenticated Security Rule Failures, Listener Cancellation & No Recovery
- **What existed in `admin (19).html`:**
  - `aehran-firebase-admin-module` called `loadAdminUsersCloud()` at module boot before authentication restored.
  - `startLive()` attached both `onValue(ref(db, ROOT + '/orders'))` and `onValue(ref(db, ROOT))` (downloading full catalog/media/reviews repeatedly), ignored empty snapshots (`if (!x.exists()) return`), could auto-overwrite `/aehran_store_v3` if `get()` saw `!s.exists()`, and had `if (__liveUid === u.uid) return;` with no `.info/connected` monitor, no `onIdTokenChanged` handler, and no listener recovery after `PERMISSION_DENIED` or WebSocket drops.
  - `aehran-final-reliability-fix` re-declared unauthenticated `restGet`/`restPut` (missing `?auth=<token>`), overriding the authenticated REST helpers defined earlier in the file and double-wrapping `commit`.
  - `login()` fell back to `window.__aehranAdminOffline = true` with local `DEFAULT_ADMIN_USERS` whenever Firebase denied access, allowing unauthorized logins while live listeners remained dead.
- **Fix applied:**
  - Admin `login()` requires verified Firebase Auth sign-in AND active membership in `aehran_admins/<uid>` (or custom claim `admin === true`) via `__aehranVerifyAdminAccess(email)` and matching active `aehran_admin_accounts` record. Offline bypass removed.
  - Replaced full-root `onValue(ROOT)` with targeted child listeners (`onChildAdded`, `onChildChanged`, `onChildRemoved` on `aehran_store_v3/orders` after initial `get()`) plus targeted listeners on `products`, `cms`, `reviews`, `returns`, `paymentSettlements`, `customerUsers`, `customerAccounts`, `collections`, `bannersV2`, `aehran_admin_accounts`, and `meta`.
  - Added explicit `feedState` (`idle`, `loading`, `empty`, `live`, `permission_denied`, `error`, `disconnected`), `.info/connected` monitoring, `onIdTokenChanged`, exponential-backoff token-refresh listener recovery (`scheduleRecovery`), and an interactive sync status banner (`#aeOrdersSyncBanner`) on the Orders page plus diagnostics table in Data Sync (`backendPage`).
  - Targeted order mutations (`__aehranFirebaseUpdateOrder`) update individual order fields cleanly in RTDB instead of rewriting `/orders`.
  - Rest helpers in `aehran-final-reliability-fix` now attach `?auth=<idToken>` and refuse unauthenticated writes.

### Root Cause 5 — Historical Security Rule Gaps & Customer Query Mismatches
- **What existed across prior rules & code:**
  - Storefront queried `orders` only by `email` (mixed-case input possible) while legacy rules required `email_verified === true` on `orders/.read`, blocking email/password signups before email verification.
  - Previous rule iterations used `admins` instead of `aehran_admins`, omitted `$orderId/.write`, or blocked customer self-cancellation because `!data.exists()` disallowed existing-order updates.
  - Storefront `submitReview` overwrote the entire array `reviews/<productId>`, which fails secure `$reviewId` rules for non-admin customers, and Admin `reviewsPage()` assumed `reviewsDB[pid]` is always an array.
- **Fix applied:**
  - Customer storefront queries `orders` by `uid` (always allowed for authenticated user matching `uid === auth.uid`) AND optionally merges `email` query when `emailVerified === true` using lowercase `email`.
  - [database.rules.json](file:///d:/firebase-reliability/database.rules.json) indexes `["uid", "email", "accountEmail", "date", "syncedAt", "status"]` on `orders`, allows customer creation (`!data.exists() && newData.child('uid').val() === auth.uid && ...`) and tightly constrained customer self-cancellation (`Placed`/`Confirmed` -> `Cancelled`, immutable price/email/uid/items/payment), enforces return ownership (`order.uid === auth.uid` or verified email), and scopes customer reviews to individual `!data.exists()` `$reviewId` records.
  - Both storefront and Admin normalize review maps `{ [reviewId]: reviewObj }` to arrays (preserving `.id`), and Admin `deleteReview` deletes targeted `$reviewId` keys.

### Root Cause 6 — Additional Verified Bugs Repaired
1. **`loadCloudBanners()` ReferenceError:** `index (29).html` referenced undefined variable `v` in `normalizeBanners(v)`. Now fetches `aehran_store_v3/bannersV2` before normalizing.
2. **Checkout Modal Clobbering:** `bridge.__aeSafeWrapped` in `index (29).html` unconditionally ran `route(true)` after remote updates; now guards against active `#checkout`, `.order-success`, and `#modalWrap.open`.
3. **Razorpay Busy-Lock Premature Reset & Missing `ondismiss`:** `finalPlaceOrder` previously released `__aehranPaymentBusy` right when `rz.open()` launched; now holds busy state until `handler`, `payment.failed`, or `modal.ondismiss` settles.
4. **Sign-Out Profile Cleanup:** Storefront `aehran-customer-auth-module` `onAuthStateChanged` previously cleared `profile` only on initial boot (`else if (was && ...)`), failing to clear local `profile` on explicit sign-out transitions; now clears whenever `u` becomes `null`.
5. **`submitReturnRequest` Async Race:** Storefront return handler and pre-wrap previously raced local state with unawaited Firebase push; now awaits `__aehranFirebasePushReturn` strictly before persisting locally.
