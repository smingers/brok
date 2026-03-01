const blockBtn = document.getElementById('blockBtn');
const status = document.getElementById('status');
const progress = document.getElementById('progress');
const progressText = document.getElementById('progressText');
const results = document.getElementById('results');
const resultsText = document.getElementById('resultsText');

// Ensure content script is loaded, injecting it if needed
async function ensureContentScript(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { action: 'GET_STATUS' }, (response) => {
      if (chrome.runtime.lastError || !response) {
        // Content script not loaded — inject it
        chrome.scripting.executeScript(
          { target: { tabId }, files: ['content.js'] },
          () => {
            if (chrome.runtime.lastError) {
              resolve(false);
            } else {
              resolve(true);
            }
          }
        );
      } else {
        resolve(true);
      }
    });
  });
}

// On popup open, check if blocking is already in progress
async function checkStatus() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    chrome.tabs.sendMessage(tab.id, { action: 'GET_STATUS' }, (response) => {
      if (chrome.runtime.lastError || !response) return;
      if (response.isRunning) {
        blockBtn.disabled = true;
        status.textContent = 'Blocking in progress...';
        progress.hidden = false;
        progressText.textContent = `Blocking ${response.current} / ${response.total}...`;
      }
    });
  } catch (e) {
    // Content script not available on this page
  }
}

checkStatus();

blockBtn.addEventListener('click', async () => {
  blockBtn.disabled = true;
  status.textContent = 'Scanning for @grok replies...';
  progress.hidden = true;
  results.hidden = true;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    const ready = await ensureContentScript(tab.id);
    if (!ready) {
      status.textContent = 'Error: Make sure you are on x.com';
      blockBtn.disabled = false;
      return;
    }

    // Small delay to let a freshly-injected script initialize
    await new Promise(r => setTimeout(r, 100));

    chrome.tabs.sendMessage(tab.id, { action: 'START_BLOCKING' }, (response) => {
      if (chrome.runtime.lastError) {
        status.textContent = 'Error: Could not connect to page.';
        blockBtn.disabled = false;
      }
    });
  } catch (e) {
    status.textContent = 'Error: Could not connect to page.';
    blockBtn.disabled = false;
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'SCAN_RESULT') {
    if (message.count === 0) {
      const d = message.debug || {};
      status.textContent = `No @grok replies found. (articles: ${d.totalArticles}, tweets: ${d.tweetsWithTestId}, texts: ${d.tweetTexts})`;
      blockBtn.disabled = false;
    } else {
      status.textContent = `Found ${message.count} @grok reply user(s).`;
      progress.hidden = false;
      progressText.textContent = `Blocking 0 / ${message.count}...`;
    }
  }

  if (message.type === 'BLOCK_PROGRESS') {
    progressText.textContent = `Blocking ${message.current} / ${message.total}... (@${message.username})`;
  }

  if (message.type === 'BLOCK_COMPLETE') {
    progress.hidden = true;
    results.hidden = false;
    resultsText.textContent = `Blocked ${message.blocked} user(s). ${message.skipped} skipped.`;
    status.textContent = 'Done!';
    blockBtn.disabled = false;
  }

  if (message.type === 'BLOCK_ERROR') {
    status.textContent = `Error: ${message.error}`;
    blockBtn.disabled = false;
  }
});
