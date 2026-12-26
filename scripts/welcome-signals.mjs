// Only visible welcome-screen evidence can pass; frame names are not an input.
export function welcomeLoaded(s) {
  return !s.blocked && !s.question && s.visible &&
    ((s.courseTitle && ((s.kcLabel && s.slideStart) || s.startControl || s.startInstruction || s.welcome)) ||
     (s.kcLabel && s.startControl));
}

// This probe runs in a frame and returns flags, never page text or user data.
export function welcomeSignals(title) {
  const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  const shown = el => {
    if (!el || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const b = document.body;
  const text = b && shown(b) ? norm(b.innerText) : '';
  const controls = Array.from(document.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"]'))
    .filter(shown).map(el => norm(el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.value));
  const start = /^(?:start|begin|resume)(?: the| this)?(?: knowledge check| quiz| assessment| course| module)?(?: button)?$/;
  // Slide players can draw Start as SVG or plain text instead of a button.
  const slideStart = [...document.querySelectorAll('svg text,svg tspan,span,div,p')]
    .some(el => el.childElementCount === 0 && start.test(norm(el.textContent)) && shown(el) &&
      el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
  const denied = /access denied|not authorized|session (?:has )?expired|failed to load|unable to launch|something went wrong|browser (?:is )?not supported/;
  return { visible: !!text || controls.some(Boolean), courseTitle: text.includes(norm(title)), kcLabel: /\bknowledge check\b/.test(text),
    welcome: /\bwelcome\b/.test(text), slideStart, startControl: controls.some(x=>start.test(x)),
    startInstruction: /(?:select|click|press|choose) (?:the )?(?:start|begin)(?: button)? to (?:begin|start|continue)/.test(text),
    blocked: denied.test(text) || !!document.querySelector('input[type="password"]'),
    question: /\bquestion \d+ of \d+\b/.test(text),
    resumePrompt: /would you like to resume/.test(text), launchPrompt: controls.some(x=>/^(?:launch|open) (?:course|content)/.test(x)),
    loading: /\bloading\b/.test(text), hasCanvas: [...document.querySelectorAll('canvas')].some(shown) };
}
