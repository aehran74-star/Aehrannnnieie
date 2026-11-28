const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const Razorpay = require("razorpay");
const crypto = require("crypto");

admin.initializeApp();

const db = admin.database();
const ROOT = "aehran_store_v3";

const RAZORPAY_KEY_ID = defineSecret("RAZORPAY_KEY_ID");
const RAZORPAY_KEY_SECRET = defineSecret("RAZORPAY_KEY_SECRET");

const common = {
  region: "asia-southeast1",
  timeoutSeconds: 60,
  memory: "256MiB",
  secrets: [RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET],
};

const n = (v, fallback = 0) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};
const money = v => Math.round(n(v) * 100) / 100;
const clean = v => v == null ? "" : String(v).trim();
const makeOrderId = () => "AHR" + Date.now() + "-" + crypto.randomBytes(3).toString("hex").toUpperCase();

function gstSettings(cms) {
  const g = cms?.gstSettings || {};
  return {
    enabled: g.enabled !== false,
    defaultRate: Math.max(0, n(g.defaultRate, 5)),
    higherRate: Math.max(0, n(g.higherRate, 12)),
    threshold: Math.max(0, n(g.threshold, 1000)),
    mode: g.mode === "inclusive" ? "inclusive" : "exclusive",
    businessState: clean(g.businessState),
  };
}

function gstForLine(value, g) {
  const price = money(Math.max(0, value));
  if (!g.enabled) return { taxable: price, rate: 0, gst: 0, total: price };

  const rate = price <= g.threshold ? g.defaultRate : g.higherRate;

  if (g.mode === "inclusive") {
    const tax = money(price * rate / (100 + rate));
    return { taxable: money(price - tax), rate, gst: tax, total: price };
  }

  const tax = money(price * rate / 100);
  return { taxable: price, rate, gst: tax, total: money(price + tax) };
}

function discountFromCMS(cms, code, subtotal) {
  const discounts = Array.isArray(cms?.discounts) ? cms.discounts : [];
  const d = discounts.find(x =>
    x && x.active !== false &&
    clean(x.code).toUpperCase() === clean(code).toUpperCase()
  );
  if (!d || subtotal < n(d.min, 0)) return 0;

  let value = d.type === "percent"
    ? subtotal * n(d.value, 0) / 100
    : n(d.value, 0);

  if (n(d.max, 0) > 0) value = Math.min(value, n(d.max, 0));
  return money(Math.min(subtotal, Math.max(0, value)));
}

function calculateCart(cart, products, cms, couponCode, customerState, paymentMethod) {
  const g = gstSettings(cms);
  const rows = Array.isArray(cart) ? cart : [];
  const productMap = new Map((products || []).map(p => [String(p.id), p]));

  let subtotal = 0;
  const items = [];

  for (const row of rows) {
    const p = productMap.get(String(row.id));
    if (!p) {
      throw new HttpsError("invalid-argument", "One of the selected products is no longer available.");
    }

    const qty = Math.max(1, Math.floor(n(row.qty, 1)));
    const stock = Math.max(0, Math.floor(n(p.stock, 0)));
    if (stock < qty) {
      throw new HttpsError("failed-precondition", `${clean(p.name || "Product")} is out of stock or has insufficient stock.`);
    }

    const unitPrice = Math.max(0, n(p.price, 0));
    subtotal += unitPrice * qty;

    items.push({
      id: p.id,
      name: clean(p.name),
      price: unitPrice,
      old: n(p.old, unitPrice),
      qty,
      size: clean(row.size),
      color: clean(row.color),
      fatherSize: clean(row.fatherSize),
      sonSize: clean(row.sonSize),
      img: clean(p.img),
    });
  }

  subtotal = money(subtotal);

  const couponDiscount = discountFromCMS(cms, couponCode, subtotal);

  const offer = cms?.productOffers || {};
  const bundle = offer.bundle || {};
  const qtyTotal = items.reduce((s, x) => s + x.qty, 0);
  let bundlePercent = 0;
  if (offer.enabled !== false && bundle.enabled !== false) {
    if (qtyTotal >= n(bundle.buy3Qty, 3)) bundlePercent = n(bundle.buy3Percent, 15);
    else if (qtyTotal >= n(bundle.buy2Qty, 2)) bundlePercent = n(bundle.buy2Percent, 10);
  }
  const bundleDiscount = money(subtotal * bundlePercent / 100);

  const prepaid = offer.prepaid || {};
  const isCOD = /\bcod\b|cash on delivery/i.test(clean(paymentMethod));
  const prepaidDiscount = (!isCOD && offer.enabled !== false && prepaid.enabled !== false)
    ? money(subtotal * n(prepaid.percent, 5) / 100)
    : 0;

  const totalDiscount = money(Math.min(subtotal, couponDiscount + bundleDiscount + prepaidDiscount));
  const afterDiscount = money(Math.max(0, subtotal - totalDiscount));

  let taxableAmount = 0, gstAmount = 0, grandTotal = 0;
  const ratio = subtotal > 0 ? afterDiscount / subtotal : 0;

  for (const item of items) {
    const rawLine = money(item.price * item.qty);
    const discountedLine = money(rawLine * ratio);
    const c = gstForLine(discountedLine, g);
    taxableAmount += c.taxable;
    gstAmount += c.gst;
    grandTotal += c.total;
  }

  taxableAmount = money(taxableAmount);
  gstAmount = money(gstAmount);

  const sellerState = clean(g.businessState);
  const buyerState = clean(customerState);
  const sameState = sellerState && buyerState &&
    sellerState.toLowerCase() === buyerState.toLowerCase();

  const cgstAmount = sameState ? money(gstAmount / 2) : 0;
  const sgstAmount = sameState ? money(gstAmount - cgstAmount) : 0;
  const igstAmount = sameState ? 0 : gstAmount;

  const shippingAmount = Math.max(0, n(cms?.checkout?.shippingAmount, 0));
  grandTotal = money(grandTotal + shippingAmount);

  return {
    items,
    subtotal,
    discount: totalDiscount,
    couponDiscount,
    bundleDiscount,
    bundlePercent,
    prepaidDiscount,
    taxableAmount,
    gstEnabled: g.enabled,
    gstRate: items.length ? gstForLine(money(items[0].price * items[0].qty), g).rate : 0,
    gstAmount,
    cgstAmount,
    sgstAmount,
    igstAmount,
    taxType: sameState ? "CGST_SGST" : "IGST",
    shippingAmount,
    grandTotal,
    mode: g.mode,
  };
}

