#include <ArduinoJson.h>
#include <Avatar.h>
#include <HTTPClient.h>
#include <M5Unified.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <time.h>

#include "mood_logic.h"
#if __has_include("phase2_config.h")
#include "phase2_config.h"
#define PHASE2_ENABLED 1
#else
#define PHASE2_ENABLED 0
#endif

// ============================================================
// GOOD / MOTTO Core2 - Stack-chan (Phase 1 mock / Phase 2 HTTPS)
//
// Offline mock by default. When local phase2_config.h exists,
// connects to Wi-Fi, syncs NTP clock, and polls
// GET /api/v1/places/{id}/counts every 5 minutes over HTTPS.
// ============================================================

using namespace m5avatar;

const size_t MOCK_CASE_COUNT = 5;

struct PlaceCounts {
  String placeId;
  int periodDays;
  uint32_t goodCount;
  uint32_t mottoCount;
  String updatedAt;
};

struct FetchResult {
  bool ok;
  PlaceCounts counts;
  String errorCode;
};

// Exact API-contract shape, with the five values required by Issue #1.
const char *const MOCK_JSON_CASES[MOCK_CASE_COUNT] = {
    R"json({"place_id":"laundry","period_days":7,"good_count":8,"motto_count":12,"updated_at":"2026-12-16T12:00:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":13,"motto_count":7,"updated_at":"2026-12-16T12:05:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":7,"motto_count":13,"updated_at":"2026-12-16T12:10:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":2,"motto_count":1,"updated_at":"2026-12-16T12:15:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":0,"motto_count":0,"updated_at":"2026-12-16T12:20:00Z"})json",
};

bool parseCountsJson(const String &json, const char *expectedPlace,
                     PlaceCounts &out, String &errorCode) {
  JsonDocument document;
  DeserializationError error = deserializeJson(document, json);
  if (error) {
    errorCode = "INVALID_JSON";
    return false;
  }

  if (!document["place_id"].is<const char *>() ||
      !document["period_days"].is<int>() ||
      !document["good_count"].is<int64_t>() ||
      !document["motto_count"].is<int64_t>() ||
      !document["updated_at"].is<const char *>()) {
    errorCode = "MISSING_FIELD";
    return false;
  }

  int periodDays = document["period_days"].as<int>();
  int64_t good = document["good_count"].as<int64_t>();
  int64_t motto = document["motto_count"].as<int64_t>();
  const char *placeId = document["place_id"].as<const char *>();
  const char *updatedAt = document["updated_at"].as<const char *>();

  if (periodDays <= 0 || good < 0 || motto < 0 ||
      good > UINT32_MAX || motto > UINT32_MAX ||
      String(placeId) != expectedPlace || String(updatedAt).length() == 0) {
    errorCode = "INVALID_VALUE";
    return false;
  }

  out.placeId = placeId;
  out.periodDays = periodDays;
  out.goodCount = (uint32_t)good;
  out.mottoCount = (uint32_t)motto;
  out.updatedAt = updatedAt;
  errorCode = "";
  return true;
}

class CountsProvider {
 public:
  virtual FetchResult fetch() = 0;
  virtual const char *name() const = 0;
  virtual ~CountsProvider() = default;
};

class MockCountsProvider : public CountsProvider {
 public:
  FetchResult fetch() override {
    FetchResult result;
    result.ok = parseCountsJson(MOCK_JSON_CASES[index_], "laundry",
                                result.counts, result.errorCode);
    return result;
  }

  const char *name() const override { return "MOCK"; }

  void next() { index_ = (index_ + 1) % MOCK_CASE_COUNT; }

  void previous() {
    index_ = index_ == 0 ? MOCK_CASE_COUNT - 1 : index_ - 1;
  }

  size_t index() const { return index_; }

 private:
  size_t index_ = 0;
};

MockCountsProvider mockProvider;

#if PHASE2_ENABLED
class HttpsCountsProvider : public CountsProvider {
 public:
  const char *name() const override { return "HTTPS"; }

