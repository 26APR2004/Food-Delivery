const CENTER = { lat: 12.9716, lng: 77.5946 };
const STORAGE_KEY = 'tomato_live_fleet_v1';

const MENU = [
  { id: 'pizza', name: 'Margherita Wood-Fired Pizza', desc: 'San Marzano tomato, fresh mozzarella, basil', price: 14.5, emoji: '🍕' },
  { id: 'biryani', name: 'Hyderabadi Dum Biryani', desc: 'Aromatic basmati rice, saffron, raita', price: 16.0, emoji: '🍛' },
  { id: 'paneer', name: 'Paneer Butter Masala', desc: 'Rich creamy tomato gravy, cottage cheese', price: 12.5, emoji: '🥘' },
  { id: 'naan', name: 'Garlic Butter Naan (2 pc)', desc: 'Clay-oven flatbread brushed with herbs', price: 4.5, emoji: '🫓' },
  { id: 'lassi', name: 'Mango Lassi', desc: 'Alphonso mango blended with chilled yogurt', price: 5.0, emoji: '🥭' },
  { id: 'tiramisu', name: 'Classic Tiramisu', desc: 'Espresso-soaked sponge & mascarpone cream', price: 7.5, emoji: '🍰' },
];

const VIEW_META = {
  overview: ['Live Operations Overview', 'Switch between Customer, Restaurant/Hotel, and Driver portals — all synced live'],
  customer: ['Customer Ordering & Tracking App', 'Order from Spice Garden Hotel, pay securely, and track your driver over SSE'],
  restaurant: ['Restaurant / Hotel Kitchen Portal', 'Kitchen Display System — accept paid orders and mark READY to dispatch a driver'],
  driver: ['Driver / Rider Delivery App', 'Accept incoming offers, send live GPS pings, and complete deliveries'],
  api: ['API Explorer & Delay Analytics', 'Interactive endpoint reference and admin delay classification'],
};

const state = {
  fleet: null, // { riders: [{id,token,capacity,lat,lng}], restaurant: {id,token,lat,lng}, customer: {id,token}, adminToken }
  cart: { pizza: 1, lassi: 1 },
  customerOrders: [],
  hotelOrders: [],
  driverOrders: [],
  allOffers: [], // across all riders
  selectedCustomerOrderId: null,
  selectedDriverId: null,
  sse: null,
  sseCount: 0,
  syncTimer: null,
  autoDriveTimer: null,
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

/* Persistence across browser tabs (/customer, /restaurant, /driver) */
function saveFleet() {
  if (state.fleet) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.fleet));
  }
}

function loadFleet() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.restaurant?.id && parsed?.customer?.id && Array.isArray(parsed?.riders)) {
      return parsed;
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

window.addEventListener('storage', (ev) => {
  if (ev.key === STORAGE_KEY) {
    state.fleet = loadFleet();
    hydrateFleetUI();
    syncAllData();
  }
});

/* Helpers */
function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toast-container').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = data?.error?.code || res.status;
    const message = data?.error?.message || `Request failed (${res.status})`;
    const err = new Error(`${code}: ${message}`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return data;
}

function statusBadgeClass(status) {
  if (status === 'DELIVERED') return 'badge-success';
  if (status === 'CANCELLED') return 'badge-danger';
  if (status === 'READY' || status === 'PICKED_UP') return 'badge-info';
  return 'badge-warning';
}

/* Navigation & URL sync */
function getInitialViewFromPath() {
  const p = window.location.pathname.toLowerCase();
  if (p.startsWith('/customer')) return 'customer';
  if (p.startsWith('/restaurant') || p.startsWith('/hotel')) return 'restaurant';
  if (p.startsWith('/driver') || p.startsWith('/rider')) return 'driver';
  if (window.location.hash === '#api') return 'api';
  return 'overview';
}

function switchView(view, updateUrl = true) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.role-chip').forEach((c) => c.classList.toggle('active', c.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  const meta = VIEW_META[view] || VIEW_META.overview;
  $('#page-title').textContent = meta[0];
  $('#page-subtitle').textContent = meta[1];

  if (updateUrl) {
    const targetPath = view === 'customer' ? '/customer' : view === 'restaurant' ? '/restaurant' : view === 'driver' ? '/driver' : view === 'api' ? '/#api' : '/';
    window.history.pushState({}, '', targetPath);
  }

  if (view === 'overview') drawOverviewRadar();
  if (view === 'driver') drawDriverRadar();
}

window.addEventListener('popstate', () => switchView(getInitialViewFromPath(), false));

