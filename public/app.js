(() => {
  const state = {
    mode: 'checking',
    snapshot: null,
    currentBuyer: 'Samarth',
    selectedSeats: new Set(),
    lastReceipt: null,
    lastPaymentPayload: null,
    serverClockOffsetMs: 0,
    browserEngine: null,
    eventSource: null,
  };

  const els = {
    modePill: document.getElementById('mode-pill'),
    countAvailable: document.getElementById('count-available'),
    countHeld: document.getElementById('count-held'),
    countSold: document.getElementById('count-sold'),
    countRevenue: document.getElementById('count-revenue'),
    buyerPills: document.getElementById('buyer-pills'),
    customBuyerInput: document.getElementById('custom-buyer-input'),
    buyerTag: document.getElementById('buyer-tag'),
    ttlSelect: document.getElementById('ttl-select'),
    resetBtn: document.getElementById('reset-btn'),
    toast: document.getElementById('toast-banner'),
    seatMap: document.getElementById('seat-map'),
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
      if (method === 'GET' && path === '/api/state') {
        return state.browserEngine.getSnapshot();
      }
      if (method === 'POST' && path === '/api/holds') {
        return state.browserEngine.createHold(body);
      }
      if (method === 'DELETE' && path.startsWith('/api/holds/')) {
        const holdId = decodeURIComponent(path.slice('/api/holds/'.length).split('?')[0]);
        return state.browserEngine.releaseHold({ holdId, userId: body.userId });
      }
      if (method === 'POST' && path === '/api/payments') {
        return state.browserEngine.payHold(body);
      }
      if (method === 'POST' && path === '/api/reset') {
        return state.browserEngine.resetArena();
      }
      throw new Error('Unsupported local route');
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

  let renderScheduled = false;
  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    window.requestAnimationFrame(() => {
      renderScheduled = false;
      renderAll();
    });
  }

  function applySnapshot(snapshot) {
    if (!snapshot) return;
    if (snapshot.serverTime) {
      state.serverClockOffsetMs = snapshot.serverTime - Date.now();
    }
    state.snapshot = snapshot;

    // Prune selected seats that are no longer available
    const seatById = new Map(snapshot.seats.map((s) => [s.id, s]));
    for (const id of Array.from(state.selectedSeats)) {
      const seat = seatById.get(id);
      if (!seat || seat.status !== 'AVAILABLE') {
        state.selectedSeats.delete(id);
      }
    }

    scheduleRender();
  }

  function getActiveHoldForCurrentBuyer() {
    if (!state.snapshot) return null;
    return (
      state.snapshot.activeHolds.find(
        (h) => h.status === 'ACTIVE' && h.userId === state.currentBuyer
      ) || null
    );
  }

  function renderTopStats() {
    const { counts } = state.snapshot;
    els.countAvailable.textContent = counts.available;
    els.countHeld.textContent = counts.held;
    els.countSold.textContent = counts.sold;
    els.countRevenue.textContent = `$${counts.revenue.toLocaleString()}`;
  }

  function renderSeatMap() {
    const { tiers, seats } = state.snapshot;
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
            if (state.selectedSeats.has(seat.id)) {
              btn.classList.add('selected');
            }
            btn.title = `${seat.id} · ${seat.tierLabel} · $${seat.price} · Available`;
          } else if (seat.status === 'HELD') {
            const remSec = Math.max(0, Math.ceil((seat.holdExpiresAt - now) / 1000));
            const isYours = seat.heldBy === state.currentBuyer;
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
  }

  function renderSidebar() {
    els.buyerTag.textContent = `Buyer: ${state.currentBuyer}`;
    const activeHold = getActiveHoldForCurrentBuyer();

    if (activeHold) {
      state.lastReceipt = null;
      els.selectionView.classList.add('hidden');
      els.receiptView.classList.add('hidden');
      els.activeHoldView.classList.remove('hidden');

      els.holdSeatsLabel.textContent = activeHold.seatIds.join(', ');
      els.holdTotal.textContent = `$${activeHold.totalAmount}`;
      updateHoldCountdown();
    } else if (state.lastReceipt && state.lastReceipt.userId === state.currentBuyer) {
      els.selectionView.classList.add('hidden');
      els.activeHoldView.classList.add('hidden');
      els.receiptView.classList.remove('hidden');

      els.receiptId.textContent = `Receipt #${state.lastReceipt.id}`;
      els.receiptDetails.textContent = `${state.lastReceipt.userId} confirmed ${state.lastReceipt.seatIds.join(
        ', '
      )} for $${state.lastReceipt.totalAmount} via ${state.lastReceipt.paymentMethod.toUpperCase()}.`;
    } else {
      els.activeHoldView.classList.add('hidden');
      els.receiptView.classList.add('hidden');
      els.selectionView.classList.remove('hidden');

      const seatById = new Map(state.snapshot.seats.map((s) => [s.id, s]));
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
        const total = selected.reduce((sum, s) => sum + s.price, 0);
        els.selectionTotal.textContent = `$${total}`;
        els.selectionSummary.classList.remove('hidden');
        els.holdBtn.disabled = false;
      }
    }
  }

  function renderRaceOptions() {
    const current = els.raceSeatSelect.value || 'AUTO';
    const available = state.snapshot.seats.filter((s) => s.status === 'AVAILABLE');
    const opts = ['<option value="AUTO">Auto-pick Best Available Seat</option>'];
    for (const seat of available.slice(0, 30)) {
      opts.push(`<option value="${seat.id}">${seat.id} ($${seat.price})</option>`);
    }
    els.raceSeatSelect.innerHTML = opts.join('');
    if (available.some((s) => s.id === current)) {
      els.raceSeatSelect.value = current;
    }
  }

  function renderAuditFeed() {
    const items = state.snapshot.auditLog || [];
    els.auditFeed.innerHTML = items
      .map((item) => {
        const timeStr = new Date(item.timestamp).toLocaleTimeString();
        return `<li class="audit-item type-${item.type}"><span class="audit-time">${timeStr} · ${item.type}</span>${item.summary}</li>`;
      })
      .join('');
  }

  function renderAll() {
    if (!state.snapshot) return;
    renderTopStats();
    renderSeatMap();
    renderSidebar();
    renderRaceOptions();
    renderAuditFeed();
  }

  function updateHoldCountdown() {
    if (!state.snapshot) return;
    const hold = getActiveHoldForCurrentBuyer();
    if (!hold) return;
    const remainingMs = Math.max(0, hold.expiresAt - estimatedServerNow());
    const pct = Math.max(0, Math.min(100, (remainingMs / hold.ttlMs) * 100));
    els.holdCountdown.textContent = `${(remainingMs / 1000).toFixed(1)}s`;
    els.holdProgressBar.style.width = `${pct}%`;

    // Update countdown labels inside seat map buttons smoothly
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

  function setBuyer(name) {
    const clean = name.trim();
    if (!clean) return;
    state.currentBuyer = clean;
    state.selectedSeats.clear();
    for (const btn of els.buyerPills.querySelectorAll('.buyer-btn')) {
      btn.classList.toggle('active', btn.dataset.buyer === clean);
    }
    renderAll();
  }

  // Event Handlers
  els.buyerPills.addEventListener('click', (e) => {
    const btn = e.target.closest('.buyer-btn');
    if (!btn) return;
    els.customBuyerInput.value = '';
    setBuyer(btn.dataset.buyer);
  });

  els.customBuyerInput.addEventListener('change', () => {
    if (els.customBuyerInput.value.trim()) {
      setBuyer(els.customBuyerInput.value);
    }
  });

  els.seatMap.addEventListener('click', (e) => {
    const btn = e.target.closest('.seat-btn');
    if (!btn || btn.disabled || !state.snapshot) return;
    const seatId = btn.dataset.seatId;
    const seat = state.snapshot.seats.find((s) => s.id === seatId);
    if (!seat) return;

    if (seat.status === 'HELD' && seat.heldBy === state.currentBuyer) {
      showToast(`Seat ${seat.id} is already held by you. Complete payment in the sidebar.`, 'warn');
      return;
    }

    if (seat.status !== 'AVAILABLE') return;

    if (getActiveHoldForCurrentBuyer()) {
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
    renderAll();
  });

  els.holdBtn.addEventListener('click', async () => {
    if (state.selectedSeats.size === 0) return;
    const seatIds = Array.from(state.selectedSeats);
    const ttlMs = Number(els.ttlSelect.value);
    try {
      await apiRequest('/api/holds', 'POST', {
        seatIds,
        userId: state.currentBuyer,
        ttlMs,
      });
      state.selectedSeats.clear();
      showToast(`Locked ${seatIds.join(', ')} for ${Math.round(ttlMs / 1000)}s.`, 'success');
      if (state.mode === 'live') {
        applySnapshot(await apiRequest('/api/state'));
      }
    } catch (err) {
      showToast(err.message, 'error');
      if (state.mode === 'live') {
        applySnapshot(await apiRequest('/api/state'));
      }
    }
  });

  async function submitPayment(simulateOutcome, reuseLastPayload = false) {
    let payload;
    if (reuseLastPayload && state.lastPaymentPayload) {
      payload = state.lastPaymentPayload;
    } else {
      const hold = getActiveHoldForCurrentBuyer();
      if (!hold) {
        showToast('Your hold expired! Seats returned to sale — $0 charged.', 'error');
        return;
      }
      payload = {
        holdId: hold.id,
        userId: state.currentBuyer,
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
          `Idempotent replay detected (${payload.idempotencyKey.slice(0, 12)}...) — returned original receipt with $0 extra charge!`,
          'warn'
        );
      } else {
        showToast(
          `Confirmed ${res.receipt.seatIds.join(', ')} for $${res.receipt.totalAmount}!`,
          'success'
        );
      }
      if (state.mode === 'live') {
        applySnapshot(await apiRequest('/api/state'));
      } else {
        renderAll();
      }
    } catch (err) {
      showToast(err.message, 'error');
      if (state.mode === 'live') {
        applySnapshot(await apiRequest('/api/state'));
      }
    }
  }

  els.payBtn.addEventListener('click', () => submitPayment('success', false));
  els.declineBtn.addEventListener('click', () => submitPayment('declined', false));
  els.idempotentRetryBtn.addEventListener('click', () => submitPayment('success', true));

  els.newBookingBtn.addEventListener('click', () => {
    state.lastReceipt = null;
    state.lastPaymentPayload = null;
    renderAll();
  });

  els.releaseBtn.addEventListener('click', async () => {
    const hold = getActiveHoldForCurrentBuyer();
    if (!hold) return;
    try {
      await apiRequest(`/api/holds/${encodeURIComponent(hold.id)}`, 'DELETE', {
        userId: state.currentBuyer,
      });
      showToast(`Released ${hold.seatIds.join(', ')} back to sale.`, 'warn');
      if (state.mode === 'live') {
        applySnapshot(await apiRequest('/api/state'));
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  els.resetBtn.addEventListener('click', async () => {
    state.selectedSeats.clear();
    state.lastReceipt = null;
    state.lastPaymentPayload = null;
    els.raceResults.classList.add('hidden');
    const snap = await apiRequest('/api/reset', 'POST', {});
    applySnapshot(snap);
    showToast('Arena reset — all 130 seats are available.', 'success');
  });

  els.raceBtn.addEventListener('click', async () => {
    if (!state.snapshot) return;
    let targetSeatId = els.raceSeatSelect.value;
    if (!targetSeatId || targetSeatId === 'AUTO') {
      const firstAvail = state.snapshot.seats.find((s) => s.status === 'AVAILABLE');
      if (!firstAvail) {
        showToast('No available seats left to race for — click Reset Arena first.', 'warn');
        return;
      }
      targetSeatId = firstAvail.id;
    }

    els.raceBtn.disabled = true;
    const ttlMs = Number(els.ttlSelect.value);

    const racers = Array.from({ length: 50 }, (_, idx) => {
      const racerName = `Fan-${String(idx + 1).padStart(2, '0')}`;
      return apiRequest('/api/holds', 'POST', {
        seatIds: [targetSeatId],
        userId: racerName,
        ttlMs,
      }).then(
        (data) => ({ ok: true, racerName, data }),
        (err) => ({ ok: false, racerName, err })
      );
    });

    const outcomes = await Promise.all(racers);
    const winners = outcomes.filter((o) => o.ok);
    const blocked = outcomes.filter((o) => !o.ok);

    els.raceTargetSeat.textContent = targetSeatId;
    els.raceWinner.textContent = winners.length === 1 ? winners[0].racerName : `${winners.length} wins`;
    els.raceBlocked.textContent = `${blocked.length} / 50`;
    els.raceDouble.textContent = winners.length > 1 ? String(winners.length - 1) : '0';
    els.raceResults.classList.remove('hidden');

    if (state.mode === 'live') {
      const health = await apiRequest('/api/health');
      els.invariantBadge.textContent = health.invariants.ok ? 'Invariants OK' : 'Violation!';
      applySnapshot(await apiRequest('/api/state'));
    } else {
      const inv = state.browserEngine.verifyInvariants();
      els.invariantBadge.textContent = inv.ok ? 'Invariants OK' : 'Violation!';
      applySnapshot(state.browserEngine.getSnapshot());
    }

    showToast(
      `50 concurrent requests hit ${targetSeatId}: ${winners[0]?.racerName || 'none'} won, ${blocked.length} blocked (409).`,
      'success'
    );
    els.raceBtn.disabled = false;
  });

  async function init() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        throw new Error('No live API server');
      }
      state.mode = 'live';
      els.modePill.textContent = 'LIVE SERVER · SSE SYNC';
      els.modePill.className = 'pill pill-live';

      const initial = await apiRequest('/api/state');
      applySnapshot(initial);

      const es = new EventSource('/api/events');
      state.eventSource = es;
      es.addEventListener('state', (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          if (parsed && parsed.snapshot) {
            applySnapshot(parsed.snapshot);
          }
        } catch {
          // Ignore malformed SSE payload
        }
      });
    } catch {
      state.mode = 'browser';
      els.modePill.textContent = 'STATIC DEMO · IN-BROWSER ENGINE';
      els.modePill.className = 'pill pill-demo';
      state.browserEngine = new window.BrowserBookingEngine((snap) => applySnapshot(snap));
      applySnapshot(state.browserEngine.getSnapshot());
    }

    setInterval(updateHoldCountdown, 100);
  }

  init();
})();
