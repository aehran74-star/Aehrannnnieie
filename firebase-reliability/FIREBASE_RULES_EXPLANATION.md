# AEHRAN Firebase Realtime Database Rules Documentation

Rules file: [database.rules.json](file:///d:/firebase-reliability/database.rules.json)

## Design Principles

1. **Deny-by-default root:** `".read": false`, `".write": false` at root `/`.
2. **No public PII / order exposure:** Neither `orders`, `returns`, `customerAccounts`, nor `aehran_admin_accounts` have public read access.
3. **Reusable Admin Predicate:** A user counts as an AEHRAN Admin/Staff operator only when authenticated (`auth != null`) AND either:
   - Custom claim `auth.token.admin === true`, OR
   - `root.child('aehran_admins').child(auth.uid).val() === true`, OR
   - `root.child('aehran_admins').child(auth.uid).child('active').val() === true` with `role` in `['admin', 'Admin', 'Manager', 'Employee']`.

---

## Path-by-Path Breakdown

| Database Path | `.read` | `.write` | Validation & Indexes |
|---|---|---|---|
| `/` | `false` | `false` | Closed at root; all access must be granted explicitly below. |
| `aehran_admins/$uid` | Authenticated user reading **only their own** UID (`auth.uid === $uid`) | `false` (server / Firebase Console / Admin SDK only) | Prevents privilege escalation from client browsers while letting Admin Panel verify role cleanly. |
| `aehran_admin_accounts` | Verified Admin only | Verified Admin only | `$staffId/.validate` requires string `id`, string `email`, string `role`, boolean `active`. Never exposed publicly. |
| `aehran_image_store_v1/$key` | `true` (public assets referenced as `dbimg:` by storefront) | Verified Admin only | `.validate` requires `data` (`data:image/` or `data:video/`), length `< 12,000,000`. |
| `aehran_store_v3` | Verified Admin only at parent | Verified Admin only at parent | Inherited by admin operations across all storefront branches. |
| `aehran_store_v3/products`, `cms`, `meta`, `collections`, `bannersV2` | `true` (public catalog & CMS) | Inherited from `aehran_store_v3` (Admin only) | Publicly readable for storefront visitors; tamper-proof from browsers. |
| `aehran_store_v3/reviews/$productId/$reviewId` | `true` | Admin OR authenticated customer **creating new** review with `newData.child('uid').val() === auth.uid` (`!data.exists()`) | Prevents existing review deletion/overwrites; validates `name` (1–100), `title` (1–200), `text` (1–2000), `stars` (1–5), `date`, optional `uid`. |
| `aehran_store_v3/orders` | Admin (`read` all) OR customer querying **exclusively** `orderByChild('uid').equalTo(auth.uid)` OR verified customer querying `orderByChild('email').equalTo(auth.token.email)` | Inherited at parent (Admin) or per `$orderId` below | `.indexOn`: `["uid", "email", "accountEmail", "date", "syncedAt", "status"]` — supports fast indexed queries and admin sorting without full-scan warnings. |
| `aehran_store_v3/orders/$orderId` | Admin OR order owner (`data.child('uid').val() === auth.uid`) OR verified email match | Admin OR owner **new order creation** (`!data.exists()`, `uid === auth.uid`, `id === $orderId`, `status === 'Placed'`, `phone` >= 8 chars, `paymentVerified` absent or `false`) OR owner **cancellation** (`Placed`/`Confirmed` -> `Cancelled`, `cancelledBy === 'user'`, `id`/`uid`/`total`/`subtotal`/`email`/`date`/`payment`/`paymentStatus` and primary line item `items/0` immutable) | Enforces `hasChildren(['id', 'date', 'status', 'name', 'email', 'total', 'items'])`, valid status enum (`Placed`, `Confirmed`, `Packed`, `Shipped`, `Delivered`, `Cancelled`), `total` in `0..5,000,000`, non-empty `items` where each item validates `name`, `qty` (`1..100`), `price` (`0..1,000,000`). |
| `aehran_store_v3/returns/$returnId` | Admin OR owner querying `orderByChild('uid').equalTo(auth.uid)` / `data.child('uid').val() === auth.uid` | Admin OR owner creating new return (`!data.exists()`, `uid === auth.uid`, `status === 'Requested'`) referencing an `orderId` owned by `auth.uid` (or verified matching email) | Requires `['id', 'orderId', 'status', 'date']`. Blocks customers from filing returns against another customer's order ID. |
| `aehran_store_v3/customerAccounts/$uid` | Admin OR account owner (`auth.uid === $uid`) | Admin OR account owner (`auth.uid === $uid`) | Enforces `uid === $uid` and string `email` (`<= 200` chars). Completely blocks cross-customer account enumeration. |

---

## Deploying & Verifying Rules Safely

1. Never edit rules directly to `".read": true` or `".write": true` for debugging.
2. Validate locally against the emulator test suite before deploying:
   ```bash
   npm run test:emulator
   ```
3. Deploy rules alone when rolling out rule changes:
   ```bash
   firebase deploy --only database
   ```
