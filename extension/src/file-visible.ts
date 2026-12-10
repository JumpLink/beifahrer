/**
 * Is a file field one the agent may be told about, although it has no box of its own?
 *
 * Upload libraries hide the real `<input type=file>` and draw a drop zone in its place: Dropzone.js
 * appends it to `<body>` with `visibility: hidden` and a zero size, others keep it inside the zone
 * with `display: none`. The zone is a plain `<div>` with no role, so the field is the only handle
 * `page_upload` can get. It is listed when the PAGE hid it with styling only; a page that hid it
 * with `hidden`, `inert` or `aria-hidden` (itself or an ancestor), or whose whole container has no
 * box (a closed dialog), keeps it out, as before.
 */

export interface FileFieldFacts {
  /** The field or an ancestor carries `hidden`, `inert` or `aria-hidden="true"`. */
  blockedByAttribute: boolean;
  /** The field has a box and is not `visibility: hidden` / `display: none`. */
  rendered: boolean;
  /** The element the field sits in has a box and is itself visible (null: it sits in nothing). */
  parentRendered: boolean | null;
}

export function fileFieldListed(f: FileFieldFacts): boolean {
  if (f.blockedByAttribute) return false;
  if (f.rendered) return true;
  return f.parentRendered === true;
}
