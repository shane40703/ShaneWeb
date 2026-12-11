import { describe, expect, it } from 'vitest';
import { noteTextDraft } from './note-drafts';
import { serializeRichDocument, toRichDocument } from './rich-document';

/** A note's text as the editor hands it over. */
const edited = (text: string) => serializeRichDocument(toRichDocument(text));

describe('note text drafts', () => {
  it('begins at the saved text, and keeps that beginning while the saved text changes', () => {
    const first = noteTextDraft(undefined, edited('改到一半'), '舊的筆記');
    expect(first).toEqual({ content: edited('改到一半'), base: '舊的筆記' });
    // Another device saved meanwhile: the edit stays, and still began from the old text.
    expect(noteTextDraft(first, edited('改好了'), '手機的筆記')).toEqual({
      content: edited('改好了'),
      base: '舊的筆記',
    });
  });

  it('is gone once the text is back at the saved text it began from, or at the saved text now', () => {
    const draft = { content: edited('改到一半'), base: '舊的筆記' };
    expect(noteTextDraft(draft, edited('舊的筆記'), '舊的筆記')).toBeUndefined();
    // Back at where it began after another device saved: that newer note shows.
    expect(noteTextDraft(draft, edited('舊的筆記'), '手機的筆記')).toBeUndefined();
    expect(noteTextDraft(draft, edited('手機的筆記'), '手機的筆記')).toBeUndefined();
    // Typing into an empty note and deleting it all again.
    expect(noteTextDraft({ content: edited('字'), base: '' }, '', '')).toBeUndefined();
  });

  it('keeps a cleared note as a change, since saving it deletes the note', () => {
    expect(noteTextDraft(undefined, '', '舊的筆記')).toEqual({
      content: '',
      base: '舊的筆記',
    });
  });
});
