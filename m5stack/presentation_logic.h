#pragma once

#include "mood_logic.h"

enum class DataStatus { Mock, MockError, Live, Stale, NoLiveData };

struct MoodSnapshot {
  bool hasData = false;
  bool failed = true;
  DisplayState mood = DISPLAY_ERROR;

  void accept(uint32_t good, uint32_t motto) {
    mood = evaluateDisplayState(good, motto);
    hasData = true;
    failed = false;
  }

  // Retain only the last successful mood, never substitute mock data.
  void fail() { failed = true; }
};

struct AvatarState {
  DataStatus status;
  DisplayState mood;
};

inline AvatarState avatarState(bool live, const MoodSnapshot &snapshot) {
  if (!live) {
    if (!snapshot.hasData || snapshot.failed)
      return {DataStatus::MockError, DISPLAY_ERROR};
    return {DataStatus::Mock, snapshot.mood};
  }
  if (!snapshot.hasData) return {DataStatus::NoLiveData, DISPLAY_ERROR};
  return {snapshot.failed ? DataStatus::Stale : DataStatus::Live, snapshot.mood};
}

inline const char *dataStatusLabel(DataStatus status) {
  switch (status) {
    case DataStatus::Mock: return "MOCK";
    case DataStatus::MockError: return "MOCK ERROR";
    case DataStatus::Live: return "LIVE";
    case DataStatus::Stale: return "STALE";
    default: return "NO LIVE DATA";
  }
}
