const CENTER = { lat: 12.9716, lng: 77.5946 };

const state = {
  riders: [],       // [{ id, token, capacity, lat, lng }]
  restaurant: null, // { id, token, lat, lng }
  customer: null,   // { id, token }
  adminToken: null,
  order: null,
  assignedRider: null,
  dropoff: { lat: 12.9846, lng: 77.6066 },
  offers: [],
  sse: null,
  offerTimer: null,
  moveTimer: null,
  sseCount: 0,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const VIEW_META = {
  overview: ['Live Operations Overview', 'Real-time dispatch queue, rider radar, and order lifecycle control'],
  dispatch: ['Order & Dispatch Studio', 'Walk an order end-to-end through idempotency, HMAC payment, BullMQ dispatch, and delivery'],
  tracking: ['Live SSE Tracking', 'Real-time EventSource stream powered by Redis Pub/Sub and haversine ETA'],
  support: ['AI Support & Delay Analytics', 'Grounded customer support assistant and rule-based delay classification'],
  api: ['API Explorer', 'Complete reference of Tomato Live REST, SSE, and webhook endpoints'],
};

function toast(msg, kind = 'info') {
  const wrap = $('#toast-container');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  wrap.appendChild(el);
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

function switchView(viewName) {
  $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === viewName));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
  const meta = VIEW_META[viewName] || VIEW_META.overview;
  $('#page-title').textContent = meta[0];
  $('#page-subtitle').textContent = meta[1];
  if (viewName === 'overview') drawRadar();
}

/* Health Check */
async function checkHealth() {
  const dot = $('#health-dot');
  try {
    const res = await api('/health');
    dot.className = 'status-dot ok pulse';
    $('#health-label').textContent = 'System Healthy';
    $('#health-sub').textContent = 'Postgres • Redis • API Online';
    $('#kpi-api-status').textContent = 'ONLINE';
    $('#kpi-api-meta').textContent = `Checked ${new Date(res.timestamp).toLocaleTimeString()}`;
  } catch (err) {
    dot.className = 'status-dot err';
    $('#health-label').textContent = 'Degraded';
    $('#health-sub').textContent = err.message;
    $('#kpi-api-status').textContent = 'ERROR';
    $('#kpi-api-meta').textContent = err.message;
  }
}

/* Setup Demo Fleet */
async function setupDemoFleet() {
  const btn = $('#btn-bootstrap-demo');
  btn.disabled = true;
  btn.textContent = 'Provisioning...';
  try {
    const data = await api('/api/eval/actors', {
      method: 'POST',
      body: {
        riders: 4,
        restaurants: 1,
        customers: 1,
        near: CENTER,
        rider_capacity: 2,
      },
    });

    state.restaurant = {
      ...data.restaurants[0],
      lat: CENTER.lat,
      lng: CENTER.lng,
    };
    state.customer = data.customers[0];
    state.riders = data.riders.map((r, i) => ({
      ...r,
      lat: CENTER.lat + Math.sin(i * 1.6) * 0.006,
      lng: CENTER.lng + Math.cos(i * 1.6) * 0.006,
    }));

    // Seed explicit radar positions
    await Promise.all(
      state.riders.map((r) =>
        api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed: 22 },
        })
      )
    );

    // Fetch demo admin token if enabled
    try {
      const admin = await api('/api/eval/admin', { method: 'POST' });
      state.adminToken = admin.token;
    } catch {
      state.adminToken = null;
    }

    $('#kpi-fleet').textContent = `${state.riders.length} Riders`;
    $('#kpi-fleet-meta').textContent = '1 Restaurant • 1 Customer online';
    $('#actor-status-badge').textContent = `${state.riders.length} Riders Online`;
    $('#actor-status-badge').className = 'badge badge-success';
    $('#qs-1').classList.add('done');

    startOfferPolling();
    drawRadar();
    toast('Demo fleet provisioned and placed on Redis GEO radar!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>Setup Demo Fleet';
  }
}