/* Health */
async function checkHealth() {
  const dot = $('#health-dot');
  try {
    const res = await api('/health');
    dot.className = 'status-dot ok pulse';
    $('#health-label').textContent = 'System Healthy';
    $('#health-sub').textContent = 'Postgres • Redis • Worker';
    $('#kpi-api-status').textContent = 'ONLINE';
    $('#kpi-api-meta').textContent = `Checked ${new Date(res.timestamp).toLocaleTimeString()}`;
  } catch (err) {
    dot.className = 'status-dot err';
    $('#health-label').textContent = 'API Error';
    $('#health-sub').textContent = err.message;
    $('#kpi-api-status').textContent = 'OFFLINE';
    $('#kpi-api-meta').textContent = err.message;
  }
}

/* Fleet Bootstrap */
async function setupDemoFleet(forceReset = false) {
  if (forceReset) {
    localStorage.removeItem(STORAGE_KEY);
    disconnectSse();
    stopAutoDrive();
    state.selectedCustomerOrderId = null;
  }
  const btn = $('#btn-bootstrap-demo');
  btn.disabled = true;
  btn.textContent = 'Setting up...';
  try {
    const data = await api('/api/eval/actors', {
      method: 'POST',
      body: { riders: 4, restaurants: 1, customers: 1, near: CENTER, rider_capacity: 2 },
    });

    const fleet = {
      restaurant: { ...data.restaurants[0], lat: CENTER.lat, lng: CENTER.lng },
      customer: data.customers[0],
      riders: data.riders.map((r, i) => ({
        ...r,
        label: `Driver #${i + 1}`,
        lat: Number((CENTER.lat + Math.sin(i * 1.55) * 0.0055).toFixed(6)),
        lng: Number((CENTER.lng + Math.cos(i * 1.55) * 0.0055).toFixed(6)),
      })),
      adminToken: null,
    };

    await Promise.all(
      fleet.riders.map((r) =>
        api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed: 22 },
        })
      )
    );

    try {
      const adm = await api('/api/eval/admin', { method: 'POST' });
      fleet.adminToken = adm.token;
    } catch {
      fleet.adminToken = null;
    }

    state.fleet = fleet;
    state.selectedDriverId = fleet.riders[0]?.id || null;
    saveFleet();
    hydrateFleetUI();
    await syncAllData();
    toast('Demo Fleet ready! Customer, Hotel & Driver portals are now live.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>Setup Demo Fleet';
  }
}

function hydrateFleetUI() {
  const f = state.fleet;
  const banner = $('#cust-fleet-banner');
  const sel = $('#driver-select');

  if (!f) {
    $('#kpi-fleet').textContent = '0';
    $('#kpi-fleet-meta').textContent = 'Click “Setup Demo Fleet”';
    banner.innerHTML = '<span class="badge badge-warning">Demo fleet not initialized</span><button class="btn btn-primary btn-sm" id="btn-cust-setup">Setup Demo Fleet</button>';
    const b = $('#btn-cust-setup');
    if (b) b.onclick = () => setupDemoFleet(false);
    sel.innerHTML = '<option value="">No drivers yet</option>';
    $('#btn-drv-ping').disabled = true;
    $('#btn-drv-autodrive').disabled = true;
    return;
  }

  $('#kpi-fleet').textContent = `${f.riders.length} Drivers`;
  $('#kpi-fleet-meta').textContent = '1 Hotel • 1 Customer online';
  $('#qs-1').classList.add('done');
  banner.innerHTML = `<span class="badge badge-success">Connected • ${f.riders.length} drivers online</span>`;

  if (!state.selectedDriverId || !f.riders.some((r) => r.id === state.selectedDriverId)) {
    state.selectedDriverId = f.riders[0]?.id || null;
  }
  sel.innerHTML = f.riders
    .map(
      (r, idx) =>
        `<option value="${r.id}" ${r.id === state.selectedDriverId ? 'selected' : ''}>Driver #${idx + 1} (cap ${r.capacity})</option>`
    )
    .join('');
  $('#btn-drv-ping').disabled = false;
  $('#btn-drv-autodrive').disabled = false;

  drawOverviewRadar();
  drawDriverRadar();
}

/* Periodic Sync across all 3 portals */
function startSyncLoop() {
  if (state.syncTimer) clearInterval(state.syncTimer);
  state.syncTimer = setInterval(syncAllData, 2200);
}

