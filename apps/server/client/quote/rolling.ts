/**
 * A value shown as a row of per-character reels. Digits spin like a slot
 * machine — the reel rolls forward through the digits (at least one full
 * revolution) and decelerates to land on the new value — while other
 * characters (currency, separators, units, letters) slide-swap. Only the
 * characters that change move. Under prefers-reduced-motion the site's base
 * CSS guard collapses the transition and animations to an instant swap. The
 * full value is exposed once to assistive tech; the reels are aria-hidden.
 */
const ROLL_MS = 1800;
const NBSP = " ";
const glyph = (c: string) => (c === " " ? NBSP : c);
const isDigit = (c: string) => c >= "0" && c <= "9";

interface Column {
  el: HTMLElement;
  char: string;
  /** Cancels this column's running roll. */
  cancel?: () => void;
}

export class RollingValue {
  readonly el: HTMLSpanElement;
  private readonly label: HTMLSpanElement;
  private readonly reels: HTMLSpanElement;
  private columns: Column[] = [];
  private value: string | null = null;

  constructor(initial: string) {
    this.el = document.createElement("span");
    this.el.className = "rolling-value";
    this.label = document.createElement("span");
    this.label.className = "sr-only";
    this.reels = document.createElement("span");
    this.reels.className = "rolling-reels";
    this.reels.setAttribute("aria-hidden", "true");
    this.el.append(this.label, this.reels);
    this.set(initial);
  }

  set(value: string): void {
    if (value === this.value) return;
    this.value = value;
    this.label.textContent = value;
    const chars = Array.from(value);
    // Columns are matched by position, as React's index keys did: a column
    // that keeps its kind (digit / other) animates, anything else is replaced.
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const col = this.columns[i];
      if (col && isDigit(col.char) === isDigit(ch)) {
        if (col.char !== ch) (isDigit(ch) ? rollDigit : rollChar)(col, ch);
        continue;
      }
      const fresh = isDigit(ch) ? digitColumn(ch) : charColumn(ch);
      if (col) {
        col.cancel?.();
        col.el.replaceWith(fresh.el);
      } else {
        this.reels.appendChild(fresh.el);
      }
      this.columns[i] = fresh;
    }
    for (const col of this.columns.splice(chars.length)) {
      col.cancel?.();
      col.el.remove();
    }
  }
}

function digitColumn(ch: string): Column {
  const el = document.createElement("span");
  el.className = "digit-reel";
  const strip = document.createElement("span");
  strip.className = "digit-reel-strip";
  strip.append(cell(ch));
  el.append(strip);
  return { el, char: ch };
}

function cell(d: string | number): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = "digit-cell";
  span.textContent = String(d);
  return span;
}

/** Spin a digit column forward from its digit to `ch`. */
function rollDigit(col: Column, ch: string): void {
  col.cancel?.();
  const from = Number(col.char);
  const to = Number(ch);
  col.char = ch;
  const strip = col.el.firstElementChild as HTMLElement;
  // Roll forward plus one full revolution, so even a ±1 change reads as a spin.
  const steps = ((to - from + 10) % 10) + 10;
  strip.style.transition = "none";
  strip.style.transform = "translateY(0)";
  strip.replaceChildren(...Array.from({ length: steps + 1 }, (_, i) => cell((from + i) % 10)));

  // Paint the reel at the top first, then animate it down on a later frame so
  // the browser transitions rather than snapping to the end.
  let raf2 = 0;
  const raf1 = requestAnimationFrame(() => {
    raf2 = requestAnimationFrame(() => {
      strip.style.transition = `transform ${ROLL_MS}ms var(--ease-out)`;
      strip.style.transform = `translateY(-${steps}em)`;
    });
  });
  // Once landed, collapse back to one static digit: the window shows the same
  // glyph before and after, so the reset is seamless.
  const settle = setTimeout(() => {
    strip.style.transition = "none";
    strip.style.transform = "translateY(0)";
    strip.replaceChildren(cell(to));
    col.cancel = undefined;
  }, ROLL_MS + 60);
  col.cancel = () => {
    cancelAnimationFrame(raf1);
    cancelAnimationFrame(raf2);
    clearTimeout(settle);
  };
}

function charColumn(ch: string): Column {
  const el = document.createElement("span");
  el.className = "roll-col";
  el.textContent = glyph(ch);
  return { el, char: ch };
}

/** Slide the old glyph out and the new one in. */
function rollChar(col: Column, ch: string): void {
  col.cancel?.();
  const old = col.char;
  col.char = ch;
  const incoming = document.createElement("span");
  incoming.className = "roll-in";
  incoming.textContent = glyph(ch);
  const outgoing = document.createElement("span");
  outgoing.className = "roll-out";
  outgoing.textContent = glyph(old);
  col.el.classList.add("is-rolling");
  col.el.replaceChildren(incoming, outgoing);
  const done = setTimeout(() => {
    col.el.classList.remove("is-rolling");
    col.el.textContent = glyph(ch);
    col.cancel = undefined;
  }, ROLL_MS);
  col.cancel = () => clearTimeout(done);
}
