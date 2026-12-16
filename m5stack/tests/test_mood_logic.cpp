#include <stdint.h>
#include <stdio.h>

#include "../mood_logic.h"
#include "../presentation_logic.h"
#include <string.h>

struct TestCase {
  const char *name;
  uint32_t good;
  uint32_t motto;
  DisplayState expected;
};

const char *displayStateName(DisplayState state) {
  switch (state) {
    case DISPLAY_GRAY:
      return "GRAY";
    case DISPLAY_GREEN:
      return "GREEN";
    case DISPLAY_YELLOW:
      return "YELLOW";
    case DISPLAY_RED:
      return "RED";
    default:
      return "ERROR";
  }
}

int main() {
  const TestCase cases[] = {
      {"issue case 8/12", 8, 12, DISPLAY_YELLOW},
      {"issue case 13/7", 13, 7, DISPLAY_GREEN},
      {"issue case 7/13", 7, 13, DISPLAY_RED},
      {"issue case 2/1", 2, 1, DISPLAY_GRAY},
      {"zero counts", 0, 0, DISPLAY_GRAY},
      {"total four", 2, 2, DISPLAY_GRAY},
      {"total five", 3, 2, DISPLAY_YELLOW},
      {"good rate 39 percent", 39, 61, DISPLAY_RED},
      {"good rate 40 percent", 40, 60, DISPLAY_YELLOW},
      {"good rate 64 percent", 64, 36, DISPLAY_YELLOW},
      {"good rate 65 percent", 65, 35, DISPLAY_GREEN},
  };

  int failures = 0;
  const size_t caseCount = sizeof(cases) / sizeof(cases[0]);
  for (size_t index = 0; index < caseCount; ++index) {
    const TestCase &test = cases[index];
    const DisplayState actual =
        evaluateDisplayState(test.good, test.motto);
    const bool passed = actual == test.expected;
    printf("%s: %s (good=%u motto=%u expected=%s actual=%s)\n",
           passed ? "PASS" : "FAIL", test.name, test.good, test.motto,
           displayStateName(test.expected), displayStateName(actual));
    if (!passed) ++failures;
  }

  size_t viewTests = 0;
  auto expectView = [&](const char *name, bool live, const MoodSnapshot &snapshot,
                        DataStatus status, DisplayState mood, const char *label) {
    const AvatarState view = avatarState(live, snapshot);
    const bool passed = view.status == status && view.mood == mood &&
                        strcmp(dataStatusLabel(view.status), label) == 0;
    printf("%s: %s\n", passed ? "PASS" : "FAIL", name);
    ++viewTests;
    if (!passed) ++failures;
  };
  MoodSnapshot snapshot;
  expectView("live boot: no data", true, snapshot, DataStatus::NoLiveData,
             DISPLAY_ERROR, "NO LIVE DATA");
  expectView("mock boot: no data", false, snapshot, DataStatus::MockError,
             DISPLAY_ERROR, "MOCK ERROR");
  snapshot.fail();
  expectView("first live fetch failed", true, snapshot, DataStatus::NoLiveData,
             DISPLAY_ERROR, "NO LIVE DATA");
  snapshot.accept(13, 7);
  expectView("live green", true, snapshot, DataStatus::Live, DISPLAY_GREEN, "LIVE");
  expectView("mock green", false, snapshot, DataStatus::Mock, DISPLAY_GREEN, "MOCK");
  snapshot.fail();
  expectView("live loss retains last green", true, snapshot, DataStatus::Stale,
             DISPLAY_GREEN, "STALE");
  expectView("mock failure does not present a mood", false, snapshot,
             DataStatus::MockError, DISPLAY_ERROR, "MOCK ERROR");
  snapshot.accept(7, 13);
  expectView("live recovery replaces old value", true, snapshot, DataStatus::Live,
             DISPLAY_RED, "LIVE");
  snapshot.accept(0, 0);
  expectView("valid zero counts are live, not unavailable", true, snapshot,
             DataStatus::Live, DISPLAY_GRAY, "LIVE");
  snapshot.fail();
  expectView("stale gray remains distinct from no data", true, snapshot,
             DataStatus::Stale, DISPLAY_GRAY, "STALE");

  printf("%zu tests, %d failures\n", caseCount + viewTests, failures);
  return failures == 0 ? 0 : 1;
}
