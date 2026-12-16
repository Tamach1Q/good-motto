#include <ArduinoJson.h>
#include <Avatar.h>
#include <M5Unified.h>

#include "mood_logic.h"

// ============================================================
// GOOD / MOTTO Core2 - Stack-chan (offline mock)
//
// Placed at a specific location ("laundry"). Fetches counts for
// this place and expresses the local mood via Stack-chan's
// facial expression, background color, and speech bubble.
// ============================================================

using namespace m5avatar;

const char *DEVICE_PLACE_ID = "laundry";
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

bool parseCountsJson(const String &json, PlaceCounts &out, String &errorCode) {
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
      String(placeId) != DEVICE_PLACE_ID || String(updatedAt).length() == 0) {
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
    result.ok = parseCountsJson(MOCK_JSON_CASES[index_], result.counts,
                                result.errorCode);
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
CountsProvider *countsProvider = &mockProvider;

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

void applyAvatarState(DisplayState state) {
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
  avatar.setSpeechText(speechForState(state));
}

void loadCurrentCase() {
  FetchResult result = countsProvider->fetch();
  if (!result.ok) {
    Serial.printf("Provider error: %s\n", result.errorCode.c_str());
    applyAvatarState(DISPLAY_ERROR);
    return;
  }

  DisplayState state =
      evaluateDisplayState(result.counts.goodCount, result.counts.mottoCount);
  Serial.printf("PLACE=%s MOCK %u/%u: good=%lu motto=%lu -> %s\n",
                DEVICE_PLACE_ID, (unsigned)(mockProvider.index() + 1),
                (unsigned)MOCK_CASE_COUNT,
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

  loadCurrentCase();
}

void loop() {
  M5.update();

  if (M5.BtnA.wasPressed()) {
    mockProvider.previous();
    loadCurrentCase();
  } else if (M5.BtnB.wasPressed()) {
    mockProvider.next();
    loadCurrentCase();
  } else if (M5.BtnC.wasPressed()) {
    loadCurrentCase();
  }

  M5.delay(10);
}
