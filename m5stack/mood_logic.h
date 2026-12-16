#pragma once

#include <stddef.h>
#include <stdint.h>

enum DisplayState {
  DISPLAY_GRAY,
  DISPLAY_GREEN,
  DISPLAY_YELLOW,
  DISPLAY_RED,
  DISPLAY_ERROR
};

struct PlaceMoodInput {
  const char *placeId;
  const char *placeLabel;
  uint32_t goodCount;
  uint32_t mottoCount;
  bool valid;
};

struct HotspotResult {
  bool found;
  size_t focusIndex;
  DisplayState overallState;
  bool hasHotspot;
};

// Uses integer cross multiplication so boundary decisions do not depend on
// floating-point rounding. Counts are uint32_t, so scaling by 100 fits safely
// in uint64_t.
inline DisplayState evaluateDisplayState(uint32_t goodCount,
                                         uint32_t mottoCount) {
  const uint64_t total = (uint64_t)goodCount + mottoCount;
  if (total < 5) return DISPLAY_GRAY;

  const uint64_t scaledGood = (uint64_t)goodCount * 100ULL;
  if (scaledGood >= total * 65ULL) return DISPLAY_GREEN;
  if (scaledGood >= total * 40ULL) return DISPLAY_YELLOW;
  return DISPLAY_RED;
}

// Selects the place that needs the most attention across multiple places.
// Places with fewer than 5 posts (DISPLAY_GRAY) are ignored when at least one
// place has enough data. Among places with enough data, the lowest GOOD rate
// wins; ties are broken by higher mottoCount.
inline HotspotResult evaluateHotspot(const PlaceMoodInput *places,
                                     size_t count) {
  HotspotResult result = {false, 0, DISPLAY_ERROR, false};
  if (places == nullptr || count == 0) return result;

  bool hasAnyValid = false;
  size_t firstValidIndex = 0;
  bool hasEnoughData = false;
  size_t bestIndex = 0;
  DisplayState bestState = DISPLAY_GRAY;

  for (size_t i = 0; i < count; ++i) {
    if (!places[i].valid) continue;
    if (!hasAnyValid) {
      hasAnyValid = true;
      firstValidIndex = i;
    }

    const DisplayState state =
        evaluateDisplayState(places[i].goodCount, places[i].mottoCount);
    if (state == DISPLAY_GRAY) continue;

    if (!hasEnoughData) {
      hasEnoughData = true;
      bestIndex = i;
      bestState = state;
      continue;
    }

    const uint64_t lhs =
        (uint64_t)places[i].goodCount *
        ((uint64_t)places[bestIndex].goodCount + places[bestIndex].mottoCount);
    const uint64_t rhs =
        (uint64_t)places[bestIndex].goodCount *
        ((uint64_t)places[i].goodCount + places[i].mottoCount);

    if (lhs < rhs ||
        (lhs == rhs && places[i].mottoCount > places[bestIndex].mottoCount)) {
      bestIndex = i;
      bestState = state;
    }
  }

  if (!hasAnyValid) return result;

  if (!hasEnoughData) {
    result.found = true;
    result.focusIndex = firstValidIndex;
    result.overallState = DISPLAY_GRAY;
    result.hasHotspot = false;
    return result;
  }

  result.found = true;
  result.focusIndex = bestIndex;
  result.overallState = bestState;
  result.hasHotspot =
      (bestState == DISPLAY_RED || bestState == DISPLAY_YELLOW);
  return result;
}
