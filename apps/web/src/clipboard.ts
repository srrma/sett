/**
 * Copy text to the clipboard on any origin.
 *
 * The clipboard API only exists in a secure context (HTTPS or localhost), and
 * Sett is usually opened at http://<lan-address>. There the old
 * execCommand('copy') still works, so it is the fallback. Returns whether the
 * text actually left.
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard !== undefined && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through: the browser may still allow the old path.
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let copied: boolean;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  document.body.removeChild(area);
  return copied;
}