async function syncAllData() {
  if (!state.fleet) return;
  const f = state.fleet;

  try {
    const [custRes, hotelRes] = await Promise.all([
      api('/api/orders', { token: f.customer.token }),
      api('/api/orders', { token: f.restaurant.token }),
    ]);
    state.customerOrders = custRes.orders || [];
    state.hotelOrders = hotelRes.orders || [];
  } catch {
    // Fleet token may have been invalidated by DB reset
    return;
  }

  const offersCollected = [];
  await Promise.all(
    f.riders.map(async (r, idx) => {
      try {
        const res = await api(`/api/riders/${r.id}/offers`, { token: r.token });
        for (const o of res.offers || []) {
          offersCollected.push({ ...o, riderId: r.id, riderLabel: `Driver #${idx + 1}`, riderToken: r.token });
        }
      } catch {
        // ignore transient poll error
      }
    })
  );
  state.allOffers = offersCollected;

  const activeDriver = getSelectedDriver();
  if (activeDriver) {
    try {
      const drvRes = await api('/api/orders', { token: activeDriver.token });
      state.driverOrders = drvRes.orders || [];
    } catch {
      state.driverOrders = [];
    }
  }

  // Update overview KPIs & badges
  $('#kpi-total-orders').textContent = String(state.hotelOrders.length);
  $('#kpi-pending-offers').textContent = String(state.allOffers.length);

  const incomingCount = state.hotelOrders.filter((o) => o.status === 'PLACED').length;
  const navRest = $('#nav-rest-count');
  navRest.hidden = incomingCount === 0;
  navRest.textContent = String(incomingCount);

  const navOff = $('#nav-offer-count');
  navOff.hidden = state.allOffers.length === 0;
  navOff.textContent = String(state.allOffers.length);

  if (state.hotelOrders.length > 0) $('#qs-2').classList.add('done');
  if (state.hotelOrders.some((o) => ['READY', 'PICKED_UP', 'DELIVERED'].includes(o.status))) $('#qs-3').classList.add('done');
  if (state.hotelOrders.some((o) => o.rider_id || o.status === 'DELIVERED')) $('#qs-4').classList.add('done');

  renderCustomerOrders();
  renderSelectedCustomerOrder();
  renderKitchenBoard();
  renderDriverPortal();
  drawOverviewRadar();
  drawDriverRadar();
}

function getSelectedDriver() {
  if (!state.fleet || !state.selectedDriverId) return null;
  return state.fleet.riders.find((r) => r.id === state.selectedDriverId) || null;
}

/* ================================================================
 * CUSTOMER PORTAL
 * ================================================================ */
function renderMenu() {
  $('#menu-grid').innerHTML = MENU.map(
    (item) => `
    <div class="menu-item">
      <div class="menu-emoji">${item.emoji}</div>
      <div class="menu-info">
        <div class="menu-name">${item.name}</div>
        <div class="menu-desc">${item.desc}</div>
        <div class="menu-price">$${item.price.toFixed(2)}</div>
      </div>
      <button class="btn btn-primary btn-sm" data-add="${item.id}">+ Add</button>
    </div>`
  ).join('');

  $$('#menu-grid [data-add]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const id = btn.dataset.add;
      state.cart[id] = (state.cart[id] || 0) + 1;
      renderCart();
    })
  );
}

function renderCart() {
  const entries = Object.entries(state.cart).filter(([, q]) => q > 0);
  const wrap = $('#cart-items');
  if (entries.length === 0) {
    wrap.innerHTML = '<div class="empty-state">Cart is empty. Add items from the menu.</div>';
    $('#cart-total').textContent = '$0.00';
    return;
  }
  let total = 0;
  wrap.innerHTML = entries
    .map(([id, qty]) => {
      const item = MENU.find((m) => m.id === id);
      const sub = item.price * qty;
      total += sub;
      return `
      <div class="cart-row">
        <div><strong>${item.emoji} ${item.name}</strong><div class="orc-meta">$${sub.toFixed(2)}</div></div>
        <div class="qty-ctrl">
          <button class="qty-btn" data-qty-id="${id}" data-delta="-1">−</button>
          <span>${qty}</span>
          <button class="qty-btn" data-qty-id="${id}" data-delta="1">+</button>
        </div>
      </div>`;
    })
    .join('');
  $('#cart-total').textContent = `$${total.toFixed(2)}`;

  $$('#cart-items [data-qty-id]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.qtyId;
      const next = (state.cart[id] || 0) + Number(b.dataset.delta);
      if (next <= 0) delete state.cart[id];
      else state.cart[id] = next;
      renderCart();
    })
  );
}

