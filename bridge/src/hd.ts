import { proto } from 'baileys';
import type { WAMessageContent } from 'baileys';

const A = proto.MessageAssociation.AssociationType;
const P = proto.ContextInfo.PairedMediaType;

/** Secondary uploads that WhatsApp associates with a visible parent message. */
const DUAL_UPLOAD = new Set<number>([
  A.HD_IMAGE_DUAL_UPLOAD,
  A.HD_VIDEO_DUAL_UPLOAD,
  A.HEVC_VIDEO_DUAL_UPLOAD,
  A.AV1_VIDEO_DUAL_UPLOAD,
  A.STREAMED_HD_VIDEO_DUAL_UPLOAD,
  A.ORIGINAL_IMAGE_DUAL_UPLOAD,
  A.ORIGINAL_VIDEO_DUAL_UPLOAD,
  A.STREAMED_HEVC_VIDEO_DUAL_UPLOAD,
  A.AVIF_IMAGE_DUAL_UPLOAD,
]);

/** Media-side markers for the same child copies, without an association. */
const PAIRED_CHILD = new Set<number>([
  P.HD_IMAGE_CHILD,
  P.HD_VIDEO_CHILD,
  P.HEVC_VIDEO_CHILD,
  P.AV1_VIDEO_CHILD,
  P.STREAMED_VIDEO_CHILD,
  P.ORIGINAL_IMAGE_CHILD,
  P.ORIGINAL_VIDEO_CHILD,
  P.STREAMED_HEVC_VIDEO_CHILD,
  P.AVIF_IMAGE_CHILD,
]);

/** Keep view-once envelopes distinct: a view-once photo is a message, not a hidden child. */
function envelope(content: WAMessageContent | null | undefined) {
  let protectedContent = false;
  for (let depth = 0; content && depth < 6; depth++) {
    const once = content.viewOnceMessage ?? content.viewOnceMessageV2 ?? content.viewOnceMessageV2Extension;
    const wrapper = once ?? content.ephemeralMessage ?? content.deviceSentMessage;
    if (!wrapper) return { content, protectedContent };
    protectedContent ||= !!once;
    content = wrapper.message;
  }
  return { content: undefined, protectedContent };
}

function associationType(m: WAMessageContent): number | null | undefined {
  return m.messageContextInfo?.messageAssociation?.associationType;
}

function mediaOf(m: WAMessageContent) {
  return m.imageMessage ?? m.videoMessage ?? m.ptvMessage;
}

/**
 * Whether a received message is only the HD/original/HEVC copy of another
 * photo or video. WhatsApp sends it as a separate message keyed by an
 * association (or a paired-media marker) pointing at the visible parent.
 * The parent stays the message; this copy must not become a second one.
 */
export function hdChild(content: WAMessageContent | null | undefined): boolean {
  const original = envelope(content);
  if (!original?.content || original.protectedContent) return false;
  const outer = original.content;
  const wrapped = outer.associatedChildMessage?.message;
  const child = wrapped ?? outer;
  const media = mediaOf(child);
  if (!media || media.viewOnce) return false;
  if (DUAL_UPLOAD.has(associationType(outer) ?? -1)) return true;
  if (wrapped && DUAL_UPLOAD.has(associationType(child) ?? -1)) return true;
  const paired = media.contextInfo?.pairedMediaType;
  return paired != null && PAIRED_CHILD.has(paired);
}
