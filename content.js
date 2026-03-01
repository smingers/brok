// Brok - Content script for X.com
// Scans tweets for @grok replies and automates blocking those users.

let blockingState = {
  isRunning: false,
  cancelled: false,
  total: 0,
  current: 0,
  blocked: 0,
  skipped: 0,
  errors: []
};

function stopBlocking() {
  if (!blockingState.isRunning) return;
  blockingState.cancelled = true;
}

// --- Utilities ---

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Sleep for baseMs ± jitterMs (random in [baseMs - jitterMs, baseMs + jitterMs])
function sleepWithJitter(baseMs, jitterMs) {
  const ms = Math.max(0, baseMs + (Math.random() * 2 - 1) * jitterMs);
  return sleep(Math.round(ms));
}

function waitForElement(selector, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(selector);
    if (existing) {
      resolve(existing);
      return;
    }

    const observer = new MutationObserver(() => {
      const el = document.querySelector(selector);
      if (el) {
        observer.disconnect();
        resolve(el);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Timeout waiting for ${selector}`));
    }, timeout);
  });
}

function waitForMenuItemWithText(textPattern, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const check = () => {
      const items = document.querySelectorAll('[role="menuitem"]');
      for (const item of items) {
        if (item.textContent.includes(textPattern)) {
          return item;
        }
      }
      return null;
    };

    const existing = check();
    if (existing) {
      resolve(existing);
      return;
    }

    const observer = new MutationObserver(() => {
      const found = check();
      if (found) {
        observer.disconnect();
        resolve(found);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Timeout waiting for menu item: ${textPattern}`));
    }, timeout);
  });
}

// --- Tweet Scanning ---

function extractUsername(tweetArticle) {
  // Strategy 1: Look in User-Names div for any element with @ text
  const userNamesDiv = tweetArticle.querySelector('[data-testid="User-Names"]');
  if (userNamesDiv) {
    // Try links with role="link"
    const roleLinks = userNamesDiv.querySelectorAll('a[role="link"]');
    for (const link of roleLinks) {
      const text = link.textContent.trim();
      if (text.startsWith('@')) {
        return text.slice(1);
      }
    }

    // Try ALL links in the user-names area
    const allLinks = userNamesDiv.querySelectorAll('a');
    for (const link of allLinks) {
      const text = link.textContent.trim();
      if (text.startsWith('@')) {
        return text.slice(1);
      }
    }

    // Try parsing href from any link (format: /<username>)
    for (const link of allLinks) {
      const href = link.getAttribute('href');
      if (href && /^\/[A-Za-z0-9_]+$/.test(href)) {
        return href.slice(1);
      }
    }

    // Try finding @ in any span/text within User-Names
    const allText = userNamesDiv.textContent;
    const handleMatch = allText.match(/@([A-Za-z0-9_]+)/);
    if (handleMatch) {
      return handleMatch[1];
    }
  }

  // Strategy 2: Look for a permalink-like link in the tweet header area
  // X.com tweets have a link to /<username>/status/<id>
  const statusLinks = tweetArticle.querySelectorAll('a[href*="/status/"]');
  for (const link of statusLinks) {
    const href = link.getAttribute('href');
    const match = href.match(/^\/([A-Za-z0-9_]+)\/status\//);
    if (match) {
      return match[1];
    }
  }

  console.log('[Brok] extractUsername failed. User-Names div found:', !!userNamesDiv,
    'User-Names HTML:', userNamesDiv?.innerHTML?.substring(0, 200));

  return null;
}

function getTweetText(tweet) {
  // Try the standard tweetText testid first
  const tweetTextEl = tweet.querySelector('[data-testid="tweetText"]');
  if (tweetTextEl) {
    return tweetTextEl.textContent.trim();
  }

  // Fallback: look for the main text content div within the tweet
  // X.com sometimes uses different structures
  const langDiv = tweet.querySelector('[lang]');
  if (langDiv) {
    return langDiv.textContent.trim();
  }

  return '';
}

function tweetMentionsGrok(text) {
  // Check if the tweet body contains @grok anywhere (case-insensitive)
  // This only checks [data-testid="tweetText"] which is the tweet body,
  // NOT the "Replying to @grok" indicator (that's a separate DOM element)
  const normalized = text.replace(/[\u200B-\u200D\uFEFF]/g, '');
  return /@grok\b/i.test(normalized);
}

function scanForGrokReplies() {
  // Try multiple selectors for finding tweets
  let tweets = document.querySelectorAll('article[data-testid="tweet"]');

  // Fallback: try just 'article' elements within the timeline
  if (tweets.length === 0) {
    tweets = document.querySelectorAll('[data-testid="cellInnerDiv"] article');
  }

  // Another fallback: any article on the page
  if (tweets.length === 0) {
    tweets = document.querySelectorAll('article');
  }

  console.log(`[Brok] Found ${tweets.length} tweet articles on page`);

  const grokTweets = [];

  for (const tweet of tweets) {
    const text = getTweetText(tweet);

    if (!text) {
      console.log('[Brok] Tweet with no text found, skipping');
      continue;
    }

    console.log(`[Brok] Tweet text: "${text.substring(0, 80)}..."`);

    if (tweetMentionsGrok(text)) {
      const username = extractUsername(tweet);
      console.log(`[Brok] @grok reply found! Username: ${username}`);
      if (username) {
        grokTweets.push({ tweet, username });
      }
    }
  }

  // Deduplicate by username
  const seen = new Set();
  return grokTweets.filter(({ username }) => {
    if (seen.has(username)) return false;
    seen.add(username);
    return true;
  });
}

// --- Block Automation ---

async function dismissOpenMenus() {
  document.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    bubbles: true
  }));
  await sleep(300);

  // If a dialog is still visible, try Escape again
  const dialog = document.querySelector('[role="dialog"]');
  if (dialog) {
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true
    }));
    await sleep(300);
  }
}

