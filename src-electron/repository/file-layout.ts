import { createHash } from "node:crypto";
import { join } from "node:path";

const MAX_SAFE_SEGMENT_LENGTH = 120;

export interface GenerationLayout {
  root: string;
  catalog: string;
  sharedSettings: string;
  quickSlots: string;
  commit: string;
}

export interface FileLayout {
  root: string;
  manifest: string;
  current: string;
  generations: string;
  objects: string;
  clipObjects: string;
  thumbnailObjects: string;
  linkPreviewObjects: string;
  derivedSearch: string;
  transactions: string;
  mailbox: string;
  mailboxIncoming: string;
  mailboxOutgoing: string;
  mailboxAck: string;
  mailboxDeadLetter: string;
  recovery: string;
  generation(id: string): GenerationLayout;
  clipObject(itemId: string, revision: string | number): string;
  thumbnailObject(itemId: string, revision: string | number): string;
  linkPreviewObject(itemId: string, revision: string | number): string;
  derivedIndex(engineVersion: string, generation: string): string;
  journal(id: string): string;
  outgoingOperation(id: string): string;
  mailboxRecord(
    namespace: "incoming" | "outgoing" | "ack" | "dead-letter",
    id: string,
  ): string;
  recoveryRecord(id: string): string;
}

/**
 * Encodes one caller-controlled path segment without rejecting opaque IDs.
 * Common fixture IDs remain readable while separators, traversal markers, and
 * Windows-significant punctuation become percent-encoded UTF-8 bytes.
 */
export function safeSegment(value: string): string {
  if (value.length === 0) {
    return "%00";
  }

  let encoded = "";
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    const nextCodeUnit = value.charCodeAt(index + 1);
    const isSurrogatePair =
      codeUnit >= 0xd800 &&
      codeUnit <= 0xdbff &&
      nextCodeUnit >= 0xdc00 &&
      nextCodeUnit <= 0xdfff;
    if (isSurrogatePair === false && codeUnit >= 0xd800 && codeUnit <= 0xdfff) {
      encoded += `%U${codeUnit.toString(16).toUpperCase().padStart(4, "0")}`;
      continue;
    }

    const character = isSurrogatePair
      ? value.slice(index, index + 2)
      : value[index]!;
    if (isSurrogatePair) index += 1;
    const bytes = Buffer.from(character, "utf8");
    for (let byteIndex = 0; byteIndex < bytes.length; byteIndex += 1) {
      const byte = bytes[byteIndex]!;
      const isTrailingWindowsPunctuation =
        index === value.length - 1 &&
        byteIndex === bytes.length - 1 &&
        (byte === 0x20 || byte === 0x2e);
      const isReadable =
        isTrailingWindowsPunctuation === false &&
        ((byte >= 0x30 && byte <= 0x39) ||
          // Uppercase ASCII is encoded so opaque IDs remain injective after
          // Windows case folding (for example, "Clip" and "clip").
          (byte >= 0x61 && byte <= 0x7a) ||
          byte === 0x2d ||
          byte === 0x2e ||
          byte === 0x5f);
      encoded += isReadable
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }

  if (encoded === "." || encoded === "..") {
    return encoded.replaceAll(".", "%2E");
  }

  const windowsStem = encoded.split(".", 1)[0]!.toUpperCase();
  const reservedWindowsName =
    windowsStem === "CON" ||
    windowsStem === "PRN" ||
    windowsStem === "AUX" ||
    windowsStem === "NUL" ||
    /^(COM|LPT)[1-9]$/.test(windowsStem);
  if (reservedWindowsName) {
    const firstByte = Buffer.from(value[0]!, "utf8")[0]!;
    encoded = `%${firstByte.toString(16).toUpperCase().padStart(2, "0")}${encoded.slice(1)}`;
  }
  if (encoded.length > MAX_SAFE_SEGMENT_LENGTH) {
    const digest = createHash("sha256")
      .update(Buffer.from(value, "utf16le"))
      .digest("hex");
    return `%H${digest}`;
  }
  return encoded;
}

export function createFileLayout(root: string): FileLayout {
  const manifest = join(root, "manifest.json");
  const current = join(root, "CURRENT");
  const generations = join(root, "generations");
  const objects = join(root, "objects");
  const clipObjects = join(objects, "clips");
  const thumbnailObjects = join(objects, "thumbnails");
  const linkPreviewObjects = join(objects, "link-previews");
  const derivedSearch = join(root, "derived", "search");
  const transactions = join(root, "transactions");
  const mailbox = join(root, "mailbox");
  const mailboxIncoming = join(mailbox, "incoming");
  const mailboxOutgoing = join(mailbox, "outgoing");
  const mailboxAck = join(mailbox, "ack");
  const mailboxDeadLetter = join(mailbox, "dead-letter");
  const recovery = join(root, "recovery");

  return {
    root,
    manifest,
    current,
    generations,
    objects,
    clipObjects,
    thumbnailObjects,
    linkPreviewObjects,
    derivedSearch,
    transactions,
    mailbox,
    mailboxIncoming,
    mailboxOutgoing,
    mailboxAck,
    mailboxDeadLetter,
    recovery,
    generation(id) {
      const generationRoot = join(generations, safeSegment(id));
      return {
        root: generationRoot,
        catalog: join(generationRoot, "catalog.envelope"),
        sharedSettings: join(generationRoot, "shared-settings.envelope"),
        quickSlots: join(generationRoot, "quick-slots.envelope"),
        commit: join(generationRoot, "COMMITTED"),
      };
    },
    clipObject(itemId, revision) {
      return join(
        clipObjects,
        safeSegment(itemId),
        `${safeSegment(String(revision))}.envelope`,
      );
    },
    thumbnailObject(itemId, revision) {
      return join(
        thumbnailObjects,
        safeSegment(itemId),
        `${safeSegment(String(revision))}.envelope`,
      );
    },
    linkPreviewObject(itemId, revision) {
      return join(
        linkPreviewObjects,
        safeSegment(itemId),
        `${safeSegment(String(revision))}.envelope`,
      );
    },
    derivedIndex(engineVersion, generation) {
      return join(
        derivedSearch,
        safeSegment(engineVersion),
        `${safeSegment(generation)}.envelope`,
      );
    },
    journal(id) {
      return join(transactions, `${safeSegment(id)}.journal`);
    },
    outgoingOperation(id) {
      return join(mailboxOutgoing, `${safeSegment(id)}.json`);
    },
    mailboxRecord(namespace, id) {
      const directory =
        namespace === "incoming"
          ? mailboxIncoming
          : namespace === "outgoing"
            ? mailboxOutgoing
            : namespace === "ack"
              ? mailboxAck
              : mailboxDeadLetter;
      return join(directory, `${safeSegment(id)}.envelope`);
    },
    recoveryRecord(id) {
      return join(recovery, `${safeSegment(id)}.json`);
    },
  };
}
