# AEHRAN Firebase Setup & Production Deployment Guide

## 1. Prerequisites
- Node.js `v20+` (tested with `v24.21.0`)
- Java JDK `21+` (required by Firebase Realtime Database Emulator)
- Firebase CLI (`firebase-tools`)

## 2. Repository Structure (`firebase-reliability/`)
- `database.rules.json` — Production-ready RTDB rules and indexes
- `firebase.json` — Firebase CLI config (database rules, functions source, Auth/RTDB emulator ports)
- `.firebaserc.example` — Project ID template (copy to `.firebaserc` locally; do not commit project secrets)
- `.env.example` — Environment template (no live secrets)
- `functions/index.js` — Repaired callable functions (`createRazorpayOrder`, `verifyRazorpayPayment`, `createCodOrder`)
- `firebase-diagnostics.js` — Centralized sanitized diagnostics & order schema validator
- `order-reliability-tests.js` — Automated Emulator lifecycle & security test suite

## 3. Initial Local Setup

```bash
cd d:\firebase-reliability
copy .firebaserc.example .firebaserc
# Edit .firebaserc with your Firebase project ID (e.g. "aehran123")
npm install
cd functions && npm install && cd ..
```

## 4. Provision Admin Access in Realtime Database

An Admin account requires **both**:
1. A Firebase Authentication user (Email/Password), whose `<uid>` is added to `/aehran_admins/<uid>` in Realtime Database:
   ```json
   {
     "aehran_admins": {
       "<FIREBASE_AUTH_ADMIN_UID>": {
         "role": "Admin",
         "active": true,
         "email": "admin@aehran.com"
       }
     }
   }
   ```
   *(Accepted roles: `"admin"`, `"Admin"`, `"Manager"`, `"Employee"`, or boolean `true`.)*
2. A matching active staff record under `/aehran_admin_accounts/<staffId>` with the same lowercase `email`.

> Note: Clients cannot write to `aehran_admins/$uid` (`".write": false`). Add new admin UIDs from Firebase Console, Firebase CLI, or a trusted Admin SDK script.

## 5. Configuring Cloud Functions Secrets (Razorpay)

Never hardcode secrets in HTML or commit `.env` files. Set secrets via Firebase CLI:

```bash
firebase functions:secrets:set RAZORPAY_KEY_ID
firebase functions:secrets:set RAZORPAY_KEY_SECRET
```

## 6. Running Automated Tests Locally (Emulator Only)

Verify syntax and execute all automated tests against local Firebase Auth (`127.0.0.1:9099`) and RTDB (`127.0.0.1:9000`) emulators without touching production data:

```bash
npm run lint
npm run test:emulator
```

*(On Windows, ensure `JAVA_HOME` points to JDK 21+ and `%JAVA_HOME%\bin` is on `PATH`.)*

## 7. Production Deployment Checklist

1. **Confirm tests & lint pass locally** (`npm run lint` and `npm run test:emulator`).
2. **Deploy updated Realtime Database rules & indexes first:**
   ```bash
   firebase deploy --only database
   ```
3. **Deploy updated Cloud Functions (if using Functions tier):**
   ```bash
   firebase deploy --only functions
   ```
4. **Upload repaired HTML files (`index.html` from [index (29).html](file:///d:/Downloads/index%20(29).html), `admin.html` from [admin (19).html](file:///d:/Downloads/admin%20(19).html)) to your static host / Firebase Hosting.**
5. **Post-deploy smoke verification:**
   - Open Admin Panel in Incognito, sign in with Admin Firebase Auth credentials, confirm `#aeOrdersSyncBanner` displays **Live**, and check **Data Sync** shows `Verified` and `Connected`.
   - Open Storefront in a separate tab (or same browser), sign in as a customer account, place 1 test order, verify it appears live in Admin Panel without refreshing, then cancel or archive cleanly.
