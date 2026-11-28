# AEHRAN Firebase Reliability & Realtime Order System

Permanent architectural repair, hardened Realtime Database security rules, centralized diagnostics, and Firebase Emulator automated testing suite for the AEHRAN ecommerce storefront and Admin Panel.

## Repaired Project Files

- Storefront (repaired in place): [index (29).html](file:///d:/Downloads/index%20(29).html)
- Admin Panel (repaired in place): [admin (19).html](file:///d:/Downloads/admin%20(19).html)
- Database Security Rules: [database.rules.json](file:///d:/firebase-reliability/database.rules.json)
- Cloud Functions: [functions/index.js](file:///d:/firebase-reliability/functions/index.js)
- Centralized Diagnostics Utility: [firebase-diagnostics.js](file:///d:/firebase-reliability/firebase-diagnostics.js)
- Automated Emulator Test Suite: [order-reliability-tests.js](file:///d:/firebase-reliability/order-reliability-tests.js)

## Documentation

- [FIREBASE_AUDIT.md](file:///d:/firebase-reliability/FIREBASE_AUDIT.md) — Root cause investigation across storefront, admin, Cloud Functions, and security rules
- [FIREBASE_RULES_EXPLANATION.md](file:///d:/firebase-reliability/FIREBASE_RULES_EXPLANATION.md) — Detailed rule-by-rule security & index breakdown
- [ORDER_SYSTEM_ARCHITECTURE.md](file:///d:/firebase-reliability/ORDER_SYSTEM_ARCHITECTURE.md) — End-to-end order lifecycle, session isolation, and recovery design
- [FIREBASE_SETUP.md](file:///d:/firebase-reliability/FIREBASE_SETUP.md) — Local emulator setup, admin UID provisioning, and production deployment steps
- [ORDER_TEST_REPORT.md](file:///d:/firebase-reliability/ORDER_TEST_REPORT.md) — Automated Emulator suite execution report & measured latencies

## Quick Verification (Emulator Only)

```bash
cd d:\firebase-reliability
npm run lint
npm run test:emulator
```

## Security & Privacy Notes

- Never commit `.env`, `.firebaserc` with private tokens, or service account key JSON files.
- Never place live orders into production during testing; `order-reliability-tests.js` enforces local emulator host guards (`127.0.0.1` / `localhost`).
