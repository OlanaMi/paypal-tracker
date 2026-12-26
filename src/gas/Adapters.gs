/**
 * Thin Google Apps Script adapters for paypal-lm-gas.
 * Uses Gmail Advanced Service v1 (gmail.readonly) + UrlFetchApp + PropertiesService + LockService.
 */

var PROP_KEYS = {
  LM_TOKEN: "LM_TOKEN",
  GEMINI_API_KEY: "GEMINI_API_KEY",
  GEMINI_MODEL: "GEMINI_MODEL",
  LOOKBACK_DAYS: "LOOKBACK_DAYS",
  CATEGORY_HINTS: "CATEGORY_HINTS",
};

var MAX_PROP_BYTES = 9000;
var GMAIL_FETCH_CHUNK_SIZE = 25;

function utf8ByteLength_(value) {
  return Utilities.newBlob(String(value || ""), "text/plain").getBytes().length;
}

function maskSecret_(value) {
  var s = String(value || "").trim();
  if (!s) return "";
  if (s.length <= 6) return "••••••";
  return "••••" + s.slice(-4);
}

function loadSettings_() {
  var props = PropertiesService.getUserProperties();
  var rawDays = parseInt(props.getProperty(PROP_KEYS.LOOKBACK_DAYS) || "", 10);
  return {
    lmToken: props.getProperty(PROP_KEYS.LM_TOKEN) || "",
    geminiApiKey: props.getProperty(PROP_KEYS.GEMINI_API_KEY) || "",
    geminiModel: props.getProperty(PROP_KEYS.GEMINI_MODEL) || PaypalLmCore.DEFAULT_GEMINI_MODEL,
    lookbackDays: Number.isFinite(rawDays) && rawDays >= 1 ? rawDays : PaypalLmCore.DEFAULT_LOOKBACK_DAYS,
    categoryHints: props.getProperty(PROP_KEYS.CATEGORY_HINTS) || "",
  };
}

function getPublicSettings_() {
  var s = loadSettings_();
  return {
    hasLmToken: s.lmToken.trim().length > 0,
    lmTokenHint: maskSecret_(s.lmToken),
    hasGeminiApiKey: s.geminiApiKey.trim().length > 0,
    geminiApiKeyHint: maskSecret_(s.geminiApiKey),
    geminiModel: s.geminiModel,
    lookbackDays: s.lookbackDays,
    categoryHints: s.categoryHints,
  };
}

function saveSettings_(input) {
  var props = PropertiesService.getUserProperties();
  var updates = {};

  function setIfValid(key, value) {
    var str = String(value == null ? "" : value);
    if (utf8ByteLength_(str) >= MAX_PROP_BYTES) {
      throw new Error("Property " + key + " exceeds Apps Script 9 KB UTF-8 limit.");
    }
    updates[key] = str;
  }

  // Blank secret fields keep existing stored secret
  if (typeof input.lmToken === "string" && input.lmToken.trim()) {
    setIfValid(PROP_KEYS.LM_TOKEN, input.lmToken.trim());
  }
  if (typeof input.geminiApiKey === "string" && input.geminiApiKey.trim()) {
    setIfValid(PROP_KEYS.GEMINI_API_KEY, input.geminiApiKey.trim());
  }
  if (typeof input.geminiModel === "string" && input.geminiModel.trim()) {
    setIfValid(PROP_KEYS.GEMINI_MODEL, input.geminiModel.trim());
  }
  if (input.lookbackDays !== undefined && input.lookbackDays !== null && input.lookbackDays !== "") {
    var days = parseInt(String(input.lookbackDays), 10);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      throw new Error("lookbackDays must be an integer between 1 and 365.");
    }
    setIfValid(PROP_KEYS.LOOKBACK_DAYS, String(days));
  }
  if (typeof input.categoryHints === "string") {
    setIfValid(PROP_KEYS.CATEGORY_HINTS, input.categoryHints);
  }

  props.setProperties(updates, false);
  return getPublicSettings_();
}

