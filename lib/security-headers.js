'use strict';
// Baseline browser hardening. Pages may only be framed by the RIS origin itself
// (clickjacking protection for approve/delete actions). RIS_FRAME_ANCESTORS can
// widen this for a trusted embedding host, e.g. "'self' https://portal.example".

const FRAME_ANCESTORS_RE = /^[a-zA-Z0-9\s'.:/*-]+$/;

function parseFrameAncestors(value) {
  const frameAncestors = (value || "'self'").trim();
  if (!FRAME_ANCESTORS_RE.test(frameAncestors)) {
    throw new Error('RIS_FRAME_ANCESTORS must be a space-separated CSP source list (no ";" or ",").');
  }
  return frameAncestors;
}

function securityHeaders({ frameAncestors } = {}) {
  const ancestors = parseFrameAncestors(frameAncestors);
  return (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', `frame-ancestors ${ancestors}`);
    if (ancestors === "'self'") res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    else if (ancestors === "'none'") res.setHeader('X-Frame-Options', 'DENY');
    next();
  };
}

module.exports = { securityHeaders, parseFrameAncestors };
