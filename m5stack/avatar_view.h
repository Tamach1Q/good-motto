#pragma once

#include <stddef.h>
#include "presentation_logic.h"

// All display writes run on the Arduino loop, not Avatar background tasks.
void renderAvatar(AvatarState state, const char *placeId, size_t mockIndex);