function requireAuth(request) {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Please sign in before placing an order.");
  }
  return request.auth;
}

function orderFromPayload(payload, calc, payment, auth) {
  const c = payload?.customer || {};
  const id = clean(payload?.clientOrderId) || makeOrderId();
  const accountEmail = clean(auth?.token?.email).toLowerCase();
  const typedEmail = clean(c.email).toLowerCase();
  const email = accountEmail || typedEmail;

  return {
    id,
    uid: clean(auth?.uid),
    accountEmail,
    date: new Date().toISOString(),
    syncedAt: Date.now(),
    status: "Placed",
    payment: "Razorpay",
    paymentStatus: payment.status || "paid",
    paymentVerified: payment.verified === true,
    razorpayOrderId: payment.orderId || "",
    razorpayPaymentId: payment.paymentId || "",
    name: clean(c.name),
    email,
    phone: clean(c.phone),
    address: clean(c.address),
    addressArea: clean(c.addressArea),
    city: clean(c.city),
    state: clean(c.state),
    pincode: clean(c.pincode),
    addressType: clean(c.addressType || "Home"),
    items: calc.items,
    total: calc.grandTotal,
    subtotal: calc.subtotal,
    discount: calc.discount,
    taxableAmount: calc.taxableAmount,
    gstRate: calc.gstRate,
    gstAmount: calc.gstAmount,
    cgstAmount: calc.cgstAmount,
    sgstAmount: calc.sgstAmount,
    igstAmount: calc.igstAmount,
    taxType: calc.taxType,
    gstMode: calc.mode,
    couponCode: clean(payload?.couponCode),
    paymentMethod: clean(payload?.paymentMethod || "Razorpay"),
    source: payment.source || "cloud-function",
  };
}

