/**
 * VS Code takes focus for its own prompts (an input box, a dialog) and gives it back to the
 * webview, not to the element that had it. Here that element gets it back.
 *
 * For the light screens. Importing it adds the listeners below to the page, so the full app does
 * not import it.
 */

// What had focus when it left the webview
let lastFocussedElement: HTMLElement | null = null;
let wasPageFocussed = false;
let isMouseDown = false;

document.addEventListener('mousedown', () => {
  isMouseDown = true;
}, true);

document.addEventListener('mouseup', () => {
  isMouseDown = false;
}, true);

document.addEventListener('focusin', () => {
  wasPageFocussed = true;
  lastFocussedElement = null;
});

document.addEventListener('focusout', ({ target, relatedTarget }) => {
  // Focus that goes to no other element has left the webview, unless a click on the page took it
  if (!relatedTarget && !isMouseDown) {
    lastFocussedElement = target as HTMLElement;
  }
});

window.addEventListener('focus', () => {
  if (document.activeElement === document.body && lastFocussedElement && lastFocussedElement.isConnected) {
    lastFocussedElement.focus();
  }
});

/**
 * A ref for the first control of a view that replaces another: when the control that had focus
 * went with the old view, this one takes it. A screen that never had focus is left alone.
 */
export const takeLostFocus = (element: HTMLElement | null): void => {
  if (!element || !wasPageFocussed || document.activeElement !== document.body) {
    return;
  }

  if (document.hasFocus()) {
    element.focus();
  } else {
    lastFocussedElement = element;
  }
};