  FetchResult fetch() override {
    FetchResult result{};
    const String origin(PHASE2_API_ORIGIN);
    const String place(PHASE2_PLACE_ID);
    if (!origin.startsWith("https://") || origin.length() <= 8 ||
        origin.indexOf('/', 8) >= 0 || origin.indexOf('@') >= 0 ||
        origin.indexOf('?') >= 0 || origin.indexOf('#') >= 0 ||
        !place.length() || !PHASE2_DEVICE_KEY[0] || !PHASE2_ROOT_CA[0]) {
      result.errorCode = "INVALID CONFIG";
      return result;
    }
    for (char ch : place) {
      if (!(ch >= 'a' && ch <= 'z') && !(ch >= 'A' && ch <= 'Z') &&
          !(ch >= '0' && ch <= '9') && ch != '-' && ch != '_') {
        result.errorCode = "INVALID PLACE ID";
        return result;
      }
    }

    WiFiClientSecure client;
    client.setCACert(PHASE2_ROOT_CA);
    client.setHandshakeTimeout(5);
    HTTPClient http;
    http.setConnectTimeout(5000);
    http.setTimeout(5000);
    http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
    if (!http.begin(client, origin + "/api/v1/places/" + place + "/counts")) {
      result.errorCode = "HTTPS SETUP ERROR";
      return result;
    }
    http.addHeader("Authorization", String("Bearer ") + PHASE2_DEVICE_KEY);
    const int status = http.GET();
    if (status == HTTP_CODE_OK) {
      result.ok = parseCountsJson(http.getString(), PHASE2_PLACE_ID,
                                  result.counts, result.errorCode);
    } else {
      result.errorCode = status > 0 ? String("HTTP ") + status : "HTTPS FAILED";
    }
    http.end();
    return result;
  }
};

HttpsCountsProvider httpsProvider;
CountsProvider *countsProvider = &httpsProvider;
constexpr uint32_t POLL_INTERVAL_MS = 5UL * 60 * 1000;
constexpr uint32_t CONNECTION_RETRY_MS = 15000;
uint32_t lastFetchAt = 0;
uint32_t lastWifiAttemptAt = 0;
bool fetchPending = true;
String lastStatusMessage = "";
#else
CountsProvider *countsProvider = &mockProvider;
#endif

bool hasValidData = false;
DisplayState lastValidState = DISPLAY_GRAY;

Avatar avatar;
ColorPalette paletteGreen;
ColorPalette paletteYellow;
ColorPalette paletteRed;
ColorPalette paletteGray;

const char *stateColorName(DisplayState state) {
  switch (state) {
    case DISPLAY_GREEN:
      return "GREEN";
    case DISPLAY_YELLOW:
      return "YELLOW";
    case DISPLAY_RED:
      return "RED";
    case DISPLAY_GRAY:
      return "GRAY";
    default:
      return "ERROR";
  }
}

void setupPalettes() {
  uint16_t ink = M5.Display.color565(24, 30, 38);
  uint16_t white = M5.Display.color565(250, 251, 253);

  paletteGreen.set(COLOR_PRIMARY, white);
  paletteGreen.set(COLOR_BACKGROUND, M5.Display.color565(26, 153, 92));

  paletteYellow.set(COLOR_PRIMARY, ink);
  paletteYellow.set(COLOR_BACKGROUND, M5.Display.color565(245, 195, 45));

  paletteRed.set(COLOR_PRIMARY, white);
  paletteRed.set(COLOR_BACKGROUND, M5.Display.color565(211, 55, 65));

  paletteGray.set(COLOR_PRIMARY, white);
  paletteGray.set(COLOR_BACKGROUND, M5.Display.color565(105, 115, 128));
}

const char *speechForState(DisplayState state) {
  switch (state) {
    case DISPLAY_GREEN:
      return "この辺はいい感じ♪";
    case DISPLAY_YELLOW:
      return "この辺ちょっとモヤモヤ？";
    case DISPLAY_RED:
      return "この辺で不満が多めだよ！";
    case DISPLAY_GRAY:
      return "まだデータが少ないよ…";
    default:
      return "読込エラー…";
  }
}

