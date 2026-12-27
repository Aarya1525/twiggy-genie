const state = {
  token: localStorage.getItem('twiggy_token') || '',
  user: null,
  history: [],
  orderPollTimer: null,
};

const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Safe lightweight Markdown renderer: converts **bold**, `code`, bullet lists,
 * and paragraphs cleanly without exposing raw asterisks or allowing XSS.
 */
function formatMessageHtml(raw) {
  const escaped = escapeHtml(raw);
  const inline = (line) =>
    line
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

  const lines = escaped.split(/\r?\n/);
  const parts = [];
  let inList = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);

    if (bulletMatch) {
      if (!inList) {
        parts.push('<ul>');
        inList = true;
      }
      parts.push(`<li>${inline(bulletMatch[1])}</li>`);
    } else {
      if (inList) {
        parts.push('</ul>');
        inList = false;
      }
      if (line.length > 0) {
        parts.push(`<p>${inline(line)}</p>`);
      }
    }
  }

  if (inList) parts.push('</ul>');
  return parts.join('') || '<p></p>';
}

async function apiFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showAuthError(msg) {
  const el = $('authError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function getUserInitial(user) {
  const label = (user?.name || user?.email || 'U').trim();
  return label.charAt(0).toUpperCase();
}

function formatDietLabel(diet) {
  const map = {
    veg: 'Vegetarian',
    jain: 'Jain',
    eggetarian: 'Eggetarian',
    nonveg: 'Non-Veg',
  };
  return map[diet] || diet;
}

function renderProfileHeader() {
  if (!state.user) return;
  const initial = getUserInitial(state.user);
  $('avatarInitial').textContent = initial;
  $('dropdownInitial').textContent = initial;
  $('dropdownName').textContent = state.user.name;
  $('dropdownEmail').textContent = state.user.email;
  const allergens = state.user.allergens?.length
    ? state.user.allergens.join(', ')
    : 'None';
  $('dropdownPrefs').innerHTML = `
    <div><strong>City:</strong> ${escapeHtml(state.user.city)}</div>
    <div><strong>Diet:</strong> ${escapeHtml(formatDietLabel(state.user.diet))}</div>
    <div><strong>Allergens:</strong> ${escapeHtml(allergens)}</div>
    <div><strong>Budget:</strong> ₹${escapeHtml(state.user.default_budget)}</div>
  `;
  $('mcpTokenText').textContent = state.token;
}

function renderCart(cart) {
  const el = $('cartContent');
  if (!cart || !cart.items || cart.items.length === 0) {
    el.innerHTML = '<p class="muted">Your cart is empty.</p>';
    return;
  }

  const itemsHtml = cart.items
    .map(
      (it) => `
      <div class="cart-item">
        <div>
          <div class="cart-item-title">${escapeHtml(it.dish_name)}</div>
          <div class="cart-item-sub">${escapeHtml(it.restaurant_name)} · ${escapeHtml(it.veg_type)}${it.jain_friendly ? ' · jain' : ''} · spice ${it.spice_level}</div>
          <div class="qty-ctrl">
            <button class="qty-btn" data-dish="${escapeHtml(it.dish_id)}" data-qty="${it.quantity - 1}">−</button>
            <span>${it.quantity}</span>
            <button class="qty-btn" data-dish="${escapeHtml(it.dish_id)}" data-qty="${it.quantity + 1}">+</button>
          </div>
        </div>
        <div class="cart-item-title">₹${Number(it.line_total).toFixed(0)}</div>
      </div>`
    )
    .join('');

  const warnHtml = cart.requires_high_value_confirm
    ? `<div class="warn-badge">Over ₹2,000 — Genie will ask for a second explicit confirmation before ordering.</div>`
    : '';

  el.innerHTML = `
    ${itemsHtml}
    <div class="cart-totals">
      <div class="total-row"><span>Subtotal</span><span>₹${Number(cart.subtotal).toFixed(2)}</span></div>
      <div class="total-row"><span>Delivery fee</span><span>₹${Number(cart.delivery_fee).toFixed(2)}</span></div>
      <div class="total-row"><span>GST (5%)</span><span>₹${Number(cart.taxes).toFixed(2)}</span></div>
      <div class="total-row grand"><span>Total</span><span>₹${Number(cart.total).toFixed(2)}</span></div>
      ${cart.estimated_eta_minutes ? `<div class="cart-item-sub" style="margin-top:6px;">Estimated ETA: ~${cart.estimated_eta_minutes} min</div>` : ''}
    </div>
    ${warnHtml}
    <button id="askPreviewBtn" class="btn btn-primary" style="width:100%; margin-top:12px;">Preview order in chat</button>
  `;

  el.querySelectorAll('.qty-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/cart/items/${btn.dataset.dish}`, {
          method: 'PATCH',
          body: JSON.stringify({ quantity: Number(btn.dataset.qty) }),
        });
        renderCart(res.cart);
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('askPreviewBtn')?.addEventListener('click', () => {
    sendChatMessage('Please preview my order so I can confirm it.');
  });
}

