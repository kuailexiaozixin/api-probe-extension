chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---- 兜底注入 content.js（MAIN 世界桩）----
// 缺陷A 根因：自动 content_scripts 只在「全量导航（document_start）」时注入；
// CDP attach 到的「已打开标签」或先于扩展 SW 启动的页不会自动跑桩，导致录不到 API 流量。
// 这里对「已打开标签」+「后续标签 complete」做幂等兜底注入。
// 幂等哨兵：MAIN 世界顶层 const xhrMap（content.js 桩装好后存在）。
async function apiProbeEnsureContentStub(tabId, reInject) {
  if (tabId == null) return;
  try {
    const url = (await chrome.tabs.get(tabId)).url || '';
    // 只补 http/https（扩展 host_permissions 范围）；跳过 chrome/devtools/扩展页
    if (!/^https?:/i.test(url)) return;
    // 幂等哨兵：桩装好后 MAIN 世界顶层 var xhrMap 存在。
    // reInject=true（开录制时）则跳过哨兵、直接重注入 content.js，
    // 让桩顶部「自读 storage.session 同步初始 recording + 监听 onChanged」跑一遍——
    // 因为已打开标签此前没装桩、storage.session 里已录的开关不会主动推给这个标签。
    let needsInject = !!reInject;
    if (!needsInject) {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tabId },
        world: 'MAIN',
        func: function () { try { return typeof xhrMap !== 'undefined'; } catch (e) { return false; } }
      });
      needsInject = !!(r && r[0] && r[0].result === false);
    }
    if (needsInject) {
      await chrome.scripting.executeScript({
        target: { tabId: tabId },
        world: 'MAIN',
        files: ['content.js']
      });
    }
  } catch (e) {
    // 标签已关 / 无权限 / SW 重启窗口期，静默（下次 complete 会再补）
  }
}
async function apiProbeBackfillAllTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.id != null) await apiProbeEnsureContentStub(t.id);
    }
  } catch (e) {}
}
chrome.runtime.onInstalled.addListener(function () { apiProbeBackfillAllTabs(); });
chrome.runtime.onStartup.addListener(function () { apiProbeBackfillAllTabs(); });
chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (changeInfo.status === 'complete') apiProbeEnsureContentStub(tabId);
});