async function blockUser(tweetArticle, username) {
  // Step 1: Click the "..." (caret) menu on this tweet
  const caretBtn = tweetArticle.querySelector('[data-testid="caret"]');
  if (!caretBtn) {
    throw new Error(`No menu button found for @${username}`);
  }
  caretBtn.click();

  // Step 2: Wait for dropdown, find and click "Block @username"
  const blockItem = await waitForMenuItemWithText(`Block @${username}`, 3000);
  blockItem.click();

  // Step 3: Wait for confirmation dialog, click confirm
  const confirmBtn = await waitForElement(
    '[data-testid="confirmationSheetConfirm"]',
    3000
  );
  confirmBtn.click();

  // Let the block action settle (with jitter)
  await sleepWithJitter(500, 200);
}

// --- Orchestration ---

function sendMessage(msg) {
  try {
    chrome.runtime.sendMessage(msg);
  } catch (e) {
    // Popup may be closed — that's fine, we continue blocking
  }
}

async function startBlocking() {
  if (blockingState.isRunning) return;

  blockingState = {
    isRunning: true,
    cancelled: false,
    total: 0,
    current: 0,
    blocked: 0,
    skipped: 0,
    errors: []
  };
  updateButtons();

  // Scan
  const grokReplies = scanForGrokReplies();
  blockingState.total = grokReplies.length;

  sendMessage({
    type: 'SCAN_RESULT',
    count: grokReplies.length,
    debug: {
      totalArticles: document.querySelectorAll('article').length,
      tweetsWithTestId: document.querySelectorAll('article[data-testid="tweet"]').length,
      tweetTexts: document.querySelectorAll('[data-testid="tweetText"]').length
    }
  });

  if (grokReplies.length === 0) {
    blockingState.isRunning = false;
    updateFloatingButton();
    shakeFloatingButton();
    return;
  }

  // Block each user sequentially
  for (let i = 0; i < grokReplies.length; i++) {
    if (blockingState.cancelled) break;

    const { tweet, username } = grokReplies[i];
    blockingState.current = i + 1;

    sendMessage({
      type: 'BLOCK_PROGRESS',
      current: i + 1,
      total: grokReplies.length,
      username
    });

    try {
      await blockUser(tweet, username);
      blockingState.blocked++;
    } catch (err) {
      console.error(`Brok: Failed to block @${username}:`, err.message);
      blockingState.skipped++;
      blockingState.errors.push({ username, error: err.message });
      await dismissOpenMenus();
    }

    // Delay between blocks (with jitter so timing isn't perfectly regular)
    if (i < grokReplies.length - 1) {
      await sleepWithJitter(1000, 400);
    }
  }

  // Done
  blockingState.isRunning = false;
  blockingState.cancelled = false;
  updateButtons();
  sendMessage({
    type: 'BLOCK_COMPLETE',
    blocked: blockingState.blocked,
    skipped: blockingState.skipped,
    errors: blockingState.errors
  });
}