function renderOrders(orders) {
  const el = $('ordersContent');
  if (!orders || orders.length === 0) {
    el.innerHTML = '<p class="muted">No orders yet.</p>';
    return;
  }

  el.innerHTML = orders
    .slice(0, 5)
    .map((o) => {
      const idx = ORDER_STEPS.indexOf(o.status);
      const dots = ORDER_STEPS.map(
        (_, i) => `<div class="step-dot ${o.status !== 'CANCELLED' && i <= idx ? 'done' : ''}"></div>`
      ).join('');
      const canCancel = o.status !== 'CANCELLED' && o.status !== 'OUT_FOR_DELIVERY' && o.status !== 'DELIVERED';
      return `
        <div class="order-card">
          <div class="order-head">
            <strong style="font-size:0.84rem;">${escapeHtml(o.id)}</strong>
            <span class="status-badge ${escapeHtml(o.status)}">${escapeHtml(o.status)}</span>
          </div>
          <div class="cart-item-sub">${o.items.map((i) => `${i.quantity}x ${escapeHtml(i.dish_name)}`).join(', ')}</div>
          <div class="status-steps">${dots}</div>
          <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.8rem;">
            <span>₹${Number(o.total).toFixed(2)} · ETA ${o.estimated_eta_minutes}m</span>
            ${canCancel ? `<button class="btn-link" data-cancel="${escapeHtml(o.id)}">Cancel</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  el.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/orders/${btn.dataset.cancel}/cancel`, { method: 'POST' });
        await refreshOrders();
      } catch (err) {
        alert(err.message);
      }
    });
  });
}

async function refreshCart() {
  const data = await apiFetch('/api/cart');
  renderCart(data.cart);
}

async function refreshOrders() {
  const data = await apiFetch('/api/orders');
  renderOrders(data.orders);
}

function closeDropdown() {
  $('accountDropdown')?.classList.add('hidden');
  $('avatarBtn')?.setAttribute('aria-expanded', 'false');
}

const WELCOME_HTML = `
  <div class="msg assistant">
    <div class="msg-bubble">
      <p>Hi! I'm <strong>Genie</strong>, your Twiggy food ordering assistant. Tell me what you're craving, your budget, or how spicy you want it — I'll keep your diet and allergies safe and always ask before placing an order.</p>
    </div>
  </div>
`;

function getChatStorageKey() {
  return state.user ? `twiggy_chat_${state.user.id}` : '';
}

function saveChatState() {
  const key = getChatStorageKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ history: state.history }));
  } catch {
    // Ignore storage quota errors
  }
}

function restoreChatState() {
  const box = $('chatMessages');
  box.innerHTML = WELCOME_HTML;
  state.history = [];
  const key = getChatStorageKey();
  if (!key) return;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved.history)) return;
    state.history = saved.history.filter(
      (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
    );
    for (const m of state.history) {
      if (m.role === 'user') {
        appendUserMessage(m.content);
      } else {
        const { bubble } = createAssistantMessage();
        bubble.innerHTML = formatMessageHtml(m.content);
      }
    }
  } catch {
    state.history = [];
  }
}

function resetChat() {
  const key = getChatStorageKey();
  if (key) localStorage.removeItem(key);
  state.history = [];
  $('chatMessages').innerHTML = WELCOME_HTML;
}

async function enterApp(user, token) {
  state.user = user;
  state.token = token;
  localStorage.setItem('twiggy_token', token);
  $('authScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');
  renderProfileHeader();
  restoreChatState();
  await Promise.all([refreshCart(), refreshOrders()]);
  if (state.orderPollTimer) clearInterval(state.orderPollTimer);
  state.orderPollTimer = setInterval(() => {
    if (state.token) refreshOrders().catch(() => {});
  }, 5000);
}

function logout() {
  closeDropdown();
  localStorage.removeItem('twiggy_token');
  state.token = '';
  state.user = null;
  state.history = [];
  if (state.orderPollTimer) clearInterval(state.orderPollTimer);
  $('appShell').classList.add('hidden');
  $('authScreen').classList.remove('hidden');
}

function appendUserMessage(text) {
  const wrap = document.createElement('div');
  wrap.className = 'msg user';
  wrap.innerHTML = `<div class="msg-bubble">${formatMessageHtml(text)}</div>`;
  $('chatMessages').appendChild(wrap);
  $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
}

function createAssistantMessage() {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant';
  const traceList = document.createElement('div');
  traceList.className = 'tool-trace-list hidden';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = '<p class="muted">Thinking...</p>';
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  wrap.appendChild(traceList);
  wrap.appendChild(bubble);
  wrap.appendChild(meta);
  $('chatMessages').appendChild(wrap);
  $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
  return { traceList, bubble, meta };
}

function addToolTrace(traceList, trace) {
  traceList.classList.remove('hidden');
  const details = document.createElement('details');
  details.className = `tool-chip ${trace.is_error ? 'error' : ''}`;
  details.innerHTML = `
    <summary>
      <span>${trace.is_error ? 'BLOCKED' : 'TOOL'} · ${escapeHtml(trace.name)}</span>
      <span>${escapeHtml(trace.result_summary)} (${trace.duration_ms}ms)</span>
    </summary>
    <pre>${escapeHtml(JSON.stringify(trace.args, null, 2))}</pre>
  `;
  traceList.appendChild(details);
  $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
}

async function sendChatMessage(text) {
  const trimmed = text.trim();
  if (!trimmed) return;

  $('chatInput').value = '';
  $('sendBtn').disabled = true;
  appendUserMessage(trimmed);

  const { traceList, bubble, meta } = createAssistantMessage();
  let accumulated = '';

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${state.token}`,
      },
      body: JSON.stringify({
        message: trimmed,
        history: state.history,
        stream: true,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Chat failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';

      for (const chunk of chunks) {
        const lines = chunk.split('\n');
        let eventName = 'message';
        let dataStr = '';
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        if (!dataStr) continue;
        const payload = JSON.parse(dataStr);

        if (eventName === 'tool') {
          addToolTrace(traceList, payload);
        } else if (eventName === 'cart') {
          renderCart(payload);
        } else if (eventName === 'delta') {
          accumulated += payload.text;
          bubble.innerHTML = formatMessageHtml(accumulated);
          $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
        } else if (eventName === 'done') {
          bubble.innerHTML = formatMessageHtml(payload.reply || accumulated);
          renderCart(payload.cart);
          await refreshOrders();
          meta.textContent = `${payload.tool_calls.length} tool call(s) · ${payload.latency_ms}ms · ~$${Number(payload.estimated_cost_usd).toFixed(5)}`;
          state.history.push({ role: 'user', content: trimmed });
          state.history.push({ role: 'assistant', content: payload.reply || accumulated });
          saveChatState();
        } else if (eventName === 'error') {
          bubble.innerHTML = `<p>Error: ${escapeHtml(payload.message)}</p>`;
        }
      }
    }
  } catch (err) {
    bubble.innerHTML = `<p>Error: ${escapeHtml(err.message)}</p>`;
  } finally {
    $('sendBtn').disabled = false;
    $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
  }
}

// Event bindings
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const isLogin = btn.dataset.tab === 'login';
    $('loginForm').classList.toggle('hidden', !isLogin);
    $('signupForm').classList.toggle('hidden', isLogin);
    $('authError').classList.add('hidden');
  });
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: $('loginEmail').value,
        password: $('loginPassword').value,
      }),
    });
    await enterApp(data.user, data.token);
  } catch (err) {
    showAuthError(err.message);
  }
});

