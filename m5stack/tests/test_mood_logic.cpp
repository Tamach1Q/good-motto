#include <stdint.h>
#include <stdio.h>

#include "../mood_logic.h"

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

  // Hotspot selection tests (Pattern B)
  {
    const PlaceMoodInput places[] = {
        {"laundry", "洗濯室", 14, 4, true},
        {"kitchen", "共用キッチン", 5, 15, true},
        {"lounge", "談話室", 1, 1, true},
    };
    const HotspotResult res = evaluateHotspot(places, 3);
    const bool passed = res.found && res.focusIndex == 1 &&
                        res.overallState == DISPLAY_RED && res.hasHotspot;
    printf("%s: hotspot picks lowest good rate (kitchen RED)\n",
           passed ? "PASS" : "FAIL");
    if (!passed) ++failures;
  }

  {
    const PlaceMoodInput places[] = {
        {"laundry", "洗濯室", 15, 5, true},
        {"kitchen", "共用キッチン", 14, 6, true},
    };
    const HotspotResult res = evaluateHotspot(places, 2);
    const bool passed = res.found && res.focusIndex == 1 &&
                        res.overallState == DISPLAY_GREEN && !res.hasHotspot;
    printf("%s: all green has no hotspot\n", passed ? "PASS" : "FAIL");
    if (!passed) ++failures;
  }

  {
    const PlaceMoodInput places[] = {
        {"laundry", "洗濯室", 4, 4, true},   // 50% (8 total)
        {"kitchen", "共用キッチン", 10, 10, true},  // 50% (20 total, more motto)
    };
    const HotspotResult res = evaluateHotspot(places, 2);
    const bool passed = res.found && res.focusIndex == 1 &&
                        res.overallState == DISPLAY_YELLOW && res.hasHotspot;
    printf("%s: tie breaks by higher mottoCount\n",
           passed ? "PASS" : "FAIL");
    if (!passed) ++failures;
  }

  {
    const PlaceMoodInput places[] = {
        {"laundry", "洗濯室", 1, 2, true},
        {"kitchen", "共用キッチン", 0, 0, true},
    };
    const HotspotResult res = evaluateHotspot(places, 2);
    const bool passed = res.found && res.overallState == DISPLAY_GRAY &&
                        !res.hasHotspot;
    printf("%s: all under 5 posts returns GRAY\n",
           passed ? "PASS" : "FAIL");
    if (!passed) ++failures;
  }

  {
    const PlaceMoodInput places[] = {
        {"laundry", "洗濯室", 0, 0, false},
    };
    const HotspotResult res = evaluateHotspot(places, 1);
    const bool passed = !res.found && res.overallState == DISPLAY_ERROR;
    printf("%s: all invalid returns ERROR\n", passed ? "PASS" : "FAIL");
    if (!passed) ++failures;
  }

  const size_t totalTests = caseCount + 5;
  printf("%zu tests, %d failures\n", totalTests, failures);
  return failures == 0 ? 0 : 1;
}