async function placeCustomerOrder(autoPay) {
  if (!state.fleet) {
    toast('Click “Setup Demo Fleet” first!', 'warn');
    return;
  }
  const items = Object.entries(state.cart)
    .filter(([, q]) => q > 0)
    .map(([id, qty]) => {
      const m = MENU.find((x) => x.id === id);
      return { name: m.name, quantity: qty, unit_price: m.price };
    });
  if (items.length === 0) {
    toast('Add at least one item to your cart.', 'warn');
    return;
  }
  const total = Number(items.reduce((s, i) => s + i.quantity * i.unit_price, 0).toFixed(2));
  const dropoff = {
    lat: Number((CENTER.lat + (Math.random() * 0.012 + 0.004) * (Math.random() > 0.5 ? 1 : -1)).toFixed(6)),
    lng: Number((CENTER.lng + (Math.random() * 0.012 + 0.004) * (Math.random() > 0.5 ? 1 : -1)).toFixed(6)),
  };

  try {
    const order = await api('/api/orders', {
      method: 'POST',
      token: state.fleet.customer.token,
      headers: { 'Idempotency-Key': `cust-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` },
      body: {
        restaurant_id: state.fleet.restaurant.id,
        items,
        total,
        pickup_lat: state.fleet.restaurant.lat,
        pickup_lng: state.fleet.restaurant.lng,
        dropoff_lat: dropoff.lat,
        dropoff_lng: dropoff.lng,
        notes: $('#cust-notes').value.trim(),
      },
    });

    if (autoPay) {
      await api('/api/eval/simulate-payment', {
        method: 'POST',
        body: { order_id: order.id, amount: order.total },
      });
      toast(`Order ${order.id.slice(0, 8)} placed & paid ($${order.total})! Switch to Hotel Kitchen to accept.`, 'success');
    } else {
      toast(`Order ${order.id.slice(0, 8)} placed UNPAID (try accepting in Hotel Kitchen to see 409 PAYMENT_REQUIRED).`, 'warn');
    }

    state.selectedCustomerOrderId = order.id;
    await syncAllData();
    connectCustomerSse(order.id);
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderCustomerOrders() {
  const wrap = $('#cust-orders-list');
  if (state.customerOrders.length === 0) {
    wrap.innerHTML = '<div class="empty-state">No orders yet. Add items from the menu above to place your first order!</div>';
    return;
  }
  if (!state.selectedCustomerOrderId) {
    state.selectedCustomerOrderId = state.customerOrders[0].id;
  }
  wrap.innerHTML = state.customerOrders
    .slice(0, 10)
    .map(
      (o) => `
      <div class="order-row-card ${o.id === state.selectedCustomerOrderId ? 'selected' : ''}" data-oid="${o.id}">
        <div class="orc-top">
          <span class="orc-id">#${o.id.slice(0, 8)}</span>
          <span class="badge ${statusBadgeClass(o.status)}">${o.status}</span>
        </div>
        <div class="orc-meta">
          $${Number(o.total).toFixed(2)} • Payment: <strong>${o.payment_status}</strong> • ${o.rider_id ? 'Driver assigned' : 'No driver yet'}
        </div>
      </div>`
    )
    .join('');

  $$('#cust-orders-list [data-oid]').forEach((card) =>
    card.addEventListener('click', () => {
      state.selectedCustomerOrderId = card.dataset.oid;
      renderCustomerOrders();
      renderSelectedCustomerOrder();
      connectCustomerSse(card.dataset.oid);
    })
  );
}

function renderSelectedCustomerOrder() {
  const o = state.customerOrders.find((x) => x.id === state.selectedCustomerOrderId);
  if (!o) {
    $('#cust-track-order-label').textContent = 'Select an order to stream updates';
    $('#btn-cust-pay-selected').disabled = true;
    $('#btn-cust-cancel-selected').disabled = true;
    $('#btn-cust-reconnect-sse').disabled = true;
    updateStepper('#cust-stepper', null);
    return;
  }
  $('#cust-track-order-label').textContent = `Tracking #${o.id.slice(0, 8)} • ${o.status}`;
  $('#btn-cust-pay-selected').disabled = o.payment_status === 'SUCCEEDED' || o.status === 'CANCELLED';
  $('#btn-cust-cancel-selected').disabled = !['PLACED', 'ACCEPTED', 'READY'].includes(o.status);
  $('#btn-cust-reconnect-sse').disabled = false;
  updateStepper('#cust-stepper', o.status);
}

function updateStepper(sel, status) {
  const order = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
  const idx = order.indexOf(status);
  $$(`${sel} .stepper-step`).forEach((el, i) => {
    el.classList.remove('done', 'current');
    if (idx === -1) return;
    if (i < idx || (status === 'DELIVERED' && i === idx)) el.classList.add('done');
    else if (i === idx) el.classList.add('current');
  });
  $$(`${sel} .stepper-line`).forEach((line, i) => line.classList.toggle('done', idx > i));
}

function disconnectSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  $('#cust-sse-badge').textContent = 'Offline';
  $('#cust-sse-badge').className = 'badge badge-neutral';
}

function connectCustomerSse(orderId) {
  if (!state.fleet || !orderId) return;
  disconnectSse();
  const url = `/api/orders/${orderId}/track?token=${encodeURIComponent(state.fleet.customer.token)}`;
  const es = new EventSource(url);
  state.sse = es;

  es.onopen = () => {
    $('#cust-sse-badge').textContent = 'LIVE SSE';
    $('#cust-sse-badge').className = 'badge badge-success';
  };
  es.onerror = () => {
    $('#cust-sse-badge').textContent = 'Reconnecting';
    $('#cust-sse-badge').className = 'badge badge-warning';
  };

  const onEvt = (type) => (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    appendSseLog(type, data);
    if (type === 'snapshot' && data.eta) {
      $('#cust-eta').textContent = `~${Math.max(1, Math.round(data.eta.eta_seconds / 60))} min`;
      $('#cust-target').textContent = data.eta.target;
      $('#cust-dist').textContent = `${data.eta.distance_km} km`;
    } else if (type === 'eta_update') {
      $('#cust-eta').textContent = `~${Math.max(1, Math.round(data.eta_seconds / 60))} min`;
      $('#cust-target').textContent = data.target;
      $('#cust-dist').textContent = `${data.distance_km} km`;
    } else if (type === 'rider_location' && state.fleet) {
      const r = state.fleet.riders.find((x) => x.id === data.rider_id);
      if (r) { r.lat = data.lat; r.lng = data.lng; drawOverviewRadar(); drawDriverRadar(); }
    } else if (type === 'status_change') {
      syncAllData();
    }
  };
  ['snapshot', 'status_change', 'rider_location', 'eta_update'].forEach((t) => es.addEventListener(t, onEvt(t)));
}

function appendSseLog(type, data) {
  const log = $('#cust-sse-log');
  if (state.sseCount === 0) log.innerHTML = '';
  state.sseCount++;
  const row = document.createElement('div');
  row.className = `log-row type-${type}`;
  row.innerHTML = `<div class="log-head"><span>${type.toUpperCase()}</span><span>${new Date().toLocaleTimeString()}</span></div><div class="log-body">${JSON.stringify(data)}</div>`;
  log.prepend(row);
  while (log.children.length > 40) log.lastChild.remove();
}

async function handleSupportAsk(question) {
  if (!state.fleet) return toast('Setup Demo Fleet first.', 'warn');
  const box = $('#chat-messages');
  const u = document.createElement('div');
  u.className = 'chat-bubble user';
  u.textContent = question;
  box.appendChild(u);
  box.scrollTop = box.scrollHeight;
  try {
    const res = await api('/api/support/ask', {
      method: 'POST',
      token: state.fleet.customer.token,
      body: { question, ...(state.selectedCustomerOrderId ? { order_id: state.selectedCustomerOrderId } : {}) },
    });
    const a = document.createElement('div');
    a.className = 'chat-bubble assistant';
    a.textContent = res.answer;
    box.appendChild(a);
    box.scrollTop = box.scrollHeight;
    $('#support-mode-badge').textContent = res.mode === 'anthropic' ? 'Anthropic' : 'Fallback';
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ================================================================
 * RESTAURANT / HOTEL KITCHEN PORTAL (KDS)
 * ================================================================ */
function renderKitchenBoard() {
  const placed = state.hotelOrders.filter((o) => o.status === 'PLACED');
  const accepted = state.hotelOrders.filter((o) => o.status === 'ACCEPTED');
  const ready = state.hotelOrders.filter((o) => o.status === 'READY');
  const done = state.hotelOrders.filter((o) => ['PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(o.status)).slice(0, 12);

  $('#hk-placed').textContent = String(placed.length);
  $('#hk-accepted').textContent = String(accepted.length);
  $('#hk-ready').textContent = String(ready.length);
  $('#hk-done').textContent = String(done.length);
  $('#col-count-placed').textContent = String(placed.length);
  $('#col-count-accepted').textContent = String(accepted.length);
  $('#col-count-ready').textContent = String(ready.length);
  $('#col-count-done').textContent = String(done.length);

  const renderTicket = (o, actionHtml) => `
    <div class="kds-ticket">
      <div class="kds-ticket-head">
        <span class="orc-id">#${o.id.slice(0, 8)}</span>
        <span class="badge ${o.payment_status === 'SUCCEEDED' ? 'badge-success' : 'badge-danger'}">${o.payment_status}</span>
      </div>
      <ul class="kds-items">
        ${(o.items || []).map((i) => `<li>${i.quantity}× ${i.name}</li>`).join('') || '<li>Order items</li>'}
      </ul>
      <div class="kds-meta">$${Number(o.total).toFixed(2)} • ${o.rider_id ? `Driver #${findDriverNumber(o.rider_id)}` : 'No driver yet'}</div>
      ${actionHtml}
    </div>`;

  $('#kds-placed').innerHTML =
    placed.map((o) => renderTicket(o, `<button class="btn btn-warning btn-sm btn-block" data-kds-act="ACCEPTED" data-oid="${o.id}">Accept Order</button>`)).join('') ||
    '<div class="empty-state">No incoming orders</div>';

  $('#kds-accepted').innerHTML =
    accepted.map((o) => renderTicket(o, `<button class="btn btn-primary btn-sm btn-block" data-kds-act="READY" data-oid="${o.id}">Mark READY (Dispatch)</button>`)).join('') ||
    '<div class="empty-state">Kitchen is clear</div>';

  $('#kds-ready').innerHTML =
    ready.map((o) => renderTicket(o, `<span class="badge ${o.rider_id ? 'badge-success' : 'badge-info'}">${o.rider_id ? `Waiting Driver #${findDriverNumber(o.rider_id)} pickup` : 'Dispatching nearest driver…'}</span>`)).join('') ||
    '<div class="empty-state">No orders waiting pickup</div>';

  $('#kds-done').innerHTML =
    done.map((o) => renderTicket(o, `<span class="badge ${statusBadgeClass(o.status)}">${o.status}</span>`)).join('') ||
    '<div class="empty-state">No completed orders yet</div>';

  $$('[data-kds-act]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const oid = btn.dataset.oid;
      const status = btn.dataset.kdsAct;
      try {
        await api(`/api/orders/${oid}/status`, {
          method: 'POST',
          token: state.fleet.restaurant.token,
          body: { status },
        });
        toast(
          status === 'READY'
            ? `Order #${oid.slice(0, 8)} READY — BullMQ dispatched offer to nearest driver!`
            : `Order #${oid.slice(0, 8)} ACCEPTED in kitchen`,
          'success'
        );
        await syncAllData();
      } catch (err) {
        toast(err.message, 'error');
      }
    })
  );
}

