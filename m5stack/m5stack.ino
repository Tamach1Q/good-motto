#include <M5Unified.h>
#include "counts_provider.h"
#include "avatar_view.h"

#if PHASE2_ENABLED
#include <WiFi.h>
#include <time.h>
#endif

namespace {
MoodSnapshot snapshot;
String currentError;

#if PHASE2_ENABLED
constexpr uint32_t POLL_INTERVAL_MS = 5UL * 60 * 1000;
constexpr uint32_t CONNECTION_RETRY_MS = 15000;
uint32_t lastFetchAt = 0;
uint32_t lastWifiAttemptAt = 0;
bool fetchPending = true;
#endif

void drawDashboard() {
  renderAvatar(avatarState(PHASE2_ENABLED != 0, snapshot),
               configuredPlaceId(), mockCaseIndex());
}

void loadCurrentCase() {
  const FetchResult result = fetchCounts();
  if (!result.ok) {
    snapshot.fail();
    currentError = result.errorCode;
    Serial.printf("Provider error: %s\n", currentError.c_str());
    return;
  }
  snapshot.accept(result.counts.goodCount, result.counts.mottoCount);
  currentError = "";
  Serial.println(dataStatusLabel(avatarState(PHASE2_ENABLED != 0, snapshot).status));
}
}  // namespace

void setup() {
  auto config = M5.config();
  M5.begin(config);
  Serial.begin(115200);
  M5.Display.setRotation(1);

#if PHASE2_ENABLED
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(PHASE2_WIFI_SSID, PHASE2_WIFI_PASSWORD);
  lastWifiAttemptAt = millis();
  configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
  currentError = "CONNECTING WIFI";
#else
  loadCurrentCase();
#endif
  drawDashboard();
}

void loop() {
  M5.update();

#if PHASE2_ENABLED
  const uint32_t now = millis();
  if (M5.BtnC.wasPressed()) fetchPending = true;
  String connectionError;
  if (WiFi.status() != WL_CONNECTED) {
    connectionError = "WIFI OFFLINE";
    if (now - lastWifiAttemptAt >= CONNECTION_RETRY_MS) {
      lastWifiAttemptAt = now;
      WiFi.reconnect();
    }
  } else if (time(nullptr) < 1704067200) {
    connectionError = "WAITING FOR CLOCK";
  }
  if (connectionError.length()) {
    fetchPending = true;
    if (currentError != connectionError) {
      currentError = connectionError;
      snapshot.fail();
      drawDashboard();
    }
  } else if (fetchPending || now - lastFetchAt >= POLL_INTERVAL_MS) {
    fetchPending = false;
    loadCurrentCase();
    lastFetchAt = millis();
    drawDashboard();
  }
#else
  bool changed = false;
  if (M5.BtnA.wasPressed()) {
    previousMockCase();
    changed = true;
  } else if (M5.BtnB.wasPressed()) {
    nextMockCase();
    changed = true;
  } else if (M5.BtnC.wasPressed()) {
    changed = true;
  }

  if (changed) {
    loadCurrentCase();
    drawDashboard();
  }
#endif

  M5.delay(1);
}