/* Order UI sync */
function updateOrderUI() {
  const o = state.order;
  const pill = $('#order-status-pill');
  if (!o) {
    $('#active-order-id-label').textContent = 'Create an order to enable controls';
    pill.textContent = '—';
    pill.className = 'badge badge-neutral';
    $('#meta-payment').textContent = '—';
    $('#meta-total').textContent = '—';
    $('#meta-rider').textContent = 'Unassigned';
    $('#kpi-order-status').textContent = 'NONE';
    $('#kpi-order-meta').textContent = 'No active order in session';
    $('#btn-pay-order').disabled = true;
    $('#btn-accept-order').disabled = true;
    $('#btn-ready-order').disabled = true;
    $('#btn-pickup-order').disabled = true;
    $('#btn-deliver-order').disabled = true;
    $('#btn-cancel-order').disabled = true;
    $('#btn-step-rider').disabled = true;
    $('#btn-auto-move').disabled = true;
    updateStepper(null);
    return;
  }

  $('#active-order-id-label').textContent = `Order ID: ${o.id}`;
  pill.textContent = o.status;
  pill.className = `badge ${
    o.status === 'DELIVERED'
      ? 'badge-success'
      : o.status === 'CANCELLED'
        ? 'badge-danger'
        : o.status === 'READY' || o.status === 'PICKED_UP'
          ? 'badge-info'
          : 'badge-warning'
  }`;

  $('#meta-payment').textContent = o.payment_status;
  $('#meta-total').textContent = `$${Number(o.total).toFixed(2)}`;
  $('#meta-rider').textContent = o.rider_id ? `${o.rider_id.slice(0, 8)}...` : 'Unassigned';
  $('#kpi-order-status').textContent = o.status;
  $('#kpi-order-meta').textContent = `Payment: ${o.payment_status} • $${Number(o.total).toFixed(2)}`;

  $('#btn-pay-order').disabled = o.payment_status === 'SUCCEEDED' || o.status === 'CANCELLED';
  $('#btn-accept-order').disabled = o.status !== 'PLACED';
  $('#btn-ready-order').disabled = o.status !== 'ACCEPTED';
  $('#btn-pickup-order').disabled = !(o.status === 'READY' && o.rider_id);
  $('#btn-deliver-order').disabled = o.status !== 'PICKED_UP';
  $('#btn-cancel-order').disabled = !['PLACED', 'ACCEPTED', 'READY'].includes(o.status);

  const canMove = Boolean(o.rider_id && ['READY', 'PICKED_UP'].includes(o.status));
  $('#btn-step-rider').disabled = !canMove;
  $('#btn-auto-move').disabled = !canMove;
  if (!canMove) stopAutoMove();

  if (o.payment_status === 'SUCCEEDED') $('#qs-2').classList.add('done');
  if (['READY', 'PICKED_UP', 'DELIVERED'].includes(o.status)) $('#qs-3').classList.add('done');
  if (o.rider_id || o.status === 'DELIVERED') $('#qs-4').classList.add('done');

  updateStepper(o.status);
  drawRadar();
}

function updateStepper(status) {
  const order = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
  const idx = order.indexOf(status);
  $$('#tracking-stepper .stepper-step').forEach((el, i) => {
    el.classList.remove('done', 'current');
    if (idx === -1) return;
    if (i < idx || (status === 'DELIVERED' && i === idx)) el.classList.add('done');
    else if (i === idx) el.classList.add('current');
  });
  $$('#tracking-stepper .stepper-line').forEach((line, i) => {
    line.classList.toggle('done', idx > i);
  });
}

