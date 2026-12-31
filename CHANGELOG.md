# Changelog

## [1.0.1] - 2026-12-31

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

### Misc

- No live paired-device verification is claimed for this release; the fixes were checked with synthetic fixtures and tests. The bundled candidate bridge limits and unsigned Windows/macOS build warnings are unchanged from 1.0.0.

## [1.0.0] - 2026-12-29

whats-rs 1.0.0 is the first stable release of the rebuilt desktop app. It comes for Windows, Linux and Apple silicon Macs, and keeps its own whats-rs-preview profile apart from legacy Dak data. The Linux and macOS builds are new and have not been tried with a linked account yet.

### New

- **A rebuilt desktop app:** A native Rust and egui client connected to WhatsApp through the bundled Baileys bridge, with chats, groups, communities, Status, calls, media, polls, stickers and search in one window.
- **The whats-rs look:** A new default theme brings back the original colours, Roboto, Google icons, wallpaper, bubbles and slim title bar. Other themes still work, and you can make your own.
- **Updates inside the app:** The Windows installer and the Linux AppImage check for new stable releases, download the signed package and show what changed before one click restarts and installs it. Other copies tell you when a release is out.
- **Downloads for three systems:** A per-user Windows installer and portable ZIP, a Linux AppImage and archive, and a macOS disk image for Apple silicon.

### Improvements

- **Message notifications:** You can choose to play message sounds without desktop banners, and group mentions still use their own alert sound.
- **Quicker, quieter start:** The bridge asks WhatsApp for the same things WhatsApp Web does when it starts, and only once each.
- **Touchpad scrolling:** Scrolling with a Windows touchpad moves at a calmer speed.
- **Settings layout:** Titles, headings and rows line up on one edge.

### Fixes

- **Names instead of numbers:** Chat previews and quoted replies name the people a message mentions instead of showing a long number.
- **Media downloads and profile photos:** A forbidden media URL retries once through a refreshed upload, profile photos work across WhatsApp media subdomains, and null quotes are treated as no quote.
- **History sync status:** History sync progress is reported consistently across the bridge, protocol and desktop app.

### Misc

- Release packaging bundles the pinned candidate Baileys bridge; its candidate-only features are not live-verified.
- The package includes the complete notice, license and corresponding-source bundle; its disclosures are not legal clearance. The Windows files are not Authenticode-signed and the macOS app is not notarized, so both systems may warn before the first launch.
- On Linux and macOS, calls and some videos need FFmpeg installed on the system.
- On Linux, whats-rs needs a keyring service such as GNOME Keyring or KWallet to store the key to its message archive.
- The legacy iced client remains available as its own historical release line; this release line covers the rebuilt desktop app.
