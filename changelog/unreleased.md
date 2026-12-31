---
title:
---

## App

### Fixes
- **Call connection failures:** Relay and media setup timeouts now say the call's connection failed, release the call and its audio/video, and let you try again right away.
- **Chats and quotes after relinking:** Existing private-ID chats now merge into their phone-number chats using mappings already saved on this device, including their messages, quotes and reactions.
- **Duplicate photos:** Received photos that WhatsApp sends with a separate HD copy now appear once, with the original caption and time.
- **Group calls from a computer:** When WhatsApp refuses a group call (427), whats-rs explains that computer-started group calls are off for the account and suggests joining a call link shared in the group instead of showing a network error.
- **Message conversion hardening:** Deeply nested comment wrappers stop at a bounded depth, and call audio playback restricts FFplay to file/pipe inputs.
- **Message info times:** Delivered and read times now appear for direct messages instead of Time not recorded, even when the status ticks arrive before the timestamped receipt.
- **Pinned chats:** Chats already pinned in WhatsApp stay pinned after linking, in the same order as on your phone. Mute and the message timer no longer switch off while older chats load.
- **Save as on Windows:** A file saved under a new name without an extension keeps the one it had.
- **Scheduled messages:** Messages scheduled in WhatsApp stay hidden until they are sent, then appear with their original time, text or media.
