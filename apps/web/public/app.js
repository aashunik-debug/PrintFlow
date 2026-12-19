const API = localStorage.getItem("pf_api") || "http://localhost:4000";
document.getElementById("apiOriginLabel").textContent = API;

const state = {
  token: localStorage.getItem("pf_token") || "",
  user: JSON.parse(localStorage.getItem("pf_user") || "null"),
  uploadedDocId: null,
  printersByShop: new Map(),
};

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => { el.style.display = "none"; }, 4000);
}

function paiseToInr(p) {
  return "₹" + (Number(p || 0) / 100).toFixed(2);
}

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function apiFetch(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
  if (opts.body && !(opts.body instanceof Uint8Array) && !(opts.body instanceof ArrayBuffer)) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${API}${path}`, { ...opts, headers, credentials: "include" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderAuthBar() {
  const bar = document.getElementById("authBar");
  if (!state.user) {
    bar.innerHTML = '<span class="muted">Not signed in</span>';
    return;
  }
  bar.innerHTML = `
    <span class="badge green">${esc(state.user.role)}</span>
    <span>${esc(state.user.name || state.user.email || "Guest")}</span>
    <button class="btn secondary" id="logoutBtn" style="padding:0.3rem 0.65rem">Logout</button>
  `;
  document.getElementById("logoutBtn").onclick = async () => {
    try { await apiFetch("/auth/logout", { method: "POST", body: JSON.stringify({}) }); } catch {}
    state.token = "";
    state.user = null;
    localStorage.removeItem("pf_token");
    localStorage.removeItem("pf_user");
    renderAuthBar();
    toast("Signed out & session revoked");
  };
}

function setSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem("pf_token", token);
  localStorage.setItem("pf_user", JSON.stringify(user));
  renderAuthBar();
}

// Tabs
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const target = btn.dataset.tab;
    ["customer", "shopkeeper", "admin"].forEach((t) => {
      document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== target);
    });
    if (target === "customer") loadCustomerDashboard();
    if (target === "shopkeeper") loadShopkeeperDashboard();
    if (target === "admin") loadAdminDashboard();
  };
});

// Auth handlers
document.getElementById("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await apiFetch("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: fd.get("email"), password: fd.get("password") }),
    });
    setSession(res.accessToken, res.user);
    toast(`Welcome back, ${res.user.name || res.user.email} (${res.user.role})`);
    loadCustomerDashboard();
  } catch (err) { toast(err.message); }
};

document.getElementById("registerForm").onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await apiFetch("/auth/register", {
      method: "POST",
      body: JSON.stringify({ name: fd.get("name"), email: fd.get("email"), password: fd.get("password") }),
    });
    setSession(res.accessToken, res.user);
    toast("Account created!");
  } catch (err) { toast(err.message); }
};

document.getElementById("guestBtn").onclick = async () => {
  try {
    const res = await apiFetch("/auth/guest", { method: "POST", body: JSON.stringify({}) });
    setSession(res.accessToken, { role: "CUSTOMER", name: "Guest Session" });
    toast("Guest session active");
  } catch (err) { toast(err.message); }
};

// Customer: Nearby & QR
async function selectShopBySlug(qrSlug) {
  try {
    const data = await apiFetch(`/s/${encodeURIComponent(qrSlug)}`);
    document.getElementById("selectedShopId").value = data.shop.id;
    const sel = document.getElementById("selectedPrinterId");
    sel.innerHTML = data.printers.map((p) =>
      `<option value="${p.id}">${esc(p.displayName)} (${esc(p.status)}) — B&W ${paiseToInr(p.pricingJson?.bwSinglePaise)}/pg</option>`
    ).join("") || '<option value="">No printers configured</option>';
    toast(`Selected ${data.shop.name}`);
  } catch (err) { toast(err.message); }
}

document.getElementById("findNearbyBtn").onclick = async () => {
  const lat = document.getElementById("nearLat").value;
  const lng = document.getElementById("nearLng").value;
  try {
    const data = await apiFetch(`/shops/nearby?lat=${lat}&lng=${lng}&radiusKm=10`);
    const list = document.getElementById("nearbyShopsList");
    list.innerHTML = data.shops.map((s) => `
      <div class="item">
        <div class="item-head">
          <strong>${esc(s.name)}</strong>
          <span class="badge green">${s.onlinePrinterCount}/${s.totalPrinterCount} printers online</span>
        </div>
        <div class="muted">${esc(s.address)} • ${Math.round(s.distanceMeters)}m away • Slug: <code>${esc(s.qrSlug)}</code></div>
        <button class="btn secondary" data-slug="${esc(s.qrSlug)}">Select Shop</button>
      </div>
    `).join("") || '<div class="muted">No approved shops found nearby.</div>';
    list.querySelectorAll("button[data-slug]").forEach((b) => {
      b.onclick = () => selectShopBySlug(b.dataset.slug);
    });
  } catch (err) { toast(err.message); }
};

document.getElementById("resolveQrBtn").onclick = () => {
  const slug = document.getElementById("qrSlugInput").value.trim();
  if (slug) selectShopBySlug(slug);
};

// Customer: Upload & Verify Document
document.getElementById("uploadDocBtn").onclick = async () => {
  const file = document.getElementById("docFileInput").files[0];
  if (!file) return toast("Choose a PDF, PNG, or JPG first");
  try {
    const pre = await apiFetch("/documents/presign-upload", {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type || "application/pdf",
        fileSizeBytes: file.size,
      }),
    });
    const putRes = await fetch(pre.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": file.type || "application/pdf" },
      body: file,
    });
    if (!putRes.ok) throw new Error(`Storage upload failed (${putRes.status})`);
    const comp = await apiFetch(`/documents/${pre.documentId}/complete`, { method: "POST", body: JSON.stringify({}) });
    state.uploadedDocId = pre.documentId;
    document.getElementById("uploadedDocStatus").textContent =
      `Verified! Document ID: ${pre.documentId} • Exact pages: ${comp.document?.pageCount ?? "Queued"}`;
    toast("Document uploaded & verified!");
  } catch (err) { toast(err.message); }
};

// Customer: Place Idempotent Order
document.getElementById("placeOrderBtn").onclick = async () => {
  const shopId = document.getElementById("selectedShopId").value;
  const printerId = document.getElementById("selectedPrinterId").value;
  if (!shopId || !printerId || !state.uploadedDocId) {
    return toast("Select a shop, printer, and upload a document first");
  }
  try {
    const idemKey = `web-${crypto.randomUUID()}`;
    const res = await apiFetch("/orders", {
      method: "POST",
      headers: { "Idempotency-Key": idemKey },
      body: JSON.stringify({
        shopId,
        printerId,
        documentId: state.uploadedDocId,
        printConfig: {
          colorMode: document.getElementById("cfgColor").value,
          duplex: document.getElementById("cfgDuplex").value === "true",
          copies: Number(document.getElementById("cfgCopies").value),
          paperSize: "A4",
          pageRange: document.getElementById("cfgRange").value.trim() || "ALL",
        },
      }),
    });
    toast(`Order ${res.order.orderCode} created — Total ${paiseToInr(res.order.totalPaise)}`);
    loadCustomerDashboard();
  } catch (err) { toast(err.message); }
};

async function loadCustomerDashboard() {
  if (!state.token) return;
  try {
    const data = await apiFetch("/dashboard/customer");
    const list = document.getElementById("customerOrdersList");
    list.innerHTML = data.orders.map((o) => `
      <div class="item">
        <div class="item-head">
          <strong>${esc(o.orderCode)} ${o.dailyTokenNo ? `(Token #${o.dailyTokenNo})` : ""}</strong>
          <span class="badge ${o.status === "READY" || o.status === "COLLECTED" ? "green" : "amber"}">${esc(o.status)}</span>
        </div>
        <div class="muted">Total: ${paiseToInr(o.totalPaise)} • ${esc(o.printConfig.colorMode)} • ${o.printConfig.copies}x • Range: ${esc(o.printConfig.pageRange)}</div>
        ${o.pickupPin ? `<div class="pin-box">Private Pickup PIN: ${esc(o.pickupPin)}</div>` : ""}
      </div>
    `).join("") || '<div class="muted">No orders yet.</div>';
  } catch (err) { toast(err.message); }
}
document.getElementById("refreshCustBtn").onclick = loadCustomerDashboard;

// Shopkeeper Dashboard
document.getElementById("createShopForm").onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await apiFetch("/shops", {
      method: "POST",
      body: JSON.stringify({
        name: fd.get("name"),
        address: fd.get("address"),
        city: fd.get("city"),
        latitude: Number(fd.get("latitude")),
        longitude: Number(fd.get("longitude")),
      }),
    });
    toast("Shop submitted for Super Admin approval!");
    loadShopkeeperDashboard();
  } catch (err) { toast(err.message); }
};

async function loadShopkeeperDashboard() {
  if (!state.token) return;
  try {
    const data = await apiFetch("/dashboard/shopkeeper");
    const sList = document.getElementById("shopkeeperShopsList");
    sList.innerHTML = data.shops.map((s) => `
      <div class="item">
        <div class="item-head">
          <strong>${esc(s.name)}</strong>
          <span class="badge ${s.isApproved ? "green" : "amber"}">${s.isApproved ? "APPROVED" : "PENDING"}</span>
        </div>
        <div class="muted">QR Slug: <code>${esc(s.qrSlug)}</code> • Ledger Balance: <strong>${paiseToInr(data.balances[s.id] || 0)}</strong></div>
        <div class="form-inline">
          <button class="btn secondary" data-toggle="${s.id}" data-open="${!s.isAcceptingOrders}">
            ${s.isAcceptingOrders ? "Pause Orders" : "Open for Orders"}
          </button>
          <button class="btn" data-pair="${s.id}">Mint Agent Pairing Code</button>
        </div>
      </div>
    `).join("") || '<div class="muted">No shops owned by this account.</div>';

    sList.querySelectorAll("button[data-toggle]").forEach((b) => {
      b.onclick = async () => {
        try {
          await apiFetch(`/shops/${b.dataset.toggle}/status`, {
            method: "PATCH",
            body: JSON.stringify({ isAcceptingOrders: b.dataset.open === "true" }),
          });
          loadShopkeeperDashboard();
        } catch (err) { toast(err.message); }
      };
    });

    sList.querySelectorAll("button[data-pair]").forEach((b) => {
      b.onclick = async () => {
        try {
          const p = await apiFetch(`/shops/${b.dataset.pair}/agent-pairings`, {
            method: "POST",
            body: JSON.stringify({ machineName: "Shop-Counter-PC" }),
          });
          toast(`Pairing Code: ${p.pairingCode} (valid 10m) — run: node apps/print-agent-node/agent.mjs --pair ${p.pairingCode}`);
        } catch (err) { toast(err.message); }
      };
    });

    const oList = document.getElementById("shopkeeperOrdersList");
    oList.innerHTML = data.orders.map((o) => `
      <div class="item">
        <div class="item-head">
          <strong>${esc(o.orderCode)} ${o.dailyTokenNo ? `— Token #${o.dailyTokenNo}` : ""}</strong>
          <span class="badge">${esc(o.status)}</span>
        </div>
        <div class="muted">${paiseToInr(o.totalPaise)} • ${esc(o.printConfig.colorMode)} • ${o.printConfig.copies}x</div>
        <div class="form-inline">
          <input placeholder="4-digit PIN" maxlength="4" style="max-width:120px" id="pin-${o.id}" />
          <button class="btn success" data-collect="${o.id}">Verify PIN & Collect</button>
          <button class="btn danger" data-refund="${o.id}">Refund</button>
        </div>
      </div>
    `).join("") || '<div class="muted">No incoming orders yet.</div>';

    oList.querySelectorAll("button[data-collect]").forEach((b) => {
      b.onclick = async () => {
        const pin = document.getElementById(`pin-${b.dataset.collect}`).value.trim();
        try {
          await apiFetch(`/orders/${b.dataset.collect}/collect`, {
            method: "POST",
            body: JSON.stringify({ pickupPin: pin }),
          });
          toast("PIN verified! Order marked COLLECTED.");
          loadShopkeeperDashboard();
        } catch (err) { toast(err.message); }
      };
    });

    oList.querySelectorAll("button[data-refund]").forEach((b) => {
      b.onclick = async () => {
        try {
          await apiFetch(`/orders/${b.dataset.refund}/refund`, {
            method: "POST",
            body: JSON.stringify({ reason: "Shopkeeper initiated refund" }),
          });
          toast("Order refunded & ledger reversed.");
          loadShopkeeperDashboard();
        } catch (err) { toast(err.message); }
      };
    });
  } catch (err) { toast(err.message); }
}
document.getElementById("refreshShopBtn").onclick = loadShopkeeperDashboard;

// Super Admin Dashboard
async function loadAdminDashboard() {
  if (!state.token) return;
  try {
    const data = await apiFetch("/dashboard/admin");
    document.getElementById("adminKpis").innerHTML = `
      <div class="kpi"><div class="muted">Total Shops</div><div class="kpi-val">${data.kpis.totalShops}</div></div>
      <div class="kpi"><div class="muted">Pending Approvals</div><div class="kpi-val">${data.kpis.pendingShops}</div></div>
      <div class="kpi"><div class="muted">Total Orders</div><div class="kpi-val">${data.kpis.totalOrders}</div></div>
      <div class="kpi"><div class="muted">Gross Volume</div><div class="kpi-val">${paiseToInr(data.kpis.grossRevenuePaise)}</div></div>
    `;

    const sList = document.getElementById("adminShopsList");
    sList.innerHTML = data.shops.map((s) => `
      <div class="item">
        <div class="item-head">
          <strong>${esc(s.name)} (${esc(s.city)})</strong>
          <span class="badge ${s.isApproved ? "green" : "amber"}">${s.isApproved ? "APPROVED" : "PENDING"}</span>
        </div>
        <div class="muted">Commission: ${(s.commissionBps / 100).toFixed(2)}% • Slug: <code>${esc(s.qrSlug)}</code></div>
        <div class="form-inline">
          <button class="btn ${s.isApproved ? "danger" : "success"}" data-approve="${s.id}" data-next="${!s.isApproved}">
            ${s.isApproved ? "Suspend Shop" : "Approve Shop"}
          </button>
        </div>
      </div>
    `).join("") || '<div class="muted">No shops registered yet.</div>';

    sList.querySelectorAll("button[data-approve]").forEach((b) => {
      b.onclick = async () => {
        try {
          await apiFetch(`/admin/shops/${b.dataset.approve}/approval`, {
            method: "PATCH",
            body: JSON.stringify({ isApproved: b.dataset.next === "true" }),
          });
          toast("Shop approval updated!");
          loadAdminDashboard();
        } catch (err) { toast(err.message); }
      };
    });

    document.getElementById("adminAuditList").innerHTML = data.auditLogs.map((l) => `
      <div class="item">
        <div class="item-head"><strong>${esc(l.action)}</strong><span class="muted">${new Date(l.createdAt).toLocaleString()}</span></div>
        <div class="muted">${esc(l.targetType)}: <code>${esc(l.targetId)}</code></div>
      </div>
    `).join("") || '<div class="muted">No audit events yet.</div>';
  } catch (err) { toast(err.message); }
}
document.getElementById("refreshAdminBtn").onclick = loadAdminDashboard;
document.getElementById("reconcileBtn").onclick = async () => {
  try {
    const r = await apiFetch("/admin/reconcile-payments", { method: "POST", body: JSON.stringify({}) });
    toast(`Reconciled: ${r.reconciled}, Expired: ${r.expired}, Checked: ${r.checked}`);
  } catch (err) { toast(err.message); }
};

renderAuthBar();
