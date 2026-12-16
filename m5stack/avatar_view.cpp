#include "avatar_view.h"

#include <M5Unified.h>
#include <Avatar.h>
#include "counts_provider.h"

namespace {
using m5avatar::Expression;

struct MoodStyle {
  Expression expression;
  uint16_t foreground;
  uint16_t background;
  const char *speech;
};

MoodStyle moodStyle(DisplayState mood) {
  const uint16_t white = M5.Display.color565(250, 251, 253);
  const uint16_t ink = M5.Display.color565(24, 30, 38);
  switch (mood) {
    case DISPLAY_GREEN:
      return {Expression::Happy, white, M5.Display.color565(26, 153, 92),
              "この辺はいい感じ♪"};
    case DISPLAY_YELLOW:
      return {Expression::Doubt, ink, M5.Display.color565(245, 195, 45),
              "この辺ちょっとモヤモヤ？"};
    case DISPLAY_RED:
      return {Expression::Sad, white, M5.Display.color565(211, 55, 65),
              "この辺で不満が多めだよ！"};
    case DISPLAY_GRAY:
      return {Expression::Sleepy, white, M5.Display.color565(105, 115, 128),
              "まだデータが少ないよ…"};
    default:
      // A transport error must not look like a red mood.
      return {Expression::Neutral, white, M5.Display.color565(73, 82, 94),
              "読込エラー…"};
  }
}
}  // namespace

void renderAvatar(AvatarState state, const char *placeId, size_t mockIndex) {
  static m5avatar::Face face;
  const MoodStyle style = moodStyle(state.mood);
  const char *speech = style.speech;
  if (state.status == DataStatus::Stale) speech = "前回の結果だよ";
  if (state.status == DataStatus::NoLiveData) speech = "まだ取得できていないよ";

  m5avatar::ColorPalette palette;
  palette.set(COLOR_PRIMARY, style.foreground);
  palette.set(COLOR_BACKGROUND, style.background);
  // Face::draw is synchronous. No Avatar::init() background render task
  // can race with the status strip or a speech/palette change.
  m5avatar::DrawContext context(style.expression, 0.0f, &palette,
      m5avatar::Gaze(0.0f, 0.0f), 1.0f, m5avatar::Gaze(0.0f, 0.0f), 1.0f,
      0.0f, String(speech), 0.0f, 1.0f, 1,
      m5avatar::BatteryIconStatus::invisible, 0, &fonts::efontJA_12);
  face.draw(&context);

  // Always show provenance, including on failures. No raw counts, user
  // identity, post text or credentials are rendered or logged.
  String label(dataStatusLabel(state.status));
  if (state.status == DataStatus::Mock) {
    label += " ";
    label += String(static_cast<unsigned>(mockIndex + 1));
    label += "/";
    label += String(static_cast<unsigned>(MOCK_CASE_COUNT));
  }
  M5.Display.fillRect(0, 218, 320, 22, TFT_BLACK);
  M5.Display.setTextColor(TFT_WHITE, TFT_BLACK);
  M5.Display.setTextSize(2);
  M5.Display.setTextDatum(TL_DATUM);
  M5.Display.drawString(label, 6, 221);
  M5.Display.setTextSize(1);
  M5.Display.setTextDatum(MR_DATUM);
  M5.Display.drawString(String(placeId).substring(0, 16), 314, 229);
}