function findDriverNumber(riderId) {
  if (!state.fleet) return '?';
  const idx = state.fleet.riders.findIndex((r) => r.id === riderId);
  return idx === -1 ? riderId.slice(0, 4) : String(idx + 1);
}

/* ================================================================
 * DRIVER / RIDER PORTAL
 * ================================================================ */
function renderDriverPortal() {
  const drv = getSelectedDriver();
  if (!drv) return;

  $('#drv-id-label').textContent = `${drv.label || 'Driver'} • ID ${drv.id.slice(0, 8)}...`;
  $('#drv-lat').textContent = Number(drv.lat).toFixed(5);
  $('#drv-lng').textContent = Number(drv.lng).toFixed(5);

  const myOffers = state.allOffers.filter((o) => o.riderId === drv.id);
  const activeOrders = state.driverOrders.filter((o) => ['READY', 'PICKED_UP'].includes(o.status));
  const used = activeOrders.length + myOffers.length;
  const pct = Math.min(100, Math.round((used / drv.capacity) * 100));
  $('#drv-capacity-text').textContent = `${used} / ${drv.capacity} slots (${activeOrders.length} active, ${myOffers.length} offered)`;
  $('#drv-capacity-fill').style.width = `${pct}%`;

  const offWrap = $('#drv-offers-list');
  if (myOffers.length === 0) {
    offWrap.innerHTML = '<div class="empty-state">No offers for this driver right now. Mark an order <strong>READY</strong> in the Hotel Kitchen!</div>';
  } else {
    offWrap.innerHTML = myOffers
      .map(
        (off) => `
        <div class="offer-card">
          <div>
            <div class="offer-title">New Delivery Offer • Order #${off.order_id.slice(0, 8)}</div>
            <div class="offer-meta">Distance: ${off.distance_m ?? '?'}m • Expires: ${new Date(off.expires_at).toLocaleTimeString()}</div>
          </div>
          <div class="btn-row">
            <button class="btn btn-success btn-sm" data-drv-accept="${off.offer_id}">Accept Offer</button>
            <button class="btn btn-danger-outline btn-sm" data-drv-decline="${off.offer_id}">Decline</button>
          </div>
        </div>`
      )
      .join('');

    $$('[data-drv-accept]').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await api(`/api/riders/${drv.id}/offers/${b.dataset.drvAccept}/accept`, {
            method: 'POST',
            token: drv.token,
          });
          toast('Offer accepted! Drive to hotel and mark PICKED_UP.', 'success');
          await syncAllData();
        } catch (err) {
          toast(err.message, 'error');
        }
      })
    );
    $$('[data-drv-decline]').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await api(`/api/riders/${drv.id}/offers/${b.dataset.drvDecline}/decline`, {
            method: 'POST',
            token: drv.token,
          });
          toast('Offer declined — order re-dispatched to next nearest driver.', 'warn');
          await syncAllData();
        } catch (err) {
          toast(err.message, 'error');
        }
      })
    );
  }

  const ordWrap = $('#drv-orders-list');
  if (state.driverOrders.length === 0) {
    ordWrap.innerHTML = '<div class="empty-state">No assigned deliveries yet. Accept an offer above!</div>';
  } else {
    ordWrap.innerHTML = state.driverOrders
      .slice(0, 8)
      .map(
        (o) => `
        <div class="order-row-card">
          <div class="orc-top">
            <span class="orc-id">#${o.id.slice(0, 8)}</span>
            <span class="badge ${statusBadgeClass(o.status)}">${o.status}</span>
          </div>
          <div class="orc-meta" style="margin-bottom: 8px">$${Number(o.total).toFixed(2)} • ${(o.items || []).length} item(s)</div>
          <div class="btn-row">
            ${o.status === 'READY' ? `<button class="btn btn-primary btn-sm" data-drv-status="PICKED_UP" data-oid="${o.id}">Mark PICKED_UP</button>` : ''}
            ${o.status === 'PICKED_UP' ? `<button class="btn btn-success btn-sm" data-drv-status="DELIVERED" data-oid="${o.id}">Mark DELIVERED</button>` : ''}
          </div>
        </div>`
      )
      .join('');

    $$('[data-drv-status]').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await api(`/api/orders/${b.dataset.oid}/status`, {
            method: 'POST',
            token: drv.token,
            body: { status: b.dataset.drvStatus },
          });
          toast(`Order marked ${b.dataset.drvStatus}!`, 'success');
          await syncAllData();
        } catch (err) {
          toast(err.message, 'error');
        }
      })
    );
  }
}

