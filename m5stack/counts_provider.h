#pragma once

#include <Arduino.h>

#if __has_include("phase2_config.h")
#include "phase2_config.h"
#define PHASE2_ENABLED 1
#else
#define PHASE2_ENABLED 0
#endif

constexpr size_t MOCK_CASE_COUNT = 5;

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

FetchResult fetchCounts();
const char *configuredPlaceId();
size_t mockCaseIndex();
void previousMockCase();
void nextMockCase();