/* Create Order */
async function handleCreateOrder(e, forceKey = null) {
  if (e) e.preventDefault();
  if (!state.customer || !state.restaurant) {
    toast('Click “Setup Demo Fleet” first to provision actors.', 'warn');
    return;
  }
  const key = forceKey || $('#input-idemp-key').value.trim() || `ui-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  $('#input-idemp-key').value = key;

  const name = $('#input-item-name').value.trim() || 'Pizza';
  const qty = Number($('#input-item-qty').value) || 1;
  const price = Number($('#input-item-price').value) || 10;
  const notes = $('#input-order-notes').value.trim();

  try {
    const order = await api('/api/orders', {
      method: 'POST',
      token: state.customer.token,
      headers: { 'Idempotency-Key': key },
      body: {
        restaurant_id: state.restaurant.id,
        items: [{ name, quantity: qty, unit_price: price }],
        total: Number((qty * price).toFixed(2)),
        pickup_lat: state.restaurant.lat,
        pickup_lng: state.restaurant.lng,
        dropoff_lat: state.dropoff.lat,
        dropoff_lng: state.dropoff.lng,
        notes,
      },
    });
    const isReplay = state.order && state.order.id === order.id;
    state.order = order;
    state.assignedRider = null;
    updateOrderUI();
    toast(
      isReplay
        ? `Idempotent replay returned same order ${order.id.slice(0, 8)}...`
        : `Order ${order.id.slice(0, 8)}... placed ($${order.total})`,
      'success'
    );
    connectSse();
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* Order Lifecycle Actions */
async function simulatePayment() {
  if (!state.order) return;
  try {
    await api('/api/eval/simulate-payment', {
      method: 'POST',
      body: { order_id: state.order.id, amount: state.order.total },
    });
    state.order = await api(`/api/orders/${state.order.id}`, { token: state.customer.token });
    updateOrderUI();
    toast('Signed HMAC payment webhook processed (SUCCEEDED)!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function transitionOrder(status, role) {
  if (!state.order) return;
  let token = state.restaurant?.token;
  if (role === 'rider') token = state.assignedRider?.token;
  if (role === 'customer') token = state.customer?.token;
  if (!token) {
    toast(`No active ${role} token available`, 'warn');
    return;
  }
  try {
    state.order = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      token,
      body: { status },
    });
    updateOrderUI();
    toast(`Order moved to ${status}`, 'success');
    if (status === 'READY') setTimeout(pollOffers, 400);
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* Offers Polling */
function startOfferPolling() {
  if (state.offerTimer) clearInterval(state.offerTimer);
  state.offerTimer = setInterval(pollOffers, 2000);
}

async function pollOffers() {
  if (state.riders.length === 0) return;
  const collected = [];
  await Promise.all(
    state.riders.map(async (r, idx) => {
      try {
        const res = await api(`/api/riders/${r.id}/offers`, { token: r.token });
        for (const o of res.offers || []) {
          collected.push({ ...o, rider: r, riderLabel: `Rider #${idx + 1}` });
        }
      } catch {
        // Ignore transient poll errors
      }
    })
  );
  state.offers = collected;
  renderOffers();
}