// --- Nuke: block all reply authors ---

function scanAllReplies() {
  const tweets = document.querySelectorAll('article[data-testid="tweet"]');
  if (tweets.length === 0) return [];

  // On a status page, the first tweet is the OP — skip it
  const isStatusPage = /\/status\//.test(window.location.pathname);
  const replyTweets = isStatusPage ? Array.from(tweets).slice(1) : Array.from(tweets);

  // Also figure out the OP username to exclude
  let opUsername = null;
  if (isStatusPage) {
    const pathMatch = window.location.pathname.match(/^\/([A-Za-z0-9_]+)\/status\//);
    if (pathMatch) opUsername = pathMatch[1].toLowerCase();
  }

  const results = [];
  const seen = new Set();
  if (opUsername) seen.add(opUsername);

  for (const tweet of replyTweets) {
    const username = extractUsername(tweet);
    if (!username) continue;
    const lower = username.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    results.push({ tweet, username });
  }

  return results;
}

async function startNukeBlocking() {
  if (blockingState.isRunning) return;

  blockingState = {
    isRunning: true,
    cancelled: false,
    total: 0,
    current: 0,
    blocked: 0,
    skipped: 0,
    errors: []
  };
  updateButtons();

  const replies = scanAllReplies();
  blockingState.total = replies.length;
  console.log(`[Brok] Nuke: found ${replies.length} reply authors to block`);

  sendMessage({ type: 'SCAN_RESULT', count: replies.length });

  if (replies.length === 0) {
    blockingState.isRunning = false;
    updateButtons();
    shakeButton();
    return;
  }

  for (let i = 0; i < replies.length; i++) {
    if (blockingState.cancelled) break;

    const { tweet, username } = replies[i];
    blockingState.current = i + 1;
    updateButtons();

    sendMessage({
      type: 'BLOCK_PROGRESS',
      current: i + 1,
      total: replies.length,
      username
    });

    try {
      await blockUser(tweet, username);
      blockingState.blocked++;
    } catch (err) {
      console.error(`Brok: Failed to block @${username}:`, err.message);
      blockingState.skipped++;
      blockingState.errors.push({ username, error: err.message });
      await dismissOpenMenus();
    }

    if (i < replies.length - 1) {
      await sleepWithJitter(1000, 400);
    }
  }

  blockingState.isRunning = false;
  blockingState.cancelled = false;
  updateButtons();
  sendMessage({
    type: 'BLOCK_COMPLETE',
    blocked: blockingState.blocked,
    skipped: blockingState.skipped,
    errors: blockingState.errors
  });
}

// --- Floating Buttons ---

const BTN_STYLE_BASE = {
  position: 'fixed',
  bottom: '12px',
  zIndex: '999999',
  border: '2px solid rgba(255,255,255,0.85)',
  background: 'rgba(0,0,0,0.85)',
  color: 'white',
  fontWeight: '700',
  cursor: 'pointer',
  boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
  transition: 'transform 0.15s, opacity 0.15s',
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  textAlign: 'center',
  padding: '0',
  lineHeight: '1'
};

function updateButtons() {
  const brokBtn = document.getElementById('brok-fab');
  const nukeBtn = document.getElementById('brok-nuke');

  if (brokBtn) {
    if (blockingState.isRunning) {
      brokBtn.textContent = `${blockingState.current}/${blockingState.total}`;
      brokBtn.style.opacity = '0.7';
    } else {
      brokBtn.textContent = 'brok';
      brokBtn.style.opacity = '1';
    }
  }

  if (nukeBtn) {
    nukeBtn.style.opacity = blockingState.isRunning ? '0.7' : '1';
  }
}

function shakeButton() {
  const group = document.getElementById('brok-group');
  if (!group) return;
  group.style.animation = 'brok-shake 0.4s ease';
  group.addEventListener('animationend', () => {
    group.style.animation = '';
  }, { once: true });
}

// Keep old name working for startBlocking's call
function updateFloatingButton() { updateButtons(); }
function shakeFloatingButton() { shakeButton(); }

function injectFloatingButtons() {
  if (document.getElementById('brok-group')) return;

  // Container pill
  const group = document.createElement('div');
  group.id = 'brok-group';
  Object.assign(group.style, {
    position: 'fixed',
    bottom: '12px',
    left: '12px',
    zIndex: '999999',
    display: 'flex',
    alignItems: 'stretch',
    height: '32px',
    borderRadius: '8px',
    border: '2px solid rgba(255,255,255,0.85)',
    background: 'rgba(0,0,0,0.85)',
    boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
    overflow: 'hidden',
    transition: 'transform 0.15s',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  });

  const btnBase = {
    border: 'none',
    background: 'transparent',
    color: 'white',
    fontWeight: '700',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0',
    lineHeight: '1',
    transition: 'background 0.12s'
  };

  // "brok" button (left side)
  const brokBtn = document.createElement('button');
  brokBtn.id = 'brok-fab';
  brokBtn.textContent = 'brok';
  Object.assign(brokBtn.style, btnBase, {
    fontSize: '12px',
    padding: '0 12px'
  });

  brokBtn.addEventListener('mouseenter', () => {
    if (!blockingState.isRunning) brokBtn.style.background = 'rgba(255,255,255,0.1)';
  });
  brokBtn.addEventListener('mouseleave', () => {
    brokBtn.style.background = 'transparent';
  });
  brokBtn.addEventListener('click', () => {
    if (blockingState.isRunning) { stopBlocking(); return; }
    startBlocking();
  });

  // Divider
  const divider = document.createElement('div');
  Object.assign(divider.style, {
    width: '1px',
    background: 'rgba(255,255,255,0.3)',
    alignSelf: 'stretch'
  });

  // Nuke button (right side)
  const nukeBtn = document.createElement('button');
  nukeBtn.id = 'brok-nuke';
  nukeBtn.textContent = '\u2622\uFE0F';
  Object.assign(nukeBtn.style, btnBase, {
    fontSize: '13px',
    width: '36px'
  });

  nukeBtn.addEventListener('mouseenter', () => {
    if (!blockingState.isRunning) nukeBtn.style.background = 'rgba(255,255,255,0.1)';
  });
  nukeBtn.addEventListener('mouseleave', () => {
    nukeBtn.style.background = 'transparent';
  });
  nukeBtn.addEventListener('click', () => {
    if (blockingState.isRunning) { stopBlocking(); return; }
    startNukeBlocking();
  });

  group.appendChild(brokBtn);
  group.appendChild(divider);
  group.appendChild(nukeBtn);
  document.body.appendChild(group);
}

// Inject shake animation keyframes
const style = document.createElement('style');
style.textContent = `
  @keyframes brok-shake {
    0%, 100% { transform: translateX(0); }
    20% { transform: translateX(-6px); }
    40% { transform: translateX(6px); }
    60% { transform: translateX(-4px); }
    80% { transform: translateX(4px); }
  }
`;
document.head.appendChild(style);

injectFloatingButtons();

// Keep the buttons updated during blocking
const origSendMessage = sendMessage;
sendMessage = function(msg) {
  origSendMessage(msg);
  updateButtons();
};

// --- Message Listener ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'START_BLOCKING') {
    startBlocking();
    sendResponse({ ok: true });
  }

  if (message.action === 'GET_STATUS') {
    sendResponse({ ...blockingState });
  }

  return true; // keep message channel open for async response
});