async function sendDriverPing() {
  const drv = getSelectedDriver();
  if (!drv || !state.fleet) return;

  const active = state.driverOrders.find((o) => o.status === 'PICKED_UP') || state.driverOrders.find((o) => o.status === 'READY');
  let target = state.fleet.restaurant;
  if (active) {
    target =
      active.status === 'PICKED_UP'
        ? { lat: active.dropoff_lat, lng: active.dropoff_lng }
        : { lat: active.pickup_lat, lng: active.pickup_lng };
  }

  const dLat = target.lat - drv.lat;
  const dLng = target.lng - drv.lng;
  const dist = Math.hypot(dLat, dLng);
  if (dist > 0.0003) {
    const step = Math.min(0.0022, dist * 0.35);
    drv.lat = Number((drv.lat + (dLat / dist) * step).toFixed(6));
    drv.lng = Number((drv.lng + (dLng / dist) * step).toFixed(6));
  } else {
    drv.lat = target.lat;
    drv.lng = target.lng;
  }
  saveFleet();

  try {
    await api(`/api/riders/${drv.id}/location`, {
      method: 'POST',
      token: drv.token,
      body: { lat: drv.lat, lng: drv.lng, speed: 24 },
    });
    renderDriverPortal();
    drawOverviewRadar();
    drawDriverRadar();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function toggleAutoDrive() {
  if (state.autoDriveTimer) {
    stopAutoDrive();
    return;
  }
  $('#btn-drv-autodrive').textContent = 'Stop Auto-Drive';
  $('#btn-drv-autodrive').className = 'btn btn-danger-outline';
  sendDriverPing();
  state.autoDriveTimer = setInterval(sendDriverPing, 1800);
}

function stopAutoDrive() {
  if (state.autoDriveTimer) {
    clearInterval(state.autoDriveTimer);
    state.autoDriveTimer = null;
  }
  $('#btn-drv-autodrive').textContent = 'Start Auto-Drive';
  $('#btn-drv-autodrive').className = 'btn btn-success';
}

/* ================================================================
 * RADAR CANVASES
 * ================================================================ */
function drawRadarTo(canvasId, focusRiderId = null) {
  const canvas = $(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.fillStyle = '#0b1220';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(148,163,184,0.1)';
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

  const cx = w / 2;
  const cy = h / 2;
  [55, 110, 175].forEach((r) => {
    ctx.strokeStyle = 'rgba(229,57,53,0.18)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  });

  if (!state.fleet) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 13px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Click “Setup Demo Fleet” to view live Hotel, Customer & Driver positions', cx, cy + 4);
    ctx.textAlign = 'start';
    return;
  }

  const scale = w > 600 ? 14000 : 10500;
  const project = (lat, lng) => ({ x: cx + (lng - CENTER.lng) * scale, y: cy - (lat - CENTER.lat) * (scale * 0.85) });

  const restPt = project(state.fleet.restaurant.lat, state.fleet.restaurant.lng);

  // Active order dropoffs
  state.hotelOrders
    .filter((o) => ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status))
    .slice(0, 4)
    .forEach((o) => {
      const dp = project(o.dropoff_lat, o.dropoff_lng);
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = 'rgba(248,113,113,0.55)';
      ctx.beginPath(); ctx.moveTo(restPt.x, restPt.y); ctx.lineTo(dp.x, dp.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ef4444';
      ctx.beginPath(); ctx.arc(dp.x, dp.y, 7, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fecaca';
      ctx.font = '600 10.5px Inter, sans-serif';
      ctx.fillText(`#${o.id.slice(0, 4)}`, dp.x + 10, dp.y + 3);
    });

  // Hotel pin
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath(); ctx.arc(restPt.x, restPt.y, 9, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fef3c7';
  ctx.font = '600 11px Inter, sans-serif';
  ctx.fillText('Hotel', restPt.x + 12, restPt.y + 4);

  // Drivers
  state.fleet.riders.forEach((r, idx) => {
    const p = project(r.lat, r.lng);
    const isFocus = focusRiderId === r.id;
    if (isFocus) {
      ctx.strokeStyle = 'rgba(52,211,153,0.55)';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(p.x, p.y, 14, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.fillStyle = isFocus ? '#34d399' : '#10b981';
    ctx.beginPath(); ctx.arc(p.x, p.y, isFocus ? 8 : 6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#a7f3d0';
    ctx.font = '600 10.5px JetBrains Mono, monospace';
    ctx.fillText(`D${idx + 1}`, p.x + 9, p.y - 5);
  });
}

const drawOverviewRadar = () => drawRadarTo('#radar-canvas', null);
const drawDriverRadar = () => drawRadarTo('#driver-canvas', state.selectedDriverId);

/* Delays */
async function loadDelaysReport() {
  if (!state.fleet?.adminToken) return toast('Setup Demo Fleet first (requires EVAL_ENABLED=true).', 'warn');
  try {
    const report = await api('/api/admin/delays', { token: state.fleet.adminToken });
    const entries = Object.entries(report.summary || {});
    $('#delays-summary').innerHTML =
      entries.length === 0
        ? '<span class="badge badge-success">All recent orders are ON_TIME</span>'
        : entries.map(([k, v]) => `<span class="badge badge-warning">${k}: ${v}</span>`).join('');
    $('#delays-list').innerHTML = (report.delayed_orders || [])
      .slice(0, 12)
      .map((d) => `<div class="delay-item"><strong>${d.classification}</strong> — <code>#${d.order_id.slice(0, 8)}</code><div>${d.explanation}</div></div>`)
      .join('');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* Wire Events */
$$('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
$$('.role-chip').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
$$('[data-jump]').forEach((el) => el.addEventListener('click', () => switchView(el.dataset.jump)));
$('#btn-bootstrap-demo').addEventListener('click', () => setupDemoFleet(false));
$('#btn-reset-fleet').addEventListener('click', () => setupDemoFleet(true));
$('#btn-clear-cart').addEventListener('click', () => { state.cart = {}; renderCart(); });
$('#btn-place-and-pay').addEventListener('click', () => placeCustomerOrder(true));
$('#btn-place-unpaid').addEventListener('click', () => placeCustomerOrder(false));
$('#btn-cust-refresh').addEventListener('click', syncAllData);
$('#btn-hotel-refresh').addEventListener('click', syncAllData);
$('#btn-drv-refresh').addEventListener('click', syncAllData);
$('#btn-cust-reconnect-sse').addEventListener('click', () => connectCustomerSse(state.selectedCustomerOrderId));
$('#btn-cust-pay-selected').addEventListener('click', async () => {
  const o = state.customerOrders.find((x) => x.id === state.selectedCustomerOrderId);
  if (!o) return;
  try {
    await api('/api/eval/simulate-payment', { method: 'POST', body: { order_id: o.id, amount: o.total } });
    toast('Payment succeeded!', 'success');
    syncAllData();
  } catch (err) { toast(err.message, 'error'); }
});
$('#btn-cust-cancel-selected').addEventListener('click', async () => {
  if (!state.selectedCustomerOrderId || !state.fleet) return;
  try {
    await api(`/api/orders/${state.selectedCustomerOrderId}/status`, {
      method: 'POST',
      token: state.fleet.customer.token,
      body: { status: 'CANCELLED', reason: 'Cancelled from Customer portal' },
    });
    toast('Order cancelled and driver capacity released.', 'warn');
    syncAllData();
  } catch (err) { toast(err.message, 'error'); }
});
$('#driver-select').addEventListener('change', (e) => {
  stopAutoDrive();
  state.selectedDriverId = e.target.value;
  syncAllData();
});
$('#btn-drv-ping').addEventListener('click', sendDriverPing);
$('#btn-drv-autodrive').addEventListener('click', toggleAutoDrive);
$('#support-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#input-support-q').value.trim();
  if (!q) return;
  $('#input-support-q').value = '';
  handleSupportAsk(q);
});
$$('.chip').forEach((c) => c.addEventListener('click', () => handleSupportAsk(c.dataset.q)));
$('#btn-load-delays').addEventListener('click', loadDelaysReport);

/* Init */
renderMenu();
renderCart();
state.fleet = loadFleet();
if (state.fleet) state.selectedDriverId = state.fleet.riders[0]?.id || null;
hydrateFleetUI();
checkHealth();
switchView(getInitialViewFromPath(), false);
syncAllData();
startSyncLoop();