function renderOffers() {
  const wrap = $('#offers-list');
  if (state.offers.length === 0) {
    wrap.innerHTML =
      '<div class="empty-state"><p>No pending offers right now. Mark an order <strong>READY</strong> to enqueue dispatch.</p></div>';
    return;
  }

  wrap.innerHTML = '';
  for (const off of state.offers) {
    const card = document.createElement('div');
    card.className = 'offer-card';
    card.innerHTML = `
      <div>
        <div class="offer-title">${off.riderLabel} offered order ${off.order_id.slice(0, 8)}...</div>
        <div class="offer-meta">dist: ${off.distance_m ?? '?'}m • expires: ${new Date(off.expires_at).toLocaleTimeString()}</div>
      </div>
      <div class="btn-row">
        <button class="btn btn-success btn-sm" data-act="accept">Accept</button>
        <button class="btn btn-danger-outline btn-sm" data-act="decline">Decline</button>
      </div>
    `;
    card.querySelector('[data-act="accept"]').onclick = async () => {
      try {
        const res = await api(`/api/riders/${off.rider.id}/offers/${off.offer_id}/accept`, {
          method: 'POST',
          token: off.rider.token,
        });
        state.order = res.order;
        state.assignedRider = off.rider;
        updateOrderUI();
        pollOffers();
        toast(`${off.riderLabel} accepted the order!`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    card.querySelector('[data-act="decline"]').onclick = async () => {
      try {
        await api(`/api/riders/${off.rider.id}/offers/${off.offer_id}/decline`, {
          method: 'POST',
          token: off.rider.token,
        });
        pollOffers();
        toast(`${off.riderLabel} declined — re-dispatching next rider`, 'warn');
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    wrap.appendChild(card);
  }
}

/* Rider Movement */
async function stepRider() {
  if (!state.order || !state.assignedRider) return;
  const target = state.order.status === 'PICKED_UP' ? state.dropoff : state.restaurant;
  const r = state.assignedRider;
  const dLat = target.lat - r.lat;
  const dLng = target.lng - r.lng;
  const dist = Math.hypot(dLat, dLng);

  if (dist > 0.0004) {
    const step = Math.min(0.0022, dist * 0.35);
    r.lat += (dLat / dist) * step;
    r.lng += (dLng / dist) * step;
  } else {
    r.lat = target.lat;
    r.lng = target.lng;
  }

  try {
    await api(`/api/riders/${r.id}/location`, {
      method: 'POST',
      token: r.token,
      body: {
        lat: Number(r.lat.toFixed(6)),
        lng: Number(r.lng.toFixed(6)),
        speed: 24,
        heading: Math.round(((Math.atan2(dLng, dLat) * 180) / Math.PI + 360) % 360),
      },
    });
    drawRadar();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function toggleAutoMove() {
  if (state.moveTimer) {
    stopAutoMove();
    return;
  }
  $('#btn-auto-move').textContent = 'Stop Auto-Move';
  $('#sim-move-badge').textContent = 'Moving';
  $('#sim-move-badge').className = 'badge badge-success';
  stepRider();
  state.moveTimer = setInterval(stepRider, 1800);
}

function stopAutoMove() {
  if (state.moveTimer) {
    clearInterval(state.moveTimer);
    state.moveTimer = null;
  }
  $('#btn-auto-move').textContent = 'Start Auto-Move';
  $('#sim-move-badge').textContent = 'Idle';
  $('#sim-move-badge').className = 'badge badge-neutral';
}

/* SSE Tracking */
function disconnectSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  $('#track-conn-state').textContent = 'Disconnected';
  $('#sse-nav-pill').hidden = true;
  $('#btn-connect-sse').disabled = false;
  $('#btn-disconnect-sse').disabled = true;
}

function connectSse() {
  if (!state.order || !state.customer) {
    toast('Create an order first to track it.', 'warn');
    return;
  }
  disconnectSse();
  const url = `/api/orders/${state.order.id}/track?token=${encodeURIComponent(state.customer.token)}`;
  const es = new EventSource(url);
  state.sse = es;

  es.onopen = () => {
    $('#track-conn-state').textContent = 'Connected (SSE)';
    $('#sse-nav-pill').hidden = false;
    $('#btn-connect-sse').disabled = true;
    $('#btn-disconnect-sse').disabled = false;
  };

  es.onerror = () => {
    $('#track-conn-state').textContent = 'Reconnecting...';
  };

  const handleEvent = (type) => (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    appendSseLog(type, data);
    if (type === 'snapshot') {
      if (data.order) {
        state.order = data.order;
        updateOrderUI();
      }
      if (data.rider_location) {
        $('#track-coords').textContent = `${data.rider_location.lat.toFixed(4)}, ${data.rider_location.lng.toFixed(4)}`;
      }
      if (data.eta) renderEta(data.eta);
    } else if (type === 'status_change') {
      if (state.order) {
        state.order.status = data.status;
        if (data.rider_id !== undefined) state.order.rider_id = data.rider_id;
        if (data.payment_status) state.order.payment_status = data.payment_status;
        updateOrderUI();
      }
    } else if (type === 'rider_location') {
      $('#track-coords').textContent = `${Number(data.lat).toFixed(4)}, ${Number(data.lng).toFixed(4)}`;
      const r = state.riders.find((x) => x.id === data.rider_id);
      if (r) {
        r.lat = data.lat;
        r.lng = data.lng;
        drawRadar();
      }
    } else if (type === 'eta_update') {
      renderEta(data);
    }
  };

  ['snapshot', 'status_change', 'rider_location', 'eta_update'].forEach((t) => {
    es.addEventListener(t, handleEvent(t));
  });
}

function renderEta(eta) {
  const mins = Math.max(1, Math.round(eta.eta_seconds / 60));
  $('#track-eta').textContent = `~${mins} min (${eta.eta_seconds}s)`;
  $('#track-target').textContent = eta.target;
  $('#track-distance').textContent = `${eta.distance_km} km`;
  $('#kpi-eta').textContent = `~${mins} min`;
  $('#kpi-eta-meta').textContent = `To ${eta.target} • ${eta.distance_km} km away`;
}

function appendSseLog(type, data) {
  const log = $('#sse-log');
  if (state.sseCount === 0) log.innerHTML = '';
  state.sseCount++;
  const row = document.createElement('div');
  row.className = `log-row type-${type}`;
  row.innerHTML = `
    <div class="log-head"><span>${type.toUpperCase()}</span><span>${new Date().toLocaleTimeString()}</span></div>
    <div class="log-body">${JSON.stringify(data)}</div>
  `;
  log.prepend(row);
  while (log.children.length > 60) log.lastChild.remove();
}

/* AI Support */
async function handleSupportAsk(question) {
  if (!state.customer) {
    toast('Setup Demo Fleet first to chat as a customer.', 'warn');
    return;
  }
  const box = $('#chat-messages');
  const u = document.createElement('div');
  u.className = 'chat-bubble user';
  u.textContent = question;
  box.appendChild(u);
  box.scrollTop = box.scrollHeight;

  try {
    const res = await api('/api/support/ask', {
      method: 'POST',
      token: state.customer.token,
      body: {
        question,
        ...(state.order ? { order_id: state.order.id } : {}),
      },
    });
    const a = document.createElement('div');
    a.className = 'chat-bubble assistant';
    a.textContent = res.answer;
    box.appendChild(a);
    box.scrollTop = box.scrollHeight;
    $('#support-mode-badge').textContent = res.mode === 'anthropic' ? 'Anthropic LLM' : 'Fallback Mode';
    $('#support-mode-badge').className = 'badge badge-info';
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* Admin Delay Classifier */
async function loadDelaysReport() {
  if (!state.adminToken) {
    toast('Setup Demo Fleet first (requires EVAL_ENABLED=true for demo admin token).', 'warn');
    return;
  }
  try {
    const report = await api('/api/admin/delays', { token: state.adminToken });
    const summaryEl = $('#delays-summary');
    const entries = Object.entries(report.summary || {});
    if (entries.length === 0) {
      summaryEl.innerHTML = '<span class="badge badge-success">All recent orders are ON_TIME</span>';
    } else {
      summaryEl.innerHTML = entries
        .map(([k, v]) => `<span class="badge badge-warning">${k}: ${v}</span>`)
        .join('');
    }
    const listEl = $('#delays-list');
    listEl.innerHTML = (report.delayed_orders || [])
      .slice(0, 12)
      .map(
        (d) => `
      <div class="delay-item">
        <strong>${d.classification}</strong> — <code>${d.order_id.slice(0, 8)}...</code>
        <div>${d.explanation}</div>
      </div>`
      )
      .join('');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* City Radar Canvas */
function drawRadar() {
  const canvas = $('#radar-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Dark radar background
  ctx.fillStyle = '#0b1220';
  ctx.fillRect(0, 0, w, h);

  // Grid lines
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 48) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y < h; y += 48) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Concentric range rings
  const cx = w / 2;
  const cy = h / 2;
  [65, 130, 195].forEach((r) => {
    ctx.strokeStyle = 'rgba(229, 57, 53, 0.18)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  });

  const project = (lat, lng) => ({
    x: cx + (lng - CENTER.lng) * 14000,
    y: cy - (lat - CENTER.lat) * 12000,
  });

  // Route line when order is active
  if (state.restaurant && state.dropoff) {
    const restPt = project(state.restaurant.lat, state.restaurant.lng);
    const dropPt = project(state.dropoff.lat, state.dropoff.lng);
    if (state.order) {
      ctx.setLineDash([6, 6]);
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.65)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(restPt.x, restPt.y);
      ctx.lineTo(dropPt.x, dropPt.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Restaurant pin
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(restPt.x, restPt.y, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fef3c7';
    ctx.font = '600 11px Inter, sans-serif';
    ctx.fillText('Restaurant', restPt.x + 12, restPt.y + 4);

    // Dropoff pin
    if (state.order) {
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(dropPt.x, dropPt.y, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fee2e2';
      ctx.fillText('Customer', dropPt.x + 12, dropPt.y + 4);
    }
  }

  // Riders
  state.riders.forEach((r, idx) => {
    const p = project(r.lat, r.lng);
    const isAssigned = state.assignedRider && state.assignedRider.id === r.id;
    if (isAssigned) {
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.5)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 15, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = isAssigned ? '#34d399' : '#10b981';
    ctx.beginPath();
    ctx.arc(p.x, p.y, isAssigned ? 8 : 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#a7f3d0';
    ctx.font = '600 11px JetBrains Mono, monospace';
    ctx.fillText(`R${idx + 1}`, p.x + 10, p.y - 6);
  });

  if (state.riders.length === 0) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Click “Setup Demo Fleet” to visualize live riders & dispatch routes', cx, cy + 5);
    ctx.textAlign = 'start';
  }
}

/* Wire Events */
$$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
$('#btn-go-studio').addEventListener('click', () => switchView('dispatch'));
$('#btn-refresh-health').addEventListener('click', checkHealth);
$('#btn-bootstrap-demo').addEventListener('click', setupDemoFleet);
$('#create-order-form').addEventListener('submit', (e) => handleCreateOrder(e));
$('#btn-test-idempotency').addEventListener('click', () => {
  const existing = $('#input-idemp-key').value.trim();
  if (!existing) return toast('Place an order first to replay its Idempotency-Key.', 'warn');
  handleCreateOrder(null, existing);
});
$('#btn-pay-order').addEventListener('click', simulatePayment);
$('#btn-accept-order').addEventListener('click', () => transitionOrder('ACCEPTED', 'restaurant'));
$('#btn-ready-order').addEventListener('click', () => transitionOrder('READY', 'restaurant'));
$('#btn-pickup-order').addEventListener('click', () => transitionOrder('PICKED_UP', 'rider'));
$('#btn-deliver-order').addEventListener('click', () => transitionOrder('DELIVERED', 'rider'));
$('#btn-cancel-order').addEventListener('click', () => transitionOrder('CANCELLED', 'customer'));
$('#btn-poll-offers').addEventListener('click', pollOffers);
$('#btn-step-rider').addEventListener('click', stepRider);
$('#btn-auto-move').addEventListener('click', toggleAutoMove);
$('#btn-connect-sse').addEventListener('click', connectSse);
$('#btn-disconnect-sse').addEventListener('click', disconnectSse);
$('#btn-clear-log').addEventListener('click', () => {
  state.sseCount = 0;
  $('#sse-log').innerHTML = '<div class="empty-state">Log cleared.</div>';
});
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
checkHealth();
drawRadar();
