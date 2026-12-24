/** An iPhone or iPad: one asking for desktop pages calls itself a Mac, and has a touch screen. */
export const onApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
