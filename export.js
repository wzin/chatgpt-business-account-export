(async function ChatGPTExport() {
  'use strict';

  const CONFIG = {
    BASE_URL: 'https://chatgpt.com/backend-api',
    SESSION_URL: 'https://chatgpt.com/api/auth/session',
    PAGE_SIZE: 50,
    DELAY_BETWEEN_FETCHES: 12000,
    DELAY_BETWEEN_PAGES: 5000,
    MAX_RETRIES: 1000,
    INITIAL_BACKOFF: 30000,
    MAX_BACKOFF: 10 * 60 * 1000,
    PAUSE_EVERY: 40,
    PAUSE_FOR: 3 * 60 * 1000,
    CHUNK_SIZE: 100,
    DB_NAME: 'chatgpt_export_db',
    DB_VERSION: 1,
    STORE_NAME: 'progress',
    STATE_KEY: 'state',
  };

  localStorage.removeItem('chatgpt_export_progress_v1');
  localStorage.removeItem('chatgpt_export_progress_v2');
  localStorage.removeItem('chatgpt_export_progress_v3_chunked');

  function log(msg) {
    console.log(`[ChatGPT Export] ${msg}`);
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function jitter(ms) {
    return Math.round(ms * (0.8 + Math.random() * 0.4));
  }

  function parseRetryAfter(value) {
    if (!value) return null;
    const seconds = Number(value);
    if (!Number.isNaN(seconds)) return seconds * 1000;
    const dateMs = Date.parse(value);
    if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
    return null;
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(CONFIG.DB_NAME, CONFIG.DB_VERSION);

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CONFIG.STORE_NAME)) {
          db.createObjectStore(CONFIG.STORE_NAME);
        }
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveProgress(state) {
    const db = await openDb();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(CONFIG.STORE_NAME, 'readwrite');
      const store = tx.objectStore(CONFIG.STORE_NAME);

      store.put(
        {
          ...state,
          saved_at: new Date().toISOString(),
        },
        CONFIG.STATE_KEY
      );

      tx.oncomplete = () => {
        db.close();
        resolve();
      };

      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  }

  async function loadProgress() {
    const db = await openDb();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(CONFIG.STORE_NAME, 'readonly');
      const store = tx.objectStore(CONFIG.STORE_NAME);
      const req = store.get(CONFIG.STATE_KEY);

      req.onsuccess = () => {
        db.close();
        resolve(req.result || null);
      };

      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  }

  async function clearProgress() {
    const db = await openDb();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(CONFIG.STORE_NAME, 'readwrite');
      tx.objectStore(CONFIG.STORE_NAME).delete(CONFIG.STATE_KEY);

      tx.oncomplete = () => {
        db.close();
        resolve();
      };

      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');

    a.href = url;
    a.download = filename;

    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    URL.revokeObjectURL(url);
  }

  function downloadJson(obj, filename) {
    const jsonStr = JSON.stringify(obj, null, 2);
    triggerDownload(new Blob([jsonStr], { type: 'application/json' }), filename);
    return jsonStr.length;
  }

  async function getAccessToken() {
    const resp = await fetch(CONFIG.SESSION_URL, {
      credentials: 'include',
      cache: 'no-store',
    });

    if (!resp.ok) throw new Error('Failed to get session. Are you logged in?');

    const data = await resp.json();
    if (!data.accessToken) throw new Error('No access token in session response.');

    return data.accessToken;
  }

  function getWorkspaceAccountId() {
    const cookie = document.cookie
      .split(';')
      .find(c => c.trim().startsWith('_account='));

    return cookie ? decodeURIComponent(cookie.split('=')[1].trim()) : null;
  }

  function buildHeaders(token, accountId) {
    const headers = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    };

    if (accountId) headers['Chatgpt-Account-Id'] = accountId;

    return headers;
  }

  async function fetchWithRetry(url, headers) {
    let delay = CONFIG.INITIAL_BACKOFF;

    for (let i = 0; i < CONFIG.MAX_RETRIES; i++) {
      const resp = await fetch(url, {
        headers,
        credentials: 'include',
        cache: 'no-store',
      });

      if (resp.ok) return resp;

      if (resp.status === 429) {
        const retryAfterMs = parseRetryAfter(resp.headers.get('retry-after'));
        const waitMs = jitter(retryAfterMs || delay);

        log(
          'Rate limited. Waiting ' +
            Math.round(waitMs / 1000) +
            's (retry ' +
            (i + 1) +
            '/' +
            CONFIG.MAX_RETRIES +
            ')'
        );

        await sleep(waitMs);
        delay = Math.min(delay * 1.8, CONFIG.MAX_BACKOFF);
        continue;
      }

      if (resp.status >= 500 || resp.status === 408) {
        const waitMs = jitter(delay);
        log('HTTP ' + resp.status + '. Waiting ' + Math.round(waitMs / 1000) + 's');
        await sleep(waitMs);
        delay = Math.min(delay * 1.8, CONFIG.MAX_BACKOFF);
        continue;
      }

      throw new Error('HTTP ' + resp.status + ': ' + resp.statusText);
    }

    throw new Error('Failed after retries: ' + url);
  }

  function extractAttachments(fullData, conv, fileAttachments) {
    if (!fullData.mapping) return;

    for (const key of Object.keys(fullData.mapping)) {
      const node = fullData.mapping[key];
      const message = node && node.message;
      if (!message) continue;

      const metadataAttachments = message.metadata && message.metadata.attachments;

      if (Array.isArray(metadataAttachments)) {
        for (const att of metadataAttachments) {
          if (att.id && !fileAttachments[att.id]) {
            fileAttachments[att.id] = {
              name: att.name || att.id,
              conversationId: conv.id,
              conversationTitle: conv.title,
            };
          }
        }
      }

      const parts = message.content && message.content.parts;

      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (part && typeof part === 'object' && part.asset_pointer) {
            const ptr = part.asset_pointer;

            if (typeof ptr === 'string' && ptr.startsWith('file-service://')) {
              const fid = ptr.replace('file-service://', '');

              if (!fileAttachments[fid]) {
                fileAttachments[fid] = {
                  name: fid,
                  conversationId: conv.id,
                  conversationTitle: conv.title,
                };
              }
            }
          }
        }
      }
    }
  }

  async function fetchConversationList(headers) {
    const all = [];
    const seen = new Set();

    async function fetchList(isArchived) {
      let offset = 0;

      while (true) {
        const url =
          CONFIG.BASE_URL +
          '/conversations?offset=' +
          offset +
          '&limit=' +
          CONFIG.PAGE_SIZE +
          (isArchived ? '&is_archived=true' : '');

        const resp = await fetchWithRetry(url, headers);
        const data = await resp.json();
        const items = data.items || [];

        for (const item of items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            all.push(item);
          }
        }

        log(
          (isArchived ? 'Archived listed. ' : 'Listed. ') +
            all.length +
            ' total conversations...'
        );

        if (items.length < CONFIG.PAGE_SIZE) break;

        offset += CONFIG.PAGE_SIZE;
        await sleep(jitter(CONFIG.DELAY_BETWEEN_PAGES));
      }
    }

    await fetchList(false);
    await fetchList(true);

    return all;
  }

  function downloadChunk(chunkConversations, meta) {
    if (chunkConversations.length === 0) return;

    const chunkNo = Math.ceil(meta.doneCount / CONFIG.CHUNK_SIZE);

    const chunkData = {
      export_time: new Date().toISOString(),
      source: 'chatgpt-export-indexeddb-chunked',
      workspace_account_id: meta.accountId || null,
      chunk_number: chunkNo,
      chunk_size: chunkConversations.length,
      done_count_at_export: meta.doneCount,
      listed_conversation_count: meta.totalCount,
      conversations: chunkConversations,
    };

    const filename =
      'chatgpt-export-chunk-' +
      String(chunkNo).padStart(4, '0') +
      '.json';

    const sizeBytes = downloadJson(chunkData, filename);

    log(
      'Downloaded ' +
        filename +
        ' (' +
        Math.round(sizeBytes / 1024 / 1024) +
        ' MB)'
    );
  }

  log('Starting export...');

  const token = await getAccessToken();
  const accountId = getWorkspaceAccountId();
  const headers = buildHeaders(token, accountId);

  log('Authenticated.' + (accountId ? ' Workspace: ' + accountId : ' Personal account.'));

  let progress = await loadProgress();

  let allConversations;
  let fileAttachments;
  let errors;
  let doneIds;
  let failedIds;
  let currentChunk = [];

  if (progress && Array.isArray(progress.allConversations)) {
    log('Found saved progress from ' + progress.saved_at);

    allConversations = progress.allConversations;
    fileAttachments = progress.fileAttachments || {};
    errors = progress.errors || [];
    doneIds = new Set(progress.doneIds || []);
    failedIds = new Set(progress.failedIds || []);

    log('Resuming. Already done: ' + doneIds.size + '/' + allConversations.length);
  } else {
    log('Fetching conversation list...');

    allConversations = await fetchConversationList(headers);
    fileAttachments = {};
    errors = [];
    doneIds = new Set();
    failedIds = new Set();

    await saveProgress({
      allConversations,
      fileAttachments,
      errors,
      doneIds: Array.from(doneIds),
      failedIds: Array.from(failedIds),
      workspace_account_id: accountId || null,
    });

    log('Conversation list saved in IndexedDB. Total: ' + allConversations.length);
  }

  for (let i = 0; i < allConversations.length; i++) {
    const conv = allConversations[i];

    if (doneIds.has(conv.id)) continue;

    try {
      const resp = await fetchWithRetry(
        CONFIG.BASE_URL + '/conversation/' + conv.id,
        headers
      );

      const fullData = await resp.json();

      currentChunk.push({
        id: conv.id,
        title: conv.title,
        create_time: conv.create_time,
        update_time: conv.update_time,
        conversation: fullData,
      });

      extractAttachments(fullData, conv, fileAttachments);

      doneIds.add(conv.id);
      failedIds.delete(conv.id);

      await saveProgress({
        allConversations,
        fileAttachments,
        errors,
        doneIds: Array.from(doneIds),
        failedIds: Array.from(failedIds),
        workspace_account_id: accountId || null,
      });

      log('(' + doneIds.size + '/' + allConversations.length + ') ' + (conv.title || 'Untitled'));

      if (currentChunk.length >= CONFIG.CHUNK_SIZE) {
        downloadChunk(currentChunk, {
          accountId,
          doneCount: doneIds.size,
          totalCount: allConversations.length,
        });

        currentChunk = [];
      }
    } catch (err) {
      log('ERROR: ' + conv.id + ' - ' + err.message);

      failedIds.add(conv.id);

      errors.push({
        id: conv.id,
        title: conv.title,
        error: err.message,
        time: new Date().toISOString(),
      });

      await saveProgress({
        allConversations,
        fileAttachments,
        errors,
        doneIds: Array.from(doneIds),
        failedIds: Array.from(failedIds),
        workspace_account_id: accountId || null,
      });
    }

    await sleep(jitter(CONFIG.DELAY_BETWEEN_FETCHES));

    if (doneIds.size > 0 && doneIds.size % CONFIG.PAUSE_EVERY === 0) {
      log(
        'Cooling down for ' +
          Math.round(CONFIG.PAUSE_FOR / 1000) +
          's after ' +
          doneIds.size +
          ' conversations...'
      );

      await sleep(jitter(CONFIG.PAUSE_FOR));
    }
  }

  if (currentChunk.length > 0) {
    downloadChunk(currentChunk, {
      accountId,
      doneCount: doneIds.size,
      totalCount: allConversations.length,
    });
  }

  const manifest = {
    export_time: new Date().toISOString(),
    source: 'chatgpt-export-indexeddb-chunked',
    workspace_account_id: accountId || null,
    listed_conversation_count: allConversations.length,
    exported_conversation_count: doneIds.size,
    failed_conversation_count: failedIds.size,
    attachment_count: Object.keys(fileAttachments).length,
    chunk_size: CONFIG.CHUNK_SIZE,
    expected_chunk_count: Math.ceil(doneIds.size / CONFIG.CHUNK_SIZE),
    doneIds: Array.from(doneIds),
    failedIds: Array.from(failedIds),
    errors,
    attachments: fileAttachments,
  };

  downloadJson(manifest, 'chatgpt-export-manifest.json');

  log('Done.');
  log('Exported conversations: ' + doneIds.size + '/' + allConversations.length);
  log('Failed conversations: ' + failedIds.size);

  if (failedIds.size === 0) {
    await clearProgress();
    log('IndexedDB progress cleared after successful export.');
  } else {
    log('Progress kept. Rerun script to retry failed/missing conversations.');
  }

  return {
    listed: allConversations.length,
    exported: doneIds.size,
    failed: failedIds.size,
    attachments: Object.keys(fileAttachments).length,
  };
})();
