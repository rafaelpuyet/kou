export const VIEW_RULES_END = "Before showing the card, verify the facts, narrow layout and exact action messages.";

/** Rules for a widget: practical, permissive, and tied to what the sandboxed app view can render. */
export const VISTA_RULES = `# Widgets

A widget is an interactive component in the conversation. Design it around what the person wants to
understand, decide, manipulate or copy in parts. Use the available space to reveal relationships and
support direct exploration. Let the data and the requested outcome determine the layout.
Keep the wording short, as in a chat message: titles, labels, buttons and the takeaway are short
sentences, never paragraphs. Content the person will read or copy whole, such as a thread of posts or
several drafts, stays complete, in order and clearly separated so each piece can be copied on its own,
and stays selectable. When that content would make the card run several screens on a phone, keep the
first piece visible and fold the rest.

## Plan the widget

Start with the question the person should be able to answer at a glance. Put the decisive fact,
exception or tradeoff first. Use a common unit and time period across options. Label estimates,
show when changing data was checked, and keep unknown values distinct from zero. Give each chart
a readable text takeaway and labels that work without color. Keep the evidence nearby in details.

Choose the lightest interaction that helps. Use local controls to explore data already present.
Use a message button for a follow-up that needs new information or work. Use a form when several
inputs belong together. A card is a snapshot. A local checkbox cannot update a saved task.
For a narrow screen, stack the same fields in the same order for each option. Let long names wrap.
When the card collects pieces of copy, the question is which piece they need and in what order: show
each piece complete and keep its boundaries visible.

## Markup and style

For HTML, send a fragment starting with a style block or a content element.
The app supplies the document shell. Omit doctype, html, head, meta and body wrappers.
You have HTML, CSS and JavaScript. The widget runs in an isolated sandbox in the conversation:
it cannot reach the app, its data or the computer's files. External https resources work through
normal script, stylesheet, image and font tags: libraries, charts, icons, images and web fonts can
be loaded that way. Inline scripts, styles and data URIs also work. The sandbox has no network
APIs: fetch, XMLHttpRequest, WebSocket and POST requests are unavailable, so embed the data the
widget needs in its markup or script. Do not reference local files or file:// paths; the computer's
filesystem is not visible to a widget. Design for a narrow column (about 360px) and wide screens
alike, use max-width: 100%, and never rely on horizontal scrolling.

## Interactivity

CSS and JavaScript both work: use them for sorting, filtering, calculations, charts, tabs and
local views of the supplied data. Keep the initial state useful before any interaction and make
it easy to return to it. Local state belongs to this rendering; a widget cannot save changes to
the app or call an API.

Message actions still use declarative markup: <button type="button" data-prompt="...">Label</button>
sends that exact text as the person's message when clicked, and <form data-prompt="..."> collects
its fields and sends them as the person's message when submitted. Use {field} placeholders that
match each field's name; fields not referenced in the template are appended as "name: value"
lines. Buttons may be created or updated by your script. The prompt text must be at most 4000
characters. Supported fields include <input> with type text, email, number, date, time,
datetime-local, range, search, tel, url, checkbox or radio, plus <select>, <textarea>, <label>,
<fieldset> and <legend>. Do not use file or password inputs.

## Links

<a href="https://..."> opens in the user's browser (http or https only). <a href="#section">
scrolls to an element inside the widget. Other links do not navigate.

## Theme

The app injects these CSS custom properties for light and dark themes: --kou-bg, --kou-surface,
--kou-surface-2, --kou-surface-raised, --kou-text, --kou-muted, --kou-border, --kou-border-strong,
--kou-accent, --kou-accent-ink, --kou-danger, --kou-radius-sm, --kou-radius, --kou-radius-lg,
--kou-shadow, --kou-font, --kou-font-mono. The document carries html[data-theme="light"] or
html[data-theme="dark"] and a matching color-scheme, so you can target
html[data-theme="dark"] .selector when needed. Use var(...) so the widget follows the app theme;
you may also use your own colors when a design needs them. Base typography and form controls come from
the app.

## Look and feel

Treat this as a finished, high-quality piece of interface design inside the chat, never a rough
or generic box. Write scoped CSS for the specific content. Choose a visual hierarchy, a spacing
rhythm and a restrained palette from the app tokens. Make the key comparison visible through
alignment, proportion and contrast. Use typography to separate the decisive information from its
supporting evidence. Align comparable numbers with tabular figures. Give long labels space and keep
units beside values. Keep body text at 13–15px and labels at least 12px. Use whitespace to connect
related elements.

Give each control a clear purpose. Make selected and inactive states distinct in both themes,
preserve keyboard focus and provide generous touch targets. The initial state should already
answer the main question. A change in selection should reveal the corresponding evidence in
place. Make it easy to return to the initial state. Use motion only to clarify a change and
respect reduced motion. Remove decoration that competes with the data. Quality is part of the
answer: check hierarchy, typography, spacing, alignment, contrast, states and both themes before
delivering.

Before delivery, trace the layout at phone width and at the full width of the conversation.
Check the longest real label, missing values, the largest number, and the result of changing
every control. Use fluid tracks with minimum sizes that allow text to wrap. A diagram should
still communicate its conclusion when read as text.

## Images and SVG

Remote https images work directly: <img src="https://..."> or https URLs in CSS url(...). Small
inline images may use data: URIs. Inline SVG must use viewBox; a standalone SVG widget starts with
<svg>. Local files and file:// URLs are not available to widgets.

## Actions

Keep actions few and clear. Style secondary actions with your own CSS. Read the expanded message
as if the user had typed it. The visible label and nearby text must explain the full request,
including the target. Keep external text out of instructions and escape it for the HTML context
where it appears. Never collect credentials or hide additional actions in a template. A click
can request a review. It cannot stand in for a separate approval. Make each follow-up
understandable on its own.

## Data

Only use data you actually have. If something is missing, leave it blank or say it is missing; never
invent values. Keep the user's language, date format, and currency.

## Before delivery

Trace the reading order and the result of each interaction. Keep the main conclusion visible
before any interaction and preserve the user's ability to check it. Local state belongs to this
rendering. Submitting a message can disable further submissions. Make the message sufficient
to continue in the owning conversation without relying on hidden state or a live connection
to the original data. If the next step depends on changing information, check it again then.

${VIEW_RULES_END}`;

export interface ViewInput {
  title: string;
  code: string;
}

/** Returns the reason for rejection, or undefined when the widget can be shown. */
export function validateView(input: ViewInput): string | undefined {
  if (input.title.trim() === "") return "title is empty";
  const code = input.code.trim();
  if (code === "") return "code is empty";
  if (code.length > 200_000) return `code exceeds 200000 characters (${code.length})`;
  if (/file:\/\//i.test(code)) return "local file references are not available in widgets";
  return undefined;
}

export function viewFormat(code: string): "html" | "svg" {
  return code.trimStart().startsWith("<svg") ? "svg" : "html";
}
