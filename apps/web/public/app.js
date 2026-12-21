(() => {
  "use strict";

  const state = {
    apiUrl: "http://localhost:4000",
    accessToken: "",
    refreshPromise: null,
    checkoutBusy: false,
    sseRetryMs: 2000,
    sseRetryTimer: null,
    user: null,
    roleTab: "customer",
    adminTab: "overview",
    sse: null,
    selectedShopId: "",
    selectedPrinterId: "",
    selectedDocId: "",
    selectedDocName: "",
    activeDocs: [],
    mergeSelection: new Set(),
    printConfig: {
      colorMode: "BW",
      duplex: false,
      copies: 1,
      paperSize: "A4",
      orientation: "PORTRAIT",
      pagesPerSheet: 1,
      pageRange: "ALL",
    },
    lastPendingOrderId: "",
    skShops: [],
    skActiveShopId: "",
    previewBlobUrl: "",
  };

  const $ = (id) => document.getElementById(id);
  const esc = (v) =>
    String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  const inr = (paise) => "₹" + (Number(paise || 0) / 100).toFixed(2);

  function showToast(msg, kind = "") {
    const el = $("toast");
    el.textContent = msg;
    el.className = "toast" + (kind ? " " + kind : "");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 3600);
  }

  function openModal(title, html) {
    $("modalTitle").textContent = title;
    $("modalBody").innerHTML = html;
    $("modalBackdrop").classList.remove("hidden");
  }
  function closeModal() {
    $("modalBackdrop").classList.add("hidden");
    $("modalBody").innerHTML = "";
    if (state.previewBlobUrl) {
      URL.revokeObjectURL(state.previewBlobUrl);
      state.previewBlobUrl = "";
    }
  }

  async function silentRefreshToken() {
    if (state.refreshPromise) return state.refreshPromise;
    state.refreshPromise = (async () => {
      try {
        const res = await fetch(state.apiUrl + "/auth/refresh", {
          method: "POST",
          credentials: "include",
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (data && data.accessToken) {
          state.accessToken = data.accessToken;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        state.refreshPromise = null;
      }
    })();
    return state.refreshPromise;
  }

  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (state.accessToken) headers.Authorization = "Bearer " + state.accessToken;
    if (opts.body && typeof opts.body === "object" && !(opts.body instanceof Blob)) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(state.apiUrl + path, {
      ...opts,
      headers,
      credentials: "include",
    });
    const ct = res.headers.get("content-type") || "";
    if (opts.raw) {
      if (!res.ok) {
        const txt = await res.text();
        throw new Error(txt || "Request failed (" + res.status + ")");
      }
      return res;
    }
    if (res.status === 401 && !opts._retried && !path.startsWith("/auth/")) {
      const refreshed = await silentRefreshToken();
      if (refreshed) {
        return api(path, { ...opts, _retried: true });
      }
    }
    const data = ct.includes("application/json") ? await res.json() : await res.text();
    if (!res.ok) {
      throw new Error((data && data.error) || "Request failed (" + res.status + ")");
    }
    return data;
  }

  function canAccessTab(tab) {
    if (tab === "customer") return true;
    const role = state.user && state.user.role;
    if (tab === "shopkeeper") return role === "SHOPKEEPER" || role === "SUPER_ADMIN";
    if (tab === "admin") return role === "SUPER_ADMIN";
    return false;
  }

  function setRoleTab(tab) {
    if (!canAccessTab(tab)) {
      tab = "customer";
    }
    state.roleTab = tab;
    document.querySelectorAll("[data-role-tab]").forEach((b) => {
      const allowed = canAccessTab(b.dataset.roleTab);
      b.classList.toggle("hidden", !allowed);
      b.classList.toggle("active", b.dataset.roleTab === tab);
    });
    $("view-customer").classList.toggle("hidden", tab !== "customer");
    $("view-shopkeeper").classList.toggle("hidden", tab !== "shopkeeper");
    $("view-admin").classList.toggle("hidden", tab !== "admin");
    $("stickyCheckout").classList.toggle("hidden", tab !== "customer" || !state.user);
    if (tab === "shopkeeper" && state.user) loadShopkeeperDashboard();
    if (tab === "admin" && state.user) loadAdminDashboard();
  }

  function setAdminTab(tab) {
    state.adminTab = tab;
    document.querySelectorAll("[data-admin-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.adminTab === tab);
    });
    ["overview", "users", "printers", "orders", "disputes", "settings"].forEach((t) => {
      $("adTab-" + t).classList.toggle("hidden", t !== tab);
    });
    if (tab === "users") loadAdminUsers();
    if (tab === "printers") loadAdminPrinters();
    if (tab === "orders") { loadAdminOrders(); loadAdminRefunds(); }
    if (tab === "disputes") loadAdminTickets();
    if (tab === "settings") loadAdminSettings();
  }

  function disconnectSse() {
    clearTimeout(state.sseRetryTimer);
    state.sseRetryTimer = null;
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    $("sseDot").classList.remove("live");
    $("sseStatusText").textContent = "Offline";
  }

  async function connectSse() {
    disconnectSse();
    if (!state.user) return;
    try {
      const { ticket } = await api("/events/ticket", { method: "POST" });
      const es = new EventSource(state.apiUrl + "/events/stream?ticket=" + encodeURIComponent(ticket));
      state.sse = es;
      es.addEventListener("connected", () => {
        state.sseRetryMs = 2000;
        $("sseDot").classList.add("live");
        $("sseStatusText").textContent = "Live";
      });
      es.addEventListener("NOTIFICATION", (ev) => {
        const d = JSON.parse(ev.data || "{}");
        showToast(d.title || "New notification", "success");
        loadNotifications();
      });
      es.addEventListener("WALLET_UPDATE", () => loadWallet());
      es.addEventListener("ORDER_STATUS", () => {
        if (state.roleTab === "customer") loadCustomerDashboard();
      });
      es.addEventListener("QUEUE_UPDATE", () => {
        if (state.roleTab === "shopkeeper") loadShopkeeperDashboard();
      });
      es.addEventListener("PRINTER_ALERT", (ev) => {
        const d = JSON.parse(ev.data || "{}");
        showToast("Printer Alert: " + (d.message || d.code), "error");
        if (state.roleTab === "shopkeeper") loadShopkeeperDashboard();
      });
      es.addEventListener("session_revoked", () => {
        disconnectSse();
        state.accessToken = "";
        state.user = null;
        localStorage.removeItem("pf_access_token");
        updateAuthUi();
        showToast("Session ended. Please sign in again.", "error");
      });
      es.onerror = () => {
        es.close();
        state.sse = null;
        $("sseDot").classList.remove("live");
        if (!state.user) {
          $("sseStatusText").textContent = "Offline";
          return;
        }
        $("sseStatusText").textContent = "Reconnecting";
        const delay = state.sseRetryMs;
        state.sseRetryMs = Math.min(state.sseRetryMs * 2, 30000);
        clearTimeout(state.sseRetryTimer);
        state.sseRetryTimer = setTimeout(() => connectSse(), delay);
      };
    } catch {
      $("sseDot").classList.remove("live");
      $("sseStatusText").textContent = "Offline";
    }
  }

  function updateAuthUi() {
    const u = state.user;
    $("userLabel").textContent = u ? (u.isGuest ? "Guest Session" : u.name + " (" + u.role + ")") : "Not signed in";
    $("logoutBtn").classList.toggle("hidden", !u);
    $("walletPill").classList.toggle("hidden", !u);
    $("notifBellBtn").classList.toggle("hidden", !u);
    $("authSection").classList.toggle("hidden", Boolean(u));
    setRoleTab(canAccessTab(state.roleTab) ? state.roleTab : "customer");
    if (u) {
      loadWallet();
      loadNotifications();
      loadCustomerDashboard();
      connectSse();
    } else {
      disconnectSse();
    }
  }

  async function restoreSession() {
    localStorage.removeItem("pf_access_token");
    try {
      await silentRefreshToken();
      if (!state.accessToken) {
        state.user = null;
        updateAuthUi();
        return;
      }
      const me = await api("/auth/me");
      state.user = me.user;
      updateAuthUi();
    } catch {
      state.user = null;
      updateAuthUi();
    }
  }

  async function loadWallet() {
    if (!state.user) return;
    try {
      const w = await api("/wallet");
      $("walletPill").textContent = "Wallet: " + inr(w.balancePaise);
    } catch { /* ignore */ }
  }

  async function loadNotifications() {
    if (!state.user) return;
    try {
      const res = await api("/notifications");
      $("notifUnread").textContent = String(res.unreadCount || 0);
      const list = $("notifList");
      if (!res.notifications.length) {
        list.innerHTML = '<div class="muted small">No notifications yet.</div>';
        return;
      }
      list.innerHTML = res.notifications
        .map(
          (n) => `<div class="item-card ${n.isRead ? "" : "selected"}">
            <div class="row" style="justify-content: space-between">
              <strong>${esc(n.title)}</strong>
              ${n.isRead ? "" : `<button class="btn sm" data-read-notif="${esc(n.id)}">Read</button>`}
            </div>
            <div class="muted small">${esc(n.body)}</div>
          </div>`,
        )
        .join("");
      list.querySelectorAll("[data-read-notif]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api("/notifications/" + btn.dataset.readNotif + "/read", { method: "PATCH" });
          loadNotifications();
        });
      });
    } catch { /* ignore */ }
  }

  // ---- Customer: Shops & QR ----
  async function searchShops() {
    const lat = $("latInput").value;
    const lng = $("lngInput").value;
    try {
      const res = await api(`/shops/nearby?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}&radiusMeters=10000`);
      renderShops(res.shops || []);
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  async function resolveQrSlug(slug) {
    if (!slug) return;
    try {
      const res = await api("/s/" + encodeURIComponent(slug));
      renderShops([{ ...res.shop, distanceMeters: 0, onlinePrinterCount: (res.printers || []).filter((p) => p.status === "ONLINE").length, printers: res.printers }]);
      selectShop(res.shop.id, res.printers || []);
      showToast("Shop selected from QR: " + res.shop.name, "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  function renderShops(shops) {
    const box = $("shopsList");
    if (!shops.length) {
      box.innerHTML = '<div class="muted small">No approved shops found nearby yet.</div>';
      return;
    }
    box.innerHTML = shops
      .map(
        (s) => `<div class="item-card ${s.id === state.selectedShopId ? "selected" : ""}">
          <div class="row" style="justify-content: space-between">
            <strong>${esc(s.name)}</strong>
            <span class="badge ${s.isAcceptingOrders ? "success" : "warning"}">${s.isAcceptingOrders ? "Open" : "Paused"}</span>
          </div>
          <div class="muted small">${esc(s.address)}, ${esc(s.city)} · ${Math.round(Number(s.distanceMeters || 0))}m</div>
          <div class="row" style="margin-top: 6px; justify-content: space-between">
            <span class="badge mono">${esc(s.qrSlug)}</span>
            <button class="btn sm primary" data-pick-slug="${esc(s.qrSlug)}">Select Shop</button>
          </div>
        </div>`,
      )
      .join("");
    box.querySelectorAll("[data-pick-slug]").forEach((b) => {
      b.addEventListener("click", () => resolveQrSlug(b.dataset.pickSlug));
    });
  }

  function selectShop(shopId, printers) {
    state.selectedShopId = shopId;
    $("selectedShopId").value = shopId;
    const sel = $("printerSelect");
    sel.innerHTML = (printers || [])
      .map((p) => `<option value="${esc(p.id)}">${esc(p.displayName)} [${esc(p.status)}]</option>`)
      .join("");
    state.selectedPrinterId = printers && printers[0] ? printers[0].id : "";
    if (state.selectedPrinterId) sel.value = state.selectedPrinterId;
    refreshQuote();
  }

  // ---- Customer: Upload, Merge, Preview ----
  async function uploadDoc() {
    if (!state.user) return showToast("Please sign in or continue as Guest first", "error");
    const file = $("docFileInput").files[0];
    if (!file) return showToast("Choose a PDF, image, or Office document first", "error");
    try {
      const presign = await api("/documents/presign-upload", {
        method: "POST",
        body: { filename: file.name, mimeType: file.type || "application/pdf", fileSizeBytes: file.size },
      });
      const putRes = await fetch(presign.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type || "application/pdf" },
        body: file,
      });
      if (!putRes.ok) throw new Error("Storage upload failed (" + putRes.status + ")");
      const comp = await api("/documents/" + presign.documentId + "/complete", { method: "POST" });
      state.selectedDocId = comp.document.id;
      state.selectedDocName = comp.document.originalFilename;
      $("selectedDocBadge").textContent = comp.document.originalFilename + " (" + (comp.document.pageCount || "?") + "p)";
      $("previewDocBtn").disabled = comp.document.conversionStatus !== "READY";
      showToast("Uploaded & verified!", "success");
      loadCustomerDashboard();
      refreshQuote();
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  async function previewSelectedDoc() {
    if (!state.selectedDocId) return;
    try {
      const res = await api("/documents/" + state.selectedDocId + "/preview-file", { raw: true });
      const blob = await res.blob();
      state.previewBlobUrl = URL.createObjectURL(blob);
      openModal(
        "PDF Preview — " + (state.selectedDocName || "Document"),
        `<iframe class="pdf-frame" src="${state.previewBlobUrl}"></iframe>`,
      );
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  async function mergeSelectedDocs() {
    const ids = Array.from(state.mergeSelection);
    if (ids.length < 2) return showToast("Select at least 2 READY PDFs to merge", "error");
    try {
      const res = await api("/documents/merge", {
        method: "POST",
        body: { documentIds: ids, title: "Merged-" + ids.length + "-Files" },
      });
      state.selectedDocId = res.document.id;
      state.selectedDocName = res.document.originalFilename;
      state.mergeSelection.clear();
      $("selectedDocBadge").textContent = res.document.originalFilename + " (" + res.document.pageCount + "p)";
      $("previewDocBtn").disabled = false;
      showToast("Merged into " + res.document.pageCount + "-page PDF!", "success");
      loadCustomerDashboard();
      refreshQuote();
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  // ---- Customer: Quote & Checkout ----
  function syncConfigFromInputs() {
    state.printConfig.copies = Math.max(1, Number($("cfgCopies").value) || 1);
    state.printConfig.pageRange = ($("cfgPageRange").value || "ALL").trim() || "ALL";
    state.printConfig.paperSize = $("cfgPaperSize").value || "A4";
  }

  async function refreshQuote() {
    syncConfigFromInputs();
    if (!state.user || !state.selectedShopId || !state.selectedPrinterId || !state.selectedDocId) return;
    try {
      const res = await api("/orders/quote", {
        method: "POST",
        body: {
          shopId: state.selectedShopId,
          printerId: state.selectedPrinterId,
          documentId: state.selectedDocId,
          printConfig: state.printConfig,
        },
      });
      $("quoteTotalText").textContent = inr(res.quote.totalPaise);
      $("quoteEtaBadge").textContent = "~" + res.eta.estimatedWaitMinutes + " min · " + res.eta.busynessLabel;
      $("quoteEtaBadge").classList.remove("hidden");
      $("quoteSheetsBadge").textContent = res.quote.totalSheets + " sheet(s) · " + res.quote.pagesPerSheet + "-Up";
      $("quoteSheetsBadge").classList.remove("hidden");
      const warn = $("quoteWarning");
      if (res.availabilityWarning) {
        warn.textContent = res.availabilityWarning;
        warn.classList.remove("hidden");
      } else {
        warn.classList.add("hidden");
      }
    } catch (e) {
      $("quoteWarning").textContent = e.message;
      $("quoteWarning").classList.remove("hidden");
    }
  }

  function getCheckoutFingerprint() {
    return [
      state.selectedShopId,
      state.selectedPrinterId,
      state.selectedDocId,
      state.printConfig.colorMode,
      state.printConfig.duplex ? "1" : "0",
      state.printConfig.copies,
      state.printConfig.paperSize,
      state.printConfig.orientation,
      state.printConfig.pagesPerSheet,
      state.printConfig.pageRange,
    ].join("|");
  }

  function getOrCreateCheckoutIdemKey() {
    const storeKey = "pf_idem_" + getCheckoutFingerprint();
    let key = sessionStorage.getItem(storeKey);
    if (!key) {
      key = "ui-" + crypto.randomUUID();
      sessionStorage.setItem(storeKey, key);
    }
    return { storeKey, key };
  }

  function loadRazorpaySdk() {
    if (window.Razorpay) return Promise.resolve(true);
    return new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = "https://checkout.razorpay.com/v1/checkout.js";
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
  }

  async function launchRazorpayCheckout(order, checkout, storeKey) {
    if (!checkout || !checkout.gatewayOrderId) return;
    if (checkout.keyId === "rzp_test_local_dev") {
      showToast("Order " + order.orderCode + " ready (" + inr(order.totalPaise) + "). Configure RAZORPAY_KEY_ID for live UPI or click Pay Wallet.", "success");
      return;
    }
    const ok = await loadRazorpaySdk();
    if (!ok || !window.Razorpay) {
      showToast("Could not load Razorpay Checkout. Check your network and click Check Payment after paying.", "error");
      return;
    }
    const rzp = new window.Razorpay({
      key: checkout.keyId,
      amount: checkout.amountPaise,
      currency: checkout.currency || "INR",
      name: "PrintFlow",
      description: "Print Order " + order.orderCode,
      order_id: checkout.gatewayOrderId,
      prefill: {
        name: (state.user && state.user.name) || "",
        email: (state.user && state.user.email) || "",
      },
      theme: { color: "#1F108E" },
      handler: async (resp) => {
        try {
          const v = await api("/orders/" + order.id + "/verify-payment", {
            method: "POST",
            body: {
              razorpayOrderId: resp.razorpay_order_id,
              razorpayPaymentId: resp.razorpay_payment_id,
              razorpaySignature: resp.razorpay_signature,
            },
          });
          sessionStorage.removeItem(storeKey);
          showToast("Payment verified! Token #" + v.dailyTokenNo + " · PIN: " + v.pickupPin, "success");
          loadCustomerDashboard();
        } catch (err) {
          showToast("Payment received — verifying automatically (" + err.message + ")", "warning");
          await api("/orders/" + order.id + "/check-payment", { method: "POST" }).catch(() => {});
          loadCustomerDashboard();
        }
      },
    });
    rzp.open();
  }

  async function createOrder(payWithWallet) {
    if (state.checkoutBusy) return;
    syncConfigFromInputs();
    if (!state.user) return showToast("Sign in first", "error");
    if (!state.selectedShopId || !state.selectedPrinterId || !state.selectedDocId) {
      return showToast("Select a shop, printer, and uploaded PDF first", "error");
    }
    state.checkoutBusy = true;
    $("createOrderBtn").disabled = true;
    $("payWalletBtn").disabled = true;
    try {
      const { storeKey, key: idemKey } = getOrCreateCheckoutIdemKey();
      const res = await api("/orders", {
        method: "POST",
        headers: { "Idempotency-Key": idemKey },
        body: {
          shopId: state.selectedShopId,
          printerId: state.selectedPrinterId,
          documentId: state.selectedDocId,
          printConfig: state.printConfig,
        },
      });
      state.lastPendingOrderId = res.order.id;
      if (payWithWallet) {
        const w = await api("/orders/" + res.order.id + "/pay-wallet", { method: "POST" });
        sessionStorage.removeItem(storeKey);
        showToast("Paid via Wallet! Token #" + w.order.dailyTokenNo + " · PIN: " + w.pickupPin, "success");
        loadWallet();
      } else {
        await launchRazorpayCheckout(res.order, res.checkout, storeKey);
      }
      loadCustomerDashboard();
    } catch (e) {
      showToast(e.message, "error");
    } finally {
      state.checkoutBusy = false;
      $("createOrderBtn").disabled = false;
      $("payWalletBtn").disabled = !state.lastPendingOrderId;
    }
  }

  async function loadCustomerDashboard() {
    if (!state.user) return;
    try {
      const d = await api("/dashboard/customer");
      state.activeDocs = d.documents || [];
      renderDocsList();
      const ordBox = $("customerOrdersList");
      if (!d.orders || !d.orders.length) {
        ordBox.innerHTML = '<div class="muted small">No orders yet.</div>';
      } else {
        ordBox.innerHTML = d.orders
          .map(
            (o) => `<div class="item-card">
              <div class="row" style="justify-content: space-between">
                <strong class="mono">${esc(o.orderCode)}</strong>
                <span class="badge ${o.status === "READY" || o.status === "COLLECTED" ? "success" : o.status === "PAYMENT_PENDING" ? "warning" : "info"}">${esc(o.status)}</span>
              </div>
              <div class="muted small tabular">Total: ${inr(o.totalPaise)} · Token: #${esc(o.dailyTokenNo ?? "-")} ${o.pickupPin ? "· PIN: " + esc(o.pickupPin) : ""}</div>
              <div class="row" style="margin-top: 8px">
                ${o.status === "PAYMENT_PENDING" ? `<button class="btn sm success" data-pay-wal="${esc(o.id)}">Pay Wallet</button><button class="btn sm primary" data-check-pay="${esc(o.id)}">Check UPI Status</button>` : ""}
                ${["PAID", "QUEUED", "PRINTING", "READY"].includes(o.status) ? `<button class="btn sm primary" data-qr-pass="${esc(o.id)}">Pickup QR</button>` : ""}
                ${["PAID", "QUEUED", "PRINTING", "READY", "COLLECTED", "REFUNDED"].includes(o.status) ? `<button class="btn sm" data-inv="${esc(o.id)}">Invoice PDF</button>` : ""}
                <button class="btn sm" data-repeat="${esc(o.id)}">Repeat</button>
                ${["CREATED", "PAYMENT_PENDING", "PAID", "QUEUED"].includes(o.status) ? `<button class="btn sm danger" data-cancel="${esc(o.id)}">Cancel</button>` : ""}
              </div>
            </div>`,
          )
          .join("");
        ordBox.querySelectorAll("[data-pay-wal]").forEach((b) =>
          b.addEventListener("click", async () => {
            try {
              const r = await api("/orders/" + b.dataset.payWal + "/pay-wallet", { method: "POST" });
              showToast("Paid! Token #" + r.order.dailyTokenNo + " · PIN: " + r.pickupPin, "success");
              loadWallet();
              loadCustomerDashboard();
            } catch (e) { showToast(e.message, "error"); }
          }),
        );
        ordBox.querySelectorAll("[data-check-pay]").forEach((b) =>
          b.addEventListener("click", async () => {
            b.disabled = true;
            try {
              const r = await api("/orders/" + b.dataset.checkPay + "/check-payment", { method: "POST" });
              if (r.reconciled || r.alreadySettled) {
                showToast("Payment confirmed! Token #" + r.dailyTokenNo + (r.pickupPin ? " · PIN: " + r.pickupPin : ""), "success");
              } else {
                showToast(r.message || "Status: " + r.orderStatus);
              }
              loadCustomerDashboard();
            } catch (e) { showToast(e.message, "error"); }
            finally { b.disabled = false; }
          }),
        );
        ordBox.querySelectorAll("[data-qr-pass]").forEach((b) =>
          b.addEventListener("click", async () => {
            try {
              const q = await api("/orders/" + b.dataset.qrPass + "/pickup-qr");
              openModal(
                "Pickup Pass — Token #" + (q.dailyTokenNo || "-"),
                `<div style="text-align:center;padding:12px">
                  <div class="muted">Show this code at the print counter</div>
                  <div style="font-size:2.4rem;font-weight:700;color:var(--primary);letter-spacing:0.18em;margin:10px 0">${esc(q.pickupPin)}</div>
                  <div class="badge mono">${esc(q.qrPayload)}</div>
                </div>`,
              );
            } catch (e) { showToast(e.message, "error"); }
          }),
        );
        ordBox.querySelectorAll("[data-inv]").forEach((b) =>
          b.addEventListener("click", async () => {
            try {
              const res = await api("/orders/" + b.dataset.inv + "/invoice", { raw: true });
              const url = URL.createObjectURL(await res.blob());
              window.open(url, "_blank", "noopener");
            } catch (e) { showToast(e.message, "error"); }
          }),
        );
        ordBox.querySelectorAll("[data-repeat]").forEach((b) =>
          b.addEventListener("click", async () => {
            try {
              const r = await api("/orders/" + b.dataset.repeat + "/repeat", {
                method: "POST",
                headers: { "Idempotency-Key": "rep-" + crypto.randomUUID() },
              });
              showToast("Repeated order " + r.order.orderCode + " (" + inr(r.order.totalPaise) + ")", "success");
              loadCustomerDashboard();
            } catch (e) { showToast(e.message, "error"); }
          }),
        );
        ordBox.querySelectorAll("[data-cancel]").forEach((b) =>
          b.addEventListener("click", async () => {
            try {
              const r = await api("/orders/" + b.dataset.cancel + "/cancel-request", {
                method: "POST",
                body: { reason: "Customer requested cancellation via PWA" },
              });
              showToast(r.cancelledImmediately ? "Order cancelled" : r.message, "success");
              loadCustomerDashboard();
              loadCustomerTickets();
            } catch (e) { showToast(e.message, "error"); }
          }),
        );
      }
      loadCustomerTickets();
    } catch { /* ignore */ }
  }

  function renderDocsList() {
    const box = $("mergeDocsList");
    const docs = state.activeDocs.filter((d) => d.conversionStatus === "READY");
    if (!docs.length) {
      box.innerHTML = "";
      $("mergeDocsBtn").disabled = true;
      return;
    }
    box.innerHTML = docs
      .slice(0, 6)
      .map(
        (d) => `<label class="row small" style="justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border)">
          <span class="row">
            <input type="checkbox" style="width:auto" data-merge-id="${esc(d.id)}" ${state.mergeSelection.has(d.id) ? "checked" : ""} />
            <span>${esc(d.originalFilename)} (${esc(d.pageCount)}p)</span>
          </span>
          <button class="btn sm" data-use-doc="${esc(d.id)}" data-use-name="${esc(d.originalFilename)}">Use</button>
        </label>`,
      )
      .join("");
    box.querySelectorAll("[data-merge-id]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.mergeSelection.add(cb.dataset.mergeId);
        else state.mergeSelection.delete(cb.dataset.mergeId);
        $("mergeDocsBtn").textContent = "Merge Selected PDFs (" + state.mergeSelection.size + ")";
        $("mergeDocsBtn").disabled = state.mergeSelection.size < 2;
      });
    });
    box.querySelectorAll("[data-use-doc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedDocId = btn.dataset.useDoc;
        state.selectedDocName = btn.dataset.useName;
        $("selectedDocBadge").textContent = btn.dataset.useName;
        $("previewDocBtn").disabled = false;
        refreshQuote();
      });
    });
  }

  async function loadCustomerTickets() {
    if (!state.user) return;
    try {
      const r = await api("/support/tickets/mine");
      const box = $("customerTicketsList");
      box.innerHTML = (r.tickets || []).length
        ? r.tickets
            .map(
              (t) => `<div class="item-card">
                <div class="row" style="justify-content:space-between">
                  <strong class="mono">${esc(t.ticketCode)}</strong>
                  <span class="badge">${esc(t.status)}</span>
                </div>
                <div class="small"><strong>${esc(t.subject)}</strong></div>
                <div class="muted small">${esc(t.resolutionNote || t.description)}</div>
              </div>`,
            )
            .join("")
        : '<div class="muted small">No tickets opened.</div>';
    } catch { /* ignore */ }
  }

  // ---- Shopkeeper Dashboard ----
  async function loadShopkeeperDashboard() {
    if (!state.user) return;
    try {
      const d = await api("/dashboard/shopkeeper");
      state.skShops = d.shops || [];
      const sel = $("skShopSelect");
      if (!state.skShops.length) {
        sel.innerHTML = '<option value="">No shops yet</option>';
        $("skOrdersList").innerHTML = '<div class="muted small">Register a shop below to get started.</div>';
        return;
      }
      if (!state.skActiveShopId || !state.skShops.some((s) => s.id === state.skActiveShopId)) {
        state.skActiveShopId = state.skShops[0].id;
      }
      sel.innerHTML = state.skShops
        .map((s) => `<option value="${esc(s.id)}">${esc(s.name)} (${s.isAcceptingOrders ? "Open" : "Paused"})</option>`)
        .join("");
      sel.value = state.skActiveShopId;

      const printers = (d.printers || []).filter((p) => p.shopId === state.skActiveShopId);
      $("skPrintersList").innerHTML = printers.length
        ? printers
            .map(
              (p) => `<div class="item-card">
                <div class="row" style="justify-content:space-between">
                  <strong>${esc(p.displayName)}</strong>
                  <span class="badge ${p.status === "ONLINE" ? "success" : p.status === "DISABLED" ? "danger" : "warning"}">${esc(p.status)}</span>
                </div>
                <div class="muted small mono">${esc(p.osPrinterName)}</div>
              </div>`,
            )
            .join("")
        : '<div class="muted small">No printers added yet.</div>';

      const ords = (d.orders || []).filter((o) => o.shopId === state.skActiveShopId);
      $("skOrdersList").innerHTML = ords.length
        ? ords
            .map(
              (o) => `<div class="item-card">
                <div class="row" style="justify-content:space-between">
                  <strong class="mono">#${esc(o.dailyTokenNo ?? "-")} · ${esc(o.orderCode)}</strong>
                  <span class="badge ${o.status === "READY" ? "success" : o.status === "FAILED" ? "danger" : "info"}">${esc(o.status)}</span>
                </div>
                <div class="muted small tabular">${inr(o.totalPaise)}</div>
                <div class="row" style="margin-top:8px">
                  ${o.status === "READY" ? `<button class="btn sm success" data-sk-collect="${esc(o.id)}">PIN Collect</button>` : ""}
                  ${o.status === "FAILED" ? `<button class="btn sm warning" data-sk-retry="${esc(o.id)}">Retry Print</button>` : ""}
                  ${["PAID", "QUEUED", "FAILED"].includes(o.status) ? `<button class="btn sm danger" data-sk-refund="${esc(o.id)}">Refund</button>` : ""}
                </div>
              </div>`,
            )
            .join("")
        : '<div class="muted small">No orders in queue yet.</div>';

      $("skOrdersList").querySelectorAll("[data-sk-collect]").forEach((b) =>
        b.addEventListener("click", async () => {
          const pin = prompt("Enter customer 4-digit Pickup PIN:");
          if (!pin) return;
          try {
            await api("/orders/" + b.dataset.skCollect + "/collect", { method: "POST", body: { pickupPin: pin } });
            showToast("Order marked COLLECTED!", "success");
            loadShopkeeperDashboard();
          } catch (e) { showToast(e.message, "error"); }
        }),
      );
      $("skOrdersList").querySelectorAll("[data-sk-retry]").forEach((b) =>
        b.addEventListener("click", async () => {
          try {
            await api("/orders/" + b.dataset.skRetry + "/retry-print", { method: "POST" });
            showToast("Re-dispatched print job!", "success");
            loadShopkeeperDashboard();
          } catch (e) { showToast(e.message, "error"); }
        }),
      );
      $("skOrdersList").querySelectorAll("[data-sk-refund]").forEach((b) =>
        b.addEventListener("click", async () => {
          try {
            await api("/orders/" + b.dataset.skRefund + "/refund", { method: "POST", body: { reason: "Shopkeeper refund" } });
            showToast("Refund processed", "success");
            loadShopkeeperDashboard();
          } catch (e) { showToast(e.message, "error"); }
        }),
      );

      // Load alerts & 7d report
      const [alRes, rep] = await Promise.all([
        api("/shops/" + state.skActiveShopId + "/alerts"),
        api("/shops/" + state.skActiveShopId + "/reports/summary?days=7"),
      ]);
      $("skKpiGross").textContent = inr(rep.totals.grossSalesPaise);
      $("skKpiNet").textContent = inr(rep.totals.netPayoutPaise);
      $("skKpiOrders").textContent = String(rep.totals.paidOrders);
      $("skKpiPages").textContent = String(rep.totals.totalPagesPrinted);
      renderBarChart("skSalesChart", rep.daily, "date", "grossSalesPaise");

      $("skAlertsBox").innerHTML = (alRes.alerts || [])
        .map(
          (a) => `<div class="alert-banner ${a.severity === "CRITICAL" ? "danger" : "warning"} row" style="justify-content:space-between">
            <span><strong>${esc(a.code)}:</strong> ${esc(a.message)}</span>
            <button class="btn sm" data-resolve-alert="${esc(a.id)}">Resolve</button>
          </div>`,
        )
        .join("");
      $("skAlertsBox").querySelectorAll("[data-resolve-alert]").forEach((b) =>
        b.addEventListener("click", async () => {
          await api("/shops/" + state.skActiveShopId + "/alerts/" + b.dataset.resolveAlert + "/resolve", { method: "PATCH" });
          loadShopkeeperDashboard();
        }),
      );
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  function renderBarChart(elId, rows, labelKey, valKey) {
    const el = $(elId);
    if (!rows || !rows.length) {
      el.innerHTML = '<div class="muted small">No data in this period yet.</div>';
      return;
    }
    const max = Math.max(1, ...rows.map((r) => Number(r[valKey] || 0)));
    el.innerHTML = rows
      .map((r) => {
        const val = Number(r[valKey] || 0);
        const h = Math.max(6, Math.round((val / max) * 115));
        return `<div class="bar-col" title="${esc(r[labelKey])}: ${inr(val)}">
          <div class="bar-fill" style="height:${h}px"></div>
          <span class="bar-lbl">${esc(String(r[labelKey]).slice(5))}</span>
        </div>`;
      })
      .join("");
  }

  // ---- Super Admin Control Center ----
  async function loadAdminDashboard() {
    if (!state.user) return;
    try {
      const [dash, an] = await Promise.all([
        api("/dashboard/admin"),
        api("/admin/analytics?days=30"),
      ]);
      $("adKpiUsers").textContent = an.kpis.usersTotal + " (" + an.kpis.usersRegistered + ")";
      $("adKpiShops").textContent = an.kpis.shopsApproved + "/" + an.kpis.shopsTotal;
      $("adKpiPrinters").textContent = an.kpis.printersOnline + "/" + an.kpis.printersTotal;
      $("adKpiTickets").textContent = String(an.kpis.openTickets);
      $("adKpiVolume").textContent = inr(an.kpis.grossVolumePaise);
      $("adKpiRevenue").textContent = inr(an.kpis.platformRevenuePaise);
      renderBarChart("adRevenueChart", an.daily, "date", "volumePaise");

      $("adShopsList").innerHTML = (dash.shops || [])
        .map(
          (s) => `<div class="item-card row" style="justify-content:space-between">
            <div>
              <strong>${esc(s.name)}</strong> <span class="muted small">(${esc(s.city)})</span>
              <div class="muted small mono">${esc(s.qrSlug)}</div>
            </div>
            <button class="btn sm ${s.isApproved ? "danger" : "success"}" data-ad-approve="${esc(s.id)}" data-next="${!s.isApproved}">${s.isApproved ? "Suspend" : "Approve"}</button>
          </div>`,
        )
        .join("");
      $("adShopsList").querySelectorAll("[data-ad-approve]").forEach((b) =>
        b.addEventListener("click", async () => {
          await api("/admin/shops/" + b.dataset.adApprove + "/approval", {
            method: "PATCH",
            body: { isApproved: b.dataset.next === "true" },
          });
          loadAdminDashboard();
        }),
      );

      $("adAuditList").innerHTML = (dash.auditLogs || [])
        .slice(0, 15)
        .map(
          (a) => `<div class="small" style="padding:6px 0;border-bottom:1px solid var(--border)">
            <strong>${esc(a.action)}</strong> · ${esc(a.targetType)}:${esc(a.targetId)} <span class="muted">(${esc(a.actorRole || "SYSTEM")})</span>
          </div>`,
        )
        .join("");
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  async function loadAdminUsers() {
    const q = $("adUserSearch").value.trim();
    const res = await api("/admin/users" + (q ? "?q=" + encodeURIComponent(q) : ""));
    $("adUsersTable").innerHTML = `<table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody>${res.users
      .map(
        (u) => `<tr>
          <td>${esc(u.name || "Guest")}</td>
          <td class="mono small">${esc(u.email || "-")}</td>
          <td><span class="badge">${esc(u.role)}</span></td>
          <td><span class="badge ${u.isActive ? "success" : "danger"}">${u.isActive ? "Active" : "Suspended"}</span></td>
          <td><button class="btn sm ${u.isActive ? "danger" : "success"}" data-user-toggle="${esc(u.id)}" data-next="${!u.isActive}">${u.isActive ? "Suspend" : "Restore"}</button></td>
        </tr>`,
      )
      .join("")}</tbody></table>`;
    $("adUsersTable").querySelectorAll("[data-user-toggle]").forEach((b) =>
      b.addEventListener("click", async () => {
        try {
          await api("/admin/users/" + b.dataset.userToggle + "/status", {
            method: "PATCH",
            body: { isActive: b.dataset.next === "true" },
          });
          loadAdminUsers();
        } catch (e) { showToast(e.message, "error"); }
      }),
    );
  }

  async function loadAdminPrinters() {
    const res = await api("/admin/printers");
    $("adPrintersTable").innerHTML = `<table><thead><tr><th>Printer</th><th>Shop</th><th>OS Name</th><th>Status</th><th>Alerts</th></tr></thead><tbody>${res.printers
      .map(
        (p) => `<tr>
          <td>${esc(p.displayName)}</td>
          <td>${esc(p.shopName)}</td>
          <td class="mono small">${esc(p.osPrinterName)}</td>
          <td><span class="badge ${p.status === "ONLINE" ? "success" : "warning"}">${esc(p.status)}</span></td>
          <td>${p.openAlertCount > 0 ? `<span class="badge danger">${p.openAlertCount}</span>` : "0"}</td>
        </tr>`,
      )
      .join("")}</tbody></table>`;
  }

  async function loadAdminOrders() {
    const q = $("adOrderSearch").value.trim();
    const st = $("adOrderStatusFilter").value;
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (st) params.set("status", st);
    const res = await api("/admin/orders?" + params.toString());
    $("adOrdersTable").innerHTML = `<table><thead><tr><th>Order</th><th>Token</th><th>Status</th><th>Total</th></tr></thead><tbody>${res.orders
      .map(
        (o) => `<tr>
          <td class="mono">${esc(o.orderCode)}</td>
          <td>#${esc(o.dailyTokenNo ?? "-")}</td>
          <td><span class="badge">${esc(o.status)}</span></td>
          <td class="tabular">${inr(o.totalPaise)}</td>
        </tr>`,
      )
      .join("")}</tbody></table>`;
  }

  async function loadAdminRefunds() {
    const res = await api("/admin/refunds");
    $("adRefundsTable").innerHTML = res.refunds.length
      ? `<table><thead><tr><th>Order ID</th><th>Amount</th><th>Status</th><th>Reason</th></tr></thead><tbody>${res.refunds
          .map((r) => `<tr><td class="mono small">${esc(r.orderId)}</td><td class="tabular">${inr(r.amountPaise)}</td><td>${esc(r.status)}</td><td>${esc(r.reason)}</td></tr>`)
          .join("")}</tbody></table>`
      : '<div class="muted small">No refunds recorded.</div>';
  }

  async function loadAdminTickets() {
    const res = await api("/admin/tickets");
    $("adTicketsList").innerHTML = (res.tickets || []).length
      ? res.tickets
          .map(
            (t) => `<div class="item-card">
              <div class="row" style="justify-content:space-between">
                <strong class="mono">${esc(t.ticketCode)} · ${esc(t.category)}</strong>
                <span class="badge">${esc(t.status)}</span>
              </div>
              <div><strong>${esc(t.subject)}</strong></div>
              <div class="muted small">${esc(t.description)}</div>
              <div class="row" style="margin-top:8px">
                <button class="btn sm success" data-resolve-tkt="${esc(t.id)}">Mark Resolved</button>
              </div>
            </div>`,
          )
          .join("")
      : '<div class="muted small">No open disputes.</div>';
    $("adTicketsList").querySelectorAll("[data-resolve-tkt]").forEach((b) =>
      b.addEventListener("click", async () => {
        const note = prompt("Resolution note:", "Resolved by PrintFlow Support") || "";
        const creditStr = prompt("Optional Wallet credit in paise (leave empty for none):", "");
        const body = { status: "RESOLVED", resolutionNote: note };
        if (creditStr && Number(creditStr) > 0) body.creditWalletPaise = Number(creditStr);
        try {
          await api("/admin/tickets/" + b.dataset.resolveTkt, { method: "PATCH", body });
          showToast("Ticket resolved!", "success");
          loadAdminTickets();
          loadAdminDashboard();
        } catch (e) { showToast(e.message, "error"); }
      }),
    );
  }

  async function loadAdminSettings() {
    const { settings } = await api("/admin/settings");
    $("setCommissionBps").value = settings.defaultCommissionBps;
    $("setMinOrderPaise").value = settings.minOrderPaise;
    $("setSubPaise").value = settings.shopSubscriptionMonthlyPaise;
    $("setWalletEnabled").value = String(settings.walletEnabled);
  }

  // ---- Wire DOM Listeners ----
  function bindEvents() {
    document.querySelectorAll("[data-role-tab]").forEach((b) =>
      b.addEventListener("click", () => setRoleTab(b.dataset.roleTab)),
    );
    document.querySelectorAll("[data-admin-tab]").forEach((b) =>
      b.addEventListener("click", () => setAdminTab(b.dataset.adminTab)),
    );
    $("modalCloseBtn").addEventListener("click", closeModal);
    $("notifBellBtn").addEventListener("click", () => $("notifPanel").classList.toggle("hidden"));
    $("notifCloseBtn").addEventListener("click", () => $("notifPanel").classList.add("hidden"));
    $("notifReadAllBtn").addEventListener("click", async () => {
      await api("/notifications/read-all", { method: "POST" });
      loadNotifications();
    });

    // Auth
    $("loginBtn").addEventListener("click", async () => {
      try {
        const r = await api("/auth/login", {
          method: "POST",
          body: { email: $("loginEmail").value, password: $("loginPassword").value },
        });
        state.accessToken = r.accessToken;
        state.user = r.user;
        localStorage.setItem("pf_access_token", r.accessToken);
        updateAuthUi();
        showToast("Welcome back, " + r.user.name, "success");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("registerBtn").addEventListener("click", async () => {
      try {
        const r = await api("/auth/register", {
          method: "POST",
          body: {
            name: $("regName").value,
            email: $("regEmail").value,
            password: $("regPassword").value,
            role: $("regRole").value,
          },
        });
        state.accessToken = r.accessToken;
        state.user = r.user;
        localStorage.setItem("pf_access_token", r.accessToken);
        updateAuthUi();
        showToast("Account created!", "success");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("guestBtn").addEventListener("click", async () => {
      try {
        const r = await api("/auth/guest", { method: "POST" });
        state.accessToken = "";
        state.user = r.user;
        localStorage.removeItem("pf_access_token");
        updateAuthUi();
        showToast("Guest session started", "success");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("logoutBtn").addEventListener("click", async () => {
      await api("/auth/logout", { method: "POST" }).catch(() => {});
      state.accessToken = "";
      state.user = null;
      localStorage.removeItem("pf_access_token");
      updateAuthUi();
    });

    // Customer
    $("useGpsBtn").addEventListener("click", () => {
      if (!navigator.geolocation) return showToast("GPS not supported in this browser", "error");
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          $("latInput").value = pos.coords.latitude.toFixed(4);
          $("lngInput").value = pos.coords.longitude.toFixed(4);
          searchShops();
        },
        () => showToast("Location permission denied; using Pune default", "error"),
      );
    });
    $("searchShopsBtn").addEventListener("click", searchShops);
    $("resolveQrBtn").addEventListener("click", () => resolveQrSlug($("qrSlugInput").value.trim()));
    $("printerSelect").addEventListener("change", (e) => {
      state.selectedPrinterId = e.target.value;
      refreshQuote();
    });
    $("uploadDocBtn").addEventListener("click", uploadDoc);
    $("previewDocBtn").addEventListener("click", previewSelectedDoc);
    $("mergeDocsBtn").addEventListener("click", mergeSelectedDocs);
    $("getQuoteBtn").addEventListener("click", refreshQuote);
    $("createOrderBtn").addEventListener("click", () => createOrder(false));
    $("payWalletBtn").addEventListener("click", () => createOrder(true));
    $("refreshCustomerBtn").addEventListener("click", loadCustomerDashboard);
    $("refreshTicketsBtn").addEventListener("click", loadCustomerTickets);

    document.querySelectorAll("[data-color]").forEach((b) =>
      b.addEventListener("click", () => {
        state.printConfig.colorMode = b.dataset.color;
        document.querySelectorAll("[data-color]").forEach((x) => x.classList.toggle("active", x === b));
        refreshQuote();
      }),
    );
    document.querySelectorAll("[data-duplex]").forEach((b) =>
      b.addEventListener("click", () => {
        state.printConfig.duplex = b.dataset.duplex === "true";
        document.querySelectorAll("[data-duplex]").forEach((x) => x.classList.toggle("active", x === b));
        refreshQuote();
      }),
    );
    document.querySelectorAll("[data-orient]").forEach((b) =>
      b.addEventListener("click", () => {
        state.printConfig.orientation = b.dataset.orient;
        document.querySelectorAll("[data-orient]").forEach((x) => x.classList.toggle("active", x === b));
        refreshQuote();
      }),
    );
    document.querySelectorAll("[data-nup]").forEach((b) =>
      b.addEventListener("click", () => {
        state.printConfig.pagesPerSheet = Number(b.dataset.nup);
        document.querySelectorAll("[data-nup]").forEach((x) => x.classList.toggle("active", x === b));
        refreshQuote();
      }),
    );
    ["cfgCopies", "cfgPageRange", "cfgPaperSize"].forEach((id) =>
      $(id).addEventListener("change", refreshQuote),
    );

    $("submitTicketBtn").addEventListener("click", async () => {
      try {
        const body = {
          category: $("ticketCategory").value,
          subject: $("ticketSubject").value,
          description: $("ticketDesc").value,
        };
        if ($("ticketOrderId").value.trim()) body.orderId = $("ticketOrderId").value.trim();
        await api("/support/tickets", { method: "POST", body });
        $("ticketSubject").value = "";
        $("ticketDesc").value = "";
        showToast("Support ticket submitted!", "success");
        loadCustomerTickets();
      } catch (e) { showToast(e.message, "error"); }
    });

    // Shopkeeper
    $("skShopSelect").addEventListener("change", (e) => {
      state.skActiveShopId = e.target.value;
      loadShopkeeperDashboard();
    });
    $("refreshShopkeeperBtn").addEventListener("click", loadShopkeeperDashboard);
    $("skToggleOpenBtn").addEventListener("click", async () => {
      const sh = state.skShops.find((s) => s.id === state.skActiveShopId);
      if (!sh) return;
      try {
        await api("/shops/" + sh.id + "/status", {
          method: "PATCH",
          body: { isAcceptingOrders: !sh.isAcceptingOrders },
        });
        loadShopkeeperDashboard();
      } catch (e) { showToast(e.message, "error"); }
    });
    $("skQrPosterBtn").addEventListener("click", async () => {
      if (!state.skActiveShopId) return;
      try {
        const res = await api("/shops/" + state.skActiveShopId + "/qr-poster", { raw: true });
        window.open(URL.createObjectURL(await res.blob()), "_blank", "noopener");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("skExportCsvBtn").addEventListener("click", async () => {
      if (!state.skActiveShopId) return;
      try {
        const res = await api("/shops/" + state.skActiveShopId + "/reports/summary?days=7&format=csv", { raw: true });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(await res.blob());
        a.download = "printflow-payout-7d.csv";
        a.click();
      } catch (e) { showToast(e.message, "error"); }
    });
    $("skCollectQrBtn").addEventListener("click", async () => {
      try {
        const r = await api("/shops/" + state.skActiveShopId + "/collect-qr", {
          method: "POST",
          body: { qrPayload: $("skCollectQrInput").value.trim() },
        });
        $("skCollectQrInput").value = "";
        showToast("Collected Token #" + r.order.dailyTokenNo, "success");
        loadShopkeeperDashboard();
      } catch (e) { showToast(e.message, "error"); }
    });
    $("skMintPairBtn").addEventListener("click", async () => {
      try {
        const r = await api("/shops/" + state.skActiveShopId + "/agent-pairings", {
          method: "POST",
          body: { machineName: "SHOP-PC" },
        });
        const box = $("skPairResult");
        box.textContent = "Pairing Code (single-use): " + r.pairingCode;
        box.classList.remove("hidden");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("skAddPrinterBtn").addEventListener("click", async () => {
      try {
        await api("/shops/" + state.skActiveShopId + "/printers", {
          method: "POST",
          body: {
            osPrinterName: $("newPrOsName").value.trim(),
            displayName: $("newPrDisplay").value.trim(),
            capabilitiesJson: {
              paperSizes: ["A4", "A3"],
              supportsColor: false,
              supportsDuplex: true,
              ppm: Number($("newPrPpm").value) || 20,
            },
            pricingJson: {
              bwSinglePaise: Number($("newPrBwPaise").value) || 200,
              bwDuplexPaise: Number($("newPrBwDupPaise").value) || 150,
            },
          },
        });
        showToast("Printer added!", "success");
        loadShopkeeperDashboard();
      } catch (e) { showToast(e.message, "error"); }
    });
    $("skCreateShopBtn").addEventListener("click", async () => {
      try {
        await api("/shops", {
          method: "POST",
          body: {
            name: $("newShopName").value.trim(),
            city: $("newShopCity").value.trim(),
            address: $("newShopAddress").value.trim(),
            latitude: Number($("newShopLat").value),
            longitude: Number($("newShopLng").value),
          },
        });
        showToast("Shop registered! Pending Super Admin approval.", "success");
        loadShopkeeperDashboard();
      } catch (e) { showToast(e.message, "error"); }
    });

    // Admin
    $("refreshAdminBtn").addEventListener("click", loadAdminDashboard);
    $("adminReconcileBtn").addEventListener("click", async () => {
      try {
        const r = await api("/admin/reconcile-payments", { method: "POST" });
        showToast("Checked " + (r.checked || 0) + ": reconciled " + (r.reconciled || 0) + ", expired " + (r.expired || 0), "success");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("adUserSearchBtn").addEventListener("click", loadAdminUsers);
    $("adOrderSearchBtn").addEventListener("click", loadAdminOrders);
    $("saveSettingsBtn").addEventListener("click", async () => {
      try {
        await api("/admin/settings", {
          method: "PATCH",
          body: {
            defaultCommissionBps: Number($("setCommissionBps").value),
            minOrderPaise: Number($("setMinOrderPaise").value),
            shopSubscriptionMonthlyPaise: Number($("setSubPaise").value),
            walletEnabled: $("setWalletEnabled").value === "true",
          },
        });
        showToast("Platform settings saved!", "success");
      } catch (e) { showToast(e.message, "error"); }
    });
    $("sendBroadcastBtn").addEventListener("click", async () => {
      try {
        const r = await api("/admin/notifications/broadcast", {
          method: "POST",
          body: {
            audience: $("bcAudience").value,
            title: $("bcTitle").value.trim(),
            body: $("bcBody").value.trim(),
          },
        });
        showToast("Broadcast sent to " + r.sentCount + " users!", "success");
      } catch (e) { showToast(e.message, "error"); }
    });
  }

  async function init() {
    bindEvents();
    try {
      const cfg = await fetch("/config.json").then((r) => r.json());
      if (cfg && cfg.apiUrl) {
        state.apiUrl = cfg.apiUrl.replace(/\/+$/, "");
        $("apiBadge").textContent = "API: " + state.apiUrl;
      }
    } catch { /* fallback */ }

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }

    await restoreSession();
    const urlShop = new URLSearchParams(window.location.search).get("shop");
    if (urlShop) {
      $("qrSlugInput").value = urlShop;
      resolveQrSlug(urlShop);
    } else {
      searchShops();
    }
  }

  init();
})();
