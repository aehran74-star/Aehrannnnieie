# AEHRAN Automated Firebase Order Reliability Test Report

## Test Environment

| Property | Value |
|---|---|
| Test Runner | [order-reliability-tests.js](file:///d:/firebase-reliability/order-reliability-tests.js) |
| Rules Verified | [database.rules.json](file:///d:/firebase-reliability/database.rules.json) |
| Diagnostics Module | [firebase-diagnostics.js](file:///d:/firebase-reliability/firebase-diagnostics.js) |
| Command | `npm run lint` + `firebase emulators:exec --project demo-aehran-test --only auth,database "node order-reliability-tests.js"` |
| Auth Emulator Target | `127.0.0.1:9099` |
| Database Emulator Target | `127.0.0.1:9000` (Project: `demo-aehran-test`) |
| Production Safety | **Enforced** — test script aborts if hosts are non-local; zero writes sent to production `aehran123` |
| Overall Result | **22 passed, 0 failed (Total 22)** · Exit code `0` |

---

## Executed Test Cases & Measured Results

| ID | Scenario | Status | Duration | Observed Outcome |
|---|---|---|---|---|
| `T16a` | Empty orders database initialization | PASS | `349ms` | Cleanly detected empty state (`exists=false`) with 0 diagnostic errors |
| `T01` | Customer creates a valid order | PASS | `266ms` | Order `AHR-TEST-T01-MX05TURY` validated, written to RTDB, and read back with matching `uid` |
| `T02` | Admin receives new order in realtime | PASS | `62ms` | Delivered to Admin `onChildAdded` listener in `62ms` |
| `T03` | Admin receives multiple orders (distinct customers) | PASS | `171ms` | Orders from `customer1` and `customer2` delivered in `40ms` |
| `T04` | **15 orders created sequentially** | PASS | `476ms` | 15/15 sequential writes completed in `446ms`; full Admin sync completed `+30ms` later |
| `T05` | **15 orders submitted concurrently (`Promise.all`)** | PASS | `373ms` | 15/15 concurrent writes completed in `372ms`; Admin already synced (`+0ms`, `33` total orders in Admin) |
| `T06` | Existing orders load when fresh Admin dashboard opens | PASS | `114ms` | Fresh Admin client instance loaded all `33` pre-existing orders |
| `T07` | New order appears live without browser refresh | PASS | `74ms` | Live order `AHR-LIVE-NOREFRESH-01` appeared across 2 concurrent open Admin tabs in `0ms` |
| `T08` | Order updates propagate live (Admin status + Customer self-cancel) | PASS | `332ms` | Admin status transition (`Packed`) and Customer cancellation (`Cancelled`, `cancelledBy: 'user'`) synced bi-directionally |
| `T09` | Unauthorized & non-admin users blocked | PASS | `230ms` | Unauthenticated & non-admin reads on `orders`, `aehran_admin_accounts`, `customerAccounts` and writes to `products`/`aehran_image_store_v1` denied (`PERMISSION_DENIED`) |
| `T10` | Customers cannot read another customer's orders | PASS | `155ms` | Cross-customer direct & query reads blocked; `cust2` query returned only its own `15` orders |
| `T11` | Customers cannot modify other orders or tamper immutable fields | PASS | `220ms` | Cross-customer edits, price (`total`) changes, post-pack cancellations, and browser `paymentVerified: true` rejected |
| `T12` | Invalid order payloads rejected by validator & rules | PASS | `129ms` | All 6 malformed order variants (empty items, negative total, invalid status, short phone, `Shipped` on create, ID mismatch) rejected |
| `T13` | Missing UID rejected & logged safely | PASS | `72ms` | Caught by `validateOrderSchema` and denied (`PERMISSION_DENIED`) by RTDB rules; diagnostic recorded with `uidPresent: false` |
| `T14` | Temporary network disconnection handling | PASS | `16ms` | `.info/connected` transitioned cleanly to `false` (`0ms`) while offline order placed by customer |
| `T15` | Reconnection restores realtime updates | PASS | `197ms` | Reconnected in `80ms`, caught missed offline order (`+103ms`), and received post-reconnect live order (`+0ms`) |
| `T16b` | Page refresh & storefront/admin Auth session isolation | PASS | `119ms` | Verified isolated app sessions (`adminApp` vs `cust1App`) and refreshed Admin app restoring `36+` orders |
| `T16c` | Admin logout/login listener cleanup (no duplicates/leaks) | PASS | `244ms` | 3 logout/login cycles completed with `0` active listeners remaining after detach (final order count `36`) |
| `T16d` | Duplicate order submission overwrite prevention | PASS | `66ms` | Re-writing existing `AHR-SEQ-02` rejected by `!data.exists()` rule |
| `T16e` | Returns & Reviews ownership/append-only rules | PASS | `180ms` | Owner return allowed (`Requested`); cross-customer return & full review tree overwrites denied |
| `T16f` | Diagnostics PII & token redaction audit | PASS | `5ms` | Confirmed zero leakage of `password`, `email`, `phone`, `address`, `razorpaySignature`, `Bearer` tokens, or `?auth=` URLs; storefront logs isolated |
| `T16g` | Repaired Storefront & Admin HTML script syntax & checks | PASS | `4982ms` | Verified all Storefront (`23` classic, `4` ESM) and Admin (`10` classic, `2` ESM) scripts parse cleanly with Node `--check` and include required fixes |

---

## Key Issues Caught & Resolved During Testing

1. **RTDB Rule Function Compatibility:** Firebase RTDB Simulator rejected `.numChildren()` in `$orderId/.write`. Replaced cleanly with valid `RuleDataSnapshot` checks validating `total`, optional `subtotal`, and primary line-item fields (`items/0/name`, `qty`, `price`), then verified by emulator compilation and `T11`/`T16e`.
2. **Test Emulator Namespace Alignment:** Ensured client SDK apps and `@firebase/rules-unit-testing` pointed to the identical RTDB namespace (`demo-aehran-test`).
3. **Strict Non-JS Tag Filtering:** Scoped HTML syntax verification to JS/ESM `<script>` tags cleanly (skipping `application/ld+json` structured data tags) and verified every inline script block with `node --check`.