$('signupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const allergens = $('signupAllergens').value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const data = await apiFetch('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({
        name: $('signupName').value,
        email: $('signupEmail').value,
        password: $('signupPassword').value,
        city: $('signupCity').value,
        diet: $('signupDiet').value,
        allergens,
        default_budget: Number($('signupBudget').value || 500),
      }),
    });
    await enterApp(data.user, data.token);
  } catch (err) {
    showAuthError(err.message);
  }
});

document.querySelectorAll('[data-demo]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: btn.dataset.demo, password: 'password123' }),
      });
      await enterApp(data.user, data.token);
    } catch (err) {
      showAuthError(err.message);
    }
  });
});

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  sendChatMessage($('chatInput').value);
});

$('clearCartBtn').addEventListener('click', async () => {
  try {
    const data = await apiFetch('/api/cart', { method: 'DELETE' });
    renderCart(data.cart);
  } catch (err) {
    alert(err.message);
  }
});

$('refreshOrdersBtn').addEventListener('click', async () => {
  const btn = $('refreshOrdersBtn');
  btn.textContent = 'Refreshing...';
  try {
    await refreshOrders();
  } finally {
    setTimeout(() => { btn.textContent = 'Refresh'; }, 400);
  }
});

$('newChatBtn').addEventListener('click', () => {
  resetChat();
});

