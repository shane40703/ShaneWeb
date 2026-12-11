import { sameRichText } from '@/lib/rich-document';

/** Note text the user changed and has not saved, and the saved text it was changed from. */
export interface NoteTextDraft {
  content: string;
  /** The saved text when the change began. */
  base: string;
}

/**
 * The text draft once the editor holds `content`, `saved` being the note's saved text now.
 * Text back at the saved text the change began from, or at the saved text now, is no change:
 * there is no draft, so the editor shows the saved note again, a newer one synced from another
 * device shows, and saving writes no older text over it.
 */
export function noteTextDraft(
  current: NoteTextDraft | undefined,
  content: string,
  saved: string,
): NoteTextDraft | undefined {
  const base = current?.base ?? saved;
  if (sameRichText(content, base) || (saved !== base && sameRichText(content, saved))) {
    return undefined;
  }
  return { content, base };
}
