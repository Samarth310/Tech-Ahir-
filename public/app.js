(() => {
  const state = {
    mode: 'checking',
    route: 'concerts',
    concertId: 'aether-echo-mumbai',
    user: null,
    databaseInfo: null,
    concerts: [],
    snapshot: null,
    selectedSeats: new Set(),
    lastReceipt: null,
    lastPaymentPayload: null,
    serverClockOffsetMs: 0,
    browserEngine: null,
    eventSource: null,
  };

  const els = {
    modePill: document.getElementById('mode-pill'),
    authGuest: document.getElementById('auth-guest'),
    authUser: document.getElementById('auth-user'),
    navUserName: document.getElementById('nav-user-name'),
    navUserEmail: document.getElementById('nav-user-email'),
    logoutBtn: document.getElementById('logout-btn'),
    toast: document.getElementById('toast-banner'),
    navLinks: document.querySelectorAll('.nav-link'),
    pages: {
      concerts: document.getElementById('page-concerts'),
      book: document.getElementById('page-book'),
      tickets: document.getElementById('page-tickets'),
      about: document.getElementById('page-about'),
      support: document.getElementById('page-support'),
      login: document.getElementById('page-login'),
    },
    concertSearch: document.getElementById('concert-search'),
    cityFilter: document.getElementById('city-filter'),
    concertsGrid: document.getElementById('concerts-grid'),
    concertGenreTag: document.getElementById('concert-genre-tag'),
    eventTitle: document.getElementById('event-title'),
    eventSubtitle: document.getElementById('event-subtitle'),
    countAvailable: document.getElementById('count-available'),
    countHeld: document.getElementById('count-held'),
    countSold: document.getElementById('count-sold'),
    countRevenue: document.getElementById('count-revenue'),
    arenaConcertSelect: document.getElementById('arena-concert-select'),
    authWarningPill: document.getElementById('auth-warning-pill'),
    ttlSelect: document.getElementById('ttl-select'),
    resetBtn: document.getElementById('reset-btn'),
    seatMap: document.getElementById('seat-map'),
    buyerTag: document.getElementById('buyer-tag'),
    selectionView: document.getElementById('selection-view'),
    selectionEmpty: document.getElementById('selection-empty'),
    selectionList: document.getElementById('selection-list'),
    selectionSummary: document.getElementById('selection-summary'),
    selectionTotal: document.getElementById('selection-total'),
    holdBtn: document.getElementById('hold-btn'),
    activeHoldView: document.getElementById('active-hold-view'),
    holdSeatsLabel: document.getElementById('hold-seats-label'),
    holdCountdown: document.getElementById('hold-countdown'),
    holdProgressBar: document.getElementById('hold-progress-bar'),
    holdTotal: document.getElementById('hold-total'),
    paymentMethod: document.getElementById('payment-method'),
    payBtn: document.getElementById('pay-btn'),
    declineBtn: document.getElementById('decline-btn'),
    releaseBtn: document.getElementById('release-btn'),
    receiptView: document.getElementById('receipt-view'),
    receiptId: document.getElementById('receipt-id'),
    receiptDetails: document.getElementById('receipt-details'),
    idempotentRetryBtn: document.getElementById('idempotent-retry-btn'),
    newBookingBtn: document.getElementById('new-booking-btn'),
    raceSeatSelect: document.getElementById('race-seat-select'),
    raceBtn: document.getElementById('race-btn'),
    raceResults: document.getElementById('race-results'),
    raceTargetSeat: document.getElementById('race-target-seat'),
    raceWinner: document.getElementById('race-winner'),
    raceBlocked: document.getElementById('race-blocked'),
    raceDouble: document.getElementById('race-double'),
    auditFeed: document.getElementById('audit-feed'),
    invariantBadge: document.getElementById('invariant-badge'),
    ticketsAuthRequired: document.getElementById('tickets-auth-required'),
    ticketsContent: document.getElementById('tickets-content'),
    myHoldsList: document.getElementById('my-holds-list'),
    myBookingsList: document.getElementById('my-bookings-list'),
    dbStatusBox: document.getElementById('db-status-box'),
    supportForm: document.getElementById('support-form'),
    supportName: document.getElementById('support-name'),
    supportEmail: document.getElementById('support-email'),
    supportTopic: document.getElementById('support-topic'),
    supportMessage: document.getElementById('support-message'),
    tabSignin: document.getElementById('tab-signin'),
    tabRegister: document.getElementById('tab-register'),
    signinForm: document.getElementById('signin-form'),
    registerForm: document.getElementById('register-form'),
    loginEmail: document.getElementById('login-email'),
    loginPassword: document.getElementById('login-password'),
    regName: document.getElementById('reg-name'),
    regEmail: document.getElementById('reg-email'),
    regPassword: document.getElementById('reg-password'),
  };

  let toastTimer = null;
  function showToast(message, type = 'success') {
    els.toast.textContent = message;
    els.toast.className = `toast toast-${type}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.className = 'toast hidden';
    }, 4500);
  }

  function makeKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `idem_${window.crypto.randomUUID()}`;
    }
    return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function estimatedServerNow() {
    return Date.now() + state.serverClockOffsetMs;
  }

  async function apiRequest(path, method = 'GET', body = null) {
    if (state.mode === 'browser') {
      const url = new URL(path, 'http://localhost');
      const p = url.pathname;
      if (method === 'GET' && p === '/api/auth/me') {
        return {
          user: state.browserEngine.getCurrentUser(),
          database: { driver: 'in-browser-demo', storagePath: 'localStorage', externalUrlConfigured: false },
        };
      }
      if (method === 'POST' && p === '/api/auth/register') return state.browserEngine.register(body);
      if (method === 'POST' && p === '/api/auth/login') return state.browserEngine.login(body);
      if (method === 'POST' && p === '/api/auth/logout') return state.browserEngine.logout();
      if (method === 'GET' && p === '/api/concerts') return { concerts: state.browserEngine.listConcerts() };
      if (method === 'GET' && p === '/api/state') {
        return state.browserEngine.getSnapshot(url.searchParams.get('concertId') || state.concertId);
      }
      if (method === 'POST' && p === '/api/holds') return state.browserEngine.createHold(body);
      if (method === 'DELETE' && p.startsWith('/api/holds/')) {
        const holdId = decodeURIComponent(p.slice('/api/holds/'.length));
        return state.browserEngine.releaseHold({ holdId });
      }
      if (method === 'POST' && p === '/api/payments') return state.browserEngine.payHold(body);
      if (method === 'GET' && p === '/api/my-tickets') return state.browserEngine.getUserTickets();
      if (method === 'POST' && p === '/api/race') return state.browserEngine.runRace(body);
      if (method === 'POST' && p === '/api/reset') return state.browserEngine.resetArena(body.concertId);
      if (method === 'POST' && p === '/api/support') return state.browserEngine.saveSupportMessage(body);
      throw new Error('Unsupported route');
    }

    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (data.serverTime) {
      state.serverClockOffsetMs = data.serverTime - Date.now();
    }
    if (!res.ok) {
      const err = new Error(data.message || 'Request failed');
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function renderAuthHeader() {
    if (state.user) {
      els.authGuest.classList.add('hidden');
      els.authUser.classList.remove('hidden');
      els.navUserName.textContent = state.user.name;
      els.navUserEmail.textContent = state.user.email;
      els.authWarningPill.classList.add('hidden');
      if (!els.supportName.value) els.supportName.value = state.user.name;
      if (!els.supportEmail.value) els.supportEmail.value = state.user.email;
    } else {
      els.authUser.classList.add('hidden');
      els.authGuest.classList.remove('hidden');
      els.authWarningPill.classList.remove('hidden');
    }
  }

  function renderConcertsDirectory() {
    const query = els.concertSearch.value.trim().toLowerCase();
    const city = els.cityFilter.value;
    const filtered = state.concerts.filter((c) => {
      const cityMatch = city === 'ALL' || c.city === city;
      const textMatch =
        !query ||
        c.title.toLowerCase().includes(query) ||
        c.artist.toLowerCase().includes(query) ||
        c.city.toLowerCase().includes(query) ||
        c.genre.toLowerCase().includes(query);
      return cityMatch && textMatch;
    });

    if (filtered.length === 0) {
      els.concertsGrid.innerHTML = '<div class="card muted">No matching concerts found.</div>';
      return;
    }

    els.concertsGrid.innerHTML = filtered
      .map(
        (c) => `
      <article class="concert-card">
        <div>
          <div class="concert-top-bar" style="background: ${c.accent}"></div>
          <span class="tag">${c.genre}</span>
          <h3>${c.title}</h3>
          <p class="muted">${c.description}</p>
          <div class="concert-meta">
            <span><strong>Artist:</strong> ${c.artist}</span>
            <span><strong>Venue:</strong> ${c.venue}</span>
            <span><strong>When:</strong> ${c.dateLabel}</span>
            <span><strong>Availability:</strong> ${c.counts.available} / ${c.counts.total} seats free</span>
          </div>
        </div>
        <div class="concert-footer">
          <span class="price-range">$${c.counts.minPrice} – $${c.counts.maxPrice}</span>
          <a href="#/book/${c.id}" class="btn btn-primary btn-sm">Select Seats</a>
        </div>
      </article>`
      )
      .join('');
  }

  let renderScheduled = false;
  function scheduleArenaRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    window.requestAnimationFrame(() => {
      renderScheduled = false;
      renderArena();
    });
  }

  function applySnapshot(snapshot) {
    if (!snapshot || snapshot.concertId !== state.concertId) return;
    if (snapshot.serverTime) {
      state.serverClockOffsetMs = snapshot.serverTime - Date.now();
    }
    state.snapshot = snapshot;

    const seatById = new Map(snapshot.seats.map((s) => [s.id, s]));
    for (const id of Array.from(state.selectedSeats)) {
      const seat = seatById.get(id);
      if (!seat || seat.status !== 'AVAILABLE') {
        state.selectedSeats.delete(id);
      }
    }

    scheduleArenaRender();
  }

  function getActiveHoldForUser() {
    if (!state.snapshot || !state.user) return null;
    return (
      state.snapshot.activeHolds.find(
        (h) => h.status === 'ACTIVE' && h.userId === state.user.id
      ) || null
    );
  }

  function renderArena() {
    if (!state.snapshot) return;
    const { event, counts, tiers, seats, auditLog } = state.snapshot;

    els.concertGenreTag.textContent = event.genre;
    els.eventTitle.textContent = event.title;
    els.eventSubtitle.textContent = `${event.venue} · ${event.dateLabel}`;
    els.countAvailable.textContent = counts.available;
    els.countHeld.textContent = counts.held;
    els.countSold.textContent = counts.sold;
    els.countRevenue.textContent = `$${counts.revenue.toLocaleString()}`;

    if (els.arenaConcertSelect.options.length !== state.concerts.length) {
      els.arenaConcertSelect.innerHTML = state.concerts
        .map((c) => `<option value="${c.id}">${c.title} (${c.city})</option>`)
        .join('');
    }
    els.arenaConcertSelect.value = state.concertId;

    // Seat Map
    const byTierRow = new Map();
    for (const seat of seats) {
      const key = `${seat.tier}:${seat.row}`;
      if (!byTierRow.has(key)) byTierRow.set(key, []);
      byTierRow.get(key).push(seat);
    }

    const now = estimatedServerNow();
    const fragment = document.createDocumentFragment();

    for (const tier of tiers) {
      const block = document.createElement('div');
      block.className = 'tier-block';
      const header = document.createElement('div');
      header.className = `tier-header tier-${tier.id.toLowerCase()}`;
      header.innerHTML = `<span>${tier.label}</span><span>$${tier.price}</span>`;
      block.appendChild(header);

      for (const row of tier.rows) {
        const rowDiv = document.createElement('div');
        rowDiv.className = 'seat-row';
        const rowLabel = document.createElement('span');
        rowLabel.className = 'row-label';
        rowLabel.textContent = row;
        rowDiv.appendChild(rowLabel);

        const rowSeats = document.createElement('div');
        rowSeats.className = 'row-seats';

        for (const seat of byTierRow.get(`${tier.id}:${row}`) || []) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.dataset.seatId = seat.id;
          btn.className = `seat-btn tier-${seat.tier}`;

          let sub = `${row}${seat.number}`;
          if (seat.status === 'AVAILABLE') {
            if (state.selectedSeats.has(seat.id)) btn.classList.add('selected');
            btn.title = `${seat.id} · ${seat.tierLabel} · $${seat.price} · Available`;
          } else if (seat.status === 'HELD') {
            const remSec = Math.max(0, Math.ceil((seat.holdExpiresAt - now) / 1000));
            const isYours = Boolean(state.user && seat.heldByUserId === state.user.id);
            btn.classList.add(isYours ? 'held-yours' : 'held-other');
            if (!isYours) btn.disabled = true;
            sub = `${remSec}s`;
            btn.title = `${seat.id} · Held by ${seat.heldBy} (${remSec}s left)`;
          } else if (seat.status === 'SOLD') {
            btn.classList.add('sold');
            btn.disabled = true;
            sub = 'SOLD';
            btn.title = `${seat.id} · Sold to ${seat.soldTo}`;
          }

          btn.innerHTML = `<span>${row}${seat.number}</span><span class="seat-sub">${sub}</span>`;
          rowSeats.appendChild(btn);
        }

        rowDiv.appendChild(rowSeats);
        block.appendChild(rowDiv);
      }
      fragment.appendChild(block);
    }
    els.seatMap.replaceChildren(fragment);

    // Sidebar
    els.buyerTag.textContent = state.user ? state.user.email : 'Sign In Required';
    const activeHold = getActiveHoldForUser();

    if (activeHold) {
      state.lastReceipt = null;
      els.selectionView.classList.add('hidden');
      els.receiptView.classList.add('hidden');
      els.activeHoldView.classList.remove('hidden');
      els.holdSeatsLabel.textContent = activeHold.seatIds.join(', ');
      els.holdTotal.textContent = `$${activeHold.totalAmount}`;
      updateHoldCountdown();
    } else if (
      state.lastReceipt &&
      state.user &&
      state.lastReceipt.userId === state.user.id &&
      state.lastReceipt.concertId === state.concertId
    ) {
      els.selectionView.classList.add('hidden');
      els.activeHoldView.classList.add('hidden');
      els.receiptView.classList.remove('hidden');
      els.receiptId.textContent = `Receipt #${state.lastReceipt.id}`;
      els.receiptDetails.textContent = `${state.lastReceipt.userLabel} confirmed ${state.lastReceipt.seatIds.join(
        ', '
      )} for $${state.lastReceipt.totalAmount} via ${state.lastReceipt.paymentMethod.toUpperCase()}.`;
    } else {
      els.activeHoldView.classList.add('hidden');
      els.receiptView.classList.add('hidden');
      els.selectionView.classList.remove('hidden');

      const seatById = new Map(seats.map((s) => [s.id, s]));
      const selected = Array.from(state.selectedSeats)
        .map((id) => seatById.get(id))
        .filter(Boolean);

      if (selected.length === 0) {
        els.selectionEmpty.classList.remove('hidden');
        els.selectionList.innerHTML = '';
        els.selectionSummary.classList.add('hidden');
        els.holdBtn.disabled = true;
      } else {
        els.selectionEmpty.classList.add('hidden');
        els.selectionList.innerHTML = selected
          .map((s) => `<span class="seat-chip">${s.id} · $${s.price}</span>`)
          .join('');
        els.selectionTotal.textContent = `$${selected.reduce((sum, s) => sum + s.price, 0)}`;
        els.selectionSummary.classList.remove('hidden');
        els.holdBtn.disabled = false;
      }
      els.holdBtn.textContent = state.user
        ? 'Hold Selected Seats'
        : 'Sign In with Gmail to Hold Seats';
    }

    // Race Select
    const currentRace = els.raceSeatSelect.value || 'AUTO';
    const avail = seats.filter((s) => s.status === 'AVAILABLE');
    const opts = ['<option value="AUTO">Auto-pick Best Available Seat</option>'];
    for (const s of avail.slice(0, 30)) {
      opts.push(`<option value="${s.id}">${s.id} ($${s.price})</option>`);
    }
    els.raceSeatSelect.innerHTML = opts.join('');
    if (avail.some((s) => s.id === currentRace)) els.raceSeatSelect.value = currentRace;

    // Audit Feed
    els.auditFeed.innerHTML = (auditLog || [])
      .map((item) => {
        const timeStr = new Date(item.timestamp).toLocaleTimeString();
        return `<li class="audit-item type-${item.type}"><span class="audit-time">${timeStr} · ${item.type}</span>${item.summary}</li>`;
      })
      .join('');
  }

  function updateHoldCountdown() {
    if (!state.snapshot) return;
    const hold = getActiveHoldForUser();
    if (hold) {
      const rem = Math.max(0, hold.expiresAt - estimatedServerNow());
      const pct = Math.max(0, Math.min(100, (rem / hold.ttlMs) * 100));
      els.holdCountdown.textContent = `${(rem / 1000).toFixed(1)}s`;
      els.holdProgressBar.style.width = `${pct}%`;
    }

    const seatButtons = els.seatMap.querySelectorAll('.seat-btn.held-yours, .seat-btn.held-other');
    const seatById = new Map(state.snapshot.seats.map((s) => [s.id, s]));
    const now = estimatedServerNow();
    for (const btn of seatButtons) {
      const seat = seatById.get(btn.dataset.seatId);
      if (seat && seat.holdExpiresAt) {
        const sec = Math.max(0, Math.ceil((seat.holdExpiresAt - now) / 1000));
        const subEl = btn.querySelector('.seat-sub');
        if (subEl) subEl.textContent = `${sec}s`;
      }
    }
  }

  async function renderMyTicketsPage() {
    if (!state.user) {
      els.ticketsAuthRequired.classList.remove('hidden');
      els.ticketsContent.classList.add('hidden');
      return;
    }

    els.ticketsAuthRequired.classList.add('hidden');
    els.ticketsContent.classList.remove('hidden');

    try {
      const { bookings, activeHolds } = await apiRequest('/api/my-tickets');
      if (activeHolds.length === 0) {
        els.myHoldsList.innerHTML = '<p class="muted">No active seat holds right now.</p>';
      } else {
        els.myHoldsList.innerHTML = activeHolds
          .map(
            (h) => `
          <div class="ticket-item">
            <span class="tag tag-accent">ACTIVE HOLD</span>
            <h3>${h.concertTitle}</h3>
            <span class="muted">${h.concertVenue} · ${h.concertDate}</span>
            <strong>Seats: ${h.seatIds.join(', ')} ($${h.totalAmount})</strong>
            <a href="#/book/${h.concertId}" class="btn btn-emerald btn-sm">Complete Checkout</a>
          </div>`
          )
          .join('');
      }

      if (bookings.length === 0) {
        els.myBookingsList.innerHTML = '<p class="muted">No confirmed concert tickets yet.</p>';
      } else {
        els.myBookingsList.innerHTML = bookings
          .map(
            (b) => `
          <div class="ticket-item">
            <span class="tag tag-emerald">CONFIRMED · #${b.id}</span>
            <h3>${b.concertTitle}</h3>
            <span class="muted">${b.concertVenue} · ${b.concertDate}</span>
            <strong>Seats: ${b.seatIds.join(', ')}</strong>
            <span>Paid $${b.totalAmount} via ${b.paymentMethod.toUpperCase()} · ${new Date(
              b.paidAt
            ).toLocaleString()}</span>
          </div>`
          )
          .join('');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderAboutDatabaseBox() {
    if (!state.databaseInfo) return;
    const d = state.databaseInfo;
    els.dbStatusBox.textContent = `Driver: ${d.driver} | Path: ${d.storagePath} | External DATABASE_URL: ${
      d.externalUrlConfigured ? 'Configured' : 'Ready in .env'
    }`;
  }

  function connectSSEForConcert(concertId) {
    if (state.mode !== 'live') return;
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    const es = new EventSource(`/api/events?concertId=${encodeURIComponent(concertId)}`);
    state.eventSource = es;
    es.addEventListener('state', (evt) => {
      try {
        const parsed = JSON.parse(evt.data);
        if (parsed && parsed.snapshot && parsed.concertId === state.concertId) {
          applySnapshot(parsed.snapshot);
        }
      } catch {
        // Ignore invalid event
      }
    });
  }

  async function loadConcertArena(concertId) {
    state.concertId = concertId;
    state.selectedSeats.clear();
    els.raceResults.classList.add('hidden');
    const snap = await apiRequest(`/api/state?concertId=${encodeURIComponent(concertId)}`);
    state.snapshot = snap;
    renderArena();
    connectSSEForConcert(concertId);
  }

  async function handleRouteChange() {
    const hash = window.location.hash || '#/concerts';
    const cleaned = hash.replace(/^#\/?/, '');
    const parts = cleaned.split('/').filter(Boolean);
    const route = parts[0] || 'concerts';

    state.route = route;
    for (const [key, section] of Object.entries(els.pages)) {
      section.classList.toggle('hidden', key !== route);
    }
    for (const link of els.navLinks) {
      link.classList.toggle('active', link.dataset.route === route);
    }

    if (route === 'concerts') {
      const { concerts } = await apiRequest('/api/concerts');
      state.concerts = concerts;
      renderConcertsDirectory();
    } else if (route === 'book') {
      const targetConcertId = parts[1] || state.concertId || 'aether-echo-mumbai';
      if (state.concerts.length === 0) {
        const { concerts } = await apiRequest('/api/concerts');
        state.concerts = concerts;
      }
      await loadConcertArena(targetConcertId);
    } else if (route === 'tickets') {
      await renderMyTicketsPage();
    } else if (route === 'about') {
      renderAboutDatabaseBox();
    }
  }

  // Event Listeners
  window.addEventListener('hashchange', handleRouteChange);

  els.concertSearch.addEventListener('input', renderConcertsDirectory);
  els.cityFilter.addEventListener('change', renderConcertsDirectory);

  els.arenaConcertSelect.addEventListener('change', () => {
    window.location.hash = `#/book/${els.arenaConcertSelect.value}`;
  });

  els.seatMap.addEventListener('click', (e) => {
    const btn = e.target.closest('.seat-btn');
    if (!btn || btn.disabled || !state.snapshot) return;
    const seatId = btn.dataset.seatId;
    const seat = state.snapshot.seats.find((s) => s.id === seatId);
    if (!seat) return;

    if (seat.status === 'HELD' && state.user && seat.heldByUserId === state.user.id) {
      showToast(`Seat ${seat.id} is already held by you. Complete checkout in the sidebar.`, 'warn');
      return;
    }
    if (seat.status !== 'AVAILABLE') return;

    if (getActiveHoldForUser()) {
      showToast('Finish or release your active hold before selecting new seats.', 'warn');
      return;
    }

    if (state.selectedSeats.has(seatId)) {
      state.selectedSeats.delete(seatId);
    } else {
      if (state.selectedSeats.size >= 8) {
        showToast('Maximum 8 seats per hold.', 'warn');
        return;
      }
      state.selectedSeats.add(seatId);
    }
    renderArena();
  });

  els.holdBtn.addEventListener('click', async () => {
    if (!state.user) {
      showToast('Please sign in with your @gmail.com account to hold seats.', 'warn');
      window.location.hash = '#/login';
      return;
    }
    if (state.selectedSeats.size === 0) return;

    const seatIds = Array.from(state.selectedSeats);
    const ttlMs = Number(els.ttlSelect.value);
    try {
      await apiRequest('/api/holds', 'POST', {
        concertId: state.concertId,
        seatIds,
        ttlMs,
      });
      state.selectedSeats.clear();
      showToast(`Locked ${seatIds.join(', ')} for ${Math.round(ttlMs / 1000)}s.`, 'success');
      applySnapshot(await apiRequest(`/api/state?concertId=${encodeURIComponent(state.concertId)}`));
    } catch (err) {
      showToast(err.message, 'error');
      applySnapshot(await apiRequest(`/api/state?concertId=${encodeURIComponent(state.concertId)}`));
    }
  });

  async function submitPayment(simulateOutcome, reuseLastPayload = false) {
    if (!state.user) {
      window.location.hash = '#/login';
      return;
    }
    let payload;
    if (reuseLastPayload && state.lastPaymentPayload) {
      payload = state.lastPaymentPayload;
    } else {
      const hold = getActiveHoldForUser();
      if (!hold) {
        showToast('Your hold expired! Seats returned to sale — $0 charged.', 'error');
        return;
      }
      payload = {
        holdId: hold.id,
        idempotencyKey: makeKey(),
        paymentMethod: els.paymentMethod.value,
        simulateOutcome,
      };
      if (simulateOutcome === 'success') {
        state.lastPaymentPayload = payload;
      }
    }

    try {
      const res = await apiRequest('/api/payments', 'POST', payload);
      state.lastReceipt = res.receipt;
      if (res.receipt.idempotentReplay) {
        showToast(
          `Idempotent replay detected (${payload.idempotencyKey.slice(0, 12)}...) — $0 extra charged!`,
          'warn'
        );
      } else {
        showToast(
          `Confirmed ${res.receipt.seatIds.join(', ')} for $${res.receipt.totalAmount}!`,
          'success'
        );
      }
      applySnapshot(await apiRequest(`/api/state?concertId=${encodeURIComponent(state.concertId)}`));
    } catch (err) {
      showToast(err.message, 'error');
      applySnapshot(await apiRequest(`/api/state?concertId=${encodeURIComponent(state.concertId)}`));
    }
  }

  els.payBtn.addEventListener('click', () => submitPayment('success', false));
  els.declineBtn.addEventListener('click', () => submitPayment('declined', false));
  els.idempotentRetryBtn.addEventListener('click', () => submitPayment('success', true));

  els.newBookingBtn.addEventListener('click', () => {
    state.lastReceipt = null;
    state.lastPaymentPayload = null;
    renderArena();
  });

  els.releaseBtn.addEventListener('click', async () => {
    const hold = getActiveHoldForUser();
    if (!hold) return;
    try {
      await apiRequest(`/api/holds/${encodeURIComponent(hold.id)}`, 'DELETE', {});
      showToast(`Released ${hold.seatIds.join(', ')} back to sale.`, 'warn');
      applySnapshot(await apiRequest(`/api/state?concertId=${encodeURIComponent(state.concertId)}`));
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  els.resetBtn.addEventListener('click', async () => {
    if (!state.user) {
      showToast('Sign in with your Gmail account to reset demo seats.', 'warn');
      window.location.hash = '#/login';
      return;
    }
    state.selectedSeats.clear();
    state.lastReceipt = null;
    state.lastPaymentPayload = null;
    els.raceResults.classList.add('hidden');
    const snap = await apiRequest('/api/reset', 'POST', { concertId: state.concertId });
    applySnapshot(snap);
    showToast('Show seat inventory reset.', 'success');
  });

  els.raceBtn.addEventListener('click', async () => {
    if (!state.user) {
      showToast('Please sign in with your @gmail.com account to run the Race Lab.', 'warn');
      window.location.hash = '#/login';
      return;
    }
    els.raceBtn.disabled = true;
    try {
      const result = await apiRequest('/api/race', 'POST', {
        concertId: state.concertId,
        seatId: els.raceSeatSelect.value || 'AUTO',
        ttlMs: Number(els.ttlSelect.value),
      });
      els.raceTargetSeat.textContent = result.targetSeatId;
      els.raceWinner.textContent =
        result.winnerCount === 1 ? result.winnerLabel : `${result.winnerCount} wins`;
      els.raceBlocked.textContent = `${result.blockedCount} / 50`;
      els.raceDouble.textContent = String(result.doubleBookings);
      els.raceResults.classList.remove('hidden');
      els.invariantBadge.textContent = result.invariants.ok ? 'Invariants OK' : 'Violation!';
      applySnapshot(result.snapshot);
      showToast(
        `50 concurrent requests hit ${result.targetSeatId}: ${result.winnerLabel} won, ${result.blockedCount} blocked (409).`,
        'success'
      );
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      els.raceBtn.disabled = false;
    }
  });

  // Auth Page Tabs & Forms
  els.tabSignin.addEventListener('click', () => {
    els.tabSignin.classList.add('active');
    els.tabRegister.classList.remove('active');
    els.signinForm.classList.remove('hidden');
    els.registerForm.classList.add('hidden');
  });

  els.tabRegister.addEventListener('click', () => {
    els.tabRegister.classList.add('active');
    els.tabSignin.classList.remove('active');
    els.registerForm.classList.remove('hidden');
    els.signinForm.classList.add('hidden');
  });

  els.signinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiRequest('/api/auth/login', 'POST', {
        email: els.loginEmail.value,
        password: els.loginPassword.value,
      });
      state.user = res.user;
      renderAuthHeader();
      showToast(`Signed in as ${res.user.email}`, 'success');
      window.location.hash = `#/book/${state.concertId}`;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  els.registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiRequest('/api/auth/register', 'POST', {
        name: els.regName.value,
        email: els.regEmail.value,
        password: els.regPassword.value,
      });
      state.user = res.user;
      renderAuthHeader();
      showToast(`Account created and signed in as ${res.user.email}`, 'success');
      window.location.hash = `#/book/${state.concertId}`;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  els.logoutBtn.addEventListener('click', async () => {
    await apiRequest('/api/auth/logout', 'POST', {});
    state.user = null;
    state.selectedSeats.clear();
    state.lastReceipt = null;
    renderAuthHeader();
    showToast('Signed out.', 'warn');
    if (state.route === 'tickets') await renderMyTicketsPage();
    if (state.route === 'book') renderArena();
  });

  els.supportForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiRequest('/api/support', 'POST', {
        name: els.supportName.value,
        email: els.supportEmail.value,
        topic: els.supportTopic.value,
        message: els.supportMessage.value,
      });
      els.supportMessage.value = '';
      showToast(`Support ticket #${res.ticket.id} saved to database!`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  async function init() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        throw new Error('Static host');
      }
      const health = await res.json();
      state.mode = 'live';
      state.databaseInfo = health.database;
      els.modePill.textContent =
        health.database && health.database.driver === 'mongodb-atlas'
          ? 'MONGODB ATLAS · LIVE SSE'
          : 'LIVE SQLITE · SSE SYNC';
      els.modePill.className = 'pill pill-live';
    } catch {
      state.mode = 'browser';
      state.browserEngine = new window.BrowserBookingEngine((snap) => applySnapshot(snap));
      els.modePill.textContent = 'STATIC DEMO MODE';
      els.modePill.className = 'pill pill-demo';
    }

    const me = await apiRequest('/api/auth/me');
    state.user = me.user;
    if (me.database) state.databaseInfo = me.database;
    renderAuthHeader();

    const { concerts } = await apiRequest('/api/concerts');
    state.concerts = concerts;
    await handleRouteChange();

    setInterval(updateHoldCountdown, 100);
  }

  init();
})();
