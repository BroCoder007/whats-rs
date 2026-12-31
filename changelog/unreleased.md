---
title:
---

## App

### Fixes
- **Chats and quotes after relinking:** Existing private-ID chats now merge into their phone-number chats using mappings already saved on this device, including their messages, quotes and reactions.
- **Duplicate photos:** Received photos that WhatsApp sends with a separate HD copy now appear once, with the original caption and time.
- **Message conversion hardening:** Deeply nested comment wrappers stop at a bounded depth, and call audio playback restricts FFplay to file/pipe inputs.
- **Pinned chats:** Chats already pinned in WhatsApp stay pinned after linking, in the same order as on your phone. Mute and the message timer no longer switch off while older chats load.
- **Save as on Windows:** A file saved under a new name without an extension keeps the one it had.
- **Message info times:** Delivered and read times now appear for direct messages instead of Time not recorded, even when the status ticks arrive before the timestamped receipt.
- **Scheduled messages:** Messages scheduled in WhatsApp stay hidden until they are sent, then appear with their original time, text or media.