// Handle ALL messages in one listener
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ---- API Probe messages ----
  if (msg.type && msg.type.startsWith('API_PROBE_') && msg.type !== 'API_PROBE_SET_RECORDING' && msg.type !== 'API_PROBE_GET_RECORDING' && msg.type !== 'API_PROBE_CLEAR' && msg.type !== 'API_PROBE_GET_TABS' && msg.type !== 'API_PROBE_PROXY_FETCH') {
    if (msg.data && sender.tab) {
      msg.data.tabId = sender.tab.id;
      msg.data.pageUrl = sender.tab.url || '';
    }
    chrome.runtime.sendMessage(msg).catch(() => {});
    return false;
  }
  if (msg.type === 'API_PROBE_GET_TABS') {
    chrome.tabs.query({ currentWindow: true }, (tabs) => {
      const list = tabs.map(t => ({ id: t.id, title: t.title || t.url, url: t.url }));
      chrome.runtime.sendMessage({ type: 'API_PROBE_TABS_LIST', tabs: list }).catch(() => {});
    });
    return false;
  }
  if (msg.type === 'API_PROBE_SET_RECORDING') {
    const { recording } = msg;
    chrome.storage.session.set({ apiProbeRecording: recording }).catch(function() {});
    chrome.tabs.query({ currentWindow: true }, function(tabs) {
      for (var i = 0; i < tabs.length; i++) {
        chrome.tabs.sendMessage(tabs[i].id, { type: 'API_PROBE_SET_RECORDING', recording: recording }).catch(function() {});
      }
    });
    chrome.runtime.sendMessage({ type: 'API_PROBE_RECORDING_CHANGED', recording: recording }).catch(() => {});
    // 兜底：对每个 http/https 标签强制重注入 content.js（reInject=true），
    // 让桩顶部的 bridge 监听装好（已打开标签此前没装，开录制时补上）
    chrome.tabs.query({}, function (tabs) {
      for (var ti = 0; ti < tabs.length; ti++) {
        if (tabs[ti].id != null) apiProbeEnsureContentStub(tabs[ti].id, true);
      }
    });
    // 给已装桩的已打开标签补推一次当前录制开关（它们装桩早于开录制，没跟上初始值）
    chrome.tabs.query({}, function (tabs) {
      for (var tj = 0; tj < tabs.length; tj++) {
        chrome.tabs.sendMessage(tabs[tj].id, { type: 'API_PROBE_SET_RECORDING', recording: recording }).catch(function () {});
      }
    });
    return false;
  }
  if (msg.type === 'API_PROBE_CLEAR') {
    const { tabId } = msg;
    chrome.tabs.sendMessage(tabId, { type: 'API_PROBE_CLEAR' }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'API_PROBE_CLEARED', tabId }).catch(() => {});
    return false;
  }
  if (msg.type === 'API_PROBE_GET_RECORDING') {
    chrome.storage.session.get('apiProbeRecording', function(r) {
      var recording = r && r.apiProbeRecording ? true : false;
      chrome.tabs.sendMessage(sender.tab ? sender.tab.id : msg.tabId, {
        type: 'API_PROBE_SET_RECORDING',
        recording: recording
      }).catch(function() {});
    });
    return false;
  }
  if (msg.type === 'API_PROBE_SET_EXTRACT_FIELDS') {
    // sidepanel -> background -> 对应 tab 的 content script（按 reqId，用后即删）
    var targetTab = msg.tabId != null ? msg.tabId : (sender.tab ? sender.tab.id : null);
    if (targetTab != null) {
      chrome.tabs.sendMessage(targetTab, {
        type: 'API_PROBE_SET_EXTRACT_FIELDS',
        requestId: msg.requestId,
        fields: msg.fields || []
      }).catch(function() {});
    }
    return false;
  }
  if (msg.type === 'API_PROBE_PROXY_FETCH') {
    var proxyReq = {
      method: msg.options.method || 'GET',
      url: msg.url,
      requestHeaders: msg.options.headers || {},
      requestBody: msg.options.body || null
    };
    var proxyId = msg._proxyId || '';
    sendRequest(proxyReq).then(function(resp) {
      resp._proxyId = proxyId;
      resp.type = 'API_PROBE_PROXY_RESULT';
      chrome.runtime.sendMessage(resp).catch(() => {});
    }).catch(function(err) {
      chrome.runtime.sendMessage({
        type: 'API_PROBE_PROXY_RESULT',
        _proxyId: proxyId,
        status: 0,
        error: err.message,
        body: null,
        headers: {},
        duration: 0
      }).catch(() => {});
    });
    return false;
  }

});

async function sendRequest(req) {
  var startTime = Date.now();
  try {
    var headers = {};
    if (req.requestHeaders) {
      for (var k in req.requestHeaders) {
        var lk = k.toLowerCase();
        if (lk === 'host' || lk === 'origin' || lk === 'referer' || lk === 'referrer') continue;
        headers[k] = String(req.requestHeaders[k]);
      }
    }
    var opts = { method: req.method, headers: headers };
    if (req.requestBody && req.method !== 'GET' && req.method !== 'HEAD') {
      var body = req.requestBody;
      if (typeof body === 'object') body = JSON.stringify(body);
      opts.body = body;
    }
    var resp = await fetch(req.url, opts);
    var duration = Date.now() - startTime;
    var responseBody = null;
    var ct = resp.headers.get('content-type') || '';
    try {
      responseBody = await resp.text();
      if (responseBody && responseBody.length > 50000) responseBody = responseBody.slice(0, 50000);
    } catch(e) { responseBody = '(unreadable)'; }
    var respHeaders = {};
    resp.headers.forEach(function(v, k) { respHeaders[k] = v; });
    return { status: resp.status, statusText: resp.statusText, duration: duration, headers: respHeaders, contentType: ct, body: responseBody, error: null };
  } catch(err) {
    return { status: 0, duration: Date.now() - startTime, error: err.message, body: null, headers: {} };
  }
}


