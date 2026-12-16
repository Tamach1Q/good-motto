#include "counts_provider.h"

#include <ArduinoJson.h>
#if PHASE2_ENABLED
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#endif

namespace {
// Exact API-contract shape, with the five values required by Issue #1.
const char *const MOCK_JSON_CASES[MOCK_CASE_COUNT] = {
    R"json({"place_id":"laundry","period_days":7,"good_count":8,"motto_count":12,"updated_at":"2026-11-11T00:00:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":13,"motto_count":7,"updated_at":"2026-11-11T00:05:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":7,"motto_count":13,"updated_at":"2026-11-11T00:10:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":2,"motto_count":1,"updated_at":"2026-11-11T00:15:00Z"})json",
    R"json({"place_id":"laundry","period_days":7,"good_count":0,"motto_count":0,"updated_at":"2026-11-11T00:20:00Z"})json",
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

  if (periodDays != 7 || good < 0 || motto < 0 ||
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
    result.ok = parseCountsJson(MOCK_JSON_CASES[index_], "laundry", result.counts,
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
#else
CountsProvider *countsProvider = &mockProvider;
#endif
}  // namespace

FetchResult fetchCounts() { return countsProvider->fetch(); }

const char *configuredPlaceId() {
#if PHASE2_ENABLED
  return PHASE2_PLACE_ID;
#else
  return "laundry";
#endif
}

size_t mockCaseIndex() { return mockProvider.index(); }
void previousMockCase() { mockProvider.previous(); }
void nextMockCase() { mockProvider.next(); }