// Account dropdown toggle
$('avatarBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const dd = $('accountDropdown');
  const willOpen = dd.classList.contains('hidden');
  dd.classList.toggle('hidden', !willOpen);
  $('avatarBtn').setAttribute('aria-expanded', String(willOpen));
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.account-menu-wrap')) {
    closeDropdown();
  }
});

// Optional tool activity toggle (hidden by default for clean consumer UX)
const savedShowTools = localStorage.getItem('twiggy_show_tools') === 'true';
$('showToolsToggle').checked = savedShowTools;
document.body.classList.toggle('show-tools', savedShowTools);

$('showToolsToggle').addEventListener('change', (e) => {
  const on = Boolean(e.target.checked);
  document.body.classList.toggle('show-tools', on);
  localStorage.setItem('twiggy_show_tools', String(on));
});

$('logoutBtn').addEventListener('click', logout);

$('editProfileMenuBtn').addEventListener('click', () => {
  closeDropdown();
  if (!state.user) return;
  $('profName').value = state.user.name;
  $('profCity').value = state.user.city;
  $('profDiet').value = state.user.diet;
  $('profAddress').value = state.user.address;
  $('profAllergens').value = (state.user.allergens || []).join(', ');
  $('profBudget').value = state.user.default_budget;
  $('profileModal').classList.remove('hidden');
});

$('closeProfileBtn').addEventListener('click', () => $('profileModal').classList.add('hidden'));

$('profileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await apiFetch('/api/profile', {
      method: 'PUT',
      body: JSON.stringify({
        name: $('profName').value,
        city: $('profCity').value,
        diet: $('profDiet').value,
        address: $('profAddress').value,
        allergens: $('profAllergens').value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        default_budget: Number($('profBudget').value || 500),
      }),
    });
    state.user = data.user;
    renderProfileHeader();
    $('profileModal').classList.add('hidden');
  } catch (err) {
    alert(err.message);
  }
});

// Auto-restore session
if (state.token) {
  apiFetch('/api/profile')
    .then((data) => enterApp(data.user, state.token))
    .catch(() => logout());
}
