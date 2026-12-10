'use strict';
// Real-time Server-Sent Events bus.
//
// Each stream remembers the session that opened it, so logout, password resets,
// account disabling and session expiry also stop the flow of patient events.

function createEventBus({ db, keepAliveMs = 20000, shouldDeliver = null } = {}) {
  if (!db || typeof db.all !== 'function') throw new Error('createEventBus requires the database module');
  const sseClients = new Map(); // res -> { tokenHash, userId }
  const internalSubscribers = new Set(); // fn(eventName, payload)
  const deliveryTails = new Map(); // res -> Promise, preserves order for asynchronous policy checks

  function subscribeEvents(fn) {
    if (typeof fn !== 'function') return () => {};
    internalSubscribers.add(fn);
    return () => { internalSubscribers.delete(fn); };
  }

  function broadcastEvent(eventName, payload = {}) {
    const enrichedPayload = { ...payload, timestamp: Date.now() };
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(enrichedPayload)}\n\n`;
    const pending = [];
    for (const [clientRes, meta] of sseClients) {
      if (typeof shouldDeliver === 'function') {
        const previous = deliveryTails.get(clientRes) || Promise.resolve();
        const queued = previous.then(async () => {
          if (!sseClients.has(clientRes)) return;
          let allowed = false;
          try { allowed = await shouldDeliver(meta, eventName, enrichedPayload); } catch (_err) { /* fail closed */ }
          if (allowed && sseClients.has(clientRes)) clientRes.write(frame);
        }).catch(() => {
          sseClients.delete(clientRes);
          deliveryTails.delete(clientRes);
        });
        deliveryTails.set(clientRes, queued);
        queued.then(() => {
          if (deliveryTails.get(clientRes) === queued) deliveryTails.delete(clientRes);
        });
        pending.push(queued);
      } else {
        try {
          clientRes.write(frame);
        } catch (_err) {
          sseClients.delete(clientRes);
        }
      }
    }
    for (const listener of internalSubscribers) {
      try {
        listener(eventName, enrichedPayload);
      } catch (_err) { /* ignore subscriber error */ }
    }
    return pending.length ? Promise.all(pending) : undefined;
  }

  function setStrictProviderPrivacy(enabled) {
    for (const meta of sseClients.values()) {
      if (meta.role === 'doctor') meta.strictProviderPrivacy = Boolean(enabled);
    }
  }

  function closeEventStreams({ tokenHash, userId, exceptTokenHash } = {}) {
    for (const [clientRes, meta] of sseClients) {
      const matches = (tokenHash && meta.tokenHash === tokenHash) || (userId && meta.userId === userId);
      if (!matches || (exceptTokenHash && meta.tokenHash === exceptTokenHash)) continue;
      sseClients.delete(clientRes);
      try {
        clientRes.write(`event: session:ended\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);
        clientRes.end();
      } catch (_err) { /* already closed */ }
    }
  }

  // Close streams whose session expired or was revoked by any path (including
  // direct database changes or a full restore) at the next keep-alive tick.
  async function revalidateEventStreams() {
    if (!sseClients.size || !db.getDb()) return;
    const hashes = [...new Set([...sseClients.values()].map(meta => meta.tokenHash))];
    try {
      const rows = await db.all(
        `SELECT s.token_hash FROM user_sessions s INNER JOIN users u ON u.id = s.user_id
         WHERE s.token_hash IN (${hashes.map(() => '?').join(',')}) AND s.expires_at > datetime('now') AND u.is_active = 1`,
        hashes
      );
      const valid = new Set(rows.map(row => row.token_hash));
      for (const tokenHash of hashes) if (!valid.has(tokenHash)) closeEventStreams({ tokenHash });
    } catch (err) {
      console.warn('Event stream session check skipped:', err.message);
    }
  }

  const keepAlive = setInterval(() => {
    for (const clientRes of sseClients.keys()) {
      try {
        clientRes.write(': ping\n\n');
      } catch (_err) {
        sseClients.delete(clientRes);
      }
    }
    revalidateEventStreams();
  }, keepAliveMs);
  keepAlive.unref();

  function stop() { clearInterval(keepAlive); }

  return { sseClients, broadcastEvent, subscribeEvents, closeEventStreams, revalidateEventStreams, setStrictProviderPrivacy, stop };
}

module.exports = { createEventBus };
