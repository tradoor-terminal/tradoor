/**
 * A picture kept on the reader's device. A download does it anywhere but on an iPhone or iPad,
 * where it ends in a file viewer, or in Files: only the share sheet, by its Save Image, puts one
 * among the photos. An Android phone's gallery shows its downloads.
 */
import { onApple } from './apple';
import { toast } from './toasts';

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Best called at the press itself: a picture long in the making comes too late for the share sheet, and a notice asks for one more tap (`again`). */
export function savePicture(blob: Blob, name: string, again = false): void {
  // The file alone: with a title or a text beside it the sheet may leave Save Image out.
  const share = { files: [new File([blob], name, { type: blob.type })] };
  if (!onApple() || !navigator.canShare?.(share)) return download(blob, name);
  navigator.share(share).catch((e: unknown) => {
    const why = (e as Error | null)?.name;
    // Put away without saving, or still open from the press before.
    if (why === 'AbortError' || why === 'InvalidStateError') return;
    if (why !== 'NotAllowedError' || again) return download(blob, name);
    toast({ tone: 'info', title: 'The picture is ready', body: 'Tap here to save it.', action: () => savePicture(blob, name, true) }, 30_000);
  });
}