void applyAvatarState(DisplayState state, const char *customSpeech = nullptr) {
  switch (state) {
    case DISPLAY_GREEN:
      avatar.setExpression(Expression::Happy);
      avatar.setColorPalette(paletteGreen);
      break;
    case DISPLAY_YELLOW:
      avatar.setExpression(Expression::Doubt);
      avatar.setColorPalette(paletteYellow);
      break;
    case DISPLAY_RED:
      avatar.setExpression(Expression::Sad);
      avatar.setColorPalette(paletteRed);
      break;
    case DISPLAY_GRAY:
      avatar.setExpression(Expression::Sleepy);
      avatar.setColorPalette(paletteGray);
      break;
    default:
      avatar.setExpression(Expression::Sad);
      avatar.setColorPalette(paletteRed);
      break;
  }
  avatar.setSpeechText(customSpeech ? customSpeech : speechForState(state));
}

void loadCurrentCase() {
  FetchResult result = countsProvider->fetch();
  if (!result.ok) {
    Serial.printf("Provider error (%s): %s\n", countsProvider->name(),
                  result.errorCode.c_str());
    if (hasValidData) {
      applyAvatarState(lastValidState, "通信エラー(前回値)");
    } else {
      applyAvatarState(DISPLAY_ERROR);
    }
    return;
  }

  DisplayState state =
      evaluateDisplayState(result.counts.goodCount, result.counts.mottoCount);
  hasValidData = true;
  lastValidState = state;

  Serial.printf("PROVIDER=%s PLACE=%s: good=%lu motto=%lu -> %s\n",
                countsProvider->name(), result.counts.placeId.c_str(),
                (unsigned long)result.counts.goodCount,
                (unsigned long)result.counts.mottoCount, stateColorName(state));
  applyAvatarState(state);
}

void setup() {
  auto config = M5.config();
  M5.begin(config);
  Serial.begin(115200);

  setupPalettes();

  avatar.init();
  avatar.setSpeechFont(&fonts::efontJA_12);
  avatar.setColorPalette(paletteGray);

#if PHASE2_ENABLED
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(PHASE2_WIFI_SSID, PHASE2_WIFI_PASSWORD);
  lastWifiAttemptAt = millis();
  configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
  applyAvatarState(DISPLAY_GRAY, "Wi-Fi 接続中…");
  lastStatusMessage = "WIFI";
#else
  loadCurrentCase();
#endif
}

void loop() {
  M5.update();

#if PHASE2_ENABLED
  const uint32_t now = millis();
  if (M5.BtnC.wasPressed()) {
    fetchPending = true;
    applyAvatarState(hasValidData ? lastValidState : DISPLAY_GRAY, "更新中…");
  }

  String connectionStatus;
  const char *speech = nullptr;
  if (WiFi.status() != WL_CONNECTED) {
    connectionStatus = "WIFI";
    speech = "Wi-Fi 接続待ち…";
    if (now - lastWifiAttemptAt >= CONNECTION_RETRY_MS) {
      lastWifiAttemptAt = now;
      WiFi.reconnect();
    }
  } else if (time(nullptr) < 1704067200) {
    connectionStatus = "CLOCK";
    speech = "時刻同期中…";
  }

  if (connectionStatus.length()) {
    fetchPending = true;
    if (lastStatusMessage != connectionStatus) {
      lastStatusMessage = connectionStatus;
      applyAvatarState(hasValidData ? lastValidState : DISPLAY_GRAY, speech);
    }
  } else if (fetchPending || now - lastFetchAt >= POLL_INTERVAL_MS) {
    lastStatusMessage = "";
    fetchPending = false;
    loadCurrentCase();
    lastFetchAt = millis();
  }
#else
  if (M5.BtnA.wasPressed()) {
    mockProvider.previous();
    loadCurrentCase();
  } else if (M5.BtnB.wasPressed()) {
    mockProvider.next();
    loadCurrentCase();
  } else if (M5.BtnC.wasPressed()) {
    loadCurrentCase();
  }
#endif

  M5.delay(10);
}