exports.createRazorpayOrder = onCall(common, async request => {
  try {
    requireAuth(request);
    const data = request.data || {};
    const snap = await db.ref(ROOT).once("value");
    const root = snap.val() || {};
    const cms = root.cms || {};
    const products = Array.isArray(root.products)
      ? root.products
      : Object.values(root.products || {});

    const calc = calculateCart(
      data.cart,
      products,
      cms,
      data.couponCode,
      data.customer?.state,
      data.paymentMethod
    );

    if (!calc.items.length || calc.grandTotal <= 0) {
      throw new HttpsError("invalid-argument", "Your cart is empty or the payable amount is invalid.");
    }

    const keyId = clean(RAZORPAY_KEY_ID.value()) || clean(cms?.checkout?.gateway?.keyId);
    const keySecret = clean(RAZORPAY_KEY_SECRET.value());

    if (!keyId || !keySecret) {
      console.error("Razorpay server credentials are not configured.");
      throw new HttpsError("failed-precondition", "Razorpay server configuration is missing.");
    }

    if (!/^rzp_(live|test)_/i.test(keyId)) {
      throw new HttpsError("failed-precondition", "Invalid Razorpay Key ID configuration.");
    }

    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });

    const receipt = makeOrderId().slice(0, 40);
    const order = await razorpay.orders.create({
      amount: Math.round(calc.grandTotal * 100),
      currency: "INR",
      receipt,
      notes: {
        source: "AEHRAN Storefront",
        uid: request.auth.uid,
        couponCode: clean(data.couponCode),
        customerPhone: clean(data.customer?.phone),
      },
    });

    return {
      orderId: order.id,
      amount: Number(order.amount),
      currency: order.currency || "INR",
      keyId,
      calculation: {
        gstRate: calc.gstRate,
        gstAmount: calc.gstAmount,
        taxableAmount: calc.taxableAmount,
        subtotal: calc.subtotal,
        discount: calc.discount,
        shippingAmount: calc.shippingAmount,
        total: calc.grandTotal,
        mode: calc.mode,
      },
    };
  } catch (err) {
    console.error("createRazorpayOrder failed", err);
    if (err instanceof HttpsError) throw err;
    throw new HttpsError("internal", "Unable to create Razorpay order. Please retry.");
  }
});

exports.verifyRazorpayPayment = onCall(common, async request => {
  try {
    const auth = requireAuth(request);
    const data = request.data || {};
    const orderId = clean(data.razorpayOrderId);
    const paymentId = clean(data.razorpayPaymentId);
    const signature = clean(data.razorpaySignature);

    if (!orderId || !paymentId || !signature) {
      throw new HttpsError("invalid-argument", "Incomplete Razorpay payment response.");
    }

    const keySecret = clean(RAZORPAY_KEY_SECRET.value());
    if (!keySecret) {
      throw new HttpsError("failed-precondition", "Razorpay server secret is not configured.");
    }

    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    const expBuf = Buffer.from(expected, "utf8");
    const sigBuf = Buffer.from(signature, "utf8");
    if (expBuf.length !== sigBuf.length || !crypto.timingSafeEqual(expBuf, sigBuf)) {
      throw new HttpsError("permission-denied", "Razorpay payment signature verification failed.");
    }

    const snap = await db.ref(ROOT).once("value");
    const root = snap.val() || {};
    const cms = root.cms || {};
    const products = Array.isArray(root.products)
      ? root.products
      : Object.values(root.products || {});

    const calc = calculateCart(
      data.cart,
      products,
      cms,
      data.couponCode,
      data.customer?.state,
      "Razorpay"
    );

    const order = orderFromPayload(
      data,
      calc,
      { status: "paid", verified: true, orderId, paymentId, source: "razorpay-verified" },
      auth
    );

    const orderRef = db.ref(`${ROOT}/orders/${order.id}`);
    const existing = await orderRef.once("value");
    if (existing.exists()) {
      return { order: existing.val(), duplicate: true };
    }

    await orderRef.set(order);
    await db.ref(`${ROOT}/meta`).update({
      updatedAt: Date.now(),
      lastOrderId: order.id,
      lastWriteSource: "razorpay-verified",
    });

    return { order };
  } catch (err) {
    console.error("verifyRazorpayPayment failed", err);
    if (err instanceof HttpsError) throw err;
    throw new HttpsError("internal", "Payment verification failed. No order was confirmed.");
  }
});

exports.createCodOrder = onCall(common, async request => {
  try {
    const auth = requireAuth(request);
    const data = request.data || {};
    const snap = await db.ref(ROOT).once("value");
    const root = snap.val() || {};
    const cms = root.cms || {};
    const products = Array.isArray(root.products)
      ? root.products
      : Object.values(root.products || {});

    const calc = calculateCart(
      data.cart,
      products,
      cms,
      data.couponCode,
      data.customer?.state,
      "COD"
    );

    const order = orderFromPayload(
      data,
      calc,
      { status: "cod", verified: false, orderId: "", paymentId: "", source: "cod-callable" },
      auth
    );
    order.payment = "COD";
    order.paymentStatus = "cod";

    const orderRef = db.ref(`${ROOT}/orders/${order.id}`);
    const existing = await orderRef.once("value");
    if (existing.exists()) {
      return { order: existing.val(), duplicate: true };
    }

    await orderRef.set(order);
    await db.ref(`${ROOT}/meta`).update({
      updatedAt: Date.now(),
      lastOrderId: order.id,
      lastWriteSource: "cod-callable",
    });

    return { order };
  } catch (err) {
    console.error("createCodOrder failed", err);
    if (err instanceof HttpsError) throw err;
    throw new HttpsError("internal", "Unable to place COD order.");
  }
});
