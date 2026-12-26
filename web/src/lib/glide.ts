/** The share of what is left that a frame of a 60 Hz screen takes: about a fifth of a second a notch. */
const SHARE = 0.35;
/** A frame of a 60 Hz screen, ms. */
export const FRAME_MS = 1000 / 60;

/** The share of what is left that a frame `ms` long takes, so a glide lasts as long on every screen, 120 Hz ones too. */
export const glideShare = (ms: number) => 1 - (1 - SHARE) ** (ms / FRAME_MS);