function createHttpAdapter_() {
  return {
    fetch: function (req) {
      var method = (req.method || "GET").toLowerCase();
      var options = {
        method: method,
        headers: req.headers || {},
        muteHttpExceptions: true,
        followRedirects: true,
      };
      if (req.body !== undefined) {
        options.contentType = (req.headers && req.headers["Content-Type"]) || "application/json";
        options.payload = req.body;
      }
      var res = UrlFetchApp.fetch(req.url, options);
      return {
        status: res.getResponseCode(),
        bodyText: res.getContentText("UTF-8"),
      };
    },
  };
}

function listMessagesViaRest_(query, maxResults, pageToken) {
  var url =
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" +
    encodeURIComponent(query) +
    "&maxResults=" +
    encodeURIComponent(String(maxResults));
  if (pageToken) {
    url += "&pageToken=" + encodeURIComponent(pageToken);
  }
  var res = UrlFetchApp.fetch(url, {
    method: "get",
    headers: {
      Authorization: "Bearer " + ScriptApp.getOAuthToken(),
    },
    muteHttpExceptions: true,
  });
  var status = res.getResponseCode();
  var text = res.getContentText("UTF-8");
  if (status < 200 || status >= 300) {
    throw new Error("Gmail REST messages.list failed (HTTP " + status + "): " + text);
  }
  return JSON.parse(text);
}

function createGmailAdapter_() {
  return {
    listMessageIds: function (query, maxResults) {
      var ids = [];
      var pageToken;
      var capped = false;
      var useAdvanced = typeof Gmail !== "undefined" && Gmail && Gmail.Users && Gmail.Users.Messages;

      while (ids.length < maxResults) {
        var remaining = maxResults - ids.length;
        var pageLimit = Math.min(remaining, 100);
        var res;
        if (useAdvanced) {
          var params = {
            q: query,
            maxResults: pageLimit,
          };
          if (pageToken) {
            params.pageToken = pageToken;
          }
          res = Gmail.Users.Messages.list("me", params);
        } else {
          res = listMessagesViaRest_(query, pageLimit, pageToken);
        }
        var messages = res && res.messages ? res.messages : [];
        for (var i = 0; i < messages.length; i++) {
          if (messages[i] && messages[i].id) {
            ids.push(messages[i].id);
          }
        }
        if (res && res.nextPageToken) {
          if (ids.length >= maxResults) {
            capped = true;
            break;
          }
          pageToken = res.nextPageToken;
        } else {
          break;
        }
      }

      return { ids: ids, capped: capped };
    },

    getMessages: function (ids) {
      var out = [];
      if (!ids || ids.length === 0) return out;
      var oauthToken = ScriptApp.getOAuthToken();

      for (var start = 0; start < ids.length; start += GMAIL_FETCH_CHUNK_SIZE) {
        var chunk = ids.slice(start, start + GMAIL_FETCH_CHUNK_SIZE);
        var requests = chunk.map(function (id) {
          return {
            url:
              "https://gmail.googleapis.com/gmail/v1/users/me/messages/" +
              encodeURIComponent(id) +
              "?format=full",
            method: "get",
            headers: {
              Authorization: "Bearer " + oauthToken,
            },
            muteHttpExceptions: true,
          };
        });

        var responses = UrlFetchApp.fetchAll(requests);
        for (var j = 0; j < responses.length; j++) {
          var resp = responses[j];
          if (resp.getResponseCode() >= 200 && resp.getResponseCode() < 300) {
            out.push(JSON.parse(resp.getContentText("UTF-8")));
          } else {
            // Fallback to Gmail Advanced Service per message
            out.push(Gmail.Users.Messages.get("me", chunk[j], { format: "full" }));
          }
        }
      }

      return out;
    },
  };
}

function createLockAdapter_() {
  var lock = LockService.getUserLock();
  return {
    tryLock: function (timeoutMs) {
      return lock.tryLock(timeoutMs);
    },
    releaseLock: function () {
      try {
        lock.releaseLock();
      } catch (_err) {
        // Ignore release errors when lock was already released
      }
    },
  };
}

function createGasDeps_() {
  return {
    http: createHttpAdapter_(),
    gmail: createGmailAdapter_(),
    lock: createLockAdapter_(),
    now: function () {
      return new Date();
    },
    settings: loadSettings_(),
  };
}
